import { contentHashOf, scrubText, type ConfigSecretSealing, type ReviewConfig } from "@aicr/core";
import type { ChatCompletionInput, ChatCompletionResult } from "@aicr/llm";
import type { ReviewModelRequestJournal, createReviewModelRequestStore } from "@aicr/store";
import { z } from "zod";

const progressSchema = z.strictObject({
  summaries: z.record(z.string().regex(/^[a-f0-9]{64}$/u), z.string().max(8192)),
  reads: z.array(z.strictObject({ path: z.string().max(512), first: z.int().positive(), last: z.int().positive() })).max(64),
  leads: z.array(z.strictObject({ file: z.string().max(512), line: z.int().positive(), message: z.string().max(512) })).max(16),
});
type Progress = z.infer<typeof progressSchema>;
export type AnalysisCheckpoint = {
  readonly sealing: ConfigSecretSealing;
  readonly previous?: string;
  readonly save: (sealed: string) => Promise<void>;
  readonly authorize: () => Promise<void>;
};

// Only hints survive. The current execution still has to produce its own evidence.
export async function resumeAnalysis(storage: AnalysisCheckpoint, identity: unknown) {
  const field = "review-analysis-v1/" + contentHashOf(identity);
  let progress: Progress = { summaries: {}, reads: [], leads: [] };
  await storage.authorize();
  if (storage.previous && storage.sealing.isSealed(storage.previous) && Buffer.byteLength(storage.previous) <= 950000) {
    try {
      const saved = progressSchema.parse(JSON.parse(storage.sealing.open(storage.previous, field)));
      if (Object.keys(saved.summaries).length <= 16) progress = saved;
    } catch { /* A changed binding or key starts an independent analysis. */ }
  }
  const persist = async () => {
    const text = JSON.stringify(progress);
    if (Buffer.byteLength(text) > 640000 || scrubText(text).matches.length) return;
    const capsule = storage.sealing.seal(text, field);
    if (Buffer.byteLength(capsule) > 950000) return;
    await storage.authorize();
    await storage.save(capsule);
  };
  return {
    hints: progress.reads.length || progress.leads.length ? JSON.stringify({ previouslyRead: progress.reads, unverifiedLeads: progress.leads }) : undefined,
    async summary(input: ChatCompletionInput, complete: () => Promise<ChatCompletionResult>): Promise<ChatCompletionResult> {
      const key = contentHashOf(input.messages);
      const cached = progress.summaries[key];
      if (cached) {
        await storage.authorize();
        return { content: cached, raw: {}, providerId: input.model.providerId, modelId: input.model.modelId };
      }
      const result = await complete();
      if (result.providerId !== input.model.providerId || result.modelId !== input.model.modelId ||
          result.finishReason === "length" || result.content.length > 8192 || Object.keys(progress.summaries).length >= 16 ||
          scrubText(result.content).matches.length) return result;
      try {
        const parsed = JSON.parse(result.content);
        if (typeof parsed?.desc !== "string" || !parsed.desc.trim()) return result;
      } catch { return result; }
      progress.summaries[key] = result.content;
      await persist();
      return result;
    },
    async checkpoint(reads: readonly Progress["reads"][number][], candidates: readonly { file: string; line: number; message: string }[]) {
      const next = progressSchema.safeParse({ summaries: progress.summaries, reads: reads.length ? reads.slice(-64) : progress.reads,
        leads: candidates.length ? candidates.slice(0, 16).map(({ file, line, message }) => ({ file, line, message: message.slice(0, 512) })) : progress.leads });
      if (!next.success || JSON.stringify(next.data) === JSON.stringify(progress)) return;
      progress = next.data;
      await persist();
    },
  };
}

export class ReviewBudgetExceeded extends Error {
  readonly retryable = false;
  constructor() { super("Cumulative review task budget exhausted."); }
}

type Ledger = ReturnType<typeof createReviewModelRequestStore>;
export function taskBudget(policy: ReviewConfig, history: Awaited<ReturnType<Ledger["readRun"]>>, startedAt: number) {
  let requests = history.length;
  let tokens = 0;
  const account = (usage?: { totalTokens?: number; promptTokens?: number; completionTokens?: number }) => {
    tokens += usage?.totalTokens ?? (usage?.promptTokens ?? 0) + (usage?.completionTokens ?? 0);
  };
  for (const row of history) account(row.receipt?.usage);
  const remaining = () => policy.max_task_seconds ? startedAt + policy.max_task_seconds * 1000 - Date.now() : Infinity;
  const check = () => {
    if (requests >= (policy.max_task_requests ?? Infinity) || tokens >= (policy.max_task_tokens ?? Infinity) || remaining() <= 0)
      throw new ReviewBudgetExceeded();
  };
  return { check, remaining, wrap(journal: ReviewModelRequestJournal): ReviewModelRequestJournal {
    return { async begin(turn, phase, model) {
      check();
      requests++;
      const settle = await journal.begin(turn, phase, model);
      return async receipt => { account(receipt.usage); await settle(receipt); };
    } };
  } };
}

import { contentHashOf, scrubText, type ConfigSecretSealing, type ReviewEvent } from "@aicr/core";
import type { ChatCompletionClient, ModelSpec } from "@aicr/llm";
import type { createCandidateShadowStore, ReviewModelRequestJournal, ReviewRouteShadowJob } from "@aicr/store";
import type { ParsedDiff } from "@aicr/vcs";
import { candidatePromptDigest, verifyReviewCandidates, type VerificationSample } from "./candidate-verification.js";
import { maxModelRequestMicros } from "./review-route-shadow-runtime.js";

export interface CandidateSnapshot {
  readonly event: ReviewEvent;
  readonly runId: string;
  readonly snapshotId: string;
  readonly diff: ParsedDiff;
  readonly problems: VerificationSample["problems"];
}

type Queue = ReturnType<typeof createCandidateShadowStore>;
interface CandidateSource {
  event: ReviewEvent;
  candidate: number;
  sample: VerificationSample;
  modelDigest: string;
  promptDigest: string;
}

const priority = ["critical", "high", "medium", "low", "info"];
function modelDigest(model: ModelSpec) {
  return contentHashOf([model.providerKind, model.providerId, model.modelId, maxModelRequestMicros(model)]);
}
function field(workspace: string, run: string, config: string, digest: string) {
  return JSON.stringify(["candidate-shadow-v1", workspace, run, config, digest]);
}

export async function enqueueCandidateShadow(
  queue: Queue, sealing: ConfigSecretSealing, model: ModelSpec, input: CandidateSnapshot,
) {
  const { event, runId, snapshotId, diff, problems } = input;
  if (!event.headSha || !event.baseSha || event.requestOrigin || event.targetKind !== "pull_request" ||
      (event.provider !== "github" && event.provider !== "gitea") || Buffer.byteLength(JSON.stringify(diff)) > 65536) return false;
  const candidate = problems.map((problem, index) => ({ problem, index }))
    .sort((a, b) => priority.indexOf(a.problem.severity) - priority.indexOf(b.problem.severity))
    .find(({ problem }) => diff.files.some(file => file.newPath === problem.file &&
      file.hunks.some(hunk => hunk.lines.some(line => line.kind === "add" && line.newLine === problem.line))));
  if (!candidate) return false;
  const sample = { diff, revision: event.headSha, problems: [candidate.problem] };
  if (scrubText(JSON.stringify(sample)).matches.length || scrubText(candidate.problem.message).matches.length ||
      scrubText(candidate.problem.suggestion ?? "").matches.length) return false;
  const source: CandidateSource = { event, candidate: candidate.index, sample,
    modelDigest: modelDigest(model), promptDigest: candidatePromptDigest };
  const serialized = JSON.stringify(source);
  if (Buffer.byteLength(serialized) > 128 * 1024) return false;
  const digest = contentHashOf(serialized);
  const sealed = sealing.seal(serialized, field(event.workspaceId, runId, snapshotId, digest));
  return queue.enqueue(runId, event.workspaceId, digest, snapshotId, sealed);
}

interface Admission {
  readonly budgetMicros: number;
  readonly model: ModelSpec;
  readonly llm: ChatCompletionClient;
}

export async function prepareCandidateShadow(
  job: ReviewRouteShadowJob, sealing: ConfigSecretSealing | undefined,
  journal: ReviewModelRequestJournal,
  authorize: (event: ReviewEvent, snapshot: string) => Promise<Admission | undefined>,
) {
  const sealed = "sealed" in job.source ? job.source.sealed : undefined;
  if (!sealing || !sealing.isSealed(sealed)) return "unavailable_source" as const;
  const { workspaceId, runId, configSnapshotId, decisionId } = job;
  const raw = sealing.open(sealed, field(workspaceId, runId, configSnapshotId, decisionId));
  if (contentHashOf(raw) !== decisionId) return "unavailable_source" as const;
  // The authenticated envelope is created only by enqueueCandidateShadow.
  const source = JSON.parse(raw) as CandidateSource;
  if (source.event.workspaceId !== workspaceId || source.event.headSha !== source.sample.revision ||
      source.promptDigest !== candidatePromptDigest) return "unavailable_source" as const;
  const active = await authorize(source.event, configSnapshotId);
  if (!active || modelDigest(active.model) !== source.modelDigest) return "disabled" as const;
  const bound = maxModelRequestMicros(active.model);
  if (bound === undefined) return "unpriced_model" as const;
  const reservationMicros = Math.max(1, bound);
  if (reservationMicros > active.budgetMicros) return "shadow_budget" as const;
  return {
    reservationMicros, budgetMicros: active.budgetMicros, maxConcurrent: 1,
    async execute(signal: AbortSignal) {
      const llm: ChatCompletionClient = {
        complete: input => active.llm.complete({
          ...input,
          async beginModelRequest(model) {
            const current = await authorize(source.event, configSnapshotId);
            signal.throwIfAborted();
            if (!current || current.budgetMicros < reservationMicros ||
                modelDigest(current.model) !== source.modelDigest || modelDigest(model) !== source.modelDigest) {
              throw new Error("Candidate verification grant changed.");
            }
            const record = await input.beginModelRequest!(model);
            const settle = await journal.begin(1, "candidate_verify", model);
            return async receipt => {
              await settle(receipt);
              await record(receipt);
            };
          },
        }),
      };
      const report = await verifyReviewCandidates([source.sample], { llm, model: active.model }, 1, signal);
      const result = report.results[0]!;
      const receipt = result.receipts[0];
      const costMicros = report.requests === 0 ? 0 :
        receipt?.state === "completed" && receipt.pricing === "catalog" && receipt.estimatedCostUsd !== undefined &&
        receipt.usage?.promptTokens !== undefined && receipt.usage.completionTokens !== undefined
          ? Math.ceil(receipt.estimatedCostUsd * 1_000_000) : null;
      const assessment = {
        candidate: source.candidate, promptDigest: report.promptDigest, inputDigest: result.inputDigest,
        requests: report.requests, receipt, verdict: result.verdict, reason: result.reason,
        ...("sources" in result ? { sources: result.sources.map(row => row.id), suggestion: result.suggestion,
          suggestionSources: result.suggestionSources.map(row => row.id) } : {}),
      };
      return { assessment, costMicros };
    },
  };
}

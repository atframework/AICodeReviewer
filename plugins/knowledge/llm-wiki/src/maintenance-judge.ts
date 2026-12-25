import { readFileSync } from "node:fs";

import { createSdkError, digestStructured, ErrorCode } from "@aicr/plugin-sdk";
import type { Judge, JudgeDecision, KnowledgeEntry } from "@aicr/plugin-sdk/contracts/knowledge";
import type { ModelProvider } from "@aicr/plugin-sdk/contracts/model";

type EvaluateDelta = NonNullable<Judge["evaluateDelta"]>;

export function createLlmWikiJudge(input: {
  readonly provider: Pick<ModelProvider, "complete">;
  readonly modelRef: string;
  readonly scope: string;
  readonly purpose: KnowledgeEntry["purpose"];
  readonly patch: string;
}): { readonly evaluateDelta: EvaluateDelta } {
  return {
    async evaluateDelta({ obligations, entries }, call) {
      const evidence = new Map(obligations.map((obligation) => [obligation.id, obligation.sourceRefs]));
      const existing = new Map(entries.map((entry) => [entry.id, entry]));
      const reply = await input.provider.complete({
        purpose: "knowledge_maintenance",
        modelRef: input.modelRef,
        messages: [
          { role: "system", content: readFileSync(new URL("../templates/maintenance.system.md", import.meta.url), "utf8") },
          { role: "user", content: JSON.stringify({ obligations, entries, patch: input.patch }) },
        ],
        tools: [],
        limits: { currency: "USD", maxTokens: 2_048 },
      }, call);
      if (reply.finishReason !== "stop" || reply.toolCalls.length) {
        throw createSdkError(ErrorCode.InvalidContract, "errors.wiki_judge_incomplete");
      }
      let decoded: unknown;
      try {
        decoded = JSON.parse(reply.content);
      } catch (error) {
        throw createSdkError(ErrorCode.InvalidContract, "errors.wiki_judge_invalid", { cause: error });
      }
      const list = decoded && typeof decoded === "object" && "decisions" in decoded ? decoded.decisions : undefined;
      if (!Array.isArray(list)) throw createSdkError(ErrorCode.InvalidContract, "errors.wiki_judge_invalid");
      const decisions = new Map<string, JudgeDecision>();
      for (const item of list) {
        if (
          !item || typeof item !== "object" ||
          !["add", "update", "tombstone"].includes(item.action) ||
          typeof item.evidenceId !== "string"
        ) continue;
        const citations = evidence.get(item.evidenceId);
        if (!citations?.length) continue;
        const prior = typeof item.entryId === "string" ? existing.get(item.entryId) : undefined;
        if (item.action !== "add" && !prior) continue;
        if (item.action === "tombstone" && prior) {
          decisions.set(prior.id, { action: "tombstone", targetEntryId: prior.id, reasonCode: "source_invalidated", citations });
          continue;
        }
        if (typeof item.title !== "string" || typeof item.fact !== "string" ||
            !item.title.trim() || !item.fact.trim() || item.title.length > 256 || item.fact.length > 4_096) continue;
        // Identity is scoped and derived from the evidence and concept. The model
        // cannot choose an unrelated entry ID for a new fact.
        const id = prior?.id ?? digestStructured([input.scope, item.title.trim().toLowerCase(), citations.map(({ path }) => path)]);
        const proposedEntry: KnowledgeEntry = {
          id, scope: input.scope, purpose: input.purpose, version: 0, createdAt: 0, status: "active",
          title: item.title.trim(), fact: item.fact.trim(), citations,
          applicablePaths: citations.flatMap(({ path }) => path ? [path] : []),
        };
        if (prior?.fact === proposedEntry.fact && prior.title === proposedEntry.title) continue;
        decisions.set(id, {
          action: prior ? "update" : "add", ...(prior ? { targetEntryId: prior.id } : {}),
          proposedEntry, reasonCode: prior ? "source_updated_fact" : "missing_fact_added", citations,
        });
      }
      return [...decisions.values()];
    },
  };
}

import { readFileSync } from "node:fs";

import { createSdkError, digestStructured, ErrorCode, type Ref } from "@aicr/plugin-sdk";
import type { Judge, JudgeDecision, KnowledgeEntry } from "@aicr/plugin-sdk/contracts/knowledge";
import type { ModelProvider } from "@aicr/plugin-sdk/contracts/model";

import { decodeObject, structuredReply } from "./structured-reply.js";

type EvaluateDelta = NonNullable<Judge["evaluateDelta"]>;

/** Apply the same conflict rule inside a reply and across diff fragments.
 * An identical conclusion may depend on evidence in several byte ranges. */
export function createWikiDecisionSet() {
  const items = new Map<string, { decision: JudgeDecision; sources: Map<string, Ref> }>();
  return {
    add(decision: JudgeDecision) {
      const id = decision.targetEntryId ?? decision.proposedEntry?.id;
      if (!id) throw createSdkError(ErrorCode.InvalidContract, "errors.wiki_judge_evidence_invalid");
      const previous = items.get(id);
      const saved = previous?.decision;
      if (saved && (saved.action !== decision.action || saved.proposedEntry?.fact !== decision.proposedEntry?.fact ||
          saved.proposedEntry?.title !== decision.proposedEntry?.title)) {
        throw createSdkError(ErrorCode.InvalidContract, "errors.knowledge_conflicting_fragments");
      }
      const sources = previous?.sources ?? new Map<string, Ref>();
      for (const ref of decision.citations) sources.set(ref.id, ref);
      if (!previous) items.set(id, { decision, sources });
    },
    values(): JudgeDecision[] {
      return [...items.values()].map(({ decision, sources }) => {
        const citations = [...sources.values()];
        if (!decision.proposedEntry) return { ...decision, citations };
        const applicablePaths = [...new Set(citations.flatMap(({ path }) => path ? [path] : []))];
        return { ...decision, citations, proposedEntry: { ...decision.proposedEntry, citations, applicablePaths } };
      });
    },
  };
}

export function createLlmWikiJudge(input: {
  readonly provider: Pick<ModelProvider, "complete">;
  readonly modelRef: string;
  readonly scope: string;
  readonly purpose: KnowledgeEntry["purpose"];
  readonly patch: string;
}): { readonly evaluateDelta: EvaluateDelta } {
  return {
    async evaluateDelta({ obligations, entries }, call) {
      const evidence = new Map(obligations.map((obligation) => [obligation.id, obligation]));
      const existing = new Map(entries.map((entry) => [entry.id, entry]));
      return structuredReply(input.provider, {
        purpose: "knowledge_maintenance",
        modelRef: input.modelRef,
        messages: [
          { role: "system", content: readFileSync(new URL("../templates/maintenance.system.md", import.meta.url), "utf8") },
          { role: "user", content: JSON.stringify({ obligations, entries, patch: input.patch }) },
        ],
        tools: [],
        limits: { currency: "USD" },
      }, call, "{\"decisions\":[{\"action\":\"add\",\"title\":\"...\",\"fact\":\"...\",\"evidenceId\":\"...\"}]}", (reply) => {
        if (reply.finishReason !== "stop" || reply.toolCalls.length) {
          throw createSdkError(ErrorCode.InvalidContract, "errors.wiki_judge_incomplete");
        }
        const decoded = decodeObject(reply.content, "errors.wiki_judge_invalid");
        const list = decoded && typeof decoded === "object" && "decisions" in decoded ? decoded.decisions : undefined;
        if (!Array.isArray(list)) throw createSdkError(ErrorCode.InvalidContract, "errors.wiki_judge_invalid");
        const invalid = () => createSdkError(ErrorCode.InvalidContract, "errors.wiki_judge_evidence_invalid");
        const decisions = createWikiDecisionSet();
        for (const item of list) {
          if (
            !item || typeof item !== "object" ||
            !["add", "update", "tombstone"].includes(item.action) ||
            typeof item.evidenceId !== "string"
          ) throw invalid();
          const obligation = evidence.get(item.evidenceId);
          const citations = obligation?.sourceRefs;
          if (!citations?.length) throw invalid();
          const prior = item.action !== "add" && typeof item.entryId === "string" ? existing.get(item.entryId) : undefined;
          if (item.action !== "add" && !prior) throw invalid();
          if (prior && !citations.some(({ path }) => path && (prior.applicablePaths?.includes(path) ||
              prior.citations.some((ref) => ref.path === path)))) throw invalid();
          if (item.action === "tombstone" && prior) {
            decisions.add({ action: "tombstone", targetEntryId: prior.id, reasonCode: "source_invalidated", citations });
            continue;
          }
          // Reuse only the fact bound to this exact evidence ID. Never replace
          // conflicting model text or infer a fact from an ordinary diff.
          if (item.useExpectedFact === true && Object.hasOwn(item, "fact")) throw invalid();
          const fact = item.useExpectedFact === true ? obligation?.expectedFact : item.fact;
          if (typeof item.title !== "string" || typeof fact !== "string" ||
              !item.title.trim() || !fact.trim() || item.title.length > 256 || fact.length > 4_096) throw invalid();
          if (obligation?.expectedFact !== undefined && obligation.expectedFact !== fact.trim()) throw invalid();
          // Identity is scoped and derived from the evidence and concept. The model
          // cannot choose an unrelated entry ID for a new fact.
          const id = prior?.id ?? digestStructured([input.scope, item.title.trim().toLowerCase(), citations.map(({ path }) => path)]);
          const proposedEntry: KnowledgeEntry = {
            id, scope: input.scope, purpose: input.purpose, version: 0, createdAt: 0, status: "active",
            title: item.title.trim(), fact: fact.trim(), citations,
          };
          // Keep an unchanged judgment until all fragments agree. Dropping it
          // here could let another fragment invalidate the same entry.
          const current = existing.get(id);
          if (current?.fact === proposedEntry.fact && current.title === proposedEntry.title) {
            decisions.add({ action: "keep", targetEntryId: id, reasonCode: "source_unchanged", citations });
            continue;
          }
          if (current && !prior) throw invalid();
          decisions.add({
            action: prior ? "update" : "add", ...(prior ? { targetEntryId: prior.id } : {}),
            proposedEntry, reasonCode: prior ? "source_updated_fact" : "missing_fact_added", citations,
          });
        }
        return decisions.values();
      });
    },
  };
}

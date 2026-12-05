import { LlmBudgetExceededError, type ModelSpec } from "@aicr/llm";
import type { AgentAttempt, createReviewModelRequestStore, ModelRequestPhase, ReviewModelRequestJournal } from "@aicr/store";
import { z } from "zod";

import { maxModelRequestMicros } from "./review-route-shadow-runtime.js";

type Ledger = Pick<ReturnType<typeof createReviewModelRequestStore>, "journal">;

export const readRange = z.strictObject({
  path: z.string().min(1).max(1024).refine(path => !/[\\:\p{Cc}]/u.test(path) &&
    path.split("/").every(part => part !== "" && part !== "." && part !== "..")),
  start_line: z.int().positive(),
  end_line: z.int().positive(),
}).refine(range => range.start_line <= range.end_line && range.end_line - range.start_line < 120);
export const readRangeJson = { type: "object", additionalProperties: false, required: ["path", "start_line", "end_line"],
  properties: { path: { type: "string" }, start_line: { type: "integer", minimum: 1 }, end_line: { type: "integer", minimum: 1 } } };
export const longTaskEvidence = z.strictObject({
  assessment: z.enum(["answered", "inconclusive", "blocked"]),
  conclusion: z.string().trim().min(1).max(1024),
  citations: z.array(readRange).max(8),
  gap: z.string().trim().min(1).max(512).nullable(),
}).refine(value => value.assessment === "answered" ? value.gap === null && value.citations.length > 0 : value.gap !== null,
  "Answered criteria require citations. Unanswered criteria require a gap.");
export interface TaskModelChain {
  readonly name: string;
  readonly members: readonly ModelSpec[];
}

export function taskRequestCeiling(chain: TaskModelChain, requests: number): number | undefined {
  const costs = chain.members.map(maxModelRequestMicros);
  if (costs.length === 0 || costs.some(cost => cost === undefined)) return undefined;
  const limit = Math.max(1, ...costs.map(cost => cost ?? 0)) * requests;
  return Number.isSafeInteger(limit) ? limit : undefined;
}

export function budgetedTaskJournal(ledger: Ledger, task: { workspaceId: string; runId: string }, chain: TaskModelChain,
  capacity: number, maxRequests: number, attempt?: AgentAttempt) {
  const identity = { workspaceId: task.workspaceId, runId: task.runId };
  let attempted = 0;
  let chargedMicros = 0;
  let unknownMicros = 0;
  const check = (model: Pick<ModelSpec, "providerId" | "modelId">): number => {
    const priced = chain.members.find(member => member.providerId === model.providerId && member.modelId === model.modelId);
    const bound = priced && maxModelRequestMicros(priced);
    if (attempted >= maxRequests || bound === undefined || chargedMicros + bound > capacity) {
      throw new LlmBudgetExceededError("long_task_reservation", capacity / 1_000_000, (chargedMicros + (bound ?? capacity)) / 1_000_000);
    }
    return bound;
  };
  return {
    check,
    get costMicros() { return chargedMicros; },
    get unknownMicros() { return unknownMicros; },
    open(stage?: ModelRequestPhase) {
      const durable = ledger.journal(identity, attempt ? { version: attempt.version, nodeId: attempt.nodeId, attemptId: attempt.id } : undefined);
      const journal: ReviewModelRequestJournal = {
        async begin(turn, phase, model) {
          const bound = check(model);
          const commit = await durable.begin(turn, phase === "primary" && stage ? stage : phase, model);
          attempted++;
          chargedMicros += bound;
          unknownMicros += bound;
          return async receipt => {
            await commit(receipt);
            const knownMicros = receipt.state === "not_sent" ? 0 : receipt.estimatedCostUsd === undefined ? undefined
              : Math.ceil(receipt.estimatedCostUsd * 1_000_000);
            if (knownMicros !== undefined) {
              chargedMicros += knownMicros - bound;
              unknownMicros -= bound;
            }
          };
        },
      };
      return journal;
    },
  };
}

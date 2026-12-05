import { contentHashOf } from "@aicr/core";
import type { createReviewLongTaskStore, createReviewModelRequestStore } from "@aicr/store";
import { z } from "zod";

const shortText = z.string().trim().min(1).max(768);
const stepId = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/u);
export const longTaskSubmission = z.strictObject({
  operation_id: z.uuid(), workspace_id: z.string().min(1).max(128), source_request_id: z.uuid(), objective: shortText,
  budget_micros: z.int().min(1).max(100_000_000), timeout_seconds: z.int().min(15).max(3600),
  steps: z.array(z.strictObject({ id: stepId, instruction: shortText, success_criteria: shortText,
    depends_on: z.array(stepId).max(15).optional() })).min(1).max(16).refine(steps => {
    const earlier = new Set<string>();
    for (const { id, depends_on: refs = [] } of steps) {
      if (earlier.has(id) || new Set(refs).size !== refs.length || refs.some(ref => !earlier.has(ref))) return false;
      earlier.add(id);
    }
    return true;
  }, "Step IDs must be unique. Dependencies must refer to distinct earlier steps."),
});

type Queue = ReturnType<typeof createReviewLongTaskStore>;
type Task = NonNullable<Awaited<ReturnType<Queue["read"]>>>;

function view(task: Task) {
  const receipts = new Map(task.completed.map(receipt => [receipt.stepId, receipt]));
  return { task_id: task.taskId, workspace_id: task.workspaceId, run_id: task.runId, status: task.state,
    model_chain: task.route?.modelChain ?? null, tier: task.route?.tier ?? null, completed_steps: task.completed,
    acceptance: task.plan.steps.map(step => {
      const receipt = receipts.get(step.id);
      return { criterion_id: step.id, criterion: step.successCriteria,
        assessment: receipt ? receipt.acceptance?.assessment ?? "unassessed" : "pending", gap: receipt?.acceptance?.gap ?? null };
    }),
    next_step: task.nextStep, remaining_budget_micros: task.remainingMicros, deadline: new Date(task.deadline).toISOString(),
    stop_reason: task.stopReason };
}

export function summarizeLongTaskUsage(receipts: Awaited<ReturnType<ReturnType<typeof createReviewModelRequestStore>['readRun']>>) {
  const states = { completed: 0, rejected: 0, interrupted: 0, not_sent: 0, no_receipt: 0 };
  const usage = { attempts: receipts.length, requests: 0, unknown_requests: 0, reported_total_tokens: 0, reported_cost_usd: 0,
    request_states: states, delivery_unknown_requests: 0, billable_candidates: 0, requests_with_total_tokens: 0,
    requests_with_estimated_cost: 0, pricing_sources: { catalog: 0, catalog_partial: 0, fallback: 0, unknown: 0 } };
  for (const { receipt } of receipts) {
    states[receipt?.state ?? "no_receipt"]++;
    if (receipt?.state === "not_sent") continue;
    if (!receipt || (receipt.state === "interrupted" && receipt.status === undefined)) usage.delivery_unknown_requests++;
    if (!receipt) { usage.unknown_requests++; continue; }
    usage.requests++;
    if (receipt.usage?.totalTokens !== undefined) {
      usage.requests_with_total_tokens++;
      usage.reported_total_tokens += receipt.usage.totalTokens;
    }
    if (receipt.estimatedCostUsd !== undefined) {
      usage.requests_with_estimated_cost++;
      usage.reported_cost_usd += receipt.estimatedCostUsd;
      usage.pricing_sources[receipt.pricing ?? "unknown"]++;
    }
  }
  usage.billable_candidates = usage.attempts - states.not_sent;
  return usage;
}

export function createReviewLongTaskRuntime(options: {
  readonly queue: Queue;
  readonly ledger: ReturnType<typeof createReviewModelRequestStore>;
}) {
  const { queue, ledger } = options;
  return {
    async submit(input: z.infer<typeof longTaskSubmission>, signal: AbortSignal) {
      signal.throwIfAborted();
      const { operation_id: taskId, workspace_id: workspaceId, source_request_id: requestId, ...draft } = input;
      const task = await queue.read(taskId, workspaceId);
      if (!task) return "use_v2" as const;
      return task.inputDigest === contentHashOf([workspaceId, requestId, draft]) ? view(task) : "conflict" as const;
    },
    async read(taskId: string, workspaceId: string) {
      const task = await queue.read(taskId, workspaceId);
      if (!task) return undefined;
      const receipts = await ledger.readRun({ workspaceId, runId: task.runId });
      return { ...view(task), usage: summarizeLongTaskUsage(receipts) };
    },
    cancel: queue.cancel,
  };
}

import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";

import { contentHashOf, reviewMemoryScope, type resolveAnalysisSelection, type ReviewEvent } from "@aicr/core";
import type { createReviewLongTaskStore, createReviewModelRequestStore } from "@aicr/store";
import { z } from "zod";

import { createBuiltinLongTaskExecution } from "./builtin-long-task-execution.js";
import type { createReviewApiRuntime } from "./review-api-runtime.js";
import { createReviewLongTaskWorker } from "./review-long-task-worker.js";
import type { RuntimeConfigGeneration, RuntimeConfigManager } from "./runtime-config.js";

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

const sourceReceipt = z.strictObject({ requestId: z.uuid(), runId: z.uuid(), revision: z.string().min(1).max(256) });
type Queue = ReturnType<typeof createReviewLongTaskStore>;
type Task = NonNullable<Awaited<ReturnType<Queue["read"]>>>;
type WorkerOptions = Parameters<typeof createBuiltinLongTaskExecution>[0];
type Source = ReturnType<typeof createReviewApiRuntime>["prepareFixedWork"];

function configIdentity(generation: RuntimeConfigGeneration): string {
  return generation.snapshotId ?? `file:${generation.fileDigest ?? contentHashOf(generation.config)}`;
}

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
  readonly config: RuntimeConfigManager;
  readonly source: Source;
  readonly policy: (generation: RuntimeConfigGeneration, event: ReviewEvent) =>
    ReturnType<typeof resolveAnalysisSelection>["reviewRouting"]["long_task"];
  readonly model: (generation: RuntimeConfigGeneration, chain: string, workspaceId: string) =>
    WorkerOptions["classifier"];
  readonly modelPolicy: (generation: RuntimeConfigGeneration, scope: string) => Pick<WorkerOptions, "rateLimit" | "recordAgentCost">;
  readonly prompts: () => Promise<WorkerOptions["prompts"]>;
  readonly sandbox: (generation: RuntimeConfigGeneration, event: ReviewEvent) => ReturnType<WorkerOptions["makeSandbox"]>;
  readonly execution: Pick<WorkerOptions, "scratchRoot"> & { readonly ledger: ReturnType<typeof createReviewModelRequestStore> };
  readonly onError: () => void;
}) {
  const { config, queue, policy } = options;
  const worker = createReviewLongTaskWorker({ queue, async prepare(task, signal) {
    const receipt = sourceReceipt.safeParse(task.plan.source);
    if (!receipt.success) return;
    const active = await config.admission();
    const generation = task.configSnapshot.startsWith("file:")
      ? (configIdentity(active) === task.configSnapshot ? active : undefined)
      : await config.resolveGeneration(task.configSnapshot).catch(() => undefined);
    if (!generation) return;
    const bound = await options.source(generation, { workspaceId: task.workspaceId, requestId: receipt.data.requestId,
      runId: receipt.data.runId, signal });
    if (typeof bound === "string" || bound.revision !== receipt.data.revision) return;
    const groups = policy(generation, bound.event);
    if (groups?.enabled !== true || policy(active, bound.event)?.enabled !== true || !groups.classifier_model_chain ||
      !groups.simple_model_chain || !groups.complex_model_chain) return;
    const revision = bound.revision;
    const adapter = await bound.vcsFactory();
    const scope = reviewMemoryScope(bound.event);
    return createBuiltinLongTaskExecution({ ...options.execution, ...options.modelPolicy(generation, scope), task,
      classifier: options.model(generation, groups.classifier_model_chain, scope),
      simple: options.model(generation, groups.simple_model_chain, scope),
      complex: options.model(generation, groups.complex_model_chain, scope),
      fixedRevision: bound.revision, prompts: await options.prompts(), makeSandbox: () => options.sandbox(generation, bound.event),
      async authorize() { return policy(await config.admission(), bound.event)?.enabled === true && await bound.authorized(); },
      async read(range, readSignal) {
        readSignal.throwIfAborted();
        const root = await mkdtemp(join(options.execution.scratchRoot, "source-"));
        try {
          const result = await adapter.fetchExtraContext({ path: range.path, startLine: range.start_line, endLine: range.end_line,
            revision, reason: "long-task evidence" }, { id: task.workspaceId, sourceDir: root });
          readSignal.throwIfAborted();
          const content = result.content.replace(/\r?\n$/u, "");
          const lines = content.split(/\r?\n/u).length;
          return { content, lastLine: range.start_line + lines - 1 };
        } finally { await rm(root, { recursive: true, force: true }); }
      },
    });
  } });
  let stopped = false;
  const wake = () => { if (!stopped) void worker.tick().catch(options.onError); };
  const timer = setInterval(wake, 2_000);
  timer.unref();
  wake();

  return {
    async submit(input: z.infer<typeof longTaskSubmission>, signal: AbortSignal) {
      const { operation_id: taskId, workspace_id: workspaceId, source_request_id: requestId, ...draft } = input;
      const digest = contentHashOf([workspaceId, requestId, draft]);
      const existing = () => queue.read(taskId, workspaceId);
      const prior = await existing();
      if (prior) return prior.inputDigest === digest ? view(prior) : "conflict" as const;
      if (stopped) return "unavailable" as const;
      const generation = await config.admission();
      const bound = await options.source(generation, { requestId, workspaceId, signal });
      if (typeof bound === "string") return "unavailable" as const;
      if (policy(generation, bound.event)?.enabled !== true) return "disabled" as const;
      const source = { requestId, runId: bound.runId, revision: bound.revision };
      const configuredLimit = generation.config.llm.budget?.per_run_usd;
      const budgetMicros = Math.min(draft.budget_micros, configuredLimit ? Math.floor(configuredLimit * 1_000_000) : Infinity);
      if (budgetMicros < 1) return "budget" as const;
      await config.withAdmissionPin(generation.snapshotId, async () => {
        signal.throwIfAborted();
        if (stopped || !await bound.authorized()) return;
        await queue.submit({ taskId, workspaceId, runId: randomUUID(), configSnapshot: configIdentity(generation), inputDigest: digest,
          deadline: Date.now() + draft.timeout_seconds * 1_000, budgetMicros,
          plan: { objective: draft.objective, source, steps: draft.steps.map(step => ({ id: step.id,
            instruction: step.instruction, successCriteria: step.success_criteria, effect: "read_only",
            ...(step.depends_on !== undefined ? { dependsOn: step.depends_on } : {}) })) } });
      });
      const saved = await existing();
      if (!saved || saved.inputDigest !== digest) return "conflict" as const;
      wake();
      return view(saved);
    },
    async read(taskId: string, workspaceId: string) {
      const task = await queue.read(taskId, workspaceId);
      if (!task) return undefined;
      const receipts = await options.execution.ledger.readRun({ workspaceId, runId: task.runId });
      return { ...view(task), usage: summarizeLongTaskUsage(receipts) };
    },
    cancel: queue.cancel,
    async close() {
      stopped = true;
      clearInterval(timer);
      await worker.close();
    },
  };
}

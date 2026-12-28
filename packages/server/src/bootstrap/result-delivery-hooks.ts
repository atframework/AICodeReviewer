import { randomUUID } from "node:crypto";

import type { HookStep, PluginHost } from "@aicr/plugin-host";
import {
  createSdkError, digestStructured, ErrorCode, type AttemptId, type Call, type Outcome, type RunId,
} from "@aicr/plugin-sdk";
import type { Queue, StateStore } from "@aicr/plugin-sdk/contracts/storage";
import type { PresentationLimits } from "@aicr/plugin-sdk/contracts/output";
import {
  DELIVERY_OPERATIONS, RESULT_OPERATIONS, type ReviewHookInput, type ReviewHookResult, type ReviewHookSnapshot,
  type ReviewOperation, type ReviewOperationHooks,
} from "@aicr/review";

export const HOOK_ATTEMPTS = "review_hook_attempt";
const OPEN = "review_hook_open";
const LIMITS = new Set(["maxBodyBytes", "maxMessages", "maxImageBytes", "formats"]);
const NONE = new Set<string>();

export function validatePresentationPatch(previous: ReviewHookInput, effective: ReviewHookInput) {
  for (const field of ["maxBodyBytes", "maxMessages", "maxImageBytes"] as const) {
    const before = previous[field];
    const after = effective[field];
    if (after === before) continue;
    if (before === undefined || after === undefined || !Number.isSafeInteger(after) ||
        after < (field === "maxImageBytes" ? 0 : 1) || after > before) {
      throw createSdkError(ErrorCode.HookInvalidPatch, "errors.hook_budget_outside_scope");
    }
  }
  const formats = effective.formats;
  if (!previous.formats || !Array.isArray(formats) || formats.length > previous.formats.length ||
      new Set(formats).size !== formats.length || Array.from(formats).some((format) => !previous.formats!.includes(format))) {
    throw createSdkError(ErrorCode.HookInvalidPatch, "errors.hook_format_outside_scope");
  }
}

export interface ReviewHookAttempt {
  readonly runId: string;
  readonly workspaceUid: string;
  readonly operation: ReviewOperation;
  readonly operationId: string;
  readonly attemptId: string;
  readonly parentId?: string;
  readonly inputDigest: string;
  readonly channel?: string;
  readonly part?: "image" | "upload";
  readonly destination?: string;
  readonly revision: string;
  readonly generation: string;
  readonly fence: number;
  readonly leaseDigest?: string;
  readonly startedAt: number;
  readonly state: "started" | "interrupted" | "settled";
  readonly steps: readonly HookStep[];
  readonly outcome?: Outcome<ReviewHookResult>;
  readonly endedAt?: number;
  readonly initialLimits?: Partial<PresentationLimits>;
  readonly droppedSteps?: number;
  readonly hostMs?: number;
  readonly commitMs?: number;
  readonly afterFinishedAt?: number;
  readonly afterErrors?: readonly { readonly hookId: string; readonly code: string }[];
}

// The event is mandatory. Large diagnostic chains must not exhaust the delivery transaction.
function boundedSteps(steps: readonly HookStep[]) {
  let remaining = 48 * 1024;
  const kept: HookStep[] = [];
  for (const step of steps) {
    remaining -= Buffer.byteLength(JSON.stringify(step)) + 1;
    if (remaining < 0 || kept.length === 96) break;
    kept.push(step);
  }
  return { steps: kept, droppedSteps: steps.length - kept.length };
}

const lane = (runId: string, destination?: string) => runId + ":" + digestStructured(destination ?? null);
const reference = (runId: string, operation: ReviewOperation, destination?: string, part?: string) =>
  digestStructured([runId, operation, destination ?? null, ...(part ? [part] : [])]);

function parentId({ runId, destination, part, followsUpload, preparedForUpload }: ReviewHookInput, operation: ReviewOperation) {
  switch (operation) {
    case "result.validate": return undefined;
    case "result.commit": return reference(runId, "result.validate");
    case "delivery.prepare": return part === "image" ? reference(runId, "delivery.send", destination)
      : followsUpload ? reference(runId, "delivery.send", destination, "upload") : reference(runId, "result.commit");
    case "delivery.send": return reference(runId, "delivery.prepare", destination, preparedForUpload ? "upload" : part);
    case "delivery.reconcile": return reference(runId, "delivery.send", destination, part);
  }
}

function safeOutcome(outcome: Outcome<ReviewHookResult>): Outcome<ReviewHookResult> {
  if (outcome.state === "ok") return outcome;
  const { code, retryClass } = outcome.error;
  return { state: outcome.state, error: { code, retryClass, messageKey: code, args: {} } };
}

export function configureResultHooks(
  host: PluginHost, store: StateStore, now: () => number,
  recordPerformance?: (attempt: ReviewHookAttempt, call: Call) => Promise<void>,
  trials?: {
    commitAdmission: NonNullable<ReviewOperationHooks["commitAdmission"]>;
    observe: (event: Parameters<NonNullable<ReviewOperationHooks["observe"]>>[0] &
      { steps?: readonly HookStep[]; operationId?: string; attemptId?: string; parentId?: string; startedAt?: number }, call: Call) => void;
  },
  queue?: Queue,
): ReviewOperationHooks {
  // Generation IDs are process local. Only the same subscription graph can be rebound on restart.
  function resolveGeneration(snapshot: ReviewHookSnapshot, operations: readonly ReviewOperation[], call: Call) {
    const { workspaceId, workspaceUid } = call.scope;
    const matches = (generation: typeof snapshot.generation) =>
      host.getHookRevision(workspaceId, operations, generation) === snapshot.revision;
    const generation = matches(snapshot.generation) ? snapshot.generation : host.getActiveGeneration();
    if (!workspaceUid || !generation || !matches(generation)) {
      throw createSdkError(ErrorCode.Denied, "errors.review_hook_generation_unavailable");
    }
    return { workspaceId, workspaceUid, generation };
  }

  async function deadDelivery(runId: string, job: string, call: Call) {
    const { workspaceUid } = call.scope;
    if (!workspaceUid || !queue?.inspect) return false;
    let offset = 0;
    for (;;) {
      const page = await queue.inspect({ workspaceUid, status: "dead", query: runId, limit: 200, offset }, call);
      if (page.items.some((item) => item.workspace === workspaceUid && item.topic === "review.deliver" &&
          item.status === "dead" && item.key.startsWith(runId + ":") && digestStructured(item.jobId) === job)) return true;
      offset += page.items.length;
      if (!page.items.length || offset >= (page.total ?? offset)) return false;
    }
  }

  return {
    ...(trials && { commitAdmission: trials.commitAdmission, observe: trials.observe }),
    snapshot(workspace, operations, generation) {
      const selected = host.getHookGeneration(workspace, operations, generation);
      if (!selected) return;
      const revision = host.getHookRevision(workspace, operations, selected);
      return revision ? { generation: selected, revision } : undefined;
    },
    pinResult(snapshot, call) {
      const { generation } = resolveGeneration(snapshot, RESULT_OPERATIONS, call);
      const key = "result-" + randomUUID();
      host.acquireRunPin(key, call.scope.workspaceId, generation);
      return { snapshot: { ...snapshot, generation }, release: () => host.releaseRunPin(key) };
    },

    async recover(runId, destination, call) {
      // A manual caller must prove this exact job was dead-lettered. Both writes below
      // are version-guarded against a concurrent admin retry taking over the lane.
      const key = lane(runId, destination);
      const open = await store.read<{ key: string; job: string }>({ collection: OPEN, key }, call);
      if (!open) return;
      const takeover = call.queueLease
        ? digestStructured(call.queueLease.jobId) === open.value.job && call.fence > (open.fence ?? 0)
        : destination && await deadDelivery(runId, open.value.job, call);
      if (!takeover) {
        throw createSdkError(ErrorCode.Conflict, "errors.hook_attempt_in_progress");
      }
      const attempt = await store.read<ReviewHookAttempt>({ collection: HOOK_ATTEMPTS, key: open.value.key }, call);
      if (attempt?.value.state !== "started" || attempt.value.workspaceUid !== call.scope.workspaceUid ||
          attempt.value.runId !== runId || attempt.value.destination !== destination) {
        throw createSdkError(ErrorCode.Conflict, "errors.hook_attempt_invalid");
      }
      const unknown = attempt.value.operation === "delivery.send" || attempt.value.operation === "delivery.reconcile";
      const error = createSdkError(unknown ? ErrorCode.UncertainSideEffect : ErrorCode.Cancelled, "errors.hook_interrupted");
      const value: ReviewHookAttempt = {
        ...attempt.value, state: "interrupted", endedAt: now(),
        outcome: { state: unknown ? "unknown" : "cancelled", error: error.toFailure() },
      };
      await store.commit({ preconditions: [], mutations: [
        { collection: HOOK_ATTEMPTS, key: attempt.key, op: "put", value, expectedVersion: attempt.version },
        { collection: OPEN, key, op: "delete", expectedVersion: open.version },
      ] }, call);
    },

    async run(request, snapshot) {
      const { input, operation, call } = request;
      const { runId, channel, destination, formats, maxBodyBytes, maxImageBytes, maxMessages } = input;
      const operations = operation.startsWith("result.") ? RESULT_OPERATIONS : DELIVERY_OPERATIONS;
      const { workspaceId, workspaceUid, generation } = resolveGeneration(snapshot, operations, call);
      const operationId = reference(runId, operation, destination, input.part);
      const parent = parentId(input, operation);
      const attemptId = randomUUID() as AttemptId;
      const key = runId + ":" + attemptId;
      const openKey = lane(runId, destination);
      const pin = host.acquireRunPin(key, workspaceId, generation);
      try {
        const signal = AbortSignal.any([call.signal, pin.signal]);
        const scoped: Call = {
          ...call, operationId, logicalCallId: operationId, attemptId, signal, ...(parent && { parentId: parent }),
          scope: { ...call.scope, runId: runId as RunId, attemptId, generation, signal },
        };
        const started: ReviewHookAttempt = {
          runId, workspaceUid, operation, operationId, attemptId, generation, revision: snapshot.revision,
          ...(input.part && { part: input.part }),
          ...(parent && { parentId: parent }), ...(channel && { channel }), ...(destination && { destination }),
          inputDigest: digestStructured(input), fence: call.fence, startedAt: now(), state: "started", steps: [],
          ...(operation === "delivery.prepare" && formats && maxBodyBytes && maxMessages && maxImageBytes !== undefined &&
            { initialLimits: { formats, maxBodyBytes, maxMessages, maxImageBytes } }),
          ...(call.queueLease && { leaseDigest: digestStructured(call.queueLease.leaseId) }),
        };
        await store.commit({ preconditions: [], mutations: [
          { collection: HOOK_ATTEMPTS, key, op: "put", value: started, expectedVersion: null },
          { collection: OPEN, key: openKey, op: "put", value: { key, job: digestStructured(call.queueLease?.jobId ?? null) },
            expectedVersion: null },
        ] }, call);

        let hostStart: number | undefined;
        let commitMs: number | undefined;
        let before: readonly HookStep[] = [];
        let terminal: ReviewHookAttempt | undefined;
        const after: HookStep[] = [];
        const result = await host.runPairedOperation<ReviewHookInput, ReviewHookResult>(
          operation, input, scoped, async (effective) => {
            signal.throwIfAborted();
            hostStart = performance.now();
            return request.execute(effective, scoped);
          }, {
            allowedPatchFields: operation === "delivery.prepare" ? LIMITS : NONE,
            validatePatch: validatePresentationPatch,
            onStep(step) { if (step.phase === "after") after.push(step); },
            async settle(event, steps) {
              const commitStart = performance.now();
              before = steps;
              const business = request.transaction?.(event.outcome, hostStart !== undefined);
              terminal = { ...started, ...event, outcome: safeOutcome(event.outcome), state: "settled",
                ...(hostStart !== undefined && { hostMs: commitStart - hostStart }), ...boundedSteps(steps) };
              await store.commit({
                preconditions: business?.preconditions ?? [],
                mutations: [
                  ...business?.mutations ?? [],
                  { collection: HOOK_ATTEMPTS, key, op: "put", value: terminal, expectedVersion: 1 },
                  { collection: OPEN, key: openKey, op: "delete", expectedVersion: 1 },
                ],
                ...(business?.outbox && { outbox: business.outbox }),
              }, call);
              commitMs = performance.now() - commitStart;
            },
          },
        );
        if (!terminal?.outcome) throw createSdkError(ErrorCode.InternalError, "errors.hook_terminal_missing");
        // An observer cannot put a confirmed write back on the retry queue.
        const afterErrors = result.afterErrors.slice(0, 96).map(({ hookId, failure }) => ({ hookId, code: failure.code }));
        const steps = [...before, ...after];
        const value = { ...terminal, ...boundedSteps(steps), afterErrors, afterFinishedAt: now(),
          ...(commitMs !== undefined && { commitMs }) };
        await store.commit({ preconditions: [], mutations: [
          { collection: HOOK_ATTEMPTS, key, op: "put", value, expectedVersion: 2 },
        ] }, call).catch(() => {});
        await recordPerformance?.({ ...value, steps }, call).catch(() => {});
        try {
          trials?.observe({ operation, input, operationId, attemptId, ...(parent && { parentId: parent }),
            steps: before, startedAt: started.startedAt, executed: hostStart !== undefined, outcome: terminal.outcome }, call);
        } catch {
          // Discard a failed sample without retrying the settled operation.
        }
        return result.state === "ok" ? terminal.outcome : { state: result.state, error: result.error! };
      } finally {
        // Disposing the drained generation can fail after the business transaction settled.
        await host.releaseRunPin(key).catch(() => {});
      }
    },
  };
}

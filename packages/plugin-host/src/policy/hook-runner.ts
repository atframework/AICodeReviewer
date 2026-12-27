import {
  createSdkError,
  Decision,
  digestStructured,
  ErrorCode,
  NON_VETOABLE_OPERATIONS,
  PROTECTED_HOOK_FIELDS,
  toFailure,
  type AfterHandler,
  type AfterHookEvent,
  type BeforeHandler,
  type BeforeResult,
  type Call,
  type Failure,
  type HookName,
  type HookOperation,
  type HookPhase,
  type Outcome,
} from "@aicr/plugin-sdk";

export interface RegisteredHookEntry {
  readonly id: string;
  readonly instanceId: string;
  readonly version?: string;
  readonly revision?: string;
  readonly workspaceId: string;
  readonly hook: HookName;
  readonly order: number;
  readonly before: readonly string[];
  readonly after: readonly string[];
  readonly timeoutMs: number;
  readonly required: boolean;
  readonly composable: boolean;
  readonly handler: BeforeHandler | AfterHandler;
}

export interface HookStep {
  readonly instanceId: string;
  readonly version: string;
  readonly phase: HookPhase;
  readonly seq: number;
  readonly elapsedMs: number;
  readonly endedAt: number;
  readonly timeoutMs: number;
  readonly required: boolean;
  readonly decision: Decision | "ok" | "failed" | "timed_out" | "cancelled" | "skipped";
  readonly reasonCode?: string;
  readonly changes?: Readonly<Record<string, unknown>>;
}

export interface PairedOperationOptions<I, O> {
  readonly allowedPatchFields?: ReadonlySet<string>;
  readonly validatePatch?: (previous: I, effective: I) => void;
  readonly receiptRef?: (value: O) => string | undefined;
  /** Commit the operation and its terminal event atomically. Rejection stops dispatch. */
  readonly settle?: (event: AfterHookEvent<O>, steps: readonly HookStep[]) => Promise<void>;
  /** Best-effort diagnostics, including the observers that run after settlement. */
  readonly onStep?: (step: HookStep) => void;
}

export const REVIEW_HOOK_OPERATIONS: ReadonlySet<HookOperation> = new Set([
  "result.validate", "result.commit", "delivery.prepare", "delivery.send", "delivery.reconcile",
]);

export interface PairedOperationResult<O> {
  readonly state: Outcome<O>["state"];
  readonly value?: O;
  readonly error?: Failure;
  readonly effectiveInput: Readonly<Record<string, unknown>>;
  readonly afterErrors: readonly { readonly hookId: string; readonly failure: Failure }[];
  readonly auditEvents: readonly {
    readonly phase: "started" | "before_denied" | "executed" | "after_emitted";
    readonly operationId: string;
    readonly attemptId: string;
    readonly at: number;
  }[];
}

async function withTimeout<T>(
  invoke: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  parent?: AbortSignal,
): Promise<T> {
  const cancelled = () => createSdkError(ErrorCode.Cancelled, "errors.cancelled");
  const timedOut = () => createSdkError(ErrorCode.Timeout, "errors.hook_timeout", { args: { timeoutMs } });
  if (parent?.aborted) throw cancelled();
  if (timeoutMs <= 0) throw timedOut();

  const controller = new AbortController();
  let timer: NodeJS.Timeout;
  let onAbort: () => void;
  try {
    const start = performance.now();
    const result = await new Promise<T>((resolve, reject) => {
      timer = setTimeout(() => reject(timedOut()), timeoutMs);
      onAbort = () => reject(cancelled());
      parent?.addEventListener("abort", onAbort, { once: true });
      Promise.resolve(invoke(controller.signal)).then(resolve, reject);
    });
    if (parent?.aborted) throw cancelled();
    // A synchronous plugin can block the timer callback until after it returns.
    if (performance.now() - start >= timeoutMs) throw timedOut();
    return result;
  } finally {
    clearTimeout(timer!);
    parent?.removeEventListener("abort", onAbort!);
    controller.abort();
  }
}

function hookCall(call: Call, signal: AbortSignal, deadlineMs: number, phase: HookPhase, review: boolean): Call {
  if (!review) return { ...call, signal, scope: { ...call.scope, signal } };
  const { workspaceId, workspaceUid, instanceId, generation, runId, rootRunId, executionId, attemptId } = call.scope;
  // Never pass a queue lease, write credential, fence or idempotency key to a policy or observer.
  const scope = Object.freeze({
    workspaceId, instanceId, generation, deadlineMs, signal,
    ...(workspaceUid && { workspaceUid }), ...(runId && { runId }), ...(rootRunId && { rootRunId }),
    ...(executionId && { executionId }), ...(attemptId && { attemptId }),
  });
  return Object.freeze({
    scope, signal, deadlineMs, callId: call.callId, logicalCallId: call.logicalCallId,
    operationId: call.operationId, attemptId: call.attemptId, ...(call.parentId && { parentId: call.parentId }),
    permissionHandle: `perm-review-hook-${phase}`, fence: 0,
  });
}

function freezeSnapshot<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const item of Object.values(value)) freezeSnapshot(item);
  }
  return value;
}

function failureState(failure: Failure): "failed" | "timed_out" | "cancelled" {
  return failure.code === ErrorCode.Timeout ? "timed_out" : failure.code === ErrorCode.Cancelled ? "cancelled" : "failed";
}

function applyPatch<I extends Record<string, unknown>, O>(
  operation: HookOperation,
  entry: RegisteredHookEntry,
  result: Extract<BeforeResult, { action: "patch" }>,
  previous: I,
  digest: string,
  patchedKeys: Set<string>,
  options: PairedOperationOptions<I, O>,
) {
  if (NON_VETOABLE_OPERATIONS.has(operation)) {
    throw createSdkError(ErrorCode.Denied, "errors.hook_cannot_patch", { args: { operation } });
  }
  if (REVIEW_HOOK_OPERATIONS.has(operation) &&
      (operation !== "delivery.prepare" || !options.allowedPatchFields || !options.validatePatch)) {
    throw createSdkError(ErrorCode.HookInvalidPatch, "errors.hook_cannot_patch", { args: { operation } });
  }
  if (result.expectedDigest !== digest) {
    throw createSdkError(ErrorCode.HookInvalidPatch, "errors.hook_stale_digest");
  }
  const changes = result.changes;
  if (!changes || typeof changes !== "object" || Object.getPrototypeOf(changes) !== Object.prototype || !Object.keys(changes).length) {
    throw createSdkError(ErrorCode.HookInvalidPatch, "errors.hook_invalid_changes");
  }
  for (const field of Object.keys(changes)) {
    if (PROTECTED_HOOK_FIELDS.has(field) || field === "__proto__" || field === "constructor" || field === "prototype") {
      throw createSdkError(ErrorCode.HookInvalidPatch, "errors.hook_protected_field", { args: { field } });
    }
    if (options.allowedPatchFields && !options.allowedPatchFields.has(field)) {
      throw createSdkError(ErrorCode.HookInvalidPatch, "errors.hook_field_not_whitelisted", { args: { field } });
    }
    if (patchedKeys.has(field) && !entry.composable) {
      throw createSdkError(ErrorCode.HookInvalidPatch, "errors.hook_duplicate_patch_conflict", { args: { field } });
    }
  }
  const candidate = { ...previous, ...changes };
  options.validatePatch?.(previous, candidate);
  const nextDigest = digestStructured(candidate);
  for (const key of Object.keys(changes)) patchedKeys.add(key);
  return { candidate, nextDigest };
}

function sortHooksDeterministically(entries: readonly RegisteredHookEntry[]): RegisteredHookEntry[] {
  if (entries.length < 2 && !entries[0]?.after.length && !entries[0]?.before.length) return [...entries];
  // Deterministic ordering: explicit before/after relative constraints first,
  // then order descending, then instanceId ascending, then id ascending.
  const base = [...entries].sort(
    (a, b) =>
      b.order - a.order ||
      a.instanceId.localeCompare(b.instanceId) ||
      a.id.localeCompare(b.id),
  );
  const byInstance = new Map<string, string[]>();
  for (const { instanceId, id } of base) {
    const handlers = byInstance.get(instanceId) ?? [];
    handlers.push(id);
    byInstance.set(instanceId, handlers);
  }
  const edges = new Map<string, Set<string>>(base.map((e) => [e.id, new Set()]));
  const inDeg = new Map<string, number>(base.map((e) => [e.id, 0]));

  const link = (fromId: string, toId: string) => {
    if (fromId === toId) throw createSdkError(ErrorCode.DependencyCycle, "errors.hook_order_cycle");
    const set = edges.get(fromId);
    if (set && !set.has(toId)) {
      set.add(toId);
      inDeg.set(toId, (inDeg.get(toId) ?? 0) + 1);
    }
  };

  for (const entry of base) {
    for (const targetInstance of entry.before) {
      for (const id of byInstance.get(targetInstance) ?? []) link(entry.id, id);
    }
    for (const depInstance of entry.after) {
      for (const id of byInstance.get(depInstance) ?? []) link(id, entry.id);
    }
  }

  const byId = new Map(base.map((e) => [e.id, e]));
  const ready = base.filter((e) => (inDeg.get(e.id) ?? 0) === 0).map((e) => e.id);
  const sortReady = () => {
    ready.sort((aId, bId) => {
      const a = byId.get(aId)!;
      const b = byId.get(bId)!;
      return b.order - a.order || a.instanceId.localeCompare(b.instanceId) || a.id.localeCompare(b.id);
    });
  };
  sortReady();

  const result: RegisteredHookEntry[] = [];
  while (ready.length > 0) {
    const id = ready.shift()!;
    result.push(byId.get(id)!);
    for (const nextId of edges.get(id) ?? []) {
      const deg = (inDeg.get(nextId) ?? 1) - 1;
      inDeg.set(nextId, deg);
      if (deg === 0) {
        ready.push(nextId);
        sortReady();
      }
    }
  }

  if (result.length !== base.length) {
    throw createSdkError(ErrorCode.DependencyCycle, "errors.hook_order_cycle");
  }
  return result;
}

/**
 * Host paired hook pipeline & multi-semantic event dispatcher
 * (docs/design/plugin-platform/sdd.md §事件与失败语义, sdk.md §成对钩子).
 */
export class HookRunner {
  private readonly hooksByName = new Map<HookName, RegisteredHookEntry[]>();
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  register(entry: RegisteredHookEntry): () => void {
    const list = [...this.hooksByName.get(entry.hook) ?? [], entry];
    // Instance names may repeat across workspaces. Validate each affected graph
    // before publishing it, so a failed registration leaves no partial cycle.
    const workspaces = entry.workspaceId === "*" ? new Set(list.map((e) => e.workspaceId)) : [entry.workspaceId];
    for (const workspace of workspaces) {
      sortHooksDeterministically(list.filter((e) => e.workspaceId === workspace || e.workspaceId === "*"));
    }
    this.hooksByName.set(entry.hook, list);
    return () => {
      const current = this.hooksByName.get(entry.hook);
      if (!current) return;
      const idx = current.indexOf(entry);
      if (idx >= 0) current.splice(idx, 1);
    };
  }

  listHooks(hook: HookName, workspaceId: string): readonly RegisteredHookEntry[] {
    return sortHooksDeterministically((this.hooksByName.get(hook) ?? []).filter(
      (entry) => entry.workspaceId === workspaceId || entry.workspaceId === "*",
    ));
  }

  async runPaired<I extends Record<string, unknown>, O>(
    operation: HookOperation,
    input: I,
    call: Call,
    execute: (effectiveInput: I) => Promise<O>,
    options: PairedOperationOptions<I, O> = {},
  ): Promise<PairedOperationResult<O>> {
    const startedAt = this.now();
    const { operationId, attemptId } = call;
    const auditEvents: PairedOperationResult<O>["auditEvents"][number][] = [
      { phase: "started", operationId, attemptId, at: startedAt },
    ];
    const review = REVIEW_HOOK_OPERATIONS.has(operation);
    const signal = review ? AbortSignal.any([call.signal, call.scope.signal]) : call.signal;
    const deadline = Math.min(call.deadlineMs, call.scope.deadlineMs);
    const checkInterrupted = () => {
      if (review && signal.aborted) throw createSdkError(ErrorCode.Cancelled, "errors.cancelled");
      if (review && this.now() >= deadline) throw createSdkError(ErrorCode.Timeout, "errors.hook_timeout");
    };

    const steps: HookStep[] = [];
    const record = (entry: RegisteredHookEntry, phase: HookPhase, elapsedMs: number,
      detail: Pick<HookStep, "decision" | "reasonCode" | "changes">) => {
      const step: HookStep = {
        seq: steps.length + 1, phase, instanceId: entry.instanceId, version: entry.version ?? "unknown",
        elapsedMs, endedAt: this.now(), timeoutMs: entry.timeoutMs, required: entry.required, ...detail,
      };
      steps.push(step);
      if (!options.onStep) return;
      try {
        void Promise.resolve(options.onStep(structuredClone(step))).catch(() => {});
      } catch {
        // Diagnostics cannot veto the operation or replace its committed outcome.
      }
    };

    const before = this.listHooks(`${operation}.before`, call.scope.workspaceId);
    const after = this.listHooks(`${operation}.after`, call.scope.workspaceId);
    const inputDigest = digestStructured(input);
    let current = review ? structuredClone(input) : { ...input };
    let digest = inputDigest;
    const patchedKeys = new Set<string>();
    let outcome: Outcome<O> | undefined;

    for (const entry of before) {
      if (outcome || (review && (signal.aborted || this.now() >= deadline))) {
        record(entry, "before", 0, { decision: "skipped" });
        continue;
      }
      const started = performance.now();
      let elapsedMs: number | undefined;
      try {
        const timeout = review ? Math.min(entry.timeoutMs, deadline - this.now()) : entry.timeoutMs;
        const result = structuredClone(await withTimeout(
          (child) => (entry.handler as BeforeHandler)(
            { ...structuredClone(current), digest }, hookCall(call, child, this.now() + timeout, "before", review),
          ),
          timeout, signal,
        ));
        elapsedMs = performance.now() - started;
        checkInterrupted();
        switch (result?.action) {
          case Decision.Pass:
            record(entry, "before", elapsedMs, { decision: "pass" });
            break;
          case Decision.Deny: {
            if (NON_VETOABLE_OPERATIONS.has(operation)) {
              throw createSdkError(ErrorCode.Denied, "errors.hook_cannot_veto", { args: { operation } });
            }
            if (review && (typeof result.reasonCode !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,95}$/u.test(result.reasonCode))) {
              throw createSdkError(ErrorCode.InvalidContract, "errors.hook_invalid_decision");
            }
            outcome = { state: "denied", error: createSdkError(ErrorCode.HookDenied, result.reasonCode).toFailure() };
            auditEvents.push({ phase: "before_denied", operationId, attemptId, at: this.now() });
            record(entry, "before", elapsedMs, { decision: "deny", reasonCode: review ? ErrorCode.HookDenied : result.reasonCode });
            break;
          }
          case Decision.Patch: {
            const { candidate, nextDigest } = applyPatch(operation, entry, result, current, digest, patchedKeys, options);
            current = candidate;
            digest = nextDigest;
            record(entry, "before", elapsedMs, { decision: "patch", ...(review && { changes: structuredClone(result.changes) }) });
            break;
          }
          default:
            throw createSdkError(ErrorCode.InvalidContract, "errors.hook_invalid_decision");
        }
      } catch (error) {
        const failure = toFailure(error);
        const state = failureState(failure);
        record(entry, "before", elapsedMs ?? performance.now() - started, { decision: state, reasonCode: failure.code });
        // Only errors from optional enhancements can fall back to the last valid input.
        if (entry.required || (review && (failure.code === ErrorCode.Cancelled ||
            failure.code === ErrorCode.Denied || failure.code === ErrorCode.LostLease))) {
          outcome = { state, error: failure };
        }
      }
    }

    let receiptRef: string | undefined;
    if (!outcome) {
      try {
        checkInterrupted();
        const value = await execute(current);
        outcome = { state: "ok", value };
        receiptRef = options.receiptRef?.(value);
        auditEvents.push({ phase: "executed", operationId, attemptId, at: this.now() });
      } catch (error) {
        const failure = toFailure(error);
        const state = failure.code === ErrorCode.UncertainSideEffect ? "unknown" : failureState(failure);
        outcome = { state, error: failure };
      }
    }

    const event: AfterHookEvent<O> = {
      operationId, attemptId, inputDigest, outcome, startedAt, endedAt: this.now(), ...(receiptRef && { receiptRef }),
    };
    // Keep this outside both failure handlers. A commit that throws may have
    // succeeded on the server. It must never trigger a second terminal write.
    await options.settle?.(structuredClone(event), structuredClone(steps));

    const afterErrors: PairedOperationResult<O>["afterErrors"][number][] = [];
    for (const entry of after) {
      const started = performance.now();
      try {
        const snapshot = { ...structuredClone(event) };
        if (review && snapshot.outcome.state !== "ok") {
          // SDK failures can include adapter arguments and diagnostic references.
          const { code, retryClass } = snapshot.outcome.error;
          snapshot.outcome = { state: snapshot.outcome.state, error: { code, retryClass, messageKey: code, args: {} } };
        }
        // A cancelled attempt still has a terminal event. Observers have their
        // own short-lived context and never inherit the operation's write lease.
        await withTimeout((child) => (entry.handler as AfterHandler<O>)(
          freezeSnapshot(snapshot), hookCall(call, child, this.now() + entry.timeoutMs, "after", review),
        ), entry.timeoutMs, review ? undefined : signal);
        record(entry, "after", performance.now() - started, { decision: "ok" });
      } catch (error) {
        const failure = toFailure(error);
        afterErrors.push({ hookId: entry.id, failure });
        record(entry, "after", performance.now() - started, { decision: failureState(failure), reasonCode: failure.code });
      }
    }
    auditEvents.push({ phase: "after_emitted", operationId, attemptId, at: this.now() });
    return { ...outcome, effectiveInput: current, afterErrors, auditEvents };
  }
}

// ---------------------------------------------------------------------------
// Typed Event Dispatch Helpers (Select / Authorize / Observe)
// ---------------------------------------------------------------------------

export async function dispatchSelect<T>(
  candidates: readonly (() => Promise<T | null>)[],
  validate: (candidate: T) => boolean,
  fallback?: () => T,
): Promise<T> {
  for (const probe of candidates) {
    const candidate = await probe();
    if (candidate !== null && validate(candidate)) {
      return candidate;
    }
  }
  if (fallback) return fallback();
  throw createSdkError(ErrorCode.NotFound, "errors.select_no_candidate");
}

export async function dispatchAuthorize(
  policies: readonly { readonly id: string; readonly timeoutMs: number; readonly check: () => Promise<{ readonly allow: boolean; readonly reasonCode: string }> }[],
  signal: AbortSignal,
): Promise<{ readonly allow: boolean; readonly deniedBy?: string; readonly reasonCode: string }> {
  if (policies.length === 0) {
    return { allow: false, reasonCode: "default_deny_no_policy" };
  }
  for (const policy of policies) {
    try {
      const decision = await withTimeout(() => policy.check(), policy.timeoutMs, signal);
      if (!decision.allow) {
        return { allow: false, deniedBy: policy.id, reasonCode: decision.reasonCode };
      }
    } catch (err) {
      const failure = toFailure(err);
      return { allow: false, deniedBy: policy.id, reasonCode: failure.code };
    }
  }
  return { allow: true, reasonCode: "authorized" };
}

export class BoundedObserverQueue<T> {
  private readonly queue: T[] = [];
  private dropped = 0;
  private readonly maxSize: number;

  constructor(maxSize: number) {
    this.maxSize = maxSize;
  }

  enqueue(item: T): boolean {
    if (this.queue.length >= this.maxSize) {
      this.dropped += 1;
      return false;
    }
    this.queue.push(item);
    return true;
  }

  drain(): T[] {
    return this.queue.splice(0, this.queue.length);
  }

  get droppedCount(): number {
    return this.dropped;
  }

  get size(): number {
    return this.queue.length;
  }
}

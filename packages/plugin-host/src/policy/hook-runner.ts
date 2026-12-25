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
  type Call,
  type Failure,
  type HookName,
  type HookOperation,
  type Outcome,
} from "@aicr/plugin-sdk";

export interface RegisteredHookEntry {
  readonly id: string;
  readonly instanceId: string;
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

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    throw createSdkError(ErrorCode.Cancelled, "errors.cancelled");
  }
  return new Promise<T>((resolvePromise, rejectPromise) => {
    const onAbort = () => {
      clearTimeout(timer);
      rejectPromise(createSdkError(ErrorCode.Cancelled, "errors.cancelled"));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      rejectPromise(createSdkError(ErrorCode.Timeout, "errors.hook_timeout", { args: { timeoutMs } }));
    }, timeoutMs);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (val) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        resolvePromise(val);
      },
      (err) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        rejectPromise(err);
      },
    );
  });
}

function sortHooksDeterministically(entries: readonly RegisteredHookEntry[]): RegisteredHookEntry[] {
  // Deterministic ordering: explicit before/after relative constraints first,
  // then order descending, then instanceId ascending, then id ascending.
  const base = [...entries].sort(
    (a, b) =>
      b.order - a.order ||
      a.instanceId.localeCompare(b.instanceId) ||
      a.id.localeCompare(b.id),
  );
  const byInstance = new Map(base.map((e) => [e.instanceId, e]));
  const edges = new Map<string, Set<string>>(base.map((e) => [e.id, new Set()]));
  const inDeg = new Map<string, number>(base.map((e) => [e.id, 0]));

  const link = (fromId: string, toId: string) => {
    if (fromId === toId) return;
    const set = edges.get(fromId);
    if (set && !set.has(toId)) {
      set.add(toId);
      inDeg.set(toId, (inDeg.get(toId) ?? 0) + 1);
    }
  };

  for (const entry of base) {
    for (const targetInstance of entry.before) {
      const target = byInstance.get(targetInstance);
      if (target) link(entry.id, target.id);
    }
    for (const depInstance of entry.after) {
      const dep = byInstance.get(depInstance);
      if (dep) link(dep.id, entry.id);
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
    const list = this.hooksByName.get(entry.hook) ?? [];
    list.push(entry);
    // Validate ordering immediately so cycles are caught at stage/compile time.
    const sorted = sortHooksDeterministically(list);
    this.hooksByName.set(entry.hook, sorted);
    return () => {
      const current = this.hooksByName.get(entry.hook);
      if (!current) return;
      const idx = current.findIndex((item) => item.id === entry.id);
      if (idx >= 0) current.splice(idx, 1);
    };
  }

  listHooks(hook: HookName, workspaceId: string): readonly RegisteredHookEntry[] {
    return (this.hooksByName.get(hook) ?? []).filter(
      (entry) => entry.workspaceId === workspaceId || entry.workspaceId === "*",
    );
  }

  async runPaired<I extends Record<string, unknown>, O>(
    operation: HookOperation,
    input: I,
    call: Call,
    execute: (effectiveInput: I) => Promise<O>,
    options: {
      readonly allowedPatchFields?: ReadonlySet<string>;
      readonly validatePatch?: (previous: I, effective: I) => void;
      readonly receiptRef?: (value: O) => string | undefined;
    } = {},
  ): Promise<PairedOperationResult<O>> {
    const startedAt = this.now();
    const auditEvents: {
      readonly phase: "started" | "before_denied" | "executed" | "after_emitted";
      readonly operationId: string;
      readonly attemptId: string;
      readonly at: number;
    }[] = [{ phase: "started", operationId: call.operationId, attemptId: call.attemptId, at: startedAt }];

    const originalDigest = digestStructured(input);
    let currentInput: Record<string, unknown> = { ...input };
    let currentDigest = originalDigest;
    const patchedKeys = new Set<string>();
    const isNonVetoable = NON_VETOABLE_OPERATIONS.has(operation);

    const beforeHook = `${operation}.before` as HookName;
    const afterHook = `${operation}.after` as HookName;
    const beforeEntries = this.listHooks(beforeHook, call.scope.workspaceId);

    for (const entry of beforeEntries) {
      const prevInput = currentInput;
      const prevDigest = currentDigest;
      try {
        const result = await withTimeout(
          (entry.handler as BeforeHandler)({ ...currentInput, digest: currentDigest }, call),
          entry.timeoutMs,
          call.signal,
        );

        if (result.action === Decision.Deny) {
          if (isNonVetoable) {
            throw createSdkError(ErrorCode.Denied, "errors.hook_cannot_veto", { args: { operation } });
          }
          const failure = createSdkError(ErrorCode.HookDenied, result.reasonCode).toFailure();
          const endedAt = this.now();
          auditEvents.push({ phase: "before_denied", operationId: call.operationId, attemptId: call.attemptId, at: endedAt });
          const afterErrors = await this.emitAfter(afterHook, {
            operationId: call.operationId,
            attemptId: call.attemptId,
            inputDigest: originalDigest,
            outcome: { state: "denied", error: failure },
            startedAt,
            endedAt,
          }, call);
          auditEvents.push({ phase: "after_emitted", operationId: call.operationId, attemptId: call.attemptId, at: this.now() });
          return { state: "denied", error: failure, effectiveInput: currentInput, afterErrors, auditEvents };
        }

        if (result.action === Decision.Patch) {
          if (isNonVetoable) {
            throw createSdkError(ErrorCode.Denied, "errors.hook_cannot_patch", { args: { operation } });
          }
          if (result.expectedDigest !== currentDigest) {
            throw createSdkError(ErrorCode.HookInvalidPatch, "errors.hook_stale_digest");
          }
          const changes = result.changes as Record<string, unknown>;
          for (const key of Object.keys(changes)) {
            if (PROTECTED_HOOK_FIELDS.has(key)) {
              throw createSdkError(ErrorCode.HookInvalidPatch, "errors.hook_protected_field", { args: { field: key } });
            }
            if (options.allowedPatchFields && !options.allowedPatchFields.has(key)) {
              throw createSdkError(ErrorCode.HookInvalidPatch, "errors.hook_field_not_whitelisted", { args: { field: key } });
            }
            if (patchedKeys.has(key) && !entry.composable) {
              throw createSdkError(ErrorCode.HookInvalidPatch, "errors.hook_duplicate_patch_conflict", { args: { field: key } });
            }
          }
          const candidate = { ...currentInput, ...changes };
          options.validatePatch?.(currentInput as I, candidate as I);
          currentInput = candidate;
          currentDigest = digestStructured(currentInput);
          for (const key of Object.keys(changes)) patchedKeys.add(key);
        }
      } catch (error) {
        currentInput = prevInput;
        currentDigest = prevDigest;
        if (entry.required) {
          const failure = toFailure(error);
          const endedAt = this.now();
          const state = failure.code === ErrorCode.Timeout ? "timed_out" : failure.code === ErrorCode.Cancelled ? "cancelled" : "failed";
          const afterErrors = await this.emitAfter(afterHook, {
            operationId: call.operationId,
            attemptId: call.attemptId,
            inputDigest: originalDigest,
            outcome: { state, error: failure },
            startedAt,
            endedAt,
          }, call);
          auditEvents.push({ phase: "after_emitted", operationId: call.operationId, attemptId: call.attemptId, at: this.now() });
          return { state, error: failure, effectiveInput: currentInput, afterErrors, auditEvents };
        }
        // Optional non-required enhancement hook failure rolls back to previous valid snapshot.
      }
    }

    let outcome: Outcome<O>;
    let receiptRef: string | undefined;
    try {
      const value = await execute(currentInput as I);
      outcome = { state: "ok", value };
      receiptRef = options.receiptRef?.(value);
      auditEvents.push({ phase: "executed", operationId: call.operationId, attemptId: call.attemptId, at: this.now() });
    } catch (error) {
      const failure = toFailure(error);
      const state =
        failure.code === ErrorCode.Cancelled
          ? "cancelled"
          : failure.code === ErrorCode.Timeout
            ? "timed_out"
            : failure.code === ErrorCode.UncertainSideEffect
              ? "unknown"
              : "failed";
      outcome = { state, error: failure };
    }

    const endedAt = this.now();
    const afterErrors = await this.emitAfter(afterHook, {
      operationId: call.operationId,
      attemptId: call.attemptId,
      inputDigest: originalDigest,
      outcome,
      startedAt,
      endedAt,
      ...(receiptRef ? { receiptRef } : {}),
    }, call);
    auditEvents.push({ phase: "after_emitted", operationId: call.operationId, attemptId: call.attemptId, at: this.now() });

    return {
      state: outcome.state,
      ...(outcome.state === "ok" ? { value: outcome.value } : { error: outcome.error }),
      effectiveInput: currentInput,
      afterErrors,
      auditEvents,
    };
  }

  private async emitAfter<O>(
    afterHook: HookName,
    event: AfterHookEvent<O>,
    call: Call,
  ): Promise<{ readonly hookId: string; readonly failure: Failure }[]> {
    const errors: { readonly hookId: string; readonly failure: Failure }[] = [];
    const frozenEvent = Object.freeze({ ...event });
    const entries = this.listHooks(afterHook, call.scope.workspaceId);
    for (const entry of entries) {
      try {
        await withTimeout((entry.handler as AfterHandler<O>)(frozenEvent, call), entry.timeoutMs, call.signal);
      } catch (err) {
        // After-hook errors NEVER undo or retry committed side effects.
        errors.push({ hookId: entry.id, failure: toFailure(err) });
      }
    }
    return errors;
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
      const decision = await withTimeout(policy.check(), policy.timeoutMs, signal);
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

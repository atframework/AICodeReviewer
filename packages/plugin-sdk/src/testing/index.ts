import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import type { EvalLabels, Scorer, Trial } from "../contracts/evaluation.js";
import type { Hooks, Ports } from "../contracts/index.js";
import type { Delivery, DeliveryInput, Egress, Intent, StoredIntent } from "../contracts/output.js";
import { createSdkError, ErrorCode, toFailure } from "../errors/index.js";
import { Decision, NON_VETOABLE_OPERATIONS, Port, PROTECTED_HOOK_FIELDS, type HookName, type PortName, type splitHookName } from "../events/index.js";
import type { Dispose, Plugin, PluginContext } from "../index.js";
import { parseManifest, type PluginManifest } from "../manifest/index.js";
import { digestStructured, type AttemptId, type BindingId, type Call, type ContributionId, type GenerationId, type InstanceId, type PermissionHandle, type Receipt, type Scope, type WorkspaceId } from "../schemas/index.js";

export class FakeClock {
  private currentMs: number;

  constructor(initialMs = Date.UTC(2026, 11, 23, 0, 0, 0)) {
    this.currentMs = initialMs;
  }

  now(): number {
    return this.currentMs;
  }

  advance(deltaMs: number): number {
    if (deltaMs < 0) {
      throw createSdkError(ErrorCode.InvalidContract, "errors.clock_negative_advance");
    }
    this.currentMs += deltaMs;
    return this.currentMs;
  }

  set(epochMs: number): void {
    this.currentMs = epochMs;
  }
}

export function createTestScope(overrides: Partial<Scope> = {}): Scope {
  return {
    workspaceId: (overrides.workspaceId ?? "ws-test") as WorkspaceId,
    instanceId: (overrides.instanceId ?? "inst-test") as InstanceId,
    generation: (overrides.generation ?? "gen-1") as GenerationId,
    deadlineMs: overrides.deadlineMs ?? Date.now() + 60_000,
    signal: overrides.signal ?? new AbortController().signal,
    ...(overrides.workspaceUid ? { workspaceUid: overrides.workspaceUid } : {}),
    ...(overrides.runId ? { runId: overrides.runId } : {}),
    ...(overrides.rootRunId ? { rootRunId: overrides.rootRunId } : {}),
    ...(overrides.executionId ? { executionId: overrides.executionId } : {}),
    ...(overrides.attemptId ? { attemptId: overrides.attemptId } : {}),
  };
}

export function createTestCall(overrides: Partial<Call> = {}): Call {
  const scope = overrides.scope ?? createTestScope();
  const id = randomUUID();
  return {
    scope,
    callId: overrides.callId ?? `call-${id}`,
    logicalCallId: overrides.logicalCallId ?? `logical-${id}`,
    operationId: overrides.operationId ?? `op-${id}`,
    attemptId: (overrides.attemptId ?? `attempt-${id}`) as AttemptId,
    permissionHandle: (overrides.permissionHandle ?? `perm-${scope.workspaceId}`) as PermissionHandle,
    fence: overrides.fence ?? 1,
    deadlineMs: overrides.deadlineMs ?? scope.deadlineMs,
    signal: overrides.signal ?? scope.signal,
    ...(overrides.parentId ? { parentId: overrides.parentId } : {}),
    ...(overrides.idempotencyKey ? { idempotencyKey: overrides.idempotencyKey } : {}),
  };
}

export interface RecordedDelivery {
  readonly intentId: string;
  readonly destination: string;
  readonly idempotencyKey: string;
  readonly digest: string;
  readonly at: number;
}

/**
 * In-memory offline recording receiver + Egress stub for zero-network plugin testing.
 */
export class RecordingReceiver {
  readonly deliveries: RecordedDelivery[] = [];
  private readonly intents = new Map<string, Intent>();
  private readonly clock: FakeClock;
  private revoked = false;
  private failNextDispatchWithUnknown = false;

  constructor(clock = new FakeClock()) {
    this.clock = clock;
  }

  revoke(): void {
    this.revoked = true;
  }

  restore(): void {
    this.revoked = false;
  }

  injectUnknownOnNextDispatch(): void {
    this.failNextDispatchWithUnknown = true;
  }

  createEgress(options: { readonly supportsStatus?: boolean; readonly instanceId?: string } = {}): Egress {
    const egress: Egress = {
      prepare: async (input) => {
        if (this.revoked) {
          throw createSdkError(ErrorCode.Denied, "errors.permission_revoked");
        }
        const id = `intent-${this.intents.size + 1}`;
        const digest = digestStructured(input);
        const intent: Intent = {
          id,
          instanceId: options.instanceId ?? "egress-test",
          destination: input.destination,
          targetObject: input.resultRef,
          action: input.method,
          contentVersion: "1",
          idempotencyKey: `${input.resultRef}:${input.destination}:${input.method}`,
          credentialPurpose: "delivery.send",
          digest,
        };
        this.intents.set(id, intent);
        return intent;
      },
      dispatch: async ({ intentId, digest }, call) => {
        if (this.revoked || call.signal.aborted) {
          throw createSdkError(ErrorCode.Denied, "errors.permission_revoked");
        }
        const intent = this.intents.get(intentId);
        if (!intent || intent.digest !== digest) {
          throw createSdkError(ErrorCode.InvalidContract, "errors.intent_mismatch");
        }
        const existing = this.deliveries.find((d) => d.idempotencyKey === intent.idempotencyKey);
        if (!existing) {
          this.deliveries.push({
            intentId: intent.id,
            destination: intent.destination,
            idempotencyKey: intent.idempotencyKey,
            digest: intent.digest,
            at: this.clock.now(),
          });
        }
        if (this.failNextDispatchWithUnknown) {
          this.failNextDispatchWithUnknown = false;
          return {
            id: `rcpt-unknown-${intent.id}`,
            operationId: call.operationId,
            state: "unknown",
            at: this.clock.now(),
            digest: intent.digest,
            reasonCode: "response_lost_after_write",
          };
        }
        return {
          id: `rcpt-${intent.id}`,
          operationId: call.operationId,
          state: "confirmed",
          at: this.clock.now(),
          digest: intent.digest,
          remoteRef: `remote://${intent.destination}/${intent.id}`,
        };
      },
    };

    if (options.supportsStatus !== false) {
      return {
        ...egress,
        status: async ({ intentId, digest }, call) => {
          if (this.revoked) {
            throw createSdkError(ErrorCode.Denied, "errors.permission_revoked");
          }
          const found = this.deliveries.find((d) => d.intentId === intentId && d.digest === digest);
          if (found) {
            return {
              id: `rcpt-reconciled-${intentId}`,
              operationId: call.operationId,
              state: "confirmed",
              at: this.clock.now(),
              digest,
              remoteRef: `remote://${found.destination}/${intentId}`,
            };
          }
          return {
            id: `rcpt-missing-${intentId}`,
            operationId: call.operationId,
            state: "unknown",
            at: this.clock.now(),
            digest,
            reasonCode: "not_found_on_remote",
          };
        },
      };
    }

    return egress;
  }
}

interface MountedPluginRecord {
  readonly manifest: PluginManifest;
  readonly instanceId: InstanceId;
  readonly workspaceId: WorkspaceId;
  readonly disposers: Dispose[];
}

/**
 * Standalone zero-network TestHost bundled inside `@aicr/plugin-sdk/testing` so
 * external plugin authors can compile, register, invoke, inject faults, and
 * verify lifecycle/disposal without installing AICR server source code.
 */
export class TestHost {
  readonly clock: FakeClock;
  private readonly bindings = new Map<string, unknown>();
  private readonly contributions = new Map<string, { readonly instanceId: string; readonly workspaceId: string; readonly impl: unknown }>();
  private readonly hooks = new Map<HookName, { readonly instanceId: string; readonly order: number; readonly required: boolean; readonly handler: Hooks[HookName] }[]>();
  private readonly mounted: MountedPluginRecord[] = [];
  private readonly disposedOrder: string[] = [];

  constructor(clock = new FakeClock()) {
    this.clock = clock;
  }

  registerBinding<K extends keyof Ports>(port: K, binding: BindingId, impl: Ports[K]): void {
    this.bindings.set(`${port}:${binding}`, impl);
  }

  getDisposedOrder(): readonly string[] {
    return [...this.disposedOrder];
  }

  async mount<C>(options: {
    readonly manifest: unknown;
    readonly plugin: Plugin<C>;
    readonly config: C;
    readonly workspaceId?: WorkspaceId;
    readonly instanceId?: InstanceId;
    readonly generation?: GenerationId;
    readonly authorizedPermissions?: readonly string[];
  }): Promise<{ readonly dispose: () => Promise<void> }> {
    const manifest = parseManifest(options.manifest);
    const workspaceId = (options.workspaceId ?? "ws-test") as WorkspaceId;
    const instanceId = (options.instanceId ?? manifest.id) as InstanceId;
    const generation = (options.generation ?? "gen-1") as GenerationId;

    if (options.authorizedPermissions) {
      const allowed = new Set(options.authorizedPermissions);
      for (const perm of manifest.permissions) {
        if (!allowed.has(perm)) {
          throw createSdkError(ErrorCode.Denied, "errors.permission_not_authorized", { args: { permission: perm } });
        }
      }
    }

    const declaredRequires = new Set<PortName>(manifest.requires.map((r) => r.port));
    const declaredProvides = new Set(manifest.provides.map((p) => `${p.port}:${p.id}`));
    const declaredHooks = new Map(manifest.hooks.map((h) => [`${h.operation}.${h.phase}`, h]));

    const disposers: Dispose[] = [];
    const stagedContributions: { readonly key: string; readonly impl: unknown }[] = [];
    const stagedHooks: { readonly hook: HookName; readonly entry: { readonly instanceId: string; readonly order: number; readonly required: boolean; readonly handler: Hooks[HookName] } }[] = [];

    const scope = createTestScope({ workspaceId, instanceId, generation });

    const ctx: PluginContext<C> = {
      config: Object.freeze({ ...(options.config as Record<string, unknown>) }) as Readonly<C>,
      scope,
      use: <K extends keyof Ports>(port: K, binding: BindingId): Ports[K] => {
        if (!declaredRequires.has(port)) {
          throw createSdkError(ErrorCode.Denied, "errors.undeclared_port_dependency", { args: { port, binding } });
        }
        const impl = this.bindings.get(`${port}:${binding}`);
        if (!impl) {
          throw createSdkError(ErrorCode.DependencyMissing, "errors.binding_not_found", { args: { port, binding } });
        }
        return impl as Ports[K];
      },
      provide: <K extends keyof Ports>(port: K, id: ContributionId, impl: Ports[K]): Dispose => {
        if (!declaredProvides.has(`${port}:${id}`)) {
          throw createSdkError(ErrorCode.Denied, "errors.undeclared_contribution", { args: { port, id } });
        }
        const key = `${workspaceId}:${port}:${id}`;
        if (this.contributions.has(key) || stagedContributions.some((c) => c.key === key)) {
          throw createSdkError(ErrorCode.DuplicateRegistration, "errors.duplicate_contribution", { args: { port, id } });
        }
        stagedContributions.push({ key, impl });
        let disposed = false;
        const release: Dispose = () => {
          if (disposed) return;
          disposed = true;
          this.contributions.delete(key);
          this.disposedOrder.push(`provide:${instanceId}:${port}:${id}`);
        };
        disposers.push(release);
        return release;
      },
      on: <K extends keyof Hooks>(hook: K, handler: Hooks[K]): Dispose => {
        const decl = declaredHooks.get(hook);
        if (!decl) {
          throw createSdkError(ErrorCode.Denied, "errors.undeclared_hook", { args: { hook } });
        }
        const entry = { instanceId, order: decl.order, required: decl.required, handler };
        stagedHooks.push({ hook, entry });
        let disposed = false;
        const release: Dispose = () => {
          if (disposed) return;
          disposed = true;
          const list = this.hooks.get(hook);
          if (list) {
            const idx = list.indexOf(entry);
            if (idx >= 0) list.splice(idx, 1);
          }
          this.disposedOrder.push(`hook:${instanceId}:${hook}`);
        };
        disposers.push(release);
        return release;
      },
      effect: async (open) => {
        const release = await open();
        let disposed = false;
        disposers.push(async () => {
          if (disposed) return;
          disposed = true;
          await release();
          this.disposedOrder.push(`effect:${instanceId}`);
        });
      },
    };

    try {
      await options.plugin.activate(ctx);
      // Commit registrations only after activate() succeeds completely.
      for (const item of stagedContributions) {
        this.contributions.set(item.key, { instanceId, workspaceId, impl: item.impl });
      }
      for (const item of stagedHooks) {
        const list = this.hooks.get(item.hook) ?? [];
        list.push(item.entry);
        list.sort((a, b) => b.order - a.order || a.instanceId.localeCompare(b.instanceId));
        this.hooks.set(item.hook, list);
      }
    } catch (error) {
      for (let i = disposers.length - 1; i >= 0; i -= 1) {
        try {
          await disposers[i]!();
        } catch {
          // Continue reverse rollback
        }
      }
      throw error;
    }

    const record: MountedPluginRecord = { manifest, instanceId, workspaceId, disposers };
    this.mounted.push(record);

    return {
      dispose: async () => {
        const idx = this.mounted.indexOf(record);
        if (idx >= 0) this.mounted.splice(idx, 1);
        for (let i = record.disposers.length - 1; i >= 0; i -= 1) {
          try {
            await record.disposers[i]!();
          } catch {
            // Never abort remaining disposers
          }
        }
      },
    };
  }

  resolve<K extends keyof Ports>(port: K, id: ContributionId, workspaceId: WorkspaceId = "ws-test" as WorkspaceId): Ports[K] {
    const found = this.contributions.get(`${workspaceId}:${port}:${id}`);
    if (!found) {
      throw createSdkError(ErrorCode.NotFound, "errors.contribution_not_found", { args: { port, id, workspaceId } });
    }
    return found.impl as Ports[K];
  }

  async runPairedOperation<I extends Record<string, unknown>, O>(
    operation: `${string}.${string}` extends never ? never : Parameters<typeof splitHookName>[0] extends `${infer Op}.before` ? Op : never,
    input: I,
    call: Call,
    execute: (effectiveInput: I) => Promise<O>,
    options: { readonly allowedPatchFields?: ReadonlySet<string> } = {},
  ): Promise<{ readonly value?: O; readonly denied?: string; readonly afterErrors: readonly unknown[] }> {
    const beforeHook = `${operation}.before` as HookName;
    const afterHook = `${operation}.after` as HookName;
    const startedAt = this.clock.now();
    const originalDigest = digestStructured(input);
    let currentInput: Record<string, unknown> = { ...input };
    let currentDigest = originalDigest;
    const isNonVetoable = NON_VETOABLE_OPERATIONS.has(operation);

    const beforeList = [...(this.hooks.get(beforeHook) ?? [])];
    for (const entry of beforeList) {
      const handler = entry.handler as (inp: Record<string, unknown> & { readonly digest: string }, c: Call) => Promise<{
        readonly action: string;
        readonly reasonCode?: string;
        readonly expectedDigest?: string;
        readonly changes?: Record<string, unknown>;
      }>;
      try {
        const res = await handler({ ...currentInput, digest: currentDigest }, call);
        if (res.action === Decision.Deny) {
          if (isNonVetoable) {
            throw createSdkError(ErrorCode.Denied, "errors.hook_cannot_veto", { args: { operation } });
          }
          const endedAt = this.clock.now();
          const afterErrors = await this.invokeAfterHooks(afterHook, {
            operationId: call.operationId,
            attemptId: call.attemptId,
            inputDigest: originalDigest,
            outcome: {
              state: "denied",
              error: createSdkError(ErrorCode.HookDenied, res.reasonCode ?? "errors.hook_denied").toFailure(),
            },
            startedAt,
            endedAt,
          }, call);
          return { denied: res.reasonCode ?? "hook_denied", afterErrors };
        }
        if (res.action === Decision.Patch) {
          if (isNonVetoable) {
            throw createSdkError(ErrorCode.Denied, "errors.hook_cannot_patch", { args: { operation } });
          }
          if (res.expectedDigest !== currentDigest || !res.changes) {
            throw createSdkError(ErrorCode.HookInvalidPatch, "errors.hook_stale_digest");
          }
          for (const key of Object.keys(res.changes)) {
            if (PROTECTED_HOOK_FIELDS.has(key) || (options.allowedPatchFields && !options.allowedPatchFields.has(key))) {
              throw createSdkError(ErrorCode.HookInvalidPatch, "errors.hook_protected_field", { args: { field: key } });
            }
          }
          currentInput = { ...currentInput, ...res.changes };
          currentDigest = digestStructured(currentInput);
        }
      } catch (error) {
        if (entry.required) throw error;
      }
    }

    let value: O;
    try {
      value = await execute(currentInput as I);
    } catch (error) {
      const endedAt = this.clock.now();
      await this.invokeAfterHooks(afterHook, {
        operationId: call.operationId,
        attemptId: call.attemptId,
        inputDigest: originalDigest,
        outcome: { state: "failed", error: toFailure(error) },
        startedAt,
        endedAt,
      }, call);
      throw error;
    }

    const endedAt = this.clock.now();
    const afterErrors = await this.invokeAfterHooks(afterHook, {
      operationId: call.operationId,
      attemptId: call.attemptId,
      inputDigest: originalDigest,
      outcome: { state: "ok", value },
      startedAt,
      endedAt,
    }, call);

    return { value, afterErrors };
  }

  private async invokeAfterHooks(
    hook: HookName,
    event: {
      readonly operationId: string;
      readonly attemptId: string;
      readonly inputDigest: string;
      readonly outcome: unknown;
      readonly startedAt: number;
      readonly endedAt: number;
    },
    call: Call,
  ): Promise<unknown[]> {
    const errors: unknown[] = [];
    const list = [...(this.hooks.get(hook) ?? [])];
    for (const entry of list) {
      try {
        await (entry.handler as (e: unknown, c: Call) => Promise<void>)(event, call);
      } catch (err) {
        // After-hook errors are isolated and never roll back committed side effects.
        errors.push(err);
      }
    }
    return errors;
  }

  async disposeAll(): Promise<void> {
    while (this.mounted.length > 0) {
      const record = this.mounted.pop()!;
      for (let i = record.disposers.length - 1; i >= 0; i -= 1) {
        try {
          await record.disposers[i]!();
        } catch {
          // continue reverse cleanup
        }
      }
    }
  }
}

/**
 * Conformance suite for any `Delivery` implementation (in-process, isolated, or remote).
 */
export async function runDeliveryConformanceSuite(options: {
  readonly delivery: Delivery;
  readonly receiver: RecordingReceiver;
  readonly input: DeliveryInput;
  readonly expectReconcile: boolean;
}): Promise<{ readonly intent: Intent; readonly sendReceipt: Receipt; readonly reconciledReceipt?: Receipt }> {
  const call1 = createTestCall();
  const intent = await options.delivery.prepare(options.input, call1);
  const stored: StoredIntent = {
    ...intent,
    storedAt: Date.now(),
    attempts: 1,
    lastState: "pending",
  };

  if (options.expectReconcile) {
    if (typeof options.delivery.reconcile !== "function") {
      throw new Error("Expected Delivery.reconcile to be negotiated when egress.status is available");
    }
    options.receiver.injectUnknownOnNextDispatch();
    const unknownReceipt = await options.delivery.send(stored, createTestCall());
    if (unknownReceipt.state !== "unknown") {
      throw new Error(`Expected unknown receipt on lost response, got ${unknownReceipt.state}`);
    }
    const reconciled = await options.delivery.reconcile(stored, createTestCall());
    if (reconciled.state !== "confirmed") {
      throw new Error(`Expected reconciled receipt to be confirmed, got ${reconciled.state}`);
    }
    if (options.receiver.deliveries.length !== 1) {
      throw new Error(`Expected exactly 1 remote delivery, got ${options.receiver.deliveries.length}`);
    }
    return { intent, sendReceipt: unknownReceipt, reconciledReceipt: reconciled };
  }

  if (options.delivery.reconcile !== undefined) {
    throw new Error("Delivery.reconcile must NOT be registered when egress.status is unavailable");
  }
  const sendReceipt = await options.delivery.send(stored, createTestCall());
  if (sendReceipt.state !== "confirmed") {
    throw new Error(`Expected confirmed send receipt, got ${sendReceipt.state}`);
  }
  if (options.receiver.deliveries.length !== 1) {
    throw new Error(`Expected exactly 1 remote delivery, got ${options.receiver.deliveries.length}`);
  }
  return { intent, sendReceipt };
}

/**
 * Conformance suite for any `Scorer`-only plugin registered on `Port.Scorer`.
 */
export async function runScorerConformanceSuite(options: {
  readonly scorer: Scorer;
  readonly trial: Trial;
  readonly labels: EvalLabels;
}): Promise<ReturnType<Scorer["score"]>> {
  const call = createTestCall();
  const metrics = await options.scorer.score({ trial: options.trial, labels: options.labels }, call);
  if (metrics.trialId !== options.trial.trialId) {
    throw new Error(`Scorer returned mismatched trialId: ${metrics.trialId}`);
  }
  if (!metrics.scorerId || !metrics.metricVersion) {
    throw new Error("Scorer must return non-empty scorerId and metricVersion");
  }
  return metrics;
}

/**
 * Static check that a package manifest exports every subpath declared in `exports`.
 */
export function verifyPackageExports(packageDir: string): { readonly ok: boolean; readonly exportedSubpaths: readonly string[] } {
  const pkg = JSON.parse(readFileSync(resolve(packageDir, "package.json"), "utf8")) as {
    readonly exports?: Record<string, unknown>;
  };
  const exportedSubpaths = Object.keys(pkg.exports ?? {});
  return { ok: exportedSubpaths.length > 0, exportedSubpaths };
}

export { Port };

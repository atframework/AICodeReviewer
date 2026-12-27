import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it, vi } from "vitest";

import {
  createSdkError,
  Decision,
  definePlugin,
  digestStructured,
  ErrorCode,
  Hook,
  Port,
  type AfterHookEvent,
  type Call,
  type BindingId,
  type ContributionId,
  type GenerationId,
  type HookName,
  type Hooks,
  type InstanceId,
  type WorkspaceId,
} from "@aicr/plugin-sdk";
import type { Delivery } from "@aicr/plugin-sdk/contracts/output";
import { readAndValidateManifestFile, type PluginLockfile, type PluginManifest } from "@aicr/plugin-sdk/manifest";
import {
  createTestCall,
  createTestScope,
  FakeClock,
  RecordingReceiver,
  runDeliveryConformanceSuite,
} from "@aicr/plugin-sdk/testing";

import {
  BoundedObserverQueue,
  compileDependencyGraph,
  createHost,
  dispatchAuthorize,
  dispatchSelect,
  HookRunner,
  type HookStep,
  type RegisteredHookEntry,
  validateLock,
} from "@aicr/plugin-host";
import httpOutputPlugin, { Output as HttpOutputId } from "@aicr/plugin-output-http";

const REPO_ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const HTTP_PLUGIN_DIR = resolve(REPO_ROOT, "plugins/output/http");

function makeManifest(overrides: Partial<PluginManifest> & { readonly id: string }): PluginManifest {
  return {
    id: overrides.id,
    version: overrides.version ?? "1.0.0",
    sdk: overrides.sdk ?? "^1.0.0",
    wire: overrides.wire ?? [1],
    entry: overrides.entry ?? "./dist/index.js",
    provides: overrides.provides ?? [],
    requires: overrides.requires ?? [],
    permissions: overrides.permissions ?? [],
    hooks: overrides.hooks ?? [],
    templates: overrides.templates ?? [],
    prompts: overrides.prompts ?? [],
    locales: overrides.locales ?? {},
    data: overrides.data ?? [],
  };
}

function makeLock(entries: PluginLockfile["plugins"]): PluginLockfile {
  return {
    lockVersion: 1,
    sdkVersion: "1.0.0",
    plugins: entries,
  };
}

const VALID_DIGEST_A = `sha256:${"a".repeat(64)}`;
const VALID_DIGEST_B = `sha256:${"b".repeat(64)}`;

const reviewOperations = ["result.validate", "result.commit", "delivery.prepare", "delivery.send", "delivery.reconcile"] as const;

function register<K extends HookName>(
  runner: HookRunner, hook: K, id: string, handler: Hooks[K], options: Partial<RegisteredHookEntry> = {},
) {
  return runner.register({
    id, hook, instanceId: id, workspaceId: "ws-test", version: "1.0.0",
    order: 0, before: [], after: [], timeoutMs: 1000, required: true, composable: false,
    handler, ...options,
  });
}

describe("review policy subscriptions and terminal events", () => {
  const manifest = makeManifest({
    id: "aicr.policy.review",
    hooks: reviewOperations.flatMap((operation) => [
      { operation, phase: "before", order: 1, timeoutMs: 500, required: true, permissions: [] },
      { operation, phase: "after", order: 1, timeoutMs: 500, required: false, permissions: [] },
    ]),
  });
  const lock = {
    pluginId: manifest.id, version: manifest.version, digest: VALID_DIGEST_A, trust: "in_process" as const,
    allowedPermissions: [], allowedWorkspaces: ["ws-test", "ws-other"], allowedDestinations: [],
  };

  it("pins the effective workspace policy across generations without random IDs or exposed configuration", async () => {
    const host = createHost();
    const trace: string[] = [];
    const seen: Call[] = [];
    const observations: AfterHookEvent[] = [];
    const plugin = definePlugin({
      async activate(ctx) {
        for (const op of reviewOperations) {
          ctx.on(`${op}.before`, async (input, call) => {
            trace.push(`${ctx.scope.workspaceId}:before`);
            seen.push(call);
            (input.nested as { count: number }).count = 42;
            return { action: Decision.Pass };
          });
          ctx.on(`${op}.after`, async (event, call) => {
            trace.push(`${ctx.scope.workspaceId}:after`);
            seen.push(call);
            observations.push(event);
            if (event.outcome.state === "ok") {
              const value = event.outcome.value as { receipt: { status: string } };
              value.receipt.status = "forged";
            }
          });
          ctx.on(`${op}.after`, async (event) => {
            trace.push("next");
            observations.push(event);
          });
        }
      },
    });
    async function stage(generation: string, limit = 1, digest = VALID_DIGEST_A, version = manifest.version) {
      await host.stage({
        generation, lockfile: makeLock([{ ...lock, digest, version }]),
        instances: ["ws-test", "ws-other"].map((workspaceId) => ({
          workspaceId, instanceId: "policy", digest, manifest: { ...manifest, version }, plugin,
          config: { privateValue: "secret-value", limit: workspaceId === "ws-test" ? limit : generation },
        })),
      });
    }
    await stage("gen-1");
    await host.publish({ generation: "gen-1", expectedGeneration: null });
    const pin = host.acquireRunPin("review-1", "ws-test");
    const revision = host.getHookRevision("ws-test", reviewOperations);
    expect(revision).toMatch(/^[a-f0-9]{64}$/u);
    expect(host.getHookRevision("ws-test", ["tool.invoke"])).toBeUndefined();
    expect(host.getHookRevision("ws-other", reviewOperations)).not.toBe(revision);
    await stage("same-policy");
    expect(host.getHookRevision("ws-test", [...reviewOperations].reverse(), "same-policy")).toBe(revision);
    await stage("changed-code", 1, VALID_DIGEST_B);
    await stage("changed-version", 1, VALID_DIGEST_A, "2.0.0");
    await stage("changed-config", 2);
    for (const generation of ["changed-code", "changed-version", "changed-config"]) {
      expect(host.getHookRevision("ws-test", reviewOperations, generation)).not.toBe(revision);
    }
    await host.publish({ generation: "changed-config", expectedGeneration: "gen-1" });
    expect(host.getHookRevision("ws-test", reviewOperations, pin.generation)).toBe(revision);
    for (const operation of reviewOperations) {
      trace.length = observations.length = seen.length = 0;
      const steps: HookStep[] = [];
      const call = {
        ...createTestCall({ operationId: operation, idempotencyKey: "write-key", signal: pin.signal }),
        queueLease: { jobId: "job", leaseId: "write-lease", holderId: "worker", fence: 1 },
      };
      const input = { nested: { count: 1 } };
      const expected = { receipt: { status: "unknown" } };
      const result = await host.runPairedOperation(operation, input, call, async (effective) => {
        trace.push("execute");
        return { receipt: { status: effective.nested.count === 1 ? "unknown" : "corrupted" } };
      }, {
        receiptRef: () => "receipt-1",
        settle: async (event, before) => {
          expect(before).toEqual(steps);
          expect(event).toMatchObject({ operationId: operation, attemptId: call.attemptId, receiptRef: "receipt-1",
            inputDigest: digestStructured(input), outcome: { state: "ok", value: expected } });
          await Promise.resolve();
          trace.push("commit");
        },
        onStep(step) {
          steps.push(step);
          throw new Error("metrics unavailable");
        },
      });
      expect(trace).toEqual(["ws-test:before", "execute", "commit", "ws-test:after", "next"]);
      expect(result).toMatchObject({ state: "ok", value: expected });
      expect(input.nested.count).toBe(1);
      expect(result.afterErrors).toHaveLength(1);
      expect(observations[0]).not.toBe(observations[1]);
      expect(observations[1]?.outcome).toEqual({ state: "ok", value: expected });
      expect(steps.map((step) => [step.seq, step.decision])).toEqual([[1, "pass"], [2, "failed"], [3, "ok"]]);
      for (const step of steps) {
        expect(step).toMatchObject({ instanceId: "policy", version: "1.0.0", timeoutMs: 500 });
        expect(step.elapsedMs).toBeGreaterThanOrEqual(0);
      }
      for (const context of seen) {
        expect(context.scope).not.toBe(call.scope);
        expect(context.signal).not.toBe(pin.signal);
        expect(context.signal.aborted).toBe(true);
        expect(context.queueLease).toBeUndefined();
        expect(context.idempotencyKey).toBeUndefined();
        expect(context.permissionHandle).not.toBe(call.permissionHandle);
        expect(context.fence).toBe(0);
      }
    }
    host.revokeAuthorization({ workspaceId: "ws-test", instanceId: "policy", reason: "policy revoked" });
    const execute = vi.fn(async () => "sent");
    const settle = vi.fn(async () => {});
    const revoked = await host.runPairedOperation("delivery.send", {}, createTestCall(), execute, { settle });
    expect(revoked.error?.code).toBe(ErrorCode.Denied);
    expect(execute).not.toHaveBeenCalled();
    expect(settle).toHaveBeenCalledTimes(1);
    await host.releaseRunPin("review-1");
    expect(host.getHookRevision("ws-test", reviewOperations, pin.generation)).toBeUndefined();
    await host.dispose();
  });

  it("rejects a generation that silently dropped a required review policy", async () => {
    const host = createHost();
    await expect(host.stage({
      generation: "missing", lockfile: makeLock([lock]),
      instances: [{ workspaceId: "ws-test", instanceId: "policy", manifest, digest: VALID_DIGEST_A,
        config: {}, plugin: definePlugin({ async activate() {} }) }],
    })).rejects.toThrow("errors.required_hook_unavailable");
    await host.dispose();
  });

  it("keeps a released mandatory registration fail-closed and settles a revoked caller", async () => {
    const host = createHost();
    let release: (() => void | Promise<void>) | undefined;
    await host.stage({
      generation: "gen-1", lockfile: makeLock([lock]),
      instances: [{ workspaceId: "ws-test", instanceId: "policy", digest: VALID_DIGEST_A, config: {},
        manifest: { ...manifest, hooks: manifest.hooks.filter((h) => h.operation === "delivery.send") },
        plugin: definePlugin({ async activate(ctx) {
          release = ctx.on(Hook.DeliverySendBefore, async () => ({ action: Decision.Pass }));
        } }) }],
    });
    await host.publish({ generation: "gen-1", expectedGeneration: null });
    await release!();
    expect(host.getHookRevision("ws-test", reviewOperations)).toBeDefined();
    const execute = vi.fn(async () => "sent");
    const settle = vi.fn(async () => {});
    const result = await host.runPairedOperation("delivery.send", {}, createTestCall(), execute, { settle });
    expect(result.error?.messageKey).toBe("errors.required_hook_unavailable");
    host.revokeAuthorization({ workspaceId: "ws-test", reason: "removed" });
    const revoked = await host.runPairedOperation("result.validate", {}, createTestCall(), execute, { settle });
    expect(revoked.error?.code).toBe(ErrorCode.Denied);
    expect(settle).toHaveBeenCalledTimes(2);
    expect(execute).not.toHaveBeenCalled();
    await host.dispose();
  });
});

describe("review policy decisions and isolation", () => {
  it("sorts by workspace, preserves the last valid digest and only records accepted changes", async () => {
    const runner = new HookRunner();
    const steps: HookStep[] = [];
    const input = { maxMessages: 2, formats: ["ascii", "png"] };
    const accepted = { maxMessages: 1, formats: ["ascii", "png"] };
    const hook = Hook.DeliveryPrepareBefore;
    const observed: string[] = [];
    register(runner, hook, "limit", async ({ digest }) => ({
      action: Decision.Patch, expectedDigest: digest, changes: { maxMessages: 1 },
    }), { before: ["format"] });
    register(runner, hook, "format", async ({ digest }) => {
      observed.push(digest);
      return { action: Decision.Patch, expectedDigest: digest, changes: { formats: ["ascii"] } };
    }, { order: 50 });
    register(runner, hook, "limit-other", async () => ({ action: Decision.Pass }),
      { workspaceId: "ws-other", instanceId: "limit", after: ["format"] });
    register(runner, hook, "format-other", async () => ({ action: Decision.Pass }),
      { workspaceId: "ws-other", instanceId: "format" });
    expect(() => register(runner, hook, "cycle", async () => ({ action: Decision.Pass }),
      { after: ["format"], before: ["limit"] })).toThrow(ErrorCode.DependencyCycle);
    register(runner, hook, "stale", async (payload) => {
      (payload.formats as string[]).push("injected");
      return { action: Decision.Patch, expectedDigest: digestStructured(input), changes: { formats: ["png"] } };
    }, { required: false, order: 80, after: ["limit"] });
    register(runner, hook, "duplicate", async ({ digest }) => ({
      action: Decision.Patch, expectedDigest: digest, changes: { maxMessages: 1 },
    }), { required: false, after: ["format"] });
    register(runner, hook, "wider", async ({ digest }) => ({
      action: Decision.Patch, expectedDigest: digest, changes: { maxMessages: 2 },
    }), { required: false, composable: true, after: ["duplicate"] });
    const result = await runner.runPaired("delivery.prepare", input, createTestCall(), async (effective) => effective, {
      allowedPatchFields: new Set(["maxMessages", "formats"]),
      validatePatch: (previous, next) => {
        if (next.maxMessages > previous.maxMessages) throw createSdkError(ErrorCode.HookInvalidPatch, "too_many");
      },
      onStep(step) {
        steps.push(step);
        if (step.changes?.formats) (step.changes.formats as string[]).push("diagnostics-only");
      },
      async settle(_event, before) {
        expect(before[2]?.changes).toEqual({ formats: ["ascii"] });
      },
    });
    expect(observed).toEqual([digestStructured(accepted)]);
    expect(result.value).toEqual({ maxMessages: 1, formats: ["ascii"] });
    expect(steps.map((step) => [step.instanceId, step.decision])).toEqual([
      ["limit", "patch"], ["stale", "failed"], ["format", "patch"], ["duplicate", "failed"], ["wider", "failed"],
    ]);
    expect(steps.filter((step) => step.decision === "failed").every((step) =>
      step.reasonCode === ErrorCode.HookInvalidPatch && !step.changes)).toBe(true);
  });

  it.each(reviewOperations)("blocks an unvalidated patch before executing %s", async (operation) => {
    const runner = new HookRunner();
    register(runner, `${operation}.before`, "patch", async ({ digest }) => ({
      action: Decision.Patch, expectedDigest: digest, changes: { maxMessages: 1 },
    }));
    const execute = vi.fn(async () => "sent");
    const settle = vi.fn(async () => {});
    const result = await runner.runPaired(operation, { maxMessages: 2 }, createTestCall(), execute, {
      settle, allowedPatchFields: new Set(["maxMessages"]),
      ...(operation !== "delivery.prepare" && { validatePatch() {} }),
    });
    expect(result.error?.code).toBe(ErrorCode.HookInvalidPatch);
    expect(execute).not.toHaveBeenCalled();
    expect(settle).toHaveBeenCalledOnce();
  });

  it.each(["deny", "invalid", "timeout", "cancelled", "lost_lease"] as const)(
    "stops on %s and settles once before a fresh observer context",
    async (scenario) => {
      const runner = new HookRunner();
      const controller = new AbortController();
      const trace: string[] = [];
      const steps: HookStep[] = [];
      const execute = vi.fn(async () => "committed");
      const call = createTestCall({ signal: controller.signal });
      let child: AbortSignal | undefined;
      register(runner, Hook.ResultCommitBefore, "guard", async (_input, context) => {
        child = context.signal;
        switch (scenario) {
          case "deny": return { action: Decision.Deny, reasonCode: "blocked" };
          case "invalid": return { action: "allow" } as never;
          case "timeout": return new Promise<never>(() => {});
          case "cancelled": controller.abort("private-reason"); return { action: Decision.Pass };
          case "lost_lease": throw createSdkError(ErrorCode.LostLease, "private", { args: { lease: "private" } });
        }
      }, { timeoutMs: scenario === "timeout" ? 5 : 500, required: scenario === "timeout" || scenario === "invalid" });
      register(runner, Hook.ResultCommitBefore, "later", async () => {
        trace.push("unexpected");
        return { action: Decision.Pass };
      });
      register(runner, Hook.ResultCommitAfter, "audit", async (event, context) => {
        trace.push(`after:${event.outcome.state}`);
        expect(context.signal.aborted).toBe(false);
        expect(JSON.stringify(event)).not.toContain("private");
      });
      const result = await runner.runPaired("result.commit", {}, call, execute, {
        settle: async (event, before) => {
          trace.push(`settle:${event.outcome.state}`);
          expect(before).toEqual(steps);
          expect(before[1]?.decision).toBe("skipped");
        },
        onStep: (step) => steps.push(step),
      });
      const state = { deny: "denied", invalid: "failed", timeout: "timed_out", cancelled: "cancelled", lost_lease: "failed" }[scenario];
      expect(child?.aborted).toBe(true);
      expect(execute).not.toHaveBeenCalled();
      expect(result.state).toBe(state);
      expect(result.afterErrors).toEqual([]);
      expect(trace).toEqual([`settle:${state}`, `after:${state}`]);
      expect(steps.map((step) => step.decision)).toEqual([scenario === "deny" ? "deny" : state, "skipped", "ok"]);
    },
  );

  it.each([
    [ErrorCode.UncertainSideEffect, "unknown"], [ErrorCode.Cancelled, "cancelled"],
    [ErrorCode.Timeout, "timed_out"], [ErrorCode.InternalError, "failed"],
  ] as const)("preserves %s across observer timeout", async (code, expected) => {
    const runner = new HookRunner();
    const trace: string[] = [];
    register(runner, Hook.DeliverySendAfter, "timeout", async () => new Promise<never>(() => {}), { timeoutMs: 5 });
    const outcome = await runner.runPaired("delivery.send", {}, createTestCall(), async () => {
      trace.push("sent");
      throw createSdkError(code, "adapter_failed");
    }, {
      settle: async (event) => { trace.push(event.outcome.state); },
      onStep: (step) => trace.push(step.decision),
    });
    expect(trace).toEqual(["sent", expected, "timed_out"]);
    expect(outcome.state).toBe(expected);
    expect(outcome.afterErrors[0]?.failure.code).toBe(ErrorCode.Timeout);
  });

  it.each(["ok", "denied", "failed"])("propagates persistence failure once and suppresses observers on %s", async (state) => {
    const runner = new HookRunner();
    const execute = vi.fn(async () => "prepared");
    const after = vi.fn(async () => {});
    const settle = vi.fn(async () => { throw new Error("commit failed"); });
    register(runner, Hook.DeliveryPrepareBefore, "guard", async () => {
      if (state === "denied") return { action: Decision.Deny, reasonCode: "blocked" };
      if (state === "failed") throw new Error("plugin unavailable");
      return { action: Decision.Pass };
    }, { required: state === "failed" });
    register(runner, Hook.DeliveryPrepareAfter, "observer", after);
    await expect(runner.runPaired("delivery.prepare", {}, createTestCall(), execute, { settle })).rejects.toThrow("commit failed");
    expect(execute).toHaveBeenCalledTimes(state === "ok" ? 1 : 0);
    expect(settle).toHaveBeenCalledOnce();
    expect(after).not.toHaveBeenCalled();
  });
});

describe("@aicr/plugin-host: lockfile, dependency graph, Cordis lifecycle, hooks, and isolated RPC", () => {
  it("validates lockfile digests, SDK/wire compatibility, permissions, and workspace boundaries", () => {
    const manifest = makeManifest({
      id: "aicr.test.alpha",
      permissions: ["delivery.send"],
    });
    const lock = makeLock([
      {
        pluginId: "aicr.test.alpha",
        version: "1.0.0",
        digest: VALID_DIGEST_A,
        trust: "in_process",
        allowedPermissions: ["delivery.send"],
        allowedWorkspaces: ["ws-a"],
        allowedDestinations: [],
      },
    ]);

    expect(
      validateLock(lock, [{ manifest, digest: VALID_DIGEST_A, workspaceId: "ws-a", instanceId: "i1" }]).valid,
    ).toBe(true);

    // Digest mismatch
    expect(() =>
      validateLock(lock, [{ manifest, digest: VALID_DIGEST_B, workspaceId: "ws-a", instanceId: "i1" }]),
    ).toThrow(new RegExp(ErrorCode.VersionMismatch, "u"));

    // Unauthorized workspace
    expect(() =>
      validateLock(lock, [{ manifest, digest: VALID_DIGEST_A, workspaceId: "ws-evil", instanceId: "i1" }]),
    ).toThrow(new RegExp(ErrorCode.Denied, "u"));

    // Unapproved permission
    const greedy = makeManifest({ id: "aicr.test.alpha", permissions: ["delivery.send", "admin.write"] });
    expect(() =>
      validateLock(lock, [{ manifest: greedy, digest: VALID_DIGEST_A, workspaceId: "ws-a", instanceId: "i1" }]),
    ).toThrow(new RegExp(ErrorCode.Denied, "u"));
  });

  it("detects missing dependencies, version mismatches, duplicate registrations, cycles, and enforces deterministic order", () => {
    const a = makeManifest({
      id: "aicr.dep.a",
      provides: [{ port: Port.Egress, id: "e1", version: 1 }],
      requires: [{ port: Port.Output, version: 1 }],
    });
    const b = makeManifest({
      id: "aicr.dep.b",
      provides: [{ port: Port.Output, id: "o1", version: 1 }],
      requires: [{ port: Port.Egress, version: 1 }],
    });

    // Cycle detection with full chain
    expect(() =>
      compileDependencyGraph([
        { nodeKey: "ws/a", workspaceId: "ws", instanceId: "a", manifest: a, priority: 0, before: [], after: [] },
        { nodeKey: "ws/b", workspaceId: "ws", instanceId: "b", manifest: b, priority: 0, before: [], after: [] },
      ]),
    ).toThrow(new RegExp(ErrorCode.DependencyCycle, "u"));

    // Missing required dependency
    const needy = makeManifest({ id: "aicr.dep.needy", requires: [{ port: Port.BlobStore, version: 1 }] });
    expect(() =>
      compileDependencyGraph([
        { nodeKey: "ws/n", workspaceId: "ws", instanceId: "n", manifest: needy, priority: 0, before: [], after: [] },
      ]),
    ).toThrow(new RegExp(ErrorCode.DependencyMissing, "u"));

    // Duplicate contribution rejection
    const dup1 = makeManifest({ id: "aicr.dup.one", provides: [{ port: Port.Scorer, id: "same", version: 1 }] });
    const dup2 = makeManifest({ id: "aicr.dup.two", provides: [{ port: Port.Scorer, id: "same", version: 1 }] });
    expect(() =>
      compileDependencyGraph([
        { nodeKey: "ws/1", workspaceId: "ws", instanceId: "1", manifest: dup1, priority: 0, before: [], after: [] },
        { nodeKey: "ws/2", workspaceId: "ws", instanceId: "2", manifest: dup2, priority: 0, before: [], after: [] },
      ]),
    ).toThrow(new RegExp(ErrorCode.DuplicateRegistration, "u"));

    // Deterministic order regardless of input array shuffle
    const p1 = makeManifest({ id: "aicr.ord.one", provides: [{ port: Port.Scorer, id: "s1", version: 1 }] });
    const p2 = makeManifest({ id: "aicr.ord.two", provides: [{ port: Port.Scorer, id: "s2", version: 1 }] });
    const p3 = makeManifest({ id: "aicr.ord.three", provides: [{ port: Port.Scorer, id: "s3", version: 1 }] });
    const orderForward = compileDependencyGraph([
      { nodeKey: "ws/i1", workspaceId: "ws", instanceId: "i1", manifest: p1, priority: 10, before: [], after: ["i2"] },
      { nodeKey: "ws/i2", workspaceId: "ws", instanceId: "i2", manifest: p2, priority: 5, before: [], after: [] },
      { nodeKey: "ws/i3", workspaceId: "ws", instanceId: "i3", manifest: p3, priority: 50, before: [], after: [] },
    ]);
    const orderReversed = compileDependencyGraph([
      { nodeKey: "ws/i3", workspaceId: "ws", instanceId: "i3", manifest: p3, priority: 50, before: [], after: [] },
      { nodeKey: "ws/i2", workspaceId: "ws", instanceId: "i2", manifest: p2, priority: 5, before: [], after: [] },
      { nodeKey: "ws/i1", workspaceId: "ws", instanceId: "i1", manifest: p1, priority: 10, before: [], after: ["i2"] },
    ]);
    expect(orderForward.ordered.map((n) => n.instanceId)).toEqual(["i3", "i2", "i1"]);
    expect(orderReversed.ordered.map((n) => n.instanceId)).toEqual(["i3", "i2", "i1"]);
  });

  it("supports two isolated generations coexisting, reverse rollback on activate error, emergency revocation, and uninstall schedules (T01)", async () => {
    const clock = new FakeClock();
    const host = createHost({ now: () => clock.now() });
    const lifecycleTrace: string[] = [];

    const makeVersionPlugin = (tag: string, shouldThrow = false) =>
      definePlugin({
        async activate(ctx) {
          await ctx.effect(async () => {
            lifecycleTrace.push(`open:${tag}`);
            return () => {
              lifecycleTrace.push(`close:${tag}`);
            };
          });
          if (shouldThrow) {
            throw new Error("boom during activate");
          }
          ctx.provide(Port.Scorer, "versioned" as ContributionId, {
            async score({ trial }) {
              return {
                trialId: trial.trialId,
                scorerId: tag,
                metricVersion: tag,
                comparable: true,
                points: [],
              };
            },
          });
        },
      });

    const manifestV1 = makeManifest({ id: "aicr.test.versioned", version: "1.0.0", provides: [{ port: Port.Scorer, id: "versioned", version: 1 }] });
    const manifestV2 = makeManifest({ id: "aicr.test.versioned", version: "2.0.0", provides: [{ port: Port.Scorer, id: "versioned", version: 1 }] });

    const lock = makeLock([
      { pluginId: "aicr.test.versioned", version: "1.0.0", digest: VALID_DIGEST_A, trust: "in_process", allowedPermissions: [], allowedWorkspaces: ["ws-a", "ws-b"], allowedDestinations: [] },
      { pluginId: "aicr.test.versioned", version: "2.0.0", digest: VALID_DIGEST_B, trust: "in_process", allowedPermissions: [], allowedWorkspaces: ["ws-a", "ws-b"], allowedDestinations: [] },
    ]);

    // Stage & publish gen-1 across two isolated workspaces.
    await host.stage({
      generation: "gen-1" as GenerationId,
      lockfile: lock,
      instances: [
        { workspaceId: "ws-a" as WorkspaceId, instanceId: "inst-a" as InstanceId, manifest: manifestV1, digest: VALID_DIGEST_A, config: {}, plugin: makeVersionPlugin("v1-a") },
        { workspaceId: "ws-b" as WorkspaceId, instanceId: "inst-b" as InstanceId, manifest: manifestV1, digest: VALID_DIGEST_A, config: {}, plugin: makeVersionPlugin("v1-b") },
      ],
    });
    await host.publish({ generation: "gen-1" as GenerationId, expectedGeneration: null });

    // Pin an active in-flight run to gen-1.
    const oldPin = host.acquireRunPin("run-old", "ws-a" as WorkspaceId);
    expect(oldPin.generation).toBe("gen-1");

    // Failed stage (activate throws) must rollback in reverse order and leave gen-1 untouched.
    await expect(
      host.stage({
        generation: "gen-bad" as GenerationId,
        lockfile: lock,
        instances: [
          { workspaceId: "ws-a" as WorkspaceId, instanceId: "inst-a" as InstanceId, manifest: manifestV2, digest: VALID_DIGEST_B, config: {}, plugin: makeVersionPlugin("bad", true) },
        ],
      }),
    ).rejects.toThrow(/boom during activate/u);
    expect(lifecycleTrace).toContain("close:bad");
    expect(host.getActiveGeneration()).toBe("gen-1");

    // Stage & publish gen-2; gen-1 enters draining while run-old still executes on gen-1!
    await host.stage({
      generation: "gen-2" as GenerationId,
      lockfile: lock,
      instances: [
        { workspaceId: "ws-a" as WorkspaceId, instanceId: "inst-a" as InstanceId, manifest: manifestV2, digest: VALID_DIGEST_B, config: {}, plugin: makeVersionPlugin("v2-a") },
        { workspaceId: "ws-b" as WorkspaceId, instanceId: "inst-b" as InstanceId, manifest: manifestV2, digest: VALID_DIGEST_B, config: {}, plugin: makeVersionPlugin("v2-b") },
      ],
    });
    await host.publish({ generation: "gen-2" as GenerationId, expectedGeneration: "gen-1" as GenerationId });
    expect(host.getGenerationState("gen-1" as GenerationId)).toBe("draining");
    expect(host.getGenerationState("gen-2" as GenerationId)).toBe("active");

    const oldScorer = host.resolve(Port.Scorer, "versioned" as ContributionId, { workspaceId: "ws-a" as WorkspaceId, generation: "gen-1" as GenerationId });
    const newScorer = host.resolve(Port.Scorer, "versioned" as ContributionId, { workspaceId: "ws-a" as WorkspaceId });
    const dummyInput = {
      trial: { trialId: "t", caseId: "c", changeId: "ch", arm: "a", status: "completed" as const, usageRefs: [], durationMs: 1 },
      labels: { caseId: "c", checklistIds: [], confirmedDefectIds: [] },
    };
    expect((await oldScorer.score(dummyInput, createTestCall())).scorerId).toBe("v1-a");
    expect((await newScorer.score(dummyInput, createTestCall())).scorerId).toBe("v2-a");

    // Emergency revocation for ws-a immediately aborts run-old AND blocks both gen-1 and gen-2 for ws-a while ws-b stays unaffected!
    const revoked = host.revokeAuthorization({ workspaceId: "ws-a" as WorkspaceId, reason: "emergency_security" });
    expect(revoked.abortedRuns).toBe(1);
    expect(oldPin.signal.aborted).toBe(true);
    expect(() => oldScorer.score(dummyInput, createTestCall())).toThrow(new RegExp(ErrorCode.Denied, "u"));
    expect(() => newScorer.score(dummyInput, createTestCall())).toThrow(new RegExp(ErrorCode.Denied, "u"));

    const wsBScorer = host.resolve(Port.Scorer, "versioned" as ContributionId, { workspaceId: "ws-b" as WorkspaceId });
    expect((await wsBScorer.score(dummyInput, createTestCall())).scorerId).toBe("v2-b");

    // Releasing run-old drains and disposes gen-1 completely.
    await host.releaseRunPin("run-old");
    expect(host.getGenerationState("gen-1" as GenerationId)).toBe("disposed");
    expect(lifecycleTrace).toContain("close:v1-a");

    // Uninstall schedules preserve exact retention deadline independent of plugin code.
    const uninstallRec = await host.uninstallInstance({
      workspaceId: "ws-b" as WorkspaceId,
      instanceId: "inst-b" as InstanceId,
      pluginId: "aicr.test.versioned",
      retentionDays: 7,
    });
    expect(uninstallRec.purgeAt - uninstallRec.uninstalledAt).toBe(7 * 86_400_000);
    await expect(host.uninstallInstance({
      workspaceId: "ws-b" as WorkspaceId, instanceId: "inst-b" as InstanceId, pluginId: "aicr.test.versioned", retentionDays: 0,
    })).resolves.toEqual(uninstallRec);
    await expect(host.uninstallInstance({
      workspaceId: "ws-b" as WorkspaceId, instanceId: "inst-b" as InstanceId, pluginId: "aicr.test.other", retentionDays: 7,
    })).rejects.toThrow("errors.plugin_installation_not_found");
    expect(host.listUninstallSchedules("ws-b" as WorkspaceId)).toHaveLength(1);

    await host.dispose();
    expect(host.getDisposedLog()).toContain("generation:gen-2");
  });

  it("enforces paired before/after hooks, field whitelists, isolated after-errors, and multi-semantic dispatch (T03)", async () => {
    const host = createHost();
    const manifest = makeManifest({
      id: "aicr.policy.limit",
      hooks: [
        { operation: "tool.invoke", phase: "before", order: 50, timeoutMs: 200, required: false, permissions: [] },
        { operation: "tool.invoke", phase: "after", order: 50, timeoutMs: 200, required: false, permissions: [] },
        { operation: "retention.purge", phase: "before", order: 10, timeoutMs: 200, required: true, permissions: [] },
      ],
    });
    const lock = makeLock([
      { pluginId: "aicr.policy.limit", version: "1.0.0", digest: VALID_DIGEST_A, trust: "in_process", allowedPermissions: [], allowedWorkspaces: ["ws-1"], allowedDestinations: [] },
    ]);

    const afterObserved: unknown[] = [];
    await host.stage({
      generation: "gen-hooks" as GenerationId,
      lockfile: lock,
      instances: [
        {
          workspaceId: "ws-1" as WorkspaceId,
          instanceId: "limit-1" as InstanceId,
          manifest,
          digest: VALID_DIGEST_A,
          config: { maxHits: 8 },
          plugin: definePlugin<{ maxHits: number }>({
            async activate(ctx) {
              ctx.on(Hook.ToolInvokeBefore, async (input) => {
                const limit = input.limit as number;
                if (limit <= ctx.config.maxHits) return { action: Decision.Pass };
                return { action: Decision.Patch, expectedDigest: input.digest, changes: { limit: ctx.config.maxHits } };
              });
              ctx.on(Hook.ToolInvokeAfter, async (event) => {
                afterObserved.push(event);
                throw new Error("observer crash must not undo execution");
              });
              ctx.on(Hook.RetentionPurgeBefore, async () => ({
                action: Decision.Deny,
                reasonCode: "attempted_veto_of_purge",
              }));
            },
          }),
        },
      ],
    });
    await host.publish({ generation: "gen-hooks" as GenerationId, expectedGeneration: null });

    let externalExecutions = 0;
    const call = createTestCall({
      scope: createTestScope({
        workspaceId: "ws-1" as WorkspaceId,
        instanceId: "limit-1" as InstanceId,
        generation: "gen-hooks" as GenerationId,
      }),
    });

    const result = await host.runPairedOperation(
      "tool.invoke",
      { tool: "aicr.search_code", limit: 20 },
      call,
      async (effective) => {
        externalExecutions += 1;
        return { returnedLimit: effective.limit };
      },
      { allowedPatchFields: new Set(["limit"]) },
    );

    expect(result.state).toBe("ok");
    expect(result.value).toEqual({ returnedLimit: 8 });
    expect(externalExecutions).toBe(1);
    // Throwing in after-hook is recorded cleanly without retrying or rolling back execution!
    expect(afterObserved).toHaveLength(1);
    expect(result.afterErrors).toHaveLength(1);

    // Non-vetoable compliance operation (retention.purge) rejects veto attempts!
    const purgeRes = await host.runPairedOperation(
      "retention.purge",
      { ids: ["r1"] },
      call,
      async () => "purged",
    );
    expect(purgeRes.state).toBe("failed");
    expect(purgeRes.error?.code).toBe(ErrorCode.Denied);

    // Select / Authorize (deny-wins) / BoundedObserverQueue
    const selected = await dispatchSelect([async () => null, async () => "cand-2"], (x) => x.startsWith("cand-"));
    expect(selected).toBe("cand-2");

    const auth = await dispatchAuthorize(
      [
        { id: "p1", timeoutMs: 100, check: async () => ({ allow: true, reasonCode: "ok" }) },
        { id: "p2", timeoutMs: 100, check: async () => ({ allow: false, reasonCode: "explicit_deny" }) },
        { id: "p3", timeoutMs: 100, check: async () => ({ allow: true, reasonCode: "cannot_override" }) },
      ],
      new AbortController().signal,
    );
    expect(auth.allow).toBe(false);
    expect(auth.deniedBy).toBe("p2");

    const obsQueue = new BoundedObserverQueue<number>(2);
    expect(obsQueue.enqueue(1)).toBe(true);
    expect(obsQueue.enqueue(2)).toBe(true);
    expect(obsQueue.enqueue(3)).toBe(false);
    expect(obsQueue.droppedCount).toBe(1);

    await host.dispose();
  });

  it("runs @aicr/plugin-output-http identically in-process AND in an isolated child process with optional reconcile negotiation (P02.2, T01, T90)", async () => {
    const validated = readAndValidateManifestFile(HTTP_PLUGIN_DIR);

    for (const mode of ["in_process", "isolated"] as const) {
      for (const supportsStatus of [true, false]) {
        const clock = new FakeClock();
        const receiver = new RecordingReceiver(clock);
        const host = createHost({ now: () => clock.now() });

        host.registerHostBinding({
          workspaceId: "ws-prod" as WorkspaceId,
          port: Port.Egress,
          binding: "approved-ci" as BindingId,
          version: 1,
          impl: receiver.createEgress({ supportsStatus }),
        });

        const lock = makeLock([
          {
            pluginId: validated.manifest.id,
            version: validated.manifest.version,
            digest: validated.digest,
            trust: mode,
            allowedPermissions: ["delivery.send"],
            allowedWorkspaces: ["ws-prod"],
            allowedDestinations: ["approved-ci"],
          },
        ]);

        await host.stage({
          generation: `gen-${mode}-${String(supportsStatus)}` as GenerationId,
          lockfile: lock,
          instances: [
            {
              workspaceId: "ws-prod" as WorkspaceId,
              instanceId: "notify-ci" as InstanceId,
              manifest: validated.manifest,
              digest: validated.digest,
              config: {
                destination: "approved-ci" as BindingId,
                credential: "ci-delivery" as BindingId,
                method: "POST",
                template: "aicr.output.http/report" as BindingId,
              },
              ...(mode === "in_process"
                ? { plugin: httpOutputPlugin as never }
                : { entryPath: validated.files.entryPath }),
            },
          ],
        });
        await host.publish({
          generation: `gen-${mode}-${String(supportsStatus)}` as GenerationId,
          expectedGeneration: null,
        });

        const delivery: Delivery = host.resolve(Port.Output, HttpOutputId.Http, {
          workspaceId: "ws-prod" as WorkspaceId,
        });

        const outcome = await runDeliveryConformanceSuite({
          delivery,
          receiver,
          input: {
            resultRef: "result-101",
            resultVersion: "1",
            target: "pr/42",
            action: "publish",
            policy: {},
          },
          expectReconcile: supportsStatus,
        });

        expect(outcome.intent.destination).toBe("approved-ci");
        expect(receiver.deliveries).toHaveLength(1);

        // Emergency revocation immediately stops calls in both in-process and isolated modes!
        host.revokeAuthorization({ workspaceId: "ws-prod" as WorkspaceId, reason: "revoke_test" });
        await expect(
          (async () =>
            delivery.prepare(
              { resultRef: "result-102", resultVersion: "1", target: "pr/43", action: "publish", policy: {} },
              createTestCall(),
            ))(),
        ).rejects.toThrow(new RegExp(ErrorCode.Denied, "u"));

        await host.dispose();
      }
    }
  });
});

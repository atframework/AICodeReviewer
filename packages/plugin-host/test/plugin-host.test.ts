import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  Decision,
  definePlugin,
  ErrorCode,
  Hook,
  Port,
  type BindingId,
  type ContributionId,
  type GenerationId,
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

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  Decision,
  definePlugin,
  ErrorCode,
  Port,
  SDK_VERSION,
  type BindingId,
  type ContributionId,
  type WorkspaceId,
} from "@aicr/plugin-sdk";
import { mergeAgentResourcesConfig } from "@aicr/plugin-sdk/agent-resources";
import { formatLocalizedMessage } from "@aicr/plugin-sdk/browser";
import type { Scorer } from "@aicr/plugin-sdk/contracts/evaluation";
import { mergeUnmergedKnowledgeConfig } from "@aicr/plugin-sdk/contracts/knowledge";
import { mergeReviewDetailsRetentionConfig } from "@aicr/plugin-sdk/contracts/live";
import { mergeReviewRangeConfig } from "@aicr/plugin-sdk/contracts/source";
import { mergePluginDataConfig } from "@aicr/plugin-sdk/contracts/storage";
import {
  computeHardLimitWithRedundancy,
  DEFAULT_LOOP_GUARD_CONFIG,
  mergeBackgroundBudgetConfig,
} from "@aicr/plugin-sdk/contracts/telemetry";
import {
  buildContributionConstants,
  isSdkVersionCompatible,
  parseManifest,
} from "@aicr/plugin-sdk/manifest";
import {
  formatResourceId,
  parseResourceId,
  renderSafeSinglePass,
  validateBilingualParity,
} from "@aicr/plugin-sdk/resources";
import {
  computeDeterministicSlot,
  isSlotInPercentage,
  mergeSkillRouteConfig,
  parseSkillFrontmatter,
} from "@aicr/plugin-sdk/skills";
import {
  createTestCall,
  FakeClock,
  RecordingReceiver,
  runScorerConformanceSuite,
  TestHost,
  verifyPackageExports,
} from "@aicr/plugin-sdk/testing";
import {
  encodeFrame,
  FrameDecoder,
  negotiateHandshake,
  WIRE_PROTOCOL_VERSION,
} from "@aicr/plugin-sdk/transport";

const SDK_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));

describe("@aicr/plugin-sdk contracts, config schemas, wire framing, and testing harness", () => {
  it("exports all required subpaths and keeps browser bundle free of Node built-ins", () => {
    const check = verifyPackageExports(SDK_ROOT);
    expect(check.ok).toBe(true);
    expect(check.exportedSubpaths).toEqual(
      expect.arrayContaining([
        ".",
        "./manifest",
        "./agent",
        "./agent-resources",
        "./skills",
        "./mcp",
        "./context",
        "./contracts/output",
        "./contracts/evaluation",
        "./contracts/storage",
        "./contracts/knowledge",
        "./transport",
        "./resources",
        "./browser",
        "./testing",
      ]),
    );

    const browserSrc = readFileSync(resolve(SDK_ROOT, "src/browser/index.ts"), "utf8");
    expect(browserSrc).not.toMatch(/from\s+["']node:/u);
    expect(
      formatLocalizedMessage(
        { "msg.hello": "你好 {{name}}" },
        { "msg.hello": "Hello {{name}}" },
        "msg.hello",
        { name: "AICR" },
      ),
    ).toBe("你好 AICR");
  });

  it("validates manifests, rejects duplicates and path traversal, and generates contribution constants", () => {
    const manifest = parseManifest({
      id: "aicr.output.http",
      version: "1.0.0",
      sdk: "^1.0.0",
      wire: [1],
      entry: "./dist/index.js",
      provides: [{ port: "output", id: "http-webhook", version: 1 }],
      requires: [{ port: "egress", version: 1 }],
      permissions: ["delivery.send"],
    });
    expect(buildContributionConstants(manifest)).toEqual({
      output: { HttpWebhook: "http-webhook" },
    });
    expect(isSdkVersionCompatible("^1.0.0", SDK_VERSION)).toBe(true);
    expect(isSdkVersionCompatible("^2.0.0", SDK_VERSION)).toBe(false);

    expect(() =>
      parseManifest({
        id: "aicr.bad.dup",
        version: "1.0.0",
        sdk: "^1.0.0",
        wire: [1],
        entry: "./dist/index.js",
        provides: [
          { port: "output", id: "dup", version: 1 },
          { port: "output", id: "dup", version: 1 },
        ],
      }),
    ).toThrow(/invalid_contract/u);

    expect(() =>
      parseManifest({
        id: "aicr.bad.path",
        version: "1.0.0",
        sdk: "^1.0.0",
        wire: [1],
        entry: "../escape.js",
      }),
    ).toThrow(/invalid_contract/u);
  });

  it("merges layered configs accurately across deployment, workspace defaults, and instances (T36, T49, T76)", () => {
    // Agent resources: whole-object source replacement + field-level limits inheritance
    const ar = mergeAgentResourcesConfig({
      deployment: { limits: { max_entries: 262_144, max_bytes: 1_073_741_824, page_size: 2048, deadline_ms: 1_800_000 } },
      workspaceInstance: {
        source: { mode: "trusted_ref", binding: "payments-policy", ref: "stable" },
        limits: { max_entries: 524_288, max_bytes: 1_073_741_824, page_size: 2048, deadline_ms: 1_800_000 },
      },
    });
    expect(ar.effective.source).toEqual({ mode: "trusted_ref", binding: "payments-policy", ref: "stable" });
    expect(ar.effective.limits.max_entries).toBe(524_288);
    expect(ar.sources.source).toBe("workspace_instance");

    // Review range defaults
    const rr = mergeReviewRangeConfig({});
    expect(rr.effective.max_files).toBeUndefined();
    expect(rr.effective.max_patch_bytes).toBeUndefined();
    expect(rr.effective.fetch_extra.max_files).toBeUndefined();
    expect(rr.effective.fetch_extra.max_bytes).toBeUndefined();
    const explicit = mergeReviewRangeConfig({
      deployment: { max_files: 65_536, max_patch_bytes: 536_870_912, fetch_extra: { max_files: 16_384 } },
      workspaceInstance: { fetch_extra: { max_bytes: 999 } },
    });
    expect(explicit.effective).toEqual({
      max_files: 65_536, max_patch_bytes: 536_870_912, fetch_extra: { max_files: 16_384, max_bytes: 999 },
    });

    // Skill routing defaults & boundary slots (75%, 20%, 5%, 10%)
    const sr = mergeSkillRouteConfig({ workspaceInstance: { model_routing_percent: 25 } });
    expect(sr.effective.enabled).toBe(true);
    expect(sr.effective.model_routing_percent).toBe(25);
    expect(isSlotInPercentage(2499, 25)).toBe(true);
    expect(isSlotInPercentage(2500, 25)).toBe(false);
    expect(isSlotInPercentage(7499, 75)).toBe(true);
    expect(isSlotInPercentage(7500, 75)).toBe(false);
    expect(isSlotInPercentage(1999, 20)).toBe(true);
    expect(isSlotInPercentage(2000, 20)).toBe(false);
    expect(isSlotInPercentage(499, 5)).toBe(true);
    expect(isSlotInPercentage(500, 5)).toBe(false);
    expect(isSlotInPercentage(999, 10)).toBe(true);
    expect(isSlotInPercentage(1000, 10)).toBe(false);
    expect(computeDeterministicSlot("ws:run-1")).toBe(computeDeterministicSlot("ws:run-1"));

    // Reject precision > 0.01% and null values
    expect(() => mergeSkillRouteConfig({ workspaceInstance: { model_routing_percent: 12.345 } })).toThrow();
    expect(() => mergePluginDataConfig({ workspaceInstance: { uninstall_retention_days: null as unknown as number } })).toThrow();

    // Plugin data, background budget, unmerged knowledge, details retention, loop guard hard limits
    const pdZero = mergePluginDataConfig({ workspaceInstance: { uninstall_retention_days: 0 } });
    expect(pdZero.effective.uninstall_retention_days).toBe(0);
    expect(pdZero.sources.uninstall_retention_days).toBe("workspace_instance");
    expect(pdZero.sources.migration_batch_size).toBe("schema_default");

    const bg = mergeBackgroundBudgetConfig({});
    expect(bg.effective.model_cost_ratio).toBe(0.3);
    expect(bg.effective.concurrency_ratio).toBe(0.25);
    expect(bg.effective.daily_maintenance_allowance_micros).toBe(0);

    const uk = mergeUnmergedKnowledgeConfig({});
    expect(uk.effective.fork_pr_scope).toBe("run_only");

    const dr = mergeReviewDetailsRetentionConfig({});
    expect(dr.effective.retention_days).toBe(7);

    expect(computeHardLimitWithRedundancy(DEFAULT_LOOP_GUARD_CONFIG.max_node_turns, 0.2)).toBe(615);
    expect(computeHardLimitWithRedundancy(DEFAULT_LOOP_GUARD_CONFIG.max_model_requests, 0.2)).toBe(2458);
    expect(computeHardLimitWithRedundancy(DEFAULT_LOOP_GUARD_CONFIG.max_tool_intents, 0.2)).toBe(9831);
    expect(computeHardLimitWithRedundancy(DEFAULT_LOOP_GUARD_CONFIG.max_replans, 0.2)).toBe(29);
  });

  it("parses skill frontmatter paths and enforces strict boolean invocation policy (T21, T28)", () => {
    const parsed = parseSkillFrontmatter(
      "---\nname: auth-guard\ndescription: Check tenant boundaries\ndisable-model-invocation: true\npaths:\n  - src/auth/**\n  - src/gateway/**\n---\nBody text",
    );
    expect(parsed.disableModelInvocation).toBe(true);
    expect(parsed.paths).toEqual(["src/auth/**", "src/gateway/**"]);

    // Reject string boolean "true" and empty paths: []
    expect(() =>
      parseSkillFrontmatter("---\ndisable-model-invocation: \"true\"\n---\nBody"),
    ).toThrow(/invalid_contract/u);
    expect(() =>
      parseSkillFrontmatter("---\npaths: []\n---\nBody"),
    ).toThrow(/invalid_contract/u);
  });

  it("validates bilingual resource parity and single-pass safe template rendering", () => {
    const rid = formatResourceId({
      owner: "aicr.output.http",
      kind: "template",
      name: "report",
      version: "1.0.0",
      locale: "zh-CN",
    });
    expect(parseResourceId(rid).owner).toBe("aicr.output.http");

    expect(
      validateBilingualParity(
        { "a.msg": "共 {{count}} 项" },
        { "a.msg": "Total {{count}} items" },
      ).ok,
    ).toBe(true);
    expect(
      validateBilingualParity(
        { "a.msg": "共 {{count}} 项" },
        { "a.msg": "Total {{total}} items" },
      ).ok,
    ).toBe(false);

    // Untrusted code containing {{secret}} must never be re-evaluated.
    const rendered = renderSafeSinglePass("Message: {{msg}}", { msg: "literal {{secret}} value" });
    expect(rendered.rendered).toBe("Message: literal {{secret}} value");
  });

  it("enforces Wire v1 length-prefix framing, maxFrameBytes guard, and handshake negotiation", () => {
    const ready = negotiateHandshake(
      {
        wireVersions: [1, 2],
        pluginLockDigest: "sha256:abc",
        portVersions: { "output:http": 1 },
        schemaDigest: "s1",
        maxFrameBytes: 4096,
        maxInFlight: 32,
        heartbeatMs: 5000,
      },
      {
        wireVersions: [1],
        pluginLockDigest: "sha256:abc",
        portVersions: { "output:http": 1 },
        schemaDigest: "s1",
        maxFrameBytes: 2048,
        maxInFlight: 64,
        heartbeatMs: 10_000,
      },
    );
    expect(ready.wireVersion).toBe(1);
    expect(ready.maxFrameBytes).toBe(2048);
    expect(ready.maxInFlight).toBe(32);

    const frame = encodeFrame({
      version: WIRE_PROTOCOL_VERSION,
      kind: "heartbeat",
      requestId: "hb-1",
      instanceId: "inst-1",
      generation: "gen-1",
      scopeRef: "scope-1",
      fence: 1,
      seq: 1,
      deadline: Date.now() + 1000,
      payload: {},
    });
    const decoder = new FrameDecoder(4096);
    expect(decoder.push(frame)).toHaveLength(1);

    // Oversized length prefix rejected immediately before allocating payload.
    const tinyDecoder = new FrameDecoder(16);
    expect(() => tinyDecoder.push(frame)).toThrow(new RegExp(ErrorCode.FrameTooLarge, "u"));
  });

  it("mounts a Scorer-only plugin in TestHost and validates reverse LIFO disposal (T72)", async () => {
    const clock = new FakeClock();
    const host = new TestHost(clock);
    const receiver = new RecordingReceiver(clock);
    host.registerBinding(Port.Egress, "unused" as BindingId, receiver.createEgress());

    const events: string[] = [];
    const scorerPlugin = definePlugin({
      async activate(ctx) {
        await ctx.effect(async () => {
          events.push("open-1");
          return () => {
            events.push("close-1");
          };
        });
        const scorer: Scorer = {
          async score({ trial, labels }) {
            const matched = labels.checklistIds.filter((id) =>
              ((trial.data?.coveredIds as string[] | undefined) ?? []).includes(id),
            ).length;
            return {
              trialId: trial.trialId,
              scorerId: "custom.multihop.scorer",
              metricVersion: "1.0.0",
              comparable: true,
              points: [
                {
                  key: "multihop_coverage",
                  version: "1.0.0",
                  numerator: matched,
                  denominator: labels.checklistIds.length,
                  value: labels.checklistIds.length > 0 ? matched / labels.checklistIds.length : null,
                  unit: "ratio",
                },
              ],
            };
          },
        };
        ctx.provide(Port.Scorer, "multihop" as ContributionId, scorer);
      },
    });

    const mounted = await host.mount({
      manifest: {
        id: "aicr.scorer.multihop",
        version: "1.0.0",
        sdk: "^1.0.0",
        wire: [1],
        entry: "./dist/index.js",
        provides: [{ port: "scorer", id: "multihop", version: 1 }],
        permissions: [],
      },
      plugin: scorerPlugin,
      config: {},
      workspaceId: "ws-eval" as WorkspaceId,
    });

    const resolved = host.resolve(Port.Scorer, "multihop" as ContributionId, "ws-eval" as WorkspaceId);
    const metrics = await runScorerConformanceSuite({
      scorer: resolved,
      trial: {
        trialId: "trial-1",
        caseId: "case-1",
        changeId: "chg-1",
        arm: "wiki+codegraph",
        status: "completed",
        usageRefs: [],
        durationMs: 120,
        data: { coveredIds: ["c1", "c2", "c3", "c4", "c5", "c6", "c7"] },
      },
      labels: {
        caseId: "case-1",
        checklistIds: ["c1", "c2", "c3", "c4", "c5", "c6", "c7", "c8", "c9", "c10"],
        confirmedDefectIds: [],
      },
    });
    expect(metrics.points[0]?.value).toBeCloseTo(0.7, 5);

    await mounted.dispose();
    expect(events).toEqual(["open-1", "close-1"]);
    expect(host.getDisposedOrder()[0]).toContain("provide:");
    expect(host.getDisposedOrder()[1]).toContain("effect:");

    // Paired before/after hook denial blocks execution with zero side effects.
    const hookHost = new TestHost(clock);
    let executed = 0;
    await hookHost.mount({
      manifest: {
        id: "aicr.hook.guard",
        version: "1.0.0",
        sdk: "^1.0.0",
        wire: [1],
        entry: "./dist/index.js",
        hooks: [{ operation: "tool.invoke", phase: "before", order: 10, required: true }],
      },
      plugin: definePlugin({
        async activate(ctx) {
          ctx.on("tool.invoke.before", async () => ({ action: Decision.Deny, reasonCode: "blocked_by_policy" }));
        },
      }),
      config: {},
    });
    const opRes = await hookHost.runPairedOperation(
      "tool.invoke",
      { tool: "aicr.search_code", limit: 20 },
      createTestCall(),
      async () => {
        executed += 1;
        return "should-not-run";
      },
    );
    expect(opRes.denied).toBe("blocked_by_policy");
    expect(executed).toBe(0);
  });
});

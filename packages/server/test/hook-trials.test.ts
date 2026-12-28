import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { createSdkError, ErrorCode } from "@aicr/plugin-sdk";
import type { HookTrialConfig } from "@aicr/plugin-sdk/browser";
import type { Principal } from "@aicr/plugin-sdk/contracts/ingress";
import type { StateCommit, StateStore } from "@aicr/plugin-sdk/contracts/storage";
import { createTestCall, createTestScope } from "@aicr/plugin-sdk/testing";
import { createPostgresStorageBundle } from "@aicr/plugin-storage-postgres";
import { createSqliteStorageBundle } from "@aicr/plugin-storage-sqlite";
import type { ReviewHookInput, ReviewOperation } from "@aicr/review";

import { configureHookTrials, type HookTrialObservation } from "../src/bootstrap/hook-trials.js";
import { capture, compareCandidate } from "../src/bootstrap/hook-trials-policy.js";

const NOW = Date.UTC(2026, 11, 20);
const callFor = (workspace = "one") => createTestCall({
  scope: createTestScope({ workspaceUid: workspace, workspaceId: workspace }), fence: 0,
});
const call = callFor();
const owner: Principal = { domain: "local", externalId: "actor", authStrength: "password", scopes: ["config:write", "review:read"] };
const config = (overrides: Partial<HookTrialConfig> = {}): HookTrialConfig => ({
  candidateVersion: "draft-1", channels: [], operations: ["result.validate"], maxReviews: 5,
  sampleRate: 1, deadlineAt: NOW + 60_000,
  rules: [{ instanceId: "guard", operation: "result.validate", action: "deny", minFindings: 1 }],
  ...overrides,
});
const admission = (runId: string): StateCommit => ({
  preconditions: [{ collection: "review_run", key: runId, expectedVersion: null }],
  mutations: [
    { collection: "review_run", key: runId, op: "put", value: { runId, payload: "PRIVATE_REPORT" } },
    { collection: "timeline_run_meta", key: runId, op: "put", value: { workspaceUid: "one", runId, expiresAt: NOW + 30_000 } },
  ],
});

function observation(runId: string, operation: ReviewOperation = "result.validate", input: Partial<ReviewHookInput> = {}): HookTrialObservation {
  return {
    operation, input: {
      runId, reportId: "rpt-" + runId, resultVersion: "1", findingCount: 1, coverageGapCount: 0,
      ...(operation.startsWith("delivery.") && { channel: "wecom", destination: "PRIVATE_DESTINATION",
        maxMessages: 2, maxImageBytes: 5000, maxBodyBytes: 2000, formats: ["png", "ascii"] as const }),
      ...input,
    },
    outcome: { state: "ok", value: { receiptState: "confirmed", debug: "PRIVATE_RESPONSE" } }, executed: true,
  };
}

const denied = { state: "denied", error: createSdkError(ErrorCode.HookDenied, "private_reason").toFailure() } as const;
const failed = { state: "failed", error: createSdkError(ErrorCode.InternalError, "private_details").toFailure() } as const;

function setup(store?: StateStore) {
  if (!store) {
    const db = createSqliteStorageBundle({ dbPath: ":memory:" });
    onTestFinished(() => db.close());
    store = db.stateStore;
  }
  const state = { clock: NOW, revision: "active-1", allowed: true };
  const options = { store, now: () => state.clock, revision: () => state.revision, authorized: async () => state.allowed };
  const trials = configureHookTrials(options);
  const submit = (id: string) => trials.commitAdmission(id, admission(id), call);
  const view = (runId?: string) => trials.view(call, undefined, async () => true, runId);
  return { state, store, trials, submit, view, options };
}

describe("prospective hook trials", () => {
  it("skips only the current trial sample on a transient authorization failure", async () => {
    const { store, options, trials, submit, view } = setup();
    await trials.start(config(), owner, call);
    const offline = configureHookTrials({ ...options, authorized: async () => { throw new Error("offline"); } });
    await offline.commitAdmission("first", admission("first"), call);
    expect(await store.read({ collection: "review_run", key: "first" }, call)).not.toBeNull();
    await submit("second");
    expect((await view()).report).toMatchObject({ final: false, sampled: 1, eligible: 1 });
  });

  it("samples at admission only and never revisits old, retried, stopped or foreign runs", async () => {
    const { trials, state, submit, store, view, options } = setup();
    await submit("old");
    expect(await view()).toEqual({ history: [], details: [] });
    const { active } = await trials.start(config(), owner, call);
    await submit("sample");
    await expect(submit("sample")).rejects.toThrow(ErrorCode.Conflict);
    const restarted = configureHookTrials(options);
    restarted.observe(observation("old"), call);
    restarted.observe(observation("sample"), callFor("foreign"));
    restarted.observe({ ...observation("sample"), attemptId: "first" }, call);
    restarted.observe({ ...observation("sample"), attemptId: "retry", outcome: denied, executed: false }, call);
    await restarted.flush();
    const provisional = await view();
    expect(provisional.report).toMatchObject({
      final: false, eligible: 1, sampled: 1, completed: 1, totals: { comparable: 1, addedDenials: 1, affectedReviews: 1 },
    });
    expect(provisional.details.map((item) => item.attemptId)).toEqual(["first", "retry"]);
    const stopped = await trials.stop(active!.batchId, owner, call);
    await submit("late");
    restarted.observe(observation("late"), call);
    await restarted.flush();
    expect((await view()).report).toEqual(stopped.report);
    expect((await trials.view(call, undefined, async () => false)).details).toEqual([]);
    expect((await trials.view(callFor("foreign"), active!.batchId)).report).toBeUndefined();
    expect((await view("sample")).details).toHaveLength(2);
    expect(JSON.stringify(await view())).not.toMatch(/private|PRIVATE/u);
    expect((await store.scan({ collection: "review_run" }, call)).items).toHaveLength(3);
    expect((await store.scan({ collection: "hook_performance_hour" }, call)).items).toHaveLength(0);
    state.clock += 30_000;
    expect((await view()).details).toEqual([]);
    expect((await view()).report).toEqual(stopped.report);
  });

  it("never retries a lost response or commits a sample independently of its formal run", async () => {
    const { store, options, trials, view } = setup();
    await trials.start(config(), owner, call);
    const lost = vi.fn(async (change: StateCommit) => {
      await store.commit(change, call);
      throw createSdkError(ErrorCode.UncertainSideEffect, "lost_response");
    });
    const writer = configureHookTrials({ ...options, store: { ...store, commit: lost } });
    await expect(writer.commitAdmission("uncertain", admission("uncertain"), call)).rejects.toThrow("lost_response");
    expect(lost).toHaveBeenCalledOnce();
    const broken = vi.fn(async () => { throw createSdkError(ErrorCode.Conflict, "business_conflict"); });
    const failedWriter = configureHookTrials({ ...options, store: { ...store, commit: broken } });
    await expect(failedWriter.commitAdmission("failed", admission("failed"), call)).rejects.toThrow("business_conflict");
    expect(broken).toHaveBeenCalledOnce();
    expect((await view()).active?.sampled).toBe(1);
    expect((await store.scan({ collection: "review_run" }, call)).items).toHaveLength(1);
  });

  it("keeps the earliest official attempt when a retry arrives first from another replica", async () => {
    const { trials, submit, view, options } = setup();
    const { active } = await trials.start(config(), owner, call);
    await submit("arrival");
    const replica = configureHookTrials(options);
    replica.observe({ ...observation("arrival"), attemptId: "retry", startedAt: NOW + 2 }, call);
    await replica.flush();
    trials.observe({ ...observation("arrival"), attemptId: "first", startedAt: NOW + 1, outcome: failed, executed: false }, call);
    await trials.flush();
    const result = await view();
    expect(result.details.map(({ attemptId }) => attemptId)).toEqual(["first", "retry"]);
    expect(result.report?.totals).toMatchObject({ comparable: 0, incomparable: 1, addedDenials: 0 });
    expect((await trials.stop(active!.batchId, owner, call)).report?.totals.gaps.failed).toBe(1);
  });

  it("latches revoked batches, hides expired reports before purging, and keeps a new active batch", async () => {
    const { trials, submit, view, store, state, options } = setup();
    const { active } = await trials.start(config(), owner, call);
    state.allowed = false;
    await submit("no-permission");
    state.allowed = true;
    await submit("restored-permission");
    expect((await view()).report).toMatchObject({ endReason: "revoked", sampled: 0, eligible: 0 });
    const cutoff = NOW + 60 * 86_400_000;
    state.clock = cutoff - 1;
    expect((await view()).report?.batchId).toBe(active!.batchId);
    const second = await trials.start(config({ deadlineAt: cutoff + 3600 }), owner, call);
    state.clock++;
    expect((await trials.view(call, active!.batchId)).report).toBeUndefined();
    expect((await view()).history).toEqual([]);
    await Promise.all([trials.sweep(call), configureHookTrials(options).sweep(call)]);
    expect((await store.scan({ collection: "review_hook_trial_report" }, call)).items).toHaveLength(0);
    expect((await view()).active?.batchId).toBe(second.active!.batchId);
  });

  it("does not race an unrelated admission when recording the selected operation", async () => {
    const { trials, submit, store, options, view } = setup();
    await trials.start(config({ maxReviews: 256 }), owner, call);
    await submit("first");
    let extra = 0;
    const replica = configureHookTrials({ ...options, store: { ...store, async commit(change, scope) {
      if (change.mutations.some((row) => row.collection === "review_hook_trial_sample")) await submit("new-" + ++extra);
      return store.commit(change, scope);
    } } });
    replica.observe(observation("first"), call);
    await replica.flush();
    expect(extra).toBe(1);
    expect((await view()).report).toMatchObject({ sampled: 2, completed: 1, totals: { comparable: 1 } });
  });

  it.each(["revoked", "version_changed", "expired"] as const)("freezes once when %s and ignores late events", async (reason) => {
    const { trials, submit, state, view, options } = setup();
    const { active } = await trials.start(config(), owner, call);
    await submit("pending");
    if (reason === "revoked") state.allowed = false;
    if (reason === "version_changed") state.revision = "new";
    if (reason === "expired") state.clock += 100_000;
    await Promise.all([trials.sweep(call), configureHookTrials(options).sweep(call)]);
    trials.observe(observation("pending"), call);
    await trials.flush();
    const result = await view();
    expect(result.history).toHaveLength(1);
    expect(result.report).toMatchObject({
      final: true, endReason: reason, endedAt: reason === "expired" ? active!.deadlineAt : state.clock,
      uncompared: 1, totals: { addedDenialRate: null, liftedDenialRate: null, gaps: { interrupted: 1 } },
    });
    if (reason === "revoked") await expect(trials.start(config(), owner, call)).rejects.toThrow(ErrorCode.Denied);
  });

  it("rejects executable candidates and illegal patches, handles ordering cycles and bounds evaluation time", async () => {
    const { trials, view } = setup();
    for (const rule of [
      { action: "deny", url: "http://example.invalid" },
      { action: "pass", source: "untrusted()" },
      { action: "patch", limits: { maxMessages: 1 } },
      { action: "pass", requires: ["model"] },
    ]) {
      await expect(trials.start({ ...config(), rules: [{ ...rule, operation: "result.validate", instanceId: "bad" }] }, owner, call))
        .rejects.toThrow(ErrorCode.InvalidContract);
    }
    const rule = config().rules[0]!;
    await expect(trials.start(config({ rules: [
      { ...rule, after: ["second"] }, { ...rule, instanceId: "second", after: ["guard"] },
    ] }), owner, call)).rejects.toThrow(ErrorCode.DependencyCycle);
    expect((await view()).active).toBeUndefined();
    let clock = 0;
    const timer = vi.spyOn(performance, "now").mockImplementation(() => (clock += 5));
    try {
      const timed = await compareCandidate(capture(observation("run")), config({ rules: [{ ...rule, timeoutMs: 1 }] }), "one");
      expect(timed.gap).toBe("timeout");
    } finally { timer.mockRestore(); }
  });

  it("reproduces the 100-operation impact example and counts only the first attempt per logical operation", async () => {
    const { trials, submit, view } = setup();
    const operation = "delivery.prepare";
    const { active } = await trials.start(config({
      operations: [operation], channels: ["wecom", "github"],
      rules: [
        { operation, action: "deny", instanceId: "gate", minFindings: 3 },
        { operation, action: "patch", instanceId: "limits", minCoverageGaps: 1,
          limits: { maxMessages: 1, formats: ["ascii"], maxBodyBytes: 1000, maxImageBytes: 0 } },
      ],
    }), owner, call);
    await submit("report");
    trials.observe(observation("report", "result.commit", { targetCount: 100 }), call);
    for (const [channel, allowed, deniedCount, limits, gaps] of [
      ["wecom", 50, 6, 8, 4], ["github", 30, 4, 0, 6],
    ] as const) {
      for (let i = 0; i < allowed + deniedCount + gaps; i++) {
        const formalDeny = i >= allowed && i < allowed + deniedCount;
        const missing = i >= allowed + deniedCount;
        const input = {
          channel, destination: channel + "-" + i,
          findingCount: i < 2 || (formalDeny && !(channel === "wecom" && i === allowed)) ? 3 : 0,
          coverageGapCount: i >= 2 && i < 2 + limits ? 1 : 0,
        };
        const base = observation("report", operation, input);
        trials.observe({ ...base, attemptId: "first-" + i,
          ...(formalDeny && { outcome: denied, executed: false }), ...(missing && { outcome: failed, executed: false }) }, call);
        if (missing) trials.observe({ ...base, attemptId: "later-" + i }, call);
        if (i % 20 === 0) await trials.flush();
      }
      await trials.flush();
    }
    const result = await trials.stop(active!.batchId, owner, call);
    expect(result.report?.totals).toMatchObject({
      comparable: 90, incomparable: 10, formalAllowed: 80, formalDenied: 10, addedDenials: 4, liftedDenials: 1,
      addedDenialRate: 0.05, liftedDenialRate: 0.1, affectedReviews: 1, affectedOperations: 13,
      limitChanges: 8, disabledImages: 8, changedFormats: 8, changedMessages: 8, changedBodyBytes: 8, changedImageBytes: 8,
    });
    expect(result.report?.rows.find((row) => row.channel === "wecom")).toMatchObject({
      formalAllowed: 50, formalDenied: 6, addedDenials: 2, liftedDenials: 1, limitChanges: 8, incomparable: 4,
    });
    expect((await view()).details).toHaveLength(110);
  });

  it("isolates candidate changes, marks later writes unpredictable and keeps sibling channels comparable", async () => {
    const { trials, submit, view } = setup();
    await trials.start(config({
      operations: ["delivery.prepare", "delivery.send"], maxReviews: 1,
      rules: [{ instanceId: "text-only", operation: "delivery.prepare", action: "patch", minFindings: 2,
        limits: { formats: [], maxMessages: 1 } }],
    }), owner, call);
    await submit("sample");
    trials.observe(observation("sample", "result.commit", { targetCount: 2 }), call);
    const original = observation("sample", "delivery.prepare", { findingCount: 2 });
    const before = structuredClone(original);
    trials.observe(original, call);
    trials.observe(observation("sample", "delivery.send"), call);
    trials.observe(observation("sample", "delivery.prepare", { channel: "github", destination: "other" }), call);
    trials.observe(observation("sample", "delivery.send", { channel: "github", destination: "other" }), call);
    await trials.flush();
    expect(original).toEqual(before);
    const result = await view();
    expect(result.report).toMatchObject({
      endReason: "completed", partial: 1, totals: { comparable: 3, incomparable: 1, limitChanges: 1, disabledDiagrams: 1,
        affectedReviews: 1, gaps: { unpredictable: 1 } },
    });
    expect(result.details[0]).toMatchObject({
      firstDifference: "text-only", formalLimits: { formats: ["png", "ascii"], maxMessages: 2 },
      candidateLimits: { formats: [], maxMessages: 1 },
    });
    expect(result.details[1]).toMatchObject({ candidate: null, gap: "unpredictable" });
  });

  it("waits for uploads, message receipts and follow-up images without counting media as new targets", async () => {
    const { trials, submit, view } = setup();
    await trials.start(config({
      operations: ["delivery.prepare", "delivery.send", "delivery.reconcile"], maxReviews: 1, rules: [],
    }), owner, call);
    await submit("media");
    trials.observe(observation("media", "result.commit", { targetCount: 2 }), call);
    const feishu = { destination: "room1", channel: "feishu" };
    const wecom = { destination: "room2", channel: "wecom" };
    for (const operation of ["delivery.prepare", "delivery.send"] as const) {
      trials.observe(observation("media", operation, { ...feishu, part: "upload" }), call);
      trials.observe({ ...observation("media", operation, wecom),
        outcome: { state: "ok", value: { receiptState: "confirmed", pendingImage: true } } }, call);
    }
    await trials.flush();
    expect((await view()).active).toBeDefined();
    trials.observe(observation("media", "delivery.prepare", feishu), call);
    trials.observe(observation("media", "delivery.send", feishu), call);
    trials.observe(observation("media", "delivery.prepare", { ...wecom, part: "image" }), call);
    trials.observe({ ...observation("media", "delivery.send", { ...wecom, part: "image" }),
      outcome: { state: "ok", value: { receiptState: "unknown" } } }, call);
    await trials.flush();
    expect((await view()).active).toBeDefined();
    trials.observe(observation("media", "delivery.reconcile", { ...wecom, part: "image" }), call);
    await trials.flush();
    expect((await view()).report).toMatchObject({ endReason: "completed", completed: 1, totals: { comparable: 9 } });
  });

  it("separates queue pressure and unavailable limits without invoking a production callback", async () => {
    const { trials, submit, view } = setup();
    await trials.start(config({
      operations: ["delivery.prepare"],
      rules: [{ operation: "delivery.prepare", instanceId: "budget", action: "patch", limits: { maxMessages: 1 } }],
    }), owner, call);
    await submit("load");
    const missing = observation("load", "delivery.prepare");
    const { maxMessages: _ignored, ...input } = missing.input;
    trials.observe({ ...missing, input }, call);
    for (let i = 0; i < 70; ++i) {
      trials.observe(observation("load", "delivery.prepare", { destination: "target-" + i }), call);
    }
    await trials.flush();
    const result = await view();
    expect(result.report?.totals.gaps).toMatchObject({ unsupported: 1, queue_full: 6 });
    expect(result.report?.totals.comparable).toBe(64);
  });
});

async function race(first: StateStore, second: StateStore) {
  const a = setup(first);
  const b = setup(second);
  const { active } = await a.trials.start(config({ maxReviews: 1 }), owner, call);
  await Promise.all([a.submit("r1"), b.submit("r2")]);
  expect((await a.view()).active?.sampled).toBe(1);
  expect((await first.scan({ collection: "review_run" }, call)).items).toHaveLength(2);
  expect((await first.scan({ collection: "review_hook_trial_sample" }, call)).items).toHaveLength(1);
  const results = await Promise.all([a.trials.stop(active!.batchId, owner, call), b.trials.stop(active!.batchId, owner, call)]);
  expect(results[0].report).toEqual(results[1].report);
  expect(results[0].report?.endReason).toBe("stopped");
  expect((await first.scan({ collection: "review_hook_trial_report" }, call)).items).toHaveLength(1);
  expect((await first.scan({ collection: "review_hook_trial_sample" }, call)).items).toHaveLength(0);
}

it("protects the last slot and one final report across independent SQLite connections", async () => {
  const root = resolve("build/tmp/hook-host");
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, "trials-"));
  const dbPath = join(dir, "state.sqlite");
  const a = createSqliteStorageBundle({ dbPath });
  const b = createSqliteStorageBundle({ dbPath });
  try {
    await race(a.stateStore, b.stateStore);
  } finally {
    await a.close();
    await b.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

const pgUrl = process.env.AICR_PG_TEST_URL;
it.skipIf(!pgUrl)("protects the last slot and one final report across PostgreSQL replicas", async () => {
  const opts = { connectionString: pgUrl!, namespace: "hook-trials-" + randomUUID() };
  const a = createPostgresStorageBundle(opts);
  const b = createPostgresStorageBundle(opts);
  try {
    await a.ensureSchema();
    await race(a.stateStore, b.stateStore);
  } finally {
    await Promise.all([a.close(), b.close()]);
  }
});

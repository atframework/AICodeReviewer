import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

import { describe, expect, it, vi } from "vitest";

import type { HookStep } from "@aicr/plugin-host";
import { ErrorCode } from "@aicr/plugin-sdk";
import { createTestCall, createTestScope } from "@aicr/plugin-sdk/testing";
import { createPostgresStorageBundle } from "@aicr/plugin-storage-postgres";
import { createSqliteStorageBundle } from "@aicr/plugin-storage-sqlite";

import { configureHookPerformance } from "../src/bootstrap/hook-performance.js";
import { HOOK_ATTEMPTS, type ReviewHookAttempt } from "../src/bootstrap/result-delivery-hooks.js";

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 20, 12, 35);
const scope = (workspaceUid = "one") => createTestCall({ scope: createTestScope({ workspaceUid, workspaceId: workspaceUid }) });
const call = scope();

function step(seq: number, elapsedMs = 1, extra: Partial<HookStep> = {}): HookStep {
  return {
    seq, elapsedMs, instanceId: "guard", version: "1", phase: "before", timeoutMs: 500,
    decision: "pass", required: true, endedAt: NOW - 1, ...extra,
  };
}

function attempt(id: string, steps: HookStep[], extra: Partial<ReviewHookAttempt> = {}): ReviewHookAttempt {
  return {
    attemptId: id, steps, workspaceUid: "one", runId: "run-private", operationId: "write",
    operation: "delivery.send", channel: "wecom", destination: "destination-private", inputDigest: "digest",
    revision: "stable", generation: "gen-a", fence: 1, startedAt: NOW - 500, endedAt: NOW - 1, state: "settled",
    ...extra,
  };
}

describe("hook performance baselines", () => {
  it("merges a 90/10 replica split into one histogram, even with concurrent duplicate attempts and a restart", async () => {
    const root = resolve("build/tmp/hook-host");
    mkdirSync(root, { recursive: true });
    const dir = mkdtempSync(join(root, "metrics-"));
    const dbPath = join(dir, "state.sqlite");
    const a = createSqliteStorageBundle({ dbPath });
    const b = createSqliteStorageBundle({ dbPath });
    let clock = NOW;
    const now = () => clock;
    const first = configureHookPerformance({ store: a.stateStore, now });
    const second = configureHookPerformance({ store: b.stateStore, now });
    const samples = Array.from({ length: 100 }, (_, i) =>
      step(i + 1, i < 50 ? 1 : i < 95 ? 5 : i < 99 ? 20 : 50, {
        endedAt: NOW - (i < 90 ? 2 * 3_600_000 : 10), decision: i === 99 ? "timed_out" : "pass",
      }));
    const left = attempt("left", samples.slice(0, 90));
    const right = attempt("right", samples.slice(90), { generation: "gen-b" });
    try {
      await Promise.all([first.record(left, call), second.record(left, call), second.record(right, call)]);
      await first.record({ ...right, steps: [...right.steps, step(101, 10, { phase: "after", decision: "ok" })] }, call);
      const old = samples.map((item) => ({ ...item, elapsedMs: 5, decision: "pass" as const, endedAt: item.endedAt - DAY }));
      await second.record(attempt("old", old), call);
      const restarted = configureHookPerformance({ store: b.stateStore, now });
      await restarted.record(attempt("right", right.steps.map((item) => ({ ...item, endedAt: NOW - DAY }))), call);
      const report = await restarted.window("one", "24h", call);
      expect(report.truncated).toBe(false);
      expect(report.rows).toHaveLength(2);
      expect(report.rows.find((row) => row.phase === "before")).toMatchObject({
        current: { calls: 100, samples: 100, p50Ms: 1, p95Ms: 5, p99Ms: 20, timeouts: 1, timeoutRate: 0.01 },
        previous: { samples: 100, p50Ms: 5, p95Ms: 5, p99Ms: 5 },
        delta: { p50Ms: -4, p95Ms: 0, p99Ms: 15, timeoutRatePoints: 1 }, reasons: [],
      });
      expect(report.rows.find((row) => row.phase === "after")).toMatchObject({
        current: { calls: 1, samples: 1, p50Ms: 20 }, previous: null, delta: { p50Ms: null, timeoutRatePoints: null },
        reasons: ["no_baseline", "insufficient_p95", "insufficient_p99"],
      });
      clock += 61 * DAY;
      await restarted.sweep(call);
      await restarted.record(left, call);
      for (const collection of ["hook_performance_seen", "hook_performance_edge", "hook_performance_hour"]) {
        expect((await a.stateStore.scan({ collection }, call)).items).toEqual([]);
      }
    } finally {
      await a.close();
      await b.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each(["24h", "7d", "30d"] as const)("uses adjacent half-open windows by handler end for %s", async (period) => {
    const db = createSqliteStorageBundle({ dbPath: ":memory:" });
    const metrics = configureHookPerformance({ store: db.stateStore, now: () => NOW });
    const span = (period === "24h" ? 1 : period === "7d" ? 7 : 30) * DAY;
    try {
      const boundaries = [NOW - 2 * span - 1, NOW - 2 * span, NOW - span - 1, NOW - span, NOW - 1, NOW];
      await metrics.record(attempt("times", boundaries.map((endedAt, index) => step(index + 1, index + 1, { endedAt }))), call);
      const result = await metrics.window("one", period, call);
      expect(result).toMatchObject({
        previousFrom: NOW - 2 * span, from: NOW - span, to: NOW,
        rows: [{
          previous: { calls: 2, firstAt: NOW - 2 * span, lastAt: NOW - span - 1 },
          current: { calls: 2, firstAt: NOW - span, lastAt: NOW - 1 },
          delta: { p50Ms: 0, p95Ms: null, p99Ms: null, timeoutRatePoints: 0 },
          reasons: ["insufficient_p95", "insufficient_p99"],
        }],
      });
    } finally {
      await db.close();
    }
  });

  it("counts concurrent retries with distinct attempt IDs in the same completed hour", async () => {
    const db = createSqliteStorageBundle({ dbPath: ":memory:" });
    const now = () => NOW;
    const a = configureHookPerformance({ store: db.stateStore, now });
    const b = configureHookPerformance({ store: db.stateStore, now });
    try {
      await Promise.all(Array.from({ length: 50 }, (_, index) => (index % 2 ? a : b).record(
        attempt("retry-" + index, [step(1, 5, { endedAt: NOW - 2 * 3_600_000 })]), call,
      )));
      expect((await b.window("one", "24h", call)).rows[0]?.current?.calls).toBe(50);
    } finally {
      await db.close();
    }
  });

  it("warns about failed writes without exposing handler data and expires the warning with the window", async () => {
    const db = createSqliteStorageBundle({ dbPath: ":memory:" });
    let clock = NOW;
    const metrics = configureHookPerformance({ store: db.stateStore, now: () => clock });
    try {
      await metrics.record(attempt("ok", [step(1)]), call);
      await metrics.record(attempt("baseline", [step(1, 15, { endedAt: NOW - DAY })]), call);
      const failure = vi.spyOn(db.stateStore, "commit").mockRejectedValueOnce(new Error("offline"));
      await expect(metrics.record(attempt("sensitive", [step(1)]), call)).rejects.toThrow("offline");
      failure.mockRestore();
      const view = await metrics.window("one", "24h", call);
      expect(view.truncated).toBe(true);
      expect(view.rows[0]?.reasons).toContain("incomplete");
      expect(view.rows[0]?.delta.p50Ms).toBeNull();
      const read = async () => (await db.stateStore.scan({ collection: "hook_performance_gap" }, call)).items;
      expect(await read()).toHaveLength(1);
      expect(JSON.stringify(await read())).not.toMatch(/sensitive|private|guard/u);
      clock += 3 * DAY;
      expect((await metrics.window("one", "24h", call)).truncated).toBe(false);
      clock += 60 * DAY;
      await metrics.sweep(call);
      expect(await read()).toEqual([]);
    } finally { db.close(); }
  });

  const pgUrl = process.env.AICR_PG_TEST_URL;
  it.skipIf(!pgUrl)("deduplicates simultaneous PostgreSQL updates to the same histogram", async () => {
    const options = { namespace: "hook-perf-" + randomUUID(), connectionString: pgUrl! };
    const a = createPostgresStorageBundle(options);
    const b = createPostgresStorageBundle(options);
    const first = configureHookPerformance({ store: a.stateStore, now: () => NOW });
    const second = configureHookPerformance({ store: b.stateStore, now: () => NOW });
    try {
      await a.ensureSchema();
      const before = step(1, 4, { endedAt: NOW - 2 * 3_600_000 });
      await Promise.all([
        first.record(attempt("same", [before]), call),
        second.record(attempt("same", [before, step(2, 3, { phase: "after", decision: "ok" })]), call),
        first.record(attempt("retry", [before]), call),
      ]);
      const { rows } = await second.window("one", "24h", call);
      expect(rows.find((row) => row.phase === "before")?.current?.calls).toBe(2);
      expect(rows.find((row) => row.phase === "after")?.current?.calls).toBe(1);
    } finally {
      await Promise.all([a.close(), b.close()]);
    }
  });

  it("bounds large writes and flags incomplete comparisons above the query group cap", async () => {
    const db = createSqliteStorageBundle({ dbPath: ":memory:" });
    const commit = vi.spyOn(db.stateStore, "commit");
    const metrics = configureHookPerformance({ store: db.stateStore, now: () => NOW });
    try {
      const steps = Array.from({ length: 513 }, (_, i) => step(i + 1, 1, { instanceId: "policy-" + i }));
      await metrics.record(attempt("long", steps), call);
      expect(commit.mock.calls.every(([job]) => job.mutations.length <= 257)).toBe(true);
      const report = await metrics.window("one", "24h", call);
      expect(report.truncated).toBe(true);
      expect(report.rows).toHaveLength(512);
      expect(report.rows.every((row) => row.reasons.includes("incomplete") && row.delta.p50Ms === null)).toBe(true);
    } finally {
      await db.close();
    }
  });

  it("keeps known outcomes with missing timing, excludes cancellations and unknown outcomes from the rate", async () => {
    const db = createSqliteStorageBundle({ dbPath: ":memory:" });
    const metrics = configureHookPerformance({ store: db.stateStore, now: () => NOW });
    try {
      await metrics.record(attempt("started", [step(1)], { state: "started" }), call);
      await metrics.record(attempt("outcomes", [
        step(1, 0, { decision: "deny" }),
        step(2, NaN, { decision: "failed" }),
        step(3, -1, { decision: "timed_out" }),
        step(4, 1, { decision: "cancelled" }),
        step(5, 1, { decision: "skipped" }),
        step(6, 1, { decision: "unknown" as never }),
        step(7, 70_000, { decision: "patch", changes: { private: "sensitive" } }),
      ]), call);
      const result = await metrics.window("one", "24h", call);
      expect(result.rows).toHaveLength(1);
      expect(result.rows[0]?.current).toMatchObject({
        calls: 6, successes: 1, denials: 1, failures: 1, timeouts: 1, cancellations: 1, unknown: 1,
        samples: 2, missingTimings: 2, p50Ms: 1, p95Ms: null, p99Ms: null, overflow: ["p95", "p99"], timeoutRate: 0.25,
      });
      expect(result.rows[0]?.reasons).toEqual(expect.arrayContaining(["incomplete", "overflow", "missing_timings"]));
      expect(JSON.stringify(result)).not.toMatch(/private|sensitive/u);
      for (const collection of ["hook_performance_seen", "hook_performance_edge", "hook_performance_hour"]) {
        expect(JSON.stringify((await db.stateStore.scan({ collection }, call)).items)).not.toMatch(/private|sensitive/u);
      }
    } finally {
      await db.close();
    }
  });

  it("separates policy, plugin, timeout, workspace and channel changes, rechecking access to samples", async () => {
    const db = createSqliteStorageBundle({ dbPath: ":memory:" });
    const metrics = configureHookPerformance({ store: db.stateStore, now: () => NOW });
    const row = attempt("active", [step(1)]);
    const other = attempt("other", [step(1)], { workspaceUid: "other", runId: "other-run" });
    try {
      await expect(metrics.record(other, call)).rejects.toThrow(ErrorCode.Denied);
      await expect(metrics.window("other", "24h", call)).rejects.toThrow(ErrorCode.Denied);
      await metrics.record(other, scope("other"));
      await metrics.record(row, call);
      await metrics.record(attempt("version", [step(1, 1, { version: "2" })]), call);
      await metrics.record(attempt("policy", [step(1)], { revision: "changed" }), call);
      await metrics.record(attempt("timeout", [step(1, 1, { timeoutMs: 1000 })]), call);
      await metrics.record(attempt("channel", [step(1)], { channel: "http" }), call);
      const key = { collection: HOOK_ATTEMPTS, key: row.runId + ":" + row.attemptId };
      await db.stateStore.commit({ preconditions: [], mutations: [
        { ...key, op: "put", value: row }, { collection: HOOK_ATTEMPTS, key: "other-run:other", op: "put", value: other },
      ] }, call);
      const allowed = vi.fn(async () => true);
      const report = await metrics.window("one", "24h", call, allowed);
      expect(report.rows).toHaveLength(5);
      expect(allowed).toHaveBeenCalledExactlyOnceWith(row.runId);
      expect(report.rows.filter((item) => item.sample)).toMatchObject([{
        sample: { runId: row.runId, attemptId: row.attemptId }, current: { calls: 1 },
        reasons: expect.arrayContaining(["policy_changed", "version_changed", "timeout_changed"]),
      }]);
      const revoked = await metrics.window("one", "24h", call, async () => false);
      expect(revoked.rows.some((item) => item.sample)).toBe(false);
      await db.stateStore.commit({ preconditions: [], mutations: [{ ...key, op: "delete" }] }, call);
      const expired = await metrics.window("one", "24h", call, allowed);
      expect(expired.rows.some((item) => item.sample)).toBe(false);
      expect(expired.rows).toHaveLength(5);
    } finally {
      await db.close();
    }
  });
});

import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";

import { describe, expect, it } from "vitest";
import { createMemoryConfigStore } from "@aicr/core";
import { closeStoreDb, createAgentOrchestrationStore, createReviewRouteDecisionStore, createReviewRouteShadowStore,
  createSearchObservationStore, createStoreDb } from "@aicr/store";
import { createRoutingStatsReader } from "../src/routing-route.js";
import { createObservabilityApi } from "../src/observability-api.js";
import { createSharedReviewSeries } from "../src/review-metrics-shared.js";
import { formatReviewMetricsPrometheus } from "../src/review-metric-series.js";
import { makeOtlpReviewMetrics } from "../src/review-otlp-metrics.js";

const pgUrl = process.env.AICR_PG_TEST_URL;
describe.each(["sqlite", "postgres"] as const)("routing statistics (%s)", backend => {
it.skipIf(backend === "postgres" && !pgUrl)("authenticates statistics and reports strategy use independently from evaluation", async () => {
  const parent = resolve("build/tmp/routing-stats");
  await mkdir(parent, { recursive: true });
  const scratch = await mkdtemp(join(parent, "admin-"));
  const schema = `aicr_routing_stats_${randomUUID().replaceAll("-", "")}`;
  const store = backend === "sqlite" ? createStoreDb(join(scratch, "stats.sqlite"))
    : await createStoreDb({ kind: "postgres", url: pgUrl!, schema });
  const sessions = createMemoryConfigStore();
  try {
    const config = { username: "admin", password: "fixture-password", sessionTtlSeconds: 60 };
    const namespace = "fixture";
    const reader = createRoutingStatsReader({ store, namespace, minimumEffectiveSamples: () => 1 });
    const app = createObservabilityApi({ store, adminAuth: config, sessionStore: sessions, routingStats: reader });
    expect((await app.request("/stats/routing")).status).toBe(401);
    const login = await app.request("/login", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: config.username, password: config.password }) });
    const { token } = await login.json();
    const options = { headers: { Authorization: `Bearer ${token}` } };
    expect((await app.request("/stats/routing?from=today", options)).status).toBe(400);
    const noStore = createObservabilityApi({ adminAuth: config, sessionStore: sessions });
    expect((await noStore.request("/stats/routing", options)).status).toBe(503);

    const routing = createReviewRouteDecisionStore(store, namespace);
    for (const [workspaceId, initialTier, requiredTier] of [["alpha", "complex", "simple"], ["beta", "simple", null]]) {
      const runId = `${workspaceId}-run`;
      const key = { runId, workspaceId, identity: "fixed" };
      const selected = initialTier === "complex";
      await routing.claim(key, {});
      await routing.settle(key, { ...(selected ? { strategyName: "证据选路" } : {}),
        classification: { reason: "incomplete", ...(selected ? { incompleteReasons: ["file_limit", "input_budget", "file_limit", "invalid_fixture_reason"] } : {}) },
        evaluation: { decisionId: runId, eligible: true, samplingVersion: 1,
        stratum: { policy: "fixture-v1", taskKind: "code_review", initialTier }, primary: { selected, probability: Number(selected) } } });
      if (requiredTier) await routing.recordInlineAssessment(key, { source: "inline", decisionId: runId, rubricVersion: 1,
        assessment: { state: "decisive", requiredTier, evidenceRefs: [{ path: "private/unpublished" }] } });
    }
    const unsampled = { runId: "without-evaluation", workspaceId: "alpha", identity: "fixed" };
    await routing.claim(unsampled, {});
    await routing.settle(unsampled, { strategyName: "证据选路" });
    const planning = createAgentOrchestrationStore(store, namespace);
    await planning.submit({ workspaceId: "gamma", taskId: "task", runId: "plan-run", snapshot: "fixed", digest: "input",
      source: { requestId: "reference", runId: "source", revision: "fixed" }, objective: "Check persisted strategies.",
      acceptance: [{ id: "ready", criterion: "Show a name." }], mode: "execute", budgetMicros: 100, maxParallel: 1,
      deadline: Date.now() + 60_000, promptDigest: "prompt", planningStrategy: "分档规划" });
    const current = new URLSearchParams({ to: new Date(Date.now() + 1_000).toISOString() });
    const global = await app.request(`/stats/routing?${current}`, options);
    expect(global.status).toBe(200);
    expect(global.headers.get("Cache-Control")).toBe("no-store");
    const counters = await global.json();
    expect(counters).toMatchObject({ eligible: 2, selected: 1, misrouteRate: null, rawCounts: { fp: 1 },
      classifierInput: { incomplete: 2, byReason: { file_limit: 1, input_budget: 1, unrecorded: 1 } },
      misrouteInterval: { lower: 0.5, upper: 1 }, strata: expect.arrayContaining([
        expect.objectContaining({ workspace: "alpha", policy: "fixture-v1", strategyName: "证据选路" }),
      ]) });
    expect(counters.strategyUsage).toEqual([
      { workspace: "alpha", kind: "review_routing", strategyName: "证据选路", count: 2 },
      { workspace: "beta", kind: "review_routing", strategyName: null, count: 1 },
      { workspace: "gamma", kind: "task_planning", strategyName: "分档规划", count: 1 },
    ]);
    expect(JSON.stringify(counters)).not.toContain("private/unpublished");
    expect(JSON.stringify(counters)).not.toContain("invalid_fixture_reason");
    current.set("workspace", "alpha");
    expect(await (await app.request(`/stats/routing?${current}`, options)).json()).toMatchObject({ scope: "alpha", misrouteRate: 1,
      strategyUsage: [{ workspace: "alpha", kind: "review_routing", strategyName: "证据选路", count: 2 }] });
    current.set("workspace", "gamma");
    expect(await (await app.request(`/stats/routing?${current}`, options)).json()).toMatchObject({ scope: "gamma", eligible: 0,
      strategyUsage: [{ workspace: "gamma", kind: "task_planning", strategyName: "分档规划", count: 1 }] });
    current.set("workspace", "empty");
    expect(await (await app.request(`/stats/routing?${current}`, options)).json()).toMatchObject({ scope: "empty", eligible: 0, misrouteRate: null });

    const lateKey = { runId: "late-shadow", workspaceId: "alpha", identity: "fixed" };
    const hour = 3_600_000;
    const start = Math.floor(Date.now() / hour) * hour - hour;
    await routing.claim(lateKey, {});
    await routing.settle(lateKey, { strategyName: "fixed-strategy", classification: { reason: "incomplete", incompleteReasons: ["missing_file"] },
      evaluation: { decisionId: lateKey.runId, eligible: true, samplingVersion: 1,
      stratum: { policy: "fixture-v1", taskKind: "code_review", initialTier: "simple" }, primary: { selected: true, probability: 1 } } });
    if (store.kind === "sqlite") store.sqlite.prepare("UPDATE review_route_decisions SET created_at=? WHERE run_id=?").run(start + 60_000, lateKey.runId);
    else await store.pool.query("UPDATE review_route_decisions SET created_at=$1 WHERE run_id=$2", [start + 60_000, lateKey.runId]);
    const shadow = createReviewRouteShadowStore(store, namespace);
    expect(await shadow.enqueue(lateKey, lateKey.runId, "shadow", { configSnapshotId: "cfg-fixture", source: {} })).toBe(true);
    const job = (await shadow.claim())!;
    expect(await shadow.start(job, { costMicros: 100, dailyBudgetMicros: 200, maxConcurrent: 1 })).toBe("started");
    const read = async (from: number, to: number) => {
      const window = new URLSearchParams({ from: new Date(from).toISOString(), to: new Date(to).toISOString(), workspace: "alpha" });
      const response = await app.request(`/stats/routing?${window}`, options);
      expect(response.status).toBe(200);
      return response.json();
    };
    expect(await read(start, start + hour)).toMatchObject({ unknownByReason: { pending: 1 },
      referenceJobs: [{ phase: "shadow", total: 1, settled: 0, costMicros: "0", unknownCostCount: 1 }] });
    expect(await read(start + 59_999, start + 120_000)).toMatchObject({ unknownByReason: { pending: 1 } });
    const lookup = "SELECT hourly, minutely FROM review_metric_rollups WHERE family = 'routing' AND hour_at = ";
    const stored = async () => store.kind === "sqlite" ? store.sqlite.prepare(lookup + "?").get(start) :
      (await store.pool.query(lookup + "$1", [start])).rows[0];
    expect(await stored()).toMatchObject({ hourly: expect.any(String), minutely: expect.any(String) });
    expect(await shadow.settle(job, { decisionId: lateKey.runId, assessment: { state: "decisive", requiredTier: "complex" } }, 76)).toBe(true);
    expect(await stored()).toEqual({ hourly: null, minutely: null });
    const refreshed = { rawCounts: { fn: 1 }, unknownByReason: {},
      classifierInput: { incomplete: 1, byReason: { missing_file: 1 } },
      referenceJobs: [{ phase: "shadow", total: 1, settled: 1, costMicros: "76", unknownCostCount: 0 }] };
    expect(await read(start, start + hour)).toMatchObject(refreshed);
    expect(await read(start + 59_999, start + 120_000)).toMatchObject(refreshed);
    const exportReader = createSearchObservationStore(store, namespace);
    try {
      const series = await createSharedReviewSeries(exportReader, namespace, () => 1, () => 30)({
        now: start + hour, families: ["routing"], workspaces: ["alpha"], routingWindowHours: 1,
      });
      const metricName = "aicr_routing_reference_cost_microdollars";
      expect(formatReviewMetricsPrometheus(series)).toContain(
        metricName + '{namespace="fixture",scope="workspace",workspace="alpha",direction="shadow"} 76',
      );
      expect(formatReviewMetricsPrometheus(series)).toContain(
        'aicr_routing_classifier_incomplete_by_reason{namespace="fixture",scope="workspace",workspace="alpha",reason="missing_file"} 1',
      );
      const payload = makeOtlpReviewMetrics({ namespace, series, processStartedAt: start, collectedAt: start + hour });
      expect(payload.scopeMetrics[0]?.metrics.find(metric => metric.descriptor.name === metricName)?.dataPoints)
        .toEqual(expect.arrayContaining([expect.objectContaining({ attributes: expect.objectContaining({ workspace: "alpha" }), value: 76 })]));
    } finally { await exportReader.close(); }
  } finally {
    await sessions.close();
    if (store.kind === "postgres") await store.pool.query(`DROP SCHEMA "${schema}" CASCADE`);
    await closeStoreDb(store);
    await rm(scratch, { recursive: true, force: true });
  }
});
});

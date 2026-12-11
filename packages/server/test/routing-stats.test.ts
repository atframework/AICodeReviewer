import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";

import { describe, expect, it } from "vitest";
import { createMemoryConfigStore } from "@aicr/core";
import { closeStoreDb, createAgentOrchestrationStore, createReviewRouteDecisionStore, createReviewRouteShadowStore,
  createSearchObservationStore, createStoreDb } from "@aicr/store";
import { createRoutingStatsReader } from "../src/routing-route.js";
import { createRoutingSeriesReader } from "../src/routing-series-route.js";
import { createSearchSeriesReader } from "../src/search-series-route.js";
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
    const routingOptions = { store, namespace, minimumEffectiveSamples: () => 1 };
    const observations = createSearchObservationStore(store, namespace);
    const app = createObservabilityApi({ store, adminAuth: config, sessionStore: sessions, routingStats: createRoutingStatsReader(routingOptions),
      routingSeries: createRoutingSeriesReader(routingOptions), searchSeries: createSearchSeriesReader(observations, () => 30) });
    expect((await app.request("/stats/routing")).status).toBe(401);
    expect((await app.request("/stats/routing/series")).status).toBe(401);
    expect((await app.request("/stats/search/series")).status).toBe(401);
    const login = await app.request("/login", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: config.username, password: config.password }) });
    const { token } = await login.json();
    const options = { headers: { Authorization: `Bearer ${token}` } };
    expect((await app.request("/stats/routing?from=today", options)).status).toBe(400);
    const noStore = createObservabilityApi({ adminAuth: config, sessionStore: sessions });
    expect((await noStore.request("/stats/routing", options)).status).toBe(503);
    expect((await noStore.request("/stats/routing/series", options)).status).toBe(503);
    expect((await noStore.request("/stats/search/series", options)).status).toBe(503);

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
    const minute = 60_000;
    const path = (family: string, group: string, from = start - 1, to = start + 15 * minute, step = "5m") =>
      `/stats/${family}/series?${new URLSearchParams({ from: new Date(from).toISOString(), to: new Date(to).toISOString(), workspace: "alpha", group, step })}`;
    const series = async (url: string) => {
      const response = await app.request(url, options);
      expect(response.status).toBe(200);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      return response.json();
    };
    const pending = await series(path("routing", "quality"));
    expect(pending.buckets).toHaveLength(4);
    expect(pending.buckets[0]).toMatchObject({ from: start - 1, to: start, partial: true, state: "empty" });
    expect(pending.buckets[1]).toMatchObject({ values: { selected: 1, unknown: 1,
      misroute: { value: null, lower: 0, upper: 1, reason: "insufficient_assessment" } } });
    expect((await series(path("routing", "unknown"))).buckets[1].values).toMatchObject({ pending: 1 });
    expect((await series(path("routing", "classifier"))).buckets[1].values).toMatchObject({ incomplete: 1, missing_file: 1 });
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
    expect((await series(path("routing", "quality"))).buckets[1].values).toMatchObject({ unknown: 0, misroute: { value: 1 } });
    expect((await series(path("routing", "references"))).buckets[1].values).toMatchObject({ "shadow.cost": "76", "shadow.settled": 1 });
    expect((await series(path("routing", "review_strategies"))).buckets[1].values).toMatchObject({ 'strategy:"fixed-strategy"': 1 });

    try {
      await observations.append([
        ...Array.from({ length: 100 }, (_, index) => ({ id: `search-${index}`, workspace: "alpha",
          occurredAt: start + (index < 2 ? 0 : 5 * minute) + index + 1, kind: "lookup" as const,
          outcome: index === 0 || (index >= 2 && index <= 10) ? "hit" as const : "miss" as const })),
        { id: "end-exclusive", workspace: "alpha", occurredAt: start + 15 * minute, kind: "lookup", outcome: "hit" },
        { id: "other-workspace", workspace: "beta", occurredAt: start + 60, kind: "lookup", outcome: "hit" },
        { id: "outside-first-edge", workspace: "alpha", occurredAt: start - 2, kind: "lookup", outcome: "hit" },
        { id: "long-query", workspace: "alpha", occurredAt: start + 11 * minute, kind: "query", outcome: "timeout",
          durationMs: 400_000, truncated: false },
        { id: "legacy-long-query", workspace: "alpha", occurredAt: start + 12 * minute, kind: "query", outcome: "timeout",
          durationMs: 400_000, truncated: false },
      ]);
      const legacySql = "UPDATE review_search_observations SET duration_bucket = -1 WHERE event_id = 'legacy-long-query'";
      if (store.kind === "sqlite") store.sqlite.prepare(legacySql).run();
      else await store.pool.query(legacySql);
      const finer = await series(path("search", "overview"));
      expect(finer.buckets[1].values.snapshotHitRate).toEqual({ value: 0.5, numerator: 1, denominator: 2 });
      expect(finer.buckets[2].values.snapshotHitRate).toEqual({ value: 9 / 98, numerator: 9, denominator: 98 });
      expect(finer.buckets[3].values.queryP95).toMatchObject({ value: null, denominator: 2, reason: "above_histogram" });
      const broaderPath = path("search", "overview", start, start + 15 * minute, "15m");
      expect((await series(broaderPath)).buckets[0].values.snapshotHitRate).toEqual({ value: 0.1, numerator: 10, denominator: 100 });
      expect((await series(broaderPath)).buckets[0].state).toBe("recorded");
      const older = start - 31 * 24 * hour;
      expect((await series(path("search", "lookups", older, older + hour, "1h"))).buckets[0])
        .toMatchObject({ state: "outside_retention", values: { hit: null } });
      const invalidStep = await app.request(path("search", "lookups", older, older + hour), options);
      expect(invalidStep.status).toBe(400);
      expect((await invalidStep.json()).availableSteps).not.toContain("5m");
      const capacitySql = `INSERT INTO review_search_capacity_history
        (namespace,root_id,workspace_id,hour_start,last_attempt,last_complete,checkout_bytes,index_bytes,residual_bytes,ready_snapshots)
        VALUES (${backend === "postgres" ? "$1,$2,$3,$4,$5,$6,$7,$8,$9,$10" : "?,?,?,?,?,?,?,?,?,?"})`;
      const capacityInput = [namespace, "cache-a", "alpha", start, start + minute, start + 10, "9007199254740993", 0, 0, 1];
      if (store.kind === "postgres") await store.pool.query(capacitySql, capacityInput);
      else store.sqlite.prepare(capacitySql).run(...capacityInput);
      const inventory = await series(path("search", "capacity", start - 1, start + hour, "1h"));
      expect(inventory.buckets[0].values.checkout).toBeNull();
      expect(inventory.buckets[1]).toMatchObject({ sampledHour: start, measuredRoots: 1, observedRoots: 1, state: "partial",
        values: { checkout: "9007199254740993", readySnapshots: 1 } });
      expect((await app.request(path("search", "capacity"), options)).status).toBe(400);
    } finally {
      await observations.close();
    }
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

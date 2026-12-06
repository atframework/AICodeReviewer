import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";

import { describe, expect, it } from "vitest";
import { createMemoryConfigStore } from "@aicr/core";
import { closeStoreDb, createAgentOrchestrationStore, createReviewRouteDecisionStore, createStoreDb } from "@aicr/store";
import { createRoutingStatsReader } from "../src/routing-route.js";
import { createObservabilityApi } from "../src/observability-api.js";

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
      await routing.settle(key, { ...(selected ? { strategyName: "证据选路" } : {}), evaluation: { decisionId: runId, eligible: true, samplingVersion: 1,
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
      misrouteInterval: { lower: 0.5, upper: 1 }, strata: expect.arrayContaining([
        expect.objectContaining({ workspace: "alpha", policy: "fixture-v1", strategyName: "证据选路" }),
      ]) });
    expect(counters.strategyUsage).toEqual([
      { workspace: "alpha", kind: "review_routing", strategyName: "证据选路", count: 2 },
      { workspace: "beta", kind: "review_routing", strategyName: null, count: 1 },
      { workspace: "gamma", kind: "task_planning", strategyName: "分档规划", count: 1 },
    ]);
    expect(JSON.stringify(counters)).not.toContain("private/unpublished");
    current.set("workspace", "alpha");
    expect(await (await app.request(`/stats/routing?${current}`, options)).json()).toMatchObject({ scope: "alpha", misrouteRate: 1,
      strategyUsage: [{ workspace: "alpha", kind: "review_routing", strategyName: "证据选路", count: 2 }] });
    current.set("workspace", "gamma");
    expect(await (await app.request(`/stats/routing?${current}`, options)).json()).toMatchObject({ scope: "gamma", eligible: 0,
      strategyUsage: [{ workspace: "gamma", kind: "task_planning", strategyName: "分档规划", count: 1 }] });
    current.set("workspace", "empty");
    expect(await (await app.request(`/stats/routing?${current}`, options)).json()).toMatchObject({ scope: "empty", eligible: 0, misrouteRate: null });
  } finally {
    await sessions.close();
    if (store.kind === "postgres") await store.pool.query(`DROP SCHEMA "${schema}" CASCADE`);
    await closeStoreDb(store);
    await rm(scratch, { recursive: true, force: true });
  }
});
});

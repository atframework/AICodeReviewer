import { mkdtemp, mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";

import { expect, it } from "vitest";
import { createMemoryConfigStore } from "@aicr/core";
import { closeStoreDb, createReviewRouteDecisionStore, createStoreDb } from "@aicr/store";
import { createRoutingStatsReader } from "../src/routing-route.js";
import { createObservabilityApi } from "../src/observability-api.js";

it("authenticates routing statistics and keeps partial coverage outside overall estimates", async () => {
  const parent = resolve("build/tmp/routing-stats");
  await mkdir(parent, { recursive: true });
  const scratch = await mkdtemp(join(parent, "admin-"));
  const store = createStoreDb(join(scratch, "stats.sqlite"));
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
      await routing.settle(key, { evaluation: { decisionId: runId, eligible: true, samplingVersion: 1,
        stratum: { policy: "fixture-v1", taskKind: "code_review", initialTier }, primary: { selected, probability: Number(selected) } } });
      if (requiredTier) await routing.recordInlineAssessment(key, { source: "inline", decisionId: runId, rubricVersion: 1,
        assessment: { state: "decisive", requiredTier, evidenceRefs: [{ path: "private/unpublished" }] } });
    }
    const current = new URLSearchParams({ to: new Date(Date.now() + 1_000).toISOString() });
    const global = await app.request(`/stats/routing?${current}`, options);
    expect(global.status).toBe(200);
    expect(global.headers.get("Cache-Control")).toBe("no-store");
    const counters = await global.json();
    expect(counters).toMatchObject({ eligible: 2, selected: 1, misrouteRate: null, rawCounts: { fp: 1 },
      misrouteInterval: { lower: 0.5, upper: 1 } });
    expect(JSON.stringify(counters)).not.toContain("private/unpublished");
    current.set("workspace", "alpha");
    expect(await (await app.request(`/stats/routing?${current}`, options)).json()).toMatchObject({ scope: "alpha", misrouteRate: 1 });
    current.set("workspace", "empty");
    expect(await (await app.request(`/stats/routing?${current}`, options)).json()).toMatchObject({ scope: "empty", eligible: 0, misrouteRate: null });
  } finally {
    await sessions.close();
    await closeStoreDb(store);
  }
});

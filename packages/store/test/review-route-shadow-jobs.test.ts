import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

import { closeStoreDb, createStoreDb } from "../src/database.js";
import { createReviewRouteDecisionStore } from "../src/review-route-decisions.js";
import { createReviewRouteShadowStore } from "../src/review-route-shadow-jobs.js";
import { readRoutingEvaluationStrata } from "../src/routing-strata.js";

const pgUrl = process.env.AICR_PG_TEST_URL;

describe.each(["sqlite", "postgres"] as const)("routing shadow queue (%s)", kind => {
  it.skipIf(kind === "postgres" && !pgUrl)("fences dispatch, budgets concurrent replicas, and merges only the primary reference", async () => {
    const parent = resolve("build/tmp/route-shadow-jobs");
    await mkdir(parent, { recursive: true });
    const directory = await mkdtemp(join(parent, "state-"));
    const schema = `aicr_shadow_${randomUUID().replaceAll("-", "")}`;
    const open = () => kind === "sqlite" ? Promise.resolve(createStoreDb(join(directory, "shadow.sqlite")))
      : createStoreDb({ kind: "postgres", url: pgUrl!, schema });
    const primary = await open();
    const replica = await open();
    const namespace = "shadow-tests";
    const queue = createReviewRouteShadowStore(primary, namespace);
    const peer = createReviewRouteShadowStore(replica, namespace);
    const decisions = createReviewRouteDecisionStore(primary, namespace);
    const input = { configSnapshotId: "cfg-a", source: { event: "fixed-source" } };
    const seed = async (runId: string, tier: "simple" | "complex", workspaceId: string) => {
      const key = { runId, workspaceId, identity: "fixed" };
      expect(await decisions.claim(key, {})).toBe("claimed");
      await decisions.settle(key, { evaluation: { decisionId: runId, eligible: true, samplingVersion: 1,
        stratum: { initialTier: tier, taskKind: "code_review", policy: "test" },
        primary: { selected: true, probability: 1 }, complexReplay: { selected: true, probability: 1 } } });
      return key;
    };
    try {
      const a = await seed("a", "simple", "first");
      const b = await seed("b", "simple", "first");
      const c = await seed("c", "complex", "second");
      expect(await queue.enqueue(a, "wrong", "shadow", input)).toBe(false);
      expect(await queue.enqueue(a, "a", "reverse_shadow", input)).toBe(false);
      expect(await queue.enqueue(a, "a", "shadow", input)).toBe(true);
      expect(await peer.enqueue(a, "a", "shadow", input)).toBe(false);
      expect(await queue.enqueue(b, "b", "shadow", input)).toBe(true);
      expect(await peer.enqueue(c, "c", "reverse_shadow", input)).toBe(true);
      expect(await peer.listActiveConfigSnapshotIds()).toEqual(["cfg-a"]);

      const [x, y] = await Promise.all([queue.claim(), peer.claim()]);
      expect(new Set([x?.runId, y?.runId])).toEqual(new Set(["a", "b"]));
      expect(x?.executionId).not.toBe(y?.executionId);
      const cap = { costMicros: 80, dailyBudgetMicros: 100, maxConcurrent: 1 };
      expect(await queue.start(x!, cap)).toBe("started");
      expect(await peer.start(y!, cap)).toBe("busy");
      const scope = { from: 0, to: Date.now() + 1000 };
      expect(await peer.exportStatistics(scope, ["first"])).toContainEqual({
        workspace: "first", phase: "shadow", total: 2, settled: 0, costMicros: "0", unknownCostCount: 1,
      });
      expect(await queue.settle(x!, { decisionId: x!.decisionId, assessment: { state: "decisive", requiredTier: "complex" } }, 60)).toBe(true);
      expect(await peer.start(x!, cap)).toBe("budget");
      expect(await peer.start(y!, cap)).toBe("budget");
      expect(await queue.settle(y!, { decisionId: y!.decisionId, assessment: { state: "unknown", reason: "shadow_budget" } }, 0)).toBe(true);

      const reverse = await peer.claim();
      expect(reverse?.phase).toBe("reverse_shadow");
      expect(await peer.start(reverse!, cap)).toBe("started");
      await decisions.recordInlineAssessment(c, { decisionId: "c", assessment: { state: "decisive", requiredTier: "complex" } });
      expect(await peer.settle(reverse!, { decisionId: "c", assessment: { state: "decisive", requiredTier: "simple" } }, 20)).toBe(true);
      expect(await queue.claim()).toBeUndefined();
      expect(await peer.listActiveConfigSnapshotIds()).toEqual([]);
      const aggregate = await readRoutingEvaluationStrata(replica, namespace, scope);
      expect(aggregate.map(row => [row.workspace_id, row.assigned, row.outcome, Number(row.observations)]))
        .toEqual([["first", "simple", "complex", 1], ["first", "simple", "shadow_budget", 1], ["second", "complex", "complex", 1]]);
      expect(await readRoutingEvaluationStrata(replica, namespace, { ...scope, workspace: "second" })).toHaveLength(1);
      expect(await peer.statistics(scope)).toEqual([
        { phase: "reverse_shadow", total: 1, settled: 1, costMicros: "20", unknownCostCount: 0 },
        { phase: "shadow", total: 2, settled: 2, costMicros: "60", unknownCostCount: 0 },
      ]);
      expect(await peer.statistics({ ...scope, workspace: "first" })).toHaveLength(1);
      const exported = await peer.exportStatistics(scope, ["first", "absent"]);
      expect(exported).toHaveLength(3);
      expect(exported).toEqual(expect.arrayContaining([
        { workspace: null, phase: "reverse_shadow", total: 1, settled: 1, costMicros: "20", unknownCostCount: 0 },
        { workspace: null, phase: "shadow", total: 2, settled: 2, costMicros: "60", unknownCostCount: 0 },
        { workspace: "first", phase: "shadow", total: 2, settled: 2, costMicros: "60", unknownCostCount: 0 },
      ]));
      expect(await peer.exportStatistics({ ...scope, to: 1 }, ["first"])).toEqual([]);

      const pending = await seed("pending", "simple", "first");
      expect(await queue.enqueue(pending, pending.runId, "shadow", input)).toBe(true);
      // Age the decisions without changing the pending deadline or today's budget reservations.
      const age = "UPDATE review_route_decisions SET created_at = 1, claims_until = 1 WHERE namespace = ";
      if (primary.kind === "sqlite") primary.sqlite.prepare(`${age}?`).run(namespace);
      else await primary.pool.query(`${age}$1`, [namespace]);
      const fresh = await seed("fresh", "simple", "first");
      const claiming = { runId: "classifying", workspaceId: "first", identity: "fixed" };
      expect(await decisions.claim(claiming, {})).toBe("claimed");
      const ageClaim = "UPDATE review_route_decisions SET created_at = 1 WHERE run_id = ";
      if (primary.kind === "sqlite") primary.sqlite.prepare(`${ageClaim}?`).run(claiming.runId);
      else await primary.pool.query(`${ageClaim}$1`, [claiming.runId]);
      await decisions.purgeBefore(2);
      const retentionQuery = "SELECT run_id FROM review_route_decisions ORDER BY run_id";
      const kept = primary.kind === "sqlite" ? primary.sqlite.prepare(retentionQuery).all() : (await primary.pool.query(retentionQuery)).rows;
      expect(kept).toEqual([x!.runId, c.runId, claiming.runId, fresh.runId, pending.runId].sort().map(run_id => ({ run_id })));
      const remaining = await peer.statistics(scope);
      expect(remaining).toContainEqual({ phase: "shadow", total: 2, settled: 1, costMicros: "60", unknownCostCount: 0 });
      expect(await peer.listActiveConfigSnapshotIds()).toEqual([input.configSnapshotId]);
    } finally {
      await closeStoreDb(replica);
      if (primary.kind === "postgres") await primary.pool.query(`DROP SCHEMA "${schema}" CASCADE`);
      await closeStoreDb(primary);
      await rm(directory, { recursive: true, force: true });
    }
  });
});

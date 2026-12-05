import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp } from "node:fs/promises";
import { join, resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { closeStoreDb, createStoreDb } from "../src/database.js";
import { createReviewRouteDecisionStore } from "../src/review-route-decisions.js";

const pgUrl = process.env.AICR_PG_TEST_URL;

describe.each(["sqlite", "postgres"] as const)("initial review route decisions (%s)", kind => {
  it.skipIf(kind === "postgres" && !pgUrl)("claims once, survives a fresh connection and preserves a conservative interruption", async () => {
    const fixture = resolve("build/tmp/review-route-decisions");
    await mkdir(fixture, { recursive: true });
    const directory = await mkdtemp(join(fixture, "store-"));
    const schema = `aicr_route_${randomUUID().replaceAll("-", "")}`;
    const open = () => kind === "sqlite" ? Promise.resolve(createStoreDb(join(directory, "route.sqlite"))) :
      createStoreDb({ kind: "postgres" as const, url: pgUrl!, schema });
    const firstDb = await open();
    const otherDb = await open();
    try {
      const first = createReviewRouteDecisionStore(firstDb, "routing");
      const other = createReviewRouteDecisionStore(otherDb, "routing");
      const key = { runId: "first", workspaceId: "alpha", identity: "fixed" };
      const interrupted = { chain: "deep", tier: "complex", reason: "interrupted" };
      const decided = { chain: "routine", tier: "simple", tokens: 12 };
      const dispositions = await Promise.all([first.claim(key, interrupted), other.claim(key, interrupted)]);
      expect(dispositions.sort()).toEqual(["busy", "claimed"]);
      await first.settle(key, decided);
      const reopenedDb = await open();
      try {
        const reopened = createReviewRouteDecisionStore(reopenedDb, "routing");
        await expect(reopened.claim(key, interrupted)).resolves.toEqual({ decision: decided });
        await expect(reopened.claim({ ...key, identity: "moved" }, interrupted)).rejects.toThrow("does not match the fixed source");
        await expect(reopened.claim({ ...key, workspaceId: "beta" }, interrupted)).rejects.toThrow("does not match the fixed source");
        const promotion = { reason: "cross_file_context", path: "src/contract.ts", startLine: 3, endLine: 7 };
        await expect(other.promote({ ...key, identity: "moved" }, promotion)).resolves.toBe(false);
        const promoted = await Promise.all([first.promote(key, promotion), other.promote(key, promotion)]);
        expect(promoted.filter(Boolean)).toHaveLength(1);
        await expect(reopened.claim(key, interrupted)).resolves.toEqual({ decision: decided, promotion });
        const assessment = { version: 1, state: "decisive", requiredTier: "simple" };
        await other.recordInlineAssessment({ ...key, identity: "moved" }, { state: "wrong_source" });
        await first.recordInlineAssessment(key, assessment);
        await other.recordInlineAssessment(key, { state: "duplicate" });
        const saved = reopenedDb.kind === "sqlite"
          ? reopenedDb.sqlite.prepare("SELECT inline_assessment_json FROM review_route_decisions WHERE run_id = ?").get(key.runId)
          : (await reopenedDb.pool.query("SELECT inline_assessment_json FROM review_route_decisions WHERE run_id = $1", [key.runId])).rows[0];
        expect(saved?.inline_assessment_json).toBe(JSON.stringify(assessment));
      } finally {
        await closeStoreDb(reopenedDb);
      }
      const stale = { ...key, runId: "stale" };
      expect(await first.claim(stale, interrupted)).toBe("claimed");
      if (firstDb.kind === "sqlite") firstDb.sqlite.prepare("UPDATE review_route_decisions SET claims_until = 0 WHERE run_id = ?").run(stale.runId);
      else await firstDb.pool.query("UPDATE review_route_decisions SET claims_until = 0 WHERE run_id = $1", [stale.runId]);
      await expect(other.claim(stale, interrupted)).resolves.toEqual({ decision: interrupted });
      await expect(first.settle(stale, decided)).rejects.toThrow("expired");

      const overBudget = { ...key, runId: "budget" };
      expect(await first.claim(overBudget, interrupted)).toBe("claimed");
      await first.settle(overBudget, { classification: { tier: "complex", reason: "budget_exceeded" } });
      const retries = await Promise.all([first.claim(overBudget, interrupted), other.claim(overBudget, interrupted)]);
      expect(retries.sort()).toEqual(["busy", "claimed"]);
      await first.settle(overBudget, decided);
      await expect(other.claim(overBudget, interrupted)).resolves.toEqual({ decision: decided });
    } finally {
      await closeStoreDb(otherDb);
      if (firstDb.kind === "postgres") await firstDb.pool.query(`DROP SCHEMA "${schema}" CASCADE`);
      await closeStoreDb(firstDb);
    }
  });
});

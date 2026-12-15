import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { closeStoreDb, createStoreDb } from "../src/database.js";
import { createCandidateShadowStore, createFeedbackAnalysisStore, createReviewFeedbackStore } from "../src/index.js";

const pg = process.env.AICR_PG_TEST_URL;
describe.each(["sqlite", "postgres"] as const)("review feedback ledger (%s)", kind => {
  it.skipIf(kind === "postgres" && !pg)("reserves once, fences confirmations and folds late edits across connections", async () => {
    await mkdir("build/tmp", { recursive: true });
    const folder = await mkdtemp("build/tmp/feedback-");
    const schema = "feedback_" + randomUUID().replaceAll("-", "");
    const open = async () => kind === "sqlite" ? createStoreDb(join(folder, "db.sqlite"))
      : createStoreDb({ kind: "postgres", url: pg!, schema });
    const one = await open();
    const two = await open();
    try {
      const a = createReviewFeedbackStore(one, "test");
      const b = createReviewFeedbackStore(two, "test");
      const jobs = createFeedbackAnalysisStore(one, "test");
      const peer = createFeedbackAnalysisStore(two, "test");
      const independent = createCandidateShadowStore(two, "test");
      expect((await Promise.all([jobs, peer].map(queue => queue.enqueue("v1", "ws", "digest", "snapshot", "sealed"))))
        .filter(Boolean)).toHaveLength(1);
      expect(await independent.claim()).toBeUndefined();
      const job = (await peer.claim())!;
      const budget = { costMicros: 60, dailyBudgetMicros: 100, maxConcurrent: 1 };
      expect(await jobs.start(job, budget)).toBe("started");
      expect(await peer.enqueue("v2", "ws", "digest", "snapshot", "sealed")).toBe(true);
      const next = (await jobs.claim())!;
      expect(await peer.start(next, budget)).toBe("busy");
      expect(await jobs.settle(job, { state: "unknown" }, null)).toBe(true);
      expect(await peer.start(next, budget)).toBe("budget");
      expect(await peer.settle(next, { state: "unknown" }, 0)).toBe(true);
      expect(await independent.enqueue("v1", "ws", "digest", "snapshot", "sealed")).toBe(true);
      expect(await independent.start((await independent.claim())!, budget)).toBe("started");
      const scope = "1".repeat(64);
      const version = "2".repeat(64);
      const entry = { findingId: "3".repeat(64), reference: "F-1234567890ABCDEF", fingerprint: "4".repeat(64) };
      expect((await Promise.all([a.reserve(scope, version, [entry]), b.reserve(scope, version, [entry])])).sort())
        .toEqual(["pending", "reserved"]);
      expect(await b.reports(scope)).toEqual([]);
      await expect(b.reserve(scope, version, [{ ...entry, reference: "F-ABCDEF" }])).rejects.toThrow();
      const project = "6".repeat(64);
      expect(await a.lookup([project], entry.reference)).toBeUndefined();
      expect(await a.confirm(scope, version, "777", project)).toBe(true);
      expect(await b.lookup([project], entry.reference)).toEqual({ scope, version });
      expect(await b.lookup(["7".repeat(64)], entry.reference)).toBeUndefined();
      const other = "8".repeat(64);
      const free = { scope: "9".repeat(64), messageKey: "d".repeat(64), version: 200, operation: "record" as const,
        statement: "needs_review" as const, references: [entry.reference] };
      expect(await a.receive({ ...free, analysisDigest: "1".repeat(64) })).toBe(true);
      expect(await b.receive(free)).toBe(false);
      expect(await b.events(free.scope)).toEqual([{ ...free, analysisDigest: "1".repeat(64) }]);
      await b.receive({ ...free, analysisDigest: "2".repeat(64) });
      expect(await a.events(free.scope)).toEqual([{ scope: free.scope, messageKey: free.messageKey, version: 200,
        operation: "withdraw", references: [] }]);
      expect(await a.receive({ ...free, version: 201 })).toBe(true);
      expect(await b.receive({ ...free, version: 201, analysisDigest: "3".repeat(64) })).toBe(false);
      expect(await b.events(free.scope)).toEqual([{ ...free, version: 201 }]);
      await b.reserve(other, version, [entry]);
      await b.confirm(other, version, "778", project);
      expect(await a.lookup([project], entry.reference)).toBeUndefined();
      const im = { scope: other, version: 1, operation: "record" as const, messageKey: "a".repeat(64),
        statement: "fixed" as const, imGrant: "b".repeat(64), principals: [project, other], references: [entry.reference] };
      await Promise.all([a.receiveIm(im), b.receiveIm(im)]);
      await a.receiveIm({ ...im, scope });
      expect(await b.events(other)).toEqual([im]);
      expect(await b.confirm(scope, version, "777")).toBe(true);
      expect(await b.confirm(scope, version, "778")).toBe(false);
      expect(await b.reserve(scope, version, [entry])).toEqual({ remoteId: "777" });
      expect(await createReviewFeedbackStore(two, "other").reports(scope)).toEqual([]);
      expect(await b.reports(scope)).toEqual([{ ...entry, scope, version, remoteId: "777", confirmed: true }]);
      const event = { scope, messageKey: "5".repeat(64), version: 100, operation: "record" as const,
        statement: "confirmed" as const, references: [entry.reference] };
      await Promise.all([a.receive(event), b.receive(event), a.receive({ ...event, version: 90, statement: "fixed" })]);
      expect(await b.events(scope)).toEqual([event]);
      await b.receive({ ...event, statement: "fixed" });
      expect((await a.events(scope))[0]?.operation).toBe("withdraw");
      await a.receive({ ...event, version: 101 });
      await b.receive({ ...event, operation: "delete", references: [] });
      await a.receive({ ...event, version: 102 });
      const third = await open();
      try {
        const reopened = createReviewFeedbackStore(third, "test");
        expect(await reopened.events(scope)).toEqual([{ scope, messageKey: event.messageKey,
          version: 100, operation: "delete", references: [] }]);
        expect(await reopened.reports(scope)).toHaveLength(1);
      } finally { await closeStoreDb(third); }
    } finally {
      await closeStoreDb(two);
      if (one.kind === "postgres") await one.pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await closeStoreDb(one);
    }
  });
});

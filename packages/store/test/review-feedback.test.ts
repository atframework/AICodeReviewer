import { randomUUID } from "node:crypto";
import { contentHashOf } from "@aicr/core";
import { mkdir, mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { closeStoreDb, createStoreDb } from "../src/database.js";
import { findingPairKey } from "../src/review-quality.js";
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
      const receipt = "a".repeat(64);
      const isolated = createReviewFeedbackStore(one, "receipt");
      const projectKey = "b".repeat(64);
      const firstEntry = { reference: "F-ABCDEF0123456789", findingId: receipt, fingerprint: projectKey };
      const closed = a.issueClosures(projectKey, "9");
      const concurrent = b.issueClosures(projectKey, "9");
      await closed.remember(17, receipt);
      expect(await concurrent.read()).toEqual({ number: 17, digest: receipt });
      expect(await isolated.issueClosures(projectKey, "9").read()).toBeUndefined();
      await concurrent.remember(23, projectKey);
      await closed.forget(receipt);
      expect(await closed.read()).toEqual({ number: 23, digest: projectKey });
      await concurrent.forget(projectKey);
      expect(await closed.read()).toBeUndefined();
      const reportVersion = "c".repeat(64);
      const address = "d".repeat(64);
      const slot = "e".repeat(64);
      await a.reserve(receipt, slot, [firstEntry], undefined, { pull: 14 });
      expect((await b.reportState(receipt, slot))?.remoteId).toBeNull();
      expect(await b.issueTarget(address)).toBeUndefined();
      await a.confirm(receipt, slot, "881", address);
      expect(await b.issueTarget(address, firstEntry.reference)).toEqual({ scope: receipt, pull: 14 });
      expect(await isolated.issueTarget(address)).toBeUndefined();
      expect(await b.issueTarget(address, "F-0000000000000001")).toBeUndefined();
      await a.reserve(projectKey, slot, [firstEntry], undefined, { pull: 18 });
      await a.confirm(projectKey, slot, "882", address);
      expect(await b.issueTarget(address)).toBeUndefined();
      await isolated.confirmImReport(receipt, projectKey, receipt, "firstEntry", projectKey);
      await isolated.reserve(receipt, reportVersion, [firstEntry], undefined, { pull: 11, run: "firstEntry" });
      expect(await isolated.imReport(receipt, [projectKey])).toBeUndefined();
      await isolated.confirm(receipt, reportVersion, "78", projectKey);
      await isolated.confirmImReport(receipt, projectKey, receipt, "firstEntry", projectKey);
      expect(await isolated.imReport(receipt, [projectKey])).toEqual({ scope: receipt, version: reportVersion, reference: firstEntry.reference });
      expect(await isolated.imReport(receipt, [reportVersion])).toBeUndefined();
      expect(await b.imReport(receipt, [projectKey])).toBeUndefined();
      await isolated.confirmImReport(receipt, projectKey, receipt, "different", projectKey);
      expect(await isolated.imReport(receipt, [projectKey])).toBeUndefined();
      await isolated.confirmImReport(projectKey, projectKey, receipt, "many", projectKey);
      await isolated.reserve(receipt, receipt, [firstEntry, { ...firstEntry, reference: "F-0000000000001234" }], undefined, { pull: 11, run: "many" });
      await isolated.confirm(receipt, receipt, "79", projectKey);
      expect(await isolated.imReport(projectKey, [projectKey])).toBeUndefined();
      const deferred = { date: 100, update: 1, target: receipt, statement: "fixed" as const };
      const full = createReviewFeedbackStore(one, "capacity");
      const seed = `WITH RECURSIVE ids(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM ids WHERE n<1023)
        INSERT INTO review_feedback_im_edits(namespace,identity_key,edit_date,update_id,target_hash,statement,expires_at)
        SELECT 'capacity', CAST(n AS TEXT), 1, 1, '${receipt}', 'fixed', 9999999 FROM ids`;
      if (one.kind === "postgres") await one.pool.query(seed);
      else one.sqlite.exec(seed);
      await full.deferImEdit(projectKey, { date: 9, update: 1, target: contentHashOf("") }, 1000);
      expect(await full.deferredImEdit(projectKey, 1000)).toBeDefined();
      await full.deferImEdit(receipt, deferred, 1000);
      expect(await full.deferredImEdit(receipt, 1000)).toEqual(deferred);
      expect(await full.deferredImEdit(projectKey, 1000)).toBeUndefined();
      await Promise.all([a.deferImEdit(receipt, deferred, 1000), b.deferImEdit(receipt, { ...deferred, update: 2 }, 1000)]);
      await a.clearImEdit(receipt, 100, 1);
      expect(await b.deferredImEdit(receipt, 1001)).toEqual({ ...deferred, update: 2 });
      expect(await b.deferredImEdit(receipt, 86401000)).toBeUndefined();
      expect(await isolated.deferredImEdit(receipt, 1001)).toBeUndefined();
      expect((await Promise.all([a, b].map(s => s.advanceFeedbackCursor(receipt, 0, 1)))).sort()).toEqual([false, true]);
      expect(await b.advanceFeedbackCursor(receipt, 1, 3)).toBe(true);
      expect(await a.advanceFeedbackCursor(receipt, 1, 4)).toBe(false);
      expect(await a.feedbackCursor(receipt)).toBe(3);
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
      await jobs.enqueue("v3", "second", "digest", "snapshot", "sealed");
      await jobs.enqueue("v4", "third", "digest", "snapshot", "sealed");
      const left = (await jobs.claim())!;
      const right = (await peer.claim())!;
      const capped = { ...budget, costMicros: 30, globalBudgetMicros: 100 };
      expect((await Promise.all([jobs.start(left, capped), peer.start(right, capped)])).sort()).toEqual(["budget", "started"]);
      expect(await independent.enqueue("v1", "ws", "digest", "snapshot", "sealed")).toBe(true);
      expect(await independent.start((await independent.claim())!, budget)).toBe("started");
      const scope = "1".repeat(64);
      const version = "2".repeat(64);
      const entry = { findingId: "3".repeat(64), reference: "F-1234567890ABCDEF", fingerprint: "4".repeat(64) };
      const snapshot = { baseline: "1".repeat(64), head: "2".repeat(64),
        rows: [{ path: "3".repeat(64), anchor: "4".repeat(64), first: 12, last: 14, repeated: false }] };
      const metadata = { pull: 11, run: "run" };
      expect((await Promise.all([a, b].map(db => db.reserve(scope, version, [entry], snapshot, metadata)))).sort())
        .toEqual(["pending", "reserved"]);
      expect(await b.occurrences(scope, version)).toBeUndefined();
      expect(await b.reports(scope)).toEqual([]);
      await expect(b.reserve(scope, version, [{ ...entry, reference: "F-ABCDEF" }])).rejects.toThrow();
      const project = "6".repeat(64);
      expect(await a.lookup([project], entry.reference)).toBeUndefined();
      expect(await a.confirm(scope, version, "777", project)).toBe(true);
      expect((await b.qualityReports(project, "ws", 0)).reports).toMatchObject([{ scope, version, ...metadata }]);
      expect((await b.qualityReports("7".repeat(64), "ws", 0)).reports).toEqual([]);
      expect((await b.qualityReports(project, "ws", Date.now() + 1000)).reports).toEqual([]);
      const decision = { scope, version, reference: entry.reference, revision: 0, actor: project, evidence: scope,
        verdict: "confirmed" as const, suggestion: "unverified" as const, operationId: randomUUID() };
      const actions = [decision, { ...decision, operationId: randomUUID(), verdict: "false_positive" as const }];
      const results = await Promise.all([a.decide(actions[0]!), b.decide(actions[1]!)]);
      expect(results.filter(Boolean)).toHaveLength(1);
      const winner = actions[results.indexOf(true)]!;
      expect(await b.decide(winner)).toBe(true);
      expect(await b.decide({ ...winner, actor: scope })).toBe(false);
      expect(await b.decide({ ...winner, revision: 1, operationId: randomUUID(), verdict: "withdraw" })).toBe(true);
      const history = await a.decisions([version]);
      expect(history).toMatchObject([{ scope, version, revision: 2, verdict: "withdraw" }]);
      expect(history[0]).not.toHaveProperty("actor");
      const relation = { relation: "same" as const, operationId: randomUUID(), revision: 0 };
      expect(await b.judgePair(scope, version, project, relation)).toBe(true);
      expect(await a.judgePair(scope, version, project, relation)).toBe(true);
      expect(await a.judgePair(scope, version, project, { ...relation, relation: "different" })).toBe(false);
      expect(await a.pair(scope, version)).toEqual({ revision: 1, verdict: "same" });
      expect(await b.reserve(scope, version, [entry], { ...snapshot, rows: [null] })).toEqual({ remoteId: "777" });
      expect(await b.occurrences(scope, version)).toEqual({ ...snapshot, version, entries: [entry] });
      expect(await createReviewFeedbackStore(two, "other").occurrences(scope, version)).toBeUndefined();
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
      expect(await b.occurrences(other, version)).toBeUndefined();
      expect(await a.lookup([project], entry.reference)).toBeUndefined();
      const im = { scope: other, version: 1, operation: "record" as const, messageKey: "a".repeat(64),
        statement: "fixed" as const, imGrant: "b".repeat(64), principals: [project, other], references: [entry.reference] };
      await Promise.all([a.receiveIm(im), b.receiveIm(im)]);
      expect(await b.imParent(im.messageKey)).toEqual({ scope: other, grant: im.imGrant, reference: entry.reference });
      const reply = { ...im, messageKey: "7".repeat(64) };
      await b.receiveIm({ ...reply, principals: [scope, other] }, im.messageKey);
      await a.receiveIm({ ...reply, principals: [project, scope] }, im.messageKey);
      await b.receiveIm({ ...reply, imGrant: scope }, im.messageKey);
      await a.receiveIm({ ...reply, scope }, im.messageKey);
      expect(await a.imParent(reply.messageKey)).toBeUndefined();
      await a.receiveIm({ ...im, scope });
      expect(await b.events(other)).toEqual([im]);
      const otherActor = { ...im, messageKey: "c".repeat(64), principals: [scope, other] };
      const otherChat = { ...im, messageKey: "d".repeat(64), principals: [project, scope] };
      await Promise.all([a.receiveIm(otherActor), b.receiveIm(otherChat)]);
      const remove = { scope: other, version: 1, imGrant: im.imGrant, principals: im.principals,
        references: im.references, messageKey: "e".repeat(64), operation: "withdraw" as const };
      await b.receiveIm(remove);
      await b.receiveIm(im);
      expect(await a.events(other)).toEqual([otherActor, otherChat]);
      // Before migration 041 existing rows had no ordering column. A withdrawn parent stays withdrawn.
      const legacy = "UPDATE review_feedback_events SET im_sequence=NULL WHERE im_key IN ('" +
        im.messageKey + "','" + remove.messageKey + "')";
      if (one.kind === "postgres") await one.pool.query(legacy);
      else one.sqlite.exec(legacy);
      await b.receiveIm(reply, im.messageKey);
      expect(await a.imParent(reply.messageKey)).toBeUndefined();
      expect(await b.events(other)).toEqual([otherActor, otherChat]);
      const fresh = { ...im, messageKey: "f".repeat(64) };
      await a.receiveIm(fresh);
      await b.receiveIm(reply, im.messageKey);
      expect(await a.imParent(reply.messageKey)).toBeUndefined();
      await a.receiveIm(remove);
      expect(await b.events(other)).toEqual([otherActor, otherChat, fresh]);
      await Promise.all([b.receiveIm(reply, fresh.messageKey), a.receiveIm(reply, fresh.messageKey)]);
      expect(await b.events(other)).toHaveLength(4);
      const source = "0".repeat(64);
      const telegram = { ...im, scope: "3".repeat(64), messageKey: "8".repeat(64) };
      await Promise.all([a, b].map(db => db.receiveIm(telegram, undefined, { source })));
      await b.receiveIm({ ...telegram, messageKey: "7".repeat(64) }, undefined, { source });
      expect(await a.events(telegram.scope)).toEqual([telegram]);
      expect(await b.imSource(source)).toMatchObject({ active: true, key: telegram.messageKey, grant: im.imGrant });
      const edit = { ...telegram, statement: "missed" as const };
      expect(await b.reviseIm({ ...edit, references: ["F-FFFFFFFFFFFFFFFF"] }, source, 100, 1)).toBe(false);
      expect(await a.reviseIm({ ...edit, principals: [scope, scope] }, source, 100, 1)).toBe(false);
      expect(await b.reviseIm({ ...edit, imGrant: scope }, source, 100, 1)).toBe(false);
      await Promise.all([a.reviseIm(telegram, source, 100, 1), b.reviseIm(edit, source, 100, 2)]);
      const latest = await a.events(telegram.scope);
      expect(latest).toEqual([{ ...edit, version: 2 }]);
      expect(await b.reviseIm(telegram, source, 99, 3)).toBe(false);
      expect(await a.reviseIm(edit, source, 101, 4)).toBe(true);
      expect(await b.events(telegram.scope)).toEqual(latest);
      const child = { ...telegram, messageKey: "0".repeat(64) };
      await b.receiveIm(child, telegram.messageKey, { source: scope, replySource: source });
      expect(await a.imSource(scope)).toMatchObject({ replySource: source });
      await b.reviseIm({ ...edit, operation: "delete" }, source, 102, 5);
      expect(await a.events(telegram.scope)).toEqual([child]);
      expect(await a.imParent(telegram.messageKey)).toBeUndefined();
      await a.receiveIm({ ...telegram, operation: "withdraw", messageKey: "9".repeat(64) });
      expect(await b.reviseIm(telegram, source, 103, 6)).toBe(false);
      expect(await a.events(telegram.scope)).toEqual([]);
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
        expect(await reopened.imSource(source)).toMatchObject({ active: false });
        expect(await reopened.events(telegram.scope)).toEqual([]);
        expect(await reopened.feedbackCursor(receipt)).toBe(3);
        expect(await reopened.occurrences(scope, version)).toEqual({ ...snapshot, version, entries: [entry] });
      } finally { await closeStoreDb(third); }
    } finally {
      await closeStoreDb(two);
      if (one.kind === "postgres") await one.pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await closeStoreDb(one);
    }
  });

  it.skipIf(kind === "postgres" && !pg)("fences cross-round labels against both revisions after reopening", async () => {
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
      const scope = "1".repeat(64);
      const version = "2".repeat(64);
      const entry = { findingId: "3".repeat(64), reference: "F-1234567890ABCDEF", fingerprint: "4".repeat(64) };
      const snapshot = { baseline: "1".repeat(64), head: "2".repeat(64),
        rows: [{ path: "3".repeat(64), anchor: "4".repeat(64), first: 12, last: 14, repeated: false }] };
      const metadata = { pull: 11, run: "run" };
      const project = "6".repeat(64);
      const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() - 86_400_000);
      try { await a.reserve(scope, version, [entry], snapshot, metadata); }
      finally { clock.mockRestore(); }
      await a.confirm(scope, version, "777", project);
      const freshVersion = "b".repeat(64);
      const later = { ...entry, reference: "F-ABCDEF0123456789" };
      const first = { version, reference: entry.reference, revision: 1 };
      const classify = { scope, version: freshVersion, actor: project, operationId: randomUUID(),
        reference: later.reference, revision: 0, kind: "duplicate" as const, link: first };
      const pair = findingPairKey(first, classify);
      expect(pair).toBe(findingPairKey(classify, first));
      expect(await a.judgePair(scope, pair, project, { relation: "same", revision: 0, operationId: randomUUID() })).toBe(true);
      await b.reserve(scope, freshVersion, [later], { ...snapshot, head: freshVersion }, metadata);
      expect(await a.classifyPublication(project, classify)).toBe(false);
      await a.confirm(scope, freshVersion, "777", project);
      expect(await b.classifyPublication(scope, classify)).toBe(false);
      expect(await b.classifyPublication(project, { ...classify, link: { ...first, revision: 2 } })).toBe(false);
      const rival = { ...classify, operationId: randomUUID(), kind: "recurrence" as const };
      const classified = await Promise.all([a.classifyPublication(project, classify), b.classifyPublication(project, rival)]);
      expect(classified.filter(Boolean)).toHaveLength(1);
      const published = classified[0] ? classify : rival;
      expect(await b.classifyPublication(project, published)).toBe(true);
      expect(await b.classifyPublication(project, { ...published, actor: scope })).toBe(false);
      expect(await a.publications([freshVersion])).toEqual([{ scope, version: freshVersion, reference: later.reference,
        revision: 1, kind: published.kind, previous_ref: first.reference, stale: 0 }]);
      expect(await createReviewFeedbackStore(two, "other").publications([freshVersion])).toEqual([]);
      expect(await b.judgePair(scope, pair, project, { revision: 1, relation: "unknown", operationId: randomUUID() })).toBe(true);
      expect(await a.judgePair(scope, pair, project, { revision: 2, relation: "same", operationId: randomUUID() })).toBe(true);
      const third = await open();
      try {
        const reopened = createReviewFeedbackStore(third, "test");
        expect(await reopened.publications([freshVersion])).toMatchObject([{ revision: 1, stale: 1 }]);
        expect(await reopened.classifyPublication(project, { ...classify, revision: 1, operationId: randomUUID() })).toBe(false);
        expect(await reopened.classifyPublication(project, { ...classify, revision: 1,
          link: { ...first, revision: 3 }, operationId: randomUUID() })).toBe(true);
        expect(await a.publications([freshVersion])).toMatchObject([{ revision: 2, stale: 0 }]);
      } finally { await closeStoreDb(third); }
    } finally {
      await closeStoreDb(two);
      if (one.kind === "postgres") await one.pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await closeStoreDb(one);
    }
  });
});

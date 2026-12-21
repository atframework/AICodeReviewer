import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { contentHashOf, MigrationRunner, type AgentPlan } from "@aicr/core";
import Database from "better-sqlite3";
import pg from "pg";
import { describe, expect, it } from "vitest";
import { closeStoreDb, createStoreDb } from "../src/database.js";
import { createAgentOrchestrationStore, improvementCardStatus, IMPROVEMENT_CLOSED_WITHOUT_EVIDENCE } from "../src/agent-orchestration.js";
import { acceptImDelivery, claimImReviewRequestById, finishImReviewRequest, updateImReviewRequest } from "../src/im-store.js";
import { createReviewApiRequestStore } from "../src/review-api-requests.js";
import { insertReviewRun } from "../src/stats.js";
import { createPgMigrationStore, STORE_MIGRATION_PLAN } from "../src/pg-migrations.js";
import { createSqliteApplicationMigrationStore, SQLITE_STORE_MIGRATION_PLAN } from "../src/sqlite-migrations.js";

const pgUrl = process.env.AICR_PG_TEST_URL;
const node = { kind: "execute" as const, score: 20, signals: ["local_read" as const],
  acceptance_ids: ["unit"], scope_refs: ["fixed_source"], deliverable: "Verify source." };
const plan: AgentPlan = {
  base_version: 0, idempotency_key: "p1", root_score: 60, root_signals: ["contract_trace"],
  nodes: [{ ...node, id: "a", depends_on: [] }, { ...node, id: "b", depends_on: [] },
    { ...node, id: "join", kind: "review", depends_on: ["a", "b"] }],
};
const answered = { assessment: "answered" as const, conclusion: "Verified.", evidence: {}, inputDigest: "fixed" };

async function startImprovementJob(queue: ReturnType<typeof createAgentOrchestrationStore>, library: string) {
  const key = { workspaceId: library, taskId: randomUUID() };
  await queue.submit({ ...key, runId: randomUUID(), snapshot: "pinned", source: { requestId: randomUUID(),
    runId: randomUUID(), revision: "fixed" }, digest: "input", mode: "execute", budgetMicros: 100, deadline: Date.now() + 60_000,
    objective: "Verify source.", acceptance: [{ id: "unit", criterion: "Unit matches." }], maxParallel: 1, promptDigest: "p",
    improvement: { library, promptDigest: "d" } });
  const claim = await queue.claim(key, 0, 30_000, () => 10);
  await queue.settle(key, claim!.attempt.id, 0, 0);
  return (await queue.claimImprovement(key, 30_000))!;
}

describe.each(["sqlite", "postgres"] as const)("DAG store (%s)", backend => {
it.skipIf(backend === "postgres" && !pgUrl)("waits for reserved budget and conserves receipts across plan versions", async () => {
  const schema = `aicr_agent_${randomUUID().replaceAll("-", "")}`;
  const db = backend === "sqlite" ? createStoreDb(":memory:") : await createStoreDb({ kind: "postgres", url: pgUrl!, schema });
  const queue = createAgentOrchestrationStore(db, "test");
  const other = createAgentOrchestrationStore(db, "test");
  const key = { workspaceId: "workspace", taskId: randomUUID() };
  const savePlan = (attemptId: string, value: AgentPlan) => queue.submitPlan(key, attemptId, {
    attemptId, version: value.base_version + 1, receiptId: randomUUID(), digest: contentHashOf(value), plan: value,
    routes: Object.fromEntries(value.nodes.map(node => [node.id, "light"])),
  });
  const required = async (version: number, price: Parameters<typeof queue.claim>[3], lease = 30_000) => {
    const claim = await queue.claim(key, version, lease, price);
    if (!claim) throw new Error("Expected a node lease.");
    return claim.attempt;
  };
  try {
    expect(await queue.submit({ ...key, runId: randomUUID(), snapshot: "file:fixed", source: { requestId: randomUUID(),
      runId: randomUUID(), revision: "fixed" }, digest: "input", mode: "execute", budgetMicros: 100, deadline: Date.now() + 60_000,
      objective: "Verify the pipeline.", acceptance: [{ id: "unit", criterion: "Unit matches." }], maxParallel: 2, promptDigest: "p" })).toBe(true);
    const planner = await required(0, () => 10);
    const first = await savePlan(planner.id, plan);
    expect(first).toBeDefined();
    expect((await savePlan(planner.id, plan))?.receipt.receiptId).toBe(first?.receipt.receiptId);
    expect(await savePlan(planner.id, { ...plan, root_score: 20 })).toBeUndefined();
    expect(await queue.settle(key, planner.id, 0, 0)).toBe(true);
    const price = (node?: AgentPlan["nodes"][number]) => node?.id === "a" ? 80 : 50;
    const a = await required(1, price);
    expect(a.nodeId).toBe("a");
    expect(await other.claim(key, 1, 30_000, price)).toBeUndefined();
    expect((await queue.read(key))?.status).toBe("executing");
    expect(await queue.settle(key, a.id, 10, 0, answered)).toBe(true);
    expect(await other.settle(key, a.id, 10, 0, answered)).toBe(false);
    const b = await required(1, price);
    expect(b.nodeId).toBe("b");
    expect(await queue.settle(key, b.id, 5, 0, { ...answered, assessment: "inconclusive", gap: "Caller missing." })).toBe(true);
    expect((await queue.read(key))?.status).toBe("planning");
    const revised = await required(1, () => 10);
    expect(revised.role).toBe("replan");
    expect(await savePlan(revised.id, { ...plan, idempotency_key: "p2", base_version: 1,
      nodes: plan.nodes.map(node => node.id === "b" ? { ...node, deliverable: "Read the caller." } : node) })).toBeDefined();
    expect(await queue.settle(key, revised.id, 0, 0)).toBe(true);
    expect((await queue.read(key))?.completed).toMatchObject({ "2:a": answered });
    const lost = await required(2, () => 10, 50);
    expect(lost.nodeId).toBe("b");
    await delay(120);
    const takeover = await required(2, () => 10);
    expect(takeover.nodeId).toBe("b");
    expect(await other.settle(key, lost.id, 0, 0, answered)).toBe(false);
    expect(await queue.settle(key, takeover.id, 0, 0, answered)).toBe(true);
    const join = await required(2, () => 10);
    expect(join.nodeId).toBe("join");
    expect(await queue.settle(key, join.id, 0, 0, answered)).toBe(true);
    expect(await queue.read(key)).toMatchObject({ status: "succeeded", spent: 15, unknown: 10, attempts: [] });
  } finally {
    if (db.kind === "postgres") await db.pool.query(`DROP SCHEMA "${schema}" CASCADE`);
    await closeStoreDb(db);
  }
});

it.skipIf(backend === "postgres" && !pgUrl)("recovers improvement leases and merges concurrent root tasks once", async () => {
  const schema = `aicr_agent_${randomUUID().replaceAll("-", "")}`;
  const db = backend === "sqlite" ? createStoreDb(":memory:") : await createStoreDb({ kind: "postgres", url: pgUrl!, schema });
  const queue = createAgentOrchestrationStore(db, "test");
  const other = createAgentOrchestrationStore(db, "test");
  const library = "fixture-library";
  async function start() {
    const key = { workspaceId: "workspace", taskId: randomUUID() };
    await queue.submit({ ...key, runId: randomUUID(), snapshot: "pinned", source: { requestId: randomUUID(),
      runId: randomUUID(), revision: "fixed" }, digest: "input", mode: "execute", budgetMicros: 100, deadline: Date.now() + 60_000,
      objective: "Verify source.", acceptance: [{ id: "unit", criterion: "Unit matches." }], maxParallel: 1, promptDigest: "p",
      improvement: { library, promptDigest: "d" } });
    const claim = await queue.claim(key, 0, 30_000, () => 10);
    await queue.settle(key, claim!.attempt.id, 0, 0);
    return key;
  }
  try {
    const [first, second] = await Promise.all([start(), start()]);
    expect(await queue.listActiveConfigSnapshotIds()).toEqual(["pinned"]);
    const lost = (await queue.claimImprovement(first, 80))!;
    expect(await other.claimImprovement(first, 10_000)).toBeUndefined();
    expect(await queue.reserveImprovementRequest(first, lost.lease!, 3)).toBe(1);
    await delay(140);
    const a = (await other.claimImprovement(first, 10_000))!;
    const b = (await queue.claimImprovement(second, 10_000))!;
    expect(await queue.reserveImprovementRequest(first, lost.lease!, 3)).toBeUndefined();
    expect(await other.reserveImprovementRequest(first, a.lease!, 3)).toBe(2);
    const finding = { id: "problem", component: "agent" as const, stage: "task", code: "plan_not_submitted",
      analysis: "No tool result.", check: "Check the reply.", evidence: "One failed run." };
    expect(await Promise.all([other.applyImprovement(a.run, a.lease!, [finding]),
      queue.applyImprovement(b.run, b.lease!, [finding])])).toEqual([true, true]);
    expect(await other.applyImprovement(a.run, a.lease!, [finding])).toBeUndefined();
    expect(await queue.readImprovementLibrary(library)).toMatchObject({ edition: 2, cards: [{ count: 2 }] });
    expect(await other.readImprovementMatches(library, [finding.id])).toEqual({ edition: 2, withdrawn: [],
      cards: [{ id: finding.id, code: finding.code, count: 2, analysis: finding.analysis }] });
    expect(await other.reserveImprovementRequest(first, a.lease!, 3)).toBeUndefined();
    await other.finishImprovement(first, a.lease!, "exported");
    await queue.finishImprovement(second, b.lease!, "exported");
    expect(await queue.listActiveConfigSnapshotIds()).toEqual([]);

    const apply = async (findings: Parameters<typeof queue.applyImprovement>[2]) => {
      const key = await start();
      const claim = (await queue.claimImprovement(key, 10_000))!;
      expect(await queue.applyImprovement(claim.run, claim.lease!, findings)).toBe(true);
    };
    const followUp = { ...finding, id: "candidate", relatedIds: ["problem"], evidence: "A second phase failed." };
    await apply([finding, followUp]);
    expect(await queue.readImprovementLibrary(library)).toMatchObject({
      edition: 3, cards: [{ id: "problem", count: 3 }],
    });
    await apply([{ ...finding, id: "another_prior_card" }]);
    await apply([{ ...followUp, relatedIds: ["problem", "another_prior_card"] }]);
    expect(await queue.readImprovementLibrary(library)).toMatchObject({
      edition: 5, reviewNeeded: 1, cards: [{ id: "problem", count: 3 }, { id: "another_prior_card", count: 1 }],
    });
  } finally {
    if (db.kind === "postgres") await db.pool.query(`DROP SCHEMA "${schema}" CASCADE`);
    await closeStoreDb(db);
  }
});

it.skipIf(backend === "postgres" && !pgUrl)("reopens only when the recurrence supplies the required evidence and applies to the verified scope", async () => {
  const schema = `aicr_agent_${randomUUID().replaceAll("-", "")}`;
  const db = backend === "sqlite" ? createStoreDb(":memory:") : await createStoreDb({ kind: "postgres", url: pgUrl!, schema });
  const queue = createAgentOrchestrationStore(db, "test");
  const library = "recurrence";
  const verifiedScope = { build: "build-current", snapshot: "snapshot-current" };
  const findings = ["closed", "resolved"].map(id => ({ id, component: "model" as const, stage: "primary", code: "interrupted",
    evidence: "HTTP 200 recorded.", analysis: "The stream may have stopped.", check: "Read the receipt." }));
  async function start(build = verifiedScope.build, snapshot = verifiedScope.snapshot) {
    const key = { workspaceId: "workspace", taskId: randomUUID() };
    await queue.submit({ ...key, runId: randomUUID(), snapshot, source: { requestId: randomUUID(), runId: randomUUID(), revision: "fixed" },
      digest: "input", mode: "execute", budgetMicros: 100, deadline: Date.now() + 60_000, objective: "Verify source.",
      acceptance: [], maxParallel: 1, promptDigest: "p", improvement: { library, promptDigest: "d" } });
    const claim = await queue.claim(key, 0, 30_000, () => 10, build);
    return async (verifiedEvidence: boolean) => {
      await queue.settle(key, claim!.attempt.id, 0, 0);
      const job = (await queue.claimImprovement(key, 30_000))!;
      const recurrences = findings.map(finding => verifiedEvidence ?
        { ...finding, evidence: "A physical upstream read failed.", check: "Verify the linked retry.", verifiedEvidence } : finding);
      expect(await queue.applyImprovement(job.run, job.lease!, recurrences)).toBe(true);
      await queue.finishImprovement(key, job.lease!, "exported");
      return job.run;
    };
  }
  const cards = async () => (await queue.readImprovementLibrary(library)).cards.map(card => ({
    id: card.id, count: card.count, status: improvementCardStatus(card), check: card.check,
  }));
  try {
    const source = await (await start())(false);
    const late = await start();
    expect(await queue.updateImprovementIssue(source, "closed", 1, {
      fix: IMPROVEMENT_CLOSED_WITHOUT_EVIDENCE, verification: "Only the HTTP status survived.",
    })).toEqual({ edition: 2 });
    const closeExport = (await queue.claimImprovement(source, 30_000))!;
    await queue.finishImprovement(source, closeExport.lease!, "exported");
    expect(await queue.updateImprovementIssue(source, "resolved", 2, {
      fix: "verified-fix", verification: "Verified with a working stream.", verifiedScope,
    })).toEqual({ edition: 3 });

    await delay(10);
    await late(true);
    await (await start("old-build"))(false);
    await (await start(verifiedScope.build, "old-config"))(false);
    expect(await cards()).toEqual([
      { id: "closed", count: 4, status: "closed", check: "Read the receipt." },
      { id: "resolved", count: 4, status: "resolved", check: "Read the receipt." },
    ]);
    await (await start("old-build"))(true);
    expect(await cards()).toEqual([
      { id: "closed", count: 5, status: "reopened", check: "Verify the linked retry." },
      { id: "resolved", count: 5, status: "resolved", check: "Read the receipt." },
    ]);
    await (await start())(true);
    expect((await cards())[1]).toMatchObject({ count: 6, status: "reopened" });
  } finally {
    if (db.kind === "postgres") await db.pool.query(`DROP SCHEMA "${schema}" CASCADE`);
    await closeStoreDb(db);
  }
});

it.skipIf(backend === "postgres" && !pgUrl)("indexes existing issue fingerprints and withdrawals when upgrading from schema 31", async () => {
  await mkdir("build/tmp", { recursive: true });
  const folder = await mkdtemp("build/tmp/improvement-index-");
  const schema = `aicr_improvement_index_${randomUUID().replaceAll("-", "")}`;
  const open = () => createStoreDb(backend === "sqlite" ? join(folder, "store.sqlite") : { kind: "postgres", url: pgUrl!, schema });
  const sqlite = backend === "sqlite" ? new Database(join(folder, "store.sqlite")) : undefined;
  const pool = backend === "postgres" ? new pg.Pool({ connectionString: pgUrl!, max: 1, options: `-c search_path=${schema}` }) : undefined;
  const namespace = "migration-fixture";
  const library = "project";
  const edition = 4;
  const analysis = "长".repeat(100);
  const count = 3_000_000_000;
  const snapshot = (issue: string) => JSON.stringify({ edition, cards: [{ id: issue, code: "plan_not_submitted", count, analysis },
    { id: "unrelated", code: "no_progress", count: 1, analysis: "Not part of the current evidence." }], overflow: 0, withdrawn: ["old"] });
  try {
    if (sqlite) {
      await new MigrationRunner(createSqliteApplicationMigrationStore(sqlite), [{ ...SQLITE_STORE_MIGRATION_PLAN,
        targetVersion: 31, steps: SQLITE_STORE_MIGRATION_PLAN.steps.slice(0, 31) }]).apply();
      const insert = sqlite.prepare("INSERT INTO agent_improvement_libraries VALUES (?, ?, ?, ?)");
      insert.run(namespace, library, edition, snapshot("matched"));
      insert.run(namespace, "other-project", edition, snapshot("different"));
      insert.run("other-namespace", library, edition, snapshot("different"));
    } else {
      await pool!.query(`CREATE SCHEMA "${schema}"`);
      const client = await pool!.connect();
      try {
        await new MigrationRunner(createPgMigrationStore(client), [{ ...STORE_MIGRATION_PLAN,
          targetVersion: 31, steps: STORE_MIGRATION_PLAN.steps.slice(0, 31) }]).apply();
      } finally { client.release(); }
      await pool!.query(`INSERT INTO agent_improvement_libraries VALUES ($1, $2, $3, $4), ($1, 'other-project', $3, $5),
        ('other-namespace', $2, $3, $5)`, [namespace, library, edition, snapshot("matched"), snapshot("different")]);
    }
    const upgraded = await open();
    try {
      const queue = createAgentOrchestrationStore(upgraded, namespace);
      expect(await queue.readImprovementMatches(library, ["matched", "old", "matched", "missing", "different"])).toEqual({
        edition, cards: [{ id: "matched", code: "plan_not_submitted", count, analysis: "长".repeat(96) }], withdrawn: ["old"],
      });
      expect(await queue.readImprovementMatches(library, [])).toEqual({ edition, cards: [], withdrawn: [] });
      expect(await queue.readImprovementMatches("missing", ["matched"])).toEqual({ edition: 0, cards: [], withdrawn: [] });
    } finally {
      await closeStoreDb(upgraded);
    }
  } finally {
    if (pool) {
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await pool.end();
    }
    sqlite?.close();
    await rm(folder, { recursive: true, force: true });
  }
});

it.skipIf(backend === "postgres" && !pgUrl)("shares the last knowledge-library slot across writers and restore", async () => {
  await mkdir("build/tmp", { recursive: true });
  const folder = await mkdtemp("build/tmp/improvement-capacity-");
  const schema = `aicr_capacity_${randomUUID().replaceAll("-", "")}`;
  const open = () => createStoreDb(backend === "sqlite" ? join(folder, "store.sqlite") : { kind: "postgres", url: pgUrl!, schema });
  const db = await open();
  const replica = await open();
  const queue = createAgentOrchestrationStore(db, "test");
  const other = createAgentOrchestrationStore(replica, "test");
  const restored = { edition: 1, cards: [], overflow: 0 };
  const finding = { id: "problem", component: "agent" as const, stage: "task", code: "plan_not_submitted",
    analysis: "No tool result.", check: "Check the reply.", evidence: "A failed run." };
  try {
    for (let index = 0; index < 127; index++) {
      expect(await queue.restoreImprovementLibrary(`existing-${index}`, restored)).toEqual(restored);
    }
    const incoming = await startImprovementJob(queue, "new-finding");
    const [applied, restore] = await Promise.all([queue.applyImprovement(incoming.run, incoming.lease!, [finding]),
      other.restoreImprovementLibrary("new-restore", restored)]);
    expect(Number(applied === true) + Number(restore !== undefined)).toBe(1);
    expect(applied === true ? restore : applied).toBe(applied === true ? undefined : "capacity_reached");
    if (applied !== true) {
      expect(await queue.read(incoming.run)).toMatchObject({ improvementJob: { status: "pending" } });
      expect((await queue.readImprovementLibrary("new-finding")).edition).toBe(0);
    }
    expect(await other.hasImprovementLibraryCapacity("another-new-library")).toBe(false);
    expect(await other.restoreImprovementLibrary("another-new-library", restored)).toBeUndefined();
    const rejected = await startImprovementJob(queue, "another-new-library");
    expect(await other.applyImprovement(rejected.run, rejected.lease!, [finding])).toBe("capacity_reached");
    expect(await queue.read(rejected.run)).toMatchObject({ improvementJob: { status: "pending" } });
    expect(await other.hasImprovementLibraryCapacity("existing-0")).toBe(true);
    const current = await startImprovementJob(queue, "existing-0");
    expect(await other.applyImprovement(current.run, current.lease!, [finding])).toBe(true);
    expect(await queue.readImprovementLibrary("existing-0")).toMatchObject({ edition: 2, cards: [{ id: "problem" }] });
    expect(await other.restoreImprovementLibrary("existing-0", restored)).toMatchObject({ edition: 2 });
    expect(await createAgentOrchestrationStore(replica, "unrelated").hasImprovementLibraryCapacity("fresh")).toBe(true);
  } finally {
    await closeStoreDb(replica);
    if (db.kind === "postgres") await db.pool.query(`DROP SCHEMA "${schema}" CASCADE`);
    await closeStoreDb(db);
    await rm(folder, { recursive: true, force: true });
  }
});

it.skipIf(backend === "postgres" && !pgUrl)("limits total knowledge by UTF-8 bytes and frees space on withdrawal", async () => {
  const schema = `aicr_library_bytes_${randomUUID().replaceAll("-", "")}`;
  const db = backend === "sqlite" ? createStoreDb(":memory:") : await createStoreDb({ kind: "postgres", url: pgUrl!, schema });
  const namespace = "bytes";
  const queue = createAgentOrchestrationStore(db, namespace);
  const other = createAgentOrchestrationStore(db, namespace);
  const bytes = (library: object) => Buffer.byteLength(JSON.stringify(library));
  const maxMib = 1;
  const maxBytes = maxMib * 1024 * 1024;
  const finding = { id: "problem", component: "agent" as const, stage: "task", code: "plan_not_submitted",
    analysis: "计划没有提交工具调用。", check: "核对工具回执。", evidence: "一次失败。" };
  try {
    const initial = await startImprovementJob(queue, "existing");
    expect(await queue.applyImprovement(initial.run, initial.lease!, [finding])).toBe(true);
    await queue.finishImprovement(initial.run, initial.lease!, "exported");
    const existing = await queue.readImprovementLibrary("existing");
    const archive = { ...existing, cards: existing.cards.map(card => ({ ...card, notes: [{ analysis: "补充分析。", check: "核对记录。" }] })) };
    const limitSeed = JSON.stringify({ edition: 1, cards: [], overflow: 0 });
    const seedBytes = maxBytes - bytes(existing) - bytes(archive);
    if (db.kind === "sqlite") {
      db.sqlite.prepare("INSERT INTO agent_improvement_libraries VALUES (?, ?, ?, ?)")
        .run(namespace, "legacy", 1, limitSeed.padEnd(seedBytes));
    } else {
      await db.pool.query("INSERT INTO agent_improvement_libraries VALUES ($1, 'legacy', 1, $2 || repeat(' ', $3))",
        [namespace, limitSeed, seedBytes - Buffer.byteLength(limitSeed)]);
    }
    const competing = await Promise.all([queue.restoreImprovementLibrary("first", archive, maxMib),
      other.restoreImprovementLibrary("second", archive, maxMib)]);
    expect(competing.filter(Boolean)).toHaveLength(1);
    expect(await queue.hasImprovementLibraryCapacity("another", maxMib)).toBe(false);
    expect(await queue.hasImprovementLibraryCapacity("another", maxMib + 1)).toBe(true);
    expect(await queue.hasImprovementLibraryCapacity("existing", maxMib)).toBe(true);
    expect(await queue.restoreImprovementLibrary("existing", archive, maxMib)).toEqual(existing);

    const retry = await startImprovementJob(other, "existing");
    expect(await other.applyImprovement(retry.run, retry.lease!, [{ ...finding, id: "growth" }], maxMib)).toBe("capacity_reached");
    expect(await queue.readImprovementLibrary("existing")).toEqual(existing);
    expect(await queue.read(retry.run)).toMatchObject({ improvementJob: { status: "pending" } });
    expect(await queue.updateImprovementIssue(initial.run, "problem", existing.edition,
      { fix: "commit", verification: "已通过验证。" }, maxMib)).toBe("knowledge_capacity_reached");
    expect(await queue.read(initial.run)).toMatchObject({ improvementJob: { status: "exported" } });
    expect(await queue.updateImprovementIssue(initial.run, "problem", existing.edition, undefined, maxMib)).toEqual({ edition: 2 });
    expect(await queue.readImprovementLibrary("existing")).toMatchObject({ edition: 2, cards: [], withdrawn: ["problem"] });
    expect(await queue.readImprovementMatches("existing", ["problem"])).toEqual({ edition: 2, cards: [], withdrawn: ["problem"] });
    expect(await queue.restoreImprovementLibrary("reclaimed", { edition: 1, cards: [], overflow: 0 }, maxMib)).toBeDefined();
  } finally {
    if (db.kind === "postgres") await db.pool.query(`DROP SCHEMA "${schema}" CASCADE`);
    await closeStoreDb(db);
  }
});

it.skipIf(backend === "postgres" && !pgUrl)("takes the hosted DAG result from the durable API receipt", async () => {
  const schema = `aicr_hosted_${randomUUID().replaceAll("-", "")}`;
  const db = backend === "sqlite" ? createStoreDb(":memory:") : await createStoreDb({ kind: "postgres", url: pgUrl!, schema });
  const queue = createAgentOrchestrationStore(db, "test");
  const requests = createReviewApiRequestStore(db);
  try {
    const reserved = await requests.reserve({ namespace: "test", definitionId: "workspace", principalId: "fixture",
      idempotencyKey: "fixture", keyId: "key", owner: "resolver", input: { target: { kind: "branch", name: "main" } },
      digest: "fixed", leaseMs: 60_000 });
    if (reserved.kind !== "reserved") throw new Error("Expected a reservation.");
    const { requestId } = reserved.request;
    await requests.finishResolution("test", requestId, reserved.lease, { kind: "accepted", resolution: { head: "fixed" },
      snapshotId: "pinned", executionKey: "fixed" });
    const request = await requests.claimExecution("test", requestId, "worker", 60_000);
    const key = { taskId: requestId, workspaceId: "workspace" };
    const draft = { ...key, runId: request!.runId!, snapshot: "pinned", source: { requestId, runId: request!.runId!, revision: "fixed" },
      digest: "input", mode: "execute" as const, budgetMicros: 100, deadline: Date.now() - 1,
      objective: "Verify source.", acceptance: [], maxParallel: 1, promptDigest: "p",
      hostedReview: { owner: "review_api" as const }, improvement: { library: "fixture", promptDigest: "d" } };
    await queue.submit(draft, { version: 1, attemptId: "host", digest: "p", receiptId: requestId, plan, routes: {} });
    expect(await queue.listActive()).toEqual([]);
    expect(await queue.claimHostedReview(key, "input", request!.lease!.fence - 1)).toBeUndefined();
    expect(await queue.claimHostedReview(key, "input", request!.lease!.fence)).toBeTypeOf("string");
    expect(await queue.claimHostedReview(key, "input", request!.lease!.fence)).toBeUndefined();
    await queue.reconcileHostedReviews();
    expect(await queue.listImprovementJobs()).toEqual([]);
    await requests.completeExecution("test", requestId, request!.lease!, "publication_unknown", "receipt_unknown");
    await queue.reconcileHostedReviews();
    await queue.reconcileHostedReviews();
    expect(await queue.listImprovementJobs()).toMatchObject([{ ...key, status: "failed", stopReason: "publication_unknown",
      attemptsStarted: 1, improvementJob: { status: "pending" } }]);
  } finally {
    if (db.kind === "postgres") await db.pool.query(`DROP SCHEMA "${schema}" CASCADE`);
    await closeStoreDb(db);
  }
});

it.skipIf(backend === "postgres" && !pgUrl)("reuses the IM node after lease handoff and records partial publication once", async () => {
  const schema = `aicr_hosted_im_${randomUUID().replaceAll("-", "")}`;
  const db = backend === "sqlite" ? createStoreDb(":memory:") : await createStoreDb({ kind: "postgres", url: pgUrl!, schema });
  const queue = createAgentOrchestrationStore(db, "test");
  const requestId = randomUUID();
  const runId = randomUUID();
  const key = { taskId: requestId, workspaceId: "workspace" };
  const now = new Date();
  try {
    await acceptImDelivery(db, {
      delivery: { namespace: "test", connectionIdentity: "fixture", deliveryKind: "message", deliveryKey: "receipt", payloadDigest: "input" },
      now, command: {
        request: { requestId, runId, workspaceId: key.workspaceId, sourceTrigger: "fixture", repoRef: "org/app",
          requestedRevision: "17", requestedBy: { type: "wecom_userid", id: "fixture" },
          conversation: "{}", bindingId: "fixture", configSnapshotId: "pinned", configFileDigest: "fixture", configVersionJson: "{}" },
        activeTarget: { workspaceInstance: "workspace", sourceIdentity: "fixture" },
      },
    });
    const first = await claimImReviewRequestById(db, { namespace: "test", requestId, owner: "first", now, leaseMs: 60_000 });
    await updateImReviewRequest(db, { requestId, fence: first!.fence, state: "running", resolvedRevision: "17", now });
    await queue.submit({ ...key, runId, snapshot: "pinned", source: { requestId, runId, revision: "17" },
      digest: "input", mode: "execute", budgetMicros: 100, deadline: Date.now() + 60_000, objective: "Review fixed source.",
      acceptance: [], maxParallel: 1, promptDigest: "p", hostedReview: { owner: "im_command" },
      improvement: { library: "fixture", promptDigest: "d" } },
    { version: 1, attemptId: "host", digest: "p", receiptId: requestId, plan, routes: {} });
    expect(await queue.claimHostedReview(key, "input", first!.fence)).toBeUndefined();
    const attempt = await queue.claimHostedReview(key, "input", first!.fence, "im_command");
    expect(attempt).toBeTypeOf("string");
    expect(await queue.recordHostedDiagnostic(key, attempt!, "unsupported_review_tool")).toBe(true);
    const publication = [
      { channel: "hash1", phase: "summary" as const, buffered: 0, confirmed: 1, rejected: 0, unknown: 0, partial: 0 },
      { channel: "hash2", phase: "problem" as const, buffered: 0, confirmed: 0, rejected: 1, unknown: 0, partial: 0,
        status: 403, githubReason: "permission" },
    ];
    const evidence = { reads: { context: { calls: 2, withEvidence: 2, repeatedEvidence: 1 } } };
    expect(await queue.recordHostedEvidence(key, attempt!, evidence)).toBe(true);
    await updateImReviewRequest(db, { requestId, fence: first!.fence, state: "publishing", releaseLease: true, now });
    const second = await claimImReviewRequestById(db, { namespace: "test", requestId, owner: "second", now, leaseMs: 60_000 });
    expect(await queue.claimHostedReview(key, "input", first!.fence, "im_command")).toBeUndefined();
    const takeover = await queue.claimHostedReview(key, "input", second!.fence, "im_command");
    expect(takeover).toBeTypeOf("string");
    expect(takeover).not.toBe(attempt);
    expect(await queue.recordHostedDiagnostic(key, attempt!, "unsupported_review_tool")).toBeUndefined();
    expect(await queue.recordHostedDiagnostic(key, takeover!, "unsupported_review_tool")).toBe(true);
    expect(await queue.recordHostedEvidence(key, attempt!, evidence)).toBeUndefined();
    expect(await queue.recordHostedEvidence(key, takeover!, { publication })).toBe(true);
    expect(await queue.read(key)).toMatchObject({ status: "executing", attemptsStarted: 2, runId });
    await queue.reconcileHostedReviews();
    expect(await queue.listImprovementJobs()).toEqual([]);
    await finishImReviewRequest(db, { requestId, fence: second!.fence, state: "partial", errorCode: "im.publication_partial", now });
    await queue.reconcileHostedReviews();
    await queue.reconcileHostedReviews();
    expect((await queue.deliveryForRuns([{ id: runId, workspaceId: key.workspaceId }])).get(runId)).toBe("publication_partial");
    expect((await queue.deliveryDetailsForRuns([{ id: runId, workspaceId: key.workspaceId }])).get(runId))
      .toMatchObject({ delivery: "publication_partial", channels: publication, truncated: false });
    expect((await queue.deliveryForRuns([{ id: runId, workspaceId: "other" }])).size).toBe(0);
    expect(await queue.listImprovementJobs()).toMatchObject([{ ...key, runId, status: "failed", stopReason: "publication_partial",
      attemptsStarted: 2, diagnosticSignals: { unsupported_review_tool: 2 }, improvementJob: { status: "pending" },
      hostedEvidence: [{ attemptId: attempt, ...evidence }, { attemptId: takeover, publication }] }]);
  } finally {
    if (db.kind === "postgres") await db.pool.query(`DROP SCHEMA "${schema}" CASCADE`);
    await closeStoreDb(db);
  }
});

it.skipIf(backend === "postgres" && !pgUrl)("lists improvement libraries, activity status counts, backlog age and exported tasks", async () => {
  const schema = `aicr_agent_${randomUUID().replaceAll("-", "")}`;
  const db = backend === "sqlite" ? createStoreDb(":memory:") : await createStoreDb({ kind: "postgres", url: pgUrl!, schema });
  const queue = createAgentOrchestrationStore(db, "test");
  const otherNs = createAgentOrchestrationStore(db, "other");
  const libA = contentHashOf(["test", "lib-a"]);
  const libB = contentHashOf(["test", "lib-b"]);
  const cardIdA = contentHashOf(["card-a"]);
  const cardIdB = contentHashOf(["card-b"]);
  try {
    await otherNs.restoreImprovementLibrary(libA, { edition: 9, cards: [], overflow: 0 });
    const exportedRun = await startImprovementJob(queue, libA);
    await insertReviewRun(db, {
      id: exportedRun.run.source.runId,
      eventId: "evt-1",
      workspaceId: exportedRun.run.workspaceId,
      triggerName: "gitea-main",
      repoRef: "acme/service-a",
      status: "failed",
      startedAt: new Date(Date.now() - 5_000),
      finishedAt: new Date(),
    });
    expect(await queue.applyImprovement(exportedRun.run, exportedRun.lease!, [{
      id: cardIdA, component: "agent", stage: "task", code: "plan_not_submitted",
      analysis: "Planner omitted submit_plan.", check: "Replay planner fixture.", evidence: "v2 reported plan_not_submitted.",
    }])).toBe(true);
    expect(await queue.finishImprovement(exportedRun.run, exportedRun.lease!, "exported")).toBe(true);

    // Shadow preview run in libA must not replace exported execute actionTask.
    const shadowKey = { workspaceId: libA, taskId: randomUUID() };
    await queue.submit({ ...shadowKey, runId: randomUUID(), snapshot: "pinned",
      source: { requestId: randomUUID(), runId: randomUUID(), revision: "fixed" }, digest: "shadow",
      mode: "shadow", budgetMicros: 100, deadline: Date.now() + 60_000, objective: "Preview.",
      acceptance: [{ id: "unit", criterion: "ok" }], maxParallel: 1, promptDigest: "p",
      improvement: { library: libA, promptDigest: "d" } });
    const shadowClaim = await queue.claim(shadowKey, 0, 30_000, () => 10);
    await queue.settle(shadowKey, shadowClaim!.attempt.id, 0, 0);
    const shadowLease = (await queue.claimImprovement(shadowKey, 30_000))!;
    await queue.finishImprovement(shadowLease.run, shadowLease.lease!, "preview", undefined, [{
      id: cardIdA, component: "agent", stage: "task", code: "plan_not_submitted",
      analysis: "Shadow preview.", check: "Verify shadow.", evidence: "Shadow evidence.",
    }]);

    // Pending backlog run in libB and failed run in libB.
    const failedJob = await startImprovementJob(queue, libB);
    await queue.finishImprovement(failedJob.run, failedJob.lease!, "failed", "model_or_output_unavailable");
    const pendingKey = { workspaceId: libB, taskId: randomUUID() };
    await queue.submit({ ...pendingKey, runId: randomUUID(), snapshot: "pinned",
      source: { requestId: randomUUID(), runId: randomUUID(), revision: "fixed" }, digest: "pending",
      mode: "execute", budgetMicros: 100, deadline: Date.now() + 60_000, objective: "Pending.",
      acceptance: [{ id: "unit", criterion: "ok" }], maxParallel: 1, promptDigest: "p",
      improvement: { library: libB, promptDigest: "d" } });
    const pendingClaim = await queue.claim(pendingKey, 0, 30_000, () => 10);
    await queue.settle(pendingKey, pendingClaim!.attempt.id, 0, 0);

    await queue.restoreImprovementLibrary(libB, {
      edition: 2, overflow: 1, reviewNeeded: 3, withdrawn: [contentHashOf(["withdrawn-1"])],
      cards: [{
        id: cardIdB, component: "model", stage: "request", code: "rejected_http_429",
        analysis: "Upstream rate limit.", check: "Inspect provider quota.", evidence: "429 response.",
        count: 4, firstAt: 1000, lastAt: 2000, firstRunId: randomUUID(), lastRunId: randomUUID(),
        samples: ["429 response."],
      }],
    });

    const libraries = await queue.listImprovementLibraries();
    expect(libraries.map(item => item.libraryId)).toEqual([libA, libB].sort());
    const recA = await queue.readImprovementLibraryRecord(libA);
    expect(recA).toMatchObject({ libraryId: libA, edition: 1 });
    expect(recA!.bytes).toBeGreaterThan(0);
    expect(recA!.library.cards).toHaveLength(1);
    expect(await queue.readImprovementLibraryRecord(contentHashOf(["missing"]))).toBeUndefined();

    expect(await queue.findExportedImprovementTask(libA)).toEqual({
      taskId: exportedRun.run.taskId,
      workspaceId: exportedRun.run.workspaceId,
    });
    expect(await queue.findExportedImprovementTask(libB)).toBeUndefined();

    const summary = await queue.summarizeImprovementActivity({ recentLimit: 10 });
    expect(summary.totalJobs).toBe(4);
    expect(summary.backlogCount).toBe(1);
    expect(summary.oldestBacklogAt).not.toBeNull();
    expect(summary.statusCounts).toMatchObject({ exported: 1, preview: 1, failed: 1, pending: 1, applied: 0 });
    expect(summary.reasonCounts).toEqual({ model_or_output_unavailable: 1 });
    const libActivityA = summary.libraries.find(item => item.libraryId === libA);
    expect(libActivityA).toMatchObject({
      workspaceIds: [libA],
      repoRefs: ["acme/service-a"],
      actionTask: { taskId: exportedRun.run.taskId, workspaceId: exportedRun.run.workspaceId },
      statusCounts: { exported: 1, preview: 1 },
    });
    const filtered = await queue.summarizeImprovementActivity({ libraryId: libA, recentLimit: 10 });
    expect(filtered.recentJobs).toHaveLength(2);
    expect(filtered.recentJobs.every(job => job.libraryId === libA)).toBe(true);
    expect(filtered.recentJobs.find(job => job.mode === "shadow")?.previewCount).toBe(1);
  } finally {
    if (db.kind === "postgres") await db.pool.query(`DROP SCHEMA "${schema}" CASCADE`);
    await closeStoreDb(db);
  }
});
});

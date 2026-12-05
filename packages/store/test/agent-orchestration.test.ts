import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { contentHashOf, type AgentPlan } from "@aicr/core";
import { describe, expect, it } from "vitest";
import { closeStoreDb, createStoreDb } from "../src/database.js";
import { createAgentOrchestrationStore } from "../src/agent-orchestration.js";
import { acceptImDelivery, claimImReviewRequestById, finishImReviewRequest, updateImReviewRequest } from "../src/im-store.js";
import { createReviewApiRequestStore } from "../src/review-api-requests.js";

const pgUrl = process.env.AICR_PG_TEST_URL;
const node = { kind: "execute" as const, score: 20, signals: ["local_read" as const],
  acceptance_ids: ["unit"], scope_refs: ["fixed_source"], deliverable: "Verify source." };
const plan: AgentPlan = {
  base_version: 0, idempotency_key: "p1", root_score: 60, root_signals: ["contract_trace"],
  nodes: [{ ...node, id: "a", depends_on: [] }, { ...node, id: "b", depends_on: [] },
    { ...node, id: "join", kind: "review", depends_on: ["a", "b"] }],
};
const answered = { assessment: "answered" as const, conclusion: "Verified.", evidence: {}, inputDigest: "fixed" };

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
    await updateImReviewRequest(db, { requestId, fence: first!.fence, state: "publishing", releaseLease: true, now });
    const second = await claimImReviewRequestById(db, { namespace: "test", requestId, owner: "second", now, leaseMs: 60_000 });
    expect(await queue.claimHostedReview(key, "input", first!.fence, "im_command")).toBeUndefined();
    const takeover = await queue.claimHostedReview(key, "input", second!.fence, "im_command");
    expect(takeover).toBeTypeOf("string");
    expect(takeover).not.toBe(attempt);
    expect(await queue.recordHostedDiagnostic(key, attempt!, "unsupported_review_tool")).toBeUndefined();
    expect(await queue.recordHostedDiagnostic(key, takeover!, "unsupported_review_tool")).toBe(true);
    expect(await queue.read(key)).toMatchObject({ status: "executing", attemptsStarted: 2, runId });
    await queue.reconcileHostedReviews();
    expect(await queue.listImprovementJobs()).toEqual([]);
    await finishImReviewRequest(db, { requestId, fence: second!.fence, state: "partial", errorCode: "im.publication_partial", now });
    await queue.reconcileHostedReviews();
    await queue.reconcileHostedReviews();
    expect(await queue.listImprovementJobs()).toMatchObject([{ ...key, runId, status: "failed", stopReason: "publication_partial",
      attemptsStarted: 2, diagnosticSignals: { unsupported_review_tool: 2 }, improvementJob: { status: "pending" } }]);
  } finally {
    if (db.kind === "postgres") await db.pool.query(`DROP SCHEMA "${schema}" CASCADE`);
    await closeStoreDb(db);
  }
});
});

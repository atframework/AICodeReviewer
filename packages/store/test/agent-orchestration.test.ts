import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { contentHashOf, type AgentPlan } from "@aicr/core";
import { describe, expect, it } from "vitest";
import { closeStoreDb, createStoreDb } from "../src/database.js";
import { createAgentOrchestrationStore } from "../src/agent-orchestration.js";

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
});

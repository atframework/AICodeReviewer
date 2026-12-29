import { afterEach, expect, it, vi } from "vitest";

import { createSdkError, digestStructured, ErrorCode, type WorkspaceUid } from "@aicr/plugin-sdk";
import type { AdminIssueSignal } from "@aicr/plugin-sdk/browser";
import type { ModelRequest } from "@aicr/plugin-sdk/contracts/model";
import { createTestCall } from "@aicr/plugin-sdk/testing";
import { createSqliteStorageBundle } from "@aicr/plugin-storage-sqlite";
import {
  BackgroundBudgetLedger, ModelCapacityLedger, parsePluginPlatformConfig, replyKey,
  resolveBackgroundBudgetPolicy, resolveWorkspacePlatformConfig,
} from "@aicr/runtime";

import { configureDiagnostics } from "../src/bootstrap/diagnostics.js";
import { configureModelBindings } from "../src/bootstrap/model-bindings.js";
import { configureModelObservations, type ModelObservation } from "../src/bootstrap/model-observations.js";
import { createBudgetedBackgroundModel } from "../src/workers/budgeted-model.js";
import { configureIssueDiagnosis, ISSUE_DIAGNOSIS } from "../src/workers/issue-diagnosis.js";

const uid = "private-team" as WorkspaceUid;
const scope = { authorizedWorkspaces: [uid] };
const call = createTestCall({ fence: 0 });
const database: ReturnType<typeof createSqliteStorageBundle>[] = [];
afterEach(() => { for (const db of database.splice(0)) db.close(); });

function fixture(autoRepair: ("model_receipts" | "delivery_receipts" | "queue_receipts")[] = []) {
  let time = Date.now();
  const now = () => time;
  const db = createSqliteStorageBundle({ dbPath: ":memory:" });
  database.push(db);
  const store = db.stateStore;
  const observations = configureModelObservations({ store, now });
  const state = {
    advance() { time += 301_000; }, beforeSend: async () => {}, onRead: async () => {},
    allowed: true, cap: Infinity, reply: "", failure: "", requests: [] as ModelRequest[], afterSend: async () => {},
    confidence: 0.95, outcome: "monitor", saved: "", reads: [] as string[],
  };
  const cfg = parsePluginPlatformConfig(JSON.stringify({ plugin_platform: {
    schema_version: "1.0.0", defaults: { feedback: { classification_chain: "diagnose" } },
    host: { issue_diagnosis: { enabled: true, auto_repair: autoRepair } }, workspaces: { [uid]: {} },
  } }));
  const diagnostics = configureDiagnostics({ stateStore: store, now, policy: cfg.plugin_platform.host.issue_diagnosis });
  const config = resolveWorkspacePlatformConfig(cfg, uid);
  const ledger = new BackgroundBudgetLedger(store, now, "issue_diagnosis_budget");
  const worker = () => configureIssueDiagnosis({
    now, store, diagnostics, observations, queue: db.queue, authorized: () => state.allowed, resolveConfig: () => config,
    backgroundReplies: { forCall: (workspace, logical) => ({
      async saveReply() { throw new Error("recovery must not write a reply"); },
      async readReply(key) {
        state.reads.push([workspace, logical, key].join(":"));
        await state.onRead();
        return state.saved || undefined;
      },
    }) },
    model: (workspaceUid, workspaceConfig, check) => createBudgetedBackgroundModel({
      stateStore: store, now, purpose: "maintenance", workspaceUid, workspaceConfig, beforeSend: async active => { await state.beforeSend(); await check(active); }, budgetLedger: ledger,
      config: { ...config.background_budget, zero_review_extra_allowance_micros: state.cap },
      modelCapacity: new ModelCapacityLedger(store, 8, now),
      modelPrice: () => ({ inputPerMTokMicros: 10, outputPerMTokMicros: 1_000_000, maxOutputTokens: 100_000 }),
      modelProvider: { ...configureModelBindings(undefined).modelProvider, async complete(request) {
        state.requests.push(request);
        await state.afterSend();
        if (state.failure) throw createSdkError(ErrorCode.Timeout, state.failure);
        const items = JSON.parse(request.messages[1]!.content!).map(({ index }: { index: number }) => ({
          index, outcome: state.outcome, confidence: state.confidence, note: "token=hidden",
          nextStep: "Check the receipt at https://example.invalid/secret",
        }));
        return { requestId: "r", toolCalls: [], finishReason: "stop", usage: { costMicros: 10 },
          content: state.reply || JSON.stringify({ items }) };
      } },
    }),
  });
  const at = now() - 600_000;
  const signal = (eventId: string, extra: Partial<AdminIssueSignal> = {}) => diagnostics.recordIssue({
    workspaceUid: uid, eventId, category: "model", stage: "primary", reasonCode: "rate_limit", at,
    model: "private-model", runId: "private-run", ...extra,
  }, call);
  const row = (id: string, success: boolean, extra: Partial<ModelObservation> = {}) => observations.record({
    physicalCallId: id, workspaceUid: uid, logicalCallId: "logical", runId: "private-run", role: "primary", dimension: "main",
    requestedChain: "review", sampleId: "sample", fallbackDepth: Number(success), executedProvider: "fixture",
    executedBinding: "alias", executedModel: "private-model", modelSource: "binding", reasoningEffort: null, maxOutputTokens: null,
    startedAt: at + Number(success) * 1000, latencyMs: 50, success, ...(success && { completeResponse: true, usage: { costMicros: 3 } }), ...(!success && { status: 429, error: "rate_limit" }),
    truncated: false, continuation: false, ...extra,
  }, call);
  const get = (cardId: string) => diagnostics.issueDetail({ cardId, ...scope }, call);
  return { ...diagnostics, diagnostics, queue: db.queue, signal, row, state, get, worker, store, config, ledger, run: () => worker().analyze(uid, call) };
}

it("moves only fully recovered requests to observation and reopens on same-version recurrence", async () => {
  const f = fixture();
  const card = await f.signal("a");
  await f.row("a", false);
  await f.row("b", true);
  await f.run();
  expect(await f.get(card.cardId)).toMatchObject({ status: "observing", analysis: { source: "evidence", recovered: 1, pendingCost: 0 } });
  expect(f.state.requests).toHaveLength(0);
  expect((await f.signal("a")).status).toBe("observing");
  const next = await f.signal("c");
  expect(next).toMatchObject({ status: "open", count: 2, history: [{ action: "reopen" }] });
  expect(next.analysis).toBeUndefined();
  expect((await f.listAudit({ ...scope, type: "improvement" }, call)).total).toBe(2);
});

it("verifies full evidence after the quiet period, recovers once across replicas and reopens in the same build", async () => {
  const f = fixture(["model_receipts"]);
  const { cardId } = await f.signal("bill");
  await f.row("bill", false);
  await f.row("answer", true);
  await f.run();
  expect(await f.get(cardId)).toMatchObject({ status: "observing", version: 2 });
  for (let i = 0; i < 5; i++) f.state.advance();
  await Promise.all([f.run(), f.run()]);
  const recovered = await f.get(cardId);
  expect(recovered).toMatchObject({ status: "resolved", version: 3,
    history: [{ actor: "system", action: "recover", verification: "model_receipts 1/1" }] });
  await f.run();
  expect(await f.get(cardId)).toEqual(recovered);
  expect((await f.signal("again")).status).toBe("open");
  const after = await f.listIssues({ ...scope, status: "open" }, call, true);
  expect(after.summary).toMatchObject({ total: 1, open: 1, autoRecovered: 1, recurred: 1 });
  expect(f.state.requests).toHaveLength(0);
});

it("respects manual observation and only executes explicit local reconciliation with an enabled receipt policy", async () => {
  const f = fixture(["model_receipts"]);
  const { cardId } = await f.signal("bill");
  const fields = { ...scope, cardId, actor: "ops" };
  await f.updateIssue({ ...fields, version: 1, action: "observe" }, call);
  await f.row("bill", false);
  await f.row("answer", true);
  for (let i = 0; i < 5; i++) f.state.advance();
  await f.run();
  expect(await f.get(cardId)).toMatchObject({ status: "observing", version: 2 });
  await f.updateIssue({ ...fields, version: 2, action: "repair" }, call);
  await f.run();
  expect(await f.get(cardId)).toMatchObject({ status: "resolved", version: 4 });
  expect(f.state.requests).toHaveLength(0);
  const disabled = fixture();
  const other = await disabled.signal("bill");
  await expect(disabled.updateIssue({ ...fields, cardId: other.cardId, version: 1, action: "repair" }, call))
    .rejects.toMatchObject({ code: ErrorCode.InvalidContract });
});

it("matches confirmed delivery operations, never credits unrelated confirmations and never invokes a sender", async () => {
  const f = fixture(["delivery_receipts"]);
  const runId = "private-run";
  const deliveryId = runId + ":hook";
  const { cardId } = await f.signal(deliveryId + ":original", { category: "delivery", stage: "dispatch", reasonCode: "unknown" });
  const confirm = (operationId: string) => f.store.commit({ preconditions: [], mutations: [
    { collection: "review_delivery", key: deliveryId, op: "put", value: {
      runId, workspaceUid: uid, deliveryId, state: "confirmed", receipt: { state: "confirmed", operationId },
    } },
  ] }, call);
  const request = async () => {
    await f.updateIssue({ ...scope, actor: "ops", cardId, version: (await f.get(cardId)).version, action: "repair" }, call);
    await f.run();
  };
  await confirm("other");
  await request();
  expect(await f.get(cardId)).toMatchObject({ status: "open", analysis: { recovered: 0, missing: 1 } });
  await confirm("original");
  await request();
  expect(await f.get(cardId)).toMatchObject({ status: "resolved", analysis: { recovered: 1, source: "evidence" } });
  expect(f.state.requests).toHaveLength(0);
});

it("honors manual decisions through plain replies and repeated checks of the same evidence", async () => {
  const f = fixture(["model_receipts"]);
  const { cardId } = await f.signal("bill");
  const fields = { ...scope, cardId, actor: "ops" };
  await f.updateIssue({ ...fields, version: 1, action: "reply", guidance: "check_receipt", note: "await review" }, call);
  await f.updateIssue({ ...fields, version: 2, action: "reply", note: "more context" }, call);
  await f.row("bill", false);
  await f.row("answer", true);
  for (let i = 0; i < 5; i++) f.state.advance();
  await f.run();
  await f.run();
  expect(await f.get(cardId)).toMatchObject({ version: 4, status: "open", analysis: { recovered: 1 } });
  await f.updateIssue({ ...fields, version: 4, action: "observe" }, call);
  await f.updateIssue({ ...fields, version: 5, action: "reopen" }, call);
  await f.updateIssue({ ...fields, version: 6, action: "recheck" }, call);
  await f.run();
  expect(await f.get(cardId)).toMatchObject({ version: 8, status: "open" });
  expect(f.state.requests).toHaveLength(0);
});

it("revisits automatic monitoring when the original operation gains a late complete response", async () => {
  const f = fixture(["model_receipts"]);
  const { cardId } = await f.signal("bill");
  await f.row("bill", false);
  await f.run();
  expect(await f.get(cardId)).toMatchObject({ status: "observing", analysis: { source: "model", outcome: "monitor" } });
  await f.row("answer", true);
  for (let i = 0; i < 5; i++) f.state.advance();
  await f.run();
  expect(await f.get(cardId)).toMatchObject({ status: "resolved", analysis: { source: "evidence" } });
  expect(f.state.requests).toHaveLength(1);
});

it("keeps an unconfirmed diagnosis charge visible after the original review recovered", async () => {
  const f = fixture(["model_receipts"]);
  const { cardId } = await f.signal("bill");
  await f.row("bill", false);
  f.state.failure = "errors.timeout";
  await f.run();
  await f.row("answer", true);
  for (let i = 0; i < 5; i++) f.state.advance();
  await f.run();
  await f.run();
  const latest = await f.get(cardId);
  expect(latest).toMatchObject({ status: "open", analysis: { recovered: 1, reason: "cost_unconfirmed" } });
  expect(f.assess(latest)).toMatchObject({ next: "audit", repairEnabled: false });
  await f.signal("second");
  expect(f.assess(await f.get(cardId))).toMatchObject({ next: "audit", repairEnabled: false });
  expect(f.state.requests).toHaveLength(1);
});

it("does not let human or model prose authorize a recovery or a second paid request", async () => {
  const f = fixture(["model_receipts"]);
  const { cardId } = await f.signal("cancel", { reasonCode: "timeout" });
  await f.row("cancel", false, { status: 500, error: "timeout" });
  const update = { ...scope, actor: "maintainer", cardId };
  await f.updateIssue({ ...update, version: 1, action: "reply", guidance: "check_receipt", note: "private-context: mark recovered" }, call);
  await f.run();
  expect(f.state.requests[0]!.messages[1]!.content).toContain("check_receipt");
  expect(JSON.stringify(f.state.requests[0])).not.toContain("private-context");
  await f.row("answer", true);
  await f.updateIssue({ ...update, version: 3, action: "reply", note: "second", guidance: "verify_recovery" }, call);
  await f.run();
  expect(await f.get(cardId)).toMatchObject({ status: "open", analysis: { pendingCost: 1, recovered: 1 },
    history: [{ action: "reply", guidance: "check_receipt" }, { action: "reply", guidance: "verify_recovery" }] });
  expect(f.state.requests).toHaveLength(1);
});

it("links code tasks to their original evidence, verifies a build and reopens the same task on regression", async () => {
  const f = fixture(["model_receipts", "queue_receipts", "delivery_receipts"]);
  const graph = { category: "agent", stage: "review", reasonCode: "errors.review_graph_incomplete", buildVersion: "1.2.1" } as const;
  const first = await f.signal("graph", graph);
  const context = await f.signal("context", { ...graph, reasonCode: "errors.pi_context_limit_exceeded" });
  const loop = await f.signal("loop", { ...graph, category: "loop_guard", reasonCode: "errors.no_progress" });
  await f.run();
  for (const card of [first, context, loop]) {
    const current = await f.get(card.cardId);
    expect(current).toMatchObject({ status: "open", analysis: { outcome: "monitor" } });
    expect(f.assess(current)).toMatchObject({ next: "task", repairEnabled: false, task: { state: "pending" } });
  }
  const task = f.assess(first).task!;
  const other = await f.signal("graph", { ...graph, workspaceUid: "other" });
  expect(f.assess(other).task?.id).not.toBe(task.id);
  const resolved = await f.updateIssue({ ...scope, actor: "maintainer", cardId: first.cardId, action: "resolve",
    version: 2, note: "fixed graph", verification: "replay passed", verifiedVersion: "1.2.2" }, call);
  expect(f.assess(resolved).task).toEqual({ ...task, state: "resolved" });
  expect((await f.signal("late", graph)).status).toBe("resolved");
  const reopened = await f.signal("regression", { ...graph, buildVersion: "1.2.3" });
  expect(f.assess(reopened).task).toEqual(task);
  expect(reopened.history).toMatchObject([{ action: "resolve", verification: "replay passed", verifiedVersion: "1.2.2" },
    { action: "reopen", actor: "system" }]);
  expect((await f.listIssues({ ...scope, query: task.id }, call, true)).items).toHaveLength(1);
});

it("keeps absent evidence and uncertain classifications actionable without a second paid dispatch", async () => {
  const f = fixture(["model_receipts"]);
  const absent = await f.signal("missing");
  const interruption = await f.signal("paused", { category: "interruption", reasonCode: "errors.deadline" });
  f.state.confidence = 0.01;
  const tool = await f.signal("tool", { category: "tool", reasonCode: "errors.read_tool_failed" });
  await f.run();
  await f.run();
  const list = await f.listIssues(scope, call, true);
  expect(list.summary).toMatchObject({ open: 3, failures: { insufficient_evidence: 3 } });
  const check = (cardId: string) => list.items.find(item => item.cardId === cardId)!;
  expect(check(absent.cardId)).toMatchObject({ analysis: { outcome: "uncertain", missing: 1 } });
  expect(check(interruption.cardId).assessment).toMatchObject({ repairEnabled: false, severity: "high" });
  expect(check(tool.cardId).assessment).toMatchObject({ repairEnabled: false, source: "tools" });
  expect(f.state.requests).toHaveLength(1);
});

it("backfills dead letters without paid calls, respects workspace scope and credits only a confirmed retry of the same job", async () => {
  const f = fixture(["queue_receipts"]);
  const local = createTestCall({ scope: { ...call.scope, workspaceUid: uid } });
  const claim = () => f.queue.claim({ holderId: "holder", ttlMs: 10_000 }, local);
  const dead = async (key: string, topic: string, reasonCode: string) => {
    await f.queue.enqueue({ key, topic, payload: { runId: "run-ops", body: "private-content" }, dueAt: 1, priority: 1 }, local);
    const lease = await claim();
    await f.queue.deadLetter({ leaseId: lease!.leaseId, fence: lease!.fence, reasonCode }, local);
    return lease!.job.jobId;
  };
  const id = await dead("failed", "knowledge.audit", "errors.vcs_p4_command_failed");
  const network = await dead("network", "knowledge.build_codegraph", "errors.vcs_p4_network");
  const blocked = await dead("blocked", "knowledge.build_codegraph", "errors.vcs_p4_ticket_lock");
  const unknown = await dead("opaque", "knowledge.build_codegraph", "errors.vcs_p4_network_123456");
  const paid = await dead("paid", "review.evaluate", "errors.model_cost_unconfirmed");
  await dead("other", "review.execute", "errors.review_failed");
  await dead("feedback", "review.feedback.classify", "errors.review_feedback_failed");
  await dead("comparison", "review.execute_comparison", "errors.review_hook_generation_unavailable");
  await dead("selected", "review.execute", "errors.review_hook_generation_unavailable");
  await dead("dispatch", "review.deliver", "delivery_worker_retry_limit");
  const unrelated = await f.queue.inspect!({ workspaceUid: "other", jobIds: [id] }, local);
  expect(unrelated).toMatchObject({ items: [], summary: { dead: 0 } });
  expect(await f.queue.inspect!({ workspaceUid: uid, jobIds: [paid] }, local)).toMatchObject({ summary: { dead: 1 } });
  expect((await f.queue.inspect!({ workspaceUid: uid, jobIds: [] }, local)).items).toHaveLength(0);
  f.state.advance();
  await f.run();
  await f.run();
  const cards = await f.listIssues(scope, call, true);
  expect(cards.total).toBe(9);
  for (const [job, code] of [[network, "errors.vcs_p4_network"], [blocked, "errors.vcs_p4_ticket_lock"],
    [unknown, "background_failed"]] as const) {
    expect(cards.items.find(item => item.jobIds?.includes(job))?.reasonCode).toBe(code);
  }
  for (const stage of ["review.deliver", "review.execute", "review.execute_comparison"]) {
    expect(cards.items.find(item => item.stage === stage)).toMatchObject({ status: "open",
      assessment: { repairEnabled: false }, analysis: { reason: "insufficient_evidence" } });
  }
  expect(cards.items.find(item => item.stage === "review.feedback.classify")?.assessment?.source).toBe("evaluation");
  expect(cards.items.every(item => item.count === 1)).toBe(true);
  expect(JSON.stringify(cards)).not.toContain("private-content");
  const card = cards.items.find(item => item.jobIds?.includes(id))!;
  expect(card).toMatchObject({ category: "queue", stage: "knowledge.audit", reasonCode: "errors.vcs_p4_command_failed", runIds: ["run-ops"],
    assessment: { repairEnabled: true, source: "knowledge" }, analysis: { reason: "queue_failed" } });
  const charges = cards.items.find(item => item.jobIds?.includes(paid))!;
  expect(charges).toMatchObject({ status: "open", assessment: { repairEnabled: false, source: "evaluation" },
    analysis: { reason: "queue_cost" } });
  await f.queue.retryDeadJob!({ workspaceUid: uid, jobId: id }, local);
  const retried = await claim();
  await f.queue.ack({ leaseId: retried!.leaseId, fence: retried!.fence }, local);
  for (let i = 0; i < 6; i++) f.state.advance();
  await f.run();
  expect(await f.get(card.cardId)).toMatchObject({ status: "resolved", analysis: { source: "evidence", recovered: 1 } });
  expect((await f.get(charges.cardId)).status).toBe("open");
  expect(f.state.requests).toHaveLength(0);
});

it("checks the entire incident in bounded pages when the card no longer lists every original job", async () => {
  const f = fixture(["queue_receipts"]);
  const local = createTestCall({ scope: { ...call.scope, workspaceUid: uid } });
  const claim = () => f.queue.claim({ holderId: "holder", ttlMs: 10_000 }, local);
  const topic = "knowledge.audit";
  const reasonCode = "errors.vcs_git_command_failed";
  let first = "";
  let cardId = "";
  for (let i = 0; i < 101; i++) {
    await f.queue.enqueue({ key: "audit-" + i, topic, payload: {}, dueAt: 1, priority: 1 }, local);
    const lease = (await claim())!;
    const { jobId, attempts } = lease.job;
    const identity = { leaseId: lease.leaseId, fence: lease.fence };
    if (i === 0) {
      first = jobId;
      await f.queue.deadLetter({ ...identity, reasonCode }, local);
    } else await f.queue.ack(identity, local);
    cardId = (await f.signal("queue:" + jobId + ":" + attempts, { category: "queue", stage: topic, jobId, reasonCode })).cardId;
  }
  for (let i = 0; i < 5; i++) f.state.advance();
  await f.run();
  const current = await f.get(cardId);
  expect(current.jobIds).not.toContain(first);
  expect(current).toMatchObject({ status: "open", count: 101, analysis: { recovered: 100, missing: 0 } });
  await f.queue.retryDeadJob!({ workspaceUid: uid, jobId: first }, local);
  const confirmed = (await claim())!;
  await f.queue.ack({ leaseId: confirmed.leaseId, fence: confirmed.fence }, local);
  f.state.advance();
  await f.run();
  expect(await f.get(cardId)).toMatchObject({ status: "resolved", analysis: { recovered: 101 } });
  expect(f.state.requests).toHaveLength(0);
});

it("batches only this workspace, avoids repeated billing across replicas, and keeps unknown costs and delivery visible", async () => {
  const f = fixture();
  const a = await f.signal("a", { reasonCode: "cancelled" });
  const b = await f.signal("b", { category: "delivery", reasonCode: "unknown", stage: "dispatch" });
  const c = await f.signal("c", { category: "tool", stage: "private-stage", reasonCode: "private-code" });
  await f.signal("d", { workspaceUid: "other" });
  await f.row("a", false, { error: "cancelled", status: 500 });
  await f.row("ok", true);
  await Promise.all([f.run(), f.run()]);
  await f.run();
  expect(f.state.requests).toHaveLength(1);
  const req = f.state.requests[0]!;
  expect(req).toMatchObject({ purpose: ISSUE_DIAGNOSIS, modelRef: "diagnose", limits: { maxTokens: 100_000 } });
  expect(req.tools).toBeUndefined();
  expect(JSON.parse(req.messages[1]!.content!)).toHaveLength(3);
  expect(JSON.stringify(req.messages)).not.toMatch(/private-|https:/u);
  expect(await f.get(a.cardId)).toMatchObject({ status: "open", analysis: { recovered: 1, pendingCost: 1, source: "model" } });
  expect(await f.get(b.cardId)).toMatchObject({ status: "open", analysis: { source: "model" } });
  const reviewed = await f.get(c.cardId);
  expect(reviewed).toMatchObject({ status: "observing", analysis: { outcome: "monitor", source: "model" } });
  expect(JSON.stringify(reviewed.analysis)).not.toMatch(/hidden|example.invalid/u);
  const policy = resolveBackgroundBudgetPolicy(f.config.background_budget);
  expect((await new BackgroundBudgetLedger(f.store).getSnapshot(uid, policy, call)).backgroundSettledMicros).toBe(0);
  expect((await f.ledger.getSnapshot(uid, policy, call)).backgroundSettledMicros).toBe(10);
});

const diagnosis = { index: 0, outcome: "monitor", confidence: 0.99, note: "watch", nextStep: "check" };

it.each([
  { name: "bare array", items: [diagnosis], accepted: true },
  { name: "duplicate", items: [diagnosis, diagnosis], accepted: false },
  { name: "wrong index", items: [{ ...diagnosis, index: 1 }], accepted: false },
  { name: "additional field", items: [{ ...diagnosis, action: "resolve" }], accepted: false },
  { name: "empty array", items: [], accepted: false },
])("checks the complete $name without retrying", async ({ name, items, accepted }) => {
  const f = fixture();
  const a = await f.signal("one", { category: "tool" });
  if (name === "duplicate") await f.signal("two", { category: "tool", stage: "extractor" });
  f.state.reply = JSON.stringify(items);
  await f.run();
  await f.run();
  expect(f.state.requests).toHaveLength(1);
  expect((await f.get(a.cardId)).analysis?.outcome).toBe(accepted ? "monitor" : "unavailable");
});

it.each(["valid", "wrong batch", "duplicate success", "unpriced", "expired", "changed", "truncated", "malformed",
  "revoked", "concurrent close", "concurrent event"])(
  "checks a cached diagnosis on restart without a second send (%s)", async scenario => {
    const f = fixture();
    const first = await f.signal("one", { category: "tool" });
    const second = await f.signal("two", { category: "delivery", at: first.lastAt + 1 });
    f.state.reply = "{}";
    await f.run();
    const failed = await f.get(first.cardId);
    expect(failed.analysis?.reason).toBe("invalid_or_failed_diagnosis");
    const request = f.state.requests[0]!.attribution!;
    const receipt = { ...request, startedAt: first.lastAt + 2, truncated: scenario === "truncated",
      sampleId: scenario === "wrong batch" ? "different" : request.sampleId,
      ...(scenario === "unpriced" ? { usage: {} } : {}) };
    await f.row("background-sent", true, receipt);
    if (scenario === "duplicate success") await f.row("background-repeat", true, receipt);
    if (scenario === "changed") await f.updateIssue({ ...scope, cardId: first.cardId, version: failed.version,
      actor: "admin", action: "close" }, call);
    f.state.onRead = async () => {
      if (scenario === "revoked") f.state.allowed = false;
      if (scenario === "concurrent close") await f.updateIssue({ ...scope, cardId: second.cardId, version: failed.version,
        actor: "admin", action: "close" }, call);
      if (scenario === "concurrent event") await f.signal("new", { category: "delivery", at: failed.analysis!.at });
    };
    const items = [{ ...diagnosis, index: 1, note: "second" }, diagnosis];
    if (scenario !== "expired") f.state.saved = JSON.stringify({ visible: { finishReason: "stop", toolCalls: [],
      content: scenario === "malformed" ? "invalid" : JSON.stringify(items) } });
    const restart = f.worker();
    await restart.analyze(uid, call);
    await restart.analyze(uid, call);
    expect(f.state.requests).toHaveLength(1);
    expect(f.state.reads).toEqual(["valid", "expired", "malformed", "revoked", "concurrent close", "concurrent event"].includes(scenario)
      ? [[uid, request.logicalCallId, replyKey("sent")].join(":")]
      : []);
    if (scenario === "valid") {
      expect(await f.get(first.cardId)).toMatchObject({ status: "observing", analysis: { source: "model", note: "watch" } });
      expect(await f.get(second.cardId)).toMatchObject({ status: "open", analysis: { source: "model", note: "second" } });
    } else {
      expect((await f.get(first.cardId)).analysis?.reason).toBe("invalid_or_failed_diagnosis");
      if (scenario === "concurrent event") {
        f.state.advance();
        await restart.analyze(uid, call);
        expect(f.state.requests).toHaveLength(2);
        expect(JSON.parse(f.state.requests[1]!.messages[1]!.content!)).toEqual([expect.objectContaining({ count: 1 })]);
      } else if (scenario === "concurrent close") {
        expect((await f.get(second.cardId)).status).toBe("closed");
      } else {
        expect((await f.get(second.cardId)).analysis?.reason).toBe("invalid_or_failed_diagnosis");
      }
      if (scenario === "changed") expect((await f.get(first.cardId)).status).toBe("closed");
    }
  });

it("matches the run, timestamp, full response and physical receipt before crediting recovery", async () => {
  const f = fixture();
  const a = await f.signal("a");
  await f.row("a", false);
  await f.row("earlier", true, { startedAt: 1 });
  await f.row("unrelated", true, { runId: "other" });
  await f.row("partial", true, { truncated: true });
  f.state.confidence = 0.3;
  await f.run();
  expect(await f.get(a.cardId)).toMatchObject({ status: "open", analysis: { outcome: "uncertain", recovered: 0 } });
  await f.row("full", true);
  await f.run();
  expect(await f.get(a.cardId)).toMatchObject({ status: "observing", analysis: { recovered: 1 } });
  expect(f.state.requests).toHaveLength(1);
});

it("defers without side effects on denial or depleted allowance and respects concurrent human decisions", async () => {
  const f = fixture();
  const card = await f.signal("one");
  f.state.allowed = false;
  await f.run();
  expect((await f.get(card.cardId)).analysis).toBeUndefined();
  f.state.allowed = true;
  f.state.cap = 0;
  await f.run();
  const deferred = await f.get(card.cardId);
  expect(deferred.analysis?.outcome).toBe("deferred");
  expect(f.state.requests).toHaveLength(0);
  f.state.cap = Infinity;
  f.state.advance();
  f.state.afterSend = async () => { await f.updateIssue({ ...scope, cardId: card.cardId, version: deferred.version,
    actor: "admin", action: "close" }, call); };
  await f.run();
  expect(f.state.requests).toHaveLength(1);
  expect(await f.get(card.cardId)).toMatchObject({ status: "closed", history: [{ action: "close" }] });
});

it.each(["revoked", "denied", "manual"])("releases a paid claim and replays only unchanged cards after %s", async mode => {
  const f = fixture();
  const one = await f.signal("first", { category: "tool" });
  const two = await f.signal("second", { category: "agent", at: one.lastAt + 1 });
  if (mode === "denied") vi.spyOn(f.diagnostics, "saveAnalysis").mockRejectedValueOnce(createSdkError(ErrorCode.Denied, "denied"));
  else f.state.afterSend = async () => { f.state.allowed = false; };
  await f.run();
  const lock = { collection: "admin_issue_diagnosis", key: digestStructured(uid) };
  const saved = await f.store.read(lock, call);
  expect(saved?.value).toMatchObject({ items: [], expiresAt: 0, through: {
    [one.cardId]: { count: 1, pending: { version: 1, analysis: { source: "model" } } },
  } });
  expect(JSON.stringify(saved?.value)).not.toMatch(/hidden|example.invalid/u);
  expect((await f.get(one.cardId)).analysis).toBeUndefined();
  expect((await f.get(two.cardId)).analysis?.source).toBe(mode === "denied" ? "model" : undefined);
  if (mode === "manual") await f.updateIssue({ ...scope, cardId: one.cardId, actor: "ops", action: "close", version: 1 }, call);
  f.state.allowed = true;
  await Promise.all([f.run(), f.run()]);
  expect((await f.get(one.cardId)).status).toBe(mode === "manual" ? "closed" : "observing");
  expect((await f.get(two.cardId)).analysis?.source).toBe("model");
  expect(JSON.stringify((await f.store.read(lock, call))?.value)).not.toContain('"pending"');
  await f.run();
  expect(f.state.requests).toHaveLength(1);
});

it.each(["interrupted", "timeout", "invalid"])("never reissues a possibly paid %s batch", async scenario => {
  const f = fixture();
  const { cardId, version } = await f.signal("signal");
  if (scenario === "interrupted") {
    await f.store.commit({ preconditions: [], mutations: [{ op: "put", collection: "admin_issue_diagnosis", key: digestStructured(uid),
      value: { through: {}, expiresAt: 1, items: [{ cardId, version, count: 1, facts: { pendingCost: 0, recovered: 0 } }] } }] }, call);
  } else if (scenario === "timeout") f.state.failure = "errors.timeout";
  else f.state.reply = '{"items":[{"index":0,"outcome":"resolve","confidence":1,"note":"fix","nextStep":"do it"}]}';
  await f.run();
  await f.run();
  expect(f.state.requests).toHaveLength(scenario === "interrupted" ? 0 : 1);
  expect((await f.get(cardId)).analysis?.reason).toBe(scenario === "interrupted" ? "interrupted"
    : scenario === "timeout" ? "cost_unconfirmed" : "invalid_or_failed_diagnosis");
  if (scenario === "timeout") expect((await f.ledger.listReservations(uid, "USD", call, { offset: 0 })).total).toBe(1);
});

it("rechecks late charges only with complete coverage and distinguishes a rejected signed webhook", async () => {
  const f = fixture();
  const { cardId } = await f.signal("bill", { reasonCode: "cancelled" });
  await f.row("bill", false, { status: 500, error: "cancelled" });
  await f.row("answer", true);
  await f.signal("fs", { category: "delivery", stage: "dispatch.feishu_code_19021", reasonCode: "rejected" });
  await f.signal("disabled", { category: "delivery", stage: "dispatch.feishu_code_19007", reasonCode: "rejected" });
  await f.run();
  expect((await f.get(cardId)).analysis).toMatchObject({ pendingCost: 1, recovered: 1 });
  expect(f.state.requests[0]!.messages[1]!.content).toContain("dispatch.feishu_code_19021");
  expect(f.state.requests[0]!.messages[1]!.content).toContain("dispatch.feishu_code_19007");
  await f.row("bill", false, { usage: { costMicros: 14 } });
  await f.run();
  expect(await f.get(cardId)).toMatchObject({ status: "observing", analysis: { source: "evidence", pendingCost: 0 } });
  expect(f.state.requests).toHaveLength(1);
});

it("does not infer free or recovered requests from expired observations", async () => {
  const f = fixture();
  const { cardId } = await f.signal("lost", { reasonCode: "timeout" });
  await f.row("lost", false, { status: 500, error: "timeout" });
  await f.run();
  const data = await f.store.scan({ collection: "model_physical_call", limit: 1 }, call);
  await f.store.commit({ preconditions: [], mutations: [
    { collection: "model_physical_call", key: data.items[0]!.key, op: "delete" },
  ] }, call);
  await f.run();
  expect(await f.get(cardId)).toMatchObject({ status: "open", analysis: { pendingCost: 1, recovered: 0 } });
});

it("submits only later incidents after an uncertain charge, even when the card changed in flight", async () => {
  const f = fixture();
  await f.signal("one");
  await f.row("one", false);
  await f.row("answer", true);
  await f.signal("two");
  await f.row("two", false, { logicalCallId: "another" });
  f.state.afterSend = async () => {
    await f.signal("three");
    await f.row("three", false, { logicalCallId: "third" });
  };
  f.state.failure = "timeout";
  await f.run();
  f.state.failure = "";
  f.state.afterSend = async () => {};
  await f.run();
  expect(f.state.requests.map(r => JSON.parse(r.messages[1]!.content!)[0].count)).toEqual([2, 1]);
  expect(JSON.parse(f.state.requests[1]!.messages[1]!.content!)[0].recovered).toBe(0);
});

it("requeues untouched siblings after a stale preflight and debounces replicas", async () => {
  const f = fixture();
  await f.signal("a");
  const b = await f.signal("b", { category: "tool" });
  f.state.beforeSend = async () => { await f.signal("a2"); };
  await f.run();
  await f.run();
  expect(f.state.requests).toHaveLength(0);
  expect((await f.get(b.cardId)).analysis).toBeUndefined();
  f.state.advance();
  await f.run();
  expect(f.state.requests).toHaveLength(1);
  expect((await f.get(b.cardId)).analysis?.source).toBe("model");
});

it("does not mark filtered, interrupted, unpriced or legacy replies as proof of recovery", async () => {
  const f = fixture();
  const { cardId } = await f.signal("limit");
  await f.row("limit", false);
  await f.row("interrupted", true, { completeResponse: false });
  await f.row("unpriced", true, { usage: { usageMissing: true } });
  await f.run();
  expect(await f.get(cardId)).toMatchObject({ analysis: { source: "model", recovered: 0 } });
  expect(JSON.parse(f.state.requests[0]!.messages[1]!.content!)[0].unverified).toBe(1);
});

it("does not starve a card that keeps receiving incidents within the quiet period", async () => {
  const f = fixture();
  await f.signal("early", { category: "agent", at: Date.now() - 20 * 60_000 });
  await f.signal("latest", { category: "agent", at: Date.now() });
  await f.run();
  expect(f.state.requests).toHaveLength(1);
});

it.each([true, false])("observes only wholly unlabelled shadow failures, retaining failed receipts (all empty %s)", async allEmpty => {
  const f = fixture(["queue_receipts"]);
  const local = createTestCall({ scope: { ...call.scope, workspaceUid: uid } });
  for (const key of ["first", "second"]) {
    const labels = allEmpty || key === "first" ? [] : ["private-label"];
    await f.queue.enqueue({ key, topic: "knowledge.audit", payload: { shadow: { labels } }, dueAt: 1, priority: -40 }, local);
    const lease = await f.queue.claim({ holderId: "worker", ttlMs: 10_000 }, local);
    await f.queue.deadLetter({ leaseId: lease!.leaseId, fence: lease!.fence, reasonCode: "errors.audit_extraction_evidence_invalid" }, local);
  }
  for (let i = 0; i < 7; i++) f.state.advance();
  await f.run();
  await f.run();
  const list = await f.listIssues(scope, call, true);
  expect(list.items).toMatchObject([{ status: allEmpty ? "observing" : "open", count: 2,
    analysis: { recovered: 0, reason: allEmpty ? "unlabelled_shadow" : "queue_failed" } }]);
  expect((await f.queue.inspect!({ workspaceUid: uid }, local)).summary.dead).toBe(2);
  expect(JSON.stringify(list)).not.toContain("private-label");
  expect(f.state.requests).toHaveLength(0);
});

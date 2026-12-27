import { afterEach, expect, it } from "vitest";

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

function fixture() {
  let time = Date.now();
  const now = () => time;
  const db = createSqliteStorageBundle({ dbPath: ":memory:" });
  database.push(db);
  const store = db.stateStore;
  const diagnostics = configureDiagnostics({ stateStore: store, now });
  const observations = configureModelObservations({ store, now });
  const state = {
    advance() { time += 301_000; }, beforeSend: async () => {}, onRead: async () => {},
    allowed: true, cap: Infinity, reply: "", failure: "", requests: [] as ModelRequest[], afterSend: async () => {},
    confidence: 0.95, outcome: "monitor", saved: "", reads: [] as string[],
  };
  const cfg = parsePluginPlatformConfig(JSON.stringify({ plugin_platform: {
    schema_version: "1.0.0", defaults: { feedback: { classification_chain: "diagnose" } },
    host: { issue_diagnosis: { enabled: true } }, workspaces: { [uid]: {} },
  } }));
  const config = resolveWorkspacePlatformConfig(cfg, uid);
  const ledger = new BackgroundBudgetLedger(store, now, "issue_diagnosis_budget");
  const worker = () => configureIssueDiagnosis({
    now, store, diagnostics, observations, authorized: () => state.allowed, resolveConfig: () => config,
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
  return { ...diagnostics, signal, row, state, get, worker, store, config, ledger, run: () => worker().analyze(uid, call) };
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

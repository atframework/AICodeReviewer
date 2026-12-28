import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

import { expect, it, vi } from "vitest";

import { createLlmWikiJudge } from "@aicr/plugin-knowledge-llm-wiki";
import { createSdkError, ErrorCode, RetryClass, type Call, type WorkspaceId, type WorkspaceUid } from "@aicr/plugin-sdk";
import type { StateStore } from "@aicr/plugin-sdk/contracts/storage";
import { createTestCall, createTestScope } from "@aicr/plugin-sdk/testing";
import { createFilesystemBlobStore } from "@aicr/plugin-storage-filesystem";
import { createSqliteStorageBundle } from "@aicr/plugin-storage-sqlite";
import { BackgroundBudgetLedger, backgroundModelJobWindow, ModelCapacityLedger, parsePluginPlatformConfig, resolveBackgroundBudgetPolicy, resolveWorkspacePlatformConfig } from "@aicr/runtime";

import { configureModelBindings } from "../src/bootstrap/model-bindings.js";
import { configureBackgroundReplies } from "../src/workers/background-replies.js";
import { createBudgetedBackgroundModel } from "../src/workers/budgeted-model.js";

const workspaceUid = "project" as WorkspaceUid;
const settings = resolveWorkspacePlatformConfig(parsePluginPlatformConfig(JSON.stringify({ plugin_platform: {
  schema_version: "1.0.0", host: {}, defaults: { background_budget: { zero_review_extra_allowance_micros: 50000 } },
  workspaces: { project: {} },
} })), "project");
const request = { modelRef: "extract", purpose: "extract", messages: [{ role: "user" as const, content: "check" }], limits: { currency: "USD" } };

function fixture() {
  const root = resolve("build/tmp");
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, "background-replies-"));
  const dbPath = join(dir, "jobs.sqlite");
  const rootDir = join(dir, "private");
  let time = Date.UTC(2026, 2, 2, 12);
  const now = () => time;
  const call = () => createTestCall({ scope: createTestScope({ workspaceId: "project" as WorkspaceId, workspaceUid, deadlineMs: time + 60_000 }) });
  function open() {
    const db = createSqliteStorageBundle({ dbPath, now });
    const { blobStore, keyService } = createFilesystemBlobStore({ rootDir, now });
    const replies = configureBackgroundReplies({
      store: db.stateStore, blobs: blobStore, now, destroyScope: (scope) => keyService.revokeAndDestroyScopeKey(scope),
    });
    async function claim(holderId: string): Promise<Call> {
      const lease = await db.queue.claim({ holderId, ttlMs: 60_000 }, call());
      const { leaseId, fence, job } = lease!;
      return { ...call(), fence, queueLease: { holderId, leaseId, fence, jobId: job.jobId } };
    }
    return { ...db, blobStore, keyService, replies, claim };
  }
  return { open, call, now, rootDir, dbPath, advance(ms: number) { time += ms; }, remove() { rmSync(dir, { recursive: true, force: true }); } };
}

it("recognizes only the exact released comparison reservation after an interrupted dispatch checkpoint", async () => {
  const f = fixture();
  const server = f.open();
  const ledger = new BackgroundBudgetLedger(server.stateStore, f.now).forKnowledge("unlimited");
  const complete = vi.fn(async () => ({ requestId: "ok", content: "ok", toolCalls: [], finishReason: "stop" as const, usage: { costMicros: 0 } }));
  const create = () => createBudgetedBackgroundModel({
    stateStore: server.stateStore, workspaceUid, config: settings.background_budget, workspaceConfig: settings,
    now: f.now, purpose: "evaluation", budgetLedger: ledger, modelCapacity: new ModelCapacityLedger(server.stateStore, 12, f.now),
    modelPrice: () => ({ inputPerMTokMicros: 0, outputPerMTokMicros: 1_000_000, maxOutputTokens: 10000 }),
    modelProvider: { ...configureModelBindings(undefined).modelProvider, complete },
  });
  try {
    const at = f.now();
    const controller = new AbortController();
    const call = { ...f.call(), signal: controller.signal };
    const outgoing = { ...request, bindingRef: "extract" };
    await expect(create().completeComparison(outgoing, call, async () => {
      controller.abort(createSdkError(ErrorCode.LostLease, "errors.lease_lost"));
    })).rejects.toMatchObject({ code: ErrorCode.LostLease });
    expect(complete).not.toHaveBeenCalled();
    const resumed = create();
    expect(await resumed.comparisonNotSent(call.callId, at, f.call())).toBe(true);
    expect(await resumed.comparisonNotSent("missing", at, f.call())).toBe(false);
    expect(await resumed.comparisonNotSent(call.callId, at - 86_400_000, f.call())).toBe(false);
    const actual = { ...f.call(), callId: "settled" };
    await resumed.completeComparison(outgoing, actual, async () => {});
    expect(await resumed.comparisonNotSent(actual.callId, at, f.call())).toBe(false);
    expect(complete).toHaveBeenCalledTimes(1);
  } finally { await server.close(); f.remove(); }
});

it.each(["unlimited", "shared"] as const)("recovers a released %s comparison after the knowledge account changes", async mode => {
  const f = fixture();
  const server = f.open();
  const shared = new BackgroundBudgetLedger(server.stateStore, f.now);
  const complete = vi.fn(async () => ({ requestId: "ok", content: "ok", toolCalls: [], finishReason: "stop" as const, usage: { costMicros: 0 } }));
  const create = (budget_mode: typeof mode) => {
    const config = { ...settings, knowledge: { ...settings.knowledge, budget_mode } };
    return createBudgetedBackgroundModel({
      stateStore: server.stateStore, workspaceUid, config: settings.background_budget, workspaceConfig: config,
      now: f.now, purpose: "evaluation", budgetLedger: shared.forKnowledge(budget_mode),
      currentKnowledgeConfig: () => config, modelCapacity: new ModelCapacityLedger(server.stateStore, 12, f.now),
      modelPrice: () => ({ inputPerMTokMicros: 0, outputPerMTokMicros: 1_000_000, maxOutputTokens: 10000 }),
      modelProvider: { ...configureModelBindings(undefined).modelProvider, complete },
    });
  };
  try {
    await shared.recordFormalSettlement({ workspaceUid, physicalCallId: "formal", actualMicros: 1_000_000, currency: "USD" }, f.call());
    const other = mode === "shared" ? "unlimited" : "shared";
    const successor = create(other);
    const at = f.now();
    const controller = new AbortController();
    const call = { ...f.call(), signal: controller.signal };
    const probe = () => successor.comparisonNotSent(call.callId, at, f.call());
    const reservation = { workspaceUid, physicalCallId: "background-" + call.callId, purpose: "evaluation" as const,
      estimatedMicros: 1, policy: resolveBackgroundBudgetPolicy(settings.background_budget) };
    await expect(create(mode).completeComparison({ ...request, bindingRef: "extract" }, call, async () => {
      const { items } = await shared.forKnowledge(mode).listReservations(workspaceUid, "USD", f.call(),
        { physicalCallId: reservation.physicalCallId, offset: 0 });
      expect(items).toMatchObject([{ state: "reserved" }]);
      expect(await create(mode).comparisonNotSent(call.callId, at, f.call())).toBe(false);
      expect(await probe()).toBe(false);
      controller.abort(createSdkError(ErrorCode.LostLease, "errors.lease_lost"));
    })).rejects.toMatchObject({ code: ErrorCode.LostLease });
    expect(await probe()).toBe(true);
    // A second receipt for the same id makes the ownership ambiguous.
    expect(await shared.forKnowledge(other).reserveBackground(reservation, f.call())).toMatchObject({ reserved: true });
    expect(await probe()).toBe(false);
    expect(complete).not.toHaveBeenCalled();
  } finally { await server.close(); f.remove(); }
});

it.each(["before", "after"])("keeps the comparison ledger intact on an account switch %s dispatch", async phase => {
  const f = fixture();
  const server = f.open();
  const shared = new BackgroundBudgetLedger(server.stateStore, f.now);
  const separate = shared.forKnowledge("unlimited");
  const policy = resolveBackgroundBudgetPolicy(settings.background_budget);
  const changed = { ...settings, knowledge: { ...settings.knowledge, budget_mode: "shared" as const } };
  let current = settings;
  const complete = vi.fn(async () => {
    current = changed;
    return { requestId: "test", content: "ok", toolCalls: [], finishReason: "stop" as const, usage: { costMicros: 11 } };
  });
  try {
    const model = createBudgetedBackgroundModel({
      stateStore: server.stateStore, workspaceUid, config: settings.background_budget, workspaceConfig: settings,
      now: f.now, purpose: "evaluation", budgetLedger: separate, modelCapacity: new ModelCapacityLedger(server.stateStore, 12, f.now),
      currentKnowledgeConfig: () => current,
      async refreshConfig() { if (phase === "before") current = changed; },
      modelPrice: () => ({ inputPerMTokMicros: 0, outputPerMTokMicros: 1_000_000, maxOutputTokens: 10000 }),
      modelProvider: { ...configureModelBindings(undefined).modelProvider, complete },
    });
    const mark = vi.fn(async () => {
      const balance = await separate.getSnapshot(workspaceUid, policy, f.call());
      expect(balance.backgroundReservedMicros).toBeGreaterThan(0);
      expect(complete).not.toHaveBeenCalled();
    });
    const reply = model.completeComparison({ ...request, bindingRef: "extract" }, f.call(), mark);
    if (phase === "before") await expect(reply).rejects.toMatchObject({ messageKey: "errors.background_model_deferred" });
    else await expect(reply).resolves.toMatchObject({ content: "ok" });
    expect(complete).toHaveBeenCalledTimes(phase === "before" ? 0 : 1);
    expect(mark).toHaveBeenCalledTimes(phase === "before" ? 0 : 1);
    expect(await separate.getSnapshot(workspaceUid, policy, f.call())).toMatchObject({
      backgroundReservedMicros: 0, unknownCostCalls: 0, backgroundSettledMicros: phase === "before" ? 0 : 11,
    });
    expect(await shared.getSnapshot(workspaceUid, policy, f.call())).toMatchObject({ backgroundReservedMicros: 0, backgroundSettledMicros: 0 });
  } finally { await server.close(); f.remove(); }
});

it.each(["fits", "defer", "late admission"])("separates the job window from a slow model request and its correction (%s)", async (scenario) => {
  const f = fixture();
  const server = f.open();
  const ledger = new BackgroundBudgetLedger(server.stateStore, f.now);
  const sent: number[] = [];
  function job(): Call {
    const window = backgroundModelJobWindow(f.now());
    const base = f.call();
    return { ...base, ...window, scope: { ...base.scope, deadlineMs: window.deadlineMs, signal: window.signal } };
  }
  try {
    let late = scenario === "late admission";
    const model = createBudgetedBackgroundModel({
      stateStore: server.stateStore, workspaceUid, config: settings.background_budget, workspaceConfig: settings,
      now: f.now, purpose: "maintenance", operationKey: "pinned-window", backgroundReplies: server.replies,
      budgetLedger: ledger, modelCapacity: new ModelCapacityLedger(server.stateStore, 12, f.now),
      modelPrice: () => ({ inputPerMTokMicros: 0, outputPerMTokMicros: 1_000_000, maxOutputTokens: 10000 }),
      beforeSend() { if (late) { late = false; f.advance(321_000); } },
      modelProvider: { ...configureModelBindings(undefined).modelProvider, async complete(req, call) {
        expect(call.deadlineMs - f.now()).toBe(300_000);
        expect(call.scope.deadlineMs).toBe(call.deadlineMs);
        expect(call.scope.signal).toBe(call.signal);
        sent.push(req.messages.length);
        f.advance(sent.length === 1 ? 210_000 : 120_000);
        return { requestId: String(sent.length), toolCalls: [], content: sent.length === 1 ? "" : '{"decisions":[]}',
          finishReason: "stop", usage: { costMicros: 11 } };
      } },
    });
    const judge = createLlmWikiJudge({ provider: model, modelRef: "judge", scope: "s", purpose: "formal", patch: "a" });
    const run = (call: Call) => judge.evaluateDelta({ obligations: [], entries: [] }, call);
    const first = job();
    if (scenario === "defer") f.advance(111_000);
    if (scenario !== "fits") {
      await expect(run(first)).rejects.toThrow("background_model_deferred");
      expect(sent).toEqual(scenario === "defer" ? [2] : []);
      expect(await ledger.getSnapshot(workspaceUid, resolveBackgroundBudgetPolicy(settings.background_budget), job()))
        .toMatchObject({ backgroundReservedMicros: 0, unknownCostCalls: 0 });
    }
    await expect(run(scenario === "fits" ? first : job())).resolves.toEqual([]);
    const replay = job();
    f.advance(325_000);
    await expect(run(replay)).resolves.toEqual([]);
    expect(sent).toEqual([2, 3]);
    expect(await ledger.getSnapshot(workspaceUid, resolveBackgroundBudgetPolicy(settings.background_budget), job()))
      .toMatchObject({ backgroundReservedMicros: 0, unknownCostCalls: 0, backgroundSettledMicros: 22 });
  } finally {
    await server.close();
    f.remove();
  }
});

it.each([false, true])("records only real sends if the window closes while saving an assignment (prior send %s)", async (prior) => {
  const f = fixture();
  const server = f.open();
  const store = server.stateStore;
  const ledger = new BackgroundBudgetLedger(store, f.now);
  const sample = { dimension: "review_routing" as const, role: "routing", sampleId: "pinned" };
  const workspaceConfig = { ...settings,
    review_routing: { ...settings.review_routing, eval_candidates: [{ id: "candidate", weight: 1, chain: "route" }] },
    resolvedChains: { ...settings.resolvedChains, route: { requestedChain: "route", primary: "extract", fallbacks: [], maxAttempts: 3, candidates: [{ binding: "extract" }] } },
  };
  let sends = 0;
  let late = false;
  const stateStore: StateStore = { ...store, async commit(change, call) {
    const receipt = await store.commit(change, call);
    if (late && change.mutations.some((m) => m.collection === "chain_evaluation" && (m.value as { sent?: boolean }).sent)) {
      f.advance(2);
    }
    return receipt;
  } };
  try {
    await ledger.recordFormalSettlement({ workspaceUid, physicalCallId: "formal", actualMicros: 1_000_000, currency: "USD" }, f.call());
    const model = createBudgetedBackgroundModel({
      stateStore, workspaceUid, config: settings.background_budget, workspaceConfig, sample,
      now: f.now, purpose: "evaluation", backgroundReplies: server.replies,
      budgetLedger: ledger, modelCapacity: new ModelCapacityLedger(store, 12, f.now),
      modelPrice: () => ({ inputPerMTokMicros: 0, outputPerMTokMicros: 1_000_000, maxOutputTokens: 100 }),
      beforeSend() { if (late) f.advance(319_999); },
      modelProvider: { ...configureModelBindings(undefined).modelProvider, async complete() {
        sends++;
        return { requestId: "r", toolCalls: [], content: "{}", finishReason: "stop", usage: { costMicros: 11 } };
      } },
    });
    if (prior) await model.complete({ ...request, purpose: "prior" }, f.call());
    late = true;
    const base = f.call();
    const window = backgroundModelJobWindow(f.now());
    await expect(model.complete(request, { ...base, ...window, scope: { ...base.scope,
      deadlineMs: window.deadlineMs, signal: window.signal } })).rejects.toThrow("background_model_deferred");
    const [assignment] = (await store.scan({ collection: "chain_evaluation" }, f.call())).items;
    expect(assignment?.value).toMatchObject({ admitted: true, sent: prior, deferred: true });
    expect(sends).toBe(Number(prior));
    expect(await ledger.getSnapshot(workspaceUid, resolveBackgroundBudgetPolicy(settings.background_budget), f.call()))
      .toMatchObject({ backgroundReservedMicros: 0, unknownCostCalls: 0, backgroundSettledMicros: prior ? 11 : 0 });
  } finally {
    await server.close();
    f.remove();
  }
});

it("does not resolve an alias against a catalog swapped during the last lease check", async () => {
  const f = fixture();
  const server = f.open();
  const store = server.stateStore;
  let revision = "first";
  let armed = false;
  let sends = 0;
  const stateStore: StateStore = { ...store, async commit(change, call) {
    const receipt = await store.commit(change, call);
    if (armed && !change.mutations.length) revision = "next";
    return receipt;
  } };
  const ledger = new BackgroundBudgetLedger(store, f.now);
  try {
    const model = createBudgetedBackgroundModel({
      stateStore, workspaceUid, config: settings.background_budget, workspaceConfig: settings, purpose: "maintenance",
      now: f.now, backgroundReplies: server.replies, modelCapacity: new ModelCapacityLedger(store, 12, f.now),
      budgetLedger: ledger, bindingRevision: () => revision,
      modelPrice: () => ({ inputPerMTokMicros: 10, outputPerMTokMicros: 20, maxOutputTokens: 300 }),
      beforeSend() { expect(revision).toBe("first"); armed = true; },
      modelProvider: { ...configureModelBindings(undefined).modelProvider, async complete() {
        sends++;
        throw Error("unexpected dispatch");
      } },
    });
    await expect(model.complete(request, f.call())).rejects.toThrow("review_model_bindings_changed");
    expect(revision).toBe("next");
    expect(sends).toBe(0);
    expect(await ledger.getSnapshot(workspaceUid, resolveBackgroundBudgetPolicy(settings.background_budget), f.call(),
      new Date(f.now()).toISOString().slice(0, 10))).toMatchObject({ backgroundReservedMicros: 0, backgroundSettledMicros: 0 });
  } finally {
    await server.close();
    f.remove();
  }
});

it.each(["sending", "settled"])("reopens a %s standalone reply on a fresh lease, without a second send or charge", async (phase) => {
  const f = fixture();
  let server = f.open();
  let sends = 0;
  let authorized = true;
  const hooks: string[] = [];
  function model(interrupt: boolean) {
    const store = server.stateStore;
    const stateStore: StateStore = {
      ...store,
      async commit(change, call) {
        if (interrupt && change.mutations.some((item) => item.collection === "background_model_retry" &&
            (item.value as { status?: string })?.status === "settled")) throw new Error("crash before dispatch commit");
        return store.commit(change, call);
      },
    };
    return createBudgetedBackgroundModel({
      stateStore, workspaceUid, config: settings.background_budget, workspaceConfig: settings, purpose: "maintenance",
      now: f.now, backgroundReplies: server.replies, modelCapacity: new ModelCapacityLedger(store, 12, f.now),
      budgetLedger: new BackgroundBudgetLedger(store, f.now),
      modelPrice: () => ({ inputPerMTokMicros: 10, outputPerMTokMicros: 20, maxOutputTokens: 300 }),
      async refreshConfig() { hooks.push("refresh"); },
      beforeSend() { hooks.push("authorize"); if (!authorized) throw new Error("revoked"); },
      modelProvider: { ...configureModelBindings(undefined).modelProvider, async complete() {
        sends++;
        return { requestId: "id", content: "private-result", toolCalls: [], finishReason: "stop", usage: { costMicros: 7 },
          toolContinuation: () => ({ reasoningContent: "private-protocol" }) };
      } },
    });
  }
  try {
    await server.queue.enqueue({ topic: "extract", key: "unit-1", dueAt: f.now(), payload: {} }, f.call());
    const first = await server.claim("before");
    const initial = model(phase === "sending").complete(request, first);
    if (phase === "sending") await expect(initial).rejects.toThrow("crash before dispatch commit");
    else await expect(initial).resolves.toMatchObject({ content: "private-result" });
    await server.close();
    expect(readFileSync(f.dbPath).toString("utf8")).not.toMatch(/private-result|private-protocol/u);
    f.advance(61_000);
    server = f.open();
    const second = await server.claim("after");
    expect(second.operationId).not.toBe(first.operationId);
    expect(second.fence).toBeGreaterThan(first.fence);
    expect(second.queueLease!.jobId).toBe(first.queueLease!.jobId);
    const mismatched = { ...second, scope: { ...second.scope, workspaceUid: "other" as WorkspaceUid } };
    await expect(model(false).complete(request, mismatched)).rejects.toThrow(/denied/u);
    authorized = false;
    await expect(model(false).complete(request, second)).rejects.toThrow("revoked");
    authorized = true;
    const replay = await model(false).complete(request, second);
    expect(replay.content).toBe("private-result");
    expect(replay.toolContinuation?.()).toEqual({ reasoningContent: "private-protocol" });
    expect(JSON.stringify(replay)).not.toContain("private-protocol");
    expect(hooks).toEqual(["refresh", "authorize", "refresh", "authorize", "refresh", "authorize"]);
    expect(sends).toBe(1);
    const ledger = new BackgroundBudgetLedger(server.stateStore, f.now);
    const totals = await ledger.getSnapshot(workspaceUid, resolveBackgroundBudgetPolicy(settings.background_budget), second);
    expect(totals).toMatchObject({ backgroundSettledMicros: 7, backgroundReservedMicros: 0 });
  } finally {
    await server.close();
    f.remove();
  }
});

it("rejects an encrypted blob pointer substituted from a different job", async () => {
  const f = fixture();
  const server = f.open();
  try {
    const owned = server.replies.forCall(workspaceUid, "logical");
    const collection = "background_model_reply";
    const pointers = async () => (await server.stateStore.scan({ collection }, f.call())).items;
    await owned.saveReply("send", "private-result", f.call());
    const first = (await pointers())[0]!;
    await server.replies.forCall(workspaceUid, "other").saveReply("send", "different", f.call());
    const second = (await pointers()).find((entry) => entry.key !== first.key)!;
    await server.stateStore.commit({
      preconditions: [{ collection, key: first.key, expectedVersion: first.version }],
      mutations: [{ collection, key: first.key, op: "put", value: second.value }],
    }, f.call());
    await expect(owned.readReply("send", f.call())).rejects.toThrow(/checkpoint_binding_changed/u);
  } finally {
    await server.close();
    f.remove();
  }
});

it("keeps a maintenance part bound to its first request when takeover observes a changed wiki", async () => {
  const f = fixture();
  const server = f.open();
  const ledger = new BackgroundBudgetLedger(server.stateStore, f.now);
  let part = 0;
  let sends = 0;
  const first = new AbortController();
  try {
    const model = createBudgetedBackgroundModel({
      stateStore: server.stateStore, workspaceUid, config: settings.background_budget, workspaceConfig: settings,
      purpose: "maintenance", now: f.now, operationKey: "takeover", maintenancePart: () => ({ deltaKey: "delta", index: part }),
      backgroundReplies: server.replies, budgetLedger: ledger, modelCapacity: new ModelCapacityLedger(server.stateStore, 12, f.now),
      modelPrice: () => ({ inputPerMTokMicros: 0, outputPerMTokMicros: 1_000_000, maxOutputTokens: 1000 }),
      modelProvider: { ...configureModelBindings(undefined).modelProvider, async complete() {
        if (++sends === 1) {
          first.abort(createSdkError(ErrorCode.LostLease, "errors.queue_stale_lease"));
          throw first.signal.reason;
        }
        return { requestId: "second", content: "{}", toolCalls: [], finishReason: "stop", usage: { costMicros: 11 } };
      } },
    });
    const run = (version: number, call: Call) => model.complete({ ...request, purpose: "knowledge_maintenance",
      messages: [{ role: "user", content: JSON.stringify({ entries: [{ version }] }) }] }, call);
    const base = f.call();
    await expect(run(1, { ...base, signal: first.signal, scope: { ...base.scope, signal: first.signal } })).rejects.toThrow();
    f.advance(360_000);
    await expect(run(2, f.call())).rejects.toThrow("checkpoint_binding_changed");
    await expect(run(1, f.call())).rejects.toThrow("cost_unconfirmed");
    expect(sends).toBe(1);
    part++;
    await expect(run(2, f.call())).resolves.toMatchObject({ requestId: "second" });
    expect(sends).toBe(2);
    expect(await ledger.getSnapshot(workspaceUid, resolveBackgroundBudgetPolicy(settings.background_budget), f.call()))
      .toMatchObject({ unknownCostCalls: 1, backgroundSettledMicros: 11 });
  } finally {
    await server.close();
    f.remove();
  }
});

it.each([
  [429, "rate_limit", false],
  [400, "invalid_request", false],
  [503, "model_unavailable", true],
  [408, "timeout", true],
] as const)("keeps only uncertain costs reserved on HTTP %i (%s)", async (status, reasonCode, pending) => {
  const f = fixture();
  const server = f.open();
  const ledger = new BackgroundBudgetLedger(server.stateStore, f.now);
  try {
    const model = createBudgetedBackgroundModel({
      stateStore: server.stateStore, workspaceUid, config: settings.background_budget, workspaceConfig: settings,
      purpose: "maintenance", now: f.now, operationKey: "cost", backgroundReplies: server.replies,
      modelCapacity: new ModelCapacityLedger(server.stateStore, 12, f.now), budgetLedger: ledger,
      modelPrice: () => ({ inputPerMTokMicros: 0, outputPerMTokMicros: 1_000_000, maxOutputTokens: 10000 }),
      modelProvider: { ...configureModelBindings(undefined).modelProvider, async complete() {
        throw createSdkError(status === 429 ? ErrorCode.RateLimited : ErrorCode.TransportError, "errors.rejected",
          { args: { status, reasonCode }, retryClass: RetryClass.Permanent });
      } },
    });
    await expect(model.complete(request, f.call())).rejects.toThrow(pending ? /cost_unconfirmed/u : /rejected/u);
    const budget = await ledger.getSnapshot(workspaceUid, resolveBackgroundBudgetPolicy(settings.background_budget), f.call());
    expect(budget).toMatchObject({ unknownCostCalls: Number(pending), backgroundSettledMicros: 0 });
    expect(budget.backgroundReservedMicros > 0).toBe(pending);
  } finally {
    await server.close();
    f.remove();
  }
});

it.each(["charged", "disconnected", "recovered"])("limits retries to receipt settlement after a possible send (%s)", async (scenario) => {
  const f = fixture();
  const server = f.open();
  const ledger = new BackgroundBudgetLedger(server.stateStore, f.now);
  try {
    const failure = createSdkError(ErrorCode.TransportError, "errors.temporary_store_failure", { retryClass: RetryClass.Transient });
    const settlement = vi.spyOn(ledger, "settleBackground").mockRejectedValueOnce(failure);
    if (scenario !== "recovered") settlement.mockRejectedValue(failure);
    let sends = 0;
    const model = createBudgetedBackgroundModel({
      stateStore: server.stateStore, workspaceUid, config: settings.background_budget, workspaceConfig: settings,
      purpose: "maintenance", now: f.now, operationKey: "settle", backgroundReplies: server.replies,
      modelCapacity: new ModelCapacityLedger(server.stateStore, 12, f.now), budgetLedger: ledger,
      modelPrice: () => ({ inputPerMTokMicros: 0, outputPerMTokMicros: 1_000_000, maxOutputTokens: 10000 }),
      modelProvider: { ...configureModelBindings(undefined).modelProvider, async complete() {
        sends++;
        if (scenario === "disconnected") throw failure;
        return { requestId: "settle", content: "done", toolCalls: [], finishReason: "stop", usage: { costMicros: 11 } };
      } },
    });
    for (let i = 0; i < 2; i++) {
      const outcome = model.complete(request, f.call());
      if (scenario === "recovered") await expect(outcome).resolves.toMatchObject({ content: "done" });
      else await expect(outcome).rejects.toThrow("cost_unconfirmed");
    }
    expect(sends).toBe(1);
    expect(settlement).toHaveBeenCalledTimes(2);
    expect(settlement.mock.calls[0]![1].deadlineMs).toBe(f.now() + 10_000);
    expect(settlement.mock.calls[0]![0]).toEqual(settlement.mock.calls[1]![0]);
  } finally {
    await server.close();
    f.remove();
  }
});

it.each(["repaired", "invalid", "unpriced", "too-small", "lost-commit", "disconnect"])("K02 keeps receipts across five processing attempts (%s)", async (scenario) => {
  const f = fixture();
  const server = f.open();
  const sent: number[] = [];
  try {
    const ledger = new BackgroundBudgetLedger(server.stateStore, f.now);
    const model = createBudgetedBackgroundModel({
      stateStore: server.stateStore, workspaceUid, config: settings.background_budget, workspaceConfig: settings,
      purpose: "maintenance", now: f.now, operationKey: "pinned-operation",
      backgroundReplies: {
        ...server.replies,
        forCall(uid, logical) {
          const owned = server.replies.forCall(uid, logical);
          return { ...owned, async saveReply(key, body, call) {
            if (scenario === "lost-commit" && sent.length === 2) throw new Error("before receipt commit");
            await owned.saveReply(key, body, call);
          } };
        },
      },
      modelCapacity: new ModelCapacityLedger(server.stateStore, 12, f.now), budgetLedger: ledger,
      modelPrice: () => ({ inputPerMTokMicros: 0, outputPerMTokMicros: 1_000_000, maxOutputTokens: scenario === "too-small" ? 20 : 10000 }),
      modelProvider: { ...configureModelBindings(undefined).modelProvider, async complete(req) {
        sent.push(req.messages.length);
        expect(req.limits.maxTokens).toBe(10000);
        if (scenario === "disconnect") throw createSdkError(ErrorCode.TransportError, "errors.provider_disconnect", {
          retryClass: RetryClass.Transient,
        });
        const ok = scenario === "repaired" && sent.length === 2;
        return { requestId: String(sent.length), content: ok ? '{"decisions":[]}' : "", toolCalls: [],
          finishReason: ok ? "stop" : "length", usage: scenario === "unpriced" ? { usageMissing: true } : { costMicros: 11 } };
      } },
    });
    const judge = createLlmWikiJudge({ provider: model, modelRef: "judge", scope: "s", purpose: "formal", patch: "a" });
    for (let index = 0; index < 5; index++) {
      const outcome = judge.evaluateDelta({ obligations: [], entries: [] }, f.call());
      if (scenario === "repaired") expect(await outcome).toEqual([]);
      else if (scenario === "disconnect") await expect(outcome).rejects.toThrow(/cost_unconfirmed/u);
      else if (scenario === "lost-commit") await expect(outcome).rejects.toThrow(index ? /cost_unconfirmed/u : /before receipt commit/u);
      else await expect(outcome).rejects.toThrow();
    }
    const budget = await ledger.getSnapshot(workspaceUid, resolveBackgroundBudgetPolicy(settings.background_budget), f.call());
    if (scenario === "too-small") {
      expect(sent).toEqual([]);
      expect(budget.backgroundReservedMicros).toBe(0);
    } else if (scenario === "unpriced" || scenario === "disconnect") {
      expect(sent).toEqual([2]);
      expect(budget.unknownCostCalls).toBe(1);
    } else {
      expect(sent).toEqual([2, 3]);
      expect(budget.backgroundSettledMicros).toBe(22);
      expect(budget.backgroundReservedMicros).toBe(0);
      expect((await server.stateStore.scan({ collection: "background_model_reply" }, f.call())).items).toHaveLength(scenario === "lost-commit" ? 1 : 2);
    }
  } finally {
    await server.close();
    f.remove();
  }
});

it("isolates workspace and decision scopes and expires both encrypted bodies and their keys", async () => {
  const f = fixture();
  const server = f.open();
  try {
    const owned = server.replies.forCall(workspaceUid, "logical");
    await owned.saveReply("send", "private-result", f.call());
    const other = createTestCall();
    await expect(owned.readReply("send", other)).rejects.toThrow(/denied/u);
    await expect(server.replies.forCall("ws-test" as WorkspaceUid, "logical").readReply("send", other)).resolves.toBeUndefined();
    await expect(server.replies.forCall(workspaceUid, "different").readReply("send", f.call())).resolves.toBeUndefined();
    const pointers = () => server.stateStore.scan<{ version: string }>({ collection: "background_model_reply" }, f.call());
    const { version } = (await pointers()).items[0]!.value;
    const { scope } = (await server.blobStore.head(version, f.call()))!;
    expect(readFileSync(join(f.rootDir, "objects", version, "body.enc")).toString("utf8")).not.toContain("private-result");
    await server.replies.sweep(f.call());
    expect(await owned.readReply("send", f.call())).toBe("private-result");
    f.advance(7 * 86_400_000);
    await expect(owned.readReply("send", f.call())).rejects.toThrow(/expired/u);
    await server.blobStore.sweep(f.now(), f.call());
    await server.replies.sweep(f.call());
    expect((await pointers()).items).toHaveLength(0);
    expect(await server.blobStore.head(version, f.call())).toBeNull();
    expect(server.keyService.listDeletions()).toContainEqual(expect.objectContaining({ kind: "scope_revoke", target: scope }));
  } finally {
    await server.close();
    f.remove();
  }
});

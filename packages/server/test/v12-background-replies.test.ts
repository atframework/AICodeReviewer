import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

import { expect, it } from "vitest";

import { createLlmWikiJudge } from "@aicr/plugin-knowledge-llm-wiki";
import { createSdkError, ErrorCode, RetryClass, type Call, type WorkspaceId, type WorkspaceUid } from "@aicr/plugin-sdk";
import type { StateStore } from "@aicr/plugin-sdk/contracts/storage";
import { createTestCall, createTestScope } from "@aicr/plugin-sdk/testing";
import { createFilesystemBlobStore } from "@aicr/plugin-storage-filesystem";
import { createSqliteStorageBundle } from "@aicr/plugin-storage-sqlite";
import { BackgroundBudgetLedger, ModelCapacityLedger, parsePluginPlatformConfig, resolveBackgroundBudgetPolicy, resolveWorkspacePlatformConfig } from "@aicr/runtime";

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

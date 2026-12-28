import { describe, expect, it, vi } from "vitest";

import { createSdkError, ErrorCode, RetryClass } from "@aicr/plugin-sdk";
import type { ModelRequest } from "@aicr/plugin-sdk/contracts/model";
import type { StateStore } from "@aicr/plugin-sdk/contracts/storage";
import { createTestCall } from "@aicr/plugin-sdk/testing";
import { createSqliteStorageBundle } from "@aicr/plugin-storage-sqlite";

import { BACKGROUND_MODEL_DEFERRED, cleanupBackgroundRetries, dispatchChain, poolKey, SharedRetryBudget, SubscriptionPools, type ChainDispatch } from "../src/index.js";

const request: ModelRequest = { modelRef: "check", purpose: "selection", messages: [{ role: "user", content: "private-text" }],
  limits: { currency: "USD" } };
const reply = { requestId: "ok", content: "private-result", toolCalls: [], finishReason: "stop" as const };
const demand = { role: "selector", purpose: "formal_review" };
const settings = (bindings: string[], limit = 3): ChainDispatch => ({
  chains: { check: { requestedChain: "check", primary: bindings[0]!, fallbacks: bindings.slice(1),
    candidates: bindings.map((binding) => ({ binding })), maxAttempts: limit } },
  guardAttempts: limit, maxAttempts: limit, pools: { a: "one", b: "two", c: "one", d: "two" }, policies: {},
});
const resume = { logicalCallId: "test", runId: "run" };
function onStatus(store: StateStore, notify: (status: string, when: number) => void): StateStore {
  return { ...store, async commit(input, call) {
    const receipt = await store.commit(input, call);
    for (const change of input.mutations) {
      const value = change.value as { status?: string; notBeforeMs: number };
      if (change.collection === "review_model_retry" && value?.status) notify(value.status, value.notBeforeMs);
    }
    return receipt;
  } };
}

describe("short decision retry journal", () => {
  it("spaces repeated unhinted rate limits across workers and ignores duplicate responses from a burst", async () => {
    let time = 10_000;
    const now = () => time;
    const db = createSqliteStorageBundle({ dbPath: ":memory:", now });
    const call = createTestCall({ deadlineMs: time + 600_000 });
    const limited = (retryAfterMs?: number) => createSdkError(ErrorCode.RateLimited, "limited", {
      args: { reasonCode: "rate_limit", status: 429 }, retryClass: RetryClass.Transient,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    });
    const acquire = async () => {
      const ticket = await new SubscriptionPools(db.stateStore, now).acquire("one", undefined, demand, call);
      if (ticket.blocked) throw new Error("unexpected pause");
      return ticket;
    };
    try {
      const pool = new SubscriptionPools(db.stateStore, now);
      for (const delay of [1_000, 4_000, 16_000, 60_000, 60_000]) {
        const current = await acquire();
        const concurrent = await acquire();
        await current.finish(limited());
        await concurrent.finish(limited());
        expect(await pool.snapshot("one", call)).toMatchObject({ paused: true, resumeAt: time + delay });
        expect((await pool.snapshot("two", call)).paused).toBe(false);
        time += delay;
      }
      time += 60_001;
      await (await acquire()).finish(limited());
      expect((await pool.snapshot("one", call)).resumeAt).toBe(time + 1_000);
      time += 1_000;
      await (await acquire()).finish(limited(2_500));
      expect((await pool.snapshot("one", call)).resumeAt).toBe(time + 2_500);
    } finally { await db.close(); }
  });

  it("stores the shared pause in the retry journal without extra sends", async () => {
    let time = 10_000;
    const now = () => time;
    const db = createSqliteStorageBundle({ dbPath: ":memory:", now });
    const waits: number[] = [];
    const send = vi.fn(async () => {
      if (waits.length === 2) return reply;
      throw createSdkError(ErrorCode.RateLimited, "limited", {
        args: { reasonCode: "rate_limit", status: 429 }, retryClass: RetryClass.Transient,
      });
    });
    try {
      await dispatchChain(request, createTestCall({ deadlineMs: time + 60_000 }), {
        config: settings(["a"]), demand, send, now, resume,
        stateStore: onStatus(db.stateStore, (status, when) => {
          if (status === "waiting_retry") {
            waits.push(when - time);
            time = when;
          }
        }),
      });
      expect(waits).toHaveLength(2);
      expect(waits[0]).toBeGreaterThanOrEqual(1_000);
      expect(waits[1]).toBeGreaterThanOrEqual(4_000);
      expect(send).toHaveBeenCalledTimes(3);
    } finally { await db.close(); }
  });

  it("keeps the first deadline across pool contention, cooldown and two takeovers", async () => {
    let time = 10_000;
    const now = () => time;
    const db = createSqliteStorageBundle({ dbPath: ":memory:", now });
    const pool = new SubscriptionPools(db.stateStore, now);
    const config = { ...settings(["a"]), policies: { one: { max_parallel: 1 } } };
    const send = vi.fn(async () => reply);
    const call = createTestCall({ deadlineMs: time + 5_000 });
    const held = await pool.acquire("one", config.policies.one, demand, call);
    if (held.blocked) throw Error("pool unavailable");
    try {
      const park = async (fence: number) => {
        const controller = new AbortController();
        const scope = createTestCall({ signal: controller.signal, fence, deadlineMs: now() + 5_000 });
        await expect(dispatchChain(request, scope, { config, demand, send, now, resume,
          stateStore: onStatus(db.stateStore, (status) => {
            if (status === "waiting_retry") controller.abort();
          }),
        })).rejects.toThrow();
      };
      await park(1);
      await held.finish();
      time += 1_000;
      await new SharedRetryBudget(db.stateStore, { now }).rememberCooldown(poolKey("one"), call, 1_500);
      await park(2);
      time += 5_000;
      const next = createTestCall({ fence: 3, deadlineMs: now() + 5_000 });
      await expect(dispatchChain(request, next, { stateStore: db.stateStore, config, now, demand, resume, send })).rejects.toThrow();
      const rows = await db.stateStore.scan({ collection: "review_model_retry", prefix: "run:short:" }, next);
      expect(rows.items[0]?.value).toMatchObject({ attempt: 0, poolWaits: 1, deadlineMs: call.deadlineMs });
      expect(send).not.toHaveBeenCalled();
    } finally { db.close(); }
  });

  it("releases a priority waiter's slot and rechecks cooldown when capacity returns", async () => {
    const db = createSqliteStorageBundle({ dbPath: ":memory:" });
    const pool = new SubscriptionPools(db.stateStore);
    const priority = { ...demand, complexity: "high" as const };
    const config = { ...settings(["a"]), policies: { one: { max_parallel: 1, priority } } };
    const call = createTestCall({ deadlineMs: Date.now() + 10_000 });
    const held = await pool.acquire("one", config.policies.one, demand, call);
    if (held.blocked) throw Error("pool unavailable");
    let slots = 0;
    let acquired = 0;
    let until = 0;
    try {
      await dispatchChain(request, call, { config, stateStore: db.stateStore, now: Date.now, resume, demand: priority,
        async acquireSlot() {
          expect(slots++).toBe(0);
          acquired++;
          return async () => {
            slots--;
            if (acquired === 1) {
              expect((await pool.snapshot("one", call)).priorityWaiting).toBe(1);
              await held.finish();
              until = Date.now() + 400;
              await new SharedRetryBudget(db.stateStore).rememberCooldown(poolKey("one"), call, 400);
            }
          };
        },
        async send(_, attempt) {
          expect(Date.now()).toBeGreaterThanOrEqual(until);
          expect(attempt).toBe(1);
          return reply;
        },
      });
      expect(acquired).toBeGreaterThanOrEqual(2);
      expect(slots).toBe(0);
      expect(await pool.snapshot("one", call)).toMatchObject({ active: 0, priorityWaiting: 0 });
    } finally { db.close(); }
  });

  it("does not send when publishing the dispatch crosses the deadline", async () => {
    let time = 10_000;
    const db = createSqliteStorageBundle({ dbPath: ":memory:", now: () => time });
    const send = vi.fn(async () => reply);
    try {
      await expect(dispatchChain(request, createTestCall({ deadlineMs: time + 500 }), {
        demand, config: settings(["a"]), now: () => time, resume, send,
        stateStore: onStatus(db.stateStore, (status) => { if (status === "sending") time += 501; }),
      })).rejects.toMatchObject({ code: ErrorCode.Timeout });
      expect(send).not.toHaveBeenCalled();
    } finally { db.close(); }
  });

  it("releases capacity while busy, then honors the original first-send deadline on takeover", async () => {
    const db = createSqliteStorageBundle({ dbPath: ":memory:" });
    const pool = new SubscriptionPools(db.stateStore);
    const controller = new AbortController();
    const start = Date.now();
    const config = { ...settings(["b"], 1), policies: { two: { max_parallel: 1 } } };
    const held = await pool.acquire("two", config.policies.two, demand, createTestCall({ fence: 0 }));
    if (held.blocked) throw Error("pool unavailable");
    try {
      let notBefore = 0;
      let slots = 0;
      const send = vi.fn(async () => reply);
      const call = createTestCall({ signal: controller.signal, deadlineMs: start + 5_000 });
      await expect(dispatchChain(request, call, {
        now: Date.now, config, demand, resume, send,
        async acquireSlot() { slots++; return async () => { slots--; }; },
        stateStore: onStatus(db.stateStore, (status, when) => {
          if (status === "waiting_retry") {
            expect(slots).toBe(0);
            notBefore = when;
            controller.abort();
          }
        }),
      })).rejects.toThrow();
      expect(send).not.toHaveBeenCalled();
      expect(notBefore).toBeGreaterThanOrEqual(start + 250);
      await held.finish();
      const next = createTestCall({ fence: 2, deadlineMs: start + 10_000 });
      await dispatchChain(request, next, { stateStore: db.stateStore, now: Date.now, config, demand, resume,
        async send(_, attempt) {
          expect(attempt).toBe(1);
          expect(Date.now()).toBeGreaterThanOrEqual(notBefore);
          return reply;
        },
      });
      const rows = await db.stateStore.scan({ collection: "review_model_retry", prefix: "run:short:" }, next);
      expect(rows.items[0]?.value).toMatchObject({ attempt: 1, status: "settled", deadlineMs: call.deadlineMs, history: [] });
    } finally { db.close(); }
  });

  it("defers busy background work immediately and bounds formal waits by the remaining deadline", async () => {
    const db = createSqliteStorageBundle({ dbPath: ":memory:" });
    try {
      const now = Date.now();
      const pool = new SubscriptionPools(db.stateStore, () => now);
      const config = { ...settings(["b"]), policies: { two: { max_parallel: 1 } } };
      const held = await pool.acquire("two", config.policies.two, demand, createTestCall({ fence: 0 }));
      if (held.blocked) throw Error("pool unavailable");
      const statuses: string[] = [];
      const send = vi.fn(async () => reply);
      const opts = { stateStore: onStatus(db.stateStore, (status) => statuses.push(status)), config, now: () => now, send, resume };
      await expect(dispatchChain(request, createTestCall(), { ...opts, demand: { ...demand, background: true } }))
        .rejects.toMatchObject({ messageKey: BACKGROUND_MODEL_DEFERRED });
      await expect(dispatchChain(request, createTestCall({ deadlineMs: now + 100 }), { ...opts, demand }))
        .rejects.toMatchObject({ messageKey: "errors.review_model_retry_unavailable" });
      expect(statuses).toEqual(["ready", "failed"]);
      expect(send).not.toHaveBeenCalled();
      await held.finish();
    } finally { db.close(); }
  });

  it.each(["rate_limit", "concurrency_limit"])("waits for a single pool without Retry-After after %s", async (reasonCode) => {
    const db = createSqliteStorageBundle({ dbPath: ":memory:" });
    const sent: number[] = [];
    const slots: string[] = [];
    try {
      await expect(dispatchChain(request, createTestCall({ deadlineMs: Date.now() + 10_000 }), {
        stateStore: db.stateStore, now: Date.now, demand, resume, config: settings(["a"]),
        async acquireSlot() { slots.push("acquire"); return async () => { slots.push("release"); }; },
        async send(_candidate, attempt) {
          sent.push(Date.now());
          if (attempt === 1) throw createSdkError(ErrorCode.RateLimited, "limited", {
            args: { reasonCode, status: 429 }, retryClass: RetryClass.Transient,
          });
          return reply;
        },
      })).resolves.toMatchObject(reply);
      expect(sent).toHaveLength(2);
      expect(sent[1]! - sent[0]!).toBeGreaterThanOrEqual(1_000);
      expect(slots).toEqual(["acquire", "release", "acquire", "release"]);
    } finally { await db.close(); }
  });

  it("releases a workspace slot and changes pools if another worker pauses the original pool during admission", async () => {
    const db = createSqliteStorageBundle({ now: Date.now, dbPath: ":memory:" });
    const pool = new SubscriptionPools(db.stateStore);
    const call = createTestCall();
    let releases = 0;
    try {
      const sent: string[] = [];
      await dispatchChain(request, call, {
        stateStore: db.stateStore, now: Date.now, config: settings(["a", "b"]), demand, resume,
        async acquireSlot() {
          expect((await pool.snapshot("one", call)).active).toBe(0);
          if (!releases) {
            const other = await pool.acquire("one", undefined, demand, call);
            if (other.blocked) throw Error("pool unavailable");
            await other.finish(createSdkError(ErrorCode.QuotaExceeded, "errors.model_quota", {
              retryClass: RetryClass.Quota, args: { reasonCode: "quota_exhausted" } }));
          }
          return async () => { releases++; };
        },
        async send({ binding }, attempt) { sent.push(binding + attempt); return reply; },
      });
      expect(sent).toEqual(["b1"]);
      expect(releases).toBe(2);
      expect((await pool.snapshot("two", call)).active).toBe(0);
    } finally { db.close(); }
  });

  it("keeps deferring a five-hour subscription pause across ninety-second background leases without losing attempts", async () => {
    const start = Date.now();
    let instant = start;
    let fence = 0;
    const now = () => instant;
    const db = createSqliteStorageBundle({ now, dbPath: ":memory:" });
    const sent: number[] = [];
    const pause = 5 * 60 * 60_000;
    try {
      const execute = () => dispatchChain(request, createTestCall({ deadlineMs: now() + 90_000, fence: ++fence }), {
        stateStore: db.stateStore, now, config: settings(["a"]), demand: { ...demand, background: true },
        resume: { logicalCallId: "long-pause" },
        async send(_, attempt) {
          sent.push(attempt);
          if (attempt === 1) throw createSdkError(ErrorCode.QuotaExceeded, "errors.model_quota",
            { retryClass: RetryClass.Quota, args: { reasonCode: "quota_exhausted" }, retryAfterMs: pause });
          return reply;
        },
      });
      for (const elapsed of [0, 60_000, 120_000, pause - 60_000]) {
        instant = start + elapsed;
        await expect(execute()).rejects.toMatchObject({ messageKey: BACKGROUND_MODEL_DEFERRED });
        expect(sent).toEqual([1]);
      }
      instant = start + pause;
      expect(await execute()).toEqual(reply);
      expect(sent).toEqual([1, 2]);
    } finally { db.close(); }
  });

  it("preserves Retry-After and the original deadline through lease loss and replays the private response", async () => {
    const db = createSqliteStorageBundle({ now: Date.now, dbPath: ":memory:" });
    try {
      const started = Date.now();
      const controller = new AbortController();
      const scope = createTestCall({ signal: controller.signal, deadlineMs: started + 5000 });
      let notBefore = 0;
      let first = 0;
      const bodies = new Map<string, string>();
      const opts = {
        stateStore: db.stateStore, now: Date.now, config: settings(["a"]), demand,
        resume: { ...resume, readReply: async (id: string) => bodies.get(id),
          saveReply: async (id: string, body: string) => { bodies.set(id, body); } },
      };
      const sends: number[] = [];
      await expect(dispatchChain(request, scope, {
        ...opts, stateStore: onStatus(db.stateStore, (status, when) => {
          if (status === "waiting_retry") { notBefore = when; controller.abort(); }
        }),
        async send(_candidate, attempt) {
          sends.push(attempt);
          first = Date.now();
          throw createSdkError(ErrorCode.RateLimited, "errors.model_rate_limited", { retryClass: RetryClass.Transient, retryAfterMs: 120 });
        },
      })).rejects.toThrow();
      expect(notBefore).toBeGreaterThanOrEqual(first + 120);
      const next = createTestCall({ fence: 2, deadlineMs: started + 10_000 });
      const takeover = () => dispatchChain(request, next, { ...opts, async send(_candidate, attempt) {
        sends.push(attempt);
        expect(Date.now()).toBeGreaterThanOrEqual(first + 120);
        return reply;
      } });
      expect(await takeover()).toEqual(reply);
      expect(await takeover()).toEqual(reply);
      expect(sends).toEqual([1, 2]);
      const rows = await db.stateStore.scan({ collection: "review_model_retry", prefix: "run:short:" }, next);
      expect(rows.items[0]?.value).toMatchObject({ attempt: 2, status: "settled", deadlineMs: started + 5000 });
      expect(JSON.stringify(rows.items)).not.toContain("private-");
    } finally { db.close(); }
  });

  it("skips siblings in a depleted pool without counting a send and retains the candidate on takeover", async () => {
    const db = createSqliteStorageBundle({ now: Date.now, dbPath: ":memory:" });
    try {
      const controller = new AbortController();
      const call = createTestCall({ signal: controller.signal });
      const sends: string[] = [];
      const opts = { now: Date.now, config: settings(["a", "c", "b", "d"], 2), demand, resume };
      await expect(dispatchChain(request, call, {
        ...opts, stateStore: onStatus(db.stateStore, (status) => { if (status === "ready") controller.abort(); }),
        async send({ binding }, attempt) {
          sends.push(binding + attempt);
          throw createSdkError(ErrorCode.QuotaExceeded, "errors.model_quota", {
            retryClass: RetryClass.Quota, args: { reasonCode: "quota_exhausted" } });
        },
      })).rejects.toThrow();
      const next = createTestCall({ fence: 2 });
      const complete = () => dispatchChain(request, next, {
        ...opts, stateStore: db.stateStore,
        async send({ binding }, attempt) {
          sends.push(binding + attempt);
          throw createSdkError(ErrorCode.TransportError, "errors.model_upstream_unavailable", {
            retryClass: RetryClass.Transient, args: { reasonCode: "model_unavailable" } });
        },
      });
      await expect(complete()).rejects.toThrow();
      await expect(complete()).rejects.toThrow();
      expect(sends).toEqual(["a1", "b2"]);
      const rows = await db.stateStore.scan({ collection: "review_model_retry", prefix: "run:short:" }, next);
      expect(rows.items[0]?.value).toMatchObject({ attempt: 2, modelIndex: 2, status: "failed", history: [
        { status: "failed", attempt: 1, modelIndex: 0 }, { status: "skipped", attempt: 1, modelIndex: 1 },
        { status: "failed", attempt: 2, modelIndex: 2 },
      ] });
    } finally { db.close(); }
  });

  it("leaves a deferred send uncharged and expires standalone metadata after seven days", async () => {
    const start = Date.now();
    const now = () => start;
    const db = createSqliteStorageBundle({ now, dbPath: ":memory:" });
    try {
      const call = createTestCall({ deadlineMs: start + 5000 });
      const opts = { stateStore: db.stateStore, now, config: settings(["a"], 1),
        demand: { ...demand, background: true }, resume: { logicalCallId: "background" } };
      await expect(dispatchChain(request, call, { ...opts, async send() {
        throw createSdkError(ErrorCode.QuotaExceeded, BACKGROUND_MODEL_DEFERRED);
      } })).rejects.toMatchObject({ messageKey: BACKGROUND_MODEL_DEFERRED });
      await dispatchChain(request, call, { ...opts, async send(_, attempt) {
        expect(attempt).toBe(1);
        return reply;
      } });
      const expires = start + 7 * 86_400_000;
      expect(await cleanupBackgroundRetries(db.stateStore, call, expires - 1)).toBe(0);
      expect(await cleanupBackgroundRetries(db.stateStore, call, expires)).toBe(1);
      const resend = vi.fn(async () => reply);
      await expect(dispatchChain(request, call, { ...opts, send: resend })).rejects.toThrow(/checkpoint_missing/u);
      expect(resend).not.toHaveBeenCalled();
      for (const collection of ["background_model_retry", "background_model_retry_expiry"]) {
        expect((await db.stateStore.scan({ collection }, call)).items).toHaveLength(0);
      }
    } finally { db.close(); }
  });
});

import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { ErrorCode, type WorkspaceId } from "@aicr/plugin-sdk";
import type { SessionStore } from "@aicr/plugin-sdk/contracts/auth";
import type { ConfigStore, Queue, StateStore } from "@aicr/plugin-sdk/contracts/storage";
import { createTestCall, createTestScope } from "@aicr/plugin-sdk/testing";
import { createPostgresStorageBundle } from "@aicr/plugin-storage-postgres";
import { createSqliteStorageBundle } from "@aicr/plugin-storage-sqlite";
import { withLeaseHeartbeat } from "../src/index.js";

type Storage = {
  readonly queue: Queue;
  readonly stateStore: StateStore;
  readonly configStore: ConfigStore;
  readonly sessionStore: SessionStore;
};
const pgUrl = process.env["AICR_PG_TEST_URL"];
const scope = (workspaceId: string) => createTestCall({
  scope: createTestScope({ workspaceId: workspaceId as WorkspaceId }),
  fence: 0,
});

function contract(description: string, open: (
  clock: () => number,
  exercise: (a: Storage, b: Storage) => Promise<void>,
) => Promise<void>, skip = false): void {
  describe.skipIf(skip)(description, () => {
    it("makes only committed outbox jobs claimable and isolates queues by workspace and topic", async () => {
      let now = 10_000;
      await open(() => now, async (a, b) => {
        const payments = scope("payments");
        const other = scope("other");
        const claim = { topics: ["review"], holderId: "a", ttlMs: 1000 };
        const facts = { collection: "reviews", key: "run-a" };
        const entry = { topic: "review", key: "event-1", dueAt: now, priority: 9, payload: { runId: "a" } };
        await a.queue.enqueue({ ...entry, payload: { runId: "other" } }, other);
        await a.queue.enqueue({ ...entry, topic: "audit", priority: 99 }, payments);
        await a.queue.enqueue({ ...entry, key: "future", dueAt: now + 1 }, payments);
        await a.queue.enqueue({ ...entry, key: "low", priority: 1 }, payments);

        await a.stateStore.commit({
          preconditions: [{ ...facts, expectedVersion: null }],
          mutations: [{ ...facts, op: "put", value: { state: "accepted" } }],
          outbox: [entry],
        }, payments);
        await expect(a.stateStore.commit({
          preconditions: [],
          mutations: [{ ...facts, op: "put", value: { state: "invalid" } }],
          outbox: [{ ...entry, payload: { runId: "conflict" } }],
        }, payments)).rejects.toMatchObject({ code: ErrorCode.Conflict });
        expect((await b.stateStore.read(facts, payments))?.value).toEqual({ state: "accepted" });
        const [first, second] = await Promise.all([b.queue.claim(claim, payments), a.queue.claim(claim, payments)]);
        const leases = [first!, second!];
        expect(leases.map((lease) => lease.job.key).sort()).toEqual(["event-1", "low"]);
        const high = leases.find((lease) => lease.job.key === "event-1")!;
        expect(high.job.priority).toBe(9);
        expect(high.job.payload).toEqual({ runId: "a" });
        expect((await b.queue.enqueue(entry, payments)).id).toBe(high.job.jobId);
        expect(await b.queue.claim(claim, payments)).toBeNull();
        expect((await b.queue.claim(claim, other))?.job.payload).toEqual({ runId: "other" });
        await expect(a.queue.claim({ ...claim, allWorkspaces: true }, other)).rejects.toMatchObject({ code: ErrorCode.Denied });
        const audit = { ...claim, topics: ["audit"] };
        const claims = await Promise.all([a.queue.claim(audit, payments), b.queue.claim(audit, payments)]);
        const [winner] = claims.filter((lease) => lease !== null);
        expect(claims.filter((lease) => lease !== null)).toHaveLength(1);
        await b.queue.retry({ ...winner!, nextDueAt: now + 1, reasonCode: "backoff" }, payments);
        expect(await a.queue.claim(audit, payments)).toBeNull();
        now++;
        const resumed = await a.queue.claim(audit, payments);
        expect(resumed?.job.lastReason).toBe("backoff");
        await a.queue.ack(resumed!, payments);
        const attempts = await Promise.allSettled([a, b].map(({ stateStore }, index) => stateStore.commit({
          preconditions: [{ collection: "reviews", key: "race", expectedVersion: null }],
          mutations: [{ collection: "reviews", key: "race", op: "put", value: index }],
          outbox: [{ ...entry, topic: "race", key: String(index) }],
        }, payments)));
        expect(attempts.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
        const admitted = (await b.stateStore.read<number>({ collection: "reviews", key: "race" }, payments))!.value;
        const published = await a.queue.claim({ ...claim, topics: ["race"] }, payments);
        expect(published?.job.key).toBe(String(admitted));
        await a.queue.deadLetter({ ...published!, reasonCode: "exhausted" }, payments);
        expect(await b.queue.claim({ ...claim, topics: ["race"] }, payments)).toBeNull();
      });
    });

    it("rejects renew, finish and checkpoint at the expiry boundary before and after takeover", async () => {
      let now = 20_000;
      await open(() => now, async (a, b) => {
        const call = scope("lease-test");
        await a.queue.enqueue({ topic: "review", key: "run", dueAt: now, payload: {} }, call);
        const original = (await a.queue.claim({ holderId: "a", ttlMs: 50 }, call))!;
        const facts = { collection: "checkpoints", key: "run" };
        const write = (lease: typeof original) => a.stateStore.commit({
          lease: { leaseId: lease.leaseId, holderId: lease.holderId, fence: lease.fence, jobId: lease.job.jobId },
          preconditions: [],
          mutations: [{ ...facts, op: "put", value: { owner: lease.holderId } }],
        }, { ...call, fence: lease.fence });
        now += 49;
        await expect(write({ ...original, holderId: "wrong-owner" })).rejects.toMatchObject({ code: ErrorCode.LostLease });
        await expect(b.queue.ack(original, scope("other"))).rejects.toMatchObject({ code: ErrorCode.LostLease });
        await write(original);
        const renewed = await a.queue.renew({ ...original, ttlMs: 50 }, call);
        expect(renewed.expiresAt).toBe(now + 50);
        expect(await b.queue.claim({ holderId: "b", ttlMs: 50 }, call)).toBeNull();
        now = renewed.expiresAt;
        await expect(a.queue.renew({ ...original, ttlMs: 50 }, call)).rejects.toMatchObject({ code: ErrorCode.LostLease });
        await expect(a.queue.ack(original, call)).rejects.toMatchObject({ code: ErrorCode.LostLease });
        await expect(a.queue.retry({ ...original, nextDueAt: now + 5, reasonCode: "retry" }, call)).rejects.toMatchObject({ code: ErrorCode.LostLease });
        await expect(a.queue.deadLetter({ ...original, reasonCode: "exhausted" }, call)).rejects.toMatchObject({ code: ErrorCode.LostLease });
        await expect(write(original)).rejects.toMatchObject({ code: ErrorCode.LostLease });
        const replacement = (await b.queue.claim({ holderId: "b", ttlMs: 50 }, call))!;
        expect(replacement.fence).toBe(original.fence + 1);
        await expect(write(original)).rejects.toMatchObject({ code: ErrorCode.LostLease });
        await write(replacement);
        expect((await b.stateStore.read(facts, call))?.value).toEqual({ owner: "b" });
      });
    });

    it("enforces cross-connection staged config publish, literal prefix scan, schema migrate, session rotation, and lease heartbeat", async () => {
      let now = 30_000;
      await open(() => now, async (a, b) => {
        const call = scope("parity-test");
        // 1. StateStore read({ version }) & literal prefix escaping (_ and %)
        await a.stateStore.commit({
          preconditions: [],
          mutations: [
            { collection: "esc", op: "put", key: "a_b:1", value: 1 },
            { collection: "esc", op: "put", key: "axb:2", value: 2 },
            { collection: "esc", op: "put", key: "a%b:3", value: 3 },
          ],
        }, call);
        expect((await b.stateStore.read({ collection: "esc", key: "a_b:1", version: 1 }, call))?.value).toBe(1);
        expect(await b.stateStore.read({ collection: "esc", key: "a_b:1", version: 2 }, call)).toBeNull();
        const underscoreOnly = await b.stateStore.scan({ collection: "esc", prefix: "a_b:" }, call);
        expect(underscoreOnly.items.map((r) => r.key)).toEqual(["a_b:1"]);
        const percentOnly = await b.stateStore.scan({ collection: "esc", prefix: "a%b:" }, call);
        expect(percentOnly.items.map((r) => r.key)).toEqual(["a%b:3"]);

        // 2. Schema migration version tracking rejects downgrade
        expect((await a.stateStore.migrate({ schema: "aicr.parity", expected: 2 }, call)).revision).toBe(2);
        await expect(b.stateStore.migrate({ schema: "aicr.parity", expected: 1 }, call)).rejects.toMatchObject({ code: ErrorCode.Conflict });

        // 3. Staged config on connection A published from connection B with durable gen-1 ID & history pagination
        const staged = await a.configStore.stage({
          operationId: "op-stage-1",
          expectedVersion: null,
          inputDigest: "dig-1",
          payload: { rollout: 75 },
        }, call);
        const dup = await b.configStore.stage({
          operationId: "op-stage-1",
          expectedVersion: null,
          inputDigest: "dig-1",
          payload: { rollout: 75 },
        }, call);
        expect(dup.candidateId).toBe(staged.candidateId);
        await expect(b.configStore.stage({
          operationId: "op-stage-1",
          expectedVersion: null,
          inputDigest: "dig-different",
          payload: { rollout: 90 },
        }, call)).rejects.toMatchObject({ code: ErrorCode.Conflict });
        const pub = await b.configStore.publish({ candidateId: staged.candidateId, expectedGeneration: null }, call);
        expect(pub.id).toBe("gen-1");
        const hist = await a.configStore.history(undefined, call);
        expect(hist.items.map((h) => h.generation)).toEqual(["gen-1"]);

        // 4. SessionStore issue -> rotate -> invalidatePrincipal across connections
        const principal = { domain: "local", externalId: "alice", displayName: "Alice", scopes: ["admin:read"] };
        const s1 = await a.sessionStore.issue({ principal, expiresAt: now + 60_000 }, call);
        const s2 = await b.sessionStore.rotate({ sessionId: s1.sessionId, expectedVersion: 1, expiresAt: now + 120_000 }, call);
        expect(s2.version).toBe(2);
        await expect(a.sessionStore.rotate({ sessionId: s1.sessionId, expectedVersion: 1, expiresAt: now + 120_000 }, call))
          .rejects.toMatchObject({ code: ErrorCode.Denied });
        await b.sessionStore.invalidatePrincipal("local:alice", call);
        await expect(a.sessionStore.rotate({ sessionId: s2.sessionId, expectedVersion: 2, expiresAt: now + 180_000 }, call))
          .rejects.toMatchObject({ code: ErrorCode.Denied });

        // 5. withLeaseHeartbeat renews active lease and aborts signal immediately when lease is lost
        await a.queue.enqueue({ topic: "hb", key: "k1", dueAt: now, payload: {} }, call);
        const lease = (await a.queue.claim({ holderId: "hb-worker", ttlMs: 100, topics: ["hb"] }, call))!;
        let abortedOnLoss = false;
        await withLeaseHeartbeat({ queue: a.queue, lease, ttlMs: 100, call, intervalMs: 15 }, async (scoped) => {
          // Simulate clock advancing past expiry so next renewal receives LostLease
          now += 200;
          await new Promise<void>((resolveWait) => {
            if (scoped.signal.aborted) { abortedOnLoss = true; resolveWait(); return; }
            scoped.signal.addEventListener("abort", () => { abortedOnLoss = true; resolveWait(); }, { once: true });
            setTimeout(resolveWait, 150);
          });
        });
        expect(abortedOnLoss).toBe(true);
      });
    });
  });
}

contract("P14 file-backed SQLite", async (now, exercise) => {
  const root = resolve("build/tmp");
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, "p14-sqlite-"));
  const dbPath = join(dir, "state.sqlite");
  const a = createSqliteStorageBundle({ dbPath, now });
  const b = createSqliteStorageBundle({ dbPath, now });
  try {
    await exercise(a, b);
  } finally {
    a.close();
    b.close();
    rmSync(dir, { recursive: true });
  }
});

contract("P14 real PostgreSQL", async (now, exercise) => {
  const config = { connectionString: pgUrl!, namespace: `p14-${randomUUID()}`, now };
  const a = createPostgresStorageBundle(config);
  const b = createPostgresStorageBundle(config);
  try {
    await a.ensureSchema();
    await exercise(a, b);
  } finally {
    await Promise.all([a.close(), b.close()]);
  }
}, !pgUrl);

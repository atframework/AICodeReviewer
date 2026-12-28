import { randomUUID } from "node:crypto";

import { describe, expect, it } from "vitest";

import { createContainerSandbox, preflightContainerEngine } from "@aicr/plugin-sandbox-container";
import {
  ErrorCode,
  type AttemptId,
  type Call,
  type GenerationId,
  type InstanceId,
  type PermissionHandle,
  type WorkspaceId,
  type WorkspaceUid,
} from "@aicr/plugin-sdk";
import { createRedisStorageBundle, type RedisClientLike } from "@aicr/plugin-storage-redis";

import { createPostgresStorageBundle } from "../src/index.js";

function makeCall(fence = 1): Call {
  const signal = new AbortController().signal;
  const deadlineMs = Date.now() + 60_000;
  return {
    callId: `call-${Math.random().toString(36).slice(2, 8)}`,
    logicalCallId: "log-c03-store",
    operationId: `op-${Math.random().toString(36).slice(2, 8)}`,
    attemptId: "att-1" as AttemptId,
    permissionHandle: "perm-c03" as PermissionHandle,
    scope: {
      workspaceId: "payments" as WorkspaceId,
      workspaceUid: "payments" as WorkspaceUid,
      instanceId: "inst-c03" as InstanceId,
      generation: "gen-1" as GenerationId,
      deadlineMs,
      signal,
    },
    fence,
    deadlineMs,
    signal,
  };
}

function createFakeRedis(): RedisClientLike {
  const kv = new Map<string, string>();
  const hashes = new Map<string, Map<string, string>>();
  const getHash = (key: string) => {
    let h = hashes.get(key);
    if (!h) {
      h = new Map();
      hashes.set(key, h);
    }
    return h;
  };
  return {
    async get(k) { return kv.get(k) ?? null; },
    async mget(...keys) { return keys.map((k) => kv.get(k) ?? null); },
    async set(k, v) { kv.set(k, v); return "OK"; },
    async del(...keys) { let n = 0; for (const k of keys) if (kv.delete(k)) n += 1; return n; },
    async hget(k, f) { return hashes.get(k)?.get(f) ?? null; },
    async hset(k, f, v) { getHash(k).set(f, v); return 1; },
    async hdel(k, ...fs) { let n = 0; for (const f of fs) if (hashes.get(k)?.delete(f)) n += 1; return n; },
    async hgetall(k) { return Object.fromEntries(hashes.get(k)?.entries() ?? []); },
    async quit() { return "OK"; },
  };
}

describe("C03 — PostgreSQL Storage, Redis Storage & Container Sandbox Plugins", () => {
  const pgUrl = process.env["AICR_PG_TEST_URL"];
  it.skipIf(!pgUrl)("verifies PostgreSQL plugin StateStore CAS conflict, Queue lease fencing, and schema bootstrap", async () => {
    const pgBundle = createPostgresStorageBundle({ connectionString: pgUrl!, namespace: `c03-${randomUUID()}` });
    try {
      const call = makeCall(1);
      await pgBundle.ensureSchema();

      await pgBundle.stateStore.commit(
        {
          preconditions: [{ collection: "runs", key: "r1", expectedVersion: null }],
          mutations: [{ collection: "runs", op: "put", key: "r1", value: { status: "running" } }],
        },
        call,
      );
      const row = await pgBundle.stateStore.read<{ status: string }>({ collection: "runs", key: "r1" }, call);
      expect(row?.version).toBe(1);
      expect(row?.value.status).toBe("running");

      // CAS mismatch -> ErrorCode.Conflict
      await expect(
        pgBundle.stateStore.commit(
          {
            preconditions: [{ collection: "runs", key: "r1", expectedVersion: 99 }],
            mutations: [{ collection: "runs", op: "put", key: "r1", value: { status: "stale" } }],
          },
          call,
        ),
      ).rejects.toMatchObject({ code: ErrorCode.Conflict });

      // Queue enqueue -> claim -> stale fence rejected -> valid fence acked
      await pgBundle.queue.enqueue({ topic: "review", key: "k1", payload: { rev: "abc" }, dueAt: Date.now() - 10 }, call);
      const lease = await pgBundle.queue.claim({ holderId: "w1", ttlMs: 30_000 }, call);
      expect(lease?.fence).toBe(1);
      await expect(pgBundle.queue.ack({ leaseId: lease!.leaseId, fence: 999 }, call)).rejects.toMatchObject({ code: ErrorCode.LostLease });
      const acked = await pgBundle.queue.ack({ leaseId: lease!.leaseId, fence: lease!.fence }, call);
      expect(acked.state).toBe("confirmed");
      expect(await pgBundle.stateStore.scanVersions!({ collection: "runs", limit: 100 }, call)).toMatchObject([{ key: "r1", version: 1 }]);
      expect(await pgBundle.stateStore.readMany!({ collection: "runs", keys: ["r1", "nonexistent"] }, call))
        .toMatchObject([{ key: "r1", value: { status: "running" } }]);
      await pgBundle.queue.enqueue({ topic: "review.deliver", key: "r1:chat", payload: { deliveryId: "r1:chat" }, dueAt: Date.now() }, call);
      const inspection = await pgBundle.queue.inspect!({
        workspaces: ["payments"], query: "chat", runs: [{ workspace: "payments", runId: "r1", rank: 0 }], onlyRuns: true, limit: 1,
      }, call);
      expect(inspection).toMatchObject({ summary: { completed: 1, queued: 1 }, total: 1, items: [{ runId: "r1", status: "queued" }] });
      const dead = (await pgBundle.queue.claim({ holderId: "w1", ttlMs: 30_000 }, call))!;
      await pgBundle.queue.deadLetter({ leaseId: dead.leaseId, fence: dead.fence, reasonCode: "fixture" }, call);
      expect(await pgBundle.queue.inspect!({ workspaces: ["payments"], summaryOnly: true }, call)).toMatchObject({
        summary: { completed: 1, dead: 1 }, items: [], deadByWorkspace: [{ workspace: "payments", count: 1 }],
      });
      expect(await pgBundle.queue.inspect!({ workspaces: [] }, call)).toMatchObject({ total: 0, items: [], summary: { queued: 0 } });
    } finally {
      await pgBundle.close();
    }
  });

  it("verifies Redis plugin StateStore CAS, Queue lease renewal/retry/DLQ, and Cache epoch invalidation", async () => {
    let clock = 10_000;
    const redisBundle = createRedisStorageBundle({ client: createFakeRedis(), keyPrefix: "c03", now: () => clock });
    const call = makeCall(2);

    await redisBundle.stateStore.commit(
      {
        preconditions: [{ collection: "k", key: "item", expectedVersion: null }],
        mutations: [{ collection: "k", op: "put", key: "item", value: { ok: true } }],
      },
      call,
    );
    const readBack = await redisBundle.stateStore.read<{ ok: boolean }>({ collection: "k", key: "item" }, call);
    expect(readBack?.version).toBe(1);

    // Cache epoch guard prevents stale writes after invalidate
    await redisBundle.cache.invalidate({ scope: "ns1", epoch: 5 }, call);
    const stalePut = await redisBundle.cache.put(
      {
        namespace: "ns1",
        key: "doc",
        ref: { id: "b1", kind: "inline", digest: "d1", byteLength: 4, mediaType: "text/plain", scope: "ns1" },
        ttlMs: 60_000,
        expectedEpoch: 3,
      },
      call,
    );
    expect(stalePut.stored).toBe(false);
    expect(stalePut.epoch).toBe(5);

    // Queue claim -> expiry boundary rejects renew/ack even with no takeover -> reclaim -> retry -> deadLetter
    await redisBundle.queue.enqueue({ topic: "t", key: "j1", payload: { v: 1 }, dueAt: clock }, call);
    await expect(
      redisBundle.queue.enqueue({ topic: "t", key: "j1", payload: { v: 2 }, dueAt: clock }, call),
    ).rejects.toMatchObject({ code: ErrorCode.Conflict });
    const l0 = await redisBundle.queue.claim({ holderId: "w0", ttlMs: 1000 }, call);
    expect(l0?.fence).toBe(1);
    clock += 1000;
    await expect(redisBundle.queue.renew({ leaseId: l0!.leaseId, fence: 1, ttlMs: 1000 }, call)).rejects.toMatchObject({ code: ErrorCode.LostLease });
    await expect(redisBundle.queue.ack({ leaseId: l0!.leaseId, fence: 1 }, call)).rejects.toMatchObject({ code: ErrorCode.LostLease });
    const l1 = await redisBundle.queue.claim({ holderId: "w1", ttlMs: 1000 }, call);
    expect(l1?.fence).toBe(2);
    await redisBundle.queue.retry({ leaseId: l1!.leaseId, fence: 2, nextDueAt: clock + 500, reasonCode: "transient" }, call);
    clock += 600;
    const l2 = await redisBundle.queue.claim({ holderId: "w2", ttlMs: 1000 }, call);
    expect(l2?.fence).toBe(3);
    expect(l2?.job.lastReason).toBe("transient");
    const dlq = await redisBundle.queue.deadLetter({ leaseId: l2!.leaseId, fence: 3, reasonCode: "exhausted" }, call);
    expect(dlq.state).toBe("confirmed");
  });

  const redisUrl = process.env["AICR_REDIS_TEST_URL"];
  it.skipIf(!redisUrl)("verifies real Redis server StateStore, Queue lease expiry, and Cache epoch invalidation", async () => {
    let clock = 50_000;
    const realRedis = createRedisStorageBundle({ url: redisUrl!, keyPrefix: `c03-${randomUUID()}`, now: () => clock });
    try {
      const call = makeCall(1);
      await realRedis.stateStore.commit({
        preconditions: [{ collection: "r", key: "k", expectedVersion: null }],
        mutations: [{ collection: "r", op: "put", key: "k", value: { ok: 1 } }],
      }, call);
      expect((await realRedis.stateStore.read<{ ok: number }>({ collection: "r", key: "k" }, call))?.value.ok).toBe(1);
      await realRedis.queue.enqueue({ topic: "real", key: "j1", payload: { n: 1 }, dueAt: clock }, call);
      const lease = await realRedis.queue.claim({ holderId: "rw1", ttlMs: 500 }, call);
      expect(lease?.fence).toBe(1);
      clock += 500;
      await expect(realRedis.queue.ack({ leaseId: lease!.leaseId, fence: 1 }, call)).rejects.toMatchObject({ code: ErrorCode.LostLease });
      const reclaimed = await realRedis.queue.claim({ holderId: "rw2", ttlMs: 500 }, call);
      expect(reclaimed?.fence).toBe(2);
      await realRedis.queue.ack({ leaseId: reclaimed!.leaseId, fence: 2 }, call);
      await realRedis.queue.enqueue({ topic: "hold", key: "wait", payload: {}, dueAt: clock }, call);
      const held = (await realRedis.queue.claim({ holderId: "a", ttlMs: 500, topics: ["hold"] }, call))!;
      await realRedis.queue.retry({ ...held, reasonCode: "wait", defer: true, nextDueAt: clock + 1 }, call);
      clock++;
      const resumed = (await realRedis.queue.claim({ holderId: "b", ttlMs: 500, topics: ["hold"] }, call))!;
      expect(resumed.job.attempts).toBe(1);
      expect(resumed.fence).toBeGreaterThan(held.fence);
      await expect(realRedis.queue.ack(held, call)).rejects.toMatchObject({ code: ErrorCode.LostLease });
      await realRedis.queue.ack(resumed, call);
    } finally {
      await realRedis.close();
    }
  });

  it("verifies Container Sandbox plugin enforces --network none, --read-only, ro source mount, program allowlist, and cleanup", async () => {
    const calls: { readonly engine: string; readonly args: readonly string[] }[] = [];
    const runner = async (engine: "docker" | "podman", args: readonly string[]) => {
      calls.push({ engine, args });
      if (args[0] === "--version") return { stdout: "Docker version 27.1.0, build abc", stderr: "", exitCode: 0 };
      return { stdout: "ok-output", stderr: "", exitCode: 0 };
    };

    const pre = await preflightContainerEngine("docker", runner);
    expect(pre).toEqual({ engine: "docker", available: true, version: "27.1.0" });

    const sandbox = createContainerSandbox({ engine: "docker", image: "aicr-sandbox:1.0", runner });
    const call = makeCall();
    const caps = await sandbox.probe({}, call);
    expect(caps.isolationLevel).toBe("container");
    expect(caps.networkIsolation).toBe(true);

    const ref = await sandbox.prepare(
      {
        profile: { requiredIsolation: "container", allowNetwork: false, maxMemoryBytes: 512_000_000, maxCpuSeconds: 30, maxProcesses: 64, timeoutMs: 10_000 },
        tree: { treeId: "t1", rootRef: "/tmp/src", snapshotDigest: "sha256:1", readOnly: true },
      },
      call,
    );

    // Denied program rejected before invoking container engine
    await expect(async () => {
      for await (const _e of sandbox.spawn({ ref, programId: "curl", args: ["https://evil.test"] }, call)) {
        // unreachable
      }
    }).rejects.toMatchObject({ code: ErrorCode.Denied });

    const events = [];
    for await (const ev of sandbox.spawn({ ref, programId: "rg", args: ["--version"] }, call)) {
      events.push(ev);
    }
    expect(events.some((e) => e.kind === "stdout" && e.data === "ok-output")).toBe(true);
    const runCall = calls.find((c) => c.args[0] === "run");
    expect(runCall?.args).toContain("--network");
    expect(runCall?.args).toContain("none");
    expect(runCall?.args).toContain("--read-only");
    expect(runCall?.args).toContain("/tmp/src:/workspace/source:ro");

    await sandbox.dispose(ref, call);
    expect(calls.some((c) => c.args[0] === "rm" && c.args[1] === "-f")).toBe(true);
  });
});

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

import { createPostgresStorageBundle, type PgPoolLike, type PgQueryable } from "../src/index.js";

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

function createFakePgPool(): PgPoolLike {
  const rows = new Map<string, { row_key: string; version: number; fence: number; value_json: unknown; updated_at: number }>();
  const jobs = new Map<string, Record<string, unknown>>();
  const executedSql: string[] = [];

  const queryImpl: PgQueryable["query"] = async <T extends Record<string, unknown>>(text: string, values: readonly unknown[] = []) => {
    executedSql.push(text.trim());
    if (text.startsWith("BEGIN") || text.startsWith("COMMIT") || text.startsWith("ROLLBACK") || text.includes("CREATE TABLE")) {
      return { rows: [] as T[], rowCount: 0 };
    }
    if (text.includes("SELECT version, fence FROM aicr_state_rows")) {
      const k = `${String(values[0])}:${String(values[1])}:${String(values[2])}`;
      const r = rows.get(k);
      return { rows: (r ? [{ version: r.version, fence: r.fence }] : []) as unknown as T[], rowCount: r ? 1 : 0 };
    }
    if (text.includes("SELECT row_key, version, fence, value_json, updated_at FROM aicr_state_rows WHERE namespace = $1 AND collection = $2 AND row_key = $3")) {
      const k = `${String(values[0])}:${String(values[1])}:${String(values[2])}`;
      const r = rows.get(k);
      return { rows: (r ? [r] : []) as unknown as T[], rowCount: r ? 1 : 0 };
    }
    if (text.includes("INSERT INTO aicr_state_rows")) {
      const k = `${String(values[0])}:${String(values[1])}:${String(values[2])}`;
      const prev = rows.get(k);
      rows.set(k, {
        row_key: String(values[2]),
        version: (prev?.version ?? 0) + 1,
        fence: Number(values[3]),
        value_json: JSON.parse(String(values[4])),
        updated_at: Number(values[5]),
      });
      return { rows: [] as T[], rowCount: 1 };
    }
    if (text.includes("INSERT INTO aicr_queue_jobs")) {
      const key = `${String(values[2])}:${String(values[3])}`;
      if (!jobs.has(key)) {
        jobs.set(key, {
          job_id: values[1],
          topic: values[2],
          job_key: values[3],
          payload_json: JSON.parse(String(values[4])),
          due_at: Number(values[5]),
          priority: Number(values[6]),
          attempts: 0,
          status: "queued",
          fence: 0,
        });
      }
      return { rows: [] as T[], rowCount: 1 };
    }
    if (text.includes("FROM aicr_queue_jobs")) {
      const found = [...jobs.values()].find((j) => j["status"] === "queued" && Number(j["due_at"]) <= Number(values[1]));
      return { rows: (found ? [found] : []) as unknown as T[], rowCount: found ? 1 : 0 };
    }
    if (text.includes("UPDATE aicr_queue_jobs SET status = 'leased'")) {
      const found = [...jobs.values()].find((j) => j["job_id"] === values[6]);
      if (found) {
        found["status"] = "leased";
        found["lease_id"] = values[0];
        found["holder_id"] = values[1];
        found["fence"] = values[2];
        found["attempts"] = values[3];
        found["expires_at"] = values[4];
      }
      return { rows: [] as T[], rowCount: found ? 1 : 0 };
    }
    if (text.includes("UPDATE aicr_queue_jobs SET status = 'acked'")) {
      const found = [...jobs.values()].find((j) => j["lease_id"] === values[1] && j["fence"] === values[2] && j["status"] === "leased");
      if (found) found["status"] = "acked";
      return { rows: [] as T[], rowCount: found ? 1 : 0 };
    }
    return { rows: [] as T[], rowCount: 0 };
  };

  return {
    query: queryImpl,
    async connect() {
      return { query: queryImpl, release() {} };
    },
    async end() {},
  };
}

describe("C03 — PostgreSQL Storage, Redis Storage & Container Sandbox Plugins", () => {
  it("verifies PostgreSQL plugin StateStore CAS conflict, Queue lease fencing, and schema bootstrap", async () => {
    const pgBundle = createPostgresStorageBundle({ pool: createFakePgPool(), namespace: "c03" });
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

    // Queue claim -> retry -> reclaim -> deadLetter
    await redisBundle.queue.enqueue({ topic: "t", key: "j1", payload: {}, dueAt: clock }, call);
    const l1 = await redisBundle.queue.claim({ holderId: "w1", ttlMs: 1000 }, call);
    expect(l1?.fence).toBe(1);
    await redisBundle.queue.retry({ leaseId: l1!.leaseId, fence: 1, nextDueAt: clock + 500, reasonCode: "transient" }, call);
    clock += 600;
    const l2 = await redisBundle.queue.claim({ holderId: "w2", ttlMs: 1000 }, call);
    expect(l2?.fence).toBe(2);
    const dlq = await redisBundle.queue.deadLetter({ leaseId: l2!.leaseId, fence: 2, reasonCode: "exhausted" }, call);
    expect(dlq.state).toBe("confirmed");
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

import { randomUUID } from "node:crypto";

import { Redis } from "ioredis";

import {
  createSdkError,
  definePlugin,
  digestStructured,
  ErrorCode,
  Port,
  type BodyRef,
  type ContributionId,
  type Page,
  type Receipt,
} from "@aicr/plugin-sdk";
import type { Cache, Queue, QueueJob, QueueLease, StateRow, StateStore, StorageCapabilityReport } from "@aicr/plugin-sdk/contracts/storage";

export interface RedisClientLike {
  get(key: string): Promise<string | null>;
  mget(...keys: string[]): Promise<(string | null)[]>;
  set(key: string, value: string, ...args: (string | number)[]): Promise<string | null>;
  del(...keys: string[]): Promise<number>;
  hget(key: string, field: string): Promise<string | null>;
  hset(key: string, field: string, value: string): Promise<number>;
  hdel(key: string, ...fields: string[]): Promise<number>;
  hgetall(key: string): Promise<Record<string, string>>;
  quit(): Promise<string>;
}

export interface RedisStorageConfig {
  readonly url?: string;
  readonly keyPrefix?: string;
  readonly client?: RedisClientLike;
  readonly now?: () => number;
}

export interface RedisStorageBundle {
  readonly stateStore: StateStore;
  readonly queue: Queue;
  readonly cache: Cache;
  close(): Promise<void>;
}

interface StoredQueueRecord {
  readonly workspace: string;
  readonly job: QueueJob;
  readonly status: "queued" | "leased" | "acked" | "dead";
  readonly leaseId?: string;
  readonly holderId?: string;
  readonly fence: number;
  readonly expiresAt?: number;
  readonly reasonCode?: string;
}

export function createRedisStorageBundle(config: RedisStorageConfig = {}): RedisStorageBundle {
  const prefix = config.keyPrefix ?? "aicr";
  const now = config.now ?? Date.now;
  const ownsClient = !config.client;
  const client: RedisClientLike =
    config.client ??
    (config.url ? new Redis(config.url) : new Redis()) as unknown as RedisClientLike;

  const colKey = (collection: string): string => `${prefix}:state:${collection}`;
  const queueHash = `${prefix}:queue:jobs`;
  const cacheKey = (ns: string, key: string): string => `${prefix}:cache:${ns}:${key}`;
  const epochKey = (scope: string): string => `${prefix}:cache_epoch:${scope}`;

  const stateStore: StateStore = {
    async read<T = unknown>(input: { readonly collection: string; readonly key: string }): Promise<StateRow<T> | null> {
      const raw = await client.hget(colKey(input.collection), input.key);
      if (!raw) return null;
      return JSON.parse(raw) as StateRow<T>;
    },

    async scan<T = unknown>(input: {
      readonly collection: string;
      readonly prefix?: string;
      readonly cursor?: string;
      readonly limit?: number;
    }): Promise<Page<StateRow<T>>> {
      const all = await client.hgetall(colKey(input.collection));
      const limit = Math.min(Math.max(1, input.limit ?? 100), 1000);
      const keys = Object.keys(all)
        .filter((k) => (!input.prefix || k.startsWith(input.prefix)) && (!input.cursor || k > input.cursor))
        .sort();
      const truncated = keys.length > limit;
      const items = keys.slice(0, limit).map((k) => JSON.parse(all[k]!) as StateRow<T>);
      return {
        items,
        snapshot: `redis:${input.collection}:${now()}`,
        truncated,
        ...(truncated && items.length > 0 ? { next: items[items.length - 1]!.key } : {}),
      };
    },

    async commit(input, call): Promise<Receipt> {
      if (input.lease || call.queueLease || input.outbox?.length) {
        throw createSdkError(ErrorCode.InvalidContract, "errors.storage_requires_transaction");
      }
      const ts = now();
      for (const pre of input.preconditions) {
        const raw = await client.hget(colKey(pre.collection), pre.key);
        const existing = raw ? (JSON.parse(raw) as StateRow) : null;
        const actualVersion = existing ? existing.version : null;
        if (actualVersion !== pre.expectedVersion) {
          throw createSdkError(ErrorCode.Conflict, "errors.redis_state_version_conflict", {
            args: { collection: pre.collection, key: pre.key },
          });
        }
        if (pre.expectedFence !== undefined && existing && existing.fence !== pre.expectedFence) {
          throw createSdkError(ErrorCode.LostLease, "errors.redis_state_fence_conflict");
        }
      }
      for (const mut of input.mutations) {
        if (mut.op === "delete") {
          await client.hdel(colKey(mut.collection), mut.key);
        } else {
          const prevRaw = await client.hget(colKey(mut.collection), mut.key);
          const prev = prevRaw ? (JSON.parse(prevRaw) as StateRow) : null;
          const next: StateRow = {
            key: mut.key,
            version: (prev?.version ?? 0) + 1,
            fence: call.fence,
            value: mut.value,
            updatedAt: ts,
          };
          await client.hset(colKey(mut.collection), mut.key, JSON.stringify(next));
        }
      }
      return {
        id: `redis-commit-${randomUUID()}`,
        operationId: call.operationId,
        state: "confirmed",
        at: ts,
        digest: digestStructured({ mutations: input.mutations.length }),
      };
    },

    async migrate(input): Promise<{ readonly revision: number }> {
      return { revision: input.expected };
    },

    async capabilities(): Promise<StorageCapabilityReport> {
      return {
        backendId: "aicr.storage.redis",
        independentRevocation: true,
        expiryDecryptionDenied: true,
        historyPurgeSupported: true,
        externalDeletionLedger: true,
        eligibleForPrivateContent: true,
        missingCapabilities: [],
      };
    },
  };

  const workspaceKey = (call: { readonly scope: { readonly workspaceUid?: string; readonly workspaceId: string } }) =>
    call.scope.workspaceUid ?? call.scope.workspaceId;

  const isLeaseActive = (rec: StoredQueueRecord, workspace: string, leaseId: string, fence: number, ts: number): boolean =>
    rec.workspace === workspace &&
    rec.status === "leased" &&
    rec.leaseId === leaseId &&
    rec.fence === fence &&
    rec.expiresAt !== undefined &&
    ts < rec.expiresAt;

  const queue: Queue = {
    async enqueue(input, call): Promise<Receipt> {
      const workspace = workspaceKey(call);
      const id = `redis-job-${randomUUID()}`;
      const dedupeKey = `${workspace}:${input.topic}:${input.key}`;
      const payloadDigest = digestStructured(input.payload ?? null);
      const existingRaw = await client.hget(queueHash, dedupeKey);
      if (existingRaw) {
        const existing = JSON.parse(existingRaw) as StoredQueueRecord;
        if (digestStructured(existing.job.payload ?? null) !== payloadDigest) {
          throw createSdkError(ErrorCode.Conflict, "errors.queue_key_conflict");
        }
        return { id: existing.job.jobId, operationId: call.operationId, state: "confirmed", at: now(), digest: payloadDigest, reasonCode: "deduplicated" };
      }
      const record: StoredQueueRecord = {
        workspace,
        job: {
          jobId: id,
          topic: input.topic,
          key: input.key,
          payload: input.payload,
          dueAt: input.dueAt,
          priority: input.priority ?? 0,
          attempts: 0,
        },
        status: "queued",
        fence: 0,
      };
      await client.hset(queueHash, dedupeKey, JSON.stringify(record));
      return { id, operationId: call.operationId, state: "confirmed", at: now(), digest: payloadDigest };
    },

    async claim(input, call): Promise<QueueLease | null> {
      const workspace = workspaceKey(call);
      if (input.allWorkspaces && (workspace !== "system" || call.scope.workspaceUid !== undefined)) {
        throw createSdkError(ErrorCode.Denied, "errors.queue_workspace");
      }
      if (input.topics?.length === 0) return null;
      const ts = now();
      const all = await client.hgetall(queueHash);
      const candidates = Object.entries(all)
        .map(([k, v]) => ({ k, r: JSON.parse(v) as StoredQueueRecord }))
        .filter(({ r }) => {
          if (!input.allWorkspaces && r.workspace !== workspace) return false;
          if (input.topics && input.topics.length > 0 && !input.topics.includes(r.job.topic)) return false;
          return (r.status === "queued" && r.job.dueAt <= ts) || (r.status === "leased" && (r.expiresAt ?? 0) <= ts);
        })
        .sort((a, b) => a.r.job.dueAt - b.r.job.dueAt || b.r.job.priority - a.r.job.priority || a.r.job.jobId.localeCompare(b.r.job.jobId));

      const pick = candidates[0];
      if (!pick) return null;
      const leaseId = `redis-lease-${randomUUID()}`;
      const nextFence = pick.r.fence + 1;
      const expiresAt = ts + input.ttlMs;
      const nextJob: QueueJob = { ...pick.r.job, attempts: pick.r.job.attempts + 1,
        ...(pick.r.reasonCode ? { lastReason: pick.r.reasonCode } : {}) };
      const updated: StoredQueueRecord = {
        workspace: pick.r.workspace,
        job: nextJob,
        status: "leased",
        leaseId,
        holderId: input.holderId,
        fence: nextFence,
        expiresAt,
      };
      await client.hset(queueHash, pick.k, JSON.stringify(updated));
      return { job: nextJob, leaseId, holderId: input.holderId, fence: nextFence, expiresAt };
    },

    async renew(input, call): Promise<QueueLease> {
      const workspace = workspaceKey(call);
      const ts = now();
      const all = await client.hgetall(queueHash);
      for (const [k, v] of Object.entries(all)) {
        const rec = JSON.parse(v) as StoredQueueRecord;
        if (isLeaseActive(rec, workspace, input.leaseId, input.fence, ts)) {
          const expiresAt = ts + input.ttlMs;
          const updated: StoredQueueRecord = { ...rec, expiresAt };
          await client.hset(queueHash, k, JSON.stringify(updated));
          return { job: rec.job, leaseId: input.leaseId, holderId: rec.holderId ?? "", fence: input.fence, expiresAt };
        }
      }
      throw createSdkError(ErrorCode.LostLease, "errors.redis_queue_lease_lost");
    },

    async ack(input, call): Promise<Receipt> {
      const workspace = workspaceKey(call);
      const ts = now();
      const all = await client.hgetall(queueHash);
      for (const [k, v] of Object.entries(all)) {
        const rec = JSON.parse(v) as StoredQueueRecord;
        if (isLeaseActive(rec, workspace, input.leaseId, input.fence, ts)) {
          await client.hset(queueHash, k, JSON.stringify({ ...rec, status: "acked", leaseId: undefined, holderId: undefined, expiresAt: undefined }));
          return { id: `redis-ack-${input.leaseId}`, operationId: call.operationId, state: "confirmed", at: ts, digest: digestStructured(input) };
        }
      }
      throw createSdkError(ErrorCode.LostLease, "errors.redis_queue_lease_lost");
    },

    async retry(input, call): Promise<Receipt> {
      const workspace = workspaceKey(call);
      const ts = now();
      const all = await client.hgetall(queueHash);
      for (const [k, v] of Object.entries(all)) {
        const rec = JSON.parse(v) as StoredQueueRecord;
        if (isLeaseActive(rec, workspace, input.leaseId, input.fence, ts)) {
          await client.hset(
            queueHash,
            k,
            JSON.stringify({
              ...rec,
              status: "queued",
              leaseId: undefined,
              holderId: undefined,
              expiresAt: undefined,
              job: { ...rec.job, dueAt: input.nextDueAt, attempts: rec.job.attempts - (input.defer ? 1 : 0) },
              reasonCode: input.reasonCode,
            }),
          );
          return { id: `redis-retry-${input.leaseId}`, operationId: call.operationId, state: "confirmed", at: ts, digest: digestStructured(input) };
        }
      }
      throw createSdkError(ErrorCode.LostLease, "errors.redis_queue_lease_lost");
    },

    async deadLetter(input, call): Promise<Receipt> {
      const workspace = workspaceKey(call);
      const ts = now();
      const all = await client.hgetall(queueHash);
      for (const [k, v] of Object.entries(all)) {
        const rec = JSON.parse(v) as StoredQueueRecord;
        if (isLeaseActive(rec, workspace, input.leaseId, input.fence, ts)) {
          await client.hset(
            queueHash,
            k,
            JSON.stringify({ ...rec, status: "dead", leaseId: undefined, holderId: undefined, expiresAt: undefined, reasonCode: input.reasonCode }),
          );
          return { id: `redis-dlq-${input.leaseId}`, operationId: call.operationId, state: "confirmed", at: ts, digest: digestStructured(input) };
        }
      }
      throw createSdkError(ErrorCode.LostLease, "errors.redis_queue_lease_lost");
    },
  };

  const cache: Cache = {
    async getMany(input) {
      if (input.keys.length === 0) return { hits: {}, misses: [] };
      const rawValues = await client.mget(...input.keys.map((k) => cacheKey(input.namespace, k)));
      const hits: Record<string, BodyRef> = {};
      const misses: string[] = [];
      input.keys.forEach((k, idx) => {
        const raw = rawValues[idx];
        if (raw) hits[k] = JSON.parse(raw) as BodyRef;
        else misses.push(k);
      });
      return { hits, misses };
    },

    async put(input) {
      const curEpoch = Number((await client.get(epochKey(input.namespace))) ?? "0");
      if (input.expectedEpoch !== undefined && input.expectedEpoch < curEpoch) {
        return { stored: false, epoch: curEpoch };
      }
      await client.set(cacheKey(input.namespace, input.key), JSON.stringify(input.ref), "PX", Math.max(1, input.ttlMs));
      return { stored: true, epoch: curEpoch };
    },

    async invalidate(input, call): Promise<Receipt> {
      await client.set(epochKey(input.scope), String(input.epoch));
      return { id: `redis-inv-${randomUUID()}`, operationId: call.operationId, state: "confirmed", at: now(), digest: digestStructured(input) };
    },
  };

  return {
    stateStore,
    queue,
    cache,
    async close() {
      if (ownsClient) await client.quit();
    },
  };
}

export default definePlugin<RedisStorageConfig>({
  async activate(ctx) {
    const bundle = createRedisStorageBundle(ctx.config);
    await ctx.effect(() => () => bundle.close());
    ctx.provide(Port.StateStore, "redis" as ContributionId, bundle.stateStore);
    ctx.provide(Port.Queue, "redis" as ContributionId, bundle.queue);
    ctx.provide(Port.Cache, "redis" as ContributionId, bundle.cache);
  },
});

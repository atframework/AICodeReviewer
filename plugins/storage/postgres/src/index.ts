import { randomUUID } from "node:crypto";

import pg from "pg";

import {
  createSdkError,
  definePlugin,
  digestStructured,
  ErrorCode,
  Port,
  type ContributionId,
  type Page,
  type Receipt,
} from "@aicr/plugin-sdk";
import type {
  ConfigSnapshot,
  ConfigStore,
  Queue,
  QueueLease,
  StateRow,
  StateStore,
  StorageCapabilityReport,
} from "@aicr/plugin-sdk/contracts/storage";

export interface PgQueryable {
  query<T extends Record<string, unknown> = Record<string, unknown>>(
    text: string,
    values?: readonly unknown[],
  ): Promise<{ readonly rows: readonly T[]; readonly rowCount: number | null }>;
}

export interface PgPoolLike extends PgQueryable {
  connect(): Promise<PgQueryable & { release(): void }>;
  end(): Promise<void>;
}

export interface PostgresStorageConfig {
  readonly connectionString?: string;
  readonly namespace?: string;
  readonly pool?: PgPoolLike;
  readonly now?: () => number;
}

export const POSTGRES_PLATFORM_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS aicr_state_rows (
  namespace TEXT NOT NULL,
  collection TEXT NOT NULL,
  row_key TEXT NOT NULL,
  version INTEGER NOT NULL,
  fence INTEGER NOT NULL DEFAULT 0,
  value_json JSONB NOT NULL,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (namespace, collection, row_key)
);
CREATE TABLE IF NOT EXISTS aicr_outbox (
  namespace TEXT NOT NULL,
  outbox_key TEXT NOT NULL,
  topic TEXT NOT NULL,
  payload_json JSONB NOT NULL,
  due_at BIGINT NOT NULL,
  created_at BIGINT NOT NULL,
  PRIMARY KEY (namespace, outbox_key)
);
CREATE TABLE IF NOT EXISTS aicr_config_snapshots (
  namespace TEXT NOT NULL,
  generation TEXT NOT NULL,
  revision INTEGER NOT NULL,
  digest TEXT NOT NULL,
  payload_json JSONB NOT NULL,
  published_at BIGINT NOT NULL,
  PRIMARY KEY (namespace, generation)
);
CREATE TABLE IF NOT EXISTS aicr_queue_jobs (
  namespace TEXT NOT NULL,
  job_id TEXT NOT NULL,
  topic TEXT NOT NULL,
  job_key TEXT NOT NULL,
  payload_json JSONB NOT NULL,
  due_at BIGINT NOT NULL,
  priority INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'queued',
  lease_id TEXT,
  holder_id TEXT,
  fence INTEGER NOT NULL DEFAULT 0,
  expires_at BIGINT,
  reason_code TEXT,
  PRIMARY KEY (namespace, job_id),
  UNIQUE (namespace, topic, job_key)
);
`;

export interface PostgresStorageBundle {
  readonly stateStore: StateStore;
  readonly configStore: ConfigStore;
  readonly queue: Queue;
  ensureSchema(): Promise<void>;
  close(): Promise<void>;
}

export function createPostgresStorageBundle(config: PostgresStorageConfig): PostgresStorageBundle {
  const ns = config.namespace ?? "default";
  const now = config.now ?? Date.now;
  const ownsPool = !config.pool;
  const pool: PgPoolLike =
    config.pool ??
    (new pg.Pool({
      ...(config.connectionString ? { connectionString: config.connectionString } : {}),
    }) as unknown as PgPoolLike);

  const stagedConfigs = new Map<string, { readonly payload: Readonly<Record<string, unknown>>; readonly digest: string }>();

  async function withTx<T>(fn: (client: PgQueryable) => Promise<T>): Promise<T> {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const res = await fn(client);
      await client.query("COMMIT");
      return res;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  const stateStore: StateStore = {
    async read<T = unknown>(input: { readonly collection: string; readonly key: string }): Promise<StateRow<T> | null> {
      const res = await pool.query<{
        row_key: string;
        version: number;
        fence: number;
        value_json: T;
        updated_at: string | number;
      }>(
        "SELECT row_key, version, fence, value_json, updated_at FROM aicr_state_rows WHERE namespace = $1 AND collection = $2 AND row_key = $3",
        [ns, input.collection, input.key],
      );
      const row = res.rows[0];
      if (!row) return null;
      return {
        key: row.row_key,
        version: Number(row.version),
        fence: Number(row.fence),
        value: row.value_json,
        updatedAt: Number(row.updated_at),
      };
    },

    async scan<T = unknown>(input: {
      readonly collection: string;
      readonly prefix?: string;
      readonly cursor?: string;
      readonly limit?: number;
    }): Promise<Page<StateRow<T>>> {
      const limit = Math.min(Math.max(1, input.limit ?? 100), 1000);
      const prefix = input.prefix ?? "";
      const res = await pool.query<{
        row_key: string;
        version: number;
        fence: number;
        value_json: T;
        updated_at: string | number;
      }>(
        "SELECT row_key, version, fence, value_json, updated_at FROM aicr_state_rows WHERE namespace = $1 AND collection = $2 AND row_key LIKE $3 AND ($4::text IS NULL OR row_key > $4) ORDER BY row_key ASC LIMIT $5",
        [ns, input.collection, `${prefix}%`, input.cursor ?? null, limit + 1],
      );
      const truncated = res.rows.length > limit;
      const items = res.rows.slice(0, limit).map((row) => ({
        key: row.row_key,
        version: Number(row.version),
        fence: Number(row.fence),
        value: row.value_json,
        updatedAt: Number(row.updated_at),
      }));
      return {
        items,
        snapshot: `pg:${ns}:${input.collection}:${now()}`,
        truncated,
        ...(truncated && items.length > 0 ? { next: items[items.length - 1]!.key } : {}),
      };
    },

    async commit(input, call): Promise<Receipt> {
      const ts = now();
      await withTx(async (client) => {
        for (const pre of input.preconditions) {
          const cur = await client.query<{ version: number; fence: number }>(
            "SELECT version, fence FROM aicr_state_rows WHERE namespace = $1 AND collection = $2 AND row_key = $3 FOR UPDATE",
            [ns, pre.collection, pre.key],
          );
          const existing = cur.rows[0];
          const actualVersion = existing ? Number(existing.version) : null;
          if (actualVersion !== pre.expectedVersion) {
            throw createSdkError(ErrorCode.Conflict, "errors.pg_state_version_conflict", {
              args: { collection: pre.collection, key: pre.key },
            });
          }
          if (pre.expectedFence !== undefined && existing && Number(existing.fence) !== pre.expectedFence) {
            throw createSdkError(ErrorCode.LostLease, "errors.pg_state_fence_conflict", {
              args: { collection: pre.collection, key: pre.key },
            });
          }
        }
        for (const mut of input.mutations) {
          if (mut.op === "delete") {
            await client.query(
              "DELETE FROM aicr_state_rows WHERE namespace = $1 AND collection = $2 AND row_key = $3",
              [ns, mut.collection, mut.key],
            );
          } else {
            await client.query(
              `INSERT INTO aicr_state_rows (namespace, collection, row_key, version, fence, value_json, updated_at)
               VALUES ($1, $2, $3, 1, $4, $5::jsonb, $6)
               ON CONFLICT (namespace, collection, row_key)
               DO UPDATE SET version = aicr_state_rows.version + 1, fence = EXCLUDED.fence, value_json = EXCLUDED.value_json, updated_at = EXCLUDED.updated_at`,
              [ns, mut.collection, mut.key, call.fence, JSON.stringify(mut.value ?? null), ts],
            );
          }
        }
        for (const entry of input.outbox ?? []) {
          await client.query(
            `INSERT INTO aicr_outbox (namespace, outbox_key, topic, payload_json, due_at, created_at)
             VALUES ($1, $2, $3, $4::jsonb, $5, $6)
             ON CONFLICT (namespace, outbox_key) DO NOTHING`,
            [ns, entry.key, entry.topic, JSON.stringify(entry.payload ?? null), entry.dueAt, ts],
          );
        }
      });
      return {
        id: `pg-commit-${randomUUID()}`,
        operationId: call.operationId,
        state: "confirmed",
        at: ts,
        digest: digestStructured({ mutations: input.mutations.length, outbox: input.outbox?.length ?? 0 }),
      };
    },

    async migrate(input): Promise<{ readonly revision: number }> {
      await pool.query(POSTGRES_PLATFORM_SCHEMA_SQL);
      return { revision: input.expected };
    },

    async capabilities(): Promise<StorageCapabilityReport> {
      return {
        backendId: "aicr.storage.postgres",
        independentRevocation: true,
        expiryDecryptionDenied: true,
        historyPurgeSupported: true,
        externalDeletionLedger: true,
        eligibleForPrivateContent: true,
        missingCapabilities: [],
      };
    },
  };

  const configStore: ConfigStore = {
    async get(generation): Promise<ConfigSnapshot | null> {
      const res = await pool.query<{
        generation: string;
        revision: number;
        digest: string;
        payload_json: Readonly<Record<string, unknown>>;
        published_at: string | number;
      }>(
        "SELECT generation, revision, digest, payload_json, published_at FROM aicr_config_snapshots WHERE namespace = $1 AND generation = $2",
        [ns, generation],
      );
      const row = res.rows[0];
      if (!row) return null;
      return {
        generation: row.generation,
        revision: Number(row.revision),
        digest: row.digest,
        payload: row.payload_json,
        publishedAt: Number(row.published_at),
      };
    },

    async stage(change): Promise<{ readonly candidateId: string; readonly digest: string }> {
      const candidateId = `pg-cfg-${randomUUID().slice(0, 12)}`;
      const digest = digestStructured(change.payload);
      stagedConfigs.set(candidateId, { payload: change.payload, digest });
      return { candidateId, digest };
    },

    async publish(input, call): Promise<Receipt> {
      const staged = stagedConfigs.get(input.candidateId);
      if (!staged) throw createSdkError(ErrorCode.NotFound, "errors.config_candidate_not_found");
      const ts = now();
      await withTx(async (client) => {
        const latest = await client.query<{ generation: string; revision: number }>(
          "SELECT generation, revision FROM aicr_config_snapshots WHERE namespace = $1 ORDER BY revision DESC LIMIT 1 FOR UPDATE",
          [ns],
        );
        const curGen = latest.rows[0]?.generation ?? null;
        if (curGen !== input.expectedGeneration) {
          throw createSdkError(ErrorCode.Conflict, "errors.config_generation_conflict");
        }
        const nextRev = (latest.rows[0] ? Number(latest.rows[0].revision) : 0) + 1;
        await client.query(
          "INSERT INTO aicr_config_snapshots (namespace, generation, revision, digest, payload_json, published_at) VALUES ($1, $2, $3, $4, $5::jsonb, $6)",
          [ns, `gen-${nextRev}`, nextRev, staged.digest, JSON.stringify(staged.payload), ts],
        );
      });
      stagedConfigs.delete(input.candidateId);
      return {
        id: `pg-cfg-pub-${randomUUID()}`,
        operationId: call.operationId,
        state: "confirmed",
        at: ts,
        digest: staged.digest,
      };
    },

    async history(): Promise<Page<ConfigSnapshot>> {
      const res = await pool.query<{
        generation: string;
        revision: number;
        digest: string;
        payload_json: Readonly<Record<string, unknown>>;
        published_at: string | number;
      }>(
        "SELECT generation, revision, digest, payload_json, published_at FROM aicr_config_snapshots WHERE namespace = $1 ORDER BY revision DESC LIMIT 50",
        [ns],
      );
      return {
        items: res.rows.map((r) => ({
          generation: r.generation,
          revision: Number(r.revision),
          digest: r.digest,
          payload: r.payload_json,
          publishedAt: Number(r.published_at),
        })),
        snapshot: `pg-cfg:${ns}`,
        truncated: false,
      };
    },
  };

  const queue: Queue = {
    async enqueue(input, call): Promise<Receipt> {
      const jobId = `pg-job-${randomUUID()}`;
      await pool.query(
        `INSERT INTO aicr_queue_jobs (namespace, job_id, topic, job_key, payload_json, due_at, priority, status)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, 'queued')
         ON CONFLICT (namespace, topic, job_key) DO NOTHING`,
        [ns, jobId, input.topic, input.key, JSON.stringify(input.payload ?? null), input.dueAt, input.priority ?? 0],
      );
      return {
        id: jobId,
        operationId: call.operationId,
        state: "confirmed",
        at: now(),
        digest: digestStructured({ topic: input.topic, key: input.key }),
      };
    },

    async claim(input): Promise<QueueLease | null> {
      const ts = now();
      const leaseId = `pg-lease-${randomUUID()}`;
      const expiresAt = ts + input.ttlMs;
      return withTx(async (client) => {
        const res = await client.query<{
          job_id: string;
          topic: string;
          job_key: string;
          payload_json: unknown;
          due_at: string | number;
          priority: number;
          attempts: number;
          fence: number;
        }>(
          `SELECT job_id, topic, job_key, payload_json, due_at, priority, attempts, fence
           FROM aicr_queue_jobs
           WHERE namespace = $1 AND ((status = 'queued' AND due_at <= $2) OR (status = 'leased' AND expires_at <= $2))
           ORDER BY priority DESC, due_at ASC
           LIMIT 1 FOR UPDATE SKIP LOCKED`,
          [ns, ts],
        );
        const row = res.rows[0];
        if (!row) return null;
        const nextFence = Number(row.fence) + 1;
        const nextAttempts = Number(row.attempts) + 1;
        await client.query(
          "UPDATE aicr_queue_jobs SET status = 'leased', lease_id = $1, holder_id = $2, fence = $3, attempts = $4, expires_at = $5 WHERE namespace = $6 AND job_id = $7",
          [leaseId, input.holderId, nextFence, nextAttempts, expiresAt, ns, row.job_id],
        );
        return {
          job: {
            jobId: row.job_id,
            topic: row.topic,
            key: row.job_key,
            payload: row.payload_json,
            dueAt: Number(row.due_at),
            priority: Number(row.priority),
            attempts: nextAttempts,
          },
          leaseId,
          holderId: input.holderId,
          fence: nextFence,
          expiresAt,
        };
      });
    },

    async renew(input): Promise<QueueLease> {
      const expiresAt = now() + input.ttlMs;
      const res = await pool.query<{
        job_id: string;
        topic: string;
        job_key: string;
        payload_json: unknown;
        due_at: string | number;
        priority: number;
        attempts: number;
        holder_id: string;
      }>(
        "UPDATE aicr_queue_jobs SET expires_at = $1 WHERE namespace = $2 AND lease_id = $3 AND fence = $4 AND status = 'leased' RETURNING job_id, topic, job_key, payload_json, due_at, priority, attempts, holder_id",
        [expiresAt, ns, input.leaseId, input.fence],
      );
      const row = res.rows[0];
      if (!row) throw createSdkError(ErrorCode.LostLease, "errors.pg_queue_lease_lost");
      return {
        job: {
          jobId: row.job_id,
          topic: row.topic,
          key: row.job_key,
          payload: row.payload_json,
          dueAt: Number(row.due_at),
          priority: Number(row.priority),
          attempts: Number(row.attempts),
        },
        leaseId: input.leaseId,
        holderId: row.holder_id,
        fence: input.fence,
        expiresAt,
      };
    },

    async ack(input, call): Promise<Receipt> {
      const res = await pool.query(
        "UPDATE aicr_queue_jobs SET status = 'acked' WHERE namespace = $1 AND lease_id = $2 AND fence = $3 AND status = 'leased'",
        [ns, input.leaseId, input.fence],
      );
      if (!res.rowCount) throw createSdkError(ErrorCode.LostLease, "errors.pg_queue_lease_lost");
      return { id: `pg-ack-${input.leaseId}`, operationId: call.operationId, state: "confirmed", at: now(), digest: digestStructured(input) };
    },

    async retry(input, call): Promise<Receipt> {
      const res = await pool.query(
        "UPDATE aicr_queue_jobs SET status = 'queued', due_at = $1, reason_code = $2, lease_id = NULL WHERE namespace = $3 AND lease_id = $4 AND fence = $5",
        [input.nextDueAt, input.reasonCode, ns, input.leaseId, input.fence],
      );
      if (!res.rowCount) throw createSdkError(ErrorCode.LostLease, "errors.pg_queue_lease_lost");
      return { id: `pg-retry-${input.leaseId}`, operationId: call.operationId, state: "confirmed", at: now(), digest: digestStructured(input) };
    },

    async deadLetter(input, call): Promise<Receipt> {
      const res = await pool.query(
        "UPDATE aicr_queue_jobs SET status = 'dead', reason_code = $1 WHERE namespace = $2 AND lease_id = $3 AND fence = $4",
        [input.reasonCode, ns, input.leaseId, input.fence],
      );
      if (!res.rowCount) throw createSdkError(ErrorCode.LostLease, "errors.pg_queue_lease_lost");
      return { id: `pg-dlq-${input.leaseId}`, operationId: call.operationId, state: "confirmed", at: now(), digest: digestStructured(input) };
    },
  };

  return {
    stateStore,
    configStore,
    queue,
    async ensureSchema() {
      await pool.query(POSTGRES_PLATFORM_SCHEMA_SQL);
    },
    async close() {
      if (ownsPool) await pool.end();
    },
  };
}

export default definePlugin<PostgresStorageConfig>({
  async activate(ctx) {
    const bundle = createPostgresStorageBundle(ctx.config);
    await ctx.effect(() => () => bundle.close());
    ctx.provide(Port.StateStore, "postgres" as ContributionId, bundle.stateStore);
    ctx.provide(Port.ConfigStore, "postgres" as ContributionId, bundle.configStore);
    ctx.provide(Port.Queue, "postgres" as ContributionId, bundle.queue);
  },
});

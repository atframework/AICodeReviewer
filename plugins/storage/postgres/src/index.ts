import { randomUUID } from "node:crypto";

import pg from "pg";

import {
  createSdkError,
  definePlugin,
  digestStructured,
  ErrorCode,
  Port,
  type Call,
  type ContributionId,
  type Page,
  type Receipt,
} from "@aicr/plugin-sdk";
import type { SessionRef, SessionStore } from "@aicr/plugin-sdk/contracts/auth";
import type {
  ConfigSnapshot,
  ConfigStore,
  OutboxEntry,
  Queue,
  QueueInspectionResult,
  QueueJobInspection,
  QueueLease,
  StatePrecondition,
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
CREATE TABLE IF NOT EXISTS aicr_config_snapshots (
  namespace TEXT NOT NULL,
  generation TEXT NOT NULL,
  revision INTEGER NOT NULL,
  digest TEXT NOT NULL,
  payload_json JSONB NOT NULL,
  published_at BIGINT NOT NULL,
  PRIMARY KEY (namespace, generation)
);
CREATE TABLE IF NOT EXISTS aicr_config_staged (
  namespace TEXT NOT NULL,
  candidate_id TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  input_digest TEXT NOT NULL,
  payload_json JSONB NOT NULL,
  created_at BIGINT NOT NULL,
  PRIMARY KEY (namespace, candidate_id),
  UNIQUE (namespace, operation_id)
);
CREATE TABLE IF NOT EXISTS aicr_config_confirmations (
  namespace TEXT NOT NULL,
  candidate_id TEXT NOT NULL,
  generation TEXT,
  PRIMARY KEY (namespace, candidate_id),
  UNIQUE (namespace, generation)
);
CREATE INDEX IF NOT EXISTS aicr_config_revisions ON aicr_config_snapshots(namespace, revision DESC);
CREATE TABLE IF NOT EXISTS aicr_schema_migrations (
  namespace TEXT NOT NULL,
  schema_name TEXT NOT NULL,
  revision INTEGER NOT NULL,
  applied_at BIGINT NOT NULL,
  PRIMARY KEY (namespace, schema_name)
);
CREATE TABLE IF NOT EXISTS aicr_auth_sessions (
  namespace TEXT NOT NULL,
  session_id TEXT NOT NULL,
  principal_key TEXT NOT NULL,
  principal_json JSONB NOT NULL,
  version INTEGER NOT NULL,
  expires_at BIGINT NOT NULL,
  revoked_at BIGINT,
  PRIMARY KEY (namespace, session_id)
);
CREATE INDEX IF NOT EXISTS aicr_auth_sessions_principal ON aicr_auth_sessions (namespace, principal_key);
CREATE TABLE IF NOT EXISTS aicr_queue_jobs (
  namespace TEXT NOT NULL,
  job_id TEXT NOT NULL,
  workspace TEXT NOT NULL,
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
  UNIQUE (namespace, workspace, topic, job_key)
);
CREATE INDEX IF NOT EXISTS aicr_queue_claim ON aicr_queue_jobs (namespace, status, due_at, priority DESC, job_id);
CREATE UNIQUE INDEX IF NOT EXISTS aicr_queue_lease ON aicr_queue_jobs (lease_id);
`;

type JobRow = {
  readonly job_id: string;
  readonly reason_code: string | null;
  readonly topic: string;
  readonly job_key: string;
  readonly payload_json: unknown;
  readonly due_at: string | number;
  readonly priority: number;
  readonly attempts: number;
  readonly fence: number;
  readonly holder_id: string;
  readonly expires_at: string | number;
};

export interface PostgresStorageBundle {
  readonly stateStore: StateStore;
  readonly configStore: ConfigStore;
  readonly queue: Queue;
  readonly sessionStore: SessionStore;
  ensureSchema(): Promise<void>;
  close(): Promise<void>;
}

function escapeLikePrefix(prefix: string): string {
  return prefix.replace(/[\\%_]/gu, "\\$&");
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

  const workspaceKey = (call: Call) => call.scope.workspaceUid ?? call.scope.workspaceId;

  async function queueNow(client: PgQueryable): Promise<number> {
    if (config.now) return config.now();
    const row = await client.query<{ value: string }>("SELECT floor(EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint AS value");
    return Number(row.rows[0]!.value);
  }

  async function putJob(client: PgQueryable, entry: OutboxEntry, workspace: string) {
    const id = `pg-job-${randomUUID()}`;
    const payloadJson = JSON.stringify(entry.payload ?? null);
    const inserted = await client.query(
      `INSERT INTO aicr_queue_jobs (namespace, job_id, workspace, topic, job_key, payload_json, due_at, priority)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8)
       ON CONFLICT (namespace, workspace, topic, job_key) DO NOTHING`,
      [ns, id, workspace, entry.topic, entry.key, payloadJson, entry.dueAt, entry.priority ?? 0],
    );
    if (inserted.rowCount) return { id };
    const { rows } = await client.query<{ job_id: string; payload_json: unknown }>(
      "SELECT job_id, payload_json FROM aicr_queue_jobs WHERE namespace = $1 AND workspace = $2 AND topic = $3 AND job_key = $4",
      [ns, workspace, entry.topic, entry.key],
    );
    const existing = rows[0];
    if (!existing || digestStructured(existing.payload_json) !== digestStructured(JSON.parse(payloadJson))) {
      throw createSdkError(ErrorCode.Conflict, "errors.queue_key_conflict");
    }
    return { id: existing.job_id, reasonCode: "deduplicated" };
  }

  async function lockLease(client: PgQueryable, input: { leaseId: string; fence: number }, call: Call) {
    const { rows } = await client.query<JobRow>(
      "SELECT * FROM aicr_queue_jobs WHERE namespace = $1 AND workspace = $2 AND lease_id = $3 AND fence = $4 AND status = 'leased' FOR UPDATE",
      [ns, workspaceKey(call), input.leaseId, input.fence],
    );
    // Check time after the row lock. A transaction may wait until after expiry.
    const at = await queueNow(client);
    const row = rows[0];
    if (!row || at >= Number(row.expires_at)) throw createSdkError(ErrorCode.LostLease, "errors.queue_stale_lease");
    return { row, at };
  }

  const stateStore: StateStore = {
    async scanSizes({ collection, cursor, limit }) {
      const { rows } = await pool.query<{ key: string; bytes: number; workspace: string | null }>(
        `SELECT row_key AS key, octet_length(value_json::text) AS bytes, value_json->>'workspaceUid' AS workspace
         FROM aicr_state_rows WHERE namespace = $1 AND collection = $2 AND row_key > $3 ORDER BY row_key LIMIT $4`,
        [ns, collection, cursor ?? "", Math.min(Math.max(limit, 1), 200)]);
      return rows;
    },

    async scanVersions({ collection, cursor, limit }) {
      const { rows } = await pool.query<{ row_key: string; version: number; updated_at: string | number }>(
        "SELECT row_key, version, updated_at FROM aicr_state_rows WHERE namespace = $1 AND collection = $2 AND row_key > $3 ORDER BY row_key LIMIT $4",
        [ns, collection, cursor ?? "", Math.min(Math.max(limit, 1), 1000)],
      );
      return rows.map((r) => ({ key: r.row_key, version: Number(r.version), updatedAt: Number(r.updated_at) }));
    },

    async readMany<T = unknown>({ collection, keys }: { collection: string; keys: readonly string[] }) {
      const { rows } = await pool.query<{ row_key: string; version: number; fence: number; value_json: T; updated_at: string | number }>(
        "SELECT row_key, version, fence, value_json, updated_at FROM aicr_state_rows WHERE namespace = $1 AND collection = $2 AND row_key = ANY($3::text[])",
        [ns, collection, keys],
      );
      return rows.map((r) => ({
        key: r.row_key, version: Number(r.version), fence: Number(r.fence), value: r.value_json, updatedAt: Number(r.updated_at),
      }));
    },

    async read<T = unknown>(input: { readonly collection: string; readonly key: string; readonly version?: number }): Promise<StateRow<T> | null> {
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
      const version = Number(row.version);
      if (input.version !== undefined && version !== input.version) return null;
      return {
        key: row.row_key,
        version,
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
      const escapedPrefix = escapeLikePrefix(prefix);
      const res = await pool.query<{
        row_key: string;
        version: number;
        fence: number;
        value_json: T;
        updated_at: string | number;
      }>(
        "SELECT row_key, version, fence, value_json, updated_at FROM aicr_state_rows WHERE namespace = $1 AND collection = $2 AND row_key LIKE $3 ESCAPE '\\' AND ($4::text IS NULL OR row_key > $4) ORDER BY row_key ASC LIMIT $5",
        [ns, input.collection, `${escapedPrefix}%`, input.cursor ?? null, limit + 1],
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
      const ts = await withTx(async (client) => {
        const guard = call.queueLease ?? input.lease;
        const lease = guard ? await lockLease(client, guard, call) : undefined;
        if (guard && lease && (lease.row.job_id !== guard.jobId || lease.row.holder_id !== guard.holderId || lease.row.fence !== call.fence)) {
          throw createSdkError(ErrorCode.LostLease, "errors.queue_stale_lease");
        }
        // FOR UPDATE does not lock missing rows. Lock each logical key to make
        // expectedVersion:null safe when two transactions create the same key.
        const keys = new Set([...input.preconditions, ...input.mutations].map(({ collection, key }) => JSON.stringify([ns, collection, key])));
        for (const key of [...keys].sort()) {
          await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [key]);
        }
        const at = await queueNow(client);
        async function check(pre: Pick<StatePrecondition, "collection" | "key" | "expectedFence"> & { expectedVersion?: number | null }, checkStale: boolean) {
          const cur = await client.query<{ version: number; fence: number }>(
            "SELECT version, fence FROM aicr_state_rows WHERE namespace = $1 AND collection = $2 AND row_key = $3 FOR UPDATE",
            [ns, pre.collection, pre.key],
          );
          const existing = cur.rows[0];
          if (pre.expectedVersion !== undefined && (existing ? Number(existing.version) : null) !== pre.expectedVersion) {
            throw createSdkError(ErrorCode.Conflict, "errors.pg_state_version_conflict", {
              args: { collection: pre.collection, key: pre.key },
            });
          }
          if (existing && ((pre.expectedFence !== undefined && Number(existing.fence) !== pre.expectedFence) ||
              (checkStale && !guard && call.fence > 0 && Number(existing.fence) > call.fence))) {
            throw createSdkError(ErrorCode.LostLease, "errors.pg_state_fence_conflict", {
              args: { collection: pre.collection, key: pre.key },
            });
          }
        }
        for (const pre of input.preconditions) await check(pre, false);
        for (const mut of input.mutations) {
          await check(mut, true);
          if (mut.op === "delete") {
            await client.query(
              "DELETE FROM aicr_state_rows WHERE namespace = $1 AND collection = $2 AND row_key = $3",
              [ns, mut.collection, mut.key],
            );
          } else {
            await client.query(
              `INSERT INTO aicr_state_rows (namespace, collection, row_key, version, fence, value_json, updated_at)
               VALUES ($1, $2, $3, 1, $4, $5::jsonb, $6)
               ON CONFLICT (namespace, collection, row_key) DO UPDATE SET version = aicr_state_rows.version + 1,
                 fence = GREATEST(aicr_state_rows.fence, EXCLUDED.fence), value_json = EXCLUDED.value_json, updated_at = EXCLUDED.updated_at`,
              [ns, mut.collection, mut.key, call.fence, JSON.stringify(mut.value ?? null), at],
            );
          }
        }
        // The same row serves as both durable outbox and claimable job.
        for (const entry of input.outbox ?? []) await putJob(client, entry, workspaceKey(call));
        if (lease && await queueNow(client) >= Number(lease.row.expires_at)) {
          throw createSdkError(ErrorCode.LostLease, "errors.queue_stale_lease");
        }
        return at;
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
      await ensureSchema();
      return withTx(async (client) => {
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`aicr:migrate:${ns}:${input.schema}`]);
        const cur = await client.query<{ revision: number }>(
          "SELECT revision FROM aicr_schema_migrations WHERE namespace = $1 AND schema_name = $2 FOR UPDATE",
          [ns, input.schema],
        );
        const current = cur.rows[0] ? Number(cur.rows[0].revision) : 0;
        if (current > input.expected) {
          throw createSdkError(ErrorCode.Conflict, "errors.schema_revision_ahead", {
            args: { schema: input.schema, current, expected: input.expected },
          });
        }
        await client.query(
          `INSERT INTO aicr_schema_migrations (namespace, schema_name, revision, applied_at)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (namespace, schema_name) DO UPDATE SET revision = EXCLUDED.revision, applied_at = EXCLUDED.applied_at`,
          [ns, input.schema, input.expected, now()],
        );
        return { revision: input.expected };
      });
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
    async head() {
      const result = await pool.query<{ generation: string }>(
        "SELECT generation FROM aicr_config_snapshots WHERE namespace = $1 ORDER BY revision DESC LIMIT 1", [ns]);
      return result.rows[0]?.generation ?? null;
    },

    async candidate(candidateId) {
      const result = await pool.query<{ input_digest: string; payload_json: Record<string, unknown>; generation: string | null }>(
        `SELECT input_digest, payload_json, generation FROM aicr_config_staged
         JOIN aicr_config_confirmations USING (namespace, candidate_id) WHERE namespace = $1 AND candidate_id = $2`, [ns, candidateId]);
      const row = result.rows[0];
      return row ? { digest: row.input_digest, payload: row.payload_json, generation: row.generation } : null;
    },

    async get(generation): Promise<ConfigSnapshot | null> {
      const res = await pool.query<{
        generation: string;
        revision: number;
        digest: string;
        payload_json: Readonly<Record<string, unknown>>;
        published_at: string | number;
        candidate_id: string | null;
      }>(
        `SELECT generation, revision, digest, payload_json, published_at, candidate_id
         FROM aicr_config_snapshots LEFT JOIN aicr_config_confirmations USING (namespace, generation)
         WHERE namespace = $1 AND generation = $2`,
        [ns, generation],
      );
      const row = res.rows[0];
      if (!row) return null;
      return {
        generation: row.generation,
        revision: Number(row.revision),
        digest: row.digest,
        payload: row.payload_json,
        ...(row.candidate_id ? { managed: true } : {}),
        publishedAt: Number(row.published_at),
      };
    },

    async stage(change): Promise<{ readonly candidateId: string; readonly digest: string }> {
      const candidateId = `pg-cfg-${randomUUID()}`;
      const digest = change.inputDigest || digestStructured(change.payload);
      return withTx(async (client) => {
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`aicr:config-stage:${ns}:${change.operationId}`]);
        const existing = await client.query<{ candidate_id: string; input_digest: string; managed: string | null }>(
          `SELECT candidate_id, input_digest, aicr_config_confirmations.candidate_id AS managed
           FROM aicr_config_staged LEFT JOIN aicr_config_confirmations USING (namespace, candidate_id)
           WHERE namespace = $1 AND operation_id = $2`,
          [ns, change.operationId],
        );
        if (existing.rows[0]) {
          if (existing.rows[0].input_digest !== digest || Boolean(existing.rows[0].managed) !== Boolean(change.managed)) {
            throw createSdkError(ErrorCode.Conflict, "errors.config_stage_conflict", {
              args: { operationId: change.operationId },
            });
          }
          return { candidateId: existing.rows[0].candidate_id, digest: existing.rows[0].input_digest };
        }
        await client.query(
          "INSERT INTO aicr_config_staged (namespace, candidate_id, operation_id, input_digest, payload_json, created_at) VALUES ($1, $2, $3, $4, $5::jsonb, $6)",
          [ns, candidateId, change.operationId, digest, JSON.stringify(change.payload), now()],
        );
        if (change.managed) await client.query(
          "INSERT INTO aicr_config_confirmations (namespace, candidate_id) VALUES ($1, $2)", [ns, candidateId]);
        return { candidateId, digest };
      });
    },

    async publish(input, call): Promise<Receipt> {
      const ts = now();
      const published = await withTx(async (client) => {
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`aicr:config-publish:${ns}`]);
        const stagedRes = await client.query<{ input_digest: string; payload_json: Readonly<Record<string, unknown>> }>(
          "SELECT input_digest, payload_json FROM aicr_config_staged WHERE namespace = $1 AND candidate_id = $2 FOR UPDATE",
          [ns, input.candidateId],
        );
        const staged = stagedRes.rows[0];
        if (!staged) throw createSdkError(ErrorCode.NotFound, "errors.config_candidate_not_found");
        const confirmation = (await client.query<{ generation: string | null }>(
          "SELECT generation FROM aicr_config_confirmations WHERE namespace = $1 AND candidate_id = $2 FOR UPDATE",
          [ns, input.candidateId])).rows[0];
        if (confirmation ? input.digest !== staged.input_digest : input.digest !== undefined) {
          throw createSdkError(ErrorCode.Conflict, "errors.config_candidate_conflict");
        }
        if (confirmation?.generation) return { generation: confirmation.generation, digest: staged.input_digest };
        const latest = await client.query<{ generation: string; revision: number }>(
          "SELECT generation, revision FROM aicr_config_snapshots WHERE namespace = $1 ORDER BY revision DESC LIMIT 1 FOR UPDATE",
          [ns],
        );
        const curGen = latest.rows[0]?.generation ?? null;
        if (curGen !== input.expectedGeneration) {
          throw createSdkError(ErrorCode.Conflict, "errors.config_generation_conflict");
        }
        const nextRev = (latest.rows[0] ? Number(latest.rows[0].revision) : 0) + 1;
        const generation = `gen-${nextRev}`;
        await client.query(
          "INSERT INTO aicr_config_snapshots (namespace, generation, revision, digest, payload_json, published_at) VALUES ($1, $2, $3, $4, $5::jsonb, $6)",
          [ns, generation, nextRev, staged.input_digest, JSON.stringify(staged.payload_json), ts],
        );
        if (confirmation) {
          await client.query("UPDATE aicr_config_confirmations SET generation = $3 WHERE namespace = $1 AND candidate_id = $2",
            [ns, input.candidateId, generation]);
        } else {
          await client.query("DELETE FROM aicr_config_staged WHERE namespace = $1 AND candidate_id = $2", [ns, input.candidateId]);
        }
        return { generation, digest: staged.input_digest };
      });
      return {
        id: published.generation,
        operationId: call.operationId,
        state: "confirmed",
        at: ts,
        digest: published.digest,
      };
    },

    async history(cursor): Promise<Page<ConfigSnapshot>> {
      const afterRev = cursor ? Number.parseInt(cursor, 10) : 2_147_483_647;
      const res = await pool.query<{
        generation: string;
        revision: number;
        digest: string;
        payload_json: Readonly<Record<string, unknown>>;
        published_at: string | number;
        candidate_id: string | null;
      }>(
        `SELECT generation, revision, digest, payload_json, published_at, candidate_id
         FROM aicr_config_snapshots LEFT JOIN aicr_config_confirmations USING (namespace, generation)
         WHERE namespace = $1 AND revision < $2 ORDER BY revision DESC LIMIT 51`,
        [ns, Number.isFinite(afterRev) ? afterRev : 2_147_483_647],
      );
      const truncated = res.rows.length > 50;
      const slice = truncated ? res.rows.slice(0, 50) : res.rows;
      return {
        items: slice.map((r) => ({
          generation: r.generation,
          revision: Number(r.revision),
          digest: r.digest,
          payload: r.payload_json,
          ...(r.candidate_id ? { managed: true } : {}),
          publishedAt: Number(r.published_at),
        })),
        ...(truncated && slice.length > 0 ? { next: String(slice[slice.length - 1]!.revision) } : {}),
        snapshot: `pg-cfg:${ns}`,
        truncated,
      };
    },
  };

  function toLease(row: JobRow, leaseId: string, holderId: string, fence: number, expiresAt: number, attempts = row.attempts): QueueLease {
    return {
      job: {
        jobId: row.job_id, topic: row.topic, key: row.job_key, payload: row.payload_json,
        ...(row.reason_code ? { lastReason: row.reason_code } : {}),
        dueAt: Number(row.due_at), priority: row.priority, attempts,
      },
      leaseId, holderId, fence, expiresAt,
    };
  }

  async function finishLease(
    input: { readonly leaseId: string; readonly fence: number; readonly defer?: boolean },
    call: Call,
    status: "acked" | "queued" | "dead_letter",
    nextDueAt?: number,
    reasonCode?: string,
  ): Promise<Receipt> {
    return withTx(async (client) => {
      const { row, at } = await lockLease(client, input, call);
      await client.query(
        `UPDATE aicr_queue_jobs SET status = $3, due_at = $4, reason_code = $5, attempts = attempts - $6, lease_id = NULL, holder_id = NULL, expires_at = NULL
         WHERE namespace = $1 AND job_id = $2`,
        [ns, row.job_id, status, nextDueAt ?? row.due_at, reasonCode ?? null, status === "queued" && input.defer ? 1 : 0],
      );
      return { id: input.leaseId, operationId: call.operationId, state: "confirmed", at, digest: digestStructured(input) };
    });
  }

  const queue: Queue = {
    async enqueue(input, call) {
      return {
        ...await putJob(pool, input, workspaceKey(call)),
        operationId: call.operationId,
        state: "confirmed",
        at: await queueNow(pool),
        digest: digestStructured(input.payload ?? null),
      };
    },

    async claim(input, call) {
      const workspace = workspaceKey(call);
      if (input.allWorkspaces && (workspace !== "system" || call.scope.workspaceUid !== undefined)) {
        throw createSdkError(ErrorCode.Denied, "errors.queue_workspace");
      }
      if (input.topics?.length === 0) return null;
      return withTx(async (client) => {
        const ts = await queueNow(client);
        const res = await client.query<JobRow>(
          `SELECT * FROM aicr_queue_jobs
           WHERE namespace = $1 AND ((status = 'queued' AND due_at <= $2) OR (status = 'leased' AND expires_at <= $2))
             AND ($3::text IS NULL OR workspace = $3)
             AND ($4::text[] IS NULL OR topic = ANY($4))
           ORDER BY due_at ASC, priority DESC, job_id ASC
           LIMIT 1 FOR UPDATE SKIP LOCKED`,
          [ns, ts, input.allWorkspaces ? null : workspace, input.topics ?? null],
        );
        const row = res.rows[0];
        if (!row) return null;
        const fence = row.fence + 1;
        const attempts = row.attempts + 1;
        const leaseId = `pg-lease-${randomUUID()}`;
        const expiresAt = await queueNow(client) + input.ttlMs;
        await client.query(
          "UPDATE aicr_queue_jobs SET status = 'leased', lease_id = $1, holder_id = $2, fence = $3, attempts = $4, expires_at = $5 WHERE namespace = $6 AND job_id = $7",
          [leaseId, input.holderId, fence, attempts, expiresAt, ns, row.job_id],
        );
        return toLease(row, leaseId, input.holderId, fence, expiresAt, attempts);
      });
    },

    async renew(input, call) {
      return withTx(async (client) => {
        const { row, at } = await lockLease(client, input, call);
        const expiresAt = at + input.ttlMs;
        await client.query("UPDATE aicr_queue_jobs SET expires_at = $3 WHERE namespace = $1 AND job_id = $2", [ns, row.job_id, expiresAt]);
        return toLease(row, input.leaseId, row.holder_id, row.fence, expiresAt);
      });
    },

    async ack(input, call) {
      return finishLease(input, call, "acked");
    },

    async retry(input, call) {
      return finishLease(input, call, "queued", input.nextDueAt, input.reasonCode);
    },

    async deadLetter(input, call) {
      return finishLease(input, call, "dead_letter", undefined, input.reasonCode);
    },

    async inspect(input): Promise<QueueInspectionResult> {
      const scope = [ns, input.workspaceUid ? [input.workspaceUid] : input.workspaces ?? null];
      const where = "namespace = $1 AND ($2::text[] IS NULL OR workspace = ANY($2::text[]))";
      const status = `CASE WHEN status = 'dead_letter' THEN 'dead' WHEN status = 'acked' THEN 'completed'
        WHEN status IN ('cancelled','leased') THEN status
        WHEN attempts > 0 OR reason_code IS NOT NULL THEN 'retrying' ELSE 'queued' END`;
      const summary = { queued: 0, leased: 0, running: 0, retrying: 0, dead: 0, completed: 0 };
      const group = input.summaryOnly ? "workspace, " : "";
      const waiting = input.summaryOnly && input.waitingReason;
      const extra = waiting ? ", count(*) FILTER (WHERE status = 'queued' AND reason_code = $4) AS waiting" : "";
      const counts = await pool.query<{ workspace: string; phase: keyof typeof summary | "cancelled"; n: string; waiting?: string }>(
        `SELECT ${group}${status} AS phase, count(*) AS n${extra} FROM aicr_queue_jobs WHERE ${where}
          AND ($3::text[] IS NULL OR job_id = ANY($3::text[])) GROUP BY ${group}phase`, [...scope, input.jobIds ?? null, ...(waiting ? [waiting] : [])]);
      for (const { phase, n } of counts.rows) if (phase !== "cancelled") summary[phase] += Number(n);
      if (input.summaryOnly) return { summary, items: [],
        ...(waiting && { waitingByWorkspace: counts.rows.flatMap(row => Number(row.waiting) > 0 ? [{ workspace: row.workspace, count: Number(row.waiting) }] : []) }),
        deadByWorkspace: counts.rows
        .filter(({ phase }) => phase === "dead").map(({ workspace, n }) => ({ workspace, count: Number(n) })) };

      const { rows } = await pool.query<{
        job_id: string; topic: string; workspace: string; job_key: string; due_at: string | number; priority: number;
        attempts: number; phase: QueueJobInspection["status"]; expires_at: string | number | null;
        reason_code: string | null; run_id: string | null; unlabelled: boolean | null; total: string;
      }>(`WITH jobs AS (
          SELECT job_id, topic, workspace, job_key, due_at, priority, attempts, expires_at, reason_code,
            ${status} AS phase, CASE
              WHEN jsonb_typeof(payload_json->'runId') = 'string' THEN payload_json->>'runId'
              WHEN topic = 'review.deliver' AND strpos(job_key, ':') > 1 THEN split_part(job_key, ':', 1)
            END AS run_id,
            (topic = 'knowledge.audit' AND payload_json->'shadow'->'labels' = '[]'::jsonb) AS unlabelled
          FROM aicr_queue_jobs WHERE ${where} AND ($9::text[] IS NULL OR job_id = ANY($9::text[]))
        )
        SELECT jobs.*, count(*) OVER () AS total FROM jobs
          LEFT JOIN jsonb_to_recordset($3::jsonb) AS r(workspace text, "runId" text, rank int)
            ON r.workspace = jobs.workspace AND r."runId" = run_id
        WHERE ($4::boolean OR r.rank IS NOT NULL) AND ($5 = 'all' OR phase = $5)
          AND ($6 = '' OR strpos(lower(concat_ws(' ', jobs.workspace, job_id, topic, job_key, phase, run_id, reason_code)), $6) > 0)
        ORDER BY r.rank NULLS LAST, due_at DESC, job_id DESC LIMIT $7 OFFSET $8`,
      [...scope, JSON.stringify(input.runs ?? []), !input.onlyRuns, input.status || "all", input.query?.toLowerCase() ?? "",
        Math.min(Math.max(input.limit ?? 50, 1), 200), Math.max(0, input.offset ?? 0), input.jobIds ?? null]);
      return {
        summary, total: Number(rows[0]?.total ?? 0),
        items: rows.map((row) => ({
          jobId: row.job_id, topic: row.topic, workspace: row.workspace, key: row.job_key,
          status: row.phase, attempts: row.attempts, priority: row.priority, dueAt: Number(row.due_at),
          leaseExpiresAt: row.expires_at !== null ? Number(row.expires_at) : null, lastReason: row.reason_code,
          ...(row.run_id && { runId: row.run_id }),
          ...(row.unlabelled && { unlabelledKnowledgeShadow: true as const }),
        })),
      };
    },
    async retryDeadJob(input, call): Promise<Receipt> {
      return withTx(async (client) => {
        const at = await queueNow(client);
        const cur = await client.query<{ status: string }>(
          "SELECT status FROM aicr_queue_jobs WHERE namespace = $1 AND job_id = $2 AND workspace = $3 FOR UPDATE",
          [ns, input.jobId, input.workspaceUid],
        );
        const row = cur.rows[0];
        if (!row) throw createSdkError(ErrorCode.NotFound, "errors.queue_job_not_found");
        if (row.status !== "dead_letter") throw createSdkError(ErrorCode.Conflict, "errors.queue_job_not_dead");
        await client.query(
          `UPDATE aicr_queue_jobs SET status = 'queued', due_at = $3, lease_id = NULL, holder_id = NULL, expires_at = NULL, reason_code = 'admin_retried'
           WHERE namespace = $1 AND job_id = $2`,
          [ns, input.jobId, at],
        );
        return { id: input.jobId, operationId: call.operationId, state: "confirmed", at, digest: digestStructured(input) };
      });
    },

    async cancelJob(input, call): Promise<Receipt> {
      return withTx(async (client) => {
        const at = await queueNow(client);
        const cur = await client.query<{ status: string }>(
          "SELECT status FROM aicr_queue_jobs WHERE namespace = $1 AND job_id = $2 AND workspace = $3 FOR UPDATE",
          [ns, input.jobId, input.workspaceUid],
        );
        const row = cur.rows[0];
        if (!row) throw createSdkError(ErrorCode.NotFound, "errors.queue_job_not_found");
        if (row.status === "acked" || row.status === "cancelled") {
          throw createSdkError(ErrorCode.Conflict, "errors.queue_job_terminal");
        }
        await client.query(
          `UPDATE aicr_queue_jobs SET status = 'cancelled', lease_id = NULL, holder_id = NULL, expires_at = NULL, reason_code = 'admin_cancelled'
           WHERE namespace = $1 AND job_id = $2`,
          [ns, input.jobId],
        );
        return { id: input.jobId, operationId: call.operationId, state: "confirmed", at, digest: digestStructured(input) };
      });
    },
  };

  const sessionStore: SessionStore = {
    async issue(input): Promise<SessionRef> {
      const sessionId = `pg-sess-${randomUUID()}`;
      const principalKey = `${input.principal.domain}:${input.principal.externalId}`;
      await pool.query(
        "INSERT INTO aicr_auth_sessions (namespace, session_id, principal_key, principal_json, version, expires_at) VALUES ($1, $2, $3, $4::jsonb, 1, $5)",
        [ns, sessionId, principalKey, JSON.stringify(input.principal), input.expiresAt],
      );
      return { sessionId, principal: input.principal, version: 1, expiresAt: input.expiresAt };
    },

    async rotate(input): Promise<SessionRef> {
      return withTx(async (client) => {
        const at = now();
        const res = await client.query<{
          principal_key: string;
          principal_json: SessionRef["principal"];
          version: number;
          expires_at: string | number;
          revoked_at: string | number | null;
        }>(
          "SELECT principal_key, principal_json, version, expires_at, revoked_at FROM aicr_auth_sessions WHERE namespace = $1 AND session_id = $2 FOR UPDATE",
          [ns, input.sessionId],
        );
        const existing = res.rows[0];
        if (!existing || existing.revoked_at !== null || Number(existing.expires_at) <= at) {
          throw createSdkError(ErrorCode.Denied, "errors.session_invalid");
        }
        const curVersion = Number(existing.version);
        if (curVersion !== input.expectedVersion) {
          throw createSdkError(ErrorCode.Conflict, "errors.session_version_conflict");
        }
        const newSessionId = `pg-sess-${randomUUID()}`;
        const nextVersion = curVersion + 1;
        await client.query(
          "UPDATE aicr_auth_sessions SET revoked_at = $3 WHERE namespace = $1 AND session_id = $2",
          [ns, input.sessionId, at],
        );
        await client.query(
          "INSERT INTO aicr_auth_sessions (namespace, session_id, principal_key, principal_json, version, expires_at) VALUES ($1, $2, $3, $4::jsonb, $5, $6)",
          [ns, newSessionId, existing.principal_key, JSON.stringify(existing.principal_json), nextVersion, input.expiresAt],
        );
        return { sessionId: newSessionId, principal: existing.principal_json, version: nextVersion, expiresAt: input.expiresAt };
      });
    },

    async revoke(sessionId, call): Promise<Receipt> {
      const at = now();
      await pool.query(
        "UPDATE aicr_auth_sessions SET revoked_at = $3 WHERE namespace = $1 AND session_id = $2 AND revoked_at IS NULL",
        [ns, sessionId, at],
      );
      return { id: sessionId, operationId: call.operationId, state: "confirmed", at, digest: digestStructured({ sessionId }) };
    },

    async invalidatePrincipal(principalKey, call): Promise<Receipt> {
      const at = now();
      await pool.query(
        "UPDATE aicr_auth_sessions SET revoked_at = $3 WHERE namespace = $1 AND principal_key = $2 AND revoked_at IS NULL",
        [ns, principalKey, at],
      );
      return { id: principalKey, operationId: call.operationId, state: "confirmed", at, digest: digestStructured({ principalKey }) };
    },

    async sweep(beforeMs, call): Promise<Receipt> {
      const at = now();
      const res = await pool.query(
        "DELETE FROM aicr_auth_sessions WHERE namespace = $1 AND (expires_at <= $2 OR (revoked_at IS NOT NULL AND revoked_at <= $2))",
        [ns, beforeMs],
      );
      return { id: `pg-sweep-${at}`, operationId: call.operationId, state: "confirmed", at, digest: digestStructured({ deleted: res.rowCount ?? 0 }) };
    },
  };

  async function ensureSchema(): Promise<void> {
    await withTx(async (client) => {
      // All replicas share the same tables even when their data namespaces differ.
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", ["aicr:platform-schema"]);
      await client.query(POSTGRES_PLATFORM_SCHEMA_SQL);
    });
  }

  return {
    stateStore,
    configStore,
    queue,
    sessionStore,
    ensureSchema,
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
    ctx.provide(Port.SessionStore, "postgres" as ContributionId, bundle.sessionStore);
  },
});

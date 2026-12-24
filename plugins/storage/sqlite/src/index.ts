import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

import Database from "better-sqlite3";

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
import type { SessionRef, SessionStore } from "@aicr/plugin-sdk/contracts/auth";
import type {
  ConfigSnapshot,
  ConfigStore,
  Queue,
  QueueJob,
  QueueLease,
  StateRow,
  StateStore,
  StorageCapabilityReport,
} from "@aicr/plugin-sdk/contracts/storage";

export interface SqliteStorageConfig {
  readonly dbPath: string;
  readonly now?: () => number;
  readonly capabilityOverrides?: Partial<StorageCapabilityReport>;
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS platform_schema_migrations (
  schema_name TEXT PRIMARY KEY,
  revision INTEGER NOT NULL,
  applied_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS state_rows (
  collection TEXT NOT NULL,
  row_key TEXT NOT NULL,
  version INTEGER NOT NULL,
  fence INTEGER NOT NULL DEFAULT 0,
  value_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (collection, row_key)
);

CREATE TABLE IF NOT EXISTS state_outbox (
  outbox_key TEXT PRIMARY KEY,
  topic TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  due_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  dispatched_at INTEGER
);

CREATE TABLE IF NOT EXISTS config_staged (
  candidate_id TEXT PRIMARY KEY,
  operation_id TEXT UNIQUE NOT NULL,
  input_digest TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS config_snapshots (
  generation TEXT PRIMARY KEY,
  revision INTEGER UNIQUE NOT NULL,
  digest TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  published_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS config_head (
  head_id INTEGER PRIMARY KEY CHECK (head_id = 1),
  active_generation TEXT
);
INSERT OR IGNORE INTO config_head (head_id, active_generation) VALUES (1, NULL);

CREATE TABLE IF NOT EXISTS queue_jobs (
  job_id TEXT PRIMARY KEY,
  topic TEXT NOT NULL,
  dedup_key TEXT UNIQUE NOT NULL,
  payload_json TEXT NOT NULL,
  due_at INTEGER NOT NULL,
  priority INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'queued',
  lease_id TEXT,
  holder_id TEXT,
  fence INTEGER NOT NULL DEFAULT 0,
  lease_expires_at INTEGER,
  last_reason TEXT,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_queue_claim ON queue_jobs (status, due_at, priority DESC, job_id ASC);

CREATE TABLE IF NOT EXISTS auth_sessions (
  session_id TEXT PRIMARY KEY,
  principal_key TEXT NOT NULL,
  principal_json TEXT NOT NULL,
  version INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_auth_sessions_principal ON auth_sessions (principal_key);
`;

export interface SqliteStorageBundle {
  readonly db: Database.Database;
  readonly stateStore: StateStore;
  readonly configStore: ConfigStore;
  readonly queue: Queue;
  readonly sessionStore: SessionStore;
  listPendingOutbox(limit?: number): readonly {
    readonly key: string;
    readonly topic: string;
    readonly payload: unknown;
    readonly dueAt: number;
  }[];
  markOutboxDispatched(key: string): void;
  close(): void;
}

export function createSqliteStorageBundle(config: SqliteStorageConfig): SqliteStorageBundle {
  if (config.dbPath !== ":memory:") {
    mkdirSync(dirname(config.dbPath), { recursive: true });
  }
  const db = new Database(config.dbPath);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  db.pragma("busy_timeout = 5000");
  db.exec(SCHEMA_SQL);

  const now = config.now ?? Date.now;

  // Initialize core schema revision if absent.
  db.prepare(
    "INSERT OR IGNORE INTO platform_schema_migrations (schema_name, revision, applied_at) VALUES (?, ?, ?)",
  ).run("platform_core", 1, now());

  const readStmt = db.prepare(
    "SELECT row_key, version, fence, value_json, updated_at FROM state_rows WHERE collection = ? AND row_key = ?",
  );
  const scanStmt = db.prepare(
    "SELECT row_key, version, fence, value_json, updated_at FROM state_rows WHERE collection = ? AND row_key >= ? AND row_key > ? ORDER BY row_key ASC LIMIT ?",
  );
  const putStmt = db.prepare(
    "INSERT INTO state_rows (collection, row_key, version, fence, value_json, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(collection, row_key) DO UPDATE SET version = excluded.version, fence = excluded.fence, value_json = excluded.value_json, updated_at = excluded.updated_at",
  );
  const deleteStmt = db.prepare("DELETE FROM state_rows WHERE collection = ? AND row_key = ?");
  const insertOutboxStmt = db.prepare(
    "INSERT OR IGNORE INTO state_outbox (outbox_key, topic, payload_json, due_at, created_at) VALUES (?, ?, ?, ?, ?)",
  );

  const commitTx = db.transaction(
    (input: {
      readonly preconditions: readonly {
        readonly collection: string;
        readonly key: string;
        readonly expectedVersion: number | null;
        readonly expectedFence?: number;
      }[];
      readonly mutations: readonly {
        readonly collection: string;
        readonly op: "put" | "delete";
        readonly key: string;
        readonly value?: unknown;
        readonly expectedVersion?: number | null;
      }[];
      readonly outbox?: readonly {
        readonly key: string;
        readonly topic: string;
        readonly payload: unknown;
        readonly dueAt: number;
      }[];
      readonly fence: number;
      readonly at: number;
    }) => {
      for (const pre of input.preconditions) {
        const existing = readStmt.get(pre.collection, pre.key) as
          | { readonly version: number; readonly fence: number }
          | undefined;
        if (pre.expectedVersion === null) {
          if (existing) {
            throw createSdkError(ErrorCode.Conflict, "errors.state_already_exists", {
              args: { collection: pre.collection, key: pre.key },
            });
          }
        } else {
          if (!existing || existing.version !== pre.expectedVersion) {
            throw createSdkError(ErrorCode.Conflict, "errors.state_version_mismatch", {
              args: {
                collection: pre.collection,
                key: pre.key,
                expected: pre.expectedVersion,
                actual: existing?.version ?? -1,
              },
            });
          }
          if (pre.expectedFence !== undefined && existing.fence > pre.expectedFence) {
            throw createSdkError(ErrorCode.LostLease, "errors.state_stale_fence", {
              args: { collection: pre.collection, key: pre.key, expectedFence: pre.expectedFence, actualFence: existing.fence },
            });
          }
        }
      }

      for (const mut of input.mutations) {
        const existing = readStmt.get(mut.collection, mut.key) as
          | { readonly version: number; readonly fence: number }
          | undefined;
        if (mut.expectedVersion !== undefined) {
          if (mut.expectedVersion === null && existing) {
            throw createSdkError(ErrorCode.Conflict, "errors.state_already_exists", {
              args: { collection: mut.collection, key: mut.key },
            });
          }
          if (mut.expectedVersion !== null && existing?.version !== mut.expectedVersion) {
            throw createSdkError(ErrorCode.Conflict, "errors.state_version_mismatch", {
              args: { collection: mut.collection, key: mut.key },
            });
          }
        }
        if (existing && input.fence > 0 && existing.fence > input.fence) {
          throw createSdkError(ErrorCode.LostLease, "errors.state_stale_fence", {
            args: { collection: mut.collection, key: mut.key },
          });
        }
        if (mut.op === "delete") {
          deleteStmt.run(mut.collection, mut.key);
        } else {
          const nextVersion = (existing?.version ?? 0) + 1;
          const nextFence = Math.max(existing?.fence ?? 0, input.fence);
          putStmt.run(
            mut.collection,
            mut.key,
            nextVersion,
            nextFence,
            JSON.stringify(mut.value ?? null),
            input.at,
          );
        }
      }

      for (const entry of input.outbox ?? []) {
        insertOutboxStmt.run(
          entry.key,
          entry.topic,
          JSON.stringify(entry.payload ?? null),
          entry.dueAt,
          input.at,
        );
      }
    },
  );

  const stateStore: StateStore = {
    async read<T = unknown>(input: { readonly collection: string; readonly key: string; readonly version?: number }): Promise<StateRow<T> | null> {
      const row = readStmt.get(input.collection, input.key) as
        | { readonly row_key: string; readonly version: number; readonly fence: number; readonly value_json: string; readonly updated_at: number }
        | undefined;
      if (!row) return null;
      if (input.version !== undefined && row.version !== input.version) return null;
      return {
        key: row.row_key,
        version: row.version,
        fence: row.fence,
        value: JSON.parse(row.value_json) as T,
        updatedAt: row.updated_at,
      };
    },

    async scan<T = unknown>(input: { readonly collection: string; readonly prefix?: string; readonly cursor?: string; readonly limit?: number }): Promise<Page<StateRow<T>>> {
      const limit = Math.min(Math.max(input.limit ?? 100, 1), 1000);
      const prefix = input.prefix ?? "";
      const afterKey = input.cursor ?? "";
      const rows = scanStmt.all(input.collection, prefix, afterKey, limit + 1) as {
        readonly row_key: string;
        readonly version: number;
        readonly fence: number;
        readonly value_json: string;
        readonly updated_at: number;
      }[];
      const filtered = prefix ? rows.filter((r) => r.row_key.startsWith(prefix)) : rows;
      const truncated = filtered.length > limit;
      const slice = truncated ? filtered.slice(0, limit) : filtered;
      return {
        items: slice.map((r) => ({
          key: r.row_key,
          version: r.version,
          fence: r.fence,
          value: JSON.parse(r.value_json) as T,
          updatedAt: r.updated_at,
        })),
        ...(truncated && slice.length > 0 ? { next: slice[slice.length - 1]!.row_key } : {}),
        snapshot: `sqlite:${input.collection}:${now()}`,
        truncated,
      };
    },

    async commit(input, call): Promise<Receipt> {
      const at = now();
      commitTx({
        preconditions: input.preconditions,
        mutations: input.mutations,
        ...(input.outbox ? { outbox: input.outbox } : {}),
        fence: call.fence,
        at,
      });
      return {
        id: `tx-${randomUUID()}`,
        operationId: call.operationId,
        state: "confirmed",
        at,
        digest: digestStructured({ mutations: input.mutations.length, outbox: input.outbox?.length ?? 0 }),
      };
    },

    async migrate(input): Promise<{ readonly revision: number }> {
      const existing = db
        .prepare("SELECT revision FROM platform_schema_migrations WHERE schema_name = ?")
        .get(input.schema) as { readonly revision: number } | undefined;
      const current = existing?.revision ?? 0;
      if (current > input.expected) {
        throw createSdkError(ErrorCode.Conflict, "errors.schema_revision_ahead", {
          args: { schema: input.schema, current, expected: input.expected },
        });
      }
      db.prepare(
        "INSERT INTO platform_schema_migrations (schema_name, revision, applied_at) VALUES (?, ?, ?) ON CONFLICT(schema_name) DO UPDATE SET revision = excluded.revision, applied_at = excluded.applied_at",
      ).run(input.schema, input.expected, now());
      return { revision: input.expected };
    },

    async capabilities(): Promise<StorageCapabilityReport> {
      const base: StorageCapabilityReport = {
        backendId: "sqlite",
        independentRevocation: true,
        expiryDecryptionDenied: true,
        historyPurgeSupported: true,
        externalDeletionLedger: true,
        eligibleForPrivateContent: true,
        missingCapabilities: [],
        ...(config.capabilityOverrides ?? {}),
      };
      const missing: string[] = [];
      if (!base.independentRevocation) missing.push("independentRevocation");
      if (!base.expiryDecryptionDenied) missing.push("expiryDecryptionDenied");
      if (!base.historyPurgeSupported) missing.push("historyPurgeSupported");
      if (!base.externalDeletionLedger) missing.push("externalDeletionLedger");
      return {
        ...base,
        missingCapabilities: missing,
        eligibleForPrivateContent: missing.length === 0,
      };
    },
  };

  const configStore: ConfigStore = {
    async get(generation): Promise<ConfigSnapshot | null> {
      const row = db
        .prepare("SELECT generation, revision, digest, payload_json, published_at FROM config_snapshots WHERE generation = ?")
        .get(generation) as
        | { readonly generation: string; readonly revision: number; readonly digest: string; readonly payload_json: string; readonly published_at: number }
        | undefined;
      if (!row) return null;
      return {
        generation: row.generation,
        revision: row.revision,
        digest: row.digest,
        payload: JSON.parse(row.payload_json) as Record<string, unknown>,
        publishedAt: row.published_at,
      };
    },

    async stage(change): Promise<{ readonly candidateId: string; readonly digest: string }> {
      const existing = db
        .prepare("SELECT candidate_id, input_digest FROM config_staged WHERE operation_id = ?")
        .get(change.operationId) as { readonly candidate_id: string; readonly input_digest: string } | undefined;
      if (existing) {
        if (existing.input_digest !== change.inputDigest) {
          throw createSdkError(ErrorCode.Conflict, "errors.config_stage_conflict", {
            args: { operationId: change.operationId },
          });
        }
        return { candidateId: existing.candidate_id, digest: existing.input_digest };
      }
      const candidateId = `cand-${randomUUID()}`;
      db.prepare(
        "INSERT INTO config_staged (candidate_id, operation_id, input_digest, payload_json, created_at) VALUES (?, ?, ?, ?, ?)",
      ).run(candidateId, change.operationId, change.inputDigest, JSON.stringify(change.payload), now());
      return { candidateId, digest: change.inputDigest };
    },

    async publish(input, call): Promise<Receipt> {
      const at = now();
      const publishTx = db.transaction(() => {
        const staged = db
          .prepare("SELECT candidate_id, input_digest, payload_json FROM config_staged WHERE candidate_id = ?")
          .get(input.candidateId) as { readonly candidate_id: string; readonly input_digest: string; readonly payload_json: string } | undefined;
        if (!staged) {
          throw createSdkError(ErrorCode.NotFound, "errors.config_candidate_not_found", {
            args: { candidateId: input.candidateId },
          });
        }
        const head = db.prepare("SELECT active_generation FROM config_head WHERE head_id = 1").get() as {
          readonly active_generation: string | null;
        };
        if (head.active_generation !== input.expectedGeneration) {
          throw createSdkError(ErrorCode.Conflict, "errors.config_head_cas_conflict", {
            args: { expected: input.expectedGeneration ?? "null", actual: head.active_generation ?? "null" },
          });
        }
        const maxRevRow = db.prepare("SELECT COALESCE(MAX(revision), 0) AS rev FROM config_snapshots").get() as { readonly rev: number };
        const nextRev = maxRevRow.rev + 1;
        const generation = `gen-${nextRev}`;
        db.prepare(
          "INSERT INTO config_snapshots (generation, revision, digest, payload_json, published_at) VALUES (?, ?, ?, ?, ?)",
        ).run(generation, nextRev, staged.input_digest, staged.payload_json, at);
        db.prepare("UPDATE config_head SET active_generation = ? WHERE head_id = 1").run(generation);
        return { generation, digest: staged.input_digest };
      });
      const published = publishTx();
      return {
        id: published.generation,
        operationId: call.operationId,
        state: "confirmed",
        at,
        digest: published.digest,
      };
    },

    async history(cursor): Promise<Page<ConfigSnapshot>> {
      const afterRev = cursor ? Number.parseInt(cursor, 10) : Number.MAX_SAFE_INTEGER;
      const rows = db
        .prepare("SELECT generation, revision, digest, payload_json, published_at FROM config_snapshots WHERE revision < ? ORDER BY revision DESC LIMIT 51")
        .all(afterRev) as {
          readonly generation: string;
          readonly revision: number;
          readonly digest: string;
          readonly payload_json: string;
          readonly published_at: number;
        }[];
      const truncated = rows.length > 50;
      const slice = truncated ? rows.slice(0, 50) : rows;
      return {
        items: slice.map((r) => ({
          generation: r.generation,
          revision: r.revision,
          digest: r.digest,
          payload: JSON.parse(r.payload_json) as Record<string, unknown>,
          publishedAt: r.published_at,
        })),
        ...(truncated && slice.length > 0 ? { next: String(slice[slice.length - 1]!.revision) } : {}),
        snapshot: `config-history:${now()}`,
        truncated,
      };
    },
  };

  const queue: Queue = {
    async enqueue(input, call): Promise<Receipt> {
      const at = now();
      const existing = db
        .prepare("SELECT job_id, payload_json FROM queue_jobs WHERE dedup_key = ?")
        .get(input.key) as { readonly job_id: string; readonly payload_json: string } | undefined;
      if (existing) {
        return {
          id: existing.job_id,
          operationId: call.operationId,
          state: "confirmed",
          at,
          digest: digestStructured(existing.payload_json),
          reasonCode: "deduplicated",
        };
      }
      const jobId = `job-${randomUUID()}`;
      const payloadJson = JSON.stringify(input.payload ?? null);
      db.prepare(
        "INSERT INTO queue_jobs (job_id, topic, dedup_key, payload_json, due_at, priority, attempts, status, fence, updated_at) VALUES (?, ?, ?, ?, ?, ?, 0, 'queued', 0, ?)",
      ).run(jobId, input.topic, input.key, payloadJson, input.dueAt, input.priority ?? 0, at);
      return {
        id: jobId,
        operationId: call.operationId,
        state: "confirmed",
        at,
        digest: digestStructured(payloadJson),
      };
    },

    async claim(input): Promise<QueueLease | null> {
      const at = now();
      const claimTx = db.transaction((): QueueLease | null => {
        // Claim either due queued jobs OR expired running leases (takeover increments fence!).
        const topicFilter = input.topics && input.topics.length > 0
          ? `AND topic IN (${input.topics.map(() => "?").join(",")})`
          : "";
        const params: unknown[] = [at, at, ...(input.topics ?? [])];
        const row = db
          .prepare(
            `SELECT job_id, topic, dedup_key, payload_json, due_at, priority, attempts, fence
             FROM queue_jobs
             WHERE ((status = 'queued' AND due_at <= ?) OR (status = 'running' AND lease_expires_at <= ?))
             ${topicFilter}
             ORDER BY priority DESC, due_at ASC, job_id ASC
             LIMIT 1`,
          )
          .get(...params) as
          | {
              readonly job_id: string;
              readonly topic: string;
              readonly dedup_key: string;
              readonly payload_json: string;
              readonly due_at: number;
              readonly priority: number;
              readonly attempts: number;
              readonly fence: number;
            }
          | undefined;
        if (!row) return null;

        const nextFence = row.fence + 1;
        const nextAttempts = row.attempts + 1;
        const leaseId = `lease-${randomUUID()}`;
        const expiresAt = at + input.ttlMs;
        db.prepare(
          "UPDATE queue_jobs SET status = 'running', lease_id = ?, holder_id = ?, fence = ?, attempts = ?, lease_expires_at = ?, updated_at = ? WHERE job_id = ?",
        ).run(leaseId, input.holderId, nextFence, nextAttempts, expiresAt, at, row.job_id);

        const job: QueueJob = {
          jobId: row.job_id,
          topic: row.topic,
          key: row.dedup_key,
          payload: JSON.parse(row.payload_json),
          dueAt: row.due_at,
          priority: row.priority,
          attempts: nextAttempts,
        };
        return { job, leaseId, holderId: input.holderId, fence: nextFence, expiresAt };
      });
      return claimTx();
    },

    async renew(input): Promise<QueueLease> {
      const at = now();
      const row = db
        .prepare("SELECT job_id, topic, dedup_key, payload_json, due_at, priority, attempts, holder_id, fence FROM queue_jobs WHERE lease_id = ? AND status = 'running'")
        .get(input.leaseId) as
        | {
            readonly job_id: string;
            readonly topic: string;
            readonly dedup_key: string;
            readonly payload_json: string;
            readonly due_at: number;
            readonly priority: number;
            readonly attempts: number;
            readonly holder_id: string;
            readonly fence: number;
          }
        | undefined;
      if (!row || row.fence !== input.fence) {
        throw createSdkError(ErrorCode.LostLease, "errors.queue_stale_lease", { args: { leaseId: input.leaseId } });
      }
      const expiresAt = at + input.ttlMs;
      db.prepare("UPDATE queue_jobs SET lease_expires_at = ?, updated_at = ? WHERE lease_id = ? AND fence = ?").run(
        expiresAt,
        at,
        input.leaseId,
        input.fence,
      );
      return {
        job: {
          jobId: row.job_id,
          topic: row.topic,
          key: row.dedup_key,
          payload: JSON.parse(row.payload_json),
          dueAt: row.due_at,
          priority: row.priority,
          attempts: row.attempts,
        },
        leaseId: input.leaseId,
        holderId: row.holder_id,
        fence: row.fence,
        expiresAt,
      };
    },

    async ack(input, call): Promise<Receipt> {
      const at = now();
      const res = db
        .prepare("UPDATE queue_jobs SET status = 'completed', updated_at = ? WHERE lease_id = ? AND fence = ? AND status = 'running'")
        .run(at, input.leaseId, input.fence);
      if (res.changes !== 1) {
        throw createSdkError(ErrorCode.LostLease, "errors.queue_stale_lease", { args: { leaseId: input.leaseId } });
      }
      return { id: input.leaseId, operationId: call.operationId, state: "confirmed", at, digest: digestStructured(input) };
    },

    async retry(input, call): Promise<Receipt> {
      const at = now();
      const res = db
        .prepare("UPDATE queue_jobs SET status = 'queued', due_at = ?, last_reason = ?, lease_id = NULL, lease_expires_at = NULL, updated_at = ? WHERE lease_id = ? AND fence = ? AND status = 'running'")
        .run(input.nextDueAt, input.reasonCode, at, input.leaseId, input.fence);
      if (res.changes !== 1) {
        throw createSdkError(ErrorCode.LostLease, "errors.queue_stale_lease", { args: { leaseId: input.leaseId } });
      }
      return { id: input.leaseId, operationId: call.operationId, state: "confirmed", at, digest: digestStructured(input) };
    },

    async deadLetter(input, call): Promise<Receipt> {
      const at = now();
      const res = db
        .prepare("UPDATE queue_jobs SET status = 'dead_letter', last_reason = ?, updated_at = ? WHERE lease_id = ? AND fence = ? AND status = 'running'")
        .run(input.reasonCode, at, input.leaseId, input.fence);
      if (res.changes !== 1) {
        throw createSdkError(ErrorCode.LostLease, "errors.queue_stale_lease", { args: { leaseId: input.leaseId } });
      }
      return { id: input.leaseId, operationId: call.operationId, state: "confirmed", at, digest: digestStructured(input) };
    },
  };

  const sessionStore: SessionStore = {
    async issue(input): Promise<SessionRef> {
      const sessionId = `sess-${randomUUID()}`;
      const principalKey = `${input.principal.domain}:${input.principal.externalId}`;
      db.prepare(
        "INSERT INTO auth_sessions (session_id, principal_key, principal_json, version, expires_at) VALUES (?, ?, ?, 1, ?)",
      ).run(sessionId, principalKey, JSON.stringify(input.principal), input.expiresAt);
      return { sessionId, principal: input.principal, version: 1, expiresAt: input.expiresAt };
    },

    async rotate(input): Promise<SessionRef> {
      const at = now();
      const existing = db
        .prepare("SELECT principal_key, principal_json, version, expires_at, revoked_at FROM auth_sessions WHERE session_id = ?")
        .get(input.sessionId) as
        | { readonly principal_key: string; readonly principal_json: string; readonly version: number; readonly expires_at: number; readonly revoked_at: number | null }
        | undefined;
      if (!existing || existing.revoked_at !== null || existing.expires_at <= at) {
        throw createSdkError(ErrorCode.Denied, "errors.session_invalid");
      }
      if (existing.version !== input.expectedVersion) {
        throw createSdkError(ErrorCode.Conflict, "errors.session_version_conflict");
      }
      const newSessionId = `sess-${randomUUID()}`;
      const nextVersion = existing.version + 1;
      const rotateTx = db.transaction(() => {
        db.prepare("UPDATE auth_sessions SET revoked_at = ? WHERE session_id = ?").run(at, input.sessionId);
        db.prepare(
          "INSERT INTO auth_sessions (session_id, principal_key, principal_json, version, expires_at) VALUES (?, ?, ?, ?, ?)",
        ).run(newSessionId, existing.principal_key, existing.principal_json, nextVersion, input.expiresAt);
      });
      rotateTx();
      return {
        sessionId: newSessionId,
        principal: JSON.parse(existing.principal_json) as SessionRef["principal"],
        version: nextVersion,
        expiresAt: input.expiresAt,
      };
    },

    async revoke(sessionId, call): Promise<Receipt> {
      const at = now();
      db.prepare("UPDATE auth_sessions SET revoked_at = ? WHERE session_id = ? AND revoked_at IS NULL").run(at, sessionId);
      return { id: sessionId, operationId: call.operationId, state: "confirmed", at, digest: digestStructured({ sessionId }) };
    },

    async invalidatePrincipal(principalKey, call): Promise<Receipt> {
      const at = now();
      db.prepare("UPDATE auth_sessions SET revoked_at = ? WHERE principal_key = ? AND revoked_at IS NULL").run(at, principalKey);
      return { id: principalKey, operationId: call.operationId, state: "confirmed", at, digest: digestStructured({ principalKey }) };
    },

    async sweep(beforeMs, call): Promise<Receipt> {
      const at = now();
      const res = db.prepare("DELETE FROM auth_sessions WHERE expires_at <= ? OR (revoked_at IS NOT NULL AND revoked_at <= ?)").run(beforeMs, beforeMs);
      return { id: `sweep-${at}`, operationId: call.operationId, state: "confirmed", at, digest: digestStructured({ deleted: res.changes }) };
    },
  };

  return {
    db,
    stateStore,
    configStore,
    queue,
    sessionStore,
    listPendingOutbox(limit = 100) {
      const rows = db
        .prepare("SELECT outbox_key, topic, payload_json, due_at FROM state_outbox WHERE dispatched_at IS NULL ORDER BY due_at ASC LIMIT ?")
        .all(limit) as { readonly outbox_key: string; readonly topic: string; readonly payload_json: string; readonly due_at: number }[];
      return rows.map((r) => ({
        key: r.outbox_key,
        topic: r.topic,
        payload: JSON.parse(r.payload_json),
        dueAt: r.due_at,
      }));
    },
    markOutboxDispatched(key: string) {
      db.prepare("UPDATE state_outbox SET dispatched_at = ? WHERE outbox_key = ?").run(now(), key);
    },
    close() {
      db.close();
    },
  };
}

export default definePlugin<SqliteStorageConfig>({
  async activate(ctx) {
    const bundle = createSqliteStorageBundle(ctx.config);
    await ctx.effect(() => () => {
      bundle.close();
    });
    ctx.provide(Port.StateStore, "sqlite" as ContributionId, bundle.stateStore);
    ctx.provide(Port.ConfigStore, "sqlite" as ContributionId, bundle.configStore);
    ctx.provide(Port.Queue, "sqlite" as ContributionId, bundle.queue);
    ctx.provide(Port.SessionStore, "sqlite" as ContributionId, bundle.sessionStore);
  },
});

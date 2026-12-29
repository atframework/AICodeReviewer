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
  QueueJob,
  QueueJobInspection,
  QueueLease,
  StateCommit,
  StateRow,
  StateStore,
  StorageCapabilityReport,
} from "@aicr/plugin-sdk/contracts/storage";

export interface SqliteStorageConfig {
  readonly dbPath: string;
  /** Open an existing store without bootstrapping or migrating it (offline previews). */
  readonly readOnly?: boolean;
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

CREATE TABLE IF NOT EXISTS config_staged (
  candidate_id TEXT PRIMARY KEY,
  operation_id TEXT UNIQUE NOT NULL,
  input_digest TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS config_confirmations (
  candidate_id TEXT PRIMARY KEY,
  generation TEXT UNIQUE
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
  workspace TEXT NOT NULL,
  dedup_key TEXT NOT NULL,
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
  updated_at INTEGER NOT NULL,
  UNIQUE (workspace, topic, dedup_key)
);
CREATE INDEX IF NOT EXISTS idx_queue_claim ON queue_jobs (status, due_at, priority DESC, job_id ASC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_queue_lease ON queue_jobs (lease_id);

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
  close(): void;
}

interface JobRow {
  readonly job_id: string;
  readonly last_reason: string | null;
  readonly topic: string;
  readonly dedup_key: string;
  readonly payload_json: string;
  readonly due_at: number;
  readonly priority: number;
  readonly attempts: number;
  readonly fence: number;
  readonly holder_id: string;
}

export function createSqliteStorageBundle(config: SqliteStorageConfig): SqliteStorageBundle {
  if (!config.readOnly && config.dbPath !== ":memory:") {
    mkdirSync(dirname(config.dbPath), { recursive: true });
  }
  const db = new Database(config.dbPath, { readonly: config.readOnly === true });
  db.pragma("foreign_keys = ON");
  db.pragma("busy_timeout = 5000");
  const now = config.now ?? Date.now;
  if (!config.readOnly) {
    db.pragma("journal_mode = WAL");
    db.exec(SCHEMA_SQL);
    // Initialize core schema revision if absent.
    db.prepare(
      "INSERT OR IGNORE INTO platform_schema_migrations (schema_name, revision, applied_at) VALUES (?, ?, ?)",
    ).run("platform_core", 1, now());
  }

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
  const dbTime = db.prepare("SELECT CAST(unixepoch('subsec') * 1000 AS INTEGER) AS value");
  const queueNow = config.now ?? (() => (dbTime.get() as { value: number }).value);
  const workspaceKey = (call: Call) => call.scope.workspaceUid ?? call.scope.workspaceId;

  function putJob(entry: OutboxEntry, workspace: string, at: number) {
    const payloadJson = JSON.stringify(entry.payload ?? null);
    const existing = db.prepare(
      "SELECT job_id, payload_json FROM queue_jobs WHERE workspace = ? AND topic = ? AND dedup_key = ?",
    ).get(workspace, entry.topic, entry.key) as { job_id: string; payload_json: string } | undefined;
    if (existing) {
      if (digestStructured(JSON.parse(existing.payload_json)) !== digestStructured(JSON.parse(payloadJson))) {
        throw createSdkError(ErrorCode.Conflict, "errors.queue_key_conflict");
      }
      return { id: existing.job_id, reasonCode: "deduplicated" };
    }
    const id = `job-${randomUUID()}`;
    db.prepare(
      "INSERT INTO queue_jobs (job_id, workspace, topic, dedup_key, payload_json, due_at, priority, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(id, workspace, entry.topic, entry.key, payloadJson, entry.dueAt, entry.priority ?? 0, at);
    return { id };
  }

  function activeLease(lease: { leaseId: string; fence: number }, workspace: string, at: number): JobRow {
    const row = db.prepare(
      "SELECT * FROM queue_jobs WHERE workspace = ? AND lease_id = ? AND fence = ? AND status = 'running' AND lease_expires_at > ?",
    ).get(workspace, lease.leaseId, lease.fence, at) as JobRow | undefined;
    if (!row) throw createSdkError(ErrorCode.LostLease, "errors.queue_stale_lease");
    return row;
  }

  const commitTx = db.transaction((input: StateCommit, call: Call) => {
    const at = queueNow();
    const lease = call.queueLease ?? input.lease;
    if (lease) {
      const row = activeLease(lease, workspaceKey(call), at);
      if (row.job_id !== lease.jobId || row.holder_id !== lease.holderId || row.fence !== call.fence) {
        throw createSdkError(ErrorCode.LostLease, "errors.queue_stale_lease");
      }
    }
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
        if (pre.expectedFence !== undefined && existing.fence !== pre.expectedFence) {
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
      if (!lease && existing && call.fence > 0 && existing.fence > call.fence) {
        throw createSdkError(ErrorCode.LostLease, "errors.state_stale_fence", {
          args: { collection: mut.collection, key: mut.key },
        });
      }
      if (mut.op === "delete") {
        deleteStmt.run(mut.collection, mut.key);
      } else {
        const nextVersion = (existing?.version ?? 0) + 1;
        const nextFence = Math.max(existing?.fence ?? 0, call.fence);
        putStmt.run(
          mut.collection,
          mut.key,
          nextVersion,
          nextFence,
          JSON.stringify(mut.value ?? null),
          at,
        );
      }
    }

    // The job row is the outbox record and can be claimed after this transaction commits.
    for (const entry of input.outbox ?? []) putJob(entry, workspaceKey(call), at);
    if (lease) activeLease(lease, workspaceKey(call), queueNow());
    return at;
  });

  const stateStore: StateStore = {
    async scanSizes({ collection, cursor, limit }) {
      return db.prepare(`SELECT row_key AS key, length(CAST(value_json AS BLOB)) AS bytes,
        json_extract(value_json, '$.workspaceUid') AS workspace FROM state_rows
        WHERE collection = ? AND row_key > ? ORDER BY row_key LIMIT ?`)
        .all(collection, cursor ?? "", Math.min(Math.max(limit, 1), 200)) as { key: string; bytes: number; workspace: string | null }[];
    },

    async scanVersions({ collection, cursor, limit }) {
      return db.prepare(
        "SELECT row_key AS key, version, updated_at AS updatedAt FROM state_rows WHERE collection = ? AND row_key > ? ORDER BY row_key LIMIT ?",
      ).all(collection, cursor ?? "", Math.min(Math.max(limit, 1), 1000)) as Pick<StateRow, "key" | "version" | "updatedAt">[];
    },

    async readMany<T = unknown>({ collection, keys }: { collection: string; keys: readonly string[] }) {
      const rows = db.prepare(
        "SELECT row_key, version, fence, value_json, updated_at FROM state_rows WHERE collection = ? AND row_key IN (SELECT value FROM json_each(?))",
      ).all(collection, JSON.stringify(keys)) as { row_key: string; version: number; fence: number; value_json: string; updated_at: number }[];
      return rows.map((r) => ({
        key: r.row_key, version: r.version, fence: r.fence, value: JSON.parse(r.value_json) as T, updatedAt: r.updated_at,
      }));
    },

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
      const at = commitTx.immediate(input, call);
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
    async head() {
      const row = db.prepare("SELECT active_generation FROM config_head WHERE head_id = 1").get() as { active_generation: string | null };
      return row.active_generation;
    },

    async candidate(candidateId) {
      const row = db.prepare(`SELECT input_digest, payload_json, generation
        FROM config_staged JOIN config_confirmations USING (candidate_id) WHERE candidate_id = ?`)
        .get(candidateId) as { input_digest: string; payload_json: string; generation: string | null } | undefined;
      return row ? { digest: row.input_digest, payload: JSON.parse(row.payload_json), generation: row.generation } : null;
    },

    async get(generation): Promise<ConfigSnapshot | null> {
      const row = db
        .prepare(`SELECT generation, revision, digest, payload_json, published_at, candidate_id
          FROM config_snapshots LEFT JOIN config_confirmations USING (generation) WHERE generation = ?`)
        .get(generation) as
        | { readonly generation: string; readonly revision: number; readonly digest: string; readonly payload_json: string; readonly published_at: number; candidate_id: string | null }
        | undefined;
      if (!row) return null;
      return {
        generation: row.generation,
        revision: row.revision,
        digest: row.digest,
        payload: JSON.parse(row.payload_json) as Record<string, unknown>,
        ...(row.candidate_id ? { managed: true } : {}),
        publishedAt: row.published_at,
      };
    },

    async stage(change): Promise<{ readonly candidateId: string; readonly digest: string }> {
      return db.transaction(() => {
        const existing = db
          .prepare(`SELECT candidate_id, input_digest, config_confirmations.candidate_id AS managed
            FROM config_staged LEFT JOIN config_confirmations USING (candidate_id) WHERE operation_id = ?`)
          .get(change.operationId) as { candidate_id: string; input_digest: string; managed: string | null } | undefined;
        if (existing) {
          if (existing.input_digest !== change.inputDigest || Boolean(existing.managed) !== Boolean(change.managed)) {
            throw createSdkError(ErrorCode.Conflict, "errors.config_stage_conflict");
          }
          return { candidateId: existing.candidate_id, digest: existing.input_digest };
        }
        const candidateId = `cand-${randomUUID()}`;
        db.prepare(
          "INSERT INTO config_staged (candidate_id, operation_id, input_digest, payload_json, created_at) VALUES (?, ?, ?, ?, ?)",
        ).run(candidateId, change.operationId, change.inputDigest, JSON.stringify(change.payload), now());
        if (change.managed) db.prepare("INSERT INTO config_confirmations (candidate_id) VALUES (?)").run(candidateId);
        return { candidateId, digest: change.inputDigest };
      }).immediate();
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
        const confirmation = db.prepare("SELECT generation FROM config_confirmations WHERE candidate_id = ?")
          .get(input.candidateId) as { generation: string | null } | undefined;
        if (confirmation ? input.digest !== staged.input_digest : input.digest !== undefined) {
          throw createSdkError(ErrorCode.Conflict, "errors.config_candidate_conflict");
        }
        if (confirmation?.generation) return { generation: confirmation.generation, digest: staged.input_digest };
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
        if (confirmation) db.prepare("UPDATE config_confirmations SET generation = ? WHERE candidate_id = ?").run(generation, input.candidateId);
        return { generation, digest: staged.input_digest };
      });
      const published = publishTx.immediate();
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
        .prepare(`SELECT generation, revision, digest, payload_json, published_at, candidate_id
          FROM config_snapshots LEFT JOIN config_confirmations USING (generation) WHERE revision < ? ORDER BY revision DESC LIMIT 51`)
        .all(afterRev) as {
          readonly generation: string;
          readonly revision: number;
          readonly digest: string;
          readonly payload_json: string;
          readonly published_at: number;
          readonly candidate_id: string | null;
        }[];
      const truncated = rows.length > 50;
      const slice = truncated ? rows.slice(0, 50) : rows;
      return {
        items: slice.map((r) => ({
          generation: r.generation,
          revision: r.revision,
          digest: r.digest,
          payload: JSON.parse(r.payload_json) as Record<string, unknown>,
          ...(r.candidate_id ? { managed: true } : {}),
          publishedAt: r.published_at,
        })),
        ...(truncated && slice.length > 0 ? { next: String(slice[slice.length - 1]!.revision) } : {}),
        snapshot: `config-history:${now()}`,
        truncated,
      };
    },
  };

  function toLease(row: JobRow, leaseId: string, holderId: string, fence: number, expiresAt: number, attempts = row.attempts): QueueLease {
    const job: QueueJob = {
      jobId: row.job_id,
      ...(row.last_reason ? { lastReason: row.last_reason } : {}),
      topic: row.topic,
      key: row.dedup_key,
      payload: JSON.parse(row.payload_json),
      dueAt: row.due_at,
      priority: row.priority,
      attempts,
    };
    return { job, leaseId, holderId, fence, expiresAt };
  }

  function finishLease(
    input: { readonly leaseId: string; readonly fence: number; readonly defer?: boolean },
    call: Call,
    status: "completed" | "queued" | "dead_letter",
    nextDueAt?: number,
    reasonCode?: string,
  ): Receipt {
    return db.transaction(() => {
      const at = queueNow();
      const row = activeLease(input, workspaceKey(call), at);
      db.prepare(
        "UPDATE queue_jobs SET status = ?, due_at = ?, last_reason = ?, attempts = attempts - ?, lease_id = NULL, holder_id = NULL, lease_expires_at = NULL, updated_at = ? WHERE job_id = ?",
      ).run(status, nextDueAt ?? row.due_at, reasonCode ?? null, status === "queued" && input.defer ? 1 : 0, at, row.job_id);
      return { id: input.leaseId, operationId: call.operationId, state: "confirmed" as const, at, digest: digestStructured(input) };
    }).immediate();
  }

  const queue: Queue = {
    async enqueue(input, call) {
      return db.transaction(() => {
        const at = queueNow();
        return { ...putJob(input, workspaceKey(call), at), operationId: call.operationId, state: "confirmed" as const, at, digest: digestStructured(input.payload ?? null) };
      }).immediate();
    },

    async claim(input, call) {
      const workspace = workspaceKey(call);
      if (input.allWorkspaces && (workspace !== "system" || call.scope.workspaceUid !== undefined)) {
        throw createSdkError(ErrorCode.Denied, "errors.queue_workspace");
      }
      if (input.topics?.length === 0) return null;
      return db.transaction(() => {
        const at = queueNow();
        const topicFilter = input.topics ? `AND topic IN (${input.topics.map(() => "?").join(",")})` : "";
        const workspaceFilter = input.allWorkspaces ? "" : "AND workspace = ?";
        const row = db.prepare(
          `SELECT * FROM queue_jobs
           WHERE ((status = 'queued' AND due_at <= ?) OR (status = 'running' AND lease_expires_at <= ?))
           ${workspaceFilter} ${topicFilter}
           ORDER BY due_at ASC, priority DESC, job_id ASC LIMIT 1`,
        ).get(at, at, ...(input.allWorkspaces ? [] : [workspace]), ...(input.topics ?? [])) as JobRow | undefined;
        if (!row) return null;
        const fence = row.fence + 1;
        const attempts = row.attempts + 1;
        const leaseId = `lease-${randomUUID()}`;
        const expiresAt = at + input.ttlMs;
        db.prepare(
          "UPDATE queue_jobs SET status = 'running', lease_id = ?, holder_id = ?, fence = ?, attempts = ?, lease_expires_at = ?, updated_at = ? WHERE job_id = ?",
        ).run(leaseId, input.holderId, fence, attempts, expiresAt, at, row.job_id);
        return toLease(row, leaseId, input.holderId, fence, expiresAt, attempts);
      }).immediate();
    },

    async renew(input, call) {
      return db.transaction(() => {
        const at = queueNow();
        const row = activeLease(input, workspaceKey(call), at);
        const expiresAt = at + input.ttlMs;
        db.prepare("UPDATE queue_jobs SET lease_expires_at = ?, updated_at = ? WHERE job_id = ?").run(expiresAt, at, row.job_id);
        return toLease(row, input.leaseId, row.holder_id, row.fence, expiresAt);
      }).immediate();
    },

    async ack(input, call) {
      return finishLease(input, call, "completed");
    },

    async retry(input, call) {
      return finishLease(input, call, "queued", input.nextDueAt, input.reasonCode);
    },

    async deadLetter(input, call) {
      return finishLease(input, call, "dead_letter", undefined, input.reasonCode);
    },

    async inspect(input): Promise<QueueInspectionResult> {
      const workspaces = input.workspaceUid ? [input.workspaceUid] : input.workspaces;
      const filters = [
        workspaces && "workspace IN (SELECT value FROM json_each(@workspaces))",
        input.jobIds && "job_id IN (SELECT value FROM json_each(@jobIds))",
      ].filter(Boolean);
      const scope = filters.length ? "WHERE " + filters.join(" AND ") : "";
      const scopeArgs = { ...(workspaces && { workspaces: JSON.stringify(workspaces) }),
        ...(input.jobIds && { jobIds: JSON.stringify(input.jobIds) }) };
      const status = `CASE WHEN status = 'dead_letter' THEN 'dead'
        WHEN status IN ('completed','cancelled','running') THEN status
        WHEN attempts > 0 OR last_reason IS NOT NULL THEN 'retrying' ELSE 'queued' END`;
      const summary = { queued: 0, leased: 0, running: 0, retrying: 0, dead: 0, completed: 0 };
      const group = input.summaryOnly ? "workspace, " : "";
      const waiting = input.summaryOnly && input.waitingReason;
      const extra = waiting ? ", count(*) FILTER (WHERE status = 'queued' AND last_reason = @reason) AS waiting" : "";
      const counts = db.prepare(`SELECT ${group}${status} AS phase, count(*) AS n${extra} FROM queue_jobs ${scope} GROUP BY ${group}phase`)
        .all({ ...scopeArgs, ...(waiting && { reason: waiting }) }) as { workspace: string; phase: keyof typeof summary | "cancelled"; n: number; waiting?: number }[];
      for (const { phase, n } of counts) if (phase !== "cancelled") summary[phase] += n;
      if (input.summaryOnly) return { summary, items: [],
        ...(waiting && { waitingByWorkspace: counts.flatMap(row => row.waiting ? [{ workspace: row.workspace, count: row.waiting }] : []) }),
        deadByWorkspace: counts
        .filter(({ phase }) => phase === "dead").map(({ workspace, n }) => ({ workspace, count: n })) };

      // Keep the payload in SQLite. Sorting and matching a review must precede the page boundary.
      const rows = db.prepare(`
        WITH jobs AS (
          SELECT job_id, topic, workspace, dedup_key, due_at, priority, attempts, lease_expires_at, last_reason, updated_at,
            ${status} AS phase, CASE WHEN json_valid(payload_json) THEN CASE
              WHEN json_type(payload_json, '$.runId') = 'text' THEN json_extract(payload_json, '$.runId')
              WHEN topic = 'review.deliver' AND instr(dedup_key, ':') > 1 THEN substr(dedup_key, 1, instr(dedup_key, ':') - 1)
            END END AS run_id,
            CASE WHEN topic = 'knowledge.audit' AND json_valid(payload_json)
              THEN json_type(payload_json, '$.shadow.labels') = 'array' AND json_array_length(payload_json, '$.shadow.labels') = 0
            END AS unlabelled
          FROM queue_jobs ${scope}
        ), ranks AS MATERIALIZED (
          SELECT json_extract(value, '$.workspace') AS ws, json_extract(value, '$.runId') AS rid,
                 json_extract(value, '$.rank') AS pos FROM json_each(@runs)
        )
        SELECT jobs.*, count(*) OVER () AS total FROM jobs LEFT JOIN ranks ON ws = workspace AND rid = run_id
        WHERE (@all = 1 OR pos IS NOT NULL) AND (@status = 'all' OR phase = @status)
          AND (@query = '' OR instr(lower(workspace || ' ' || job_id || ' ' || topic || ' ' || dedup_key || ' ' ||
            phase || ' ' || ifnull(run_id, '') || ' ' || ifnull(last_reason, '')), @query) > 0)
        ORDER BY pos IS NULL, pos, updated_at DESC, job_id DESC LIMIT @limit OFFSET @offset`).all({
        ...scopeArgs, runs: JSON.stringify(input.runs ?? []), all: input.onlyRuns ? 0 : 1,
        status: input.status || "all", query: input.query?.toLowerCase() ?? "",
        limit: Math.min(Math.max(input.limit ?? 50, 1), 200), offset: Math.max(0, input.offset ?? 0),
      }) as {
        job_id: string; topic: string; workspace: string; dedup_key: string; due_at: number; priority: number;
        attempts: number; phase: QueueJobInspection["status"]; lease_expires_at: number | null;
        last_reason: string | null; updated_at: number; run_id: string | null; unlabelled: number | null; total: number;
      }[];
      return {
        summary, total: rows[0]?.total ?? 0,
        items: rows.map((row) => ({
          jobId: row.job_id, topic: row.topic, workspace: row.workspace, key: row.dedup_key,
          status: row.phase, attempts: row.attempts, priority: row.priority, dueAt: row.due_at,
          leaseExpiresAt: row.lease_expires_at, lastReason: row.last_reason, updatedAt: row.updated_at,
          ...(row.run_id && { runId: row.run_id }),
          ...(row.unlabelled === 1 && { unlabelledKnowledgeShadow: true as const }),
        })),
      };
    },
    async retryDeadJob(input, call): Promise<Receipt> {
      return db.transaction(() => {
        const at = queueNow();
        const row = db.prepare(
          "SELECT job_id, status FROM queue_jobs WHERE job_id = ? AND workspace = ?",
        ).get(input.jobId, input.workspaceUid) as { readonly job_id: string; readonly status: string } | undefined;
        if (!row) throw createSdkError(ErrorCode.NotFound, "errors.queue_job_not_found");
        if (row.status !== "dead_letter") throw createSdkError(ErrorCode.Conflict, "errors.queue_job_not_dead");
        db.prepare(
          "UPDATE queue_jobs SET status = 'queued', due_at = ?, lease_id = NULL, holder_id = NULL, lease_expires_at = NULL, last_reason = 'admin_retried', updated_at = ? WHERE job_id = ?",
        ).run(at, at, input.jobId);
        return { id: input.jobId, operationId: call.operationId, state: "confirmed" as const, at, digest: digestStructured(input) };
      }).immediate();
    },

    async cancelJob(input, call): Promise<Receipt> {
      return db.transaction(() => {
        const at = queueNow();
        const row = db.prepare(
          "SELECT job_id, status FROM queue_jobs WHERE job_id = ? AND workspace = ?",
        ).get(input.jobId, input.workspaceUid) as { readonly job_id: string; readonly status: string } | undefined;
        if (!row) throw createSdkError(ErrorCode.NotFound, "errors.queue_job_not_found");
        if (row.status === "completed" || row.status === "cancelled") {
          throw createSdkError(ErrorCode.Conflict, "errors.queue_job_terminal");
        }
        db.prepare(
          "UPDATE queue_jobs SET status = 'cancelled', lease_id = NULL, holder_id = NULL, lease_expires_at = NULL, last_reason = 'admin_cancelled', updated_at = ? WHERE job_id = ?",
        ).run(at, input.jobId);
        return { id: input.jobId, operationId: call.operationId, state: "confirmed" as const, at, digest: digestStructured(input) };
      }).immediate();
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

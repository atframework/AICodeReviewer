import { randomUUID } from "node:crypto";

import type { StoreDb } from "./database.js";

export type ReviewApiRequestState = "resolving" | "queued" | "running" | "publishing" | "succeeded" |
  "skipped" | "failed" | "rejected" | "cancelled" | "publication_unknown";

export interface ReviewApiRequestKey {
  readonly namespace: string;
  readonly definitionId: string;
  readonly principalId: string;
  readonly idempotencyKey: string;
}

export interface ReviewApiStoredRequest extends ReviewApiRequestKey {
  readonly requestId: string;
  readonly keyId: string;
  readonly digest: string;
  readonly input: unknown;
  readonly resolution: unknown;
  readonly publication: unknown;
  readonly snapshotId: string | null;
  readonly state: ReviewApiRequestState;
  readonly runId: string | null;
  readonly errorCode: string | null;
  readonly rejectionStatus: number | null;
  readonly acceptedAt: number | null;
  readonly updatedAt: number;
  readonly nextAttemptAt: number;
  readonly expiresAt: number | null;
  readonly cancelRequestedAt: number | null;
  readonly executionAttempts: number;
  readonly lease: ReviewApiRequestLease | null;
  readonly fence: number;
}

export interface ReviewApiRequestLease {
  readonly owner: string;
  readonly until: number;
  readonly fence: number;
}

export interface ReserveReviewApiRequest extends ReviewApiRequestKey {
  readonly digest: string;
  readonly keyId: string;
  readonly input: unknown;
  readonly owner: string;
  readonly leaseMs: number;
}

export type ReviewApiRequestReservation =
  | { readonly kind: "reserved"; readonly request: ReviewApiStoredRequest; readonly lease: ReviewApiRequestLease }
  | { readonly kind: "existing"; readonly request: ReviewApiStoredRequest }
  | { readonly kind: "busy" }
  | { readonly kind: "conflict" };

export type FinishReviewApiResolution =
  | { readonly kind: "accepted"; readonly resolution: unknown; readonly snapshotId: string | null; readonly executionKey?: string }
  | { readonly kind: "rejected"; readonly errorCode: string; readonly status: 404 | 422; readonly retainMs: number }
  | { readonly kind: "retry"; readonly backoffMs: number };

type DbValue = string | number | null;
type DbRow = Record<string, DbValue>;

const leaseMaxMs = 5 * 60_000;
const maxReadyPageSize = 64;
const terminalRetentionMs = 30 * 24 * 60 * 60_000;
const maxPublicationBytes = 1024 * 1024;

type ReviewApiExecutionTerminal = "succeeded" | "skipped" | "failed" | "cancelled" | "publication_unknown";

function boundedInteger(value: number, name: string, maximum: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) throw new RangeError(`Invalid ${name}.`);
  return value;
}

function storedJson(value: unknown, maxBytes = 256 * 1024): string {
  const json = JSON.stringify(value);
  if (json === undefined || Buffer.byteLength(json) > maxBytes) throw new RangeError("Invalid review API request data.");
  return json;
}

/** The SQL here uses placeholders exclusively for values; conversion changes only query text. */
async function query(store: StoreDb, sql: string, values: readonly DbValue[] = []): Promise<DbRow[]> {
  if (store.kind === "sqlite") return store.sqlite.prepare(sql).all(...values) as DbRow[];
  let index = 0;
  const result = await store.pool.query<DbRow>(sql.replace(/\?/gu, () => `$${++index}`), [...values]);
  return result.rows;
}

function fromRow(row: DbRow): ReviewApiStoredRequest {
  const value = (name: string) => String(row[name]);
  const optional = (name: string) => row[name] === null ? null : value(name);
  const time = (name: string) => row[name] === null ? null : Number(row[name]);
  const fence = Number(row.fence);
  return {
    namespace: value("namespace"), requestId: value("request_id"), definitionId: value("definition_id"),
    principalId: value("principal_id"), keyId: value("key_id"), idempotencyKey: value("idempotency_key"), digest: value("request_digest"),
    input: JSON.parse(value("input_json")) as unknown,
    resolution: row.resolution_json === null ? null : JSON.parse(value("resolution_json")) as unknown,
    publication: row.publication_json === null ? null : JSON.parse(value("publication_json")) as unknown,
    snapshotId: optional("snapshot_id"), state: value("state") as ReviewApiRequestState, runId: optional("run_id"), errorCode: optional("error_code"),
    rejectionStatus: time("rejection_status"), acceptedAt: time("accepted_at"), updatedAt: Number(row.updated_at),
    nextAttemptAt: Number(row.next_attempt_at), expiresAt: time("expires_at"), fence,
    cancelRequestedAt: time("cancel_requested_at"), executionAttempts: Number(row.execution_attempts),
    lease: row.lease_owner === null ? null : { owner: value("lease_owner"), until: Number(row.lease_until), fence },
  };
}

export function createReviewApiRequestStore(store: StoreDb) {
  const clock = store.kind === "sqlite" ? "CAST(unixepoch('subsec') * 1000 AS INTEGER)"
    : "FLOOR(EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::BIGINT";
  const keyPredicate = "namespace = ? AND principal_id = ? AND definition_id = ? AND idempotency_key = ?";
  const targetAvailable = `(review_api_requests.state <> 'queued' OR review_api_requests.execution_key IS NULL OR NOT EXISTS (
    SELECT 1 FROM review_api_requests AS active WHERE active.namespace = review_api_requests.namespace
      AND active.execution_key = review_api_requests.execution_key AND active.state IN ('running', 'publishing')))`;
  const byKey = async (input: ReviewApiRequestKey, unexpired = false) => (await query(store, `SELECT * FROM review_api_requests
    WHERE ${keyPredicate}${unexpired ? ` AND (expires_at IS NULL OR expires_at > ${clock})` : ""}`,
  [input.namespace, input.principalId, input.definitionId, input.idempotencyKey]))[0];
  const reserved = (row: DbRow): ReviewApiRequestReservation => {
    const request = fromRow(row);
    if (!request.lease) throw new Error("Reserved API review request has no lease.");
    return { kind: "reserved", request, lease: request.lease };
  };

  return {
    async reserve(input: ReserveReviewApiRequest): Promise<ReviewApiRequestReservation> {
      boundedInteger(input.leaseMs, "resolution lease", leaseMaxMs);
      const json = storedJson(input.input);
      for (let attempt = 0; attempt < 3; attempt++) {
        const [created] = await query(store, `
          INSERT INTO review_api_requests (namespace, request_id, definition_id, principal_id, key_id, idempotency_key, request_digest,
            input_json, state, updated_at, next_attempt_at, lease_owner, lease_until, fence)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'resolving', ${clock}, ${clock}, ?, ${clock} + ?, 1)
          ON CONFLICT (namespace, principal_id, definition_id, idempotency_key) DO NOTHING RETURNING *`,
        [input.namespace, randomUUID(), input.definitionId, input.principalId, input.keyId, input.idempotencyKey, input.digest,
          json, input.owner, input.leaseMs]);
        if (created) return reserved(created);
        const row = await byKey(input);
        if (!row) continue;
        let existing = fromRow(row);
        if (existing.expiresAt !== null) {
          const [removed] = await query(store, `DELETE FROM review_api_requests
            WHERE namespace = ? AND request_id = ? AND expires_at <= ${clock} RETURNING request_id`,
          [input.namespace, existing.requestId]);
          if (removed) continue;
          const current = await byKey(input, true);
          if (!current) continue;
          existing = fromRow(current);
        }
        if (existing.digest !== input.digest) return { kind: "conflict" };
        if (existing.state !== "resolving") return { kind: "existing", request: existing };
        const [taken] = await query(store, `UPDATE review_api_requests
          SET lease_owner = ?, lease_until = ${clock} + ?, fence = fence + 1, updated_at = ${clock}
          WHERE namespace = ? AND request_id = ? AND state = 'resolving' AND fence = ? AND next_attempt_at <= ${clock}
            AND (lease_until IS NULL OR lease_until <= ${clock}) RETURNING *`,
        [input.owner, input.leaseMs, input.namespace, existing.requestId, existing.fence]);
        if (taken) return reserved(taken);
        return { kind: "busy" };
      }
      return { kind: "busy" };
    },

    async finishResolution(namespace: string, requestId: string, lease: ReviewApiRequestLease,
      outcome: FinishReviewApiResolution): Promise<ReviewApiStoredRequest | null> {
      const predicate = `WHERE namespace = ? AND request_id = ? AND state = 'resolving' AND lease_owner = ? AND fence = ? AND lease_until > ${clock} RETURNING *`;
      const filter = [namespace, requestId, lease.owner, lease.fence];
      let rows: DbRow[];
      switch (outcome.kind) {
        case "accepted":
          if (typeof outcome.resolution !== "object" || outcome.resolution === null || Array.isArray(outcome.resolution)) {
            throw new RangeError("An accepted review API request must have a fixed resolution.");
          }
          rows = await query(store, `UPDATE review_api_requests SET state = 'queued', resolution_json = ?, snapshot_id = ?, execution_key = ?, accepted_at = ${clock},
            next_attempt_at = ${clock}, updated_at = ${clock}, lease_owner = NULL, lease_until = NULL ${predicate}`,
          [storedJson(outcome.resolution), outcome.snapshotId, outcome.executionKey ?? null, ...filter]);
          break;
        case "rejected":
          rows = await query(store, `UPDATE review_api_requests SET state = 'rejected', error_code = ?, rejection_status = ?, expires_at = ${clock} + ?,
            updated_at = ${clock}, lease_owner = NULL, lease_until = NULL ${predicate}`,
          [outcome.errorCode, outcome.status, boundedInteger(outcome.retainMs, "rejection TTL", 60 * 60_000), ...filter]);
          break;
        case "retry":
          rows = await query(store, `UPDATE review_api_requests SET next_attempt_at = ${clock} + ?, updated_at = ${clock}, lease_owner = NULL, lease_until = NULL ${predicate}`,
          [boundedInteger(outcome.backoffMs, "resolution backoff", leaseMaxMs), ...filter]);
          break;
      }
      return rows[0] ? fromRow(rows[0]) : null;
    },

    async read(namespace: string, requestId: string): Promise<ReviewApiStoredRequest | null> {
      const [row] = await query(store, `SELECT * FROM review_api_requests WHERE namespace = ? AND request_id = ?
        AND (expires_at IS NULL OR expires_at > ${clock})`, [namespace, requestId]);
      return row ? fromRow(row) : null;
    },

    async ready(namespace: string, limit = maxReadyPageSize): Promise<readonly ReviewApiStoredRequest[]> {
      const bounded = boundedInteger(limit, "ready page size", maxReadyPageSize);
      const rows = await query(store, `SELECT * FROM review_api_requests WHERE namespace = ?
        AND state IN ('queued', 'running', 'publishing') AND (lease_until IS NULL OR lease_until <= ${clock})
        AND next_attempt_at <= ${clock} AND ${targetAvailable}
        ORDER BY next_attempt_at, request_id LIMIT ?`, [namespace, bounded]);
      return rows.map(fromRow);
    },

    async listActiveConfigSnapshotIds(namespace: string): Promise<readonly string[]> {
      const rows = await query(store, `SELECT DISTINCT snapshot_id FROM review_api_requests WHERE namespace = ?
        AND snapshot_id IS NOT NULL AND state IN ('queued', 'running', 'publishing')`, [namespace]);
      return rows.map(row => String(row.snapshot_id));
    },

    async deferQueuedExecution(namespace: string, requestId: string, until: number): Promise<boolean> {
      if (!Number.isSafeInteger(until)) throw new RangeError("Invalid API review execution window.");
      const [row] = await query(store, `UPDATE review_api_requests SET next_attempt_at = ?, updated_at = ${clock}
        WHERE namespace = ? AND request_id = ? AND state = 'queued' AND next_attempt_at <= ${clock}
          AND ? > ${clock} RETURNING request_id`, [until, namespace, requestId, until]);
      return row !== undefined;
    },

    async pruneExpired(namespace: string, limit = maxReadyPageSize): Promise<number> {
      const rows = await query(store, `DELETE FROM review_api_requests WHERE namespace = ? AND expires_at <= ${clock}
        AND request_id IN (SELECT request_id FROM review_api_requests WHERE namespace = ? AND expires_at <= ${clock}
          ORDER BY expires_at, request_id LIMIT ?) RETURNING request_id`,
      [namespace, namespace, boundedInteger(limit, "request cleanup page size", maxReadyPageSize)]);
      return rows.length;
    },

    async claimExecution(namespace: string, requestId: string, owner: string, leaseMs: number): Promise<ReviewApiStoredRequest | null> {
      try {
        const [row] = await query(store, `UPDATE review_api_requests
          SET lease_owner = ?, lease_until = ${clock} + ?, fence = fence + 1, updated_at = ${clock},
            run_id = COALESCE(run_id, ?), execution_attempts = execution_attempts + 1,
            state = CASE WHEN state = 'queued' THEN 'running' ELSE state END
          WHERE namespace = ? AND request_id = ? AND state IN ('queued', 'running', 'publishing')
            AND (lease_until IS NULL OR lease_until <= ${clock}) AND next_attempt_at <= ${clock}
            AND ${targetAvailable} RETURNING *`,
        [owner, boundedInteger(leaseMs, "execution lease", leaseMaxMs), randomUUID(), namespace, requestId]);
        return row ? fromRow(row) : null;
      } catch (error) {
        // Concurrent transactions can both see a free target before PostgreSQL
        // serializes their unique-index updates. Only that conflict is benign.
        if (error && typeof error === "object" && "code" in error && error.code === "23505" &&
            "constraint" in error && error.constraint === "uq_review_api_active_target") return null;
        throw error;
      }
    },

    async renewExecution(namespace: string, requestId: string, lease: ReviewApiRequestLease, leaseMs: number): Promise<ReviewApiStoredRequest | null> {
      const [row] = await query(store, `UPDATE review_api_requests SET lease_until = ${clock} + ?, updated_at = ${clock}
        WHERE namespace = ? AND request_id = ? AND state IN ('running', 'publishing')
          AND lease_owner = ? AND fence = ? AND lease_until > ${clock} RETURNING *`,
      [boundedInteger(leaseMs, "execution lease", leaseMaxMs), namespace, requestId, lease.owner, lease.fence]);
      return row ? fromRow(row) : null;
    },

    async startPublishing(namespace: string, requestId: string, lease: ReviewApiRequestLease,
      publication: unknown): Promise<ReviewApiStoredRequest | null> {
      const [row] = await query(store, `UPDATE review_api_requests SET state = 'publishing', updated_at = ${clock},
          publication_json = ?
        WHERE namespace = ? AND request_id = ? AND state = 'running' AND cancel_requested_at IS NULL
          AND lease_owner = ? AND fence = ? AND lease_until > ${clock} RETURNING *`,
      [storedJson(publication, maxPublicationBytes), namespace, requestId, lease.owner, lease.fence]);
      return row ? fromRow(row) : null;
    },

    async savePublication(namespace: string, requestId: string, lease: ReviewApiRequestLease, publication: unknown): Promise<boolean> {
      const [row] = await query(store, `UPDATE review_api_requests SET publication_json = ?, updated_at = ${clock}
        WHERE namespace = ? AND request_id = ? AND state = 'publishing'
          AND lease_owner = ? AND fence = ? AND lease_until > ${clock} RETURNING request_id`,
      [storedJson(publication, maxPublicationBytes), namespace, requestId, lease.owner, lease.fence]);
      return row !== undefined;
    },

    async findActiveByRunId(namespace: string, runId: string): Promise<ReviewApiStoredRequest | null> {
      const [row] = await query(store, `SELECT * FROM review_api_requests WHERE namespace = ? AND run_id = ?
        AND state IN ('running', 'publishing') LIMIT 1`, [namespace, runId]);
      return row ? fromRow(row) : null;
    },

    async completeExecution(namespace: string, requestId: string, lease: ReviewApiRequestLease,
      state: ReviewApiExecutionTerminal, errorCode: string | null, dryRunResult?: unknown): Promise<ReviewApiStoredRequest | null> {
      const [row] = await query(store, `UPDATE review_api_requests SET state = ?, error_code = ?, updated_at = ${clock},
          expires_at = ${clock} + ?, lease_owner = NULL, lease_until = NULL,
          publication_json = COALESCE(?, publication_json)
        WHERE namespace = ? AND request_id = ? AND state IN ('running', 'publishing')
          AND lease_owner = ? AND fence = ? AND lease_until > ${clock} RETURNING *`,
      [state, errorCode, terminalRetentionMs, dryRunResult === undefined ? null : storedJson(dryRunResult, maxPublicationBytes),
        namespace, requestId, lease.owner, lease.fence]);
      return row ? fromRow(row) : null;
    },

    async cancelExecution(namespace: string, requestId: string, definitionId: string, principalId: string): Promise<ReviewApiStoredRequest | null> {
      const [row] = await query(store, `UPDATE review_api_requests
          SET state = CASE WHEN state = 'publishing' THEN 'publishing' ELSE 'cancelled' END,
            cancel_requested_at = COALESCE(cancel_requested_at, ${clock}), updated_at = ${clock},
            expires_at = CASE WHEN state = 'publishing' THEN NULL ELSE ${clock} + ? END,
            fence = CASE WHEN state = 'publishing' THEN fence ELSE fence + 1 END,
            lease_owner = CASE WHEN state = 'publishing' THEN lease_owner ELSE NULL END,
            lease_until = CASE WHEN state = 'publishing' THEN lease_until ELSE NULL END
        WHERE namespace = ? AND request_id = ? AND definition_id = ? AND principal_id = ?
          AND state IN ('queued', 'running', 'publishing') RETURNING *`,
      [terminalRetentionMs, namespace, requestId, definitionId, principalId]);
      return row ? fromRow(row) : null;
    },
  };
}

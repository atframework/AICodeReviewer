import type { StoreDb } from "./database.js";
import type { ReviewApiRequestLease } from "./review-api-requests.js";

export const REVIEW_API_SESSION_CHECKPOINTS_SQL = `
  CREATE TABLE review_api_session_checkpoints (
    namespace TEXT NOT NULL,
    request_id TEXT NOT NULL,
    fence BIGINT NOT NULL,
    sequence INTEGER NOT NULL,
    capsule TEXT NOT NULL,
    PRIMARY KEY (namespace, request_id),
    FOREIGN KEY (namespace, request_id) REFERENCES review_api_requests(namespace, request_id) ON DELETE CASCADE,
    CHECK (fence > 0 AND sequence > 0)
  );
`;

export const MAX_REVIEW_API_SESSION_CAPSULE_BYTES = 6 * 1024 * 1024;

type ReviewSessionIdentity = {
  readonly namespace: string;
  readonly requestId: string;
  readonly workspaceId: string;
  readonly runId: string;
  readonly snapshotId: string | null;
};

type ReviewSessionCheckpoint = {
  readonly fence: number;
  readonly sequence: number;
  readonly capsule: string;
};

export function createReviewApiSessionCheckpointStore(store: StoreDb) {
  const clock = store.kind === "postgres" ? "FLOOR(EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::BIGINT"
    : "CAST(unixepoch('subsec') * 1000 AS INTEGER)";
  const snapshotMatch = store.kind === "postgres" ? "IS NOT DISTINCT FROM" : "IS";
  const leaseMatches = `request.namespace = ? AND request.request_id = ? AND request.definition_id = ?
    AND request.run_id = ? AND request.snapshot_id ${snapshotMatch} ?
    AND request.state = 'running' AND request.cancel_requested_at IS NULL
    AND request.lease_owner = ? AND request.fence = ? AND request.lease_until > ${clock}`;
  const leaseParams = (identity: ReviewSessionIdentity, lease: ReviewApiRequestLease) =>
    [identity.namespace, identity.requestId, identity.workspaceId, identity.runId, identity.snapshotId, lease.owner, lease.fence] as const;
  async function query<Row extends object>(sql: string, params: readonly (string | number | null)[]): Promise<Row[]> {
    if (store.kind === "sqlite") return store.sqlite.prepare(sql).all(...params) as Row[];
    let index = 0;
    const request = { text: sql.replace(/\?/gu, () => `$${++index}`), values: [...params], query_timeout: 5000 };
    return (await store.pool.query<Row>(request)).rows;
  }

  return {
    async save(identity: ReviewSessionIdentity, lease: ReviewApiRequestLease, checkpoint: ReviewSessionCheckpoint): Promise<boolean> {
      const { sequence, capsule } = checkpoint;
      if (checkpoint.fence !== lease.fence || !Number.isSafeInteger(sequence) || sequence < 1 || sequence > 16 ||
          !capsule || Buffer.byteLength(capsule) > MAX_REVIEW_API_SESSION_CAPSULE_BYTES) {
        throw new RangeError("Invalid built-in review session checkpoint.");
      }
      // Lock the request row before updating the separate payload row in PG. SQLite serializes writers.
      const lock = store.kind === "postgres" ? "FOR UPDATE" : "";
      const [saved] = await query(`WITH current_lease AS (
        SELECT request.namespace, request.request_id, request.fence FROM review_api_requests request
        WHERE ${leaseMatches} ${lock}
      ) INSERT INTO review_api_session_checkpoints (namespace, request_id, fence, sequence, capsule)
        SELECT namespace, request_id, fence, ?, ? FROM current_lease WHERE true
        ON CONFLICT (namespace, request_id) DO UPDATE SET fence = excluded.fence, sequence = excluded.sequence, capsule = excluded.capsule
        WHERE review_api_session_checkpoints.sequence < excluded.sequence OR
          (review_api_session_checkpoints.sequence = excluded.sequence AND review_api_session_checkpoints.fence = excluded.fence
          AND review_api_session_checkpoints.capsule = excluded.capsule)
        RETURNING sequence`, [...leaseParams(identity, lease), sequence, capsule]);
      return saved !== undefined;
    },
    async recover(identity: ReviewSessionIdentity, lease: ReviewApiRequestLease): Promise<ReviewSessionCheckpoint | null> {
      const [row] = await query<{ fence: number | string; sequence: number; capsule: string }>(
        `SELECT checkpoint.fence, checkpoint.sequence, checkpoint.capsule FROM review_api_session_checkpoints checkpoint
        JOIN review_api_requests request ON request.namespace = checkpoint.namespace AND request.request_id = checkpoint.request_id
        WHERE ${leaseMatches} AND checkpoint.fence < request.fence`, leaseParams(identity, lease));
      if (!row) return null;
      return { fence: Number(row.fence), sequence: row.sequence, capsule: row.capsule };
    },
    async pruneTerminal(namespace: string): Promise<void> {
      await query(`DELETE FROM review_api_session_checkpoints WHERE namespace = ? AND request_id IN (
        SELECT checkpoint.request_id FROM review_api_session_checkpoints checkpoint JOIN review_api_requests request
          ON request.namespace = checkpoint.namespace AND request.request_id = checkpoint.request_id
        WHERE checkpoint.namespace = ? AND request.state NOT IN ('running', 'queued', 'publishing')
        ORDER BY request.updated_at LIMIT 64) RETURNING request_id`, [namespace, namespace]);
    },
  };
}

import type { StoreDb } from "./database.js";
import type { ReviewApiRequestLease } from "./review-api-requests.js";

export const REVIEW_API_GIT_ARTIFACTS_SQL = `
  CREATE TABLE review_api_git_artifacts (
    namespace TEXT NOT NULL,
    request_id TEXT NOT NULL,
    capsule TEXT NOT NULL,
    stored_bytes INTEGER NOT NULL CHECK (stored_bytes > 0),
    PRIMARY KEY (namespace, request_id),
    FOREIGN KEY (namespace, request_id) REFERENCES review_api_requests(namespace, request_id) ON DELETE CASCADE
  );
`;

export const REVIEW_API_GIT_ARTIFACT_LIMIT = 8 * 1024 * 1024;
const NAMESPACE_ARTIFACT_LIMIT = 128 * 1024 * 1024;
const NAMESPACE_ARTIFACT_MAX_ROWS = 128;
type RequestIdentity = { readonly namespace: string; readonly requestId: string; readonly workspaceId: string };
type ArtifactRow = { readonly capsule?: string; readonly request_id?: string };

/** Keep large sealed source data out of the API request and scan projections. */
export function createReviewApiGitArtifactStore(store: StoreDb) {
  const clock = store.kind === "postgres" ? "FLOOR(EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::BIGINT"
    : "CAST(unixepoch('subsec') * 1000 AS INTEGER)";
  const guard = `request.namespace = ? AND request.request_id = ? AND request.definition_id = ?
    AND request.lease_owner = ? AND request.fence = ? AND request.lease_until > ${clock}`;
  const identityParams = (identity: RequestIdentity, lease: ReviewApiRequestLease) =>
    [identity.namespace, identity.requestId, identity.workspaceId, lease.owner, lease.fence];
  const postgres = (sql: string, values: (string | number)[]) => {
    let index = 0;
    return { text: sql.replace(/\?/gu, () => `$${++index}`), values, query_timeout: 5000 };
  };
  const reserve = `WITH current_request AS (
      SELECT request.namespace, request.request_id FROM review_api_requests request
      WHERE ${guard} AND request.state = 'resolving' ${store.kind === "postgres" ? "FOR UPDATE" : ""}
    ), occupancy AS (
      SELECT COALESCE(SUM(stored_bytes), 0) AS bytes, COUNT(*) AS requests
      FROM review_api_git_artifacts WHERE namespace = ? AND request_id <> ?
    ) INSERT INTO review_api_git_artifacts (namespace, request_id, capsule, stored_bytes)
    SELECT current_request.namespace, current_request.request_id, ?, ? FROM current_request, occupancy
      WHERE occupancy.bytes <= ? AND occupancy.requests < ?
    ON CONFLICT (namespace, request_id) DO UPDATE SET capsule = excluded.capsule, stored_bytes = excluded.stored_bytes
    RETURNING request_id`;

  return {
    async save(identity: RequestIdentity, lease: ReviewApiRequestLease, capsule: string): Promise<boolean> {
      const bytes = Buffer.byteLength(capsule);
      if (bytes === 0 || bytes > REVIEW_API_GIT_ARTIFACT_LIMIT) return false;
      const args = [...identityParams(identity, lease), identity.namespace, identity.requestId,
        capsule, bytes, NAMESPACE_ARTIFACT_LIMIT - bytes, NAMESPACE_ARTIFACT_MAX_ROWS];
      if (store.kind === "sqlite") return store.sqlite.prepare(reserve).get(...args) !== undefined;
      const connection = await store.pool.connect();
      try {
        await connection.query("BEGIN");
        await connection.query(postgres("SELECT pg_advisory_xact_lock(hashtextextended(?, 0))", [`aicr/git-review-artifacts/${identity.namespace}`]));
        const { rows } = await connection.query<ArtifactRow>(postgres(reserve, args));
        await connection.query("COMMIT");
        return rows.length > 0;
      } catch (error) {
        await connection.query("ROLLBACK").catch(() => {});
        throw error;
      } finally {
        connection.release();
      }
    },
    async load(identity: RequestIdentity, lease: ReviewApiRequestLease): Promise<string | null> {
      const query = `SELECT artifact.capsule FROM review_api_git_artifacts artifact JOIN review_api_requests request
        ON request.namespace = artifact.namespace AND request.request_id = artifact.request_id
        WHERE ${guard} AND request.cancel_requested_at IS NULL AND request.state IN ('running', 'publishing')`;
      const args = identityParams(identity, lease);
      const row = store.kind === "sqlite" ? store.sqlite.prepare(query).get(...args) as ArtifactRow | undefined
        : (await store.pool.query<ArtifactRow>(postgres(query, args))).rows[0];
      return row?.capsule ?? null;
    },
    async pruneTerminal(namespace: string): Promise<void> {
      const sql = `DELETE FROM review_api_git_artifacts WHERE namespace = ? AND request_id IN (
        SELECT artifact.request_id FROM review_api_git_artifacts artifact JOIN review_api_requests request
          ON request.namespace = artifact.namespace AND request.request_id = artifact.request_id
          WHERE artifact.namespace = ? AND request.state NOT IN ('resolving', 'running', 'queued', 'publishing')
          ORDER BY request.updated_at LIMIT 64)`;
      if (store.kind === "sqlite") store.sqlite.prepare(sql).run(namespace, namespace);
      else await store.pool.query(postgres(sql, [namespace, namespace]));
    },
  };
}

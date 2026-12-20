export const SEARCH_EXPIRY_SQL = `
  ALTER TABLE review_search_capacity ADD COLUMN expired_snapshots BIGINT;
  ALTER TABLE review_search_capacity_history ADD COLUMN expired_snapshots BIGINT;
`;

export const CAPACITY_OWNER_SCHEMA = `
  CREATE TABLE review_search_capacity (
    namespace TEXT NOT NULL,
    root_id TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    lease_token TEXT,
    lease_until BIGINT NOT NULL,
    next_due BIGINT NOT NULL,
    last_attempt BIGINT,
    attempt_complete INTEGER,
    sampled_at BIGINT,
    last_complete BIGINT,
    checkout_bytes BIGINT,
    index_bytes BIGINT,
    residual_bytes BIGINT,
    ready_snapshots BIGINT,
    PRIMARY KEY (namespace, root_id)
  );
  CREATE INDEX idx_search_capacity_workspace ON review_search_capacity(namespace, workspace_id, last_attempt);
  CREATE INDEX idx_search_capacity_window ON review_search_capacity(namespace, last_attempt);
`;

export const MAX_CAPACITY_ROOTS = 2048;

type Dialect = "sqlite" | "postgres";
type Parameter = string | number | null;

interface Root {
  readonly id: string;
  readonly workspace: string;
  readonly token: string;
}

interface Footprint {
  readonly bytes: { readonly checkout: bigint; readonly index: bigint; readonly residual: bigint };
  readonly readySnapshots: number;
  readonly expiredSnapshots?: number;
  readonly complete: boolean;
}

function sqlFor(dialect: Dialect, source: string, parameters: readonly Parameter[]) {
  const dbNow = dialect === "postgres"
    ? "CAST(EXTRACT(EPOCH FROM statement_timestamp()) * 1000 AS BIGINT)"
    : "CAST(unixepoch('subsec') * 1000 AS INTEGER)";
  const text = source.replaceAll("DB_NOW", dbNow).replace(/\?(\d+)/gu, (_, parameter: string) =>
    dialect === "postgres" ? `$${parameter}` : `?${parameter}`);
  // better-sqlite3 binds named parameters with one object; SQLite numbered placeholders take regular args only when first appearances are ordered.
  if (dialect === "sqlite") {
    const sqliteText = text.replace(/\?(\d+)/gu, (_, index: string) => `@p${index}`);
    return { text: sqliteText, params: parameters,
      sqliteParams: Object.fromEntries(parameters.map((value, index) => [`p${index + 1}`, value])) };
  }
  return { text, params: parameters, sqliteParams: undefined };
}

export function claimRoot(dialect: Dialect, namespace: string, root: Root, leaseMs: number) {
  return sqlFor(dialect, `INSERT INTO review_search_capacity(namespace, root_id, workspace_id, lease_token, lease_until, next_due)
    VALUES (?1, ?2, ?3, ?4, DB_NOW + ?5, 0)
    ON CONFLICT (namespace, root_id) DO UPDATE SET lease_token=excluded.lease_token, lease_until=excluded.lease_until
    WHERE review_search_capacity.workspace_id=excluded.workspace_id AND review_search_capacity.lease_until <= DB_NOW
      AND review_search_capacity.next_due <= DB_NOW
    RETURNING lease_until`, [namespace, root.id, root.workspace, root.token, leaseMs]);
}

export function settleRoot(dialect: Dialect, namespace: string, root: Root, intervalMs: number, footprint?: Footprint) {
  // A partial observation replaces only an older partial. An unavailable observation retains the last measured values.
  const replaceFootprint = footprint ? (footprint.complete ? "TRUE" : "last_complete IS NULL") : "FALSE";
  return sqlFor(dialect, `UPDATE review_search_capacity SET
      lease_token=NULL, lease_until=0, next_due=DB_NOW + ?5,
      last_attempt=DB_NOW,
      attempt_complete=?10,
      sampled_at=CASE WHEN ${replaceFootprint} THEN DB_NOW ELSE sampled_at END,
      last_complete=CASE WHEN ?10 = 1 THEN DB_NOW ELSE last_complete END,
      checkout_bytes=CASE WHEN ${replaceFootprint} THEN CAST(?6 AS BIGINT) ELSE checkout_bytes END,
      index_bytes=CASE WHEN ${replaceFootprint} THEN CAST(?7 AS BIGINT) ELSE index_bytes END,
      residual_bytes=CASE WHEN ${replaceFootprint} THEN CAST(?8 AS BIGINT) ELSE residual_bytes END,
      ready_snapshots=CASE WHEN ${replaceFootprint} THEN CAST(?9 AS BIGINT) ELSE ready_snapshots END,
      expired_snapshots=CASE WHEN ${replaceFootprint} THEN CAST(?11 AS BIGINT) ELSE expired_snapshots END
    WHERE namespace=?1 AND root_id=?2 AND workspace_id=?3 AND lease_token=?4 AND lease_until > DB_NOW
    RETURNING last_attempt`, [namespace, root.id, root.workspace, root.token, intervalMs,
    footprint ? String(footprint.bytes.checkout) : null, footprint ? String(footprint.bytes.index) : null,
    footprint ? String(footprint.bytes.residual) : null, footprint?.readySnapshots ?? null, footprint?.complete ? 1 : 0, footprint?.expiredSnapshots ?? null]);
}

export function readCapacity(dialect: Dialect, namespace: string, from: number, workspace?: string) {
  const sql = `SELECT root_id, workspace_id, last_attempt, attempt_complete, sampled_at, last_complete, CAST(checkout_bytes AS TEXT) checkout_bytes,
      CAST(index_bytes AS TEXT) index_bytes, CAST(residual_bytes AS TEXT) residual_bytes, ready_snapshots, expired_snapshots
    FROM review_search_capacity WHERE namespace=?1 AND last_attempt>=?2${workspace === undefined ? "" : " AND workspace_id=?3"}
    ORDER BY last_attempt DESC, root_id LIMIT ${MAX_CAPACITY_ROOTS + 1}`;
  return sqlFor(dialect, sql, [namespace, from, ...(workspace === undefined ? [] : [workspace])]);
}

export function purgeCapacity(dialect: Dialect, namespace: string, cutoff: number) {
  return sqlFor(dialect, `DELETE FROM review_search_capacity WHERE namespace=?1 AND root_id IN (
    SELECT root_id FROM review_search_capacity WHERE namespace=?1 AND lease_until <= DB_NOW
      AND COALESCE(last_attempt, lease_until) < ?2 ORDER BY last_attempt LIMIT 2048)`, [namespace, cutoff]);
}

const hourMs = 60 * 60 * 1000;
const maxSamples = 8192;

export const SEARCH_CAPACITY_HISTORY_SQL = `
  CREATE TABLE review_search_capacity_history (
    namespace TEXT NOT NULL,
    root_id TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    hour_start BIGINT NOT NULL,
    last_attempt BIGINT NOT NULL,
    last_complete BIGINT,
    checkout_bytes BIGINT,
    index_bytes BIGINT,
    residual_bytes BIGINT,
    ready_snapshots BIGINT,
    PRIMARY KEY (namespace, root_id, hour_start)
  );
  CREATE INDEX idx_search_capacity_history_window ON review_search_capacity_history(namespace, hour_start, last_attempt);
  CREATE INDEX idx_search_capacity_history_scope ON review_search_capacity_history(namespace, workspace_id, hour_start);
`;

export const capacityHistoryUpsertSql = `INSERT INTO review_search_capacity_history
    (namespace, root_id, workspace_id, hour_start, last_attempt, last_complete, checkout_bytes, index_bytes, residual_bytes, ready_snapshots, expired_snapshots)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT (namespace, root_id, hour_start) DO UPDATE SET
    last_attempt = excluded.last_attempt,
    last_complete = COALESCE(excluded.last_complete, review_search_capacity_history.last_complete),
    checkout_bytes = COALESCE(excluded.checkout_bytes, review_search_capacity_history.checkout_bytes),
    index_bytes = COALESCE(excluded.index_bytes, review_search_capacity_history.index_bytes),
    residual_bytes = COALESCE(excluded.residual_bytes, review_search_capacity_history.residual_bytes),
    ready_snapshots = COALESCE(excluded.ready_snapshots, review_search_capacity_history.ready_snapshots),
    expired_snapshots = CASE WHEN excluded.last_complete IS NULL THEN review_search_capacity_history.expired_snapshots ELSE excluded.expired_snapshots END
    WHERE review_search_capacity_history.workspace_id = excluded.workspace_id
      AND review_search_capacity_history.last_attempt <= excluded.last_attempt`;

export function capacityHistorySample(namespace: string, attemptedAt: number, sample: {
  readonly id: string; readonly workspace: string; readonly complete: boolean;
  readonly bytes: { readonly checkout: bigint; readonly index: bigint; readonly residual: bigint };
  readonly readySnapshots: number;
  readonly expiredSnapshots?: number;
}) {
  return [namespace, sample.id, sample.workspace, Math.floor(attemptedAt / hourMs) * hourMs, attemptedAt,
    sample.complete ? attemptedAt : null, sample.complete ? String(sample.bytes.checkout) : null,
    sample.complete ? String(sample.bytes.index) : null, sample.complete ? String(sample.bytes.residual) : null,
    sample.complete ? sample.readySnapshots : null, sample.complete ? sample.expiredSnapshots ?? null : null];
}

export function readCapacityHistorySql(namespace: string, window: { readonly from: number; readonly to: number; readonly workspace?: string }) {
  return { sql: `SELECT hour_start, last_attempt, last_complete, CAST(checkout_bytes AS TEXT) AS checkout_bytes,
      CAST(index_bytes AS TEXT) AS index_bytes, CAST(residual_bytes AS TEXT) AS residual_bytes, ready_snapshots, expired_snapshots
    FROM review_search_capacity_history WHERE namespace = ? AND hour_start >= ? AND hour_start < ?
      AND last_attempt >= ? AND last_attempt < ?${window.workspace === undefined ? "" : " AND workspace_id = ?"}
    ORDER BY hour_start DESC, root_id LIMIT ${maxSamples + 1}`,
  params: [namespace, Math.floor(window.from / hourMs) * hourMs, window.to, window.from, window.to,
    ...(window.workspace === undefined ? [] : [window.workspace])] };
}

export interface CapacityHistoryRow {
  readonly hour_start: string | number;
  readonly last_attempt: string | number;
  readonly last_complete: string | number | null;
  readonly checkout_bytes: string | null;
  readonly index_bytes: string | null;
  readonly residual_bytes: string | null;
  readonly expired_snapshots?: string | number | null;
  readonly ready_snapshots: string | number | null;
}

/** Each plotted hour uses at most one complete footprint per root. Missing roots remain unknown. */
export function summarizeCapacityHistory(rows: readonly CapacityHistoryRow[]) {
  const buckets = new Map<number, { roots: number; measuredRoots: number; incompleteRoots: number; checkout: bigint;
    index: bigint; residual: bigint; readySnapshots: number; expiredSnapshots: number | null }>();
  for (const row of rows.slice(0, maxSamples)) {
    const hour = Number(row.hour_start);
    const bucket = buckets.get(hour) ?? { roots: 0, measuredRoots: 0, incompleteRoots: 0,
      checkout: 0n, index: 0n, residual: 0n, readySnapshots: 0, expiredSnapshots: 0 };
    bucket.roots++;
    if (row.last_complete === null || Number(row.last_attempt) > Number(row.last_complete)) bucket.incompleteRoots++;
    if (row.last_complete !== null) {
      bucket.measuredRoots++;
      bucket.checkout += BigInt(row.checkout_bytes ?? 0);
      bucket.index += BigInt(row.index_bytes ?? 0);
      bucket.residual += BigInt(row.residual_bytes ?? 0);
      if (row.expired_snapshots == null) bucket.expiredSnapshots = null;
      else if (bucket.expiredSnapshots !== null) bucket.expiredSnapshots += Number(row.expired_snapshots);
      bucket.readySnapshots += Number(row.ready_snapshots);
    }
    buckets.set(hour, bucket);
  }
  return { intervalSeconds: hourMs / 1000, truncated: rows.length > maxSamples,
    buckets: [...buckets.entries()].sort(([a], [b]) => a - b).map(([from, bucket]) => ({
      from, roots: bucket.roots, measuredRoots: bucket.measuredRoots, incompleteRoots: bucket.incompleteRoots,
      expiredSnapshots: bucket.measuredRoots === bucket.roots && !bucket.incompleteRoots ? bucket.expiredSnapshots : null,
      readySnapshots: bucket.measuredRoots ? bucket.readySnapshots : null,
      bytes: bucket.measuredRoots ? { checkout: String(bucket.checkout), index: String(bucket.index), residual: String(bucket.residual) } : null,
    })) };
}

export const pruneCapacityHistorySql = `DELETE FROM review_search_capacity_history WHERE (namespace, root_id, hour_start) IN (
  SELECT namespace, root_id, hour_start FROM review_search_capacity_history WHERE namespace = ? AND hour_start < ?
  ORDER BY hour_start LIMIT 4096)`;

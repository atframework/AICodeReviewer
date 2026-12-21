import { randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import pg from "pg";

import type { StoreDb } from "./database.js";
import { capacityHistorySample, capacityHistoryUpsertSql, pruneCapacityHistorySql, readCapacityHistorySql,
  summarizeCapacityHistory, type CapacityHistoryRow } from "./search-capacity-history.js";
import { claimRoot, MAX_CAPACITY_ROOTS, purgeCapacity, settleRoot, readCapacity } from "./search-capacity.js";

import { readRoutingMetrics } from "./review-metric-routing.js";
import { metricBucket } from "./review-metric-rollup-schema.js";
import { purgeMetricRollups, readMetricRollups } from "./review-metric-rollups.js";

export const REVIEW_METRICS_PUBLISHER_SQL = `CREATE TABLE review_metrics_publishers (
  namespace TEXT PRIMARY KEY, next_due BIGINT NOT NULL
);`;

export const SEARCH_DELIVERY_SQL = `
  ALTER TABLE review_search_observations ADD COLUMN output_bytes INTEGER;
  ALTER TABLE review_search_observations ADD COLUMN estimated_tokens INTEGER;
  ALTER TABLE review_search_observations ADD COLUMN retry_kind TEXT;
  ALTER TABLE review_search_observations ADD COLUMN truncation TEXT;
`;

export const REVIEW_SEARCH_OBSERVATIONS_SQL = `
  CREATE TABLE review_search_observations (
    namespace TEXT NOT NULL,
    event_id TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    occurred_at BIGINT NOT NULL,
    kind TEXT NOT NULL,
    outcome TEXT NOT NULL,
    duration_bucket INTEGER,
    truncated INTEGER,
    plan TEXT,
    no_narrowing INTEGER,
    candidates BIGINT,
    total_files BIGINT,
    PRIMARY KEY (namespace, event_id)
  );
  CREATE INDEX idx_search_observations_workspace
    ON review_search_observations(namespace, workspace_id, occurred_at);
  CREATE INDEX idx_search_observations_window
    ON review_search_observations(namespace, occurred_at);
`;

export const SEARCH_DURATION_SECONDS = ["0.01", "0.05", "0.1", "0.5", "1", "2.5", "5", "10", "30", "60", "120", "300", "+Inf"] as const;
export const SEARCH_OBSERVATION_BATCH_SIZE = 128;
const durationsMs = SEARCH_DURATION_SECONDS.map(seconds => seconds === "+Inf" ? Infinity : Number(seconds) * 1000);
const purgeLimit = 4096;
const purgeBatches = 16;

type SearchPlan = { readonly kind: "unknown" } | {
  readonly kind: "indexed" | "scan" | "mixed";
  readonly candidates: number;
  readonly total: number;
  readonly noNarrowing: boolean;
};

export const searchIncrementalOutcomes = ["published", "seeded", "control_full", "adaptive_full", "unsupported", "unavailable", "isolation_unavailable", "fallback_ready",
  "fallback_failed", "full_failed", "attempt_cancelled", "cancelled"] as const;
export type SearchValidationStage = "lookup" | "runtime" | "background";
type SearchValidationResult = "valid" | "missing" | "malformed" | "binding" | "content" | "incomplete";
export type SearchCacheAssessment =
  | { readonly kind: "incremental"; readonly outcome: typeof searchIncrementalOutcomes[number]; readonly durationMs: number }
  | { readonly kind: "validation"; readonly outcome: `${SearchValidationStage}:${SearchValidationResult}` |
      `runtime_diagnostic:${"valid" | "invalid" | "incomplete"}`; readonly durationMs?: never }
  | { readonly kind: "quarantine"; readonly outcome: SearchValidationStage; readonly durationMs?: never }
  | { readonly kind: "lookup_result"; readonly outcome: "hit" | "absent" | "ttl" | "scope" | "validation"; readonly durationMs?: never }
  | { readonly kind: "cache_skip"; readonly outcome: "ttl" | "scope" | "retention"; readonly durationMs?: never };

export type SearchObservation = (
  | { readonly kind: "lookup"; readonly outcome: "hit" | "miss" | "error" | "bypass"; readonly durationMs?: number }
  | { readonly kind: "build"; readonly outcome: "ready" | "failed"; readonly durationMs: number }
  | { readonly kind: "query"; readonly outcome: "matched" | "empty" | "error" | "cancelled" | "timeout" | "unknown";
      readonly durationMs: number; readonly truncated: boolean; readonly plan?: SearchPlan;
      readonly delivery?: { bytes: number; tokens: number; retry?: "literal" | "case"; truncation?: "rows" | "bytes" } }
  | { readonly kind: "query_diagnostic"; readonly outcome: string; readonly durationMs?: never }
  | { readonly kind: "evidence"; readonly outcome: "cited" | "read" | "unused"; readonly durationMs?: never }
  | { readonly kind: "bypass_reason"; readonly outcome: "p4" | "svn" | "dry_run" | "unavailable" | "disabled" | "cancelled"; readonly durationMs?: never }
  | SearchCacheAssessment
) & { readonly id: string; readonly workspace: string; readonly occurredAt: number };

export interface SearchObservationWindow {
  readonly from: number;
  readonly to: number;
  readonly workspace?: string;
}

interface SearchObservationRow {
  readonly kind: SearchObservation["kind"];
  readonly outcome: SearchObservation["outcome"];
  readonly duration_bucket: number | null;
  readonly plan: SearchPlan["kind"] | null;
  readonly events: string | number;
  readonly truncated: string | number | null;
  readonly measured?: string | number;
  readonly output_bytes?: string | number | null;
  readonly estimated_tokens?: string | number | null;
  readonly retries?: string | number;
  readonly row_limits?: string | number;
  readonly byte_limits?: string | number;
  readonly no_narrowing: string | number | null;
  readonly candidates: string | number | null;
  readonly total_files: string | number | null;
  readonly latest_at: string | number;
}

type WorkspaceObservationRow = SearchObservationRow & { workspace_id: string; bucket_at?: number | string | null };

function mergeObservationRows(rows: readonly SearchObservationRow[]): SearchObservationRow[] {
  const grouped = new Map<string, SearchObservationRow>();
  const total = (a: string | number | null, b: string | number | null) => a === null && b === null ? null : Number(a) + Number(b);
  for (const row of rows) {
    const { kind, outcome, duration_bucket, plan } = row;
    const key = JSON.stringify([kind, outcome, duration_bucket, plan]);
    const prior = grouped.get(key);
    grouped.set(key, { kind, outcome, duration_bucket, plan,
      events: Number(row.events) + Number(prior?.events ?? 0),
      truncated: total(prior?.truncated ?? null, row.truncated),
      ...(Number(prior?.measured) || Number(row.measured) ? {
        measured: Number(prior?.measured ?? 0) + Number(row.measured ?? 0),
        output_bytes: Number(prior?.output_bytes ?? 0) + Number(row.output_bytes ?? 0),
        estimated_tokens: Number(prior?.estimated_tokens ?? 0) + Number(row.estimated_tokens ?? 0),
        retries: Number(prior?.retries ?? 0) + Number(row.retries ?? 0),
        row_limits: Number(prior?.row_limits ?? 0) + Number(row.row_limits ?? 0),
        byte_limits: Number(prior?.byte_limits ?? 0) + Number(row.byte_limits ?? 0),
      } : {}),
      no_narrowing: total(prior?.no_narrowing ?? null, row.no_narrowing),
      candidates: total(prior?.candidates ?? null, row.candidates), total_files: total(prior?.total_files ?? null, row.total_files),
      latest_at: Math.max(Number(prior?.latest_at ?? -Infinity), Number(row.latest_at)),
    });
  }
  return [...grouped.values()];
}

const observationColumns = {
  event_id: "text", workspace_id: "text", occurred_at: "bigint", kind: "text", outcome: "text",
  output_bytes: "integer", estimated_tokens: "integer", retry_kind: "text", truncation: "text",
  duration_bucket: "integer", truncated: "integer", plan: "text", no_narrowing: "integer", candidates: "bigint", total_files: "bigint",
};
const columns = Object.keys(observationColumns);

function serializeObservations(entries: readonly SearchObservation[]): string {
  return JSON.stringify(entries.map(entry => {
    const query = entry.kind === "query" ? entry : undefined;
    const plan = query?.plan;
    const knownPlan = plan && plan.kind !== "unknown" ? plan : undefined;
    const duration = entry.durationMs;
    return {
      event_id: entry.id, workspace_id: entry.workspace, occurred_at: entry.occurredAt,
      kind: entry.kind, outcome: entry.outcome,
      duration_bucket: duration === undefined || !Number.isFinite(duration) || duration < 0 ? null
        : durationsMs.findIndex(boundary => duration <= boundary),
      truncated: query ? Number(query.truncated) : null,
      output_bytes: query?.delivery?.bytes ?? null, estimated_tokens: query?.delivery?.tokens ?? null,
      retry_kind: query?.delivery?.retry ?? null, truncation: query?.delivery?.truncation ?? null,
      plan: plan?.kind ?? null, no_narrowing: knownPlan ? Number(knownPlan.noNarrowing) : null,
      candidates: knownPlan?.candidates ?? null, total_files: knownPlan?.total ?? null,
    };
  }));
}

/** Isolate telemetry connection limits and SQLite busy handling from the review transaction path. */
export function createSearchObservationStore(store: StoreDb, namespace: string) {
  const pool = store.kind === "postgres" ? new pg.Pool({
    ...store.pool.options, password: store.pool.options.password, max: 1, idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 2500, lock_timeout: 500, statement_timeout: 2500, query_timeout: 3500,
  }) : undefined;
  pool?.on("error", () => { /* pg removes the failed idle connection. */ });
  const source = pool
    ? `SELECT $1, ${columns.join(", ")} FROM jsonb_to_recordset($2::jsonb) AS source(${Object.entries(observationColumns)
        .map(([name, type]) => `${name} ${type}`).join(", ")})`
    : `SELECT ?, ${columns.map(column => `json_extract(value, '$.${column}')`).join(", ")} FROM json_each(?) WHERE true`;
  const insertSql = `INSERT INTO review_search_observations (namespace, ${columns.join(", ")}) ${source}
    ON CONFLICT (namespace, event_id) DO NOTHING`;
  let closed = false;

  function useSqlite<T>(execute: (connection: Database.Database) => T): T {
    if (store.kind !== "sqlite") throw new Error("Search observation store is not SQLite.");
    if (!store.sqlite.open) throw new Error("SQLite business store is closed.");
    if (store.sqlite.memory) return execute(store.sqlite);
    const connection = new Database(store.sqlite.name, { fileMustExist: true, timeout: 0 });
    try { return execute(connection); }
    finally { connection.close(); }
  }
  const dialectSql = (sql: string) => {
    let param = 0;
    return pool ? sql.replace(/\?/gu, () => `$${++param}`) : sql;
  };
  async function readRows<T extends object>(sql: string, params: unknown[]): Promise<T[]> {
    return pool ? (await pool.query<T>(sql, params)).rows : useSqlite(connection => connection.prepare(sql).all(...params) as T[]);
  }

  const queryRollup = <T extends object>(sql: string, params: (string | number)[]) => readRows<T>(dialectSql(sql), params);
  function readObservations(window: SearchObservationWindow, retentionDays?: number, resolution?: number) {
    const readRaw = async (scope: SearchObservationWindow, width?: number) => {
      const bucket = width === undefined ? "" : `${metricBucket("occurred_at", width)} AS bucket_at, `;
      const rows = await queryRollup<WorkspaceObservationRow>(`SELECT workspace_id, ${bucket}kind, outcome, duration_bucket, plan, COUNT(*) AS events,
          COUNT(output_bytes) AS measured, SUM(output_bytes) AS output_bytes, SUM(estimated_tokens) AS estimated_tokens,
          COUNT(retry_kind) AS retries, COUNT(CASE WHEN truncation='rows' THEN 1 END) AS row_limits,
          COUNT(CASE WHEN truncation='bytes' THEN 1 END) AS byte_limits,
          SUM(truncated) AS truncated, SUM(no_narrowing) AS no_narrowing, SUM(candidates) AS candidates,
          SUM(total_files) AS total_files, MAX(occurred_at) AS latest_at
        FROM review_search_observations WHERE namespace = ? AND occurred_at >= ? AND occurred_at < ?${
          scope.workspace === undefined ? "" : " AND workspace_id = ?"}
        GROUP BY workspace_id, ${width === undefined ? "" : "bucket_at, "}kind, outcome, duration_bucket, plan
        ${resolution === undefined ? "" : "LIMIT 32769"}`,
      [namespace, scope.from, scope.to, ...(scope.workspace === undefined ? [] : [scope.workspace])]);
      if (resolution !== undefined && rows.length > 32_768) throw new RangeError("Search trend has too many distinct groups.");
      return rows;
    };
    return readMetricRollups({ kind: store.kind, query: queryRollup, namespace, family: "search", window, readRaw,
      ...(retentionDays === undefined ? {} : { retentionDays }), ...(resolution === undefined ? {} : { resolution }) });
  }

  async function capacityQuery<T extends object>(statement: ReturnType<typeof readCapacity>): Promise<T[]> {
    return pool ? (await pool.query<T>(statement.text, [...statement.params])).rows
      : useSqlite(connection => connection.prepare(statement.text).all(statement.sqliteParams ?? {}) as T[]);
  }
  return {
    async recordCapacity(sample: { id: string; workspace: string; bytes: { checkout: bigint; index: bigint; residual: bigint };
      readySnapshots: number; expiredSnapshots?: number; complete: boolean }, periodMs: number): Promise<boolean> {
      if (closed) return false;
      const root = { id: sample.id, workspace: sample.workspace, token: randomUUID() };
      const claim = await capacityQuery(claimRoot(store.kind, namespace, root, 30_000));
      if (!claim.length || closed) return false;
      const settle = settleRoot(store.kind, namespace, root, periodMs, sample);
      type Settlement = { last_attempt: string | number };
      if (!pool) return useSqlite(connection => connection.transaction(() => {
        const row = connection.prepare(settle.text).get(settle.sqliteParams ?? {}) as Settlement | undefined;
        if (!row) return false;
        connection.prepare(capacityHistoryUpsertSql).run(...capacityHistorySample(namespace, Number(row.last_attempt), sample));
        return true;
      })());
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const [row] = (await client.query<Settlement>(settle.text, [...settle.params])).rows;
        if (row) await client.query(dialectSql(capacityHistoryUpsertSql), capacityHistorySample(namespace, Number(row.last_attempt), sample));
        await client.query("COMMIT");
        return row !== undefined;
      } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        throw error;
      } finally {
        client.release();
      }
    },
    async claimMetricsPublication(periodMs: number): Promise<boolean> {
      if (closed) return false;
      const dbNow = store.kind === "postgres" ? "CAST(EXTRACT(EPOCH FROM statement_timestamp()) * 1000 AS BIGINT)"
        : "CAST(unixepoch('subsec') * 1000 AS INTEGER)";
      const sql = dialectSql(`INSERT INTO review_metrics_publishers(namespace, next_due) VALUES (?, ${dbNow} + ?)
        ON CONFLICT (namespace) DO UPDATE SET next_due=excluded.next_due
        WHERE review_metrics_publishers.next_due <= ${dbNow} RETURNING next_due`);
      return (await readRows(sql, [namespace, periodMs])).length > 0;
    },
    async readRouting(scope: { readonly from: number; readonly to: number }, retentionDays = 30) {
      if (closed) throw new Error("Search observation store is closed.");
      return readRoutingMetrics(store, namespace, scope, retentionDays, readRows);
    },
    async capacityHistory(window: SearchObservationWindow) {
      if (closed) throw new Error("Search observation store is closed.");
      const { sql, params } = readCapacityHistorySql(namespace, window);
      return summarizeCapacityHistory(await readRows<CapacityHistoryRow>(dialectSql(sql), params));
    },
    async currentCapacity(from: number, workspace?: string) {
      if (closed) throw new Error("Search observation store is closed.");
      const rows = await capacityQuery<{ readonly last_attempt: string | number; readonly sampled_at: string | number | null;
        readonly last_complete: string | number | null; readonly checkout_bytes: string | null;
        readonly index_bytes: string | null; readonly residual_bytes: string | null;
        readonly attempt_complete: number | null;
        readonly expired_snapshots: string | number | null;
        readonly ready_snapshots: string | number | null }>(readCapacity(store.kind, namespace, from, workspace));
      return { roots: rows.slice(0, MAX_CAPACITY_ROOTS), truncated: rows.length > MAX_CAPACITY_ROOTS };
    },
    async append(entries: readonly SearchObservation[]): Promise<void> {
      if (closed) throw new Error("Search observation store is closed.");
      if (entries.length === 0) return;
      if (entries.length > SEARCH_OBSERVATION_BATCH_SIZE) throw new RangeError("Search observation batch is too large.");
      const payload = serializeObservations(entries);
      if (pool) await pool.query(insertSql, [namespace, payload]);
      else useSqlite(connection => connection.prepare(insertSql).run(namespace, payload));
    },
    async read(window: SearchObservationWindow, retentionDays?: number): Promise<readonly SearchObservationRow[]> {
      if (closed) throw new Error("Search observation store is closed.");
      return mergeObservationRows(await readObservations(window, retentionDays));
    },
    async readSeries(window: SearchObservationWindow, retentionDays: number, resolution: number) {
      if (closed) throw new Error("Search observation store is closed.");
      return readObservations(window, retentionDays, resolution);
    },
    async readForWindow(window: SearchObservationWindow, retentionDays: number) {
      if (closed) throw new Error("Search observation store is closed.");
      const rows = await readObservations(window, retentionDays);
      const ids = window.workspace === undefined ? [...new Set(rows.map(row => row.workspace_id))].sort() : [];
      return { rows: mergeObservationRows(rows), workspaces: { ids: ids.slice(0, 200), truncated: ids.length > 200 } };
    },
    async readExportWindow(from: number, to: number, workspaces: readonly string[], retentionDays = 30) {
      if (closed) throw new Error("Search observation store is closed.");
      if (workspaces.length > 16) throw new RangeError("Too many metrics export workspaces.");
      const rows = await readObservations({ from: Math.max(from, to - retentionDays * 86_400_000), to }, retentionDays);
      return [null, ...new Set(workspaces)].flatMap(workspace => mergeObservationRows(workspace === null ? rows :
        rows.filter(row => row.workspace_id === workspace)).map(row => ({ ...row, workspace_id: workspace })));
    },
    async workspaces(window: SearchObservationWindow) {
      if (closed) throw new Error("Search observation store is closed.");
      const limit = 200;
      const rows = await readRows<{ readonly workspace_id: string }>(dialectSql(`
        SELECT DISTINCT workspace_id FROM review_search_observations
        WHERE namespace = ? AND occurred_at >= ? AND occurred_at < ? ORDER BY workspace_id LIMIT ${limit + 1}`),
      [namespace, window.from, window.to]);
      return { ids: rows.slice(0, limit).map(row => row.workspace_id), truncated: rows.length > limit };
    },
    async purgeBefore(cutoff: number): Promise<void> {
      if (closed) return;
      const sql = dialectSql(`DELETE FROM review_search_observations WHERE namespace = ? AND event_id IN (
        SELECT event_id FROM review_search_observations WHERE namespace = ? AND occurred_at < ?
        ORDER BY occurred_at LIMIT ${purgeLimit})`);
      const params = [namespace, namespace, cutoff];
      for (let batch = 0; batch < purgeBatches && !closed; batch++) {
        const removed = pool ? (await pool.query(sql, params)).rowCount
          : useSqlite(connection => connection.prepare(sql).run(...params).changes);
        if (removed !== purgeLimit) break;
        if (!pool) await new Promise<void>(resolve => setImmediate(resolve));
      }
      if (!closed) {
        const purge = purgeCapacity(store.kind, namespace, cutoff);
        if (pool) {
          await pool.query(purge.text, [...purge.params]);
          await pool.query(dialectSql(pruneCapacityHistorySql), [namespace, cutoff]);
        } else useSqlite(connection => {
          connection.prepare(purge.text).run(purge.sqliteParams ?? {});
          connection.prepare(pruneCapacityHistorySql).run(namespace, cutoff);
        });
        await purgeMetricRollups(queryRollup, namespace, cutoff);
      }
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      await pool?.end();
    },
  };
}

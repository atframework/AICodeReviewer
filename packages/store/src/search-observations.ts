import { randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import pg from "pg";

import type { StoreDb } from "./database.js";
import { capacityHistorySample, capacityHistoryUpsertSql, pruneCapacityHistorySql, readCapacityHistorySql,
  summarizeCapacityHistory, type CapacityHistoryRow } from "./search-capacity-history.js";
import { claimRoot, MAX_CAPACITY_ROOTS, purgeCapacity, settleRoot, readCapacity } from "./search-capacity.js";

import { MAX_ROUTING_GROUPED_ROWS, routingStrataQuery, type RoutingGroupRow } from "./routing-strata.js";

export const REVIEW_METRICS_PUBLISHER_SQL = `CREATE TABLE review_metrics_publishers (
  namespace TEXT PRIMARY KEY, next_due BIGINT NOT NULL
);`;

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
const durationsMs = SEARCH_DURATION_SECONDS.map(seconds => Number(seconds) * 1000);
const purgeLimit = 4096;
const purgeBatches = 16;

type SearchPlan = { readonly kind: "unknown" } | {
  readonly kind: "indexed" | "scan" | "mixed";
  readonly candidates: number;
  readonly total: number;
  readonly noNarrowing: boolean;
};

export const searchIncrementalOutcomes = ["published", "seeded", "unsupported", "unavailable", "fallback_ready",
  "fallback_failed", "full_failed", "attempt_cancelled", "cancelled"] as const;
export type SearchValidationStage = "lookup" | "runtime" | "background";
type SearchValidationResult = "valid" | "missing" | "malformed" | "binding" | "content" | "incomplete";
export type SearchCacheAssessment =
  | { readonly kind: "incremental"; readonly outcome: typeof searchIncrementalOutcomes[number]; readonly durationMs: number }
  | { readonly kind: "validation"; readonly outcome: `${SearchValidationStage}:${SearchValidationResult}` |
      `runtime_diagnostic:${"valid" | "invalid" | "incomplete"}`; readonly durationMs?: never }
  | { readonly kind: "quarantine"; readonly outcome: SearchValidationStage; readonly durationMs?: never }
  | { readonly kind: "cache_skip"; readonly outcome: "ttl" | "scope" | "retention"; readonly durationMs?: never };

export type SearchObservation = (
  | { readonly kind: "lookup"; readonly outcome: "hit" | "miss" | "error" | "bypass"; readonly durationMs?: number }
  | { readonly kind: "build"; readonly outcome: "ready" | "failed"; readonly durationMs: number }
  | { readonly kind: "query"; readonly outcome: "matched" | "empty" | "error" | "cancelled" | "timeout" | "unknown";
      readonly durationMs: number; readonly truncated: boolean; readonly plan?: SearchPlan }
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
  readonly no_narrowing: string | number | null;
  readonly candidates: string | number | null;
  readonly total_files: string | number | null;
  readonly latest_at: string | number;
}

const observationColumns = {
  event_id: "text", workspace_id: "text", occurred_at: "bigint", kind: "text", outcome: "text",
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
      duration_bucket: duration === undefined ? null : durationsMs.findIndex(boundary => duration <= boundary),
      truncated: query ? Number(query.truncated) : null,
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

  async function capacityQuery<T extends object>(statement: ReturnType<typeof readCapacity>): Promise<T[]> {
    return pool ? (await pool.query<T>(statement.text, [...statement.params])).rows
      : useSqlite(connection => connection.prepare(statement.text).all(statement.sqliteParams ?? {}) as T[]);
  }
  return {
    async recordCapacity(sample: { id: string; workspace: string; bytes: { checkout: bigint; index: bigint; residual: bigint };
      readySnapshots: number; complete: boolean }, periodMs: number): Promise<boolean> {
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
    async readRouting(scope: { readonly from: number; readonly to: number }) {
      if (closed) throw new Error("Search observation store is closed.");
      const { sql, params } = routingStrataQuery(store.kind, namespace, scope);
      const rows = await readRows<RoutingGroupRow>(sql, params);
      if (rows.length > MAX_ROUTING_GROUPED_ROWS) throw new RangeError("Routing statistics window has too many distinct strata.");
      return rows;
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
    async read(window: SearchObservationWindow): Promise<readonly SearchObservationRow[]> {
      if (closed) throw new Error("Search observation store is closed.");
      const sql = dialectSql(`SELECT kind, outcome, duration_bucket, plan, COUNT(*) AS events,
          SUM(truncated) AS truncated, SUM(no_narrowing) AS no_narrowing, SUM(candidates) AS candidates,
          SUM(total_files) AS total_files, MAX(occurred_at) AS latest_at
        FROM review_search_observations WHERE namespace = ? AND occurred_at >= ? AND occurred_at < ?${
          window.workspace === undefined ? "" : " AND workspace_id = ?"}
        GROUP BY kind, outcome, duration_bucket, plan`);
      const params = [namespace, window.from, window.to, ...(window.workspace === undefined ? [] : [window.workspace])];
      return readRows<SearchObservationRow>(sql, params);
    },
    async readExportWindow(from: number, to: number, workspaces: readonly string[]) {
      if (closed) throw new Error("Search observation store is closed.");
      if (workspaces.length > 16) throw new RangeError("Too many metrics export workspaces.");
      const grouped = `kind, outcome, duration_bucket, plan, COUNT(*) AS events,
          SUM(truncated) AS truncated, SUM(no_narrowing) AS no_narrowing, SUM(candidates) AS candidates,
          SUM(total_files) AS total_files, MAX(occurred_at) AS latest_at`;
      const scoped = workspaces.length ? `UNION ALL
        SELECT workspace_id, ${grouped} FROM events WHERE workspace_id IN (${workspaces.map(() => "?").join(", ")})
        GROUP BY workspace_id, kind, outcome, duration_bucket, plan` : "";
      return readRows<SearchObservationRow & { readonly workspace_id: string | null }>(dialectSql(`
        WITH events AS (SELECT * FROM review_search_observations WHERE namespace = ? AND occurred_at >= ? AND occurred_at < ?)
        SELECT CAST(NULL AS TEXT) AS workspace_id, ${grouped} FROM events GROUP BY kind, outcome, duration_bucket, plan
        ${scoped}`), [namespace, from, to, ...workspaces]);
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
      }
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      await pool?.end();
    },
  };
}

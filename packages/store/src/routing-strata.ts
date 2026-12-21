import type { StoreDb } from "./database.js";
import { metricBucket } from "./review-metric-rollup-schema.js";

type Dialect = "sqlite" | "postgres";

export const ROUTING_WINDOW_INDEX_SQL = "CREATE INDEX idx_review_route_decisions_window ON review_route_decisions(namespace, created_at);";
export const PLANNING_WINDOW_INDEX_SQL = "CREATE INDEX idx_agent_orchestration_window ON agent_orchestration_runs(namespace, created_at);";

export interface RoutingGroupRow {
  readonly workspace_id: string;
  readonly task_kind: string;
  readonly policy: string;
  readonly strategy_name?: string | null;
  readonly assigned: "simple" | "complex";
  readonly sampling_version: number | string;
  readonly probability: number | string;
  readonly eligible: number;
  readonly outcome: string;
  readonly observations: number | string;
  readonly latest_decision: number | string;
  readonly bucket_at?: number | string | null;
}

interface RoutingWindow {
  readonly from: number;
  readonly to: number;
  readonly workspace?: string;
}

const allowedOutcomes = ["missing", "invalid", "unverified_evidence", "uncertain", "unsupported_runtime",
  "unavailable_source", "unavailable_config", "disabled", "same_model", "unpriced_model", "shadow_budget", "shadow_timeout",
  "authorization_revoked", "shadow_request_limit", "shadow_failure", "shadow_interrupted", "shadow_expired"];
export const MAX_ROUTING_GROUPED_ROWS = 32_000;

const jsonField = (kind: Dialect, column: string, path: readonly string[]) => kind === "postgres"
  ? `(${column}::jsonb #>> '{${path.join(",")}}')`
  : `json_extract(${column}, '$.${path.join(".")}')`;

function dialectSql(kind: Dialect, sql: string) {
  let param = 0;
  return kind === "postgres" ? sql.replace(/\?/gu, () => `$${++param}`) : sql;
}

async function readGroupedRows<T extends object>(store: StoreDb, sql: string, params: (string | number)[]) {
  const rows = store.kind === "sqlite" ? store.sqlite.prepare(sql).all(...params) as T[]
    : (await store.pool.query<T>(sql, params)).rows;
  if (rows.length > MAX_ROUTING_GROUPED_ROWS) throw new RangeError("Routing statistics window has too many distinct groups.");
  return rows;
}

/** SQL returns only sums over fixed strata. It does not return run IDs, source or model payloads. */
export function routingStrataQuery(kind: Dialect, namespace: string, scope: RoutingWindow, width?: number) {
  const field = (column: string, path: readonly string[]) => jsonField(kind, column, path);
  const sampling = (...path: readonly string[]) => field("decisions.decision_json", ["evaluation", ...path]);
  const assessment = (...path: readonly string[]) => field("COALESCE(shadow.assessment_json, decisions.inline_assessment_json)", path);
  const literalTrue = kind === "postgres" ? "'true'" : "1";
  const reason = assessment("assessment", "reason");
  const workspaceClause = scope.workspace === undefined ? "" : " AND decisions.workspace_id = ?";
  const bucket = width === undefined ? "" : `${metricBucket("created_at", width)} AS bucket_at, `;
  const sql = `WITH projected AS (
    SELECT decisions.workspace_id, decisions.created_at, ${sampling("stratum", "taskKind")} AS task_kind,
      ${sampling("stratum", "policy")} AS policy, ${field("decisions.decision_json", ["strategyName"])} AS strategy_name,
      ${sampling("stratum", "initialTier")} AS assigned,
      ${sampling("samplingVersion")} AS sampling_version, ${sampling("primary", "probability")} AS probability,
      CASE WHEN ${sampling("eligible")} = ${literalTrue} THEN 1 ELSE 0 END AS eligible,
      CASE WHEN ${sampling("coverageGap")} = 'unsupported_replay' THEN 'unsupported_replay'
        WHEN ${sampling("primary", "selected")} = ${literalTrue} THEN
        CASE
          WHEN ${assessment("decisionId")} IS NULL AND ${reason} IN ('shadow_interrupted', 'shadow_expired') THEN ${reason}
          WHEN ${assessment("decisionId")} IS NULL THEN 'pending'
          WHEN ${assessment("decisionId")} <> ${sampling("decisionId")} THEN 'invalid'
          WHEN ${assessment("assessment", "state")} = 'decisive' AND ${assessment("assessment", "requiredTier")} = 'simple' THEN 'simple'
          WHEN ${assessment("assessment", "state")} = 'decisive' AND ${assessment("assessment", "requiredTier")} = 'complex' THEN 'complex'
          WHEN ${reason} IN (${allowedOutcomes.map(value => `'${value}'`).join(", ")}) THEN ${reason}
          ELSE 'invalid'
        END ELSE 'not_selected' END AS outcome
    FROM review_route_decisions decisions LEFT JOIN review_route_shadow_jobs shadow
      ON decisions.namespace = shadow.namespace AND decisions.run_id = shadow.run_id AND decisions.workspace_id = shadow.workspace_id
      AND shadow.phase = 'shadow' AND ${sampling("stratum", "initialTier")} = 'simple' AND shadow.decision_id = ${sampling("decisionId")}
    WHERE decisions.namespace = ? AND decisions.created_at >= ? AND decisions.created_at < ?${workspaceClause}
      AND decisions.decision_json IS NOT NULL AND ${sampling("decisionId")} IS NOT NULL
  )
  SELECT ${bucket}workspace_id, task_kind, policy, strategy_name, assigned, sampling_version, probability, eligible, outcome,
    count(*) AS observations, max(created_at) AS latest_decision
  FROM projected GROUP BY ${width === undefined ? "" : "bucket_at, "}workspace_id, task_kind, policy, strategy_name, assigned, sampling_version, probability, eligible, outcome
  ORDER BY workspace_id, task_kind, policy, assigned, sampling_version, probability, eligible, outcome
  LIMIT ${MAX_ROUTING_GROUPED_ROWS + 1}`;
  return { sql: dialectSql(kind, sql),
    params: [namespace, scope.from, scope.to, ...(scope.workspace === undefined ? [] : [scope.workspace])] };
}

export interface RoutingStrategyRow {
  readonly workspace_id: string;
  readonly strategy_name: string | null;
  readonly observations: string | number;
  readonly bucket_at?: number | string | null;
}

export interface RoutingInputCoverageRow {
  readonly workspace_id: string;
  readonly reasons_json: string | null;
  readonly observations: string | number;
  readonly bucket_at?: number | string | null;
}

export function routingInputCoverageQuery(kind: Dialect, namespace: string, scope: RoutingWindow, width?: number) {
  const bucket = width === undefined ? "" : `${metricBucket("created_at", width)} AS bucket_at, `;
  const sql = `SELECT ${bucket}workspace_id,
    ${jsonField(kind, "decision_json", ["classification", "incompleteReasons"])} AS reasons_json, COUNT(*) AS observations
    FROM review_route_decisions WHERE namespace = ? AND created_at >= ? AND created_at < ?
    AND ${jsonField(kind, "decision_json", ["classification", "reason"])} = 'incomplete'
    ${scope.workspace === undefined ? "" : "AND workspace_id = ?"}
    GROUP BY ${width === undefined ? "" : "bucket_at, "}workspace_id, reasons_json LIMIT ${MAX_ROUTING_GROUPED_ROWS + 1}`;
  return { sql: dialectSql(kind, sql), params: [namespace, scope.from, scope.to, ...(scope.workspace === undefined ? [] : [scope.workspace])] };
}

export function routingStrategyQuery(kind: Dialect, namespace: string, scope: RoutingWindow, source: "routing" | "planning", width?: number) {
  const [table, column, field] = source === "routing" ? ["review_route_decisions", "decision_json", "strategyName"]
    : ["agent_orchestration_runs", "payload_json", "planningStrategy"];
  const bucket = width === undefined ? "" : `${metricBucket("created_at", width)} AS bucket_at, `;
  const sql = `SELECT ${bucket}workspace_id, ${jsonField(kind, column, [field])} AS strategy_name, COUNT(*) AS observations
    FROM ${table} WHERE namespace = ? AND created_at >= ? AND created_at < ? AND ${column} IS NOT NULL
    ${scope.workspace === undefined ? "" : "AND workspace_id = ?"}
    GROUP BY ${width === undefined ? "" : "bucket_at, "}workspace_id, strategy_name LIMIT ${MAX_ROUTING_GROUPED_ROWS + 1}`;
  return { sql: dialectSql(kind, sql), params: [namespace, scope.from, scope.to, ...(scope.workspace === undefined ? [] : [scope.workspace])] };
}

export async function readRoutingEvaluationStrata(store: StoreDb, namespace: string, scope: RoutingWindow) {
  const { sql, params } = routingStrataQuery(store.kind, namespace, scope);
  return readGroupedRows<RoutingGroupRow>(store, sql, params);
}

export async function readRoutingStrategyUsage(store: StoreDb, namespace: string, scope: RoutingWindow) {
  const filter = `WHERE namespace = ? AND created_at >= ? AND created_at < ?${scope.workspace === undefined ? "" : " AND workspace_id = ?"}`;
  const params = [namespace, scope.from, scope.to, ...(scope.workspace === undefined ? [] : [scope.workspace])];
  const sql = `
    SELECT workspace_id, 'review_routing' AS kind, ${jsonField(store.kind, "decision_json", ["strategyName"])} AS strategy_name,
      COUNT(*) AS observations FROM review_route_decisions ${filter} AND decision_json IS NOT NULL
      GROUP BY workspace_id, strategy_name
    UNION ALL
    SELECT workspace_id, 'task_planning' AS kind, ${jsonField(store.kind, "payload_json", ["planningStrategy"])} AS strategy_name,
      COUNT(*) AS observations FROM agent_orchestration_runs ${filter}
      GROUP BY workspace_id, strategy_name
    ORDER BY kind, workspace_id, strategy_name
    LIMIT ${MAX_ROUTING_GROUPED_ROWS + 1}`;
  const rows = await readGroupedRows<{ workspace_id: string; kind: "review_routing" | "task_planning"; strategy_name: string | null;
    observations: number | string }>(store, dialectSql(store.kind, sql), [...params, ...params]);
  return rows.map(row => ({ workspace: row.workspace_id, kind: row.kind, strategyName: row.strategy_name, count: Number(row.observations) }));
}

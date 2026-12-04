import type { StoreDb } from "./database.js";

type Dialect = "sqlite" | "postgres";

export const ROUTING_WINDOW_INDEX_SQL = "CREATE INDEX idx_review_route_decisions_window ON review_route_decisions(namespace, created_at);";

export interface RoutingGroupRow {
  readonly workspace_id: string;
  readonly task_kind: string;
  readonly policy: string;
  readonly assigned: "simple" | "complex";
  readonly sampling_version: number | string;
  readonly probability: number | string;
  readonly eligible: number;
  readonly outcome: string;
  readonly observations: number | string;
  readonly latest_decision: number | string;
}

interface RoutingWindow {
  readonly from: number;
  readonly to: number;
  readonly workspace?: string;
}

const allowedOutcomes = ["missing", "invalid", "unverified_evidence", "uncertain", "unsupported_runtime",
  "unavailable_source", "unavailable_config", "disabled", "same_model", "unpriced_model", "shadow_budget", "shadow_timeout",
  "shadow_failure", "shadow_interrupted", "shadow_expired"];
export const MAX_ROUTING_GROUPED_ROWS = 32_000;

/** SQL returns only sums over fixed strata. It does not return run IDs, source or model payloads. */
export function routingStrataQuery(kind: Dialect, namespace: string, scope: RoutingWindow) {
  const field = (column: string, path: readonly string[]) => kind === "postgres"
    ? `(${column}::jsonb #>> '{${path.join(",")}}')`
    : `json_extract(${column}, '$.${path.join(".")}')`;
  const sampling = (...path: readonly string[]) => field("decisions.decision_json", ["evaluation", ...path]);
  const assessment = (...path: readonly string[]) => field("COALESCE(shadow.assessment_json, decisions.inline_assessment_json)", path);
  const literalTrue = kind === "postgres" ? "'true'" : "1";
  const reason = assessment("assessment", "reason");
  const workspaceClause = scope.workspace === undefined ? "" : " AND decisions.workspace_id = ?";
  const sql = `WITH projected AS (
    SELECT decisions.workspace_id, decisions.created_at, ${sampling("stratum", "taskKind")} AS task_kind,
      ${sampling("stratum", "policy")} AS policy, ${sampling("stratum", "initialTier")} AS assigned,
      ${sampling("samplingVersion")} AS sampling_version, ${sampling("primary", "probability")} AS probability,
      CASE WHEN ${sampling("eligible")} = ${literalTrue} THEN 1 ELSE 0 END AS eligible,
      CASE WHEN ${sampling("primary", "selected")} = ${literalTrue} THEN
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
  SELECT workspace_id, task_kind, policy, assigned, sampling_version, probability, eligible, outcome,
    count(*) AS observations, max(created_at) AS latest_decision
  FROM projected GROUP BY workspace_id, task_kind, policy, assigned, sampling_version, probability, eligible, outcome
  ORDER BY workspace_id, task_kind, policy, assigned, sampling_version, probability, eligible, outcome
  LIMIT ${MAX_ROUTING_GROUPED_ROWS + 1}`;
  let param = 0;
  return { sql: kind === "postgres" ? sql.replace(/\?/gu, () => `$${++param}`) : sql,
    params: [namespace, scope.from, scope.to, ...(scope.workspace === undefined ? [] : [scope.workspace])] };
}

export async function readRoutingEvaluationStrata(store: StoreDb, namespace: string, scope: RoutingWindow) {
  const { sql, params } = routingStrataQuery(store.kind, namespace, scope);
  const rows = store.kind === "sqlite" ? store.sqlite.prepare(sql).all(...params) as RoutingGroupRow[]
    : (await store.pool.query<RoutingGroupRow>(sql, params)).rows;
  if (rows.length > MAX_ROUTING_GROUPED_ROWS) throw new RangeError("Routing statistics window has too many distinct strata.");
  return rows;
}

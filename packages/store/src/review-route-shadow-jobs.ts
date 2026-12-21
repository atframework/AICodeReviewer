import { randomUUID } from "node:crypto";

import type { ReviewModelRequestReceipt } from "./review-model-requests.js";
import type { StoreDb } from "./database.js";
import { metricBucket } from "./review-metric-rollup-schema.js";
import type { ReviewRouteDecisionKey } from "./review-route-decisions.js";

interface RoutingShadowWindow {
  readonly from: number;
  readonly to: number;
  readonly workspace?: string;
}

export const REVIEW_ROUTE_SHADOW_JOBS_SQL = `
  CREATE TABLE review_route_shadow_jobs (
    namespace TEXT NOT NULL,
    run_id TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    decision_id TEXT NOT NULL,
    phase TEXT NOT NULL CHECK (phase IN ('shadow', 'reverse_shadow')),
    execution_id TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('queued', 'claimed', 'started', 'settled')),
    enqueued_at BIGINT NOT NULL,
    deadline BIGINT NOT NULL,
    claimed_until BIGINT,
    lease_token TEXT,
    source_json TEXT,
    config_snapshot_id TEXT,
    assessment_json TEXT,
    budget_day BIGINT,
    reserved_micros BIGINT,
    cost_micros BIGINT,
    PRIMARY KEY (namespace, run_id, phase),
    FOREIGN KEY (namespace, run_id) REFERENCES review_route_decisions(namespace, run_id) ON DELETE CASCADE
  );
  CREATE INDEX idx_review_shadow_ready ON review_route_shadow_jobs(namespace, state, enqueued_at);
  CREATE INDEX idx_review_shadow_budget ON review_route_shadow_jobs(namespace, budget_day, workspace_id);
`;

export type ReviewRouteShadowPhase = "shadow" | "reverse_shadow";
export interface ReviewRouteShadowSource {
  readonly configSnapshotId: string;
  readonly source: object;
}

export interface ReviewRouteShadowJob extends ReviewRouteShadowSource {
  readonly runId: string;
  readonly workspaceId: string;
  readonly decisionId: string;
  readonly phase: ReviewRouteShadowPhase;
  readonly executionId: string;
  readonly deadline: number;
  readonly remainingMs: number;
  readonly fence: string;
}

interface ShadowReservation {
  readonly globalBudgetMicros?: number;
  readonly costMicros: number;
  readonly dailyBudgetMicros: number | "unlimited";
  readonly maxConcurrent: number;
}

type ShadowAdmission = "started" | "budget" | "busy";

type ShadowRow = {
  run_id: string;
  workspace_id: string;
  decision_id: string;
  phase: ReviewRouteShadowPhase;
  execution_id: string;
  deadline: number | string;
  remaining_ms: number | string;
  source_json: string;
  config_snapshot_id: string;
  lease_token: string;
};

type ShadowStatisticsRow = { phase: ReviewRouteShadowPhase; total: string | number; settled: string | number;
  spent: string; unknown_cost: string | number };

export type WorkspaceShadowStatisticsRow = ShadowStatisticsRow & { workspace_id: string; bucket_at?: number | string | null;
  known_cost: string | number };

const windowSource = `FROM review_route_shadow_jobs jobs JOIN review_route_decisions decisions ON decisions.namespace = jobs.namespace
  AND decisions.run_id = jobs.run_id AND decisions.workspace_id = jobs.workspace_id
  WHERE jobs.namespace = ? AND decisions.created_at >= ? AND decisions.created_at < ?`;
const statisticsColumns = (prefix = "") => `count(*) AS total, sum(CASE WHEN ${prefix}state = 'settled' THEN 1 ELSE 0 END) AS settled,
  CAST(sum(COALESCE(${prefix}cost_micros, 0)) AS TEXT) AS spent,
  sum(CASE WHEN ${prefix}reserved_micros IS NOT NULL AND ${prefix}cost_micros IS NULL THEN 1 ELSE 0 END) AS unknown_cost`;

export function shadowStatisticsQuery(kind: StoreDb["kind"], namespace: string, scope: RoutingShadowWindow, width?: number) {
  const bucket = width === undefined ? "" : `${metricBucket("decisions.created_at", width)} AS bucket_at, `;
  const sql = `SELECT ${bucket}jobs.workspace_id, jobs.phase, ${statisticsColumns("jobs.")},
    count(jobs.cost_micros) AS known_cost ${windowSource}
    ${scope.workspace === undefined ? "" : "AND jobs.workspace_id = ?"}
    GROUP BY ${width === undefined ? "" : "bucket_at, "}jobs.workspace_id, jobs.phase`;
  let index = 0;
  return { sql: kind === "postgres" ? sql.replace(/\?/gu, () => `$${++index}`) : sql,
    params: [namespace, scope.from, scope.to, ...(scope.workspace === undefined ? [] : [scope.workspace])] };
}

function summarizeShadowJobs(row: ShadowStatisticsRow) {
  return { phase: row.phase, total: Number(row.total), settled: Number(row.settled),
    costMicros: row.spent, unknownCostCount: Number(row.unknown_cost) };
}

const claimMs = 60_000;
const taskMs = 15 * 60_000;
const maxInput = 32 * 1024;
const maxAssessment = 4 * 1024;
const dayMs = 86_400_000;

function boundedJson(value: object, limit: number): string {
  const json = JSON.stringify(value);
  if (Buffer.byteLength(json) > limit) throw new RangeError("Review shadow record exceeds its storage limit.");
  return json;
}

type SealedJobTable = "blind_audit_jobs" | "candidate_shadow_jobs" | "feedback_analysis_jobs" | "specialist_shadow_jobs";
function shadowLifecycle(store: StoreDb, namespace: string, table: "review_route_shadow_jobs" | SealedJobTable) {
  const now = store.kind === "sqlite" ? "CAST(unixepoch('subsec') * 1000 AS INTEGER)"
    : "FLOOR(EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::BIGINT";
  const statementNow = store.kind === "postgres" ? "FLOOR(EXTRACT(EPOCH FROM statement_timestamp()) * 1000)::BIGINT" : now;
  const selectLock = store.kind === "postgres" ? "FOR UPDATE SKIP LOCKED" : "";
  const owned = `namespace = ? AND run_id = ? AND phase = ? AND lease_token = ? AND claimed_until > ${now} AND deadline > ${now}`;
  const fence = (job: ReviewRouteShadowJob) => [namespace, job.runId, job.phase, job.fence];
  async function query<Row extends object>(sql: string, params: readonly (string | number | null)[]): Promise<Row[]> {
    if (store.kind === "sqlite") return store.sqlite.prepare(sql).all(...params) as Row[];
    let index = 0;
    return (await store.pool.query<Row>(sql.replace(/\?/gu, () => `$${++index}`), [...params])).rows;
  }

  const lifecycle = {
    async claim(): Promise<ReviewRouteShadowJob | undefined> {
      const rows = await query<ShadowRow>(`WITH candidate AS (
        SELECT run_id, phase FROM ${table} WHERE namespace = ? AND deadline > ${now}
        AND (state = 'queued' OR (state = 'claimed' AND claimed_until <= ${now}))
        ORDER BY enqueued_at, run_id, phase LIMIT 1 ${selectLock}
      ) UPDATE ${table} SET state = 'claimed', lease_token = ?, claimed_until = ${now} + ?
        WHERE namespace = ? AND (run_id, phase) IN (SELECT run_id, phase FROM candidate)
        AND (state = 'queued' OR (state = 'claimed' AND claimed_until <= ${now}))
        RETURNING run_id, workspace_id, decision_id, phase, execution_id, deadline, deadline - ${statementNow} AS remaining_ms,
          source_json, config_snapshot_id, lease_token`,
      [namespace, randomUUID(), claimMs, namespace]);
      const row = rows[0];
      if (!row) return undefined;
      return { runId: row.run_id, workspaceId: row.workspace_id, decisionId: row.decision_id,
        phase: row.phase, executionId: row.execution_id, deadline: Number(row.deadline), remainingMs: Number(row.remaining_ms),
        fence: row.lease_token, configSnapshotId: row.config_snapshot_id,
        source: JSON.parse(row.source_json) as object };
    },
    async start(job: ReviewRouteShadowJob, reservation: ShadowReservation): Promise<ShadowAdmission> {
      const { costMicros, dailyBudgetMicros, maxConcurrent } = reservation;
      const cap = reservation.globalBudgetMicros;
      if (cap !== undefined && (!Number.isSafeInteger(cap) || cap < costMicros || table !== "feedback_analysis_jobs")) return "budget";
      if (![costMicros, maxConcurrent].every(n => Number.isSafeInteger(n) && n > 0)) return "budget";
      const unlimited = dailyBudgetMicros === "unlimited";
      if (unlimited ? table !== "specialist_shadow_jobs" && table !== "candidate_shadow_jobs"
        : !Number.isSafeInteger(dailyBudgetMicros) || dailyBudgetMicros < 1) return "budget";
      const day = `(${statementNow} / ${dayMs})`;
      const countActive = `SELECT count(*) AS n FROM ${table} WHERE namespace = ? AND workspace_id = ?
        AND state = 'started' AND deadline > ${statementNow}`;
      const reserve = `UPDATE ${table} SET state = 'started', claimed_until = deadline,
          budget_day = ${day}, reserved_micros = ? WHERE ${owned} AND state = 'claimed'
        ${unlimited ? "" : `AND ? + COALESCE((SELECT SUM(COALESCE(cost_micros, reserved_micros)) FROM ${table}
          WHERE namespace = ? AND workspace_id = ? AND budget_day = ${day}), 0) <= ?`}
        ${cap === undefined ? "" : `AND ? + COALESCE((SELECT SUM(COALESCE(cost_micros, reserved_micros)) FROM ${table}
          WHERE namespace = ? AND budget_day = ${day}), 0) <= ?`} RETURNING run_id`;
      const scope = [namespace, job.workspaceId];
      const params = [costMicros, ...fence(job)];
      if (!unlimited) params.push(costMicros, ...scope, dailyBudgetMicros);
      if (cap !== undefined) params.push(costMicros, namespace, cap);
      type Counter = { readonly n: string | number };
      if (store.kind === "sqlite") {
        const sqlite = store.sqlite;
        return sqlite.transaction((): ShadowAdmission => {
          const { n } = sqlite.prepare(countActive).get(...scope) as Counter;
          if (Number(n) >= maxConcurrent) return "busy";
          return sqlite.prepare(reserve).get(...params) ? "started" : "budget";
        }).immediate();
      }
      const client = await store.pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SET LOCAL lock_timeout = '500ms'");
        const lock = table === "review_route_shadow_jobs" ? "review-shadow-budget" :
          table === "candidate_shadow_jobs" ? "candidate-budget" :
          table === "specialist_shadow_jobs" ? "specialist-budget" : table === "blind_audit_jobs" ? "blind-audit-budget" : "feedback-budget";
        const lockScope = table === "feedback_analysis_jobs" ? [lock, namespace] : [lock, namespace, job.workspaceId];
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [JSON.stringify(lockScope)]);
        const [count] = (await client.query<Counter>(`SELECT count(*) AS n FROM ${table} WHERE namespace = $1 AND workspace_id = $2 AND state = 'started' AND deadline > ${statementNow}`, scope)).rows;
        const busy = Number(count?.n ?? 0) >= maxConcurrent;
        let index = 0;
        const { rows } = busy ? { rows: [] } : await client.query(reserve.replace(/\?/gu, () => `$${++index}`), params);
        await client.query("COMMIT");
        return busy ? "busy" : rows.length === 1 ? "started" : "budget";
      } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        throw error;
      } finally {
        client.release();
      }
    },
    async settle(job: ReviewRouteShadowJob, assessment: object, costMicros: number | null): Promise<boolean> {
      if (costMicros !== null && (!Number.isSafeInteger(costMicros) || costMicros < 0)) throw new RangeError("Invalid review shadow cost.");
      const rows = await query(`UPDATE ${table} SET state = 'settled', assessment_json = ?, cost_micros = ?,
          source_json = NULL, config_snapshot_id = NULL, lease_token = NULL, claimed_until = NULL
        WHERE ${owned} AND state IN ('claimed', 'started') RETURNING run_id`,
      [boundedJson(assessment, table === "specialist_shadow_jobs" ? 16 * 1024 : maxAssessment), costMicros, ...fence(job)]);
      return rows.length === 1;
    },
    async expire(): Promise<void> {
      await query(`UPDATE ${table} SET state = 'settled', config_snapshot_id = NULL, source_json = NULL,
        claimed_until = NULL, lease_token = NULL, assessment_json = CASE WHEN state = 'started' THEN ? ELSE ? END
        WHERE namespace = ? AND (run_id, phase) IN (SELECT run_id, phase FROM ${table}
          WHERE namespace = ? AND deadline <= ${now} AND state <> 'settled' ORDER BY deadline LIMIT 256)
          AND deadline <= ${now} AND state <> 'settled' RETURNING run_id`,
      [boundedJson({ assessment: { state: "unknown", reason: "shadow_interrupted" } }, maxAssessment),
        boundedJson({ assessment: { state: "unknown", reason: "shadow_expired" } }, maxAssessment), namespace, namespace]);
    },
  };
  return { lifecycle, query, now, statementNow };
}

export function createReviewRouteShadowStore(store: StoreDb, namespace: string) {
  const { lifecycle, query, now, statementNow } = shadowLifecycle(store, namespace, "review_route_shadow_jobs");
  const field = (...path: readonly string[]) => store.kind === "postgres" ? `(decision_json::jsonb #>> '{${path.join(",")}}')`
    : `json_extract(decision_json, '$.${path.join(".")}')`;
  const literalTrue = store.kind === "postgres" ? "'true'" : "1";
  return {
    ...lifecycle,
    async enqueue(key: ReviewRouteDecisionKey, decisionId: string, phase: ReviewRouteShadowPhase, input: ReviewRouteShadowSource): Promise<boolean> {
      const source = boundedJson(input.source, maxInput);
      const tier = phase === "shadow" ? "simple" : "complex";
      const sample = phase === "shadow" ? "primary" : "complexReplay";
      const rows = await query(`INSERT INTO review_route_shadow_jobs
        (namespace, run_id, workspace_id, decision_id, phase, execution_id, state, enqueued_at, deadline, source_json, config_snapshot_id)
        SELECT namespace, run_id, workspace_id, ?, ?, ?, 'queued', ${statementNow}, ${statementNow} + ?, ?, ? FROM review_route_decisions
        WHERE namespace = ? AND run_id = ? AND workspace_id = ? AND input_identity = ? AND decision_json IS NOT NULL
          AND ${field("evaluation", "decisionId")} = ? AND ${field("evaluation", "eligible")} = ${literalTrue}
          AND ${field("evaluation", "stratum", "initialTier")} = '${tier}' AND ${field("evaluation", sample, "selected")} = ${literalTrue}
        ON CONFLICT (namespace, run_id, phase) DO NOTHING RETURNING run_id`,
      [decisionId, phase, randomUUID(), taskMs, source, input.configSnapshotId, namespace, key.runId, key.workspaceId, key.identity, decisionId]);
      return rows.length === 1;
    },
    async statistics(scope: RoutingShadowWindow) {
      const rows = await query<ShadowStatisticsRow>(`SELECT jobs.phase, ${statisticsColumns("jobs.")} ${windowSource}
          ${scope.workspace === undefined ? "" : "AND jobs.workspace_id = ?"} GROUP BY jobs.phase ORDER BY jobs.phase`,
      [namespace, scope.from, scope.to, ...(scope.workspace === undefined ? [] : [scope.workspace])]);
      return rows.map(summarizeShadowJobs);
    },
    async listActiveConfigSnapshotIds(): Promise<readonly string[]> {
      const rows = await query<{ config_snapshot_id: string }>(`SELECT DISTINCT config_snapshot_id FROM review_route_shadow_jobs
        WHERE namespace = ? AND state <> 'settled' AND deadline > ${now}
          AND config_snapshot_id IS NOT NULL AND config_snapshot_id NOT LIKE 'file:%'`, [namespace]);
      return rows.map(row => row.config_snapshot_id);
    },
    async exportStatistics(window: Pick<RoutingShadowWindow, "from" | "to">, workspaces: readonly string[]) {
      const visible = workspaces.length ? `UNION ALL SELECT workspace_id, phase, state, cost_micros, reserved_micros FROM observed
        WHERE workspace_id IN (${workspaces.map(() => "?").join(", ")})` : "";
      const rows = await query<ShadowStatisticsRow & { workspace_id: string | null }>(`WITH observed AS (
        SELECT jobs.workspace_id, jobs.phase, jobs.state, jobs.cost_micros, jobs.reserved_micros ${windowSource}
      ), exported AS (
        SELECT CAST(NULL AS TEXT) AS workspace_id, phase, state, cost_micros, reserved_micros FROM observed ${visible}
      ) SELECT workspace_id, phase, ${statisticsColumns()} FROM exported GROUP BY workspace_id, phase ORDER BY workspace_id, phase`,
      [namespace, window.from, window.to, ...workspaces]);
      return rows.map(row => ({ ...summarizeShadowJobs(row), workspace: row.workspace_id }));
    },
  };
}

export const CANDIDATE_SHADOW_SQL = `
  CREATE TABLE candidate_shadow_jobs (
    namespace TEXT NOT NULL, run_id TEXT NOT NULL, workspace_id TEXT NOT NULL,
    decision_id TEXT NOT NULL, phase TEXT NOT NULL CHECK (phase = 'shadow'), execution_id TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('queued', 'claimed', 'started', 'settled')),
    enqueued_at BIGINT NOT NULL, deadline BIGINT NOT NULL, claimed_until BIGINT, lease_token TEXT,
    source_json TEXT, config_snapshot_id TEXT, assessment_json TEXT,
    budget_day BIGINT, reserved_micros BIGINT, cost_micros BIGINT,
    PRIMARY KEY (namespace, run_id)
  );
  CREATE INDEX idx_candidate_shadow_ready ON candidate_shadow_jobs(namespace, state, enqueued_at);
  CREATE INDEX idx_candidate_shadow_budget ON candidate_shadow_jobs(namespace, budget_day, workspace_id);
`;

export const FEEDBACK_ANALYSIS_SQL = CANDIDATE_SHADOW_SQL.replaceAll("candidate_shadow", "feedback_analysis") + `
  ALTER TABLE review_feedback_events ADD COLUMN analysis_digest TEXT;
`;

export const SPECIALIST_SHADOW_SQL = CANDIDATE_SHADOW_SQL.replaceAll("candidate_shadow", "specialist_shadow");

export const BLIND_AUDIT_SQL = CANDIDATE_SHADOW_SQL.replaceAll("candidate_shadow", "blind_audit");

export const SPECIALIST_ASSIGNMENTS_SQL = "ALTER TABLE specialist_shadow_jobs ADD COLUMN assigned_roles TEXT;";

const specialistRoles = new Set(["migration", "recovery", "access", "deployment", "memory_safety", "concurrency",
  "compatibility", "configuration", "performance"]);
const specialistFailureStates = new Set(["invalid_output", "request_failed", "timeout", "cancelled"]);
const specialistOutputDetails = new Set([
  "truncated", "reasoning_only", "empty_content", "oversized_output", "invalid_json", "duplicate_key", "schema_mismatch", "invalid_reference",
]);
const specialistFinishReasons = new Set(["stop", "length", "content_filter", "tool_calls", "other"]);

export interface SpecialistFailureDetail {
  role: string;
  state: "invalid_output" | "request_failed" | "timeout" | "cancelled";
  detail?: string;
  httpStatus?: number;
  finishReason?: string;
}

function assignedRoles(row: { assigned_roles: string | null; assessment_json: string | null }) {
  // Pre-047 jobs only recorded their selected roles in a completed assessment.
  try {
    const roles: unknown = row.assigned_roles?.split(",") ??
      (row.assessment_json ? JSON.parse(row.assessment_json)?.risk?.roles : undefined);
    return Array.isArray(roles) ? roles.filter((role: string) => specialistRoles.has(role)) : [];
  } catch { return []; }
}

interface SpecialistDetail {
  partialReasons?: string[];
  assigned: string[];
  completed: string[];
  executed: string[];
  failed: string[];
  failureDetails: SpecialistFailureDetail[];
  uncovered: string[];
  valid: string[];
  duplicates: string[];
  findings: string[];
  confirmed: string[];
  refuted: string[];
  inconclusive: string[];
  requests: number;
  queueMs?: number;
  timings?: { role: string; dispatchMs: number; elapsedMs: number; firstByteMs?: number; headersMs?: number;
    reasoningTokens?: number; completionTokens?: number; retry: boolean }[];
  verificationRequests: number;
  tokens: number | null;
  promptTokens: number | null;
  completionTokens: number | null;
  durationMs: number | null;
  costMicros: number | null;
  budget: boolean;
  blocked: boolean;
  settled: boolean;
}

type SpecialistRecord = { run_id: string; enqueued_at: number | string; started_at: number | string | null; workspace_id: string; assigned_roles: string | null;
  assessment_json: string | null; phase: string | null; receipt_json: string | null; state: string; cost_micros: number | string | null };

function specialistSummary(row: SpecialistRecord): SpecialistDetail {
  const assigned = assignedRoles(row);
  const stats: SpecialistDetail = {
    assigned, completed: [], executed: [], failed: [], failureDetails: [], uncovered: [], valid: [], duplicates: [], findings: [],
    confirmed: [], refuted: [], inconclusive: [], requests: 0, verificationRequests: 0, tokens: null,
    promptTokens: null, completionTokens: null,
    costMicros: row.cost_micros === null ? null : Number(row.cost_micros), durationMs: null,
    budget: false, blocked: false, settled: row.state === "settled",
  };
  if (!stats.settled || !row.assessment_json) return stats;
  try {
    const data = JSON.parse(row.assessment_json);
    const reason = data?.assessment?.reason ?? data?.reason;
    stats.budget = reason === "shadow_budget";
    stats.blocked = Boolean(reason) && !stats.budget;
    if (Number.isSafeInteger(data?.durationMs) && data.durationMs >= 0) stats.durationMs = data.durationMs;
    if (Array.isArray(data?.risk?.uncovered)) {
      stats.uncovered = data.risk.uncovered.filter((role: string) => specialistRoles.has(role));
    }
    if (data?.state === "partial") {
      const allowed = new Set(["sampled", "uncovered", "ci", "invalid_reference", "insufficient", "invalid_output",
        "request_failed", "cancelled", "timeout", "verification"]);
      const reasons: string[] = Array.isArray(data.partialReasons)
        ? data.partialReasons.filter((reason: string) => allowed.has(reason)) : [];
      stats.partialReasons = reasons.length ? reasons : ["partial"];
    }
    if (!Array.isArray(data?.checks)) return stats;
    for (const check of data.checks) {
      const role = check?.role;
      if (!assigned.includes(role)) continue;
      if (check.state === "duplicate") stats.duplicates.push(role);
      else if (check.state === "finding") {
        stats.findings.push(role);
        if (check.verdict === "confirmed") stats.confirmed.push(role);
        else if (check.verdict === "refuted" || check.verdict === "pre_existing") stats.refuted.push(role);
        else stats.inconclusive.push(role);
      } else if (check.state === "insufficient") stats.inconclusive.push(role);
      else if (check.state !== "none") {
        stats.failed.push(role);
        if (typeof check.state === "string" && specialistFailureStates.has(check.state)) {
          const detail = typeof check.detail === "string" && specialistOutputDetails.has(check.detail)
            ? check.detail : undefined;
          stats.failureDetails.push({
            role,
            state: check.state as SpecialistFailureDetail["state"],
            ...(detail ? { detail } : {}),
          });
        }
      }
      if (check.state === "none" || check.state === "finding") stats.valid.push(role);
    }
  } catch { stats.blocked = true; }
  return stats;
}

function addSpecialistRequest(stats: SpecialistDetail, row: SpecialistRecord) {
  if (!row.phase?.startsWith("specialist_")) return;
  const role = row.phase.slice("specialist_".length);
  if (!specialistRoles.has(role) && role !== "verify") return;
  let receipt: ReviewModelRequestReceipt | undefined;
  try { if (row.receipt_json) receipt = JSON.parse(row.receipt_json); } catch { return; }
  // Journal start alone cannot prove the provider was contacted.
  if (!receipt || receipt.state === "not_sent" || (role !== "verify" && !stats.assigned.includes(role))) return;
  const usage = receipt.usage;
  const promptTokens = typeof usage?.promptTokens === "number" && Number.isSafeInteger(usage.promptTokens) && usage.promptTokens >= 0
    ? usage.promptTokens : null;
  const completionTokens = typeof usage?.completionTokens === "number" && Number.isSafeInteger(usage.completionTokens) && usage.completionTokens >= 0
    ? usage.completionTokens : null;
  const tokens = usage?.totalTokens ?? (promptTokens !== null && completionTokens !== null
    ? promptTokens + completionTokens : null);
  if (!stats.requests) {
    stats.tokens = 0;
    stats.promptTokens = 0;
    stats.completionTokens = 0;
  }
  stats.tokens = stats.tokens === null || tokens === null ? null : stats.tokens + tokens;
  stats.promptTokens = stats.promptTokens === null || promptTokens === null ? null : stats.promptTokens + promptTokens;
  stats.completionTokens = stats.completionTokens === null || completionTokens === null ? null : stats.completionTokens + completionTokens;
  stats.requests++;
  if (row.started_at !== null) {
    const wait = Number(row.started_at) - Number(row.enqueued_at);
    if (Number.isSafeInteger(wait) && wait >= 0) stats.queueMs = Math.min(stats.queueMs ?? Infinity, wait);
  }
  const t = receipt.timing;
  const valid = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
  if (t && valid(t.elapsedMs) && valid(t.dispatchMs) && (stats.timings?.length ?? 0) < 64) {
    (stats.timings ??= []).push({ role, elapsedMs: t.elapsedMs, dispatchMs: t.dispatchMs, retry: valid(receipt.retryOfTurn),
      ...(valid(t.headersMs) ? { headersMs: t.headersMs } : {}),
      ...(valid(t.firstByteMs) ? { firstByteMs: t.firstByteMs } : {}),
      ...(valid(usage?.reasoningTokens) ? { reasoningTokens: usage.reasoningTokens } : {}),
      ...(completionTokens !== null ? { completionTokens } : {}) });
  }
  if (role === "verify") { stats.verificationRequests++; return; }
  if (!stats.executed.includes(role)) stats.executed.push(role);
  const failure = stats.failureDetails.find(item => item.role === role);
  const httpStatus = typeof receipt.status === "number" && Number.isSafeInteger(receipt.status) && receipt.status >= 400
    ? receipt.status : undefined;
  const finishReason = typeof receipt.finishReason === "string" && specialistFinishReasons.has(receipt.finishReason)
    ? receipt.finishReason : undefined;
  if (receipt.state === "completed") {
    if (!stats.completed.includes(role)) stats.completed.push(role);
    if (failure && finishReason && !failure.finishReason) failure.finishReason = finishReason;
  } else {
    if (!stats.failed.includes(role)) stats.failed.push(role);
    if (failure) {
      if (httpStatus !== undefined && failure.httpStatus === undefined) failure.httpStatus = httpStatus;
    } else {
      stats.failureDetails.push({
        role,
        state: "request_failed",
        ...(httpStatus !== undefined ? { httpStatus } : {}),
      });
    }
  }
}

export function createSpecialistShadowStore(store: StoreDb, namespace: string) {
  const { query } = shadowLifecycle(store, namespace, "specialist_shadow_jobs");
  return {
    ...sealedJobs(store, namespace, "specialist_shadow_jobs"),
    async agents(runs: readonly { id: string; workspaceId: string }[]) {
      const result = new Map<string, SpecialistDetail>();
      if (!runs.length) return result;
      const scopes = new Map(runs.map(run => [run.id, run.workspaceId]));
      // The journal belongs to the shadow execution. Never load sealed patches here.
      const rows = await query<SpecialistRecord>(`SELECT j.run_id,j.workspace_id,j.assigned_roles,
          j.assessment_json,j.state,j.cost_micros,j.enqueued_at,r.started_at,r.phase,r.receipt_json
        FROM specialist_shadow_jobs j LEFT JOIN review_model_requests r
          ON r.namespace=j.namespace AND r.workspace_id=j.workspace_id AND r.run_id=j.execution_id
        WHERE j.namespace=? AND j.run_id IN (${[...scopes.keys()].map(() => "?").join(",")}) ORDER BY j.run_id,r.model_turn`, [namespace, ...scopes.keys()]);
      for (const row of rows) {
        if (scopes.get(row.run_id) !== row.workspace_id) continue;
        let agents = result.get(row.run_id);
        if (!agents) {
          agents = specialistSummary(row);
          result.set(row.run_id, agents);
        }
        addSpecialistRequest(agents, row);
      }
      // A recovered transport failure still contributes to physical usage, not to failed roles.
      for (const stats of result.values()) {
        stats.valid = stats.valid.filter(role => stats.completed.includes(role));
        const recovered = (role: string) => stats.completed.includes(role) &&
          stats.failureDetails.some(detail => detail.role === role && detail.state === "request_failed") &&
          (stats.valid.includes(role) || stats.inconclusive.includes(role) || stats.duplicates.includes(role));
        stats.failed = stats.failed.filter(role => !recovered(role));
        stats.failureDetails = stats.failureDetails.filter(detail => !recovered(detail.role));
      }
      return result;
    },
  };
}

export function createBlindAuditStore(store: StoreDb, namespace: string) {
  return sealedJobs(store, namespace, "blind_audit_jobs");
}

export function createCandidateShadowStore(store: StoreDb, namespace: string) {
  return sealedJobs(store, namespace, "candidate_shadow_jobs");
}

export function createFeedbackAnalysisStore(store: StoreDb, namespace: string) {
  return sealedJobs(store, namespace, "feedback_analysis_jobs");
}

function sealedJobs(store: StoreDb, namespace: string, table: SealedJobTable) {
  const { lifecycle, query, statementNow } = shadowLifecycle(store, namespace, table);
  return {
    ...lifecycle,
    async enqueue(runId: string, workspaceId: string, digest: string, configSnapshotId: string, sealed: string, roles?: readonly string[], executionMs = 0) {
      const specialist = table === "specialist_shadow_jobs";
      const rows = await query(`INSERT INTO ${table}
        (namespace, run_id, workspace_id, decision_id, phase, execution_id, state, enqueued_at, deadline, source_json, config_snapshot_id${specialist ? ", assigned_roles" : ""})
        VALUES (?, ?, ?, ?, 'shadow', ?, 'queued', ${statementNow}, ${statementNow} + ?, ?, ?${specialist ? ", ?" : ""})
        ON CONFLICT (namespace, run_id) DO NOTHING RETURNING run_id`,
      [namespace, runId, workspaceId, digest, randomUUID(), taskMs + executionMs, boundedJson({ sealed }, 192 * 1024), configSnapshotId,
        ...(specialist ? [roles?.join(",") ?? null] : [])]);
      return rows.length === 1;
    },
    async read(workspaceId: string, runId: string) {
      const [row] = await query<{ state: string; decision_id: string; assessment_json: string | null }>(
        `SELECT state, decision_id, assessment_json FROM ${table} WHERE namespace = ? AND workspace_id = ? AND run_id = ?`,
        [namespace, workspaceId, runId]);
      return row && { state: row.state, digest: row.decision_id,
        assessment: row.assessment_json ? JSON.parse(row.assessment_json) as object : null };
    },
    async purgeBefore(cutoff: number) {
      const rows = await query(`DELETE FROM ${table} WHERE namespace = ? AND run_id IN (
        SELECT run_id FROM ${table} WHERE namespace = ? AND state = 'settled'
        AND enqueued_at < ? AND enqueued_at < ${statementNow} - ${dayMs} ORDER BY enqueued_at LIMIT 500
      ) RETURNING run_id`, [namespace, namespace, cutoff]);
      return rows.length;
    },
  };
}

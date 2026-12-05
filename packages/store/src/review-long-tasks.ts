import { randomUUID } from "node:crypto";

import type { StoreDb } from "./database.js";

export const REVIEW_LONG_TASKS_SQL = `
  CREATE TABLE review_long_tasks (
    namespace TEXT NOT NULL,
    task_id TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    run_id TEXT NOT NULL,
    config_snapshot TEXT NOT NULL,
    input_digest TEXT NOT NULL,
    plan_json TEXT NOT NULL,
    route_json TEXT,
    classification_started INTEGER NOT NULL DEFAULT 0 CHECK (classification_started IN (0, 1)),
    completed_json TEXT NOT NULL,
    next_step INTEGER NOT NULL DEFAULT 0 CHECK (next_step >= 0),
    step_count INTEGER NOT NULL CHECK (step_count > 0),
    state TEXT NOT NULL CHECK (state IN ('queued', 'running', 'succeeded', 'failed', 'cancelled', 'unknown')),
    created_at BIGINT NOT NULL,
    finished_at BIGINT,
    deadline BIGINT NOT NULL,
    lease_token TEXT,
    lease_until BIGINT,
    active_effect INTEGER NOT NULL DEFAULT 0 CHECK (active_effect IN (0, 1)),
    remaining_micros BIGINT NOT NULL CHECK (remaining_micros >= 0),
    reserved_micros BIGINT NOT NULL DEFAULT 0 CHECK (reserved_micros >= 0),
    stop_reason TEXT,
    PRIMARY KEY (namespace, task_id),
    UNIQUE (namespace, workspace_id, run_id),
    CHECK (next_step <= step_count),
    CHECK ((lease_token IS NULL) = (lease_until IS NULL))
  );
  CREATE INDEX idx_review_long_task_claim ON review_long_tasks(namespace, state, lease_until, created_at);
  CREATE INDEX idx_review_long_task_retention ON review_long_tasks(namespace, finished_at);
`;

export interface ReviewLongTaskStep {
  readonly id: string;
  readonly instruction: string;
  readonly successCriteria: string;
  readonly dependsOn?: readonly string[];
  readonly effect: "read_only" | "external";
}

export interface ReviewLongTaskPlan {
  readonly objective: string;
  readonly source: object;
  readonly steps: readonly ReviewLongTaskStep[];
}

interface ReviewLongTaskInput {
  readonly taskId: string;
  readonly workspaceId: string;
  readonly runId: string;
  readonly configSnapshot: string;
  readonly inputDigest: string;
  readonly plan: ReviewLongTaskPlan;
  readonly deadline: number;
  readonly budgetMicros: number;
}

interface TaskFence {
  readonly taskId: string;
  readonly fence: string;
}

export interface ReviewLongTaskCompletedStep {
  readonly stepId: string;
  readonly evidence: object;
  readonly costMicros: number;
  /** Absent in receipts created before criterion-level acceptance. */
  readonly acceptance?: {
    readonly assessment: "answered" | "inconclusive" | "blocked";
    readonly gap?: string;
    readonly verifier?: { readonly providerId: string; readonly modelId: string };
  };
}

type Route = { readonly decisionId: string; readonly tier: "simple" | "complex"; readonly modelChain: string };
type State = "queued" | "running" | "succeeded" | "failed" | "cancelled" | "unknown";

interface TaskRow {
  task_id: string;
  workspace_id: string;
  run_id: string;
  config_snapshot: string;
  input_digest: string;
  plan_json: string;
  route_json: string | null;
  classification_started: number;
  completed_json: string;
  next_step: number;
  state: State;
  deadline: number | string;
  lease_token: string | null;
  active_effect: number;
  remaining_micros: number | string;
  reserved_micros: number | string;
  stop_reason: string | null;
}

function boundedJson(value: object, bytes: number): string {
  const encoded = JSON.stringify(value);
  if (Buffer.byteLength(encoded) > bytes) throw new RangeError("Long task data exceeds its storage limit.");
  return encoded;
}

function positiveInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

function fromRow(row: TaskRow) {
  return {
    taskId: row.task_id, workspaceId: row.workspace_id, runId: row.run_id, configSnapshot: row.config_snapshot,
    inputDigest: row.input_digest, plan: JSON.parse(row.plan_json) as ReviewLongTaskPlan,
    route: row.route_json ? JSON.parse(row.route_json) as Route : null,
    classificationStarted: row.classification_started !== 0,
    completed: JSON.parse(row.completed_json) as ReviewLongTaskCompletedStep[], nextStep: row.next_step, state: row.state,
    deadline: Number(row.deadline), fence: row.lease_token, activeEffect: row.active_effect !== 0,
    remainingMicros: Number(row.remaining_micros), reservedMicros: Number(row.reserved_micros), stopReason: row.stop_reason,
  };
}

export function createReviewLongTaskStore(store: StoreDb, namespace: string) {
  const now = store.kind === "sqlite" ? "CAST(unixepoch('subsec') * 1000 AS INTEGER)"
    : "FLOOR(EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::BIGINT";
  const forUpdate = store.kind === "postgres" ? "FOR UPDATE SKIP LOCKED" : "";
  const owned = `namespace = ? AND task_id = ? AND state = 'running' AND lease_token = ? AND lease_until > ${now} AND deadline > ${now}`;
  const fenceParams = (fence: TaskFence) => [namespace, fence.taskId, fence.fence];
  async function query<Row extends object>(sql: string, params: readonly (string | number)[]) {
    if (store.kind === "sqlite") return store.sqlite.prepare(sql).all(...params) as Row[];
    let index = 0;
    return (await store.pool.query<Row>(sql.replace(/\?/gu, () => `$${++index}`), [...params])).rows;
  }
  const acted = async (sql: string, params: readonly (string | number)[]) =>
    (await query<{ task_id: string }>(`${sql} RETURNING task_id`, params)).length === 1;
  return {
    async submit(input: ReviewLongTaskInput) {
      const { taskId, workspaceId, runId, configSnapshot, inputDigest, plan, deadline, budgetMicros } = input;
      if (!plan.steps.length || plan.steps.length > 32 || new Set(plan.steps.map(step => step.id)).size !== plan.steps.length ||
        !positiveInteger(deadline) || !positiveInteger(budgetMicros)) throw new RangeError("Invalid long task plan or budget.");
      const value = boundedJson(plan, 64 * 1024);
      return acted(`INSERT INTO review_long_tasks (namespace, task_id, workspace_id, run_id, config_snapshot, input_digest,
          plan_json, step_count, completed_json, state, created_at, deadline, remaining_micros)
        SELECT ?, ?, ?, ?, ?, ?, ?, ?, '[]', 'queued', ${now}, ?, ? WHERE ? > ${now} ON CONFLICT DO NOTHING`,
      [namespace, taskId, workspaceId, runId, configSnapshot, inputDigest, value, plan.steps.length, deadline, budgetMicros, deadline]);
    },
    async read(taskId: string, workspaceId: string) {
      const [row] = await query<TaskRow>("SELECT * FROM review_long_tasks WHERE namespace = ? AND task_id = ? AND workspace_id = ?",
        [namespace, taskId, workspaceId]);
      return row ? fromRow(row) : undefined;
    },
    async listActiveConfigSnapshotIds(): Promise<readonly string[]> {
      const rows = await query<Pick<TaskRow, "config_snapshot">>(`SELECT DISTINCT config_snapshot FROM review_long_tasks
        WHERE namespace = ? AND state IN ('queued', 'running') AND deadline > ${now} AND config_snapshot NOT LIKE 'file:%'`, [namespace]);
      return rows.map(row => row.config_snapshot);
    },
    async hasPending() {
      const rows = await query<{ task_id: string }>(`SELECT task_id FROM review_long_tasks
        WHERE namespace = ? AND state IN ('queued', 'running') LIMIT 1`, [namespace]);
      return rows.length !== 0;
    },
    async purgeTerminalBefore(cutoff: number): Promise<void> {
      await query(`DELETE FROM review_long_tasks WHERE namespace = ? AND finished_at < ? RETURNING task_id`, [namespace, cutoff]);
    },
    async claim(leaseMs: number) {
      if (!positiveInteger(leaseMs)) throw new RangeError("Invalid long task lease.");
      // Unacknowledged external effects may have happened. Budget holds from a lost owner are charged conservatively.
      await query(`UPDATE review_long_tasks SET
          state = CASE WHEN active_effect = 1 THEN 'unknown' ELSE 'failed' END,
          stop_reason = CASE WHEN active_effect = 1 THEN 'effect_receipt_missing' ELSE 'deadline' END,
          lease_until = NULL, lease_token = NULL, reserved_micros = 0, finished_at = ${now}
        WHERE namespace = ? AND state IN ('queued', 'running')
          AND (deadline <= ${now} OR (active_effect = 1 AND lease_until <= ${now})) RETURNING task_id`, [namespace]);
      const [row] = await query<TaskRow>(`WITH candidate AS (SELECT task_id FROM review_long_tasks
        WHERE namespace = ? AND deadline > ${now} AND active_effect = 0
          AND (state = 'queued' OR (state = 'running' AND lease_until <= ${now}))
        ORDER BY created_at, task_id LIMIT 1 ${forUpdate})
        UPDATE review_long_tasks SET state = 'running', lease_token = ?, lease_until = ${now} + ?, reserved_micros = 0
        WHERE namespace = ? AND task_id = (SELECT task_id FROM candidate)
          AND (state = 'queued' OR (state = 'running' AND lease_until <= ${now})) RETURNING *`,
      [namespace, randomUUID(), leaseMs, namespace]);
      return row ? fromRow(row) : undefined;
    },
    async renew(fence: TaskFence, leaseMs: number) {
      return positiveInteger(leaseMs) && acted(`UPDATE review_long_tasks SET lease_until = ${now} + ? WHERE ${owned}`,
        [leaseMs, ...fenceParams(fence)]);
    },
    async reserveClassification(fence: TaskFence, ceilingMicros: number) {
      if (!positiveInteger(ceilingMicros)) throw new RangeError("Invalid classification reservation.");
      return acted(`UPDATE review_long_tasks SET classification_started = 1, reserved_micros = ?, remaining_micros = remaining_micros - ?
        WHERE ${owned} AND route_json IS NULL AND classification_started = 0 AND reserved_micros = 0 AND remaining_micros >= ?`,
      [ceilingMicros, ceilingMicros, ...fenceParams(fence), ceilingMicros]);
    },
    async setRoute(fence: TaskFence, route: Route, costMicros = 0) {
      if (!Number.isSafeInteger(costMicros) || costMicros < 0) throw new RangeError("Invalid classification receipt cost.");
      return acted(`UPDATE review_long_tasks SET route_json = ?, remaining_micros = remaining_micros + reserved_micros - ?, reserved_micros = 0
        WHERE ${owned} AND route_json IS NULL AND reserved_micros >= ?`,
      [boundedJson(route, 2048), costMicros, ...fenceParams(fence), costMicros]);
    },
    async beginStep(fence: TaskFence, ordinal: number, ceilingMicros: number) {
      if (!positiveInteger(ceilingMicros)) throw new RangeError("Invalid step reservation.");
      const result = await query<Pick<TaskRow, "plan_json">>(`SELECT plan_json FROM review_long_tasks WHERE ${owned} AND next_step = ?`,
        [...fenceParams(fence), ordinal]);
      const step = result[0] && (JSON.parse(result[0].plan_json) as ReviewLongTaskPlan).steps[ordinal];
      if (!step) return false;
      return acted(`UPDATE review_long_tasks SET active_effect = ?, reserved_micros = ?, remaining_micros = remaining_micros - ?
        WHERE ${owned} AND next_step = ? AND route_json IS NOT NULL AND reserved_micros = 0 AND remaining_micros >= ?`,
      [step.effect === "external" ? 1 : 0, ceilingMicros, ceilingMicros, ...fenceParams(fence), ordinal, ceilingMicros]);
    },
    async settleStep(fence: TaskFence, ordinal: number, result: ReviewLongTaskCompletedStep) {
      if (!Number.isSafeInteger(result.costMicros) || result.costMicros < 0) throw new RangeError("Invalid step receipt cost.");
      const [record] = await query<Pick<TaskRow, "completed_json" | "plan_json">>(
        `SELECT completed_json, plan_json FROM review_long_tasks WHERE ${owned} AND next_step = ?`, [...fenceParams(fence), ordinal]);
      if (!record) return false;
      const plan = JSON.parse(record.plan_json) as ReviewLongTaskPlan;
      if (plan.steps[ordinal]?.id !== result.stepId) return false;
      const receipts = [...JSON.parse(record.completed_json) as ReviewLongTaskCompletedStep[], result];
      const settled = boundedJson(receipts, 256 * 1024);
      const last = ordinal + 1 === plan.steps.length;
      const assessment = result.acceptance?.assessment;
      let reason = "";
      if (assessment === "blocked" || assessment === "inconclusive") reason = `criterion_${assessment}`;
      else if (last && receipts.some(receipt => receipt.acceptance?.assessment !== "answered")) reason = "criterion_unassessed";
      const terminal = last || reason !== "";
      const state = reason ? "failed" : last ? "succeeded" : "running";
      return acted(`UPDATE review_long_tasks SET completed_json = ?, next_step = next_step + 1,
          remaining_micros = remaining_micros + reserved_micros - ?, reserved_micros = 0, active_effect = 0,
          state = ?, stop_reason = NULLIF(?, ''),
          finished_at = CASE WHEN ? = 1 THEN ${now} ELSE NULL END,
          lease_until = CASE WHEN ? = 1 THEN NULL ELSE lease_until END,
          lease_token = CASE WHEN ? = 1 THEN NULL ELSE lease_token END
        WHERE ${owned} AND next_step = ? AND reserved_micros > 0 AND reserved_micros >= ?`,
      [settled, result.costMicros, state, reason, Number(terminal), Number(terminal), Number(terminal),
        ...fenceParams(fence), ordinal, result.costMicros]);
    },
    async cancel(taskId: string, workspaceId: string) {
      return acted(`UPDATE review_long_tasks SET state = CASE WHEN active_effect = 1 THEN 'unknown' ELSE 'cancelled' END,
          stop_reason = CASE WHEN active_effect = 1 THEN 'effect_receipt_missing' ELSE 'cancelled' END,
          lease_token = NULL, lease_until = NULL, reserved_micros = 0, finished_at = ${now}
        WHERE namespace = ? AND task_id = ? AND workspace_id = ? AND state IN ('queued', 'running')`, [namespace, taskId, workspaceId]);
    },
    async fail(fence: TaskFence, reason: "budget" | "source_unavailable" | "classification_failed" | "step_failed" | "criterion_unassessed") {
      return acted(`UPDATE review_long_tasks SET state = CASE WHEN active_effect = 1 THEN 'unknown' ELSE 'failed' END,
          stop_reason = CASE WHEN active_effect = 1 THEN 'effect_receipt_missing' ELSE ? END,
          lease_token = NULL, lease_until = NULL, reserved_micros = 0, finished_at = ${now} WHERE ${owned}`, [reason, ...fenceParams(fence)]);
    },
  };
}

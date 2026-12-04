import { randomUUID } from "node:crypto";
import { contentHashOf } from "@aicr/core";
import type { AgentCriterion, AgentPlan, AgentPlanNode } from "@aicr/core";
import type { StoreDb } from "./database.js";

export const AGENT_ORCHESTRATION_SQL = `
  CREATE TABLE agent_orchestration_runs (
    namespace TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    operation_id TEXT NOT NULL,
    run_id TEXT NOT NULL,
    config_snapshot TEXT NOT NULL,
    sequence INTEGER NOT NULL,
    deadline BIGINT NOT NULL,
    created_at BIGINT NOT NULL,
    state TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    PRIMARY KEY (namespace, workspace_id, operation_id),
    UNIQUE (namespace, run_id)
  );
  CREATE INDEX idx_agent_orchestration_ready ON agent_orchestration_runs(namespace, state, deadline, created_at);
  ALTER TABLE review_model_requests ADD COLUMN attempt_json TEXT;
`;

export interface AgentRunInput {
  readonly taskId: string;
  readonly runId: string;
  readonly workspaceId: string;
  readonly snapshot: string;
  readonly digest: string;
  readonly source: { readonly requestId: string; readonly runId: string; readonly revision: string };
  readonly objective: string;
  readonly acceptance: readonly AgentCriterion[];
  readonly mode: "shadow" | "execute";
  readonly budgetMicros: number;
  readonly deadline: number;
  readonly maxParallel: number;
  readonly promptDigest: string;
  readonly memory?: { readonly scope: string; readonly ttlDays: number };
}

export interface AgentAttempt {
  readonly id: string;
  readonly nodeId: string;
  readonly version: number;
  readonly role: "planner" | "replan" | AgentPlanNode["kind"];
  readonly leaseUntil: number;
  readonly reserved: number;
}

export interface AgentNodeResult {
  readonly assessment: "answered" | "inconclusive" | "blocked";
  readonly conclusion: string;
  readonly evidence: unknown;
  readonly gap?: string;
  readonly inputDigest: string;
  readonly memoryIds?: readonly string[];
}

type RunStatus = "queued" | "planning" | "planned" | "executing" | "succeeded" | "failed" | "cancelled";
type StoredPlan = { version: number; attemptId: string; digest: string; receiptId: string; plan: AgentPlan; routes: Record<string, string> };
export interface AgentRun extends AgentRunInput {
  status: RunStatus;
  stopReason: string | null;
  plans: StoredPlan[];
  activeVersion: number;
  attempts: AgentAttempt[];
  attemptsStarted: number;
  claims: Record<string, number>;
  completed: Record<string, AgentNodeResult>;
  spent: number;
  unknown: number;
  lastProgress?: string;
  memoryPending: boolean;
}

type Key = Pick<AgentRunInput, "workspaceId" | "taskId">;
type Row = { sequence: number; payload_json: string; now_ms: number | string };
const terminal = new Set<RunStatus>(["planned", "succeeded", "failed", "cancelled"]);
const maxPlanningRounds = 3;
const maxAttempts = 96;
const maxNodeAttempts = 2;

export function createAgentOrchestrationStore(db: StoreDb, namespace: string) {
  const now = db.kind === "postgres" ? "FLOOR(EXTRACT(EPOCH FROM statement_timestamp()) * 1000)::BIGINT"
    : "CAST(unixepoch('subsec') * 1000 AS INTEGER)";
  async function query<T extends object>(sql: string, args: (string | number)[]): Promise<T[]> {
    if (db.kind === "sqlite") return db.sqlite.prepare(sql).all(...args) as T[];
    let index = 0;
    const request = { text: sql.replace(/\?/gu, () => `$${++index}`), values: args, query_timeout: 5_000 };
    return (await db.pool.query<T>(request)).rows;
  }
  const identity = (key: Key) => [namespace, key.workspaceId, key.taskId];
  const where = "namespace = ? AND workspace_id = ? AND operation_id = ?";
  const pendingMemory = db.kind === "sqlite" ? "json_extract(payload_json, '$.memoryPending') = 1"
    : "payload_json::jsonb->>'memoryPending' = 'true'";
  const select = (key: Key) => query<Row>(`SELECT sequence, payload_json, ${now} AS now_ms FROM agent_orchestration_runs WHERE ${where}`, identity(key));
  function json(run: AgentRun) {
    const encoded = JSON.stringify(run);
    if (Buffer.byteLength(encoded) > 1_048_576) throw new RangeError("Agent run exceeds its storage limit.");
    return encoded;
  }
  async function update<T>(key: Key, apply: (run: AgentRun, clock: number) => T | undefined, leaseId?: string): Promise<T | undefined> {
    for (let retry = 0; retry < 12; retry++) {
      const [row] = await select(key);
      if (!row) return undefined;
      const run = JSON.parse(row.payload_json) as AgentRun;
      const expiry = leaseId ? Math.min(run.deadline, run.attempts.find(attempt => attempt.id === leaseId)?.leaseUntil ?? 0) : undefined;
      const result = apply(run, Number(row.now_ms));
      if (result === undefined) return undefined;
      const rows = await query(`UPDATE agent_orchestration_runs SET sequence = sequence + 1,
        state = ?, payload_json = ?
        WHERE ${where} AND sequence = ?${expiry === undefined ? "" : ` AND ${now} < ?`} RETURNING sequence`,
      [run.status, json(run), ...identity(key), row.sequence, ...(expiry === undefined ? [] : [expiry])]);
      if (rows.length) return result;
    }
    return undefined;
  }
  function expire(run: AgentRun, clock: number) {
    const elapsed = run.attempts.filter(attempt => attempt.leaseUntil <= clock || run.deadline <= clock);
    run.unknown += elapsed.reduce((sum, attempt) => sum + attempt.reserved, 0);
    run.attempts = run.attempts.filter(attempt => !elapsed.includes(attempt));
    if (run.deadline <= clock) {
      run.status = "failed";
      run.stopReason = "deadline";
    }
    return elapsed.length !== 0 || run.status === "failed";
  }
  const holds = (run: AgentRun) => run.attempts.reduce((sum, attempt) => sum + attempt.reserved, 0);
  const activePlan = (run: AgentRun) => run.plans.find(entry => entry.version === run.activeVersion);
  function valid(run: AgentRun, id: string, clock: number) {
    return !terminal.has(run.status) && run.deadline > clock && run.attempts.find(attempt => attempt.id === id && attempt.leaseUntil > clock);
  }
  const receiptKey = (version: number, node: string) => `${version}:${node}`;
  const ready = (run: AgentRun, plan: StoredPlan) => plan.plan.nodes.filter(node =>
    !run.completed[receiptKey(plan.version, node.id)] && !run.attempts.some(attempt => attempt.nodeId === node.id) &&
    node.depends_on.every(id => run.completed[receiptKey(plan.version, id)]?.assessment === "answered"));
  function activatePlan(run: AgentRun, committed: StoredPlan) {
    const previous = activePlan(run);
    run.activeVersion = committed.version;
    run.status = run.mode === "execute" ? "executing" : "planned";
    if (!previous || run.mode !== "execute") return;
    // Reuse a node only after each direct dependency has also been reused.
    for (let remaining = committed.plan.nodes.length; remaining > 0; remaining--) {
      let reused = false;
      for (const node of ready(run, committed)) {
        const prior = previous.plan.nodes.find(entry => entry.id === node.id);
        const receipt = run.completed[receiptKey(previous.version, node.id)];
        if (receipt?.assessment !== "answered" || receipt.memoryIds?.length || !prior || contentHashOf(prior) !== contentHashOf(node) ||
          previous.routes[node.id] !== committed.routes[node.id]) continue;
        run.completed[receiptKey(committed.version, node.id)] = receipt;
        reused = true;
      }
      if (!reused) break;
    }
  }
  function finish(run: AgentRun, plan: StoredPlan) {
    if (run.attempts.length) return;
    const results = plan.plan.nodes.map(node => run.completed[receiptKey(plan.version, node.id)]);
    if (results.every(receipt => receipt?.assessment === "answered")) {
      run.status = "succeeded";
      run.memoryPending = run.memory !== undefined;
    } else if (ready(run, plan).length === 0 && results.some(receipt => receipt && receipt.assessment !== "answered")) {
      const accepted = new Set(plan.plan.nodes.flatMap((node, index) =>
        results[index]?.assessment === "answered" && node.kind !== "summary" ? node.acceptance_ids : []));
      const progress = contentHashOf([...accepted].sort());
      if (run.activeVersion < maxPlanningRounds && progress !== run.lastProgress) {
        run.lastProgress = progress;
        run.status = "planning";
      } else {
        run.status = "failed";
        run.stopReason = progress === run.lastProgress ? "no_progress" : "replan_limit";
      }
    }
  }

  return {
    async submit(input: AgentRunInput) {
      const run: AgentRun = { ...input, status: "queued", stopReason: null, plans: [], activeVersion: 0,
        attempts: [], attemptsStarted: 0, claims: {}, completed: {}, spent: 0, unknown: 0, memoryPending: false };
      return !!(await query(`INSERT INTO agent_orchestration_runs
        (namespace, workspace_id, operation_id, run_id, config_snapshot, sequence, deadline, created_at, state, payload_json)
        VALUES (?, ?, ?, ?, ?, 0, ?, ${now}, ?, ?) ON CONFLICT DO NOTHING RETURNING run_id`,
      [...identity(run), run.runId, run.snapshot, run.deadline, run.status, json(run)])).length;
    },
    async read(key: Key): Promise<AgentRun | undefined> {
      const [row] = await select(key);
      return row && JSON.parse(row.payload_json) as AgentRun;
    },
    async listActive() {
      const rows = await query<{ payload_json: string }>(`SELECT payload_json FROM agent_orchestration_runs
        WHERE namespace = ? AND state IN ('queued','planning','executing') ORDER BY created_at LIMIT 128`, [namespace]);
      return rows.map(row => JSON.parse(row.payload_json) as AgentRun);
    },
    async listMemoryJobs() {
      const rows = await query<{ payload_json: string }>(`SELECT payload_json FROM agent_orchestration_runs
        WHERE namespace = ? AND state = 'succeeded' AND ${pendingMemory} ORDER BY created_at LIMIT 8`, [namespace]);
      return rows.map(row => JSON.parse(row.payload_json) as AgentRun);
    },
    async finishMemory(key: Key) {
      await update(key, run => {
        if (run.status !== "succeeded" || !run.memoryPending) return undefined;
        run.memoryPending = false;
        return true;
      });
    },
    async listActiveConfigSnapshotIds() {
      const rows = await query<{ config_snapshot: string }>(`SELECT DISTINCT config_snapshot FROM agent_orchestration_runs
        WHERE namespace = ? AND ((deadline > ${now} AND state IN ('queued','planning','executing'))
          OR (state = 'succeeded' AND ${pendingMemory})) AND config_snapshot NOT LIKE 'file:%'`, [namespace]);
      return rows.map(row => row.config_snapshot);
    },
    async claim(key: Key, expectedVersion: number, leaseMs: number, ceiling: (node?: AgentPlanNode) => number | undefined) {
      const result = await update(key, (run, clock) => {
        if (terminal.has(run.status) || run.activeVersion !== expectedVersion) return undefined;
        const expired = expire(run, clock);
        if (terminal.has(run.status)) return { run, attempt: undefined };
        const pending = run.status === "planning" && !run.attempts.length
          ? run.plans.find(entry => entry.version === run.activeVersion + 1) : undefined;
        if (pending) {
          activatePlan(run, pending);
          if (run.status === "executing") finish(run, pending);
          return { run, attempt: undefined };
        }
        const persist = expired ? { run, attempt: undefined } : undefined;
        if (run.attempts.length >= run.maxParallel) return persist;
        const plan = activePlan(run);
        const planning = run.status === "queued" || run.status === "planning";
        if (planning && run.attempts.length) return persist;
        const candidates = (planning ? [undefined] : plan ? ready(run, plan) : []).filter(node =>
          (run.claims[receiptKey(run.activeVersion, node?.id ?? "@plan")] ?? 0) < maxNodeAttempts);
        const node = candidates.find(candidate => {
          const bound = ceiling(candidate);
          return bound !== undefined && bound <= run.budgetMicros - run.spent - run.unknown - holds(run);
        });
        const reserve = (planning && candidates.length > 0) || node ? ceiling(node) : undefined;
        const available = run.budgetMicros - run.spent - run.unknown - holds(run);
        if (reserve === undefined || reserve > available || run.attemptsStarted >= maxAttempts) {
          if (run.attempts.length) return persist;
          run.status = "failed";
          if (run.attemptsStarted >= maxAttempts) run.stopReason = "attempt_limit";
          else if (candidates.length === 0) run.stopReason = "no_ready_node";
          else run.stopReason = run.unknown ? "budget_unreconciled" : "budget";
          return { run, attempt: undefined };
        }
        const attempt: AgentAttempt = { id: randomUUID(), nodeId: node?.id ?? "@plan", version: run.activeVersion,
          role: node?.kind ?? (run.activeVersion ? "replan" : "planner"), leaseUntil: clock + leaseMs, reserved: reserve };
        run.status = planning ? "planning" : "executing";
        run.attempts.push(attempt);
        run.attemptsStarted++;
        const attemptKey = receiptKey(attempt.version, attempt.nodeId);
        run.claims[attemptKey] = (run.claims[attemptKey] ?? 0) + 1;
        return { run, attempt };
      });
      return result?.attempt ? { run: result.run, attempt: result.attempt } : undefined;
    },
    async renew(key: Key, id: string, leaseMs: number) {
      return Boolean(await update(key, (run, clock) => {
        const attempt = valid(run, id, clock);
        if (!attempt) return undefined;
        run.attempts = run.attempts.map(item => item.id === id ? { ...item, leaseUntil: clock + leaseMs } : item);
        return true;
      }, id));
    },
    async submitPlan(key: Key, id: string, input: StoredPlan) {
      return await update(key, (run, clock) => {
        const attempt = valid(run, id, clock);
        if (!attempt || run.status !== "planning" || attempt.role !== "planner" && attempt.role !== "replan") return undefined;
        const existing = run.plans.find(item => item.plan.idempotency_key === input.plan.idempotency_key);
        if (existing) return existing.digest === input.digest ? { receipt: existing, activeVersion: run.activeVersion } : undefined;
        if (attempt.version !== run.activeVersion || input.plan.base_version !== run.activeVersion ||
          input.version !== run.activeVersion + 1 || run.plans.some(item => item.version === input.version)) return undefined;
        run.plans.push(input);
        return { receipt: input, activeVersion: run.activeVersion };
      }, id);
    },
    async settle(key: Key, id: string, cost: number, unknown: number, result?: AgentNodeResult) {
      return Boolean(await update(key, (run, clock) => {
        const attempt = valid(run, id, clock);
        if (!attempt || !Number.isSafeInteger(cost) || !Number.isSafeInteger(unknown) || cost < 0 || unknown < 0 ||
          cost + unknown > attempt.reserved) return undefined;
        run.attempts = run.attempts.filter(item => item.id !== id);
        run.spent += cost;
        run.unknown += unknown;
        if (attempt.role === "planner" || attempt.role === "replan") {
          const committed = run.plans.find(item => item.version === run.activeVersion + 1 && item.attemptId === id);
          if (!committed) { run.status = "failed"; run.stopReason = "plan_not_submitted"; return true; }
          activatePlan(run, committed);
          if (run.status === "executing") finish(run, committed);
          return true;
        }
        const plan = activePlan(run);
        if (!result || !plan) {
          run.status = "failed"; run.stopReason = "node_failed";
          run.unknown += holds(run);
          run.attempts = [];
          return true;
        }
        run.completed[receiptKey(attempt.version, attempt.nodeId)] = result;
        finish(run, plan);
        return true;
      }, id));
    },
    async cancel(key: Key) {
      return Boolean(await update(key, run => {
        if (terminal.has(run.status)) return undefined;
        run.status = "cancelled";
        run.stopReason = "cancelled";
        run.unknown += holds(run);
        run.attempts = [];
        return true;
      }));
    },
    async stopUnavailable(key: Key, expectedVersion: number) {
      return Boolean(await update(key, run => {
        if (terminal.has(run.status) || expectedVersion !== run.activeVersion) return undefined;
        run.status = "failed";
        run.stopReason = "source_unavailable";
        run.unknown += holds(run);
        run.attempts = [];
        return true;
      }));
    },
    async purgeTerminalBefore(cutoff: number) {
      await query(`DELETE FROM agent_orchestration_runs WHERE namespace = ? AND deadline < ?
        AND state IN ('planned','succeeded','failed','cancelled') RETURNING run_id`, [namespace, cutoff]);
    },
  };
}

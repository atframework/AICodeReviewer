import { randomUUID } from "node:crypto";
import { contentHashOf, DEFAULT_IMPROVEMENT_KNOWLEDGE_MIB } from "@aicr/core";
import type { AgentCriterion, AgentPlan, AgentPlanNode, ReportDiagramOutcome } from "@aicr/core";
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

export const AGENT_IMPROVEMENT_SQL = `
  ALTER TABLE agent_orchestration_runs ADD COLUMN improvement_ready_at BIGINT;
  CREATE INDEX idx_agent_improvement_ready ON agent_orchestration_runs(namespace, improvement_ready_at)
    WHERE improvement_ready_at IS NOT NULL;
  CREATE TABLE agent_improvement_libraries (
    namespace TEXT NOT NULL,
    library_id TEXT NOT NULL,
    edition INTEGER NOT NULL,
    payload_json TEXT NOT NULL,
    PRIMARY KEY (namespace, library_id)
  );
`;

const improvementIndexTable = `
  CREATE TABLE agent_improvement_issue_index (
    namespace TEXT NOT NULL,
    library_id TEXT NOT NULL,
    issue_id TEXT NOT NULL,
    card_order INTEGER,
    code TEXT,
    occurrences BIGINT,
    analysis TEXT,
    PRIMARY KEY (namespace, library_id, issue_id),
    FOREIGN KEY (namespace, library_id) REFERENCES agent_improvement_libraries(namespace, library_id) ON DELETE CASCADE
  );
`;

function populateImprovementIndex(kind: StoreDb["kind"], selection: string) {
  const cards = kind === "sqlite"
    ? `SELECT namespace, library_id, json_extract(card.value, '$.id'), CAST(card.key AS INTEGER),
        json_extract(card.value, '$.code'), json_extract(card.value, '$.count'), substr(json_extract(card.value, '$.analysis'), 1, 96)
      FROM libraries CROSS JOIN json_each(payload_json, '$.cards') AS card`
    : `SELECT namespace, library_id, card.value->>'id', card.ordinality::integer,
        card.value->>'code', (card.value->>'count')::bigint, substr(card.value->>'analysis', 1, 96)
      FROM libraries CROSS JOIN LATERAL jsonb_array_elements(payload_json::jsonb->'cards') WITH ORDINALITY AS card`;
  const withdrawn = kind === "sqlite"
    ? `SELECT namespace, library_id, issue.value, NULL, NULL, NULL, NULL
      FROM libraries CROSS JOIN json_each(payload_json, '$.withdrawn') AS issue`
    : `SELECT namespace, library_id, issue.value, NULL, NULL, NULL, NULL
      FROM libraries CROSS JOIN LATERAL jsonb_array_elements_text(payload_json::jsonb->'withdrawn') AS issue`;
  return `WITH libraries AS (${selection})
    INSERT INTO agent_improvement_issue_index (namespace, library_id, issue_id, card_order, code, occurrences, analysis)
    ${cards} UNION ALL ${withdrawn}`;
}

const allImprovementLibraries = "SELECT namespace, library_id, payload_json FROM agent_improvement_libraries";
export const SQLITE_AGENT_IMPROVEMENT_INDEX_SQL = improvementIndexTable + populateImprovementIndex("sqlite", allImprovementLibraries);
export const PG_AGENT_IMPROVEMENT_INDEX_SQL = improvementIndexTable + populateImprovementIndex("postgres", allImprovementLibraries);

export interface AgentImprovementFinding {
  readonly id: string;
  readonly component: "agent" | "model" | "tool";
  readonly stage: string;
  readonly code: string;
  readonly analysis: string;
  readonly check: string;
  readonly evidence: string;
  readonly relatedIds?: readonly string[];
  readonly verifiedEvidence?: boolean;
}

export interface ImprovementVerificationScope {
  readonly build: string;
  readonly snapshot?: string;
}

export interface ImprovementResolution {
  readonly fix: string;
  readonly verification: string;
  readonly verifiedScope?: ImprovementVerificationScope;
}

export interface AgentImprovementCard extends Omit<AgentImprovementFinding, "relatedIds" | "verifiedEvidence"> {
  readonly count: number;
  readonly firstAt: number;
  readonly lastAt: number;
  readonly firstRunId: string;
  readonly lastRunId: string;
  readonly samples: readonly string[];
  readonly notes?: readonly { readonly analysis: string; readonly check: string }[];
  readonly resolution?: ImprovementResolution & { readonly at: number };
  readonly reopenedAt?: number;
}

export const IMPROVEMENT_CLOSED_WITHOUT_EVIDENCE = "maintenance:closed_insufficient_evidence";

export interface AgentImprovementLibrary {
  readonly edition: number;
  readonly cards: readonly AgentImprovementCard[];
  readonly overflow: number;
  readonly reviewNeeded?: number;
  readonly withdrawn?: readonly string[];
}

export interface AgentImprovementLibraryRecord {
  readonly libraryId: string;
  readonly edition: number;
  readonly bytes: number;
  readonly library: AgentImprovementLibrary;
}

type ImprovementMatches = {
  readonly edition: number;
  readonly cards: readonly Pick<AgentImprovementCard, "id" | "code" | "count" | "analysis">[];
  readonly withdrawn?: readonly string[];
};

export type ImprovementOutcome = "no_issue" | "insufficient_evidence" | "failed" | "skipped" | "preview" | "exported";
export type ImprovementJobStatus = "pending" | "applied" | ImprovementOutcome;
export type ImprovementEntryOwner = "review_api" | "im_command" | "auto_commit" | "review_run" | "orchestration";
type ImprovementJob = {
  status: ImprovementJobStatus;
  readyAt: number | null;
  expires: number;
  lease?: string;
  requests: number;
  preview?: readonly AgentImprovementFinding[];
  reason?: string;
  maintenanceRoot?: string;
};

export interface ImprovementActionTask {
  readonly taskId: string;
  readonly workspaceId: string;
}

export interface ImprovementLibraryActivity {
  readonly libraryId: string;
  readonly workspaceIds: readonly string[];
  readonly repoRefs: readonly string[];
  readonly latestRunAt: number | null;
  readonly totalJobs: number;
  readonly statusCounts: Readonly<Record<ImprovementJobStatus, number>>;
  readonly reasonCounts: Readonly<Record<string, number>>;
  readonly oldestBacklogAt: number | null;
  readonly actionTask: ImprovementActionTask | null;
}

export interface ImprovementRecentJob {
  readonly taskId: string;
  readonly runId: string;
  readonly workspaceId: string;
  readonly libraryId: string;
  readonly entryOwner: ImprovementEntryOwner;
  readonly mode: "shadow" | "execute";
  readonly runStatus: RunStatus;
  readonly stopReason: string | null;
  readonly jobStatus: ImprovementJobStatus;
  readonly jobReason: string | null;
  readonly requests: number;
  readonly createdAt: number;
  readonly finishedAt: number | null;
  readonly readyAt: number | null;
  readonly previewCount: number;
  readonly preview: readonly AgentImprovementFinding[];
  readonly repoRef: string | null;
}

export interface ImprovementActivitySummary {
  readonly nowMs: number;
  readonly scannedRuns: number;
  readonly truncated: boolean;
  readonly totalJobs: number;
  readonly backlogCount: number;
  readonly statusCounts: Readonly<Record<ImprovementJobStatus, number>>;
  readonly reasonCounts: Readonly<Record<string, number>>;
  readonly oldestBacklogAt: number | null;
  readonly libraries: readonly ImprovementLibraryActivity[];
  readonly recentJobs: readonly ImprovementRecentJob[];
}

export type AgentDiagnosticSignal = "invalid_plan" | "source_read_failed" | "invalid_node_output" | "unverified_citation" | "unsupported_review_tool";

export interface HostedReviewEvidence {
  readonly reads?: Partial<Record<"context" | "attribution" | "commits" | "review_context" | "search", {
    readonly calls: number; readonly withEvidence: number; readonly repeatedEvidence: number;
    /** Absent on older snapshots. A prior host read can warm the cache before the first tool request. */
    readonly cacheHits?: number; readonly repeatedCacheHits?: number;
  }>>;
  readonly readKeysTruncated?: boolean;
  readonly publication?: readonly {
    readonly channel: string;
    readonly phase: "problem" | "summary";
    readonly status?: number; readonly githubReason?: string;
    readonly diagrams?: Partial<Record<ReportDiagramOutcome, number>>;
    readonly buffered: number; readonly confirmed: number; readonly rejected: number;
    readonly unknown: number; readonly partial: number;
  }[];
  readonly publicationTruncated?: boolean;
}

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
  readonly planningStrategy?: string;
  readonly memory?: { readonly scope: string; readonly ttlDays: number };
  readonly improvement?: { readonly library: string; readonly promptDigest: string };
  readonly hostedReview?: { readonly owner: "review_api" | "im_command" | "auto_commit" | "review_run" };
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

type RunStatus = "queued" | "planning" | "planned" | "executing" | "succeeded" | "skipped" | "failed" | "cancelled";
type StoredPlan = { version: number; attemptId: string; digest: string; receiptId: string; plan: AgentPlan;
  routes: Record<string, string>; plannerChain?: string };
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
  improvementJob?: ImprovementJob;
  diagnosticSignals?: Partial<Record<AgentDiagnosticSignal, number>>;
  diagnosticBuild?: string | null;
  diagnosticStartedAt?: number;
  hostedEvidence?: readonly (HostedReviewEvidence & { readonly attemptId: string })[];
  hostedEvidenceTruncated?: boolean;
  hostedFence?: number;
  hostedLease?: string;
  hostedDelivery?: HostedOutcome | "started";
  hostedAttemptId?: string;
  finishedAt?: number;
}

function startAttempt(run: AgentRun, clock: number, build: string | undefined) {
  if (run.improvement) {
    if (!run.attemptsStarted) {
      run.diagnosticStartedAt = clock;
      run.diagnosticBuild = build ?? null;
    }
    else if (run.diagnosticBuild !== build || !build) run.diagnosticBuild = null;
  }
  run.attemptsStarted++;
}

type Key = Pick<AgentRunInput, "workspaceId" | "taskId">;
type HostedOwner = NonNullable<AgentRunInput["hostedReview"]>["owner"];
type DatabaseHostedOwner = Extract<HostedOwner, "review_api" | "im_command">;
type HostedOutcome = "succeeded" | "skipped" | "cancelled" | "review_failed" | "publication_partial"
  | "publication_unknown" | "publication_rejected" | "review_receipt_unavailable";
type Row = { sequence: number; payload_json: string; now_ms: number | string };
const terminal = new Set<RunStatus>(["planned", "succeeded", "skipped", "failed", "cancelled"]);
const maxPlanningRounds = 3;
const maxAttempts = 96;
const maxNodeAttempts = 2;
export const MAX_IMPROVEMENT_LIBRARIES = 128;
const IMPROVEMENT_JOB_TTL_MS = 7 * 86_400_000;
const IMPROVEMENT_JOB_STATUSES: readonly ImprovementJobStatus[] = [
  "pending", "applied", "exported", "no_issue", "insufficient_evidence", "failed", "skipped", "preview",
];

function emptyImprovementStatusCounts(): Record<ImprovementJobStatus, number> {
  return {
    pending: 0, applied: 0, exported: 0, no_issue: 0,
    insufficient_evidence: 0, failed: 0, skipped: 0, preview: 0,
  };
}

function isImprovementJobStatus(value: unknown): value is ImprovementJobStatus {
  return typeof value === "string" && (IMPROVEMENT_JOB_STATUSES as readonly string[]).includes(value);
}

function parseImprovementJob(value: unknown): ImprovementJob | null {
  if (!value) return null;
  const decoded = typeof value === "string" ? (() => { try { return JSON.parse(value) as unknown; } catch { return null; } })() : value;
  if (!decoded || typeof decoded !== "object") return null;
  const candidate = decoded as Partial<ImprovementJob>;
  if (!isImprovementJobStatus(candidate.status)) return null;
  return {
    status: candidate.status,
    readyAt: typeof candidate.readyAt === "number" ? candidate.readyAt : null,
    expires: typeof candidate.expires === "number" ? candidate.expires : 0,
    requests: typeof candidate.requests === "number" ? candidate.requests : 0,
    ...(typeof candidate.reason === "string" && candidate.reason ? { reason: candidate.reason } : {}),
    ...(Array.isArray(candidate.preview) ? { preview: candidate.preview } : {}),
  };
}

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
  const hostedOwner = db.kind === "sqlite" ? "json_extract(payload_json, '$.hostedReview.owner')"
    : "payload_json::jsonb->'hostedReview'->>'owner'";
  const select = (key: Key) => query<Row>(`SELECT sequence, payload_json, ${now} AS now_ms FROM agent_orchestration_runs WHERE ${where}`, identity(key));
  const libraryWhere = "namespace = ? AND library_id = ?";
  const libraryCapacity = `WITH sizes AS (
    SELECT COUNT(*) AS library_count, COALESCE(SUM(octet_length(payload_json)), 0) AS used_bytes,
      COALESCE(MAX(CASE WHEN library_id = ? THEN octet_length(payload_json) ELSE 0 END), 0) AS existing_bytes
    FROM agent_improvement_libraries WHERE namespace = ?
  ) SELECT 1 FROM sizes WHERE (? = 1 AND existing_bytes > 0)
    OR ((existing_bytes > 0 OR library_count < ?)
      AND (? <= existing_bytes OR used_bytes - existing_bytes + ? <= ?))`;
  const capacityArgs = (library: string, bytes: number, keepExisting: boolean, maxMib: number) => [
    library, namespace, Number(keepExisting), MAX_IMPROVEMENT_LIBRARIES, bytes, bytes, maxMib * 1024 * 1024,
  ];
  const improvementLibraryExpr = db.kind === "sqlite"
    ? "json_extract(run.payload_json, '$.improvement.library')"
    : "run.payload_json::jsonb->'improvement'->>'library'";
  const runModeExpr = db.kind === "sqlite"
    ? "json_extract(run.payload_json, '$.mode')"
    : "run.payload_json::jsonb->>'mode'";
  const runStopReasonExpr = db.kind === "sqlite"
    ? "json_extract(run.payload_json, '$.stopReason')"
    : "run.payload_json::jsonb->>'stopReason'";
  const runHostedOwnerExpr = db.kind === "sqlite"
    ? "json_extract(run.payload_json, '$.hostedReview.owner')"
    : "run.payload_json::jsonb->'hostedReview'->>'owner'";
  const runSourceRunIdExpr = db.kind === "sqlite"
    ? "json_extract(run.payload_json, '$.source.runId')"
    : "run.payload_json::jsonb->'source'->>'runId'";
  const runFinishedAtExpr = db.kind === "sqlite"
    ? "json_extract(run.payload_json, '$.finishedAt')"
    : "run.payload_json::jsonb->>'finishedAt'";
  const runImprovementJobExpr = db.kind === "sqlite"
    ? "json_extract(run.payload_json, '$.improvementJob')"
    : "run.payload_json::jsonb->>'improvementJob'";
  const jobStatusExpr = db.kind === "sqlite"
    ? "json_extract(payload_json, '$.improvementJob.status')"
    : "payload_json::jsonb->'improvementJob'->>'status'";
  const jobExpiresExpr = db.kind === "sqlite"
    ? "CAST(json_extract(payload_json, '$.improvementJob.expires') AS INTEGER)"
    : "(payload_json::jsonb->'improvementJob'->>'expires')::bigint";
  const libraryFieldExpr = db.kind === "sqlite"
    ? "json_extract(payload_json, '$.improvement.library')"
    : "payload_json::jsonb->'improvement'->>'library'";
  const modeFieldExpr = db.kind === "sqlite"
    ? "json_extract(payload_json, '$.mode')"
    : "payload_json::jsonb->>'mode'";
  async function readImprovementLibrary(library: string): Promise<AgentImprovementLibrary> {
    const [row] = await query<{ edition: number; payload_json: string }>(
      `SELECT edition, payload_json FROM agent_improvement_libraries WHERE ${libraryWhere}`, [namespace, library]);
    return row ? { ...JSON.parse(row.payload_json) as Omit<AgentImprovementLibrary, "edition">, edition: row.edition }
      : { edition: 0, cards: [], overflow: 0 };
  }

  const clearImprovementIndex = `DELETE FROM agent_improvement_issue_index WHERE ${libraryWhere}`;
  const refreshImprovementIndex = populateImprovementIndex(db.kind, `${allImprovementLibraries} WHERE ${libraryWhere}`);

  async function readImprovementMatches(library: string, issueIds: readonly string[]): Promise<ImprovementMatches> {
    const ids = [...new Set(issueIds)];
    const match = ids.length ? `index_row.issue_id IN (${ids.map(() => "?").join(", ")})` : "1 = 0";
    const rows = await query<{ edition: number } & (
      { issue_id: null } | { issue_id: string; code: null } |
      { issue_id: string; code: string; occurrences: string | number; analysis: string }
    )>(`SELECT library.edition, index_row.issue_id, index_row.code, index_row.occurrences, index_row.analysis
      FROM agent_improvement_libraries AS library
      LEFT JOIN agent_improvement_issue_index AS index_row ON index_row.namespace = library.namespace
        AND index_row.library_id = library.library_id AND ${match}
      WHERE library.namespace = ? AND library.library_id = ?
      ORDER BY index_row.card_order`, [...ids, namespace, library]);
    const cards: ImprovementMatches["cards"][number][] = [];
    const withdrawn: string[] = [];
    for (const row of rows) {
      if (row.issue_id === null) continue;
      if (row.code === null) withdrawn.push(row.issue_id);
      else cards.push({ id: row.issue_id, code: row.code, count: Number(row.occurrences), analysis: row.analysis });
    }
    return { edition: rows[0]?.edition ?? 0, cards, withdrawn };
  }

  async function writeImprovementLibrary(library: string, value: AgentImprovementLibrary, maxMib: number,
    root?: { sql: string; args: (string | number)[] }) {
    const previous = value.edition - 1;
    const insert = `INSERT INTO agent_improvement_libraries (namespace, library_id, edition, payload_json)`;
    const save = root ? `${insert}
      SELECT ?, ?, ?, ? WHERE ? = 1 OR EXISTS (
        SELECT 1 FROM agent_improvement_libraries WHERE ${libraryWhere} AND edition = ?
      )
      ON CONFLICT (namespace, library_id) DO UPDATE SET edition = excluded.edition, payload_json = excluded.payload_json
      WHERE agent_improvement_libraries.edition = ? RETURNING edition`
      : `${insert} VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING RETURNING edition`;
    const payload = JSON.stringify(value);
    const quota = capacityArgs(library, Buffer.byteLength(payload), !root, maxMib);
    const params = [namespace, library, value.edition, payload];
    if (root) params.push(value.edition, namespace, library, previous, previous);
    if (db.kind === "sqlite") {
      return db.sqlite.transaction(() => {
        if (root && !db.sqlite.prepare(root.sql).get(...root.args)) return false;
        if (!db.sqlite.prepare(libraryCapacity).get(...quota)) {
          throw new ImprovementCapacityReached();
        }
        const saved = db.sqlite.prepare(save).get(...params);
        if (root && !saved) throw new LibraryChanged();
        if (saved) {
          db.sqlite.prepare(clearImprovementIndex).run(namespace, library);
          db.sqlite.prepare(refreshImprovementIndex).run(namespace, library);
        }
        return true;
      }).immediate();
    }
    const client = await db.pool.connect();
    try {
      await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
      const execute = (statement: string, values: (string | number)[]) => {
        let index = 0;
        const request = { text: statement.replace(/\?/gu, () => `$${++index}`), values, query_timeout: 5_000 };
        return client.query(request);
      };
      // Replacements and restores share the quota with new libraries in this namespace.
      await execute("SELECT pg_advisory_xact_lock(hashtextextended(current_schema() || ?, 0))",
        [JSON.stringify(["agent-improvement-libraries", namespace])]);
      const rootSaved = !root || Boolean((await execute(root.sql, root.args)).rowCount);
      if (rootSaved) {
        if (!(await execute(libraryCapacity, quota)).rowCount) {
          throw new ImprovementCapacityReached();
        }
        const saved = await execute(save, params);
        if (root && !saved.rowCount) throw new LibraryChanged();
        if (saved.rowCount) {
          await execute(clearImprovementIndex, [namespace, library]);
          await execute(refreshImprovementIndex, [namespace, library]);
        }
      }
      await client.query("COMMIT");
      return rootSaved;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
  function json(run: AgentRun) {
    const encoded = JSON.stringify(run);
    if (Buffer.byteLength(encoded) > 1_048_576) throw new RangeError("Agent run exceeds its storage limit.");
    return encoded;
  }
  async function update<T>(key: Key, apply: (run: AgentRun, clock: number) => T | undefined, leaseId?: string,
    improvement?: { lease?: string; library?: { value: (clock: number) => AgentImprovementLibrary; maxMib: number } },
    hosted?: { owner: DatabaseHostedOwner; fence: number }): Promise<T | undefined> {
    for (let retry = 0; retry < 12; retry++) {
      const [row] = await select(key);
      if (!row) return undefined;
      const run = JSON.parse(row.payload_json) as AgentRun;
      const clock = Number(row.now_ms);
      if (improvement?.lease && (run.improvementJob?.lease !== improvement.lease || !run.improvementJob.readyAt)) return undefined;
      const expiry = improvement?.lease ? run.improvementJob?.readyAt ?? 0
        : leaseId ? Math.min(run.deadline, run.attempts.find(attempt => attempt.id === leaseId)?.leaseUntil ?? 0) : undefined;
      const wasTerminal = terminal.has(run.status);
      const result = apply(run, clock);
      if (result === undefined) return undefined;
      if (!wasTerminal && terminal.has(run.status)) run.finishedAt ??= clock;
      if (run.improvement && !run.improvementJob && terminal.has(run.status) && run.attemptsStarted > 0) {
        run.improvementJob = { status: "pending", readyAt: clock, expires: clock + IMPROVEMENT_JOB_TTL_MS, requests: 0 };
      }
      const hostedGrant = !hosted ? "" : hosted.owner === "review_api" ? ` AND EXISTS (SELECT 1 FROM review_api_requests
        WHERE namespace = ? AND request_id = ? AND definition_id = ? AND run_id = ? AND fence = ?
        AND lease_until > ${now} AND cancel_requested_at IS NULL AND state IN ('running','publishing'))`
        : ` AND EXISTS (SELECT 1 FROM im_review_requests
        WHERE namespace = ? AND request_id = ? AND workspace_id = ? AND run_id = ? AND fence = ?
        AND lease_until > ${now} AND state IN ('running','publishing'))`;
      const sql = `UPDATE agent_orchestration_runs SET sequence = sequence + 1,
        state = ?, payload_json = ?, improvement_ready_at = NULLIF(CAST(? AS BIGINT), 0)
        WHERE ${where} AND sequence = ?${expiry === undefined ? "" : ` AND ${now} < ?`}${hostedGrant} RETURNING sequence`;
      const args = [run.status, json(run), run.improvementJob?.readyAt ?? 0, ...identity(key), row.sequence,
        ...(expiry === undefined ? [] : [expiry]),
        ...(hosted ? [namespace, key.taskId, key.workspaceId, run.runId, hosted.fence] : [])];
      const saved = improvement?.library && run.improvement
        ? await writeImprovementLibrary(run.improvement.library, improvement.library.value(clock), improvement.library.maxMib, { sql, args })
        : Boolean((await query(sql, args)).length);
      if (saved) return result;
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

  async function submit(input: AgentRunInput, plan?: StoredPlan) {
    const run: AgentRun = { ...input, status: plan ? "executing" : "queued",
      stopReason: null, plans: plan ? [plan] : [], activeVersion: plan?.version ?? 0,
      attempts: [], attemptsStarted: 0, claims: {}, completed: {}, spent: 0, unknown: 0, memoryPending: false };
    return !!(await query(`INSERT INTO agent_orchestration_runs
      (namespace, workspace_id, operation_id, run_id, config_snapshot, sequence, deadline, created_at, state, payload_json)
      VALUES (?, ?, ?, ?, ?, 0, ?, ${now}, ?, ?) ON CONFLICT DO NOTHING RETURNING run_id`,
    [...identity(run), run.runId, run.snapshot, run.deadline, run.status, json(run)])).length;
  }

  function settleHosted(run: AgentRun, outcome: HostedOutcome) {
    if (outcome === "succeeded" || outcome === "skipped") {
      run.status = outcome;
      run.completed["1:review"] = { assessment: "answered", conclusion: outcome,
        evidence: { request_state: outcome }, inputDigest: run.digest };
    } else {
      run.status = outcome === "cancelled" ? "cancelled" : "failed";
      run.stopReason = outcome;
    }
  }

  return {
    submit,
    async read(key: Key): Promise<AgentRun | undefined> {
      const [row] = await select(key);
      return row && JSON.parse(row.payload_json) as AgentRun;
    },
    async listActive() {
      const rows = await query<{ payload_json: string }>(`SELECT payload_json FROM agent_orchestration_runs
        WHERE namespace = ? AND state IN ('queued','planning','executing') AND (${hostedOwner}) IS NULL
        ORDER BY created_at LIMIT 128`, [namespace]);
      return rows.map(row => JSON.parse(row.payload_json) as AgentRun);
    },
    async claimHostedReview(key: Key, digest: string, fence: number, owner: DatabaseHostedOwner = "review_api", build?: string) {
      return update(key, (run, clock) => {
        if (run.hostedReview?.owner !== owner || run.digest !== digest || run.status !== "executing" || (run.hostedFence ?? 0) >= fence) return undefined;
        run.hostedFence = fence;
        startAttempt(run, clock, build);
        run.hostedAttemptId = randomUUID();
        return run.hostedAttemptId;
      }, undefined, undefined, { owner, fence });
    },
    async claimHostedBatch(key: Key, digest: string, lease: string, build?: string) {
      return update(key, (run, clock) => {
        if (run.hostedReview?.owner !== "auto_commit" || run.digest !== digest || run.status !== "executing" || run.hostedLease === lease) return undefined;
        run.hostedLease = lease;
        startAttempt(run, clock, build);
        run.hostedAttemptId = randomUUID();
        return run.hostedAttemptId;
      });
    },
    async listHostedBatches(after: string) {
      const rows = await query<{ payload_json: string }>(`SELECT payload_json FROM agent_orchestration_runs
        WHERE namespace = ? AND state = 'executing' AND (${hostedOwner}) = 'auto_commit' AND run_id > ?
        ORDER BY run_id LIMIT 16`, [namespace, after]);
      return rows.map(row => JSON.parse(row.payload_json) as AgentRun);
    },
    async finishHostedBatch(key: Key, outcome: HostedOutcome) {
      return update(key, run => {
        if (run.hostedReview?.owner !== "auto_commit" || run.status !== "executing") return undefined;
        settleHosted(run, outcome);
        return true;
      });
    },
    async claimHostedReviewRun(key: Key, digest: string, attempt: number, build?: string) {
      return update(key, (run, clock) => {
        if (run.hostedReview?.owner !== "review_run" || run.digest !== digest || run.status !== "executing" || (run.hostedFence ?? 0) >= attempt) return undefined;
        run.hostedFence = attempt;
        startAttempt(run, clock, build);
        run.hostedAttemptId = randomUUID();
        delete run.hostedDelivery;
        return run.hostedAttemptId;
      });
    },
    async recordHostedReviewDelivery(key: Key, attemptId: string, outcome: HostedOutcome | "started") {
      return update(key, run => {
        if (run.hostedReview?.owner !== "review_run" || run.status !== "executing" || run.hostedAttemptId !== attemptId) return undefined;
        if (outcome !== "started" || !run.hostedDelivery) run.hostedDelivery = outcome;
        return true;
      });
    },
    async recordHostedDiagnostic(key: Key, attemptId: string, code: AgentDiagnosticSignal) {
      return update(key, run => {
        if (!run.improvement || !run.hostedReview || run.status !== "executing" || run.hostedAttemptId !== attemptId) return undefined;
        run.diagnosticSignals ??= {};
        run.diagnosticSignals[code] = (run.diagnosticSignals[code] ?? 0) + 1;
        return true;
      });
    },
    async recordHostedEvidence(key: Key, attemptId: string, evidence: HostedReviewEvidence) {
      return update(key, run => {
        if (!run.improvement || !run.hostedReview || run.status !== "executing" || run.hostedAttemptId !== attemptId) return undefined;
        const retained = [...(run.hostedEvidence ?? []).filter(item => item.attemptId !== attemptId), { ...evidence, attemptId }];
        if (retained.length > 8) run.hostedEvidenceTruncated = true;
        run.hostedEvidence = retained.slice(-8);
        return true;
      });
    },
    async deliveryForRuns(runs: readonly { id: string; workspaceId: string }[]) {
      const details = await this.deliveryDetailsForRuns(runs);
      return new Map([...details].flatMap(([key, value]) => value.delivery ? [[key, value.delivery] as const] : []));
    },
    async deliveryDetailsForRuns(runs: readonly { id: string; workspaceId: string }[]) {
      const result = new Map<string, { orchestration: string; delivery?: string;
        channels: NonNullable<HostedReviewEvidence["publication"]>; truncated: boolean }>();
      if (!runs.length) return result;
      const keys = new Map(runs.map(item => [item.id, item.workspaceId]));
      // Auto-commit uses a separate orchestration operation ID. Match the actual analysis run.
      const field = (key: string) => db.kind === "sqlite" ? `json_extract(run.payload_json, '$.${key}')`
        : `run.payload_json::jsonb->>'${key}'`;
      const rows = await query<{ id: string; workspace_id: string; state: string; failure: string | null;
        delivery: string | null; evidence: string | null; truncated: string | number | null }>(`
        SELECT ${runSourceRunIdExpr} AS id, run.workspace_id, run.state, ${runStopReasonExpr} AS failure,
          ${field("hostedDelivery")} AS delivery, ${field("hostedEvidence")} AS evidence,
          ${field("hostedEvidenceTruncated")} AS truncated
        FROM agent_orchestration_runs AS run WHERE run.namespace = ? AND ${runSourceRunIdExpr} IN
          (${[...keys.keys()].map(() => "?").join(",")}) AND (${runHostedOwnerExpr}) IS NOT NULL
        ORDER BY run.created_at, run.run_id`, [namespace, ...keys.keys()]);
      for (const row of rows) {
        if (keys.get(row.id) !== row.workspace_id) continue;
        const latest = new Map<string, NonNullable<HostedReviewEvidence["publication"]>[number]>();
        const attempts: HostedReviewEvidence[] = row.evidence ? JSON.parse(row.evidence) : [];
        for (const attempt of attempts) for (const entry of attempt.publication ?? []) {
          latest.set(entry.channel + ":" + entry.phase, entry);
        }
        const channels = [...latest.values()];
        const failure = row.failure?.startsWith("publication_") ? row.failure : undefined;
        const delivery = failure ?? (channels.some(item => item.partial || item.rejected || item.unknown)
          ? channels.some(item => item.partial || item.confirmed) ? "publication_partial"
            : channels.some(item => item.unknown) ? "publication_unknown" : "publication_rejected"
          : row.delivery);
        result.set(row.id, { orchestration: row.state, ...(delivery ? { delivery } : {}), channels,
          truncated: row.truncated === 1 || row.truncated === "true" || attempts.some(attempt => attempt.publicationTruncated) });
      }
      return result;
    },
    async reconcileReviewRuns() {
      const rows = await query<{ workspace_id: string; operation_id: string; outcome: string | null;
        finished_at: number | string | null }>(`SELECT run.workspace_id, run.operation_id, review.status AS outcome, review.finished_at
        FROM agent_orchestration_runs AS run LEFT JOIN review_runs AS review
          ON review.id = run.run_id AND review.workspace_id = run.workspace_id
        WHERE run.namespace = ? AND run.state = 'executing' AND (${hostedOwner}) = 'review_run'
        AND (review.status IN ('succeeded','skipped','failed','cancelled','timeout') OR (review.id IS NULL AND run.deadline <= ${now}))
        ORDER BY run.created_at LIMIT 16`, [namespace]);
      for (const row of rows) {
        await update({ workspaceId: row.workspace_id, taskId: row.operation_id }, run => {
          if (run.hostedReview?.owner !== "review_run" || run.status !== "executing") return undefined;
          if (row.finished_at !== null) run.finishedAt = Number(row.finished_at);
          const outcome = row.outcome === "cancelled" ? "cancelled"
            : run.hostedDelivery === "started" ? "publication_unknown"
              : run.hostedDelivery ?? (row.outcome === "failed" || row.outcome === "timeout" ? "review_failed" : "review_receipt_unavailable");
          settleHosted(run, outcome);
          return true;
        });
      }
    },
    async reconcileHostedReviews() {
      const read = (owner: DatabaseHostedOwner) => {
        const api = owner === "review_api";
        const table = api ? "review_api_requests" : "im_review_requests";
        const workspace = api ? "definition_id" : "workspace_id";
        const parentStates = api ? "'succeeded','skipped','failed','cancelled','publication_unknown'"
          : "'succeeded','partial','failed','rejected','publication_unknown'";
        return query<{ workspace_id: string; operation_id: string; outcome: string | null;
          error_code: string | null; updated_at: number | string | null }>(
          `SELECT run.workspace_id, run.operation_id, request.state AS outcome, request.error_code, request.updated_at
            FROM agent_orchestration_runs AS run LEFT JOIN ${table} AS request
            ON request.namespace = run.namespace AND request.${workspace} = run.workspace_id
            AND request.run_id = run.run_id AND request.request_id = run.operation_id
            WHERE run.namespace = ? AND run.state = 'executing' AND (${hostedOwner}) = ?
            AND (request.state IN (${parentStates}) OR (request.request_id IS NULL AND run.deadline <= ${now}))
            ORDER BY run.created_at LIMIT 16`, [namespace, owner]);
      };
      const [api, im] = await Promise.all([read("review_api"), read("im_command")]);
      for (const row of [...api, ...im]) {
        await update({ taskId: row.operation_id, workspaceId: row.workspace_id }, run => {
          if (!run.hostedReview || run.status !== "executing") return undefined;
          const { outcome } = row;
          if (row.updated_at !== null) run.finishedAt = Number(row.updated_at);
          if (outcome === "succeeded" || outcome === "skipped") {
            run.status = outcome;
            run.completed["1:review"] = { assessment: "answered", conclusion: outcome,
              evidence: { request_state: outcome }, inputDigest: run.digest };
          } else {
            const cancelled = outcome === "cancelled" || row.error_code === "im.cancelled_by_user";
            run.status = cancelled ? "cancelled" : "failed";
            run.stopReason = cancelled ? "cancelled" : outcome === "publication_unknown" ? "publication_unknown"
              : outcome === "partial" ? "publication_partial"
                : row.error_code === "publication_rejected" || row.error_code === "im.publication_failed" ? "publication_rejected"
                  : outcome === "rejected" ? "review_rejected" : outcome === "failed" ? "review_failed" : "review_receipt_unavailable";
          }
          return true;
        });
      }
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
          OR (state = 'succeeded' AND ${pendingMemory}) OR improvement_ready_at IS NOT NULL)
          AND config_snapshot NOT LIKE 'file:%'`, [namespace]);
      return rows.map(row => row.config_snapshot);
    },
    async claim(key: Key, expectedVersion: number, leaseMs: number, ceiling: (node?: AgentPlanNode) => number | undefined,
      build?: string) {
      const result = await update(key, (run, clock) => {
        if (run.hostedReview || terminal.has(run.status) || run.activeVersion !== expectedVersion) return undefined;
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
        startAttempt(run, clock, build);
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
    async settle(key: Key, id: string, cost: number, unknown: number, result?: AgentNodeResult,
      signals?: Partial<Record<AgentDiagnosticSignal, number>>) {
      return Boolean(await update(key, (run, clock) => {
        const attempt = valid(run, id, clock);
        if (!attempt || !Number.isSafeInteger(cost) || !Number.isSafeInteger(unknown) || cost < 0 || unknown < 0 ||
          cost + unknown > attempt.reserved) return undefined;
        run.attempts = run.attempts.filter(item => item.id !== id);
        run.spent += cost;
        run.unknown += unknown;
        if (signals) {
          run.diagnosticSignals ??= {};
          for (const [kind, count] of Object.entries(signals) as [AgentDiagnosticSignal, number][]) {
            run.diagnosticSignals[kind] = (run.diagnosticSignals[kind] ?? 0) + count;
          }
        }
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
        if (run.hostedReview || terminal.has(run.status)) return undefined;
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
        AND improvement_ready_at IS NULL AND state IN ('planned','succeeded','skipped','failed','cancelled') RETURNING run_id`, [namespace, cutoff]);
    },
    readImprovementLibrary,
    readImprovementMatches,
    async readImprovementLibraryRecord(libraryId: string): Promise<AgentImprovementLibraryRecord | undefined> {
      const [row] = await query<{ edition: number | string; bytes: number | string; payload_json: string }>(
        `SELECT edition, octet_length(payload_json) AS bytes, payload_json
         FROM agent_improvement_libraries WHERE ${libraryWhere}`, [namespace, libraryId]);
      if (!row) return undefined;
      const edition = Number(row.edition);
      return {
        libraryId,
        edition,
        bytes: Number(row.bytes),
        library: { ...JSON.parse(row.payload_json) as Omit<AgentImprovementLibrary, "edition">, edition },
      };
    },
    async listImprovementLibraries(): Promise<AgentImprovementLibraryRecord[]> {
      const rows = await query<{ library_id: string; edition: number | string; bytes: number | string; payload_json: string }>(
        `SELECT library_id, edition, octet_length(payload_json) AS bytes, payload_json
         FROM agent_improvement_libraries WHERE namespace = ? ORDER BY library_id`, [namespace]);
      return rows.map(row => {
        const edition = Number(row.edition);
        return {
          libraryId: row.library_id,
          edition,
          bytes: Number(row.bytes),
          library: { ...JSON.parse(row.payload_json) as Omit<AgentImprovementLibrary, "edition">, edition },
        };
      });
    },
    async findExportedImprovementTask(libraryId: string): Promise<ImprovementActionTask | undefined> {
      const [row] = await query<{ operation_id: string; workspace_id: string }>(
        `SELECT operation_id, workspace_id FROM agent_orchestration_runs
         WHERE namespace = ? AND ${libraryFieldExpr} = ? AND ${modeFieldExpr} = 'execute' AND ${jobStatusExpr} = 'exported'
         ORDER BY created_at DESC LIMIT 1`, [namespace, libraryId]);
      return row ? { taskId: row.operation_id, workspaceId: row.workspace_id } : undefined;
    },
    async summarizeImprovementActivity(options?: {
      readonly recentLimit?: number;
      readonly scanLimit?: number;
      readonly libraryId?: string;
      readonly workspaceId?: string;
    }): Promise<ImprovementActivitySummary> {
      const recentLimit = Math.min(Math.max(Math.trunc(options?.recentLimit ?? 30), 0), 100);
      const scanLimit = Math.min(Math.max(Math.trunc(options?.scanLimit ?? 2000), 1), 5000);
      const [backlogRow] = await query<{ min_expires: number | string | null; backlog_count: number | string; now_ms: number | string }>(
        `SELECT MIN(${jobExpiresExpr}) AS min_expires, COUNT(*) AS backlog_count, (SELECT ${now}) AS now_ms
         FROM agent_orchestration_runs WHERE namespace = ? AND improvement_ready_at IS NOT NULL`, [namespace]);
      const nowMs = Number(backlogRow?.now_ms ?? Date.now());
      const backlogCount = Number(backlogRow?.backlog_count ?? 0);
      const oldestBacklogAt = backlogCount > 0 && backlogRow?.min_expires !== null && backlogRow?.min_expires !== undefined
        ? Math.max(0, Number(backlogRow.min_expires) - IMPROVEMENT_JOB_TTL_MS)
        : null;
      const rows = await query<{
        workspace_id: string;
        operation_id: string;
        run_id: string;
        created_at: number | string;
        state: RunStatus;
        improvement_ready_at: number | string | null;
        library_id: string;
        mode: "shadow" | "execute" | null;
        stop_reason: string | null;
        hosted_owner: HostedOwner | null;
        finished_at: number | string | null;
        job_json: unknown;
        repo_ref: string | null;
      }>(`SELECT run.workspace_id, run.operation_id, run.run_id, run.created_at, run.state, run.improvement_ready_at,
          ${improvementLibraryExpr} AS library_id, ${runModeExpr} AS mode, ${runStopReasonExpr} AS stop_reason,
          ${runHostedOwnerExpr} AS hosted_owner, ${runFinishedAtExpr} AS finished_at, ${runImprovementJobExpr} AS job_json,
          project.repo_ref
        FROM agent_orchestration_runs AS run
        LEFT JOIN review_runs AS review ON review.id = ${runSourceRunIdExpr} AND review.workspace_id = run.workspace_id
        LEFT JOIN projects AS project ON project.id = review.project_id
        WHERE run.namespace = ? AND ${improvementLibraryExpr} IS NOT NULL
        ORDER BY run.created_at DESC LIMIT ?`, [namespace, scanLimit + 1]);
      const truncated = rows.length > scanLimit;
      const scanned = truncated ? rows.slice(0, scanLimit) : rows;
      const statusCounts = emptyImprovementStatusCounts();
      const reasonCounts: Record<string, number> = {};
      let totalJobs = 0;
      const recentJobs: ImprovementRecentJob[] = [];
      const libraries = new Map<string, {
        workspaceIds: Set<string>;
        repoRefs: Set<string>;
        latestRunAt: number | null;
        totalJobs: number;
        statusCounts: Record<ImprovementJobStatus, number>;
        reasonCounts: Record<string, number>;
        oldestBacklogAt: number | null;
        actionTask: ImprovementActionTask | null;
      }>();
      for (const row of scanned) {
        const createdAt = Number(row.created_at);
        const finishedAt = row.finished_at === null || row.finished_at === undefined ? null : Number(row.finished_at);
        let entry = libraries.get(row.library_id);
        if (!entry) {
          entry = {
            workspaceIds: new Set<string>(),
            repoRefs: new Set<string>(),
            latestRunAt: null,
            totalJobs: 0,
            statusCounts: emptyImprovementStatusCounts(),
            reasonCounts: {},
            oldestBacklogAt: null,
            actionTask: null,
          };
          libraries.set(row.library_id, entry);
        }
        entry.workspaceIds.add(row.workspace_id);
        if (row.repo_ref) entry.repoRefs.add(row.repo_ref);
        const stamp = finishedAt ?? createdAt;
        if (entry.latestRunAt === null || stamp > entry.latestRunAt) entry.latestRunAt = stamp;
        const job = parseImprovementJob(row.job_json);
        if (!job) continue;
        totalJobs++;
        statusCounts[job.status]++;
        entry.totalJobs++;
        entry.statusCounts[job.status]++;
        if (job.reason) {
          reasonCounts[job.reason] = (reasonCounts[job.reason] ?? 0) + 1;
          entry.reasonCounts[job.reason] = (entry.reasonCounts[job.reason] ?? 0) + 1;
        }
        const mode: "shadow" | "execute" = row.mode === "shadow" ? "shadow" : "execute";
        if (!entry.actionTask && mode === "execute" && job.status === "exported") {
          entry.actionTask = { taskId: row.operation_id, workspaceId: row.workspace_id };
        }
        if (row.improvement_ready_at !== null && job.expires > 0) {
          const enqueuedAt = Math.max(0, job.expires - IMPROVEMENT_JOB_TTL_MS);
          if (entry.oldestBacklogAt === null || enqueuedAt < entry.oldestBacklogAt) entry.oldestBacklogAt = enqueuedAt;
        }
        const matchesLibrary = !options?.libraryId || row.library_id === options.libraryId;
        const matchesWorkspace = !options?.workspaceId || row.workspace_id === options.workspaceId;
        if (recentJobs.length < recentLimit && matchesLibrary && matchesWorkspace) {
          recentJobs.push({
            taskId: row.operation_id,
            runId: row.run_id,
            workspaceId: row.workspace_id,
            libraryId: row.library_id,
            entryOwner: row.hosted_owner ?? "orchestration",
            mode,
            runStatus: row.state,
            stopReason: row.stop_reason,
            jobStatus: job.status,
            jobReason: job.reason ?? null,
            requests: job.requests,
            createdAt,
            finishedAt,
            readyAt: job.readyAt,
            previewCount: job.preview?.length ?? 0,
            preview: job.preview ?? [],
            repoRef: row.repo_ref,
          });
        }
      }
      return {
        nowMs,
        scannedRuns: scanned.length,
        truncated,
        totalJobs,
        backlogCount,
        statusCounts,
        reasonCounts,
        oldestBacklogAt,
        libraries: [...libraries.entries()].map(([libraryId, value]) => ({
          libraryId,
          workspaceIds: [...value.workspaceIds],
          repoRefs: [...value.repoRefs],
          latestRunAt: value.latestRunAt,
          totalJobs: value.totalJobs,
          statusCounts: value.statusCounts,
          reasonCounts: value.reasonCounts,
          oldestBacklogAt: value.oldestBacklogAt,
          actionTask: value.actionTask,
        })),
        recentJobs,
      };
    },
    async listImprovementLibraryIds() {
      const rows = await query<{ library_id: string }>(`SELECT library_id FROM agent_improvement_libraries
        WHERE namespace = ? ORDER BY library_id`, [namespace]);
      return rows.map(row => row.library_id);
    },
    async hasImprovementLibraryCapacity(libraryId: string, maxMib = DEFAULT_IMPROVEMENT_KNOWLEDGE_MIB) {
      return Boolean((await query(libraryCapacity, capacityArgs(libraryId, 1, true, maxMib))).length);
    },
    async restoreImprovementLibrary(libraryId: string, library: AgentImprovementLibrary, maxMib = DEFAULT_IMPROVEMENT_KNOWLEDGE_MIB) {
      try {
        await writeImprovementLibrary(libraryId, library, maxMib);
      } catch (error) {
        if (error instanceof ImprovementCapacityReached) return undefined;
        throw error;
      }
      return readImprovementLibrary(libraryId);
    },
    async listImprovementJobs() {
      const rows = await query<{ payload_json: string }>(`SELECT payload_json FROM agent_orchestration_runs
        WHERE namespace = ? AND improvement_ready_at <= ${now} ORDER BY improvement_ready_at LIMIT 8`, [namespace]);
      return rows.map(row => JSON.parse(row.payload_json) as AgentRun);
    },
    async claimImprovement(key: Key, leaseMs: number) {
      return update(key, (run, clock) => {
        const job = run.improvementJob;
        if (!job || job.readyAt === null || job.readyAt > clock) return undefined;
        if (job.expires <= clock) {
          job.status = "failed";
          job.reason = "expired";
          job.readyAt = null;
          return { lease: null, run };
        }
        const lease = randomUUID();
        job.lease = lease;
        job.readyAt = clock + leaseMs;
        return { lease, run };
      });
    },
    async reserveImprovementRequest(key: Key, lease: string, maxRequests: number) {
      return update(key, run => {
        const job = run.improvementJob!;
        return job.status === "pending" && job.requests < maxRequests ? ++job.requests : undefined;
      }, undefined, { lease });
    },
    async ownsImprovement(key: Key, lease: string) {
      const [row] = await select(key);
      if (!row) return false;
      const run = JSON.parse(row.payload_json) as AgentRun;
      return run.improvementJob?.lease === lease && Number(run.improvementJob.readyAt) > Number(row.now_ms);
    },
    async deferImprovement(key: Key, lease: string, reason: string) {
      return update(key, run => {
        run.improvementJob!.reason = reason;
        return true;
      }, undefined, { lease });
    },
    async finishImprovement(key: Key, lease: string, status: ImprovementOutcome, reason?: string,
      preview?: readonly AgentImprovementFinding[]) {
      return update(key, run => {
        const job = run.improvementJob!;
        job.status = status;
        job.readyAt = null;
        delete job.lease;
        delete job.maintenanceRoot;
        if (reason) job.reason = reason;
        else delete job.reason;
        if (preview) job.preview = preview;
        return true;
      }, undefined, { lease });
    },
    async applyImprovement(run: AgentRun, lease: string, findings: readonly AgentImprovementFinding[], maxMib = DEFAULT_IMPROVEMENT_KNOWLEDGE_MIB) {
      const library = run.improvement!.library;
      for (let retry = 0; retry < 8; retry++) {
        const current = await readImprovementLibrary(library);
        const value = mergeFindings(current, run, findings);
        try {
          return await update(run, active => {
            if (active.improvementJob?.status !== "pending") return undefined;
            active.improvementJob.status = "applied";
            return true;
          }, undefined, { lease, library: { value: () => value, maxMib } });
        } catch (error) {
          if (error instanceof ImprovementCapacityReached) return "capacity_reached" as const;
          if (!(error instanceof LibraryChanged)) throw error;
        }
      }
      throw new Error("Agent improvement library is busy.");
    },
    async updateImprovementIssue(run: AgentRun, issueId: string, expectedEdition: number,
      resolution?: ImprovementResolution,
      maxMib = DEFAULT_IMPROVEMENT_KNOWLEDGE_MIB, maintenanceRoot?: string) {
      if (!run.improvement || run.mode !== "execute") return "not_found" as const;
      const current = await readImprovementLibrary(run.improvement.library);
      if (!resolution && current.withdrawn?.includes(issueId)) return { edition: current.edition };
      const card = current.cards.find(item => item.id === issueId);
      if (!card) return "not_found" as const;
      const previous = card.resolution;
      const sameFix = resolution && previous?.fix === resolution.fix && previous.verification === resolution.verification;
      if (sameFix && issueResolved(card) && previous?.verifiedScope?.build === resolution.verifiedScope?.build &&
        previous?.verifiedScope?.snapshot === resolution.verifiedScope?.snapshot) {
        return { edition: current.edition };
      }
      const verifiedAfterClosure = previous?.fix === IMPROVEMENT_CLOSED_WITHOUT_EVIDENCE &&
        resolution?.verifiedScope && resolution.fix !== IMPROVEMENT_CLOSED_WITHOUT_EVIDENCE;
      if (maintenanceRoot && issueResolved(card) && !sameFix && !verifiedAfterClosure) return "conflict" as const;
      if (current.edition !== expectedEdition || !resolution && (current.withdrawn?.length ?? 0) >= 256) return "conflict" as const;
      const edition = current.edition + 1;
      const value = (clock: number) => resolution ? { ...current, edition, cards: current.cards.map(item => item.id === issueId
        ? { ...item, resolution: { fix: resolution.fix, verification: resolution.verification, at: clock,
          ...(resolution.verifiedScope ? { verifiedScope: resolution.verifiedScope } : {}) } } : item) }
        : { ...current, edition, cards: current.cards.filter(item => item.id !== issueId),
          withdrawn: [...(current.withdrawn ?? []), issueId] };
      try {
        const updated = await update(run, (active, clock) => {
          const job = active.improvementJob;
          if (!job || job.status !== "exported" || active.improvement?.library !== run.improvement?.library) return undefined;
          job.status = "applied";
          job.readyAt = clock;
          job.expires = clock + IMPROVEMENT_JOB_TTL_MS;
          if (maintenanceRoot) job.maintenanceRoot = maintenanceRoot;
          return true;
        }, undefined, { library: { value, maxMib } });
        return updated ? { edition } : "conflict" as const;
      } catch (error) {
        if (error instanceof ImprovementCapacityReached) return "knowledge_capacity_reached" as const;
        if (error instanceof LibraryChanged) return "conflict" as const;
        throw error;
      }
    },
  };
}

class LibraryChanged extends Error {}
class ImprovementCapacityReached extends Error {}

export function issueResolved(card: Pick<AgentImprovementCard, "resolution" | "reopenedAt">) {
  return card.resolution !== undefined && (card.reopenedAt ?? 0) <= card.resolution.at;
}

export function improvementCardStatus(card: Pick<AgentImprovementCard, "resolution" | "reopenedAt">) {
  if (issueResolved(card)) return card.resolution?.fix === IMPROVEMENT_CLOSED_WITHOUT_EVIDENCE ? "closed" : "resolved";
  return card.reopenedAt === undefined ? "open" : "reopened";
}

function canReopen(card: AgentImprovementCard, run: AgentRun, verifiedEvidence: boolean | undefined) {
  const resolution = card.resolution;
  if (!resolution || !issueResolved(card) || run.finishedAt === undefined || run.finishedAt <= resolution.at ||
    (run.diagnosticStartedAt ?? run.finishedAt) <= resolution.at) return false;
  if (resolution.fix === IMPROVEMENT_CLOSED_WITHOUT_EVIDENCE) return verifiedEvidence === true;
  const scope = resolution.verifiedScope;
  return !scope || (run.diagnosticBuild === scope.build && (scope.snapshot === undefined || run.snapshot === scope.snapshot));
}

function mergeFindings(library: AgentImprovementLibrary, run: AgentRun,
  findings: readonly AgentImprovementFinding[]): AgentImprovementLibrary {
  const { runId } = run;
  const clock = run.finishedAt ?? Date.now();
  const cards = new Map(library.cards.map(card => [card.id, card]));
  const withdrawn = new Set(library.withdrawn);
  let overflow = library.overflow;
  let reviewNeeded = library.reviewNeeded ?? 0;
  const counted = new Set<string>();
  for (const { relatedIds = [], verifiedEvidence, ...finding } of new Map(findings.map(item => [item.id, item])).values()) {
    const ids = [finding.id, ...relatedIds];
    if (ids.some(id => withdrawn.has(id))) continue;
    const matches = ids.flatMap(id => {
      const card = cards.get(id);
      return card?.component === finding.component && card.code === finding.code ? [card] : [];
    });
    if (matches.length > 1) {
      reviewNeeded = Math.min(reviewNeeded + 1, Number.MAX_SAFE_INTEGER);
      continue;
    }
    const prior = matches[0];
    const id = prior?.id ?? finding.id;
    if (counted.has(id)) continue;
    counted.add(id);
    if (!prior && cards.size >= 256) {
      overflow = Math.min(overflow + 1, Number.MAX_SAFE_INTEGER);
      continue;
    }
    const samples = [...new Set([...(prior?.samples ?? []), finding.evidence])];
    const notes = [...(prior?.notes ?? [])];
    const reopen = prior && canReopen(prior, run, verifiedEvidence);
    const refreshCheck = prior && verifiedEvidence && (reopen || !issueResolved(prior) && clock >= prior.lastAt);
    if (prior && (prior.analysis !== finding.analysis || prior.check !== finding.check)) {
      const { analysis, check } = refreshCheck ? prior : finding;
      if (!notes.some(note => note.analysis === analysis && note.check === check)) notes.push({ analysis, check });
    }
    cards.set(id, {
      ...finding,
      id,
      stage: prior?.stage ?? finding.stage,
      analysis: refreshCheck ? finding.analysis : prior?.analysis ?? finding.analysis,
      check: refreshCheck ? finding.check : prior?.check ?? finding.check,
      evidence: prior && (issueResolved(prior) && !reopen || prior.lastAt > clock) ? prior.evidence : finding.evidence,
      count: (prior?.count ?? 0) + 1,
      firstAt: Math.min(prior?.firstAt ?? clock, clock),
      lastAt: Math.max(prior?.lastAt ?? clock, clock),
      firstRunId: prior && prior.firstAt <= clock ? prior.firstRunId : runId,
      lastRunId: prior && prior.lastAt > clock ? prior.lastRunId : runId,
      samples: samples.length > 6 ? [samples[0]!, ...samples.slice(-5)] : samples,
      ...(notes.length ? { notes: notes.slice(-3) } : {}),
      ...(prior?.resolution ? { resolution: prior.resolution } : {}),
      ...(reopen ? { reopenedAt: clock }
        : prior?.reopenedAt ? { reopenedAt: prior.reopenedAt } : {}),
    });
  }
  return { ...library, edition: library.edition + 1, cards: [...cards.values()], overflow,
    ...(reviewNeeded ? { reviewNeeded } : {}) };
}

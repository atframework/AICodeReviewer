import { randomUUID } from "node:crypto";
import type { StoreDb } from "./database.js";

export const REVIEW_MODEL_REQUESTS_SQL = `
  CREATE TABLE review_model_requests (
    namespace TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    run_id TEXT NOT NULL,
    invocation_id TEXT NOT NULL,
    model_turn INTEGER NOT NULL CHECK (model_turn > 0),
    phase TEXT NOT NULL,
    provider_id TEXT NOT NULL,
    model_id TEXT NOT NULL,
    started_at BIGINT NOT NULL,
    receipt_json TEXT,
    PRIMARY KEY (namespace, invocation_id, model_turn)
  );
  CREATE INDEX idx_review_model_requests_run ON review_model_requests(namespace, workspace_id, run_id, started_at);
  CREATE INDEX idx_review_model_requests_expiry ON review_model_requests(namespace, started_at);
`;

export type ModelRequestPhase = "primary" | "follow_up" | "diff_summary" | "session_compaction" | "compaction" | "classifier"
  | "subagent" | "long_task_step" | "long_task_verify" | "blind_audit" | "candidate_verify" | "feedback_analysis"
  | "specialist_migration" | "specialist_recovery" | "specialist_verify"
  | "specialist_access" | "specialist_deployment" | "specialist_concurrency" | "specialist_compatibility"
  | "specialist_configuration" | "specialist_performance" | "specialist_memory_safety"
  | "planner" | "replan" | "execute" | "verify" | "review" | "summary" | "memory_extraction" | "improvement_loop";
type ModelIdentity = { readonly providerId: string; readonly modelId: string };
type RunIdentity = { readonly workspaceId: string; readonly runId: string };
type NodeAttemptRef = { readonly version: number; readonly nodeId: string; readonly attemptId: string };

const TOKEN_FIELDS = ["promptTokens", "completionTokens", "reasoningTokens", "totalTokens", "cachedPromptTokens", "cacheCreationTokens"] as const;
type Usage = Partial<Record<(typeof TOKEN_FIELDS)[number], number>>;

const INTERRUPTION_REASONS = ["response_limit", "upstream_connection", "upstream_read", "missing_body",
  "host_cancel", "deadline", "worker_exit", "worker_transport"] as const;
const FINISH_REASONS = ["stop", "length", "content_filter", "tool_calls", "other"] as const;

export interface ReviewModelRequestReceipt {
  readonly timing?: { dispatchMs: number; elapsedMs: number; headersMs?: number; firstByteMs?: number };
  readonly state: "not_sent" | "completed" | "rejected" | "interrupted";
  readonly status?: number;
  readonly finishReason?: (typeof FINISH_REASONS)[number];
  readonly interruptionReason?: (typeof INTERRUPTION_REASONS)[number];
  readonly terminalEvent?: "observed" | "missing";
  readonly stream?: { elapsedMs: number; remainingMs: number; bytes: number; headersMs?: number; firstByteMs?: number; lastByteMs?: number };
  readonly retryOfTurn?: number;
  readonly retryAfterSeconds?: number;
  readonly usage?: Usage;
  readonly estimatedCostUsd?: number;
  readonly pricing?: "catalog" | "catalog_partial" | "fallback";
}

export interface ReviewModelRequestJournal {
  begin(turn: number, phase: ModelRequestPhase, model: ModelIdentity): Promise<(receipt: ReviewModelRequestReceipt) => Promise<void>>;
}

type ReadRow = {
  invocation_id: string; model_turn: number; phase: ModelRequestPhase; provider_id: string; model_id: string;
  receipt_json: string | null; attempt_json: string | null;
};

function encodeReceipt(receipt: ReviewModelRequestReceipt, turn: number): string {
  const { state, status, interruptionReason, terminalEvent, retryOfTurn, estimatedCostUsd, pricing } = receipt;
  const usage: Usage = {};
  for (const field of TOKEN_FIELDS) {
    const tokens = receipt.usage?.[field];
    if (tokens !== undefined && Number.isSafeInteger(tokens) && tokens >= 0) usage[field] = tokens;
  }
  const stream = state === "interrupted" ? receipt.stream : undefined;
  const valid = (n: number | undefined): n is number => n !== undefined && Number.isSafeInteger(n) && n >= 0;
  const hasUsage = Object.keys(usage).length > 0;
  const hasPrice = hasUsage && estimatedCostUsd !== undefined && Number.isFinite(estimatedCostUsd) && estimatedCostUsd >= 0;
  return JSON.stringify({ state, status,
    finishReason: state === "completed" && receipt.finishReason && FINISH_REASONS.includes(receipt.finishReason)
      ? receipt.finishReason : undefined,
    interruptionReason: state === "interrupted" && interruptionReason && INTERRUPTION_REASONS.includes(interruptionReason)
    ? interruptionReason : undefined,
    timing: receipt.timing && valid(receipt.timing.dispatchMs) && valid(receipt.timing.elapsedMs) ? {
      dispatchMs: receipt.timing.dispatchMs, elapsedMs: receipt.timing.elapsedMs,
      headersMs: valid(receipt.timing.headersMs) ? receipt.timing.headersMs : undefined,
      firstByteMs: valid(receipt.timing.firstByteMs) ? receipt.timing.firstByteMs : undefined,
    } : undefined,
    stream: stream && valid(stream.elapsedMs) && valid(stream.remainingMs) && valid(stream.bytes) ? {
      elapsedMs: stream.elapsedMs, remainingMs: stream.remainingMs, bytes: stream.bytes,
      headersMs: valid(stream.headersMs) ? stream.headersMs : undefined,
      firstByteMs: valid(stream.firstByteMs) ? stream.firstByteMs : undefined,
      lastByteMs: valid(stream.lastByteMs) ? stream.lastByteMs : undefined,
    } : undefined,
    terminalEvent: (state === "completed" || state === "interrupted") && (terminalEvent === "observed" || terminalEvent === "missing") ? terminalEvent : undefined,
    retryOfTurn: state !== "not_sent" && retryOfTurn !== undefined && Number.isSafeInteger(retryOfTurn) && retryOfTurn > 0 && retryOfTurn < turn ? retryOfTurn : undefined,
    retryAfterSeconds: state === "rejected" && status === 429 && receipt.retryAfterSeconds !== undefined &&
      Number.isSafeInteger(receipt.retryAfterSeconds) && receipt.retryAfterSeconds >= 0 ? receipt.retryAfterSeconds : undefined,
    usage: hasUsage ? usage : undefined,
    estimatedCostUsd: hasPrice ? estimatedCostUsd : undefined, pricing: hasPrice ? pricing : undefined });
}

/** A new invocation identifies a physical execution, including quota fallback and lease takeover. */
export function createReviewModelRequestStore(store: StoreDb, namespace: string) {
  const clock = store.kind === "postgres" ? "FLOOR(EXTRACT(EPOCH FROM statement_timestamp()) * 1000)::BIGINT"
    : "CAST(unixepoch('subsec') * 1000 AS INTEGER)";
  async function query<Row extends object>(sql: string, ...params: (string | number)[]): Promise<Row[]> {
    if (store.kind === "sqlite") return store.sqlite.prepare(sql).all(...params) as Row[];
    let index = 0;
    const request = { text: sql.replace(/\?/gu, () => `$${++index}`), values: params, query_timeout: 5000 };
    return (await store.pool.query<Row>(request)).rows;
  }

  return {
    journal({ workspaceId, runId }: RunIdentity, attempt?: NodeAttemptRef): ReviewModelRequestJournal {
      const invocationId = randomUUID();
      return {
        async begin(turn, phase, model) {
          const [inserted] = await query(`INSERT INTO review_model_requests
            (namespace, workspace_id, run_id, invocation_id, model_turn, phase, provider_id, model_id, started_at, attempt_json)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ${clock}, NULLIF(?, '')) ON CONFLICT DO NOTHING RETURNING model_turn`,
            namespace, workspaceId, runId, invocationId, turn, phase, model.providerId, model.modelId, attempt ? JSON.stringify(attempt) : "");
          if (!inserted) throw new Error("The built-in model request was already reserved.");

          return async receipt => {
            const encoded = encodeReceipt(receipt, turn);
            const [settled] = await query(`UPDATE review_model_requests SET receipt_json = ?
              WHERE namespace = ? AND workspace_id = ? AND run_id = ? AND invocation_id = ? AND model_turn = ?
                AND (receipt_json IS NULL OR receipt_json = ?) RETURNING model_turn`,
              encoded, namespace, workspaceId, runId, invocationId, turn, encoded);
            if (!settled) throw new Error("The built-in model request has no matching open receipt.");
          };
        },
      };
    },
    async firstRequestAt({ workspaceId, runId }: RunIdentity) {
      const [row] = await query<{ earliest: number | string | null }>(`SELECT MIN(started_at) AS earliest
        FROM review_model_requests WHERE namespace = ? AND workspace_id = ? AND run_id = ?`, namespace, workspaceId, runId);
      return row?.earliest == null ? undefined : Number(row.earliest);
    },
    async readRun({ workspaceId, runId }: RunIdentity) {
      const rows = await query<ReadRow>(`SELECT invocation_id, model_turn, phase, provider_id, model_id, receipt_json, attempt_json
        FROM review_model_requests WHERE namespace = ? AND workspace_id = ? AND run_id = ?
        ORDER BY started_at, invocation_id, model_turn LIMIT 10001`, namespace, workspaceId, runId);
      if (rows.length > 10_000) throw new RangeError("There are too many model requests to read for one run.");
      return rows.map(row => ({ invocationId: row.invocation_id, turn: row.model_turn, phase: row.phase,
        providerId: row.provider_id, modelId: row.model_id,
        receipt: row.receipt_json === null ? null : JSON.parse(row.receipt_json) as ReviewModelRequestReceipt,
        ...(row.attempt_json ? { attempt: JSON.parse(row.attempt_json) as NodeAttemptRef } : {}) }));
    },
    async purgeBefore(cutoff: number): Promise<void> {
      await query(`DELETE FROM review_model_requests WHERE namespace = ? AND (invocation_id, model_turn) IN (
        SELECT invocation_id, model_turn FROM review_model_requests WHERE namespace = ? AND started_at < ?
        ORDER BY started_at LIMIT 500) RETURNING model_turn`, namespace, namespace, cutoff);
    },
  };
}

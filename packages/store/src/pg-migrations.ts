/**
 * PostgreSQL migration plan for the store namespace (architecture §3.14, matrix
 * M01/M04/M06/M16). The nine steps are field-level translations of the
 * SQLite MIGRATIONS 001-009 in database.ts; differences are limited to the
 * dialect (identity columns, bigint epoch-ms timestamps, native boolean,
 * double precision, GREATEST-compatible types).
 *
 * Execution rides the shared MigrationRunner contract (@aicr/core) with the
 * `schema_migrations` ledger (namespace "store"): every apply batch runs in
 * one transaction guarded by pg_advisory_xact_lock, the ledger is re-read
 * inside the lock (M04), a crash rolls the whole batch back so a restart
 * retries cleanly (M06), and checksum drift or an unknown higher version
 * refuses startup with schema_version_unsupported (M16).
 */

import { createHash } from "node:crypto";
import { PG_CONFIG_MIGRATION_LOCK_KEY } from "@aicr/core";

import type {
  AppliedMigration,
  MigrationStep,
  MigrationStore,
  NamespaceMigrationPlan,
} from "@aicr/core";
import { REVIEW_API_EXECUTION_SQL, REVIEW_API_REQUEST_SQL } from "./review-api-request-schema.js";
import { REVIEW_ROUTE_DECISIONS_SQL, REVIEW_ROUTE_INLINE_ASSESSMENTS_SQL, REVIEW_ROUTE_PROMOTIONS_SQL } from "./review-route-decisions.js";
import { PLANNING_WINDOW_INDEX_SQL, ROUTING_WINDOW_INDEX_SQL } from "./routing-strata.js";
import { reviewMetricRollupSql } from "./review-metric-rollup-schema.js";
import { REVIEW_PUBLICATIONS_SQL, REVIEW_QUALITY_SQL, RUN_AUDITS_SQL } from "./review-quality.js";
import { FEEDBACK_OCCURRENCES_SQL, IM_FEEDBACK_SQL, IM_MESSAGE_REVISIONS_SQL, ISSUE_CLOSURE_SQL, REVIEW_FEEDBACK_SQL } from "./review-feedback.js";
import { IM_FEEDBACK_RECEIPTS_SQL } from "./im-feedback-receipts.js";
import { REVIEW_SEARCH_OBSERVATIONS_SQL, SEARCH_DELIVERY_SQL } from "./search-observations.js";
import { REVIEW_API_GIT_ARTIFACTS_SQL } from "./review-api-git-artifacts.js";
import { REVIEW_API_SESSION_CHECKPOINTS_SQL } from "./review-api-session-checkpoints.js";
import { REVIEW_MODEL_REQUESTS_SQL } from "./review-model-requests.js";
import { REVIEW_METRICS_PUBLISHER_SQL } from "./search-observations.js";
import { SEARCH_CAPACITY_HISTORY_SQL } from "./search-capacity-history.js";
import { SEARCH_SNAPSHOT_LEASES_SQL } from "./search-snapshot-leases.js";
import { BLIND_AUDIT_SQL, CANDIDATE_SHADOW_SQL, FEEDBACK_ANALYSIS_SQL, REVIEW_ROUTE_SHADOW_JOBS_SQL, SPECIALIST_ASSIGNMENTS_SQL, SPECIALIST_SHADOW_SQL } from "./review-route-shadow-jobs.js";
import { REVIEW_LONG_TASKS_SQL } from "./review-long-tasks.js";
import { AGENT_IMPROVEMENT_SQL, AGENT_ORCHESTRATION_SQL, PG_AGENT_IMPROVEMENT_INDEX_SQL } from "./agent-orchestration.js";
import { CAPACITY_OWNER_SCHEMA, SEARCH_EXPIRY_SQL } from "./search-capacity.js";

/**
 * Transaction-scoped advisory lock key serializing store migrations across
 * processes. Arbitrary constant; must match every program that migrates the
 * store namespace ("aicr" as big-endian ASCII, kept under int4 range).
 */
export const STORE_MIGRATION_LOCK_KEY = PG_CONFIG_MIGRATION_LOCK_KEY;

export const STORE_MIGRATION_NAMESPACE = "store";

/** Minimal async client shape the executor relies on (pg.PoolClient). */
export interface PgMigrationClient {
  query(text: string, params?: readonly unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}

interface LedgerRow {
  id: string;
  checksum: string | null;
  from_version: number;
  to_version: number;
  app_version: string | null;
  applied_at: string | number;
  min_reader_protocol?: number;
  min_writer_protocol?: number;
  transaction_mode?: "atomic";
}

/** Builds a SQL step whose checksum pins the body (M16 drift detection). */
export function pgSqlStep(id: string, fromVersion: number, toVersion: number, sql: string, description?: string): MigrationStep {
  return {
    id,
    fromVersion,
    toVersion,
    checksum: createHash("sha256").update(`${id}\n${sql}`).digest("hex"),
    description,
    payload: { sql },
    minReaderProtocol: 1,
    minWriterProtocol: 1,
    transactionMode: "atomic",
  };
}

function sqlOf(step: MigrationStep): string {
  const payload = step.payload as { sql?: unknown } | undefined;
  if (payload === undefined || typeof payload.sql !== "string") {
    throw new Error(`postgres migration store cannot apply non-SQL step "${step.id}"`);
  }
  return payload.sql;
}

/**
 * node-postgres executor for the MigrationRunner contract. Every apply batch
 * runs in one transaction on a single dedicated client (never interleaved
 * pool queries): BEGIN → pg_advisory_xact_lock → DDL + ledger writes →
 * COMMIT; any failure rolls the whole batch back (M06).
 */
export function createPgMigrationStore(client: PgMigrationClient): MigrationStore {
  return {
    backendKind: "postgres",

    async ledgerExists() {
      const result = await client.query("SELECT to_regclass('schema_migrations') IS NOT NULL AS exists");
      return result.rows[0]?.exists === true;
    },

    async ensureLedger() {
      await client.query(`
        CREATE TABLE IF NOT EXISTS schema_migrations (
          namespace text NOT NULL,
          id text NOT NULL,
          checksum text,
          from_version integer NOT NULL,
          to_version integer NOT NULL,
          app_version text,
          applied_at bigint NOT NULL,
          PRIMARY KEY (namespace, id)
        );
        ALTER TABLE schema_migrations ADD COLUMN IF NOT EXISTS min_reader_protocol integer NOT NULL DEFAULT 1;
        ALTER TABLE schema_migrations ADD COLUMN IF NOT EXISTS min_writer_protocol integer NOT NULL DEFAULT 1;
        ALTER TABLE schema_migrations ADD COLUMN IF NOT EXISTS transaction_mode text NOT NULL DEFAULT 'atomic';
      `);
    },

    async withMigrationLock(fn) {
      await client.query("BEGIN");
      try {
        await client.query("SET LOCAL lock_timeout = '5s'");
        await client.query("SET LOCAL statement_timeout = '30s'");
        await client.query(`SELECT pg_advisory_xact_lock(${STORE_MIGRATION_LOCK_KEY})`);
        const result = await fn();
        await client.query("COMMIT");
        return result;
      } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        throw error;
      }
    },

    async readApplied(namespace) {
      const result = await client.query(
        `SELECT *
           FROM schema_migrations
          WHERE namespace = $1
          ORDER BY to_version ASC`,
        [namespace],
      );
      return (result.rows as unknown as LedgerRow[]).map((row): AppliedMigration => ({
        id: row.id,
        checksum: row.checksum,
        fromVersion: row.from_version,
        toVersion: row.to_version,
        appVersion: row.app_version,
        appliedAt: Number(row.applied_at),
        ...(row.min_reader_protocol !== undefined ? { minReaderProtocol: row.min_reader_protocol } : {}),
        ...(row.min_writer_protocol !== undefined ? { minWriterProtocol: row.min_writer_protocol } : {}),
        ...(row.transaction_mode !== undefined ? { transactionMode: row.transaction_mode } : {}),
      }));
    },

    async applyStep(step) {
      await client.query(sqlOf(step));
    },

    async recordApplied(namespace, step, appVersion, now) {
      await client.query(
        `INSERT INTO schema_migrations
           (namespace, id, checksum, from_version, to_version, app_version, applied_at, min_reader_protocol, min_writer_protocol, transaction_mode)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [namespace, step.id, step.checksum, step.fromVersion, step.toVersion, appVersion, now,
          step.minReaderProtocol ?? 1, step.minWriterProtocol ?? 1, step.transactionMode ?? "atomic"],
      );
    },
  };
}

const MIGRATION_001_INITIAL = `
CREATE TABLE IF NOT EXISTS projects (
  id integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
  workspace_id text NOT NULL,
  trigger_name text NOT NULL,
  repo_ref text NOT NULL,
  display_name text,
  created_at bigint NOT NULL,
  deleted_at bigint
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_projects_identity
  ON projects(workspace_id, trigger_name, repo_ref)
  WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS review_runs (
  id text PRIMARY KEY,
  project_id integer NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  event_id text NOT NULL,
  workspace_id text NOT NULL,
  trigger_name text,
  provider text,
  provider_model text,
  status text NOT NULL,
  attempt integer NOT NULL DEFAULT 1,
  started_at bigint,
  finished_at bigint,
  cost_usd double precision,
  tokens_in integer,
  tokens_out integer,
  error text,
  skip_reason text,
  compressed boolean,
  original_token_estimate integer,
  compressed_token_estimate integer,
  diff_file_count integer,
  changed_file_count integer,
  problem_count integer NOT NULL DEFAULT 0,
  summary_count integer NOT NULL DEFAULT 0,
  dispatch_count integer NOT NULL DEFAULT 0,
  duration_ms integer,
  target_kind text,
  target_url text,
  branch text,
  head_sha text
);

CREATE INDEX IF NOT EXISTS idx_review_runs_project
  ON review_runs(project_id);

CREATE INDEX IF NOT EXISTS idx_review_runs_started
  ON review_runs(started_at);

CREATE INDEX IF NOT EXISTS idx_review_runs_status
  ON review_runs(status);

CREATE TABLE IF NOT EXISTS code_metrics (
  id integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
  run_id text NOT NULL REFERENCES review_runs(id) ON DELETE CASCADE,
  files_changed integer NOT NULL DEFAULT 0,
  lines_added integer NOT NULL DEFAULT 0,
  lines_deleted integer NOT NULL DEFAULT 0,
  bytes_analyzed integer NOT NULL DEFAULT 0,
  files_analyzed integer NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS llm_usage (
  id integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
  run_id text NOT NULL REFERENCES review_runs(id) ON DELETE CASCADE,
  provider_id text NOT NULL,
  model_id text NOT NULL,
  request_count integer NOT NULL DEFAULT 1,
  tokens_in integer NOT NULL DEFAULT 0,
  tokens_out integer NOT NULL DEFAULT 0,
  tokens_total integer NOT NULL DEFAULT 0,
  cost_usd double precision,
  retry_count integer NOT NULL DEFAULT 0,
  fallback_count integer NOT NULL DEFAULT 0,
  failure_count integer NOT NULL DEFAULT 0,
  latency_ms integer
);

CREATE INDEX IF NOT EXISTS idx_llm_usage_provider_model
  ON llm_usage(provider_id, model_id);

CREATE TABLE IF NOT EXISTS output_events (
  id integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
  run_id text NOT NULL REFERENCES review_runs(id) ON DELETE CASCADE,
  channel_kind text NOT NULL,
  event_type text NOT NULL,
  issue_created boolean NOT NULL DEFAULT false,
  comment_created boolean NOT NULL DEFAULT false,
  "timestamp" bigint NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_output_events_timestamp
  ON output_events("timestamp");

CREATE TABLE IF NOT EXISTS daily_rollups (
  id integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
  project_id integer NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  date text NOT NULL,
  review_count integer NOT NULL DEFAULT 0,
  success_count integer NOT NULL DEFAULT 0,
  failure_count integer NOT NULL DEFAULT 0,
  skip_count integer NOT NULL DEFAULT 0,
  problem_run_count integer NOT NULL DEFAULT 0,
  problem_total integer NOT NULL DEFAULT 0,
  issue_created_count integer NOT NULL DEFAULT 0,
  files_changed integer NOT NULL DEFAULT 0,
  lines_added integer NOT NULL DEFAULT 0,
  lines_deleted integer NOT NULL DEFAULT 0,
  bytes_analyzed integer NOT NULL DEFAULT 0,
  llm_request_count integer NOT NULL DEFAULT 0,
  tokens_in integer NOT NULL DEFAULT 0,
  tokens_out integer NOT NULL DEFAULT 0,
  tokens_total integer NOT NULL DEFAULT 0,
  cost_usd double precision
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_daily_rollups_project_date
  ON daily_rollups(project_id, date);
`;

const MIGRATION_002_REFLECTION_MEMORY = `
CREATE TABLE IF NOT EXISTS reflection_memory (
  id integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
  workspace_id text NOT NULL,
  fingerprint text NOT NULL,
  content text NOT NULL,
  source_run_id text,
  created_at bigint NOT NULL,
  expires_at bigint
);

CREATE INDEX IF NOT EXISTS idx_reflection_memory_workspace
  ON reflection_memory(workspace_id);

CREATE INDEX IF NOT EXISTS idx_reflection_memory_expires
  ON reflection_memory(expires_at)
  WHERE expires_at IS NOT NULL;
`;

const MIGRATION_003_MODEL_CATALOG = `
CREATE TABLE IF NOT EXISTS model_catalog (
  catalog_id text PRIMARY KEY,
  provider_id text NOT NULL,
  model_id text NOT NULL,
  data text NOT NULL,
  source text,
  fetched_at bigint NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_model_catalog_provider_model
  ON model_catalog(provider_id, model_id);

CREATE INDEX IF NOT EXISTS idx_model_catalog_model
  ON model_catalog(model_id);

CREATE TABLE IF NOT EXISTS model_catalog_source (
  source_url text PRIMARY KEY,
  last_refreshed_at bigint NOT NULL,
  etag text
);
`;

const MIGRATION_004_REFLECTION_OCCURRENCE = `
ALTER TABLE reflection_memory ADD COLUMN occurrence_count integer NOT NULL DEFAULT 1;
`;

const MIGRATION_005_REVIEW_RUN_PROMPT_ESTIMATE = `
ALTER TABLE review_runs ADD COLUMN prompt_token_estimate integer;
`;

const MIGRATION_006_LLM_USAGE_CACHE_TOKENS = `
ALTER TABLE llm_usage ADD COLUMN cached_tokens integer NOT NULL DEFAULT 0;
ALTER TABLE llm_usage ADD COLUMN cache_creation_tokens integer NOT NULL DEFAULT 0;
ALTER TABLE daily_rollups ADD COLUMN cached_tokens integer NOT NULL DEFAULT 0;
ALTER TABLE daily_rollups ADD COLUMN cache_creation_tokens integer NOT NULL DEFAULT 0;
`;

const MIGRATION_007_WEBHOOK_EVENTS = `
CREATE TABLE IF NOT EXISTS webhook_events (
  id integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
  received_at bigint NOT NULL,
  provider text,
  event_name text,
  workspace_id text,
  trigger_name text,
  repo_ref text,
  target_kind text,
  target_url text,
  branch text,
  decision text NOT NULL,
  reason text,
  detail text
);

CREATE INDEX IF NOT EXISTS idx_webhook_events_received
  ON webhook_events(received_at);
`;

const MIGRATION_008_REVIEW_DEFERRALS = `
CREATE TABLE IF NOT EXISTS review_deferrals (
  dedup_key text PRIMARY KEY,
  workspace_id text NOT NULL,
  provider text NOT NULL,
  event_name text NOT NULL,
  review_event text NOT NULL,
  payload text,
  not_before bigint NOT NULL,
  status text NOT NULL DEFAULT 'pending',
  attempts integer NOT NULL DEFAULT 0,
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_review_deferrals_due
  ON review_deferrals(status, not_before);
`;

const MIGRATION_009_REVIEW_RUN_VCS_STAMP = `
ALTER TABLE review_runs ADD COLUMN vcs_kind text;
ALTER TABLE review_runs ADD COLUMN head_committed_at bigint;
`;

const MIGRATION_011_IM_TABLES = `
  CREATE TABLE IF NOT EXISTS im_inbox (
    id text PRIMARY KEY,
    namespace text NOT NULL,
    connection_identity text NOT NULL,
    delivery_kind text NOT NULL,
    delivery_key text NOT NULL,
    payload_digest text NOT NULL,
    digest_version integer NOT NULL DEFAULT 1,
    received_at bigint NOT NULL,
    status text NOT NULL,
    request_id text
  );
  CREATE UNIQUE INDEX idx_im_inbox_delivery ON im_inbox(namespace, connection_identity, delivery_kind, delivery_key);
  CREATE INDEX idx_im_inbox_received ON im_inbox(received_at);

  CREATE TABLE IF NOT EXISTS im_review_requests (
    request_id text PRIMARY KEY,
    run_id text NOT NULL,
    namespace text NOT NULL,
    binding_id text NOT NULL,
    connection_identity text NOT NULL,
    requested_by_type text NOT NULL,
    requested_by_id text NOT NULL,
    conversation_json text NOT NULL,
    workspace_id text NOT NULL,
    source_trigger text NOT NULL,
    repo_ref text NOT NULL,
    requested_revision text NOT NULL,
    resolved_revision text,
    base_revision text,
    config_snapshot_id text NOT NULL,
    config_file_digest text NOT NULL,
    config_version_json text NOT NULL,
    state text NOT NULL,
    attempts_by_phase_json text NOT NULL DEFAULT '{}',
    resume_phase text,
    next_attempt_at bigint,
    lease_owner text,
    lease_until bigint,
    fence integer NOT NULL DEFAULT 0,
    dispatch_seq integer NOT NULL DEFAULT 0,
    checkpoint_json text,
    error_code text,
    created_at bigint NOT NULL,
    updated_at bigint NOT NULL
  );
  CREATE INDEX idx_im_requests_due ON im_review_requests(state, next_attempt_at);
  CREATE INDEX idx_im_requests_snapshots ON im_review_requests(namespace, config_snapshot_id);

  CREATE TABLE IF NOT EXISTS im_active_targets (
    namespace text NOT NULL,
    workspace_instance text NOT NULL,
    source_identity text NOT NULL,
    revision text NOT NULL,
    request_id text NOT NULL,
    created_at bigint NOT NULL,
    PRIMARY KEY (namespace, workspace_instance, source_identity, revision)
  );

  CREATE TABLE IF NOT EXISTS im_actions (
    action_id text PRIMARY KEY,
    namespace text NOT NULL,
    connection_identity text NOT NULL,
    issued_config_version text NOT NULL,
    source_message_id text,
    source_task_id text,
    conversation_json text,
    recipient_id text,
    binding_id text NOT NULL,
    workspace_id text NOT NULL,
    source_trigger text NOT NULL,
    repo_ref text NOT NULL,
    revision text NOT NULL,
    expires_at bigint NOT NULL,
    consumed_request_id text,
    status text NOT NULL,
    created_at bigint NOT NULL,
    updated_at bigint NOT NULL
  );
  CREATE INDEX idx_im_actions_expiry ON im_actions(expires_at);

  CREATE TABLE IF NOT EXISTS im_conversations (
    namespace text NOT NULL,
    connection_identity text NOT NULL,
    conversation_kind text NOT NULL,
    conversation_id text NOT NULL DEFAULT '',
    capabilities_json text,
    discovered_at bigint NOT NULL,
    last_seen_at bigint NOT NULL,
    revoked_at bigint,
    PRIMARY KEY (namespace, connection_identity, conversation_kind, conversation_id)
  );

  CREATE TABLE IF NOT EXISTS im_reply_outbox (
    operation_id text PRIMARY KEY,
    namespace text NOT NULL,
    request_id text,
    action_id text,
    destination_identity text NOT NULL,
    operation_kind text NOT NULL,
    payload_digest text NOT NULL,
    state text NOT NULL,
    expiry bigint,
    sealed_reply_credential text,
    compact_receipt text,
    next_attempt_at bigint,
    attempts integer NOT NULL DEFAULT 0,
    lease_owner text,
    lease_until bigint,
    fence integer NOT NULL DEFAULT 0,
    created_at bigint NOT NULL,
    updated_at bigint NOT NULL
  );
  CREATE INDEX idx_im_outbox_due ON im_reply_outbox(state, next_attempt_at);

  CREATE TABLE IF NOT EXISTS im_rate_limits (
    namespace text NOT NULL,
    bucket_key text NOT NULL,
    window_start bigint NOT NULL,
    count integer NOT NULL,
    PRIMARY KEY (namespace, bucket_key, window_start)
  );
`;

export const STORE_MIGRATION_STEPS: readonly MigrationStep[] = [
  pgSqlStep("001_initial", 0, 1, MIGRATION_001_INITIAL),
  pgSqlStep("002_reflection_memory", 1, 2, MIGRATION_002_REFLECTION_MEMORY),
  pgSqlStep("003_model_catalog", 2, 3, MIGRATION_003_MODEL_CATALOG),
  pgSqlStep("004_reflection_occurrence", 3, 4, MIGRATION_004_REFLECTION_OCCURRENCE),
  pgSqlStep("005_review_run_prompt_estimate", 4, 5, MIGRATION_005_REVIEW_RUN_PROMPT_ESTIMATE),
  pgSqlStep("006_llm_usage_cache_tokens", 5, 6, MIGRATION_006_LLM_USAGE_CACHE_TOKENS),
  pgSqlStep("007_webhook_events", 6, 7, MIGRATION_007_WEBHOOK_EVENTS),
  pgSqlStep("008_review_deferrals", 7, 8, MIGRATION_008_REVIEW_DEFERRALS),
  pgSqlStep("009_review_run_vcs_stamp", 8, 9, MIGRATION_009_REVIEW_RUN_VCS_STAMP),
  pgSqlStep("010_admin_history", 9, 10, `
    ALTER TABLE review_runs ADD COLUMN history_pruned boolean NOT NULL DEFAULT false;
    CREATE INDEX idx_review_runs_history ON review_runs(started_at DESC, id DESC) WHERE history_pruned = false;
    CREATE INDEX idx_webhook_events_history ON webhook_events(received_at DESC, id DESC);
    CREATE INDEX idx_llm_usage_run ON llm_usage(run_id);
  `),
  pgSqlStep("011_im_tables", 10, 11, MIGRATION_011_IM_TABLES),
  pgSqlStep("012_review_event", 11, 12, "ALTER TABLE review_runs ADD COLUMN review_event_json TEXT;"),
  pgSqlStep("013_im_reply_payload", 12, 13, "ALTER TABLE im_reply_outbox ADD COLUMN payload_json TEXT;"),
  pgSqlStep("014_review_api_requests", 13, 14, REVIEW_API_REQUEST_SQL),
  pgSqlStep("015_review_route_decisions", 14, 15, REVIEW_ROUTE_DECISIONS_SQL),
  pgSqlStep("016_review_route_promotions", 15, 16, REVIEW_ROUTE_PROMOTIONS_SQL),
  pgSqlStep("017_review_api_execution", 16, 17, REVIEW_API_EXECUTION_SQL),
  pgSqlStep("018_review_route_inline_assessments", 17, 18, REVIEW_ROUTE_INLINE_ASSESSMENTS_SQL),
  pgSqlStep("019_review_routing_window", 18, 19, ROUTING_WINDOW_INDEX_SQL),
  pgSqlStep("020_review_search_observations", 19, 20, REVIEW_SEARCH_OBSERVATIONS_SQL),
  pgSqlStep("021_review_search_capacity", 20, 21, CAPACITY_OWNER_SCHEMA),
  pgSqlStep("022_review_metrics_publishers", 21, 22, REVIEW_METRICS_PUBLISHER_SQL),
  pgSqlStep("023_review_model_requests", 22, 23, REVIEW_MODEL_REQUESTS_SQL),
  pgSqlStep("024_review_api_session_checkpoints", 23, 24, REVIEW_API_SESSION_CHECKPOINTS_SQL),
  pgSqlStep("025_review_api_git_artifacts", 24, 25, REVIEW_API_GIT_ARTIFACTS_SQL),
  pgSqlStep("026_search_capacity_history", 25, 26, SEARCH_CAPACITY_HISTORY_SQL),
  pgSqlStep("027_search_snapshot_leases", 26, 27, SEARCH_SNAPSHOT_LEASES_SQL),
  pgSqlStep("028_review_route_shadow_jobs", 27, 28, REVIEW_ROUTE_SHADOW_JOBS_SQL),
  pgSqlStep("029_review_long_tasks", 28, 29, REVIEW_LONG_TASKS_SQL),
  pgSqlStep("030_agent_orchestration", 29, 30, AGENT_ORCHESTRATION_SQL),
  pgSqlStep("031_agent_improvement", 30, 31, AGENT_IMPROVEMENT_SQL),
  pgSqlStep("032_agent_improvement_index", 31, 32, PG_AGENT_IMPROVEMENT_INDEX_SQL),
  pgSqlStep("033_agent_orchestration_window", 32, 33, PLANNING_WINDOW_INDEX_SQL),
  pgSqlStep("034_review_metric_rollups", 33, 34, reviewMetricRollupSql("postgres")),
  pgSqlStep("035_review_feedback", 34, 35, REVIEW_FEEDBACK_SQL),
  pgSqlStep("036_im_feedback", 35, 36, IM_FEEDBACK_SQL),
  pgSqlStep("037_candidate_shadow", 36, 37, CANDIDATE_SHADOW_SQL),
  pgSqlStep("038_feedback_analysis", 37, 38, FEEDBACK_ANALYSIS_SQL),
  pgSqlStep("039_specialist_shadow", 38, 39, SPECIALIST_SHADOW_SQL),
  pgSqlStep("040_feedback_occurrences", 39, 40, FEEDBACK_OCCURRENCES_SQL),
  pgSqlStep("041_review_quality", 40, 41, REVIEW_QUALITY_SQL),
  pgSqlStep("042_review_publications", 41, 42, REVIEW_PUBLICATIONS_SQL),
  pgSqlStep("043_im_message_revisions", 42, 43, IM_MESSAGE_REVISIONS_SQL),
  pgSqlStep("044_im_feedback_receipts", 43, 44, IM_FEEDBACK_RECEIPTS_SQL),
  pgSqlStep("045_review_issue_closures", 44, 45, ISSUE_CLOSURE_SQL),
  pgSqlStep("046_review_run_audits", 45, 46, RUN_AUDITS_SQL),
  pgSqlStep("047_specialist_assignments", 46, 47, SPECIALIST_ASSIGNMENTS_SQL),
  pgSqlStep("048_search_delivery", 47, 48, SEARCH_DELIVERY_SQL),
  pgSqlStep("049_search_expiry", 48, 49, SEARCH_EXPIRY_SQL),
  pgSqlStep("050_blind_audit", 49, 50, BLIND_AUDIT_SQL),
];

export const STORE_MIGRATION_PLAN: NamespaceMigrationPlan = {
  namespace: STORE_MIGRATION_NAMESPACE,
  targetVersion: 50,
  steps: STORE_MIGRATION_STEPS,
};

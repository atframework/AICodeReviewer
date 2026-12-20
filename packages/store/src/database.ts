import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

import type BetterSqlite3 from "better-sqlite3";
import Database from "better-sqlite3";
import { drizzle as drizzleSqlite, type BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import { drizzle as drizzlePg, type NodePgDatabase } from "drizzle-orm/node-postgres";
import pg from "pg";

import { ConfigError, MigrationRunner } from "@aicr/core";

import * as schema from "./schema.js";
import * as pgSchema from "./schema.pg.js";
import { createPgMigrationStore, STORE_MIGRATION_LOCK_KEY, STORE_MIGRATION_PLAN } from "./pg-migrations.js";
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
import { AGENT_IMPROVEMENT_SQL, AGENT_ORCHESTRATION_SQL, SQLITE_AGENT_IMPROVEMENT_INDEX_SQL } from "./agent-orchestration.js";
import { CAPACITY_OWNER_SCHEMA, SEARCH_EXPIRY_SQL } from "./search-capacity.js";

export interface SqliteStoreDb {
  readonly kind: "sqlite";
  readonly db: BetterSQLite3Database<typeof schema>;
  readonly sqlite: BetterSqlite3.Database;
}

export interface PgStoreDb {
  readonly kind: "postgres";
  readonly db: NodePgDatabase<typeof pgSchema>;
  readonly pool: pg.Pool;
}

/**
 * Dual-backend store handle. Every consumer function dispatches on `kind`:
 * the sqlite branch keeps the historical synchronous better-sqlite3 behavior
 * under an async wrapper, the postgres branch runs equivalent drizzle
 * node-postgres queries against the pool.
 */
export type StoreDb = SqliteStoreDb | PgStoreDb;

export type StoreDbConfig =
  | { readonly kind: "sqlite"; readonly path: string; readonly migrationMode?: "auto" | "verify" }
  | {
      readonly kind: "postgres";
      readonly url: string;
      /** Database schema to create/search; defaults to the connection default. */
      readonly schema?: string;
      /** Pool size; small by default, the store is dashboard-grade traffic. */
      readonly poolSize?: number;
      readonly migrationMode?: "auto" | "verify";
    };

export function createStoreDb(dbPath: string): SqliteStoreDb;
export function createStoreDb(config: { readonly kind: "sqlite"; readonly path: string; readonly migrationMode?: "auto" | "verify" }): SqliteStoreDb;
export function createStoreDb(config: {
  readonly kind: "postgres";
  readonly url: string;
  readonly schema?: string;
  readonly poolSize?: number;
  readonly migrationMode?: "auto" | "verify";
}): Promise<PgStoreDb>;
export function createStoreDb(config: string | StoreDbConfig): SqliteStoreDb | Promise<PgStoreDb> {
  if (typeof config === "string" || config.kind === "sqlite") {
    return createSqliteStoreDb(typeof config === "string" ? config : config.path, typeof config === "string" ? "auto" : config.migrationMode);
  }
  return createPostgresStoreDb(config);
}

export async function closeStoreDb(store: StoreDb): Promise<void> {
  if (store.kind === "postgres") {
    await store.pool.end();
    return;
  }
  store.sqlite.close();
}

function createSqliteStoreDb(dbPath: string, migrationMode: "auto" | "verify" = "auto"): SqliteStoreDb {
  if (migrationMode === "verify") {
    if (!existsSync(dbPath)) throw new ConfigError("migration_failed", "Store database does not exist; apply migrations before verify startup.");
    const probe = new Database(dbPath, { readonly: true });
    try { verifySqliteStoreMigrations(probe); } finally { probe.close(); }
  }
  const dir = dirname(dbPath);
  mkdirSync(dir, { recursive: true });

  const sqlite = new Database(dbPath);

  try {
    readSqliteStoreMigrationPrefix(sqlite);
    sqlite.pragma("journal_mode = WAL");
    sqlite.pragma("foreign_keys = ON");
    sqlite.pragma("busy_timeout = 5000");
    sqlite.pragma("synchronous = NORMAL");
    if (migrationMode === "auto") runMigrations(sqlite);
  } catch (error) {
    sqlite.close();
    throw error;
  }

  return { kind: "sqlite", db: drizzleSqlite(sqlite, { schema }), sqlite };
}

const PG_SCHEMA_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

async function createPostgresStoreDb(config: {
  readonly url: string;
  readonly schema?: string;
  readonly poolSize?: number;
  readonly migrationMode?: "auto" | "verify";
}): Promise<PgStoreDb> {
  if (config.schema !== undefined && !PG_SCHEMA_NAME_PATTERN.test(config.schema)) {
    throw new ConfigError(
      "store_unavailable",
      `Invalid PostgreSQL schema name "${config.schema}"; expected a plain identifier.`,
    );
  }

  const pool = new pg.Pool({
    connectionString: config.url,
    max: config.poolSize ?? 4,
    // Bounded connect: the pg default waits for the OS TCP timeout, which
    // far exceeds the repository's 5s discipline (see CLI migrate).
    connectionTimeoutMillis: 5000,
    // Startup option so every pooled client resolves unqualified names into
    // the configured schema (test isolation and non-public deployments).
    ...(config.schema !== undefined ? { options: `-c search_path="${config.schema}"` } : {}),
  });
  // pg-pool purges a dead idle client and then re-emits its socket error on
  // the pool (pg-pool makeIdleListener); an 'error' event without a listener
  // is an uncaught exception, so a real backend outage would kill the whole
  // process instead of surfacing bounded store_unavailable failures. The
  // client is already removed when this fires — there is nothing to do.
  pool.on("error", () => { /* idle client already purged by pg-pool */ });
  try {
    const client = await pool.connect();
    try {
      // Session-level lock covers schema creation plus the whole migration
      // batch: CREATE SCHEMA IF NOT EXISTS races two fresh databases on
      // pg_namespace, and only one process may own the upgrade (M04).
      await client.query("SET lock_timeout = '5s'");
      await client.query(`SELECT pg_advisory_lock(${STORE_MIGRATION_LOCK_KEY})`);
      try {
        if (config.schema !== undefined && config.migrationMode !== "verify") {
          await client.query(`CREATE SCHEMA IF NOT EXISTS "${config.schema}"`);
        }
        const runner = new MigrationRunner(createPgMigrationStore(client), [STORE_MIGRATION_PLAN]);
        if (config.migrationMode === "verify") {
          const check = await runner.check();
          if (check.needsMigration.length > 0) throw new ConfigError("migration_failed", "Store schema is behind this program; apply migrations before verify startup.");
        } else {
          await runner.apply();
        }
      } finally {
        await client.query(`SELECT pg_advisory_unlock(${STORE_MIGRATION_LOCK_KEY})`).catch(() => {});
        await client.query("RESET lock_timeout");
      }
    } finally {
      client.release();
    }
  } catch (error) {
    await pool.end().catch(() => {});
    if (error instanceof ConfigError) {
      throw error;
    }
    throw new ConfigError(
      "store_unavailable",
      `PostgreSQL store unavailable: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  return { kind: "postgres", db: drizzlePg(pool, { schema: pgSchema }), pool };
}

function runMigrations(sqlite: Database.Database): void {
  sqlite.transaction(() => {
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS _migrations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL UNIQUE,
        applied_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
      );
    `);
    const applied = readSqliteStoreMigrationPrefix(sqlite);
    for (const migration of STORE_SQLITE_MIGRATIONS) {
      if (applied.has(migration.name)) continue;
      sqlite.exec(migration.sql);
      sqlite.prepare("INSERT INTO _migrations (name) VALUES (?)").run(migration.name);
    }
  }).immediate();
}

/** The historical name-only ledger must still be a known contiguous prefix. */
function readSqliteStoreMigrationPrefix(sqlite: Database.Database): Set<string> {
  const exists = sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = '_migrations'").get();
  const names = exists ? (sqlite.prepare("SELECT name FROM _migrations ORDER BY name").all() as { name: string }[]).map((row) => row.name) : [];
  const known = STORE_SQLITE_MIGRATIONS.map((step) => step.name);
  if (names.some((name, index) => name !== known[index])) throw new ConfigError("schema_version_unsupported", "Store migration ledger is unknown or not a contiguous prefix.");
  return new Set(names);
}

export function verifySqliteStoreMigrations(sqlite: Database.Database): void {
  if (readSqliteStoreMigrationPrefix(sqlite).size !== STORE_SQLITE_MIGRATIONS.length) throw new ConfigError("migration_failed", "Store schema is behind this program; apply migrations before verify startup.");
}

/**
 * Append-only sqlite store migrations. Historical steps (001–006) are frozen:
 * their DDL text is the M02 fixture baseline — never edit a shipped step,
 * only append. Verified byte-identical against the pre-007 commit.
 */
export const STORE_SQLITE_MIGRATIONS = [
  {
    name: "001_initial",
    sql: `
      CREATE TABLE IF NOT EXISTS projects (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        workspace_id TEXT NOT NULL,
        trigger_name TEXT NOT NULL,
        repo_ref TEXT NOT NULL,
        display_name TEXT,
        created_at INTEGER NOT NULL,
        deleted_at INTEGER
      );

      CREATE UNIQUE INDEX IF NOT EXISTS idx_projects_identity
        ON projects(workspace_id, trigger_name, repo_ref)
        WHERE deleted_at IS NULL;

      CREATE TABLE IF NOT EXISTS review_runs (
        id TEXT PRIMARY KEY,
        project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        event_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        trigger_name TEXT,
        provider TEXT,
        provider_model TEXT,
        status TEXT NOT NULL,
        attempt INTEGER NOT NULL DEFAULT 1,
        started_at INTEGER,
        finished_at INTEGER,
        cost_usd REAL,
        tokens_in INTEGER,
        tokens_out INTEGER,
        error TEXT,
        skip_reason TEXT,
        compressed INTEGER,
        original_token_estimate INTEGER,
        compressed_token_estimate INTEGER,
        diff_file_count INTEGER,
        changed_file_count INTEGER,
        problem_count INTEGER NOT NULL DEFAULT 0,
        summary_count INTEGER NOT NULL DEFAULT 0,
        dispatch_count INTEGER NOT NULL DEFAULT 0,
        duration_ms INTEGER,
        target_kind TEXT,
        target_url TEXT,
        branch TEXT,
        head_sha TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_review_runs_project
        ON review_runs(project_id);

      CREATE INDEX IF NOT EXISTS idx_review_runs_started
        ON review_runs(started_at);

      CREATE INDEX IF NOT EXISTS idx_review_runs_status
        ON review_runs(status);

      CREATE TABLE IF NOT EXISTS code_metrics (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL REFERENCES review_runs(id) ON DELETE CASCADE,
        files_changed INTEGER NOT NULL DEFAULT 0,
        lines_added INTEGER NOT NULL DEFAULT 0,
        lines_deleted INTEGER NOT NULL DEFAULT 0,
        bytes_analyzed INTEGER NOT NULL DEFAULT 0,
        files_analyzed INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS llm_usage (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL REFERENCES review_runs(id) ON DELETE CASCADE,
        provider_id TEXT NOT NULL,
        model_id TEXT NOT NULL,
        request_count INTEGER NOT NULL DEFAULT 1,
        tokens_in INTEGER NOT NULL DEFAULT 0,
        tokens_out INTEGER NOT NULL DEFAULT 0,
        tokens_total INTEGER NOT NULL DEFAULT 0,
        cost_usd REAL,
        retry_count INTEGER NOT NULL DEFAULT 0,
        fallback_count INTEGER NOT NULL DEFAULT 0,
        failure_count INTEGER NOT NULL DEFAULT 0,
        latency_ms INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_llm_usage_provider_model
        ON llm_usage(provider_id, model_id);

      CREATE TABLE IF NOT EXISTS output_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL REFERENCES review_runs(id) ON DELETE CASCADE,
        channel_kind TEXT NOT NULL,
        event_type TEXT NOT NULL,
        issue_created INTEGER NOT NULL DEFAULT 0,
        comment_created INTEGER NOT NULL DEFAULT 0,
        timestamp INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_output_events_timestamp
        ON output_events(timestamp);

      CREATE TABLE IF NOT EXISTS daily_rollups (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        date TEXT NOT NULL,
        review_count INTEGER NOT NULL DEFAULT 0,
        success_count INTEGER NOT NULL DEFAULT 0,
        failure_count INTEGER NOT NULL DEFAULT 0,
        skip_count INTEGER NOT NULL DEFAULT 0,
        problem_run_count INTEGER NOT NULL DEFAULT 0,
        problem_total INTEGER NOT NULL DEFAULT 0,
        issue_created_count INTEGER NOT NULL DEFAULT 0,
        files_changed INTEGER NOT NULL DEFAULT 0,
        lines_added INTEGER NOT NULL DEFAULT 0,
        lines_deleted INTEGER NOT NULL DEFAULT 0,
        bytes_analyzed INTEGER NOT NULL DEFAULT 0,
        llm_request_count INTEGER NOT NULL DEFAULT 0,
        tokens_in INTEGER NOT NULL DEFAULT 0,
        tokens_out INTEGER NOT NULL DEFAULT 0,
        tokens_total INTEGER NOT NULL DEFAULT 0,
        cost_usd REAL
      );

      CREATE UNIQUE INDEX IF NOT EXISTS idx_daily_rollups_project_date
        ON daily_rollups(project_id, date);
    `,
  },
  {
    name: "002_reflection_memory",
    sql: `
      CREATE TABLE IF NOT EXISTS reflection_memory (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        workspace_id TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        content TEXT NOT NULL,
        source_run_id TEXT,
        created_at INTEGER NOT NULL,
        expires_at INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_reflection_memory_workspace
        ON reflection_memory(workspace_id);

      CREATE INDEX IF NOT EXISTS idx_reflection_memory_expires
        ON reflection_memory(expires_at)
        WHERE expires_at IS NOT NULL;
    `,
  },
  {
    name: "003_model_catalog",
    sql: `
      CREATE TABLE IF NOT EXISTS model_catalog (
        catalog_id TEXT PRIMARY KEY,
        provider_id TEXT NOT NULL,
        model_id TEXT NOT NULL,
        data TEXT NOT NULL,
        source TEXT,
        fetched_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_model_catalog_provider_model
        ON model_catalog(provider_id, model_id);

      CREATE INDEX IF NOT EXISTS idx_model_catalog_model
        ON model_catalog(model_id);

      CREATE TABLE IF NOT EXISTS model_catalog_source (
        source_url TEXT PRIMARY KEY,
        last_refreshed_at INTEGER NOT NULL,
        etag TEXT
      );
    `,
  },
  {
    name: "004_reflection_occurrence",
    sql: `
      ALTER TABLE reflection_memory ADD COLUMN occurrence_count INTEGER NOT NULL DEFAULT 1;
    `,
  },
  {
    // Persist the local prompt token estimate per run so the dashboard can surface it
    // alongside real LLM usage. Real provider-reported usage lives in llm_usage; this column
    // is the fallback signal shown when agent runs cannot report real tokens.
    name: "005_review_run_prompt_estimate",
    sql: `
      ALTER TABLE review_runs ADD COLUMN prompt_token_estimate INTEGER;
    `,
  },
  {
    // Provider-reported prompt cache split. cached_tokens = cache-hit input tokens,
    // cache_creation_tokens = cache-write input tokens (Anthropic cache creation, kilo
    // cache.write); both are already included in tokens_in, so non-cached input =
    // tokens_in - cached_tokens - cache_creation_tokens and the dashboard hit rate is
    // cached_tokens / tokens_in. daily_rollups gets the same columns so the pre-aggregated
    // cache stays a faithful rollup of the raw signal.
    name: "006_llm_usage_cache_tokens",
    sql: `
      ALTER TABLE llm_usage ADD COLUMN cached_tokens INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE llm_usage ADD COLUMN cache_creation_tokens INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE daily_rollups ADD COLUMN cached_tokens INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE daily_rollups ADD COLUMN cache_creation_tokens INTEGER NOT NULL DEFAULT 0;
    `,
  },
  {
    // Append-only log of received webhook/trigger events with the receipt-time
    // decision (executed/deferred/queued/duplicate/deduplicated/ignored/rejected).
    // Not part of daily rollups; retention is capped by pruneWebhookEvents.
    name: "007_webhook_events",
    sql: `
      CREATE TABLE IF NOT EXISTS webhook_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        received_at INTEGER NOT NULL,
        provider TEXT,
        event_name TEXT,
        workspace_id TEXT,
        trigger_name TEXT,
        repo_ref TEXT,
        target_kind TEXT,
        target_url TEXT,
        branch TEXT,
        decision TEXT NOT NULL,
        reason TEXT,
        detail TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_webhook_events_received
        ON webhook_events(received_at);
    `,
  },
  {
    // Execution-window deferrals for the async trigger path (PR/MR, issue,
    // comment flows). One row per dedup target; the latest event replaces the
    // stored envelope while `not_before` never moves earlier. `claimed` rows
    // are reset to `pending` on startup so a restart cannot strand a deferral.
    name: "008_review_deferrals",
    sql: `
      CREATE TABLE IF NOT EXISTS review_deferrals (
        dedup_key TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        event_name TEXT NOT NULL,
        review_event TEXT NOT NULL,
        payload TEXT,
        not_before INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_review_deferrals_due
        ON review_deferrals(status, not_before);
    `,
  },
  {
    // VCS stamp of the analyzed head revision for the dashboard Recent Runs /
    // Recent Activity panels: the VCS family (git/svn/p4, drives revision
    // formatting) and the head commit time resolved best-effort at run time
    // (null when the adapter could not read it). Both are display-only and
    // never feed rollups.
    name: "009_review_run_vcs_stamp",
    sql: `
      ALTER TABLE review_runs ADD COLUMN vcs_kind TEXT;
      ALTER TABLE review_runs ADD COLUMN head_committed_at INTEGER;
    `,
  },
  {
    name: "010_admin_history",
    sql: `
      ALTER TABLE review_runs ADD COLUMN history_pruned INTEGER NOT NULL DEFAULT 0;
      CREATE INDEX idx_review_runs_history ON review_runs(started_at DESC, id DESC) WHERE history_pruned = 0;
      CREATE INDEX idx_webhook_events_history ON webhook_events(received_at DESC, id DESC);
      CREATE INDEX idx_llm_usage_run ON llm_usage(run_id);
    `,
  },
  {
    name: "011_im_tables",
    sql: `
      CREATE TABLE IF NOT EXISTS im_inbox (
        id TEXT PRIMARY KEY,
        namespace TEXT NOT NULL,
        connection_identity TEXT NOT NULL,
        delivery_kind TEXT NOT NULL,
        delivery_key TEXT NOT NULL,
        payload_digest TEXT NOT NULL,
        digest_version INTEGER NOT NULL DEFAULT 1,
        received_at INTEGER NOT NULL,
        status TEXT NOT NULL,
        request_id TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_im_inbox_delivery
        ON im_inbox(namespace, connection_identity, delivery_kind, delivery_key);
      CREATE INDEX IF NOT EXISTS idx_im_inbox_received ON im_inbox(received_at);

      CREATE TABLE IF NOT EXISTS im_review_requests (
        request_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        namespace TEXT NOT NULL,
        binding_id TEXT NOT NULL,
        connection_identity TEXT NOT NULL,
        requested_by_type TEXT NOT NULL,
        requested_by_id TEXT NOT NULL,
        conversation_json TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        source_trigger TEXT NOT NULL,
        repo_ref TEXT NOT NULL,
        requested_revision TEXT NOT NULL,
        resolved_revision TEXT,
        base_revision TEXT,
        config_snapshot_id TEXT NOT NULL,
        config_file_digest TEXT NOT NULL,
        config_version_json TEXT NOT NULL,
        state TEXT NOT NULL,
        attempts_by_phase_json TEXT NOT NULL DEFAULT '{}',
        resume_phase TEXT,
        next_attempt_at INTEGER,
        lease_owner TEXT,
        lease_until INTEGER,
        fence INTEGER NOT NULL DEFAULT 0,
        dispatch_seq INTEGER NOT NULL DEFAULT 0,
        checkpoint_json TEXT,
        error_code TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_im_requests_due ON im_review_requests(state, next_attempt_at);
      CREATE INDEX IF NOT EXISTS idx_im_requests_snapshots ON im_review_requests(namespace, config_snapshot_id);

      CREATE TABLE IF NOT EXISTS im_active_targets (
        namespace TEXT NOT NULL,
        workspace_instance TEXT NOT NULL,
        source_identity TEXT NOT NULL,
        revision TEXT NOT NULL,
        request_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (namespace, workspace_instance, source_identity, revision)
      );

      CREATE TABLE IF NOT EXISTS im_actions (
        action_id TEXT PRIMARY KEY,
        namespace TEXT NOT NULL,
        connection_identity TEXT NOT NULL,
        issued_config_version TEXT NOT NULL,
        source_message_id TEXT,
        source_task_id TEXT,
        conversation_json TEXT,
        recipient_id TEXT,
        binding_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        source_trigger TEXT NOT NULL,
        repo_ref TEXT NOT NULL,
        revision TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        consumed_request_id TEXT,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_im_actions_expiry ON im_actions(expires_at);

      CREATE TABLE IF NOT EXISTS im_conversations (
        namespace TEXT NOT NULL,
        connection_identity TEXT NOT NULL,
        conversation_kind TEXT NOT NULL,
        conversation_id TEXT NOT NULL DEFAULT '',
        capabilities_json TEXT,
        discovered_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        revoked_at INTEGER,
        PRIMARY KEY (namespace, connection_identity, conversation_kind, conversation_id)
      );

      CREATE TABLE IF NOT EXISTS im_reply_outbox (
        operation_id TEXT PRIMARY KEY,
        namespace TEXT NOT NULL,
        request_id TEXT,
        action_id TEXT,
        destination_identity TEXT NOT NULL,
        operation_kind TEXT NOT NULL,
        payload_digest TEXT NOT NULL,
        state TEXT NOT NULL,
        expiry INTEGER,
        sealed_reply_credential TEXT,
        compact_receipt TEXT,
        next_attempt_at INTEGER,
        attempts INTEGER NOT NULL DEFAULT 0,
        lease_owner TEXT,
        lease_until INTEGER,
        fence INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_im_outbox_due ON im_reply_outbox(state, next_attempt_at);

      CREATE TABLE IF NOT EXISTS im_rate_limits (
        namespace TEXT NOT NULL,
        bucket_key TEXT NOT NULL,
        window_start INTEGER NOT NULL,
        count INTEGER NOT NULL,
        PRIMARY KEY (namespace, bucket_key, window_start)
      );
    `,
  },
  {
    name: "012_review_event",
    sql: "ALTER TABLE review_runs ADD COLUMN review_event_json TEXT;",
  },
  { name: "013_im_reply_payload", sql: "ALTER TABLE im_reply_outbox ADD COLUMN payload_json TEXT;" },
  { name: "014_review_api_requests", sql: REVIEW_API_REQUEST_SQL },
  { name: "015_review_route_decisions", sql: REVIEW_ROUTE_DECISIONS_SQL },
  { name: "016_review_route_promotions", sql: REVIEW_ROUTE_PROMOTIONS_SQL },
  { name: "017_review_api_execution", sql: REVIEW_API_EXECUTION_SQL },
  { name: "018_review_route_inline_assessments", sql: REVIEW_ROUTE_INLINE_ASSESSMENTS_SQL },
  { name: "019_review_routing_window", sql: ROUTING_WINDOW_INDEX_SQL },
  { name: "020_review_search_observations", sql: REVIEW_SEARCH_OBSERVATIONS_SQL },
  { name: "021_review_search_capacity", sql: CAPACITY_OWNER_SCHEMA },
  { name: "022_review_metrics_publishers", sql: REVIEW_METRICS_PUBLISHER_SQL },
  { name: "023_review_model_requests", sql: REVIEW_MODEL_REQUESTS_SQL },
  { name: "024_review_api_session_checkpoints", sql: REVIEW_API_SESSION_CHECKPOINTS_SQL },
  { name: "025_review_api_git_artifacts", sql: REVIEW_API_GIT_ARTIFACTS_SQL },
  { name: "026_search_capacity_history", sql: SEARCH_CAPACITY_HISTORY_SQL },
  { name: "027_search_snapshot_leases", sql: SEARCH_SNAPSHOT_LEASES_SQL },
  { name: "028_review_route_shadow_jobs", sql: REVIEW_ROUTE_SHADOW_JOBS_SQL },
  { name: "029_review_long_tasks", sql: REVIEW_LONG_TASKS_SQL },
  { name: "030_agent_orchestration", sql: AGENT_ORCHESTRATION_SQL },
  { name: "031_agent_improvement", sql: AGENT_IMPROVEMENT_SQL },
  { name: "032_agent_improvement_index", sql: SQLITE_AGENT_IMPROVEMENT_INDEX_SQL },
  { name: "033_agent_orchestration_window", sql: PLANNING_WINDOW_INDEX_SQL },
  { name: "034_review_metric_rollups", sql: reviewMetricRollupSql("sqlite") },
  { name: "035_review_feedback", sql: REVIEW_FEEDBACK_SQL },
  { name: "036_im_feedback", sql: IM_FEEDBACK_SQL },
  { name: "037_candidate_shadow", sql: CANDIDATE_SHADOW_SQL },
  { name: "038_feedback_analysis", sql: FEEDBACK_ANALYSIS_SQL },
  { name: "039_specialist_shadow", sql: SPECIALIST_SHADOW_SQL },
  { name: "040_feedback_occurrences", sql: FEEDBACK_OCCURRENCES_SQL },
  { name: "041_review_quality", sql: REVIEW_QUALITY_SQL },
  { name: "042_review_publications", sql: REVIEW_PUBLICATIONS_SQL },
  { name: "043_im_message_revisions", sql: IM_MESSAGE_REVISIONS_SQL },
  { name: "044_im_feedback_receipts", sql: IM_FEEDBACK_RECEIPTS_SQL },
  { name: "045_review_issue_closures", sql: ISSUE_CLOSURE_SQL },
  { name: "046_review_run_audits", sql: RUN_AUDITS_SQL },
  { name: "047_specialist_assignments", sql: SPECIALIST_ASSIGNMENTS_SQL },
  { name: "048_search_delivery", sql: SEARCH_DELIVERY_SQL },
  { name: "049_search_expiry", sql: SEARCH_EXPIRY_SQL },
  { name: "050_blind_audit", sql: BLIND_AUDIT_SQL },
];

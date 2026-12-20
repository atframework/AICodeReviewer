import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { resolve, join } from "node:path";
import Database from "better-sqlite3";
import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { createPgConfigStore, createSqliteConfigStore, MigrationRunner } from "@aicr/core";
import { createAgentOrchestrationStore } from "../src/agent-orchestration.js";
import { closeStoreDb, createStoreDb, STORE_SQLITE_MIGRATIONS } from "../src/database.js";
import { createPgMigrationStore, STORE_MIGRATION_PLAN } from "../src/pg-migrations.js";
import { createReviewFeedbackStore } from "../src/review-feedback.js";

const root = resolve("build/tmp/p2p3-migration-tests");
mkdirSync(root, { recursive: true });
const directory = mkdtempSync(join(root, "case-"));
afterAll(() => rmSync(directory, { recursive: true, force: true }));

// Generated from the compiled v31 plan at e5be870, independently of today's DDL.
const releasedPgChecksums = readFileSync(new URL("fixtures/postgres-store-v31.checksums", import.meta.url), "utf8").trim().split(/\r?\n/u);
const pgV31 = { ...STORE_MIGRATION_PLAN, targetVersion: 31, steps: STORE_MIGRATION_PLAN.steps.slice(0, 31) };
const formatChecksum = ({ id, checksum }: { id: string; checksum: string }) => `${id} ${checksum}`;

it("preserves every released PostgreSQL store checksum through version 31", () => {
  expect(pgV31.steps.map(formatChecksum)).toEqual(releasedPgChecksums);
});

describe("verify startup is read-only before accepting the database", () => {
  it("does not create a missing SQLite database or directory", async () => {
    const path = join(directory, "absent", "data.sqlite");
    expect(() => createStoreDb({ kind: "sqlite", path, migrationMode: "verify" })).toThrow();
    await expect(createSqliteConfigStore({ path, migrationMode: "verify" })).rejects.toThrow();
    expect(existsSync(join(directory, "absent"))).toBe(false);
  });
  it("does not alter an existing legacy SQLite file when migrations are pending", async () => {
    const path = join(directory, "legacy.sqlite");
    const db = new Database(path);
    db.exec("CREATE TABLE sentinel (value TEXT); INSERT INTO sentinel VALUES ('keep');");
    db.close();
    const before = readFileSync(path);
    expect(() => createStoreDb({ kind: "sqlite", path, migrationMode: "verify" })).toThrow();
    await expect(createSqliteConfigStore({ path, migrationMode: "verify" })).rejects.toThrow();
    expect(readFileSync(path)).toEqual(before);
  });
  it.each(["DELETE FROM _migrations WHERE name = '002_reflection_memory'", "INSERT INTO _migrations (name) VALUES ('999_future')"])("rejects a non-prefix business ledger: %s", async (corrupt) => {
    const path = join(directory, `${randomUUID()}.sqlite`);
    const store = createStoreDb(path);
    // Use the actual second id so the fixture stays tied to the shipped ledger.
    if (corrupt.startsWith("DELETE")) store.sqlite.exec("DELETE FROM _migrations WHERE id = 2");
    else store.sqlite.exec(corrupt);
    await closeStoreDb(store);
    expect(() => createStoreDb({ kind: "sqlite", path, migrationMode: "auto" })).toThrow(/ledger/u);
  });
  it("accepts an upgraded SQLite database in verify mode", async () => {
    const path = join(directory, "ready.sqlite");
    await closeStoreDb(createStoreDb(path));
    const store = createStoreDb({ kind: "sqlite", path, migrationMode: "verify" });
    expect(store.sqlite.prepare("SELECT name FROM _migrations ORDER BY name").all())
      .toEqual(STORE_SQLITE_MIGRATIONS.map(step => ({ name: step.name })));
    await closeStoreDb(store);
  });

  it("preserves v41 receipt and pair history without inferring publication labels", async () => {
    const path = join(directory, "before-publications.sqlite");
    const legacy = new Database(path);
    legacy.exec("CREATE TABLE _migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, applied_at INTEGER DEFAULT 0);");
    for (const step of STORE_SQLITE_MIGRATIONS.slice(0, 41)) {
      legacy.exec(step.sql);
      legacy.prepare("INSERT INTO _migrations (name) VALUES (?)").run(step.name);
    }
    const entry = { reference: "F-1234567890123456", findingId: "1".repeat(64), fingerprint: "2".repeat(64) };
    legacy.prepare(`INSERT INTO review_feedback_reports
      (namespace,scope,version,entries_json,remote_id,recorded_at,pull_number,run_id,occurrences_json)
      VALUES ('ns','scope','v',?,'77',1,3,'run','{')`).run(JSON.stringify([entry]));
    legacy.exec(`INSERT INTO review_feedback_references VALUES ('ns','project','F-1234567890123456','scope','v');
      INSERT INTO review_quality_pairs VALUES ('ns','scope','pair',1,'op','actor','same',1);`);
    legacy.close();
    expect(() => createStoreDb({ kind: "sqlite", path, migrationMode: "verify" })).toThrow();
    const db = createStoreDb(path);
    try {
      const store = createReviewFeedbackStore(db, "ns");
      expect(await store.pair("scope", "pair")).toEqual({ revision: 1, verdict: "same" });
      expect(await store.publications(["v"])).toEqual([]);
      expect((await store.qualityReports("project", "ws", 0)).reports).toMatchObject([
        { snapshot: undefined, entries: [entry] },
      ]);
      expect(await store.occurrences("scope", "v")).toBeUndefined();
    } finally { await closeStoreDb(db); }
  });

  it("upgrades the pre-orchestration production SQLite schema and retains review history", async () => {
    const path = join(directory, "before-orchestration.sqlite");
    const legacy = new Database(path);
    legacy.exec("CREATE TABLE _migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, applied_at TEXT DEFAULT (datetime('now')));");
    for (const step of STORE_SQLITE_MIGRATIONS.slice(0, 13)) {
      legacy.exec(step.sql);
      legacy.prepare("INSERT INTO _migrations (name) VALUES (?)").run(step.name);
    }
    legacy.exec(`INSERT INTO projects (id, workspace_id, trigger_name, repo_ref, created_at) VALUES (1, 'ws', 'git', 'org/repo', 0);
      INSERT INTO review_runs (id, project_id, event_id, workspace_id, status, head_sha) VALUES ('legacy-run', 1, 'event', 'ws', 'reviewed', 'fixed');`);
    legacy.close();

    await closeStoreDb(createStoreDb(path));
    const upgraded = createStoreDb({ kind: "sqlite", path, migrationMode: "verify" });
    try {
      expect(upgraded.sqlite.prepare("SELECT status, head_sha FROM review_runs WHERE id = 'legacy-run'").get())
        .toEqual({ status: "reviewed", head_sha: "fixed" });
      expect(upgraded.sqlite.prepare("SELECT count(*) AS count FROM agent_orchestration_runs").get()).toEqual({ count: 0 });
      expect(upgraded.sqlite.prepare("PRAGMA table_info(review_model_requests)").all())
        .toContainEqual(expect.objectContaining({ name: "attempt_json" }));
    } finally { await closeStoreDb(upgraded); }
  });
});

describe.skipIf(!process.env.AICR_PG_TEST_URL)("PostgreSQL migration review", () => {
  it("upgrades a v31 PostgreSQL store to the indexed knowledge and planning schema", async () => {
    const url = process.env.AICR_PG_TEST_URL!;
    const schema = `knowledge_v31_${randomUUID().replaceAll("-", "")}`;
    const pool = new pg.Pool({ connectionString: url, max: 1, options: `-c search_path=${schema}` });
    const namespace = "fixture";
    const library = { edition: 1, cards: [{ id: "finding", code: "plan_not_submitted", count: 2, analysis: "Compare receipts." }],
      withdrawn: ["removed"], overflow: 0 };
    const readLedger = async () => (await pool.query<{ id: string; checksum: string; applied_at: string }>(
      "SELECT id, checksum, applied_at FROM schema_migrations WHERE namespace = 'store' ORDER BY to_version")).rows;
    try {
      await pool.query(`CREATE SCHEMA ${schema}`);
      const client = await pool.connect();
      try {
        await new MigrationRunner(createPgMigrationStore(client), [pgV31]).apply();
      } finally {
        client.release();
      }
      const released = await readLedger();
      expect(released.map(formatChecksum)).toEqual(releasedPgChecksums);
      await pool.query("INSERT INTO agent_improvement_libraries (namespace, library_id, edition, payload_json) VALUES ($1, $2, $3, $4)",
        [namespace, "project", library.edition, JSON.stringify(library)]);
      const upgraded = await createStoreDb({ kind: "postgres", url, schema });
      try {
        const ledger = await readLedger();
        expect(ledger.slice(0, 31)).toEqual(released);
        expect(ledger.slice(31).map(row => row.id)).toEqual([
          "032_agent_improvement_index", "033_agent_orchestration_window", "034_review_metric_rollups",
          "035_review_feedback",
          "036_im_feedback",
          "037_candidate_shadow",
          "038_feedback_analysis",
          "039_specialist_shadow",
          "040_feedback_occurrences",
          "041_review_quality",
          "042_review_publications",
          "043_im_message_revisions",
          "044_im_feedback_receipts",
          "045_review_issue_closures",
          "046_review_run_audits",
          "047_specialist_assignments",
          "048_search_delivery",
          "049_search_expiry",
          "050_blind_audit",
        ]);
        const store = createAgentOrchestrationStore(upgraded, namespace);
        expect(await store.readImprovementMatches("project", ["finding", "removed"])).toEqual({
          edition: 1, cards: library.cards, withdrawn: library.withdrawn,
        });
      } finally {
        await closeStoreDb(upgraded);
      }
    } finally {
      await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await pool.end();
    }
  });

  it("verify refuses a missing schema without creating it", async () => {
    const url = process.env.AICR_PG_TEST_URL!;
    const schema = `verify_${randomUUID().replaceAll("-", "")}`;
    await expect(createStoreDb({ kind: "postgres", url, schema, migrationMode: "verify" })).rejects.toThrow();
    await expect(createPgConfigStore({ connection: { url }, schema, migrationMode: "verify" })).rejects.toThrow();
    const pool = new pg.Pool({ connectionString: url });
    try { expect((await pool.query("SELECT 1 FROM pg_namespace WHERE nspname = $1", [schema])).rows).toHaveLength(0); }
    finally { await pool.end(); }
  });
  it("serializes first schema and ledger creation across config and business stores", async () => {
    const url = process.env.AICR_PG_TEST_URL!;
    const schema = `Both_${randomUUID().replaceAll("-", "")}`;
    const results = await Promise.allSettled([
      createStoreDb({ kind: "postgres", url, schema }),
      createPgConfigStore({ connection: { url }, schema }),
    ]);
    try { expect(results.every((result) => result.status === "fulfilled")).toBe(true); }
    finally {
      if (results[0].status === "fulfilled") await closeStoreDb(results[0].value);
      if (results[1].status === "fulfilled") await results[1].value.close();
      const pool = new pg.Pool({ connectionString: url });
      try { await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); } finally { await pool.end(); }
    }
  });
});

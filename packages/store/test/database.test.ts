import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { assertReflectionLimits } from "./reflection-limit-contract.js";
import { mkdirSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { createStoreDb, closeStoreDb, type SqliteStoreDb } from "../src/database.js";
import {
  insertReviewRun,
  insertReviewRunOnce,
  deleteActiveReviewRunMarker,
  cancelActiveReviewRun,
  getOverviewStats,
  getProjectStats,
  getProviderModelStats,
  getRecentRuns,
  updateRunStatus,
  insertOutputEvents,
  softDeleteMissingProjects,
  hardDeleteExpiredProjects,
} from "../src/stats.js";
import {
  writeReflectionMemory,
  readReflectionMemory,
  compactReflectionMemory,
} from "../src/reflection.js";

let tmpDir: string;
let store: SqliteStoreDb;

beforeEach(async () => {
  tmpDir = join(tmpdir(), `aicr-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(tmpDir, { recursive: true });
  store = createStoreDb(join(tmpDir, "test.db"));
});

afterEach(async () => {
  (await closeStoreDb(store));
  if (existsSync(tmpDir)) {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

describe("store database", () => {
  it("upgrades existing runs with nullable VCS metadata and reopens idempotently", async () => {
    (await insertReviewRun(store, { id: "old-run", eventId: "evt", workspaceId: "ws", status: "succeeded",
      branch: "main", headSha: "old-sha" }));
    store.sqlite.exec(`
      DROP TABLE review_api_requests;
      DROP INDEX idx_review_runs_history;
      DROP INDEX idx_webhook_events_history;
      DROP INDEX idx_llm_usage_run;
      ALTER TABLE review_runs DROP COLUMN history_pruned;
      DELETE FROM _migrations WHERE name = '010_admin_history';
      ALTER TABLE review_runs DROP COLUMN vcs_kind;
      ALTER TABLE review_runs DROP COLUMN head_committed_at;
      DELETE FROM _migrations WHERE name = '009_review_run_vcs_stamp';
      DROP TABLE IF EXISTS im_rate_limits;
      DROP TABLE IF EXISTS im_reply_outbox;
      DROP TABLE IF EXISTS im_conversations;
      DROP TABLE IF EXISTS im_actions;
      DROP TABLE IF EXISTS im_active_targets;
      DROP TABLE IF EXISTS im_review_requests;
      DROP INDEX IF EXISTS idx_im_inbox_received;
      DROP INDEX IF EXISTS idx_im_inbox_delivery;
      DROP TABLE IF EXISTS im_inbox;
      ALTER TABLE review_runs DROP COLUMN review_event_json;
      DELETE FROM _migrations WHERE name >= '011_im_tables';
    `);
    (await closeStoreDb(store));
    store = createStoreDb(join(tmpDir, "test.db"));
    expect((await getRecentRuns(store, 1))[0]).toMatchObject({ id: "old-run", branch: "main", headSha: "old-sha",
      vcsKind: null, headCommittedAt: null });
    (await closeStoreDb(store));
    store = createStoreDb(join(tmpDir, "test.db"));
    expect(store.sqlite.prepare("SELECT COUNT(*) AS n FROM _migrations WHERE name = ?")
      .get("009_review_run_vcs_stamp")).toEqual({ n: 1 });
    expect((await getRecentRuns(store, 1))).toHaveLength(1);
    expect(store.sqlite.prepare("SELECT history_pruned FROM review_runs WHERE id = 'old-run'").get()).toEqual({ history_pruned: 0 });
  });
  it("creates and initializes database with migrations", async () => {
    const tables = store.sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
      .all()
      .map((r: unknown) => (r as Record<string, string>).name);
    expect(tables).toContain("projects");
    expect(tables).toContain("review_runs");
    expect(tables).toContain("code_metrics");
    expect(tables).toContain("llm_usage");
    expect(tables).toContain("output_events");
    expect(tables).toContain("daily_rollups");
    expect(tables).toContain("_migrations");
  });

  it("enables WAL mode", async () => {
    const result = store.sqlite.pragma("journal_mode");
    const row = result[0] as Record<string, string>;
    expect(row.journal_mode).toBe("wal");
  });

  it("enables foreign keys", async () => {
    const result = store.sqlite.pragma("foreign_keys");
    const row = result[0] as Record<string, number>;
    expect(row.foreign_keys).toBe(1);
  });
});

describe("stats insert and query", () => {
  it("atomically replaces an active marker and retains it if accounting rolls back", async () => {
    const marker = { id: "atomic-marker", eventId: "e", workspaceId: "ws", triggerName: "git", repoRef: "org/service",
      provider: null, providerModel: null, status: "analyzing" as const };
    await insertReviewRun(store, marker);
    store.sqlite.exec("CREATE TRIGGER fail_atomic_usage BEFORE INSERT ON llm_usage BEGIN SELECT RAISE(ABORT, 'accounting unavailable'); END;");
    await expect(insertReviewRunOnce(store, { ...marker, status: "succeeded", llmUsages: [{ providerId: "p", modelId: "m" }] }, true))
      .rejects.toThrow("accounting unavailable");
    const { getReviewRunById, cancelActiveReviewRun } = await import("../src/index.js");
    expect((await getReviewRunById(store, marker.id))?.status).toBe("analyzing");
    store.sqlite.exec("DROP TRIGGER fail_atomic_usage;");
    expect(await insertReviewRunOnce(store, { ...marker, status: "succeeded" }, true)).toBe(true);
    await insertReviewRun(store, { ...marker, id: "cancelled-marker", status: "analyzing" });
    await cancelActiveReviewRun(store, "cancelled-marker");
    expect(await insertReviewRunOnce(store, { ...marker, id: "cancelled-marker", status: "succeeded" }, true)).toBe(false);
    expect((await getReviewRunById(store, "cancelled-marker"))?.status).toBe("cancelled");
    await updateRunStatus(store, "cancelled-marker", "timeout", { onlyIfActive: true });
    await updateRunStatus(store, marker.id, "timeout", { onlyIfActive: true });
    expect((await getReviewRunById(store, "cancelled-marker"))?.status).toBe("cancelled");
    expect((await getReviewRunById(store, marker.id))?.status).toBe("succeeded");
  });
  it("inserts a review run and queries overview stats", async () => {
    (await insertReviewRun(store, {
      id: "run-1",
      eventId: "evt-1",
      workspaceId: "ws-1",
      triggerName: "gitea-main",
      provider: "my-llm",
      providerModel: "gpt-4o",
      status: "succeeded",
      startedAt: new Date(),
      finishedAt: new Date(),
      durationMs: 5000,
      problemCount: 3,
      summaryCount: 1,
      dispatchCount: 2,
      promptTokenEstimate: 850,
      codeMetrics: {
        filesChanged: 5,
        linesAdded: 100,
        linesDeleted: 20,
        bytesAnalyzed: 5000,
        filesAnalyzed: 5,
      },
      llmUsages: [{
        providerId: "my-llm",
        modelId: "gpt-4o",
        requestCount: 2,
        tokensIn: 1000,
        tokensOut: 500,
        tokensTotal: 1500,
        cachedTokens: 400,
        cacheCreationTokens: 100,
        costUsd: 0.05,
        latencyMs: 3000,
      }],
    }));

    const stats = (await getOverviewStats(store));
    expect(stats.reviewCount).toBe(1);
    expect(stats.successCount).toBe(1);
    expect(stats.failureCount).toBe(0);
    expect(stats.problemTotal).toBe(3);
    expect(stats.filesChangedTotal).toBe(5);
    expect(stats.linesAddedTotal).toBe(100);
    expect(stats.bytesAnalyzedTotal).toBe(5000);
    expect(stats.llmRequestTotal).toBe(2);
    expect(stats.tokensInTotal).toBe(1000);
    expect(stats.tokensOutTotal).toBe(500);
    expect(stats.tokensTotalTotal).toBe(1500);
    expect(stats.cachedTokensInTotal).toBe(400);
    expect(stats.cacheCreationTokensTotal).toBe(100);
    expect(stats.costUsdTotal).toBeCloseTo(0.05);
    expect(stats.avgDurationMs).toBe(5000);
    // The local prompt estimate is stored separately from real llm_usage tokens so the
    // dashboard can surface it as a fallback when agent runs cannot report real usage.
    expect(stats.promptTokenEstimateTotal).toBe(850);
  });

  it("inserts a failed run", async () => {
    (await insertReviewRun(store, {
      id: "run-fail",
      eventId: "evt-fail",
      workspaceId: "ws-1",
      triggerName: "gitea-main",
      provider: null,
      providerModel: null,
      status: "failed",
      startedAt: new Date(),
      finishedAt: new Date(),
      durationMs: 1000,
      error: "Something went wrong",
    }));

    const stats = (await getOverviewStats(store));
    expect(stats.reviewCount).toBe(1);
    expect(stats.failureCount).toBe(1);
    expect(stats.successCount).toBe(0);
  });

  it("queries time-windowed stats", async () => {
    const now = new Date();
    const yesterday = new Date(now.getTime() - 24 * 60 * 60 * 1000);

    (await insertReviewRun(store, {
      id: "run-old",
      eventId: "evt-old",
      workspaceId: "ws-1",
      triggerName: "gitea",
      provider: null,
      providerModel: null,
      status: "succeeded",
      startedAt: yesterday,
      finishedAt: yesterday,
      durationMs: 100,
      problemCount: 1,
    }));

    (await insertReviewRun(store, {
      id: "run-new",
      eventId: "evt-new",
      workspaceId: "ws-1",
      triggerName: "gitea",
      provider: null,
      providerModel: null,
      status: "succeeded",
      startedAt: now,
      finishedAt: now,
      durationMs: 200,
      problemCount: 2,
    }));

    const all = (await getOverviewStats(store));
    expect(all.reviewCount).toBe(2);

    const today = (await getOverviewStats(store, new Date(now.getTime() - 12 * 60 * 60 * 1000)));
    expect(today.reviewCount).toBe(1);
    expect(today.problemTotal).toBe(2);
  });

  it("queries project stats", async () => {
    (await insertReviewRun(store, {
      id: "run-1",
      eventId: "evt-1",
      workspaceId: "ws-1",
      triggerName: "gitea",
      repoRef: "owner/repo-a",
      provider: null,
      providerModel: null,
      status: "succeeded",
      startedAt: new Date(),
      problemCount: 5,
    }));

    (await insertReviewRun(store, {
      id: "run-2",
      eventId: "evt-2",
      workspaceId: "ws-2",
      triggerName: "github",
      repoRef: "owner/repo-b",
      provider: null,
      providerModel: null,
      status: "succeeded",
      startedAt: new Date(),
      problemCount: 0,
    }));

    const projects = (await getProjectStats(store));
    expect(projects.length).toBe(2);
    expect(projects.map((project) => project.repoRef).sort()).toEqual(["owner/repo-a", "owner/repo-b"]);
  });

  it("queries project stats with code, output, and LLM aggregates", async () => {
    (await insertReviewRun(store, {
      id: "run-project-aggregates",
      eventId: "evt-project-aggregates",
      workspaceId: "ws-1",
      triggerName: "gitea",
      repoRef: "owner/repo-a",
      displayName: "Repo A",
      provider: "openai",
      providerModel: "gpt-4o",
      status: "succeeded",
      startedAt: new Date(),
      durationMs: 1234,
      problemCount: 2,
      codeMetrics: {
        filesChanged: 4,
        linesAdded: 40,
        linesDeleted: 10,
        bytesAnalyzed: 4096,
      },
      llmUsages: [{
        providerId: "openai",
        modelId: "gpt-4o",
        requestCount: 3,
        tokensIn: 300,
        tokensOut: 150,
        tokensTotal: 450,
        cachedTokens: 120,
        costUsd: 0.03,
      }],
    }));

    (await insertOutputEvents(store, "run-project-aggregates", [
      { channelKind: "gitea_problem_issue", eventType: "issue_created", issueCreated: true },
    ]));

    const [project] = (await getProjectStats(store));
    expect(project).toMatchObject({
      workspaceId: "ws-1",
      triggerName: "gitea",
      repoRef: "owner/repo-a",
      displayName: "Repo A",
      reviewCount: 1,
      problemTotal: 2,
      issueCreatedCount: 1,
      filesChangedTotal: 4,
      linesAddedTotal: 40,
      linesDeletedTotal: 10,
      bytesAnalyzedTotal: 4096,
      llmRequestTotal: 3,
      tokensInTotal: 300,
      tokensOutTotal: 150,
      tokensTotalTotal: 450,
      cachedTokensInTotal: 120,
      cacheCreationTokensTotal: 0,
    });
    expect(project!.costUsdTotal).toBeCloseTo(0.03);
  });

  it("queries provider+model stats", async () => {
    (await insertReviewRun(store, {
      id: "run-1",
      eventId: "evt-1",
      workspaceId: "ws-1",
      triggerName: "gitea",
      provider: "openai",
      providerModel: "gpt-4o",
      status: "succeeded",
      startedAt: new Date(),
      llmUsages: [
        { providerId: "openai", modelId: "gpt-4o", tokensIn: 100, tokensOut: 50, tokensTotal: 150, cachedTokens: 40, cacheCreationTokens: 10, costUsd: 0.01 },
        { providerId: "anthropic", modelId: "claude-3", tokensIn: 200, tokensOut: 100, tokensTotal: 300 },
      ],
    }));

    const providers = (await getProviderModelStats(store));
    expect(providers.length).toBe(2);
    const openai = providers.find((p) => p.providerId === "openai");
    expect(openai).toBeDefined();
    expect(openai!.tokensTotal).toBe(150);
    expect(openai!.cachedTokensIn).toBe(40);
    expect(openai!.cacheCreationTokens).toBe(10);
    const anthropic = providers.find((p) => p.providerId === "anthropic");
    expect(anthropic!.cachedTokensIn).toBe(0);
    expect(anthropic!.cacheCreationTokens).toBe(0);
    expect(openai!.costUsd).toBeCloseTo(0.01);
  });

  it("queries provider+model stats filtered by since window", async () => {
    const oldDate = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
    const recentDate = new Date();
    (await insertReviewRun(store, {
      id: "run-old",
      eventId: "evt-old",
      workspaceId: "ws-1",
      triggerName: "gitea",
      provider: "openai",
      providerModel: "gpt-4o",
      status: "succeeded",
      startedAt: oldDate,
      llmUsages: [
        { providerId: "openai", modelId: "gpt-4o", tokensIn: 100, tokensOut: 50, tokensTotal: 150, costUsd: 0.01 },
      ],
    }));
    (await insertReviewRun(store, {
      id: "run-recent",
      eventId: "evt-recent",
      workspaceId: "ws-1",
      triggerName: "gitea",
      provider: "openai",
      providerModel: "gpt-4o",
      status: "succeeded",
      startedAt: recentDate,
      llmUsages: [
        { providerId: "openai", modelId: "gpt-4o", tokensIn: 500, tokensOut: 200, tokensTotal: 700, costUsd: 0.05 },
        { providerId: "anthropic", modelId: "claude-3", tokensIn: 300, tokensOut: 100, tokensTotal: 400 },
      ],
    }));

    const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const providers = (await getProviderModelStats(store, since));
    const openai = providers.find((p) => p.providerId === "openai");
    expect(openai).toBeDefined();
    expect(openai!.requestCount).toBe(1);
    expect(openai!.tokensTotal).toBe(700);
    expect(openai!.costUsd).toBeCloseTo(0.05);
    const anthropic = providers.find((p) => p.providerId === "anthropic");
    expect(anthropic).toBeDefined();
    expect(anthropic!.tokensTotal).toBe(400);

    const allTime = (await getProviderModelStats(store));
    const openaiAll = allTime.find((p) => p.providerId === "openai");
    expect(openaiAll!.requestCount).toBe(2);
    expect(openaiAll!.tokensTotal).toBe(850);
  });

  it("queries recent runs", async () => {
    for (let i = 0; i < 5; i++) {
      (await insertReviewRun(store, {
        id: `run-${i}`,
        eventId: `evt-${i}`,
        workspaceId: "ws-1",
        triggerName: "gitea",
        provider: "openai",
        providerModel: "gpt-4o",
        status: i === 4 ? "failed" : "succeeded",
        startedAt: new Date(Date.now() - i * 1000),
        problemCount: i,
        ...(i === 0 ? {
          llmUsages: [
            { providerId: "openai", modelId: "gpt-4o", tokensIn: 1000, tokensOut: 200, tokensTotal: 1200, cachedTokens: 600 },
            { providerId: "openai", modelId: "gpt-4o", tokensIn: 500, tokensOut: 100, tokensTotal: 600, cachedTokens: 300, cacheCreationTokens: 100 },
          ],
        } : {}),
      }));
    }

    const runs = (await getRecentRuns(store, 3));
    expect(runs.length).toBe(3);
    expect(runs[0]!.id).toBe("run-0");
    expect(runs[0]!.llmUsage).toEqual({
      tokensIn: 1500,
      tokensOut: 300,
      tokensTotal: 1800,
      cachedTokens: 900,
      cacheCreationTokens: 100,
    });
    expect(runs[1]!.llmUsage).toBeUndefined();
  });

  it("round-trips the VCS stamp on recent runs", async () => {
    (await insertReviewRun(store, {
      id: "run-stamped",
      eventId: "evt-stamped",
      workspaceId: "ws-1",
      triggerName: "gitea",
      provider: "openai",
      providerModel: "gpt-4o",
      status: "succeeded",
      startedAt: new Date(),
      branch: "main",
      headSha: "0123456789abcdef",
      vcsKind: "git",
      headCommittedAt: new Date("2026-09-01T08:30:00.000Z"),
    }));
    (await insertReviewRun(store, {
      id: "run-unstamped",
      eventId: "evt-unstamped",
      workspaceId: "ws-1",
      triggerName: "gitea",
      provider: "openai",
      providerModel: "gpt-4o",
      status: "succeeded",
      startedAt: new Date(),
    }));

    const runs = (await getRecentRuns(store, 2));
    const stamped = runs.find((run) => run.id === "run-stamped");
    expect(stamped).toMatchObject({
      branch: "main",
      headSha: "0123456789abcdef",
      vcsKind: "git",
      headCommittedAt: new Date("2026-09-01T08:30:00.000Z"),
    });
    const unstamped = runs.find((run) => run.id === "run-unstamped");
    expect(unstamped).toMatchObject({
      branch: null,
      headSha: null,
      vcsKind: null,
      headCommittedAt: null,
    });
  });

  it("updates run status", async () => {
    (await insertReviewRun(store, {
      id: "run-update",
      eventId: "evt",
      workspaceId: "ws-1",
      triggerName: "gitea",
      provider: null,
      providerModel: null,
      status: "queued",
      startedAt: new Date(),
    }));

    (await updateRunStatus(store, "run-update", "succeeded", {
      problemCount: 2,
      durationMs: 3000,
      finishedAt: new Date(),
    }));

    const runs = (await getRecentRuns(store, 10));
    const updated = runs.find((r) => r.id === "run-update");
    expect(updated).toBeDefined();
    expect(updated!.status).toBe("succeeded");
  });

  it("replaces the in-flight marker so the completion record can land", async () => {
    // Execution start writes an `analyzing` marker; the idempotent
    // completion path (auto-commit) must drop the marker before
    // insertReviewRunOnce or the outcome row is silently skipped and
    // `aicr running` shows a finished review forever.
    expect(await insertReviewRunOnce(store, {
      id: "run-marker",
      eventId: "run-marker",
      workspaceId: "ws-1",
      triggerName: "gitea",
      provider: "openai",
      providerModel: "gpt-4o",
      status: "analyzing",
      startedAt: new Date(),
    })).toBe(true);
    // Without the marker drop the dedup insert no-ops.
    expect(await insertReviewRunOnce(store, {
      id: "run-marker",
      eventId: "run-marker",
      workspaceId: "ws-1",
      triggerName: "gitea",
      provider: "openai",
      providerModel: "gpt-4o",
      status: "succeeded",
      startedAt: new Date(),
      finishedAt: new Date(),
      problemCount: 1,
    })).toBe(false);
    // The marker drop clears only in-flight rows; a replayed completion can
    // then record the full outcome, and a second replay stays deduped.
    expect(await deleteActiveReviewRunMarker(store, "run-marker")).toBe(true);
    expect(await insertReviewRunOnce(store, {
      id: "run-marker",
      eventId: "run-marker",
      workspaceId: "ws-1",
      triggerName: "gitea",
      provider: "openai",
      providerModel: "gpt-4o",
      status: "succeeded",
      startedAt: new Date(),
      finishedAt: new Date(),
      problemCount: 1,
    })).toBe(true);
    // A terminal record is authoritative: the marker drop no longer fires.
    expect(await deleteActiveReviewRunMarker(store, "run-marker")).toBe(false);
    expect(await deleteActiveReviewRunMarker(store, "run-unknown")).toBe(false);
    const runs = await getRecentRuns(store, 5);
    expect(runs.find((run) => run.id === "run-marker")?.status).toBe("succeeded");
  });

  it("replaces the restart-sweep placeholder so a recovered outcome lands", async () => {
    const { RESTART_SWEEP_ERROR } = await import("../src/stats.js");
    await insertReviewRun(store, {
      id: "run-restart-placeholder", eventId: "evt", workspaceId: "ws-1", triggerName: "gitea",
      provider: null, providerModel: null, status: "failed", error: RESTART_SWEEP_ERROR,
      startedAt: new Date(),
    });
    await insertReviewRun(store, {
      id: "run-real-failure", eventId: "evt", workspaceId: "ws-1", triggerName: "gitea",
      provider: null, providerModel: null, status: "failed", error: "agent exited",
      startedAt: new Date(),
    });
    // The boot recovery re-executes the swept run id: its terminal record may
    // replace the placeholder…
    expect(await deleteActiveReviewRunMarker(store, "run-restart-placeholder")).toBe(true);
    expect(await insertReviewRunOnce(store, {
      id: "run-restart-placeholder", eventId: "evt", workspaceId: "ws-1", triggerName: "gitea",
      provider: null, providerModel: null, status: "succeeded", startedAt: new Date(),
    })).toBe(true);
    // …while a genuine failure stays authoritative.
    expect(await deleteActiveReviewRunMarker(store, "run-real-failure")).toBe(false);
    const { getReviewRunById } = await import("../src/review-queries.js");
    expect((await getReviewRunById(store, "run-real-failure"))?.status).toBe("failed");
  });

  it("cancels only in-flight run rows", async () => {
    await insertReviewRun(store, {
      id: "run-cancel-active",
      eventId: "evt",
      workspaceId: "ws-1",
      triggerName: "gitea",
      provider: null,
      providerModel: null,
      status: "analyzing",
      startedAt: new Date(),
    });
    await insertReviewRun(store, {
      id: "run-cancel-terminal",
      eventId: "evt",
      workspaceId: "ws-1",
      triggerName: "gitea",
      provider: null,
      providerModel: null,
      status: "succeeded",
      startedAt: new Date(),
    });
    expect(await cancelActiveReviewRun(store, "run-cancel-active", "cancelled_by_user")).toBe(true);
    expect(await cancelActiveReviewRun(store, "run-cancel-terminal", "cancelled_by_user")).toBe(false);
    const runs = await getRecentRuns(store, 10);
    expect(runs.find((run) => run.id === "run-cancel-active")?.status).toBe("cancelled");
    expect(runs.find((run) => run.id === "run-cancel-terminal")?.status).toBe("succeeded");
  });

  it("inserts and queries output events", async () => {
    (await insertReviewRun(store, {
      id: "run-oe",
      eventId: "evt",
      workspaceId: "ws-1",
      triggerName: "gitea",
      provider: null,
      providerModel: null,
      status: "succeeded",
      startedAt: new Date(),
    }));

    (await insertOutputEvents(store, "run-oe", [
      { channelKind: "gitea_pr_review", eventType: "problem_comment", commentCreated: true },
      { channelKind: "gitea_problem_issue", eventType: "issue_created", issueCreated: true },
    ]));

    const count = store.sqlite
      .prepare("SELECT COUNT(*) as cnt FROM output_events WHERE run_id = ?")
      .get("run-oe") as Record<string, number>;
    expect(count.cnt).toBe(2);
  });
});

describe("project lifecycle", () => {
  it("soft-deletes projects not in active set", async () => {
    (await insertReviewRun(store, {
      id: "run-1",
      eventId: "evt",
      workspaceId: "ws-old",
      triggerName: "old-trigger",
      provider: null,
      providerModel: null,
      status: "succeeded",
      startedAt: new Date(),
    }));

    const deleted = (await softDeleteMissingProjects(store, [
      { workspaceId: "ws-active", triggerName: "active-trigger", repoRef: "" },
    ]));
    expect(deleted).toBe(1);

    const projects = (await getProjectStats(store));
    expect(projects.length).toBe(1);
    expect(projects[0].workspaceId).toBe("ws-old");
    expect(projects[0].isActive).toBe(false);

    (await hardDeleteExpiredProjects(store, 0));
    expect((await getProjectStats(store)).length).toBe(0);
  });

  it("hard-deletes expired projects", async () => {
    (await insertReviewRun(store, {
      id: "run-1",
      eventId: "evt",
      workspaceId: "ws-expired",
      triggerName: "expired",
      provider: null,
      providerModel: null,
      status: "succeeded",
      startedAt: new Date(),
    }));

    (await softDeleteMissingProjects(store, []));

    const beforeCount = store.sqlite.prepare("SELECT COUNT(*) as cnt FROM projects WHERE deleted_at IS NOT NULL").get() as Record<string, number>;
    expect(beforeCount.cnt).toBe(1);

    const hardDeleted = (await hardDeleteExpiredProjects(store, 0));
    expect(hardDeleted).toBe(1);

    const count = store.sqlite.prepare("SELECT COUNT(*) as cnt FROM projects").get() as Record<string, number>;
    expect(count.cnt).toBe(0);
  });

  it("preserves active projects during soft delete", async () => {
    (await insertReviewRun(store, {
      id: "run-1",
      eventId: "evt",
      workspaceId: "ws-1",
      triggerName: "gitea",
      provider: null,
      providerModel: null,
      status: "succeeded",
      startedAt: new Date(),
    }));

    const deleted = (await softDeleteMissingProjects(store, [
      { workspaceId: "ws-1", triggerName: "gitea", repoRef: "" },
    ]));
    expect(deleted).toBe(0);

    const projects = (await getProjectStats(store));
    expect(projects.length).toBe(1);
    expect(projects[0].isActive).toBe(true);
  });
});

describe("reflection memory", () => {
  it("enforces UTF-8 bytes, expiry, retention and entry count together", async () => { await assertReflectionLimits(store); });
  it("creates the reflection_memory table via migration", async () => {
    const tables = store.sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
      .all()
      .map((r: unknown) => (r as Record<string, string>).name);
    expect(tables).toContain("reflection_memory");
  });

  it("writes and reads reflection memory entries", async () => {
    const now = new Date();
    await writeReflectionMemory(store, [
      {
        workspaceId: "ws-1",
        fingerprint: "fp-1",
        content: "This project prefers early return patterns.",
        sourceRunId: "run-001",
        createdAt: now,
      },
    ]);

    const entries = await readReflectionMemory(store, "ws-1");
    expect(entries.length).toBe(1);
    expect(entries[0]!.content).toBe("This project prefers early return patterns.");
    expect(entries[0]!.fingerprint).toBe("fp-1");
    expect(entries[0]!.sourceRunId).toBe("run-001");
  });

  it("filters out expired entries on read", async () => {
    const now = new Date();
    await writeReflectionMemory(store, [
      {
        workspaceId: "ws-1",
        fingerprint: "fp-expired",
        content: "Old entry",
        createdAt: new Date(now.getTime() - 100_000),
        expiresAt: new Date(now.getTime() - 1),
      },
      {
        workspaceId: "ws-1",
        fingerprint: "fp-valid",
        content: "Valid entry",
        createdAt: now,
        expiresAt: new Date(now.getTime() + 86_400_000),
      },
    ]);

    const entries = await readReflectionMemory(store, "ws-1");
    expect(entries.length).toBe(1);
    expect(entries[0]!.fingerprint).toBe("fp-valid");
  });

  it("compacts old entries beyond retention", async () => {
    const now = new Date();
    for (let i = 0; i < 10; i += 1) {
      await writeReflectionMemory(store, [
        {
          workspaceId: "ws-compact",
          fingerprint: `fp-${i}`,
          content: `Entry ${i}`,
          createdAt: now,
        },
      ]);
    }

    const deleted = await compactReflectionMemory(store, "ws-compact", {
      maxEntries: 3,
    });
    expect(deleted).toBe(7);

    const remaining = await readReflectionMemory(store, "ws-compact");
    expect(remaining.length).toBe(3);
  });

  it("increments occurrence_count when the same fingerprint is written again", async () => {
    const now = new Date();
    const later = new Date(now.getTime() + 60_000);

    await writeReflectionMemory(store, [
      {
        workspaceId: "ws-occ",
        fingerprint: "fp-recurring",
        content: "First content",
        createdAt: now,
      },
    ]);

    await writeReflectionMemory(store, [
      {
        workspaceId: "ws-occ",
        fingerprint: "fp-recurring",
        content: "Updated content",
        createdAt: later,
      },
    ]);

    const entries = await readReflectionMemory(store, "ws-occ");
    expect(entries.length).toBe(1);
    expect(entries[0]!.occurrenceCount).toBe(2);
    expect(entries[0]!.content).toBe("Updated content");
  });

  it("keeps occurrence_count at 1 for a new fingerprint", async () => {
    const now = new Date();
    await writeReflectionMemory(store, [
      {
        workspaceId: "ws-occ-new",
        fingerprint: "fp-new",
        content: "Single entry",
        createdAt: now,
      },
    ]);

    const entries = await readReflectionMemory(store, "ws-occ-new");
    expect(entries.length).toBe(1);
    expect(entries[0]!.occurrenceCount).toBe(1);
  });

  it("isolates occurrence counts by workspace", async () => {
    const now = new Date();
    await writeReflectionMemory(store, [
      {
        workspaceId: "ws-a",
        fingerprint: "fp-shared",
        content: "A content",
        createdAt: now,
      },
    ]);
    await writeReflectionMemory(store, [
      {
        workspaceId: "ws-b",
        fingerprint: "fp-shared",
        content: "B content",
        createdAt: now,
      },
    ]);

    const entriesA = await readReflectionMemory(store, "ws-a");
    const entriesB = await readReflectionMemory(store, "ws-b");
    expect(entriesA[0]!.occurrenceCount).toBe(1);
    expect(entriesB[0]!.occurrenceCount).toBe(1);
  });
  it("does not read repo convention memory across workspaces", async () => {
    const now = new Date();
    await writeReflectionMemory(store, [
      {
        workspaceId: "ws-a",
        fingerprint: "fp-convention",
        content: "Repo convention: workspace A only",
        createdAt: now,
      },
      {
        workspaceId: "ws-b",
        fingerprint: "fp-convention",
        content: "Repo convention: workspace B only",
        createdAt: now,
      },
    ]);

    const entriesA = await readReflectionMemory(store, "ws-a");
    const entriesB = await readReflectionMemory(store, "ws-b");
    expect(entriesA.map((entry) => entry.content)).toEqual(["Repo convention: workspace A only"]);
    expect(entriesB.map((entry) => entry.content)).toEqual(["Repo convention: workspace B only"]);
  });
});

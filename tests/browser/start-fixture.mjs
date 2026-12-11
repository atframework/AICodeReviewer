/**
 * Browser-fixture launcher (P6; P7 run isolation leg). Resets the throwaway
 * SQLite store, pre-seeds the workspace git clone the real VCS adapter diffs
 * against, hosts the in-process Git and model services, and starts the CLI so the
 * Playwright gate exercises production wiring end to end.
 * Invoked by playwright.config.ts webServer; not part of the shipped package.
 */
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { closeStoreDb, createReviewRouteDecisionStore, createSearchObservationStore, createStoreDb } from "../../packages/store/dist/index.js";

import { startStubServices } from "./stub-services.mjs";

// Playwright launches this with the config directory as CWD: resolve every
// path from the repository root explicitly.
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const tmpDir = join(repoRoot, "build", "tmp", "browser");
rmSync(tmpDir, { recursive: true, force: true });
mkdirSync(tmpDir, { recursive: true });

// ---------------------------------------------------------------------------
// Pre-seed the legacy-layout workspace clone for default-project/acme_app.
// The real GitVcsAdapter treats this as the remote-tracking clone: it re-points
// origin at the stub gitea (http://127.0.0.1:9399/acme/app.git), fetches (the
// stub advertises zero refs → no-op), then resolves base/head LOCALLY for
// `git diff` / `git show`. Fixed commit metadata keeps the SHAs deterministic;
// the spec reads them from fixture-shas.json for its webhook payload.
// ---------------------------------------------------------------------------
const fixtureRepoDir = join(tmpDir, "workspaces", "default-project", "source", "acme_app");
mkdirSync(fixtureRepoDir, { recursive: true });
const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: "AICR Browser Fixture",
  GIT_AUTHOR_EMAIL: "browser-fixture@aicr.local",
  GIT_COMMITTER_NAME: "AICR Browser Fixture",
  GIT_COMMITTER_EMAIL: "browser-fixture@aicr.local",
  GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
  GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
};
const git = (args) => execFileSync("git", args, { cwd: fixtureRepoDir, env: gitEnv, encoding: "utf8" }).trim();
git(["init", "-b", "main"]);
git(["config", "core.autocrlf", "false"]);
mkdirSync(join(fixtureRepoDir, "src"), { recursive: true });
// src/index.ts (not a root file) so the change still matches a published
// review.include like ["src/**/*.ts"] left over by config-ui.spec.ts.
writeFileSync(join(fixtureRepoDir, "src", "index.ts"), "export const value = 1;\n", "utf8");
git(["add", "src/index.ts"]);
git(["commit", "-m", "base commit"]);
const baseSha = git(["rev-parse", "HEAD"]);
writeFileSync(join(fixtureRepoDir, "src", "index.ts"), "export const value = 2;\n", "utf8");
git(["add", "src/index.ts"]);
git(["commit", "-m", "head commit"]);
const headSha = git(["rev-parse", "HEAD"]);
git(["remote", "add", "origin", "http://127.0.0.1:9399/acme/app.git"]);
writeFileSync(join(tmpDir, "fixture-shas.json"), `${JSON.stringify({ baseSha, headSha }, null, 2)}\n`, "utf8");

const statsDb = createStoreDb(join(tmpDir, "aicr.sqlite"));
const observations = createSearchObservationStore(statsDb, "browser-test");
const routing = createReviewRouteDecisionStore(statsDb, "browser-test");
const workspace = "trend-fixture";
const hour = 3_600_000;
const lastHour = Math.floor(Date.now() / hour) * hour - hour;
try {
  await observations.append([
    { id: "trend-hit", workspace, occurredAt: lastHour + 60_000, kind: "lookup", outcome: "hit" },
    { id: "trend-miss", workspace, occurredAt: lastHour + 960_000, kind: "lookup", outcome: "miss" },
    { id: "trend-query", workspace, occurredAt: lastHour + 960_000, kind: "query", outcome: "matched", durationMs: 200, truncated: false },
  ]);
  const decision = { runId: "trend-decision", workspaceId: workspace, identity: "browser" };
  await routing.claim(decision, {});
  await routing.settle(decision, { strategyName: "Browser fixture", classification: { reason: "incomplete", incompleteReasons: ["input_budget"] },
    evaluation: { decisionId: decision.runId, eligible: true, samplingVersion: 1,
      stratum: { policy: "browser", taskKind: "code_review", initialTier: "complex" }, primary: { selected: true, probability: 1 } } });
  statsDb.sqlite.prepare("UPDATE review_route_decisions SET created_at = ? WHERE run_id = ?").run(lastHour + 60_000, decision.runId);
} finally {
  await observations.close();
  await closeStoreDb(statsDb);
}

// Stub gitea services must accept connections before the server child's first
// VCS fetch or channel POST.
const stubServices = await startStubServices();

const env = {
  ...process.env,
  AICR_ADMIN_USERNAME: "admin",
  AICR_ADMIN_PASSWORD: "browser-test-password",
  AICR_CONFIG_SECRETS_KEY: Buffer.alloc(32, 6).toString("base64"),
  AICR_BROWSER_LLM_KEY: "browser-dummy-llm-key",
  AICR_BROWSER_GIT_TOKEN: "browser-dummy-git-token",
  AICR_BROWSER_GIT_SECRET: "browser-dummy-git-secret",
  AICR_BROWSER_GIT_SECRET_PREVIEW: "browser-dummy-git-secret-preview",
};

const child = spawn(
  process.execPath,
  [join(repoRoot, "packages", "cli", "dist", "index.js"), "serve", "--config", join(repoRoot, "tests", "browser", "fixtures", "config.yaml")],
  { env, stdio: ["ignore", "pipe", "pipe"], cwd: repoRoot, windowsHide: true },
);
for (const [stream, output] of [[child.stdout, process.stdout], [child.stderr, process.stderr]]) {
  stream.on("data", chunk => {
    appendFileSync(join(tmpDir, "cli-events.log"), chunk);
    output.write(chunk);
  });
}

const shutdown = (code) => {
  void stubServices.close().finally(() => process.exit(code));
};
process.on("SIGTERM", () => child.kill("SIGTERM"));
process.on("SIGINT", () => child.kill("SIGINT"));
child.on("exit", (code) => shutdown(code ?? 1));

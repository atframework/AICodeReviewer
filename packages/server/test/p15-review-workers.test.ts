import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";

import { hashApiToken } from "@aicr/plugin-auth-local";
import { parsePluginPlatformConfig } from "@aicr/runtime";
import { expect, it } from "vitest";

import { createPluginPlatformServer, type PluginPlatformServerHandle } from "../src/index.js";

async function verifyConcurrentReviews(backend: "sqlite" | "postgres") {
  mkdirSync(resolve("build/tmp"), { recursive: true });
  const root = mkdtempSync(resolve("build/tmp/p15-review-workers-"));
  const repo = join(root, "repo");
  const workspace = `review-workers-${randomUUID()}`;
  const release = Promise.withResolvers<void>();
  let platform: PluginPlatformServerHandle | undefined;
  let model: Server | undefined;
  try {
    mkdirSync(repo);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8", windowsHide: true }).trim();
    git("init", "-b", "main");
    git("config", "user.name", "Review Worker Fixture");
    git("config", "user.email", "fixture@example.invalid");
    writeFileSync(join(repo, "app.ts"), "export const timeout = 30;\n");
    git("add", ".");
    git("commit", "-m", "Base");
    const base = git("rev-parse", "HEAD");
    writeFileSync(join(repo, "app.ts"), "export const timeout = 90;\n");
    git("commit", "-am", "Change timeout");
    const head = git("rev-parse", "HEAD");
    let received = 0;
    let active = 0;
    let peak = 0;
    model = createServer(async (req, res) => {
      for await (const _chunk of req) { /* Drain the request before holding the response. */ }
      received++;
      active++;
      peak = Math.max(peak, active);
      await release.promise;
      active--;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: randomUUID(), choices: [{ finish_reason: "stop", message: { content: "Reviewed." } }],
        usage: { prompt_tokens: 30, completion_tokens: 10, total_tokens: 40 } }));
    });
    const listener = model;
    await new Promise<void>((ready) => listener.listen(0, "127.0.0.1", ready));
    const config = parsePluginPlatformConfig(`plugin_platform:
  schema_version: "1.0.0"
  review_workers: 2
  model_slots: 2
  storage:
    backend: ${backend}${backend === "postgres" ? "\n    connection_env: AICR_PG_TEST_URL" : ""}
  defaults: {}
`);
    config.plugin_platform.workspaces[workspace] = { git_repositories: { fixture: repo } };
    const token = randomUUID();
    platform = await createPluginPlatformServer({ platformConfig: config, dataDir: join(root, "data"), postgresNamespace: workspace, auth: { users: [], apiTokens: [{
      tokenId: "review-workers", tokenSha256: hashApiToken(token), audience: "machine-api", workspaces: [workspace],
      scopes: ["review:create", "review:read"],
    }] }, modelEndpoint: { baseUrl: `http://127.0.0.1:${(model.address() as AddressInfo).port}`, apiKey: "fixture" } });
    const url = platform.url;
    const headers = { authorization: `Bearer ${token}`, "x-aicr-workspace": workspace, "content-type": "application/json" };
    const runIds = await Promise.all(["first", "second", "third"].map(async (id) => {
      const response = await fetch(`${url}/api/reviews`, { method: "POST", headers, body: JSON.stringify({
        intent: { sourceInstanceId: "worker-test", sourceEventId: id, repositoryId: "fixture",
          targetKind: "commit", targetId: id, action: "review" },
        targetRef: { base, head },
      }) });
      expect(response.status).toBe(202);
      return (await response.json() as { runId: string }).runId;
    }));
    expect(new Set(runIds).size).toBe(3);
    await expect.poll(() => received, { timeout: 8_000 }).toBe(2);
    const readRuns = () => Promise.all(runIds.map(async (id) => {
      const response = await fetch(`${url}/api/reviews/${id}`, { headers });
      return (await response.json() as { run: { status: string; report?: { totalCostMicros: number } } }).run;
    }));
    expect((await readRuns()).map(({ status }) => status).sort()).toEqual(["queued", "running", "running"]);
    release.resolve();
    await expect.poll(async () => (await readRuns()).map(({ report }) => report?.totalCostMicros), { timeout: 8_000 })
      .toEqual([120, 120, 120]);
    expect(received).toBe(3);
    expect(peak).toBe(2);
  } finally {
    release.resolve();
    await platform?.stop();
    if (model) await new Promise<void>((ready) => model?.close(() => ready()));
    rmSync(root, { recursive: true, force: true });
  }
}

it("P15: a single SQLite instance uses two configured review workers", () => verifyConcurrentReviews("sqlite"), 30_000);
it.skipIf(!process.env["AICR_PG_TEST_URL"])("P15: PostgreSQL uses the same bounded review workers",
  () => verifyConcurrentReviews("postgres"), 30_000);

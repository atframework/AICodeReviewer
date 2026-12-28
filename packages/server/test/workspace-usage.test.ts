import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { expect, it } from "vitest";

import { hashApiToken } from "@aicr/plugin-auth-local";
import type { WorkspacePage } from "@aicr/plugin-sdk/browser";
import { createTestCall } from "@aicr/plugin-sdk/testing";
import { parsePluginPlatformConfig } from "@aicr/runtime";

import { createPluginPlatformServer } from "../src/bootstrap/platform-bootstrap.js";
import { measureWorkspaceFiles } from "../src/bootstrap/workspace-storage.js";

function temp() {
  const home = resolve("build/tmp");
  mkdirSync(home, { recursive: true });
  return mkdtempSync(join(home, "ws-stats-"));
}

it("accounts for repository, indexes, blobs and distinct files without traversing junctions or counting hardlinks twice", async () => {
  const dataDir = temp();
  try {
    const left = join(dataDir, "ws", "source", "repo");
    const right = join(dataDir, "other");
    mkdirSync(left, { recursive: true });
    mkdirSync(right);
    mkdirSync(join(dataDir, "ws", "reports"));
    writeFileSync(join(dataDir, "ws", "reports", "report"), "result");
    writeFileSync(join(left, "a"), "source");
    writeFileSync(join(left, "b"), "share");
    linkSync(join(left, "a"), join(left, "hard"));
    linkSync(join(left, "b"), join(right, "hard"));
    symlinkSync(dataDir, join(left, "cycle"), "junction");
    symlinkSync(join(dataDir, "ws"), join(dataDir, "alias"), "junction");
    const config = parsePluginPlatformConfig(JSON.stringify({ plugin_platform: {
      schema_version: "1.0.0", defaults: {}, workspaces: {
        ws: { git_repositories: { repo: left } }, two: { git_repositories: { other: right, missing: join(dataDir, "unavailable") } },
        alias: { git_repositories: { repo: join(dataDir, "alias", "source", "repo") } },
      },
    } }));
    const stats = await measureWorkspaceFiles({
      dataDir, configDir: dataDir, now: Date.now,
      scopeUsage: () => ({ at: Date.now(), bytes: new Map([["timeline:ws:1", 321], ["resources:ws:repo", 19]]) }),
    }, config, new AbortController().signal);
    expect(stats.byWorkspace.get("ws")).toMatchObject({
      partial: false, total: 352, bytes: { repository: 6, improvement: 6, replay: 321, artifacts: 19 },
    });
    expect(stats.byWorkspace.get("two")).toMatchObject({ partial: true, total: 0 });
    expect(stats.byWorkspace.get("alias")).toMatchObject({ partial: true, total: 0 });
    expect(stats.byWorkspace.get("ws")?.repositories).toEqual([{ id: "repo", bytes: 6 }]);
    expect(stats.shared).toBe(5);
  } finally { rmSync(dataDir, { recursive: true, force: true }); }
});

it("paginates authorized projects and runs, summarizes formal findings and counts cache hits only once", async () => {
  const dataDir = temp();
  const now = Date.now();
  const platformConfig = parsePluginPlatformConfig(JSON.stringify({ plugin_platform: {
    schema_version: "1.0.0", defaults: {}, workspaces: { one: {}, two: { git_repositories: { repo: join(dataDir, "repo") } }, hidden: {} },
  } }));
  const server = await createPluginPlatformServer({ dataDir, platformConfig, now: () => now,
    auth: { users: [], apiTokens: [{ tokenId: "stats", tokenSha256: hashApiToken("stats"), audience: "admin-api",
      workspaces: ["one", "two"], scopes: ["workspace_admin", "config:read", "review:read"] }] },
  });
  try {
    const get = (query: string) => fetch(server.url + "/api/admin/workspaces?" + query, {
      headers: { authorization: "Bearer stats", "x-aicr-workspace": "one" },
    });
    const mutations = ["two", "two", "two", "one", "hidden"].flatMap((workspaceUid, i) => {
      const runId = "r" + i;
      const createdAt = now - (i === 3 ? 2 * 86_400_000 : i * 1_000) - 100;
      return [
        { collection: "review_run", op: "put" as const, key: runId, value: {
          workspaceUid, runId, createdAt, updatedAt: createdAt + 80, status: "completed", intent: { repositoryId: "repo", targetId: runId },
          revisions: { headRevision: "head" }, ...(i === 2 ? {} : { report: {
            runId, revision: "head", committedAt: createdAt + 80, reportId: "report-" + runId, summary: "review",
            findings: i === 1 ? [{ title: "bug", file: "main.ts", severity: "high" }] : [],
          } }),
        } },
        { collection: "model_physical_call", op: "put" as const, key: runId, value: {
          workspaceUid, runId, startedAt: createdAt, usage: { inputTokens: 10, outputTokens: 4, cacheReadTokens: 8, currency: "USD", costMicros: 30 },
        } },
      ];
    });
    await server.storage.stateStore.commit({ preconditions: [], mutations: [...mutations,
      { collection: "wiki_entry_history", key: "two:formal:x", op: "put", value: { entry: "知识" } },
      { collection: "chain_evaluation", key: "a", op: "put", value: { workspaceUid: "two" } },
      { collection: "chain_evaluation", key: "b", op: "put", value: { workspaceUid: "hidden" } },
    ] }, createTestCall());
    const url = "view=usage&sort=tokens&window=24h&limit=1";
    const first = await (await get(url)).json() as WorkspacePage;
    expect(first).toMatchObject({ total: 2, pages: 2, totals: { tokens: 42, runs: 3 }, workspaces: [{
      workspaceId: "two", usage: { tokens: { total: 42, cacheRead: 24, costMicros: { USD: 90 } },
        runs: { completed: 3, lgtm: 1, findings: 1, severity: { high: 1 }, durationMs: 240 } },
    }] });
    expect(first.sharedBytes).toBeUndefined();
    expect(first.workspaces[0]?.usage?.projects).toMatchObject([{ id: "repo", runs: { total: 3 }, tokens: { total: 42 } }]);
    let measured = first;
    for (let wait = 0; wait < 20 && measured.measuring; wait++) {
      await new Promise((done) => setTimeout(done, 20));
      measured = await (await get(url)).json() as WorkspacePage;
    }
    expect(measured.workspaces[0]?.usage?.storage?.logical).toEqual({
      knowledge: Buffer.byteLength(JSON.stringify({ entry: "知识" })),
      improvement: Buffer.byteLength(JSON.stringify({ workspaceUid: "two" })), config: 0,
    });
    expect(first.workspaces[0]?.usage?.trend.reduce((sum, row) => sum + row.tokens, 0)).toBe(42);
    expect(await (await get(url + "&page=2")).json()).toMatchObject({ workspaces: [{ workspaceId: "one", usage: { runs: { total: 0 } } }] });
    expect(await (await get("view=usage&window=7d&q=one")).json()).toMatchObject({ total: 1, totals: { runs: 1 } });
    expect(await (await get("view=usage&q=hidden")).json()).toMatchObject({ total: 0, totals: { runs: 0 } });
    const result = await (await get("view=runs")).json() as { items: { workspaceUid: string }[] };
    expect(result.items.map((row) => row.workspaceUid)).toEqual(["two", "two", "two", "one"]);
    expect((await get("view=usage&limit=0")).status).toBeGreaterThanOrEqual(400);
  } finally {
    await server.stop();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

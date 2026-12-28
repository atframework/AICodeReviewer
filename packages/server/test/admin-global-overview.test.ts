import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";

import { expect, it, vi } from "vitest";

import { hashApiToken } from "@aicr/plugin-auth-local";
import type { AdminGlobalOverview, AdminOverviewView } from "@aicr/plugin-sdk/browser";
import { createTestCall, createTestScope } from "@aicr/plugin-sdk/testing";
import { parsePluginPlatformConfig, resolveBackgroundBudgetPolicy, toUtcDateString } from "@aicr/runtime";

import { pollKey, pollP4 } from "../src/bootstrap/p4-polling.js";
import type * as Polling from "../src/bootstrap/p4-polling.js";
import { createPluginPlatformServer } from "../src/bootstrap/platform-bootstrap.js";

vi.mock("../src/bootstrap/p4-polling.js", async (original) => ({
  ...await original<typeof Polling>(), pollP4: vi.fn().mockResolvedValue(undefined),
}));

it("scopes recent reviews, daily spend, P4 and dead letters without reading each run or queue payload", async () => {
  mkdirSync("build/tmp", { recursive: true });
  const dataDir = mkdtempSync(join("build/tmp", "overview-"));
  const now = Date.now();
  const utcDate = toUtcDateString(now);
  const { currency } = resolveBackgroundBudgetPolicy();
  const repo = { port: "127.0.0.1:1", user: "fixture", stream_name: "//d/main", depot_prefix: "//d/main",
    polling: { interval_seconds: 60 } };
  const platformConfig = parsePluginPlatformConfig(JSON.stringify({ plugin_platform: {
    schema_version: "1.0.0", defaults: {}, workspaces: {
      one: {}, two: { p4_repositories: { streams: repo, depot: repo } }, hidden: { p4_repositories: { private: repo } },
    },
  } }));
  let clock = now - 181_000;
  const server = await createPluginPlatformServer({ dataDir, platformConfig, now: () => clock,
    auth: { users: [], apiTokens: [{ tokenId: "overview", tokenSha256: hashApiToken("overview"), audience: "admin-api",
      workspaces: ["one", "two"], scopes: ["workspace_admin", "config:read", "review:read"] }] },
  });
  try {
    const { queue, stateStore } = server.storage;
    const get = (ws: string, all = true) => fetch(server.url + "/api/admin/overview" + (all ? "?scope=all" : ""), {
      headers: { authorization: "Bearer overview", "x-aicr-workspace": ws },
    });
    const callFor = (ws: string) => createTestCall({ scope: createTestScope({ workspaceUid: ws, workspaceId: ws }) });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      vi.mocked(pollP4).mockRejectedValueOnce(new Error("checkpoint conflict"));
      await server.backgroundWorker.runOnce();
      expect(vi.mocked(pollP4).mock.calls.map(([input]) => input.repo)).toEqual(["streams", "depot", "private"]);
      expect(log).toHaveBeenCalledWith("source_poll_checkpoint_failed");
    } finally { log.mockRestore(); }
    clock = now;
    const initial = await (await get("one")).json() as AdminGlobalOverview;
    expect(initial.alerts.filter((alert) => alert.code === "errors.p4_poll_stale")).toHaveLength(2);
    for (const workspaceUid of ["one", "two", "hidden"]) {
      const call = callFor(workspaceUid);
      const cost = workspaceUid === "one" ? 10 : workspaceUid === "two" ? 20 : 80;
      const run = (id: string, at: number, extra: object = {}) => {
        const runId = workspaceUid + "-" + id;
        return { collection: "review_run", op: "put" as const, key: runId, value: { runId, workspaceUid,
          createdAt: at, updatedAt: at, status: "completed", intent: { targetId: "123", repositoryId: "streams" },
          revisions: { headRevision: "head" }, report: { runId, reportId: "rpt-" + runId, revision: "head",
            summary: "not included", committedAt: at, findings: [{ file: "main", title: "bug", severity: "high" }] }, ...extra } };
      };
      await stateStore.commit({ preconditions: [], mutations: [
        run("today", now - cost), run("old", now - 8 * 86_400_000), run("shadow", now, { comparison: {} }),
        { collection: "background_budget", key: workspaceUid + ":" + utcDate + ":" + currency, op: "put",
          value: { workspaceUid, utcDate, currency, formalSettledMicros: cost, unknownCostCalls: cost === 10 ? 0 : 2,
            calls: {}, backgroundSettledByPurpose: { maintenance: 0, experiment: 0, evaluation: 0 },
            backgroundReservedByPurpose: { maintenance: 0, experiment: 0, evaluation: 0 } } },
        ...Object.entries(platformConfig.plugin_platform.workspaces[workspaceUid]!.p4_repositories ?? {}).map(([id, binding]) =>
          ({ ...pollKey(workspaceUid, id, binding), op: "put" as const, value: { at: id === "depot" ? now : now - 181_000 } })),
      ] }, call);
      await queue.enqueue({ topic: "test", key: "job-" + workspaceUid, dueAt: 0, payload: { marker: "not included" } }, call);
      const { leaseId, fence } = (await queue.claim({ holderId: workspaceUid, topics: ["test"], ttlMs: 60_000 }, call))!;
      await queue.deadLetter({ leaseId, fence, reasonCode: "test" }, call);
    }
    const read = vi.spyOn(stateStore, "readMany");
    const inspect = vi.spyOn(queue, "inspect");
    const list = vi.spyOn(server.pipeline, "listRuns");
    const all = await (await get("one")).json() as AdminGlobalOverview;
    expect(all).toMatchObject({
      scope: "all", health: { authorizedWorkspaceCount: 2 }, costs: [{ currency, formalSettledMicros: 30 }],
      runs: { total: 2, totalFindings: 2, recent: [{ workspaceUid: "one" }, { workspaceUid: "two" }] }, queue: { dead: 2 },
    });
    expect(all.alerts).toHaveLength(4);
    expect(all.alerts).toEqual(expect.arrayContaining([
      expect.objectContaining({ workspaceUid: "one", code: "dead_letter_jobs", count: 1 }),
      expect.objectContaining({ workspaceUid: "two", code: "dead_letter_jobs", count: 1 }),
      expect.objectContaining({ workspaceUid: "two", code: "errors.p4_poll_stale", repositoryId: "streams" }),
      expect.objectContaining({ workspaceUid: "two", code: "pending_cost_calls", count: 2 }),
    ]));
    expect(JSON.stringify(all)).not.toMatch(/hidden|private|not included/u);
    expect(list).not.toHaveBeenCalled();
    expect(inspect.mock.calls.filter(([q]) => q.summaryOnly)).toHaveLength(1);
    for (const collection of ["p4_review_poll", "background_budget"]) {
      const batches = read.mock.calls.filter(([input]) => input.collection === collection);
      expect(batches).toHaveLength(1);
      expect(batches[0]![0].keys).toHaveLength(2);
    }
    expect((await get("hidden")).status).toBe(403);
    const local = await (await get("two", false)).json() as AdminOverviewView;
    expect(local).toMatchObject({ workspaceUid: "two", queue: { dead: 1 }, budget: { formalSettledMicros: 20 } });
    expect(local.alerts).toContainEqual(expect.objectContaining({ code: "errors.p4_poll_stale", repositoryId: "streams" }));
    const binding = platformConfig.plugin_platform.workspaces.two!.p4_repositories!.streams!;
    await stateStore.commit({ preconditions: [], mutations: [
      { ...pollKey("two", "streams", binding), op: "put", value: { at: now } },
    ] }, callFor("two"));
    expect((await (await get("two")).json() as AdminGlobalOverview).alerts).toHaveLength(3);
    for (const ws of ["two", "hidden"]) {
      const call = callFor(ws);
      await queue.enqueue({ topic: "hold", key: "storage-" + ws, dueAt: 0, payload: {} }, call);
      const { leaseId, fence } = (await queue.claim({ holderId: ws, topics: ["hold"], ttlMs: 60_000 }, call))!;
      await queue.retry({ leaseId, fence, defer: true, reasonCode: "errors.codegraph_storage_low", nextDueAt: now + 60_000 }, call);
    }
    for (const page of [await get("one"), await get("two", false)]) {
      const overview = await page.json() as AdminOverviewView;
      expect(overview.alerts.filter(alert => alert.code === "codegraph_storage_low")).toEqual([
        expect.objectContaining({ workspaceUid: "two", count: 1, level: "warn" }),
      ]);
    }
  } finally {
    await server.stop();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

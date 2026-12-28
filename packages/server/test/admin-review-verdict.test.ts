import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";

import { expect, it, vi } from "vitest";

import { hashApiToken } from "@aicr/plugin-auth-local";
import type { WorkspaceId, WorkspaceUid } from "@aicr/plugin-sdk";
import { createTestCall, createTestScope } from "@aicr/plugin-sdk/testing";
import type { ReviewRunRecord } from "@aicr/review";

import { createPluginPlatformServer } from "../src/bootstrap/platform-bootstrap.js";
import { summarizeReview } from "../src/bootstrap/review-verdict.js";

const workspace = "default";
const now = Date.now();
function run(runId: string, committedAt: number, levels: string[] = []) {
  return {
    runId, workspaceUid: workspace, intent: { sourceInstanceId: "github", repositoryId: "org/repo", targetKind: "pull_request", targetId: "42" },
    revisions: { headRevision: "sha", repositoryId: "org/repo" }, status: "completed", outputTargets: [], createdAt: committedAt - 1,
    report: { runId, committedAt, reportId: "rpt-" + runId, revision: "sha", summary: "private review details",
      findings: levels.map((severity, i) => ({ title: "title-" + i, file: "file.ts", line: i + 1, severity, description: "private" })) },
  };
}

it("requires a committed, complete formal review before showing LGTM", () => {
  const complete = run("r", now);
  const verdict = (updates: object) => summarizeReview({ ...complete, ...updates } as unknown as ReviewRunRecord).verdict;
  expect(verdict({})).toBe("lgtm");
  for (const report of [undefined, {}, { ...complete.report, findings: null }, { ...complete.report, summary: "" },
    { ...complete.report, revision: "unrelated" }, { ...complete.report, runId: "unrelated" },
    { ...complete.report, issueTriage: true }, { ...complete.report, findings: [{ severity: "unknown" }] }]) {
    expect(verdict({ report })).toBe("unavailable");
  }
  expect(verdict({ errorCode: "parse_error" })).toBe("unavailable");
  expect(verdict({ comparison: {} })).toBe("unavailable");
  expect(verdict({ report: { ...complete.report, skippedReason: "not_applicable" } })).toBe("skipped");
  expect(verdict({ report: { ...complete.report, uncoveredNodes: ["verify"] } })).toBe("partial");
  expect(verdict({ report: { ...complete.report, coverageGaps: [{}] } })).toBe("partial");
  expect(verdict({ status: "cancelled" })).toBe("cancelled");
  expect(verdict({ status: "failed" })).toBe("failed");
  expect(verdict({ status: "running" })).toBe("pending");
  const broken = run("bad-row", now, ["critical", "invalid"]);
  expect(summarizeReview(broken as unknown as ReviewRunRecord)).toMatchObject({
    verdict: "unavailable", total: 0, severity: { critical: 0 },
  });
});

it("joins committed results and receipts on both Admin endpoints, filters before paging, isolates workspaces and reuses unchanged projections", async () => {
  const root = "build/tmp/goal1228/verdict";
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, "admin-"));
  const token = "admin-verdict-fixture";
  const server = await createPluginPlatformServer({
    dataDir: dir, modelEndpoint: { baseUrl: "http://127.0.0.1:19999", apiKey: "unused" },
    auth: { users: [], apiTokens: [{ tokenId: "reader", tokenSha256: hashApiToken(token), audience: "admin-api",
      workspaces: [workspace], scopes: ["workspace_viewer"] }] },
  });
  try {
    const { stateStore, queue } = server.storage;
    const call = createTestCall({ scope: createTestScope({ workspaceUid: workspace as WorkspaceUid, workspaceId: workspace as WorkspaceId }) });
    const first = run("round-1", now - 300, ["low", "high"]);
    const second = run("round-2", now - 200, ["critical"]);
    const third = run("round-3", now - 100);
    await server.timelineStore.initRun({ runId: second.runId, workspaceUid: workspace as WorkspaceUid }, call);
    const foreign = { ...run("hidden", now, ["critical"]), workspaceUid: "foreign" };
    const receipt = (id: string, runId: string, state: string) => ({
      collection: "review_delivery", op: "put" as const, key: runId + ":" + id,
      value: { workspaceUid: workspace, runId, state, target: { destination: id } },
    });
    await stateStore.commit({ preconditions: [], mutations: [
      ...[first, second, third, foreign].flatMap((r, i) => [
        { collection: "review_run", op: "put" as const, key: r.runId, value: r },
        { collection: "admin_ingress_events", op: "put" as const, key: r.workspaceUid + ":z" + i,
          value: { workspaceUid: r.workspaceUid, runId: r.runId, at: r.report.committedAt, scope: "shared", status: "accepted", eventId: "e" + i } },
      ]),
      ...Array.from({ length: 205 }, (_, i) => ({ collection: "admin_ingress_events", op: "put" as const, key: "default:a" + i,
        value: { workspaceUid: workspace, eventId: "a" + i, at: now - 1000 - i, status: "ignored" } })),
      receipt("chat", "round-2", "confirmed"), receipt("repo", "round-2", "rejected"), receipt("repo", "round-3", "rejected"),
    ] }, call);
    for (const r of [first, second, third]) {
      await queue.enqueue({ topic: "fixture", key: r.runId, payload: { runId: r.runId }, dueAt: now + 60_000 }, call);
    }
    await queue.enqueue({ topic: "review.deliver", key: "round-2:chat", payload: { deliveryId: "round-2:chat" }, dueAt: now + 60_000 }, call);
    await queue.enqueue({ topic: "fixture", key: foreign.runId, payload: { runId: foreign.runId }, dueAt: now + 60_000 },
      createTestCall({ scope: createTestScope({ workspaceId: "foreign" as WorkspaceId, workspaceUid: "foreign" as WorkspaceUid }) }));
    const get = async (path: string) => {
      const response = await fetch(server.url + "/api/admin/" + path, { headers: { authorization: "Bearer " + token } });
      expect(response.status).toBe(200);
      return response.json();
    };
    const read = vi.spyOn(stateStore, "readMany");
    const events = await get("events?scope=all&limit=2&sort=severity-desc");
    expect(events).toMatchObject({ total: 208, next: "2", items: [
      { runId: second.runId, review: { verdict: "findings", severity: { critical: 1, medium: 0 }, delivery: "partial",
        round: 2, changes: { added: 0, retained: 1, absent: 1 } } },
      { runId: first.runId, review: { total: 2, severity: { high: 1, low: 1 } } },
    ] });
    expect(JSON.stringify(events)).not.toContain("private");
    expect(read).toHaveBeenCalledTimes(2);
    expect(await get("events?scope=all&verdict=unavailable")).toMatchObject({ total: 0 });
    expect(await get("events?scope=all&sort=severity-desc&limit=1&cursor=2")).toMatchObject({
      items: [{ runId: third.runId, review: { verdict: "lgtm", delivery: "failed" } }],
    });
    expect(await get("queue?scope=all&severity=critical&minIssues=1&maxIssues=1")).toMatchObject({
      total: 2, canManage: false, summary: { queued: 4 }, items: [
        { runId: second.runId, review: { delivery: "partial" } }, { runId: second.runId, review: { total: 1 } },
      ],
    });
    expect(await get("queue?scope=workspace&sort=count-desc&limit=1")).toMatchObject({ items: [{ runId: first.runId }] });
    expect(await get("queue?q=round-3")).toMatchObject({ total: 1, items: [{ runId: third.runId }] });
    expect(read).toHaveBeenCalledTimes(2);
    await stateStore.commit({ preconditions: [], mutations: [receipt("repo", "round-3", "confirmed")] }, call);
    expect(await get("events?verdict=lgtm")).toMatchObject({ total: 1, items: [{ review: { delivery: "published" } }] });
    expect(read).toHaveBeenLastCalledWith({ collection: "review_delivery", keys: ["round-3:repo"] }, expect.anything());
    expect(await get("runs/round-2/report")).toMatchObject({ report: { findings: [{ description: "private" }] } });
  } finally {
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

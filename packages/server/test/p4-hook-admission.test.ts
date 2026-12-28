import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

import { expect, it, vi } from "vitest";

import { hashApiToken } from "@aicr/plugin-auth-local";
import { createTestCall } from "@aicr/plugin-sdk/testing";
import type * as Perforce from "@aicr/plugin-vcs-p4";
import type { ReviewRunRecord } from "@aicr/review";
import { parsePluginPlatformConfig } from "@aicr/runtime";

import { INGRESS_EVENTS_COLLECTION } from "../src/bootstrap/admin-observability.js";
import { pollKey, type P4PollState } from "../src/bootstrap/p4-polling.js";
import { createPluginPlatformServer } from "../src/bootstrap/platform-bootstrap.js";

const command = vi.hoisted(() => vi.fn<Perforce.P4CommandRunner>());
vi.mock("@aicr/plugin-vcs-p4", async (original) => {
  const p4 = await original<typeof Perforce>();
  return { ...p4, createP4RevisionSource: (config: Perforce.P4RevisionSourceConfig) =>
    p4.createP4RevisionSource({ ...config, runCommand: command }) };
});

it("routes the p4-trigger.sh payload with the machine key only to its authorized, unambiguous binding", async () => {
  const root = resolve("build/tmp");
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, "aicr-p4-trigger-"));
  const repo = { port: "127.0.0.1:1", user: "fixture", stream_name: "//stream/main", depot_prefix: "//stream/main/src" };
  const token = (id: string, ws: string, scopes: string[]) => ({
    tokenId: id, tokenSha256: hashApiToken(id), audience: "machine-api", workspaces: [ws], scopes,
  });
  const server = await createPluginPlatformServer({
    dataDir: dir, auth: { users: [], apiTokens: [
      token("writer", "ws", ["review:create"]), token("viewer", "ws", ["review:read"]), token("other", "elsewhere", ["review:create"]),
    ] },
    platformConfig: parsePluginPlatformConfig(JSON.stringify({ plugin_platform: {
      schema_version: "1.0.0", defaults: {}, workspaces: { ws: { p4_repositories: { project: repo } } },
    } })),
  });
  try {
    const admit = vi.spyOn(server.pipeline, "submitReview").mockResolvedValue({
      runId: "run-1", deduplicated: false,
    } as Awaited<ReturnType<typeof server.pipeline.submitReview>>);
    const post = (key: string, payload = {}, path = "/triggers/p4") => fetch(server.url + path, {
      method: "POST", headers: { "Content-Type": "application/json", "X-API-Key": key },
      body: JSON.stringify({ change: "421", client: "submission", user: "author", files: [], ...payload }),
    });
    for (const key of ["", "invalid", "viewer", "other"]) expect((await post(key)).status).toBeGreaterThanOrEqual(400);
    expect((await post("writer", { depot_path: "//unrelated" })).status).toBeGreaterThanOrEqual(400);
    expect((await post("writer", { stream: repo.stream_name, depot: "//unrelated" })).status).toBeGreaterThanOrEqual(400);
    expect(admit).not.toHaveBeenCalled();
    expect((await post("writer")).status).toBe(202);
    expect(admit).toHaveBeenCalledWith(expect.objectContaining({
      principal: expect.objectContaining({ domain: "api_token", scopes: ["review:create", "workspace:ws"] }),
      workspaceUid: "ws", intent: expect.objectContaining({
        repositoryId: "project", sourceInstanceId: "p4-hook", sourceEventId: "p4:421:committed", headRef: "@421",
        committer: { username: "author" },
      }),
    }));
    expect((await post("writer", { depot_path: repo.depot_prefix }, "/triggers/ws/p4")).status).toBe(202);
    expect((await post("writer", { stream: repo.stream_name })).status).toBe(202);
  } finally {
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("admits P4 hooks and polls against the same submitted inventory, then replays without reading the source", async () => {
  const root = resolve("build/tmp");
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, "aicr-p4-inventory-"));
  const stream = "//depot/main";
  const config = parsePluginPlatformConfig(JSON.stringify({ plugin_platform: {
    schema_version: "1.0.0", defaults: {}, workspaces: { ws: { p4_repositories: { project: {
      port: "127.0.0.1:1", user: "reviewer", stream_name: stream, depot_prefix: stream,
      polling: { start_after: 0 },
      fixed_view: { client: "aicr-fixed-test", mappings: [stream + "/... //aicr-fixed-test/...",
        "-" + stream + "/skip/... //aicr-fixed-test/skip/..."], limits: [{ pattern: stream + "/old/...", change: "1" }] },
    } } } },
  } }));
  command.mockImplementation(async (args) => {
    if (args.includes("%change%")) return Buffer.from(args.includes("-r") ? "2\n3\n4\n5" : "5");
    if (args.includes("changes")) return Buffer.from("");
    expect(args.slice(-5, -1)).toEqual(["-Mj", "-ztag", "describe", "-s"]);
    const change = args.at(-1)!;
    const depot = [undefined, "//depot/other", stream + "/skip", stream + "/old"][Number(change)] ?? stream;
    return Buffer.from(JSON.stringify({ change, user: "author-" + change, status: "submitted", depotFile0: depot + "/a.cpp" }));
  });
  const server = await createPluginPlatformServer({
    dataDir: dir, platformConfig: config, modelEndpoint: { baseUrl: "http://127.0.0.1:1", apiKey: "unused" },
    auth: { users: [], apiTokens: [{ tokenId: "writer", tokenSha256: hashApiToken("writer"),
      audience: "machine-api", workspaces: ["ws"], scopes: ["review:create"] }] },
  });
  try {
    vi.spyOn(server.pipeline, "processNextJob").mockResolvedValue({ processed: false });
    const post = (change: string) => fetch(server.url + "/triggers/p4", {
      method: "POST", headers: { "Content-Type": "application/json", "X-API-Key": "writer" },
      body: JSON.stringify({ change, client: "submission", user: "reported", files: [stream + "/a.cpp"] }),
    });
    for (const change of ["1", "2", "3"]) {
      const ignored = await post(change);
      expect(ignored.status).toBe(200);
      expect(await ignored.json()).toMatchObject({ accepted: false, state: "ignored", reasonCode: "p4_outside_view" });
    }
    const accepted = await post("4");
    expect(accepted.status).toBe(202);
    const { receiptId } = await accepted.json() as { receiptId: string };
    await server.backgroundWorker.runOnce();
    const store = server.storage.stateStore;
    const call = createTestCall();
    const binding = config.plugin_platform.workspaces["ws"]!.p4_repositories!["project"]!;
    const state = (await store.read<P4PollState>(pollKey("ws", "project", binding), call))!.value;
    expect(state).toMatchObject({ cursor: 5, filtered: 2, reviewed: 2, history: [
      { change: 5, status: "accepted" }, { change: 4, status: "existing", runId: receiptId },
      { change: 3, status: "outside_view" }, { change: 2, status: "outside_view" },
    ] });
    const runs = await store.scan<ReviewRunRecord>({ collection: "review_run", limit: 10 }, call);
    expect(runs.items).toHaveLength(2);
    for (const { value } of runs.items) {
      expect(value.intent.committer?.username).toBe("author-" + value.intent.targetId);
    }
    // Simulate losing only the poll checkpoint after the queue and event commits.
    await store.commit({ preconditions: [], mutations: [{ ...pollKey("ws", "project", binding), op: "delete" }] }, call);
    await server.backgroundWorker.runOnce();
    command.mockReset().mockRejectedValue(new Error("source unavailable"));
    for (const event of state.history.slice(0, 2)) {
      const replay = await post(String(event.change));
      expect(replay.status).toBe(200);
      expect(await replay.json()).toMatchObject({ receiptId: event.runId });
    }
    expect(command).not.toHaveBeenCalled();
    const events = await store.scan<{ method: string; reasonCode?: string; status: string; runId?: string }>({
      collection: INGRESS_EVENTS_COLLECTION, limit: 20,
    }, call);
    expect(events.items.filter(({ value }) => value.method === "POLL").map(({ value }) => value.runId))
      .toEqual([state.history[0]!.runId]);
    const ignored = events.items.filter(({ value }) => value.reasonCode === "p4_outside_view");
    expect(ignored).toHaveLength(3);
    for (const { value } of ignored) {
      expect(value.status).toBe("ignored");
      expect(value.runId).toBeUndefined();
    }
  } finally {
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

import { randomUUID } from "node:crypto";

import { expect, it, vi } from "vitest";

import { createCodeGraphPlugin } from "@aicr/plugin-knowledge-codegraph";
import { createLlmWikiBundle } from "@aicr/plugin-knowledge-llm-wiki";
import { digestStructured, type WorkspaceId, type WorkspaceUid } from "@aicr/plugin-sdk";
import type { RevisionSet, RevisionSource } from "@aicr/plugin-sdk/contracts/source";
import type { OutboxEntry, Queue, StateStore } from "@aicr/plugin-sdk/contracts/storage";
import { createTestCall, createTestScope } from "@aicr/plugin-sdk/testing";
import { createPostgresStorageBundle } from "@aicr/plugin-storage-postgres";
import { createSqliteStorageBundle } from "@aicr/plugin-storage-sqlite";
import { createObservabilityBundle } from "@aicr/plugin-telemetry-observability";
import { parsePluginPlatformConfig, resolveWorkspacePlatformConfig } from "@aicr/runtime";

import { configureRevisionSources } from "../src/bootstrap/revision-sources.js";
import { configureKnowledgeRead } from "../src/workers/knowledge-read.js";

const workspaceUid = "work" as WorkspaceUid;
const call = createTestCall({ scope: createTestScope({ workspaceUid, workspaceId: "work" as WorkspaceId }) });
const host = createTestCall({ scope: createTestScope({ workspaceId: "system" as WorkspaceId }) });
const time = Date.now();
const now = () => time;
const topic = "knowledge.build_codegraph";
const git: RevisionSet = { kind: "git", repositoryId: "repo", baseRevision: "a".repeat(40),
  headRevision: "b".repeat(40), viewDigest: "view-b", headTimestampMs: 1, parentRevisions: ["old"] };

function fixture({ stateStore, queue }: { stateStore: StateStore; queue: Queue }, now = () => time) {
  const config = parsePluginPlatformConfig(JSON.stringify({ plugin_platform: {
    schema_version: "1.0.0", host: {}, defaults: { knowledge: {
      enabled_kbs: ["@aicr/plugin-knowledge-llm-wiki", "@aicr/plugin-knowledge-codegraph"], fusion: { strategy: "weighted_rrf" },
    } }, workspaces: { work: {
      git_repositories: { repo: "." }, svn_repositories: { svn: "file:///fixture" },
      p4_repositories: { p4: { port: "127.0.0.1:1", user: "test", depot_prefix: "//depot/main", stream_name: "//depot/main" } },
    } },
  } }));
  const settings = resolveWorkspacePlatformConfig(config, workspaceUid);
  const vcs = configureRevisionSources({ config, configDir: ".", dataDir: "build/tmp", now });
  const graph = createCodeGraphPlugin({ rootDir: "build/tmp", now });
  const access = { authorized: true };
  const listTree = vi.fn<RevisionSource["listTree"]>(async ({ pin }) => ({ snapshot: pin.version, items: [], truncated: false }));
  const materialize = vi.fn<RevisionSource["materialize"]>(async ({ snapshot }) => ({
    treeId: "tree", rootRef: "test", snapshotDigest: snapshot, readOnly: true,
  }));
  const release = vi.fn<RevisionSource["release"]>(async () => ({
    id: "tree", operationId: "test", state: "confirmed", at: now(), digest: "test",
  }));
  const build = vi.spyOn(graph.indexer, "build").mockImplementation(async ({ version, knowledgeScope }) => ({
    indexId: "test-index", source: "tree", permissionPartition: knowledgeScope!, parserVersion: "test",
    manifestDigest: "manifest", syncedRevision: version,
  }));
  const expire = vi.spyOn(graph.indexer, "expire");
  const worker = configureKnowledgeRead({
    stateStore, queue, now, graph, source: { ...vcs.source, listTree, materialize, release },
    resolveConfig: () => settings, bindingDigest: vcs.bindingDigest, authorizationGeneration: () => "test",
    isAuthorized: () => access.authorized, wiki: createLlmWikiBundle({ stateStore, now }), telemetry: createObservabilityBundle().telemetry,
  });
  // Like ReviewPipeline.submitReview, admission is one transaction. A real
  // outbox conflict must roll back both the run and its execution request.
  const admit = (id: string, outbox: readonly OutboxEntry[]) => stateStore.commit({
    preconditions: [], mutations: [{ collection: "review_run", key: id, op: "put", value: { runId: id } }],
    outbox: [{ topic: "review.execute", key: "exec:" + id, payload: { workspaceUid, runId: id }, dueAt: now() }, ...outbox],
  }, call);
  return { access, graph, listTree, materialize, release, build, expire, admit,
    pin: (revisions: RevisionSet) => worker.pin(revisions, call, revisions.headRevision),
    process: () => worker.processNext(randomUUID(), host), jobs: async () => (await queue.inspect!({ workspaceUid }, call)).items };
}

const pg = process.env["AICR_PG_TEST_URL"];
for (const backend of ["sqlite", "postgres"] as const) {
  it.skipIf(backend === "postgres" && !pg)("defers low-disk indexes without charging attempts on " + backend, async () => {
    let clock = time;
    const db = backend === "sqlite" ? createSqliteStorageBundle({ dbPath: ":memory:", now: () => clock })
      : createPostgresStorageBundle({ connectionString: pg!, namespace: "graph-" + randomUUID(), now: () => clock });
    try {
      if ("ensureSchema" in db) await db.ensureSchema();
      const f = fixture(db, () => clock);
      const disk = vi.spyOn(f.graph, "storage").mockResolvedValue({ total: 10_000, available: 900 });
      const inspect = () => db.queue.inspect!({ workspaces: [workspaceUid], summaryOnly: true,
        waitingReason: "errors.codegraph_storage_low" }, call);
      await f.admit("one", (await f.pin(git)).outbox);
      for (let attempt = 0; attempt < 7; attempt++) {
        await f.process();
        expect(await f.process()).toEqual({ processed: false });
        expect(await inspect()).toMatchObject({ summary: { queued: 1, retrying: 1, dead: 0 },
          waitingByWorkspace: [{ workspace: "work", count: 1 }] });
        expect((await f.jobs()).find(job => job.topic === topic)).toMatchObject({ attempts: 0, lastReason: "errors.codegraph_storage_low" });
        clock += 1_800_000;
      }
      expect(f.listTree).not.toHaveBeenCalled();
      disk.mockResolvedValue({ total: 10_000, available: 3_000 });
      await f.process();
      expect(f.build).toHaveBeenCalledOnce();
      expect((await inspect()).waitingByWorkspace).toEqual([]);
      expect((await f.jobs()).find(job => job.topic === topic)).toMatchObject({ attempts: 1, status: "completed" });
      vi.spyOn(f.graph.indexer, "stats").mockResolvedValue({ files: 1, bytes: 1_200, builtAt: time });
      await f.admit("two", (await f.pin({ ...git, baseRevision: "c".repeat(40) })).outbox);
      await f.process();
      expect(f.materialize).toHaveBeenCalledOnce();
      expect((await inspect()).waitingByWorkspace).toHaveLength(1);
    } finally { await db.close(); }
  });

  it.skipIf(backend === "postgres" && !pg)("admits different heads alongside an older Base build exactly once on " + backend, async () => {
    const db = backend === "sqlite" ? createSqliteStorageBundle({ dbPath: ":memory:", now })
      : createPostgresStorageBundle({ connectionString: pg!, namespace: "graph-" + randomUUID(), now });
    try {
      if ("ensureSchema" in db) await db.ensureSchema();
      const f = fixture(db);
      const first = await f.pin(git);
      const second = await f.pin({ ...git, headRevision: "c".repeat(40), viewDigest: "view-c", isFork: true, headTimestampMs: 2 });
      const scope = first.plan.snapshots["llm-wiki"]!.scope;
      const oldKey = digestStructured([scope, git.baseRevision]);
      const old = { key: oldKey, topic, dueAt: time - 1, priority: -10,
        payload: { workspaceUid, scope, revision: git.baseRevision, binding: first.plan.binding, revisions: git } };
      await db.queue.enqueue(old, call);
      await Promise.all([f.admit("first", first.outbox), f.admit("second", second.outbox)]);
      expect(first.outbox).toHaveLength(1);
      expect(first.outbox).toEqual(second.outbox);
      expect(first.outbox[0]!.key).not.toBe(oldKey);
      expect((await f.jobs()).filter((job) => job.topic === "review.execute")).toHaveLength(2);
      expect((await f.jobs()).filter((job) => job.topic === topic)).toHaveLength(2);
      await Promise.all([f.process(), f.process()]);
      expect(await f.process()).toEqual({ processed: false });
      expect(f.build).toHaveBeenCalledTimes(1);
      expect(f.materialize.mock.calls[0]![0].snapshot).toBe(git.baseRevision);
      expect(f.release).toHaveBeenCalledTimes(1);
      const ready = await f.pin(git);
      expect(ready.outbox).toEqual([]);
      expect(ready.plan.snapshots.codegraph).toMatchObject({ snapshotId: "test-index", revision: git.baseRevision });
      expect((await f.pin({ ...git, baseRevision: "other" })).outbox[0]!.key).not.toBe(first.outbox[0]!.key);
      const poisoned = { ...first.outbox[0]!, payload: { unrelated: true } };
      await expect(f.admit("collision", [poisoned])).rejects.toMatchObject({ messageKey: "errors.queue_key_conflict" });
      expect(await db.stateStore.read({ collection: "review_run", key: "collision" }, call)).toBeNull();
    } finally { await db.close(); }
  });
}

it("checks storage again after listing and staging, then releases the tree on a capacity change", async () => {
  let clock = time;
  const db = createSqliteStorageBundle({ dbPath: ":memory:", now: () => clock });
  const f = fixture(db, () => clock);
  try {
    await f.admit("check", (await f.pin(git)).outbox);
    f.listTree.mockImplementation(async ({ pin }) => ({ snapshot: pin.version, truncated: false,
      items: [{ path: "file.ts", type: "file", size: 400, objectId: "pinned" }] }));
    const disk = vi.spyOn(f.graph, "storage").mockResolvedValue({ total: 10_000, available: 1_500 });
    await f.process();
    expect(f.materialize).not.toHaveBeenCalled();
    clock += 1_800_000;
    disk.mockResolvedValueOnce({ total: 10_000, available: 3_000 })
      .mockResolvedValueOnce({ total: 10_000, available: 3_000 })
      .mockResolvedValueOnce({ total: 10_000, available: 1_100 });
    await f.process();
    expect(f.release).toHaveBeenCalledOnce();
    expect(f.build).not.toHaveBeenCalled();
    expect((await f.jobs()).find(job => job.topic === topic)).toMatchObject({ attempts: 0, lastReason: "errors.codegraph_storage_low" });
  } finally { await db.close(); }
});

it("accounts for a CodeGraph deadline without publishing late work or looping on lease expiry", async () => {
  let clock = time;
  const db = createSqliteStorageBundle({ dbPath: ":memory:", now: () => clock });
  const controller = new AbortController();
  const f = fixture(db, () => clock);
  try {
    await f.admit("timeout", (await f.pin(git)).outbox);
    const timer = vi.spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
    const build = f.build.getMockImplementation()!;
    f.build.mockImplementation(async (...args) => {
      controller.abort(new DOMException("deadline", "TimeoutError"));
      return build(...args);
    });
    try {
      for (let i = 1; i <= 6; i++) {
        await f.process();
        expect((await f.jobs()).find((job) => job.topic === topic)).toMatchObject({
          status: i < 6 ? "retrying" : "dead", lastReason: "errors.codegraph_build_timeout", attempts: i,
        });
        clock += 60_000;
      }
      expect(f.expire).toHaveBeenCalledOnce();
      expect(f.release).toHaveBeenCalledOnce();
      expect((await db.stateStore.scan({ collection: "knowledge_codegraph_index" }, call)).items).toEqual([]);
    } finally { timer.mockRestore(); }
  } finally { await db.close(); }
});

it("forwards a lone pre-upgrade job to the Base queue without another review", async () => {
  const db = createSqliteStorageBundle({ dbPath: ":memory:", now });
  try {
    const f = fixture(db);
    const { plan, outbox } = await f.pin(git);
    const scope = plan.snapshots["llm-wiki"]!.scope;
    const key = digestStructured([scope, git.baseRevision]);
    await db.queue.enqueue({ topic, key, dueAt: time, priority: -10,
      payload: { workspaceUid, revisions: git, scope, revision: git.baseRevision, binding: plan.binding } }, call);
    await f.process();
    expect(f.listTree).not.toHaveBeenCalled();
    expect(await f.jobs()).toEqual(expect.arrayContaining([
      expect.objectContaining({ key, status: "completed" }),
      expect.objectContaining({ key: outbox[0]!.key, status: "queued" }),
    ]));
    await f.process();
    expect(f.build).toHaveBeenCalledTimes(1);
    expect(f.materialize.mock.calls[0]![0].snapshot).toBe(git.baseRevision);
    expect((await f.pin(git)).outbox).toEqual([]);
    expect(await f.process()).toEqual({ processed: false });
  } finally { await db.close(); }
});

it("preserves SVN subpaths and P4 views without carrying review-only revisions", async () => {
  const db = createSqliteStorageBundle({ dbPath: ":memory:", now });
  try {
    const f = fixture(db);
    const svn: RevisionSet = { kind: "svn", repositoryId: "svn", repositoryUuid: "uuid", repositoryPath: "trunk",
      baseRevision: "41", headRevision: "42", pegRevision: "42", viewDigest: "view-42" };
    const entry = (await f.pin(svn)).outbox[0]!;
    expect((await f.pin({ ...svn, headRevision: "43", pegRevision: "43", viewDigest: "view-43" })).outbox[0]).toEqual(entry);
    expect((await f.pin({ ...svn, repositoryPath: "other" })).outbox[0]!.key).not.toBe(entry.key);
    expect((await f.pin({ ...svn, repositoryUuid: "other" })).outbox[0]!.key).not.toBe(entry.key);
    expect(entry.payload).toMatchObject({ revisions: { repositoryPath: "trunk", repositoryUuid: "uuid", headRevision: "41" } });
    const p4: RevisionSet = { kind: "p4", repositoryId: "p4", streamName: "//depot/main", viewDigest: "fixed-view",
      baseRevision: "@41", headRevision: "@=42" };
    expect((await f.pin(p4)).outbox[0]!.payload).toMatchObject({ revisions: { viewDigest: "fixed-view", headRevision: "@41" } });
    expect((await f.pin({ ...p4, baseRevision: "@=42" })).outbox).toEqual([]);
  } finally { await db.close(); }
});

it.each(["before", "listing", "indexing"])("fences CodeGraph on workspace revocation during %s", async (stage) => {
  const db = createSqliteStorageBundle({ dbPath: ":memory:", now });
  try {
    const f = fixture(db);
    await f.admit("test", (await f.pin(git)).outbox);
    if (stage === "before") f.access.authorized = false;
    if (stage === "listing") f.listTree.mockImplementationOnce(async ({ pin }) => {
      f.access.authorized = false;
      return { snapshot: pin.version, items: [], truncated: false };
    });
    if (stage === "indexing") {
      const build = f.build.getMockImplementation()!;
      f.build.mockImplementationOnce(async (...args) => { f.access.authorized = false; return build(...args); });
    }
    await f.process();
    expect(f.listTree).toHaveBeenCalledTimes(stage === "before" ? 0 : 1);
    for (const action of [f.materialize, f.release, f.expire]) expect(action).toHaveBeenCalledTimes(stage === "indexing" ? 1 : 0);
    expect((await f.jobs()).find((job) => job.topic === topic)).toMatchObject({ status: "dead", lastReason: "codegraph_binding_changed" });
    expect((await db.stateStore.scan({ collection: "knowledge_codegraph_index" }, call)).items).toEqual([]);
  } finally { await db.close(); }
});

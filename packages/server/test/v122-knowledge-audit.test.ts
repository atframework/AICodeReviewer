import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

import { expect, it, vi } from "vitest";

import { buildKnowledgeScopeKey } from "@aicr/knowledge";
import { createLlmWikiBundle } from "@aicr/plugin-knowledge-llm-wiki";
import { loadBundledModelCatalog } from "@aicr/plugin-model-providers";
import { createSdkError, digestStructured, ErrorCode, type WorkspaceId, type WorkspaceUid } from "@aicr/plugin-sdk";
import type { ModelRequest } from "@aicr/plugin-sdk/contracts/model";
import type { Queue, StateStore } from "@aicr/plugin-sdk/contracts/storage";
import { createTestCall, createTestScope } from "@aicr/plugin-sdk/testing";
import { createFilesystemBlobStore } from "@aicr/plugin-storage-filesystem";
import { createPostgresStorageBundle } from "@aicr/plugin-storage-postgres";
import { createSqliteStorageBundle } from "@aicr/plugin-storage-sqlite";
import { createGitRevisionSource } from "@aicr/plugin-vcs-git";
import { BackgroundBudgetLedger, ModelCapacityLedger, parsePluginPlatformConfig, resolveBackgroundBudgetPolicy, resolveWorkspacePlatformConfig } from "@aicr/runtime";

import { configureModelBindings } from "../src/bootstrap/model-bindings.js";
import { configureBackgroundReplies, type BackgroundReplies } from "../src/workers/background-replies.js";
import { configureKnowledgeAudit } from "../src/workers/knowledge-audit.js";
import { configureSkillSummaryRefresh } from "../src/workers/skill-summary-refresh.js";

const workspaceUid = "work" as WorkspaceUid;
const host = createTestCall({ fence: 0, scope: createTestScope({ workspaceId: "system" as WorkspaceId }) });
const call = createTestCall({ scope: createTestScope({ workspaceId: "work" as WorkspaceId, workspaceUid }) });
const schedule = { collection: "knowledge_audit_schedule", key: "work:repo" };
const start = Date.now();
const fixedClock = () => start;
const catalog = [...loadBundledModelCatalog().values()];
const entry = catalog.find((item) => item.endpoint?.startsWith("https://") &&
  catalog.filter((other) => other.modelId === item.modelId && other.endpoint === item.endpoint).length === 1)!;
const binding = { provider: "openai_compatible", model: entry.modelId, endpoint: entry.endpoint!.replace(/\/+$/u, ""),
  workspaces: ["work"], input_per_mtok_micros: 1, output_per_mtok_micros: 2, supports_tools: true };
// v1.2.0 hashed the normalized binding before the capability catalog was consulted.
const baseline = (patch = {}) => digestStructured([["test", digestStructured({ ...binding, ...patch })]]);

function fixture({ stateStore, queue }: { stateStore: StateStore; queue: Queue }, now: () => number, shadow = false,
  backgroundReplies?: BackgroundReplies, mode?: "shared" | "disabled" | "maintenance-only") {
  const config = parsePluginPlatformConfig(JSON.stringify({ plugin_platform: {
    schema_version: "1.0.0", host: { model_bindings: { test: binding } }, workspaces: { work: {} },
    defaults: { background_budget: mode === "maintenance-only" ? { zero_review_extra_allowance_micros: 1_000_000 }
      : { daily_cost_micros: 0, ...(mode === "disabled" ? { concurrency_ratio: 0 } : {}) },
      knowledge: { ...(mode === "shared" || mode === "maintenance-only" ? { budget_mode: "shared" } : {}), maintenance_chain: ["test"], periodic_audit: {
        interval_minutes: 1, units_per_tick: 1, extractor_chain: ["test"],
        ...(shadow ? { eval_candidates: [{ id: "comparison", chain: ["test"], weight: 1 }] } : {}),
      } } },
  } }));
  const settings = resolveWorkspacePlatformConfig(config, workspaceUid);
  const bindings = configureModelBindings(config);
  const current = bindings.pin(workspaceUid, ["test"])!;
  expect(current).not.toBe(baseline());
  const state = { revision: baseline() as string | undefined, authorized: true, vcs: "vcs", settings };
  const refreshConfig = vi.fn(async () => {});
  const resolve = vi.fn(async () => ({ kind: "git" as const, repositoryId: "repo", headRevision: "head", viewDigest: "view" }));
  const body = Buffer.from("const test = 1;");
  const complete = vi.fn(async (_request?: ModelRequest) => ({ content: '{"facts":[]}', requestId: "request", toolCalls: [],
    finishReason: "stop" as const, usage: { costMicros: 10 } }));
  const budgetLedger = new BackgroundBudgetLedger(stateStore, now);
  const wiki = createLlmWikiBundle({ stateStore, now });
  if (shadow) {
    complete.mockImplementation(async () => ({ requestId: "request", toolCalls: [], finishReason: "stop", usage: { costMicros: 10 },
      content: JSON.stringify({ facts: [{ question: "test?", fact: "test is one", lineStart: 1, lineEnd: 1, quote: body.toString() }] }) }));
    vi.spyOn(wiki, "findBySourcePath").mockImplementation(async (scope, path) => [{
      id: "known", scope, version: 1, title: "Test", fact: "test is one", applicablePaths: [path],
      status: "active", purpose: "formal", createdAt: now(), citations: [],
    }]);
  }
  const worker = configureKnowledgeAudit({
    stateStore, queue, now, refreshConfig, ...(backgroundReplies ? { backgroundReplies } : {}),
    repositories: [{ workspaceUid, repo: "repo", kind: "git" }],
    isAuthorized: () => state.authorized, resolveConfig: () => state.settings, bindingDigest: () => state.vcs,
    modelRevision: () => state.revision, assertBindingRevision: bindings.assertRevision,
    source: { ...createGitRevisionSource({ repositories: {} }).source, resolve,
      async statMany() { return []; },
      async listTree() {
        return { snapshot: "head", truncated: false, items: ["a.ts", "b.ts"].map((path) => ({
          type: "file" as const, objectId: path, path, size: body.length,
        })) };
      },
      async readRange({ path }) {
        return { id: path, path, scope: "scope", kind: "source", digest: "source", revision: "head",
          mediaType: "text/plain", byteLength: body.length };
      },
    },
    readBody: () => body, wiki,
    budgetLedger, modelCapacity: new ModelCapacityLedger(stateStore, 8, now),
    modelPrice: bindings.modelPrice, modelProvider: { ...bindings.modelProvider, complete },
  });
  return { state, current, complete, resolve, refreshConfig, wiki, enqueue: () => worker.enqueueDue(host),
    progress: () => worker.getProgress(workspaceUid, call),
    process: () => worker.processNext("worker", host),
    jobs: async () => (await queue.inspect!({ workspaceUid }, call)).items,
    shared: () => budgetLedger.getSnapshot(workspaceUid, resolveBackgroundBudgetPolicy(settings.background_budget), call),
    budget: () => budgetLedger.forKnowledge(settings.knowledge.budget_mode).getSnapshot(workspaceUid, resolveBackgroundBudgetPolicy(settings.background_budget), call),
    row: async () => (await stateStore.read<{ cycle?: { id: string }; nextAt: number; pending?: string }>(schedule, call))?.value };
}

it.each([
  ["p4", undefined, { latestSubmitted: true }],
  ["svn", undefined, { head: "HEAD" }],
  ["git", undefined, { head: "refs/heads/main" }],
  ["p4", "@25", { head: "@25" }],
] as const)("checks the current %s publication before using a stale skill snapshot (override %s)", async (kind, trusted_ref, target) => {
  const db = createSqliteStorageBundle({ dbPath: ":memory:", now: fixedClock });
  try {
    const { state, complete, jobs } = fixture(db, fixedClock);
    const skills = state.settings.skills;
    const revisions = { kind, headRevision: "old", repositoryId: "repo", repositoryPath: "project", viewDigest: "view" };
    const snapshot = { manifest: { id: "snapshot", pins: [{ repository: "repo", version: "old" }] } };
    const resolve = vi.fn(async () => ({ ...revisions, headRevision: "new" }));
    const access = vi.fn();
    type Inputs = Parameters<typeof configureSkillSummaryRefresh>[0];
    const refresh = configureSkillSummaryRefresh({
      now: fixedClock, stateStore: db.stateStore, queue: db.queue, bindingDigest: () => "vcs", isAuthorized: () => true,
      resolveConfig: () => ({ ...state.settings, skills: { ...skills, routing_enabled: true, model_routing_ratio: 1,
        summary_generation: { ...skills.summary_generation, enabled: true, model_chain: "test", ...(trusted_ref && { trusted_ref }) } } }),
      source: { ...createGitRevisionSource({ repositories: {} }).source, resolve },
      resources: { readSnapshot: async () => snapshot, loadAssets: async () => [], assertSnapshotAccess: access } as unknown as Inputs["resources"],
      summaries: {} as Inputs["summaries"], modelProvider: { complete } as unknown as Inputs["modelProvider"],
      budgetLedger: new BackgroundBudgetLedger(db.stateStore, fixedClock), modelCapacity: new ModelCapacityLedger(db.stateStore, 8, fixedClock),
      modelPrice: vi.fn(),
    });
    const [job] = await refresh.schedule({ workspaceUid, runId: "review", revisions,
      resourceSnapshot: snapshot } as unknown as Parameters<typeof refresh.schedule>[0], call);
    await db.queue.enqueue(job!, call);
    await refresh.processNext("refresh", host);
    expect(resolve).toHaveBeenCalledWith({ repo: "repo", target: { ...target, subpath: "project" } }, expect.anything());
    expect(access).toHaveBeenCalledOnce();
    expect(await jobs()).toMatchObject([{ status: "completed" }]);
    expect(complete).not.toHaveBeenCalled();
  } finally { db.close(); }
});

it.each([undefined, "shared", "disabled"] as const)("keeps knowledge spending separate from a zero shared cap (%s)", async (mode) => {
  const db = createSqliteStorageBundle({ dbPath: ":memory:", now: fixedClock });
  try {
    const f = fixture(db, fixedClock, true, undefined, mode);
    await f.enqueue();
    await f.process();
    if (mode === undefined) {
      await f.process();
      expect(f.complete).toHaveBeenCalledTimes(2);
      expect(await f.budget()).toMatchObject({ backgroundSettledMicros: 20, backgroundReservedMicros: 0 });
    } else {
      expect(f.complete).not.toHaveBeenCalled();
      expect(await f.progress()).toMatchObject([{ blockedBudgetUnits: 1 }]);
    }
    expect(await f.shared()).toMatchObject({ backgroundSettledMicros: 0, backgroundReservedMicros: 0 });
  } finally { await db.close(); }
});

it.each(["periodic", "shadow"])("defers an unsent %s extraction when the knowledge account changes", async kind => {
  let time = start;
  const now = () => time;
  const db = createSqliteStorageBundle({ dbPath: ":memory:", now });
  try {
    const f = fixture(db, now, true);
    await f.enqueue();
    const shadow = kind === "shadow";
    if (shadow) await f.process();
    const original = f.state.settings;
    f.refreshConfig.mockImplementationOnce(async () => {
      f.state.settings = { ...original, knowledge: { ...original.knowledge, budget_mode: "shared" } };
    });
    expect(await f.process()).toEqual({ processed: true });
    expect(f.complete).toHaveBeenCalledTimes(shadow ? 1 : 0);
    expect(await f.budget()).toMatchObject({ backgroundSettledMicros: shadow ? 10 : 0, backgroundReservedMicros: 0 });
    expect(await f.shared()).toMatchObject({ backgroundSettledMicros: 0, backgroundReservedMicros: 0 });
    expect(await f.jobs()).not.toContainEqual(expect.objectContaining({ status: "dead" }));
    if (shadow) {
      const sample = (await f.jobs()).find(job => job.priority === -40)!;
      expect(sample).toMatchObject({ status: "retrying", lastReason: "errors.background_model_deferred" });
      time = sample.dueAt;
      f.state.settings = original;
      await f.process();
      expect(f.complete).toHaveBeenCalledTimes(2);
      expect(await f.jobs()).toContainEqual(expect.objectContaining({ jobId: sample.jobId, status: "completed" }));
    } else {
      expect(await f.progress()).toMatchObject([{ blockedBudgetUnits: 1 }]);
    }
  } finally { await db.close(); }
});

it("inherits the deployment knowledge account and validates workspace overrides", () => {
  const parse = (budget_mode: string) => parsePluginPlatformConfig(JSON.stringify({ plugin_platform: {
    schema_version: "1.0.0", defaults: { knowledge: { budget_mode: "shared" } },
    workspaces: { inherited: {}, special: { knowledge: { budget_mode } } },
  } }));
  expect(resolveWorkspacePlatformConfig(parse("unlimited"), "inherited").knowledge.budget_mode).toBe("shared");
  const config = resolveWorkspacePlatformConfig(parse("unlimited"), "special");
  expect(config.knowledge.budget_mode).toBe("unlimited");
  expect(config.sources["knowledge.budget_mode"]).toBe("workspace");
  expect(() => parse("other")).toThrow();
});

it.each(["changed", "unchanged", "settled", "partial", "missing version", "expired", "tombstone"])(
  "fences a paid periodic judge across lease takeover (%s)", async (scenario) => {
    const root = resolve("build/tmp");
    mkdirSync(root, { recursive: true });
    const rootDir = mkdtempSync(join(root, "audit-judge-"));
    let time = Date.UTC(2030, 1, 1, 12);
    const now = () => time;
    const db = createSqliteStorageBundle({ dbPath: ":memory:", now });
    try {
      const { blobStore, keyService } = createFilesystemBlobStore({ rootDir, now });
      const replies = configureBackgroundReplies({ store: db.stateStore, blobs: blobStore, now,
        destroyScope: (scope) => keyService.revokeAndDestroyScopeKey(scope) });
      const first = fixture(db, now, false, replies);
      const scope = buildKnowledgeScopeKey({ workspaceUid, purpose: "formal", repositoryId: "repo", permissionDomain: "vcs" });
      async function seed(version: number, id = "other") {
        const payload = { id, scope, version, title: "Other", fact: "Unrelated", applicablePaths: ["a.ts"],
          status: "active" as const, purpose: "formal" as const, createdAt: now(), citations: [] };
        await first.wiki.store.commit({ operationId: "seed-" + id + "-" + version, inputDigest: digestStructured(payload),
          expectedVersion: version || null, payload }, call);
      }
      await seed(0);
      const uncertain = scenario === "changed" || scenario === "unchanged";
      const reply = first.complete.getMockImplementation()!;
      const respond = async (request?: ModelRequest) => {
        const base = await reply();
        if (request!.purpose === "knowledge_audit_extraction") {
          const facts = ["One", "Two"].map((fact) => ({ question: fact + "?", fact, quote: "const test = 1;", lineStart: 1, lineEnd: 1 }));
          return { ...base, content: JSON.stringify({ facts }) };
        }
        if (uncertain && first.complete.mock.calls.length === 3 && request!.messages.length === 3) {
          time += 180_001;
          throw new Error("disconnected during correction");
        }
        const { obligations } = JSON.parse(String(request!.messages[1]!.content)) as { obligations: { id: string; expectedFact: string }[] };
        const decisions = obligations.map(({ id, expectedFact }) => ({ action: "add", title: expectedFact, evidenceId: id,
          fact: uncertain && first.complete.mock.calls.length === 2 ? "paraphrase" : expectedFact }));
        return { ...base, content: JSON.stringify({ decisions }) };
      };
      first.complete.mockImplementation(respond);
      const commit = first.wiki.store.commit.bind(first.wiki.store);
      if (!uncertain) vi.spyOn(first.wiki.store, "commit").mockImplementationOnce(async (change, current) => {
        if (scenario !== "settled" && scenario !== "tombstone") await commit(change, current);
        throw createSdkError(ErrorCode.LostLease, "errors.queue_stale_lease");
      });
      await first.enqueue();
      await first.process();
      expect(first.complete).toHaveBeenCalledTimes(uncertain ? 3 : 2);
      expect(await first.jobs()).toMatchObject([{ status: "running", attempts: 1 }]);
      const cycle = (await first.row())!.cycle!.id;
      if (scenario === "changed") await seed(1);
      const target = digestStructured([scope, "one", ["a.ts"]]);
      if (scenario === "tombstone") {
        await seed(0, target);
        const payload = { scope, id: target, reasonCode: "removed" };
        await first.wiki.store.tombstone({ operationId: "remove", expectedVersion: 1, inputDigest: digestStructured(payload), payload }, call);
      }
      if (!uncertain) time += scenario === "expired" ? 8 * 86_400_000 : 180_001;
      const second = fixture(db, now, false, replies);
      second.complete.mockImplementation(respond);
      if (scenario === "missing version") vi.spyOn(second.wiki.store, "readVersion").mockResolvedValue(null);
      await second.process();
      expect(second.complete).not.toHaveBeenCalled();
      expect(await second.budget()).toMatchObject({ unknownCostCalls: uncertain ? 1 : 0 });
      const reason = scenario === "changed" ? "errors.review_node_checkpoint_binding_changed"
        : scenario === "unchanged" ? "errors.model_cost_unconfirmed"
        : scenario === "missing version" ? "errors.review_node_checkpoint_missing"
        : scenario === "tombstone" ? "audit_evidence_unconfirmed"
        : scenario === "expired" ? "errors.content_expired" : undefined;
      expect(await second.progress()).toMatchObject([{ failures: reason ? [{ reason }] : [], pendingUnits: 1,
        verified: reason ? [] : [{ path: "a.ts", facts: 2, unitId: expect.any(String) }] }]);
      if (scenario === "tombstone") {
        expect(await second.wiki.store.readLatest({ scope, id: target }, call)).toMatchObject({ version: 2, status: "tombstoned" });
      }
      if (!reason) expect((await second.wiki.findBySourcePath(scope, "a.ts", call)).map((entry) => entry.fact).sort())
        .toEqual(["One", "Two", "Unrelated"]);
      if (scenario === "changed") {
        await second.enqueue();
        await second.process();
        expect(second.complete).toHaveBeenCalledTimes(2);
        expect((await second.row())!.cycle!.id).toBe(cycle);
        time += 31 * 86_400_000;
        await second.enqueue();
        await second.process();
        expect((await second.row())!.cycle!.id).not.toBe(cycle);
        expect(second.complete).toHaveBeenCalledTimes(4);
      }
    } finally {
      await db.close();
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

it.each([undefined, baseline()])("releases a pre-catalog timer before discovery and reauthorizes its successor (%s)", async (saved) => {
  const db = createSqliteStorageBundle({ dbPath: ":memory:", now: fixedClock });
  try {
    const f = fixture(db, fixedClock);
    f.state.revision = saved;
    await f.enqueue();
    f.state.revision = f.current;
    await f.process();
    expect(await f.row()).toEqual({ nextAt: start });
    expect(f.resolve).not.toHaveBeenCalled();
    expect(f.complete).not.toHaveBeenCalled();
    expect(await f.budget()).toMatchObject({ backgroundSettledMicros: 0, backgroundReservedMicros: 0 });
    f.state.authorized = false;
    await f.enqueue();
    expect(await f.jobs()).toMatchObject([{ status: "completed" }]);
    f.state.authorized = true;
    await f.enqueue();
    const lease = await db.queue.claim({ holderId: "next", ttlMs: 10000, topics: ["knowledge.audit"] }, call);
    expect(lease?.job.payload).toMatchObject({ modelRevision: f.current, key: (await f.row())!.pending });
  } finally { await db.close(); }
});

it.each(["errors.vcs_git_command_failed", "errors.vcs_p4_command_failed", "errors.denied"])(
  "does not create a new timer for every sweep after delayed failure %s", async (reason) => {
    let time = start;
    const now = () => time;
    const db = createSqliteStorageBundle({ dbPath: ":memory:", now });
    try {
      const f = fixture(db, now);
      f.state.revision = f.current;
      f.resolve.mockRejectedValue(createSdkError(ErrorCode.Denied, reason));
      await f.enqueue();
      time += 75_000;
      await f.process();
      await f.enqueue();
      expect(f.resolve).toHaveBeenCalledOnce();
      expect(await f.jobs()).toHaveLength(1);
      if (reason === "errors.denied") expect(await f.row()).toEqual({ nextAt: time + 60_000 });
      else expect((await f.row())?.pending).toBeTruthy();
      expect(f.complete).not.toHaveBeenCalled();
    } finally { await db.close(); }
  });

const pg = process.env["AICR_PG_TEST_URL"];
for (const backend of ["sqlite", "postgres"] as const) {
  for (const status of ["queued", "completed", "revoked", "expired", "expiring"] as const) {
    it.skipIf(backend === "postgres" && !pg)(`preserves the first ${status} sample on audit lease takeover on ${backend}`, async () => {
      await exerciseShadowTakeover(status, backend);
    });
  }
}

async function exerciseShadowTakeover(status: string, backend: "sqlite" | "postgres") {
  const base = resolve("build/tmp");
  mkdirSync(base, { recursive: true });
  const rootDir = mkdtempSync(join(base, "shadow-takeover-"));
  let time = Date.UTC(2030, 1, 1, 12);
  const now = () => time;
  const db = backend === "sqlite" ? createSqliteStorageBundle({ dbPath: ":memory:", now })
    : createPostgresStorageBundle({ connectionString: pg!, namespace: "shadow-" + randomUUID(), now });
  try {
    if ("ensureSchema" in db) await db.ensureSchema();
    const { blobStore, keyService } = createFilesystemBlobStore({ rootDir, now });
    const replies = configureBackgroundReplies({ store: db.stateStore, blobs: blobStore, now,
      destroyScope: (scope) => keyService.revokeAndDestroyScopeKey(scope) });
    const fund = () => new BackgroundBudgetLedger(db.stateStore, now).recordFormalSettlement({
      workspaceUid, physicalCallId: "fixture", actualMicros: 10_000_000, currency: "USD",
    }, call);
    await fund();
    let original: unknown;
    const stateStore: StateStore = { ...db.stateStore, async commit(change, scope) {
      const receipt = await db.stateStore.commit(change, scope);
      const shadow = change.outbox?.find((job) => job.topic === "knowledge.audit" && job.priority === -40);
      if (shadow) {
        original = shadow.payload;
        throw createSdkError(ErrorCode.LostLease, "errors.queue_stale_lease");
      }
      return receipt;
    } };
    const first = fixture({ stateStore, queue: db.queue }, now, true, replies);
    await first.enqueue();
    await first.process();
    const expiresAt = time + 30 * 86_400_000;
    const cycleId = (await first.row())!.cycle!.id;
    const oldKey = digestStructured(["extract-shadow", "vcs", digestStructured(["head", "a.ts", "a.ts"]),
      digestStructured(["head", "a.ts"]), cycleId]);
    expect(original).toMatchObject({ key: oldKey, shadow: { expiresAt } });
    expect(first.complete).toHaveBeenCalledTimes(1);
    if (status === "completed") await first.process();
    time += 180_001;
    const second = fixture(db, now, true, replies);
    await second.process();
    expect(await second.progress()).toMatchObject([{ failures: [], failedUnits: 0, pendingUnits: 1 }]);
    expect(second.complete).not.toHaveBeenCalled();
    expect(await second.jobs()).toHaveLength(2);
    if (status !== "completed") {
      const lease = await db.queue.claim({ holderId: "verify", ttlMs: 1000 }, call);
      expect(lease?.job.payload).toEqual(original);
      time += 1001;
    }
    if (status === "revoked") second.state.vcs = "changed";
    if (status === "expired" || status === "expiring") {
      time = expiresAt - (status === "expiring" ? 1 : 0);
      await fund();
      second.refreshConfig.mockImplementationOnce(async () => { time = expiresAt; });
    }
    await Promise.all([second.process(), second.process()]);
    expect(first.complete).toHaveBeenCalledTimes(status === "completed" ? 2 : 1);
    expect(second.complete).toHaveBeenCalledTimes(status === "queued" ? 1 : 0);
    const jobs = await second.jobs();
    expect(jobs.find((entry) => entry.key === oldKey)?.status).toBe(status === "revoked" ? "dead" : "completed");
    expect(jobs.find((entry) => entry.key !== oldKey)?.status).toBe("completed");
    const settled = status === "queued" || status === "completed" ? 20 : status === "revoked" ? 10 : 0;
    expect(await second.budget()).toMatchObject({ backgroundSettledMicros: settled, backgroundReservedMicros: 0 });
  } finally {
    await db.close();
    rmSync(rootDir, { recursive: true, force: true });
  }
}

it.each(["restored", "expired"])("backs off a zero-budget extraction shadow until %s", async (status) => {
  let time = Date.UTC(2030, 1, 1, 12);
  const now = () => time;
  const db = createSqliteStorageBundle({ dbPath: ":memory:", now });
  try {
    const worker = fixture(db, now, true, undefined, "maintenance-only");
    await worker.enqueue();
    await worker.process();
    const scheduleBefore = await worker.row();
    const shadow = async () => (await worker.jobs()).filter((job) => job.priority === -40);
    const { jobId } = (await shadow())[0]!;
    const expiresAt = time + 30 * 86_400_000;
    expect(worker.complete).toHaveBeenCalledTimes(1);
    for (const minutes of [1, 2, 4, 8, 16, 30]) {
      expect(await worker.process()).toEqual({ processed: true });
      const dueAt = time + minutes * 60_000;
      expect(await shadow()).toMatchObject([{ jobId, status: "retrying", dueAt, lastReason: "errors.background_model_deferred" }]);
      time = dueAt - 1;
      expect(await worker.process()).toEqual({ processed: false });
      time = dueAt;
    }
    if (status === "expired") {
      time = expiresAt - 10_000;
      await worker.process();
      expect(await shadow()).toMatchObject([{ jobId, status: "retrying", dueAt: expiresAt }]);
      time = expiresAt;
    }
    expect(worker.complete).toHaveBeenCalledTimes(1);
    await new BackgroundBudgetLedger(db.stateStore, now).recordFormalSettlement({
      workspaceUid, physicalCallId: "fixture", actualMicros: 10_000_000, currency: "USD",
    }, call);
    const successor = fixture(db, now, true, undefined, "maintenance-only");
    expect(await successor.process()).toEqual({ processed: true });
    expect(await successor.process()).toEqual({ processed: false });
    expect(await shadow()).toMatchObject([{ jobId, status: "completed" }]);
    expect(successor.complete).toHaveBeenCalledTimes(status === "expired" ? 0 : 1);
    expect(await successor.budget()).toMatchObject({ backgroundSettledMicros: status === "expired" ? 0 : 20, backgroundReservedMicros: 0 });
    expect(await worker.row()).toEqual(scheduleBefore);
  } finally { await db.close(); }
});

it("keeps the same file eligible for a fresh sample when its authorized VCS view changes", async () => {
  let time = start;
  const now = () => time;
  const db = createSqliteStorageBundle({ dbPath: ":memory:", now });
  try {
    const worker = fixture(db, now, true);
    await worker.enqueue();
    await worker.process();
    const original = (await worker.jobs()).find((job) => job.priority === -40)!;
    worker.state.vcs = "new-view";
    await worker.process();
    time = (await worker.row())!.nextAt;
    await worker.enqueue();
    await worker.process();
    const samples = (await worker.jobs()).filter((job) => job.priority === -40);
    expect(samples).toHaveLength(2);
    expect(samples.find((job) => job.key === original.key)).toMatchObject({ status: "dead", lastReason: "errors.knowledge_binding_changed" });
    expect(samples.find((job) => job.key !== original.key)?.status).toBe("queued");
    expect(worker.complete).toHaveBeenCalledTimes(2);
  } finally { await db.close(); }
});

it.each([
  [ErrorCode.Conflict, "errors.state_version_conflict"],
  [ErrorCode.InvalidContract, "errors.queue_key_conflict"],
] as const)("preserves unrelated shadow write errors (%s, %s)", async (code, message) => {
  const db = createSqliteStorageBundle({ dbPath: ":memory:", now: fixedClock });
  try {
    const stateStore: StateStore = { ...db.stateStore, async commit(change, scope) {
      if (change.outbox?.some((job) => job.priority === -40)) throw createSdkError(code, message);
      return db.stateStore.commit(change, scope);
    } };
    const worker = fixture({ stateStore, queue: db.queue }, fixedClock, true);
    await worker.enqueue();
    await worker.process();
    expect(await worker.progress()).toMatchObject([{ failedUnits: 1, failures: [{ reason: message }] }]);
  } finally { await db.close(); }
});

for (const backend of ["sqlite", "postgres"] as const) {
  it.skipIf(backend === "postgres" && !pg)("releases only the old timer and continues its paid cycle once on " + backend, async () => {
    let time = Date.now();
    const now = () => time;
    const db = backend === "sqlite" ? createSqliteStorageBundle({ dbPath: ":memory:", now })
      : createPostgresStorageBundle({ connectionString: pg!, namespace: "audit-pin-" + randomUUID(), now });
    try {
      if ("ensureSchema" in db) await db.ensureSchema();
      const f = fixture(db, now);
      await f.enqueue();
      await f.process();
      const before = await f.row();
      expect(before?.cycle?.id).toBeTruthy();
      expect(f.complete).toHaveBeenCalledTimes(1);
      time = before!.nextAt;
      await f.enqueue();
      f.state.revision = f.current;
      await f.process();
      expect(await f.row()).toEqual({ nextAt: time, cycle: before!.cycle });
      expect(await f.budget()).toMatchObject({ backgroundSettledMicros: 10, backgroundReservedMicros: 0 });
      expect(f.resolve).toHaveBeenCalledTimes(1);
      expect(f.complete).toHaveBeenCalledTimes(1);
      await Promise.all([f.enqueue(), f.enqueue()]);
      await f.process();
      expect(await f.process()).toEqual({ processed: false });
      expect((await f.row())?.cycle).toEqual(before!.cycle);
      expect(f.resolve).toHaveBeenCalledTimes(1);
      expect(f.complete).toHaveBeenCalledTimes(2);
      expect(await f.budget()).toMatchObject({ backgroundSettledMicros: 20, backgroundReservedMicros: 0 });
      expect((await f.jobs()).map((job) => job.status)).toEqual(["completed", "completed", "completed"]);
    } finally { await db.close(); }
  });
}

it.each([
  ["model", baseline({ model: "other" })], ["authorization", baseline({ workspaces: ["work", "other"] })],
  ["capability", baseline({ supports_tools: false })], ["catalog", baseline({ capabilityVersion: "superseded" })],
  ["older maintenance digest", baseline({ supports_tools: undefined })], ["workspace", baseline()],
])("rejects changed %s before reading source or reserving money", async (change, saved) => {
  const db = createSqliteStorageBundle({ dbPath: ":memory:", now: fixedClock });
  try {
    const f = fixture(db, fixedClock);
    f.state.revision = saved;
    await f.enqueue();
    const pending = await f.row();
    f.state.revision = f.current;
    f.state.authorized = change !== "workspace";
    await f.process();
    expect(await f.row()).toEqual({ nextAt: pending!.nextAt });
    await f.enqueue();
    expect(await f.process()).toEqual({ processed: false });
    expect(await f.jobs()).toMatchObject([{ status: "dead", lastReason: "errors.knowledge_binding_changed" }]);
    expect(f.resolve).not.toHaveBeenCalled();
    expect(f.complete).not.toHaveBeenCalled();
    expect(await f.budget()).toMatchObject({ backgroundSettledMicros: 0, backgroundReservedMicros: 0 });
  } finally { await db.close(); }
});

it("fences a compatible revision change during budget admission without charging the reservation", async () => {
  const db = createSqliteStorageBundle({ dbPath: ":memory:", now: fixedClock });
  try {
    const f = fixture(db, fixedClock);
    await f.enqueue();
    f.refreshConfig.mockImplementationOnce(async () => { f.state.revision = f.current; });
    await f.process();
    expect(await f.jobs()).toMatchObject([{ status: "dead", lastReason: "errors.knowledge_binding_changed" }]);
    expect(f.complete).not.toHaveBeenCalled();
    expect(await f.budget()).toMatchObject({ backgroundSettledMicros: 0, backgroundReservedMicros: 0, unknownCostCalls: 0 });
  } finally { await db.close(); }
});

it("never re-pins an existing shadow sample against a newly published catalog", async () => {
  const db = createSqliteStorageBundle({ dbPath: ":memory:", now: fixedClock });
  try {
    const f = fixture(db, fixedClock, true);
    await f.enqueue();
    const reply = f.complete.getMockImplementation()!;
    f.complete.mockImplementationOnce(async () => {
      f.state.revision = f.current;
      return reply();
    });
    await f.process();
    const before = await f.row();
    expect(await f.jobs()).toHaveLength(2);
    await f.process();
    expect(await f.jobs()).toContainEqual(expect.objectContaining({ status: "dead", lastReason: "errors.knowledge_binding_changed" }));
    expect(await f.row()).toEqual(before);
    expect(f.complete).toHaveBeenCalledTimes(1);
    expect(await f.budget()).toMatchObject({ backgroundSettledMicros: 10, backgroundReservedMicros: 0 });
  } finally { await db.close(); }
});

it("keeps an empty formal audit but spends nothing on an unscorable shadow", async () => {
  const db = createSqliteStorageBundle({ dbPath: ":memory:", now: fixedClock });
  try {
    const f = fixture(db, fixedClock, true);
    f.complete.mockResolvedValueOnce({ content: '{"facts":[]}', requestId: "empty", toolCalls: [], finishReason: "stop", usage: { costMicros: 10 } });
    await f.enqueue();
    await f.process();
    expect(await f.progress()).toMatchObject([{ emptyUnits: 1, failedUnits: 0 }]);
    expect(await f.jobs()).toHaveLength(1);
    expect(f.complete).toHaveBeenCalledTimes(1);
  } finally { db.close(); }
});

it("retains a shadow validation failure after bounded model correction without queue replays", async () => {
  const db = createSqliteStorageBundle({ dbPath: ":memory:", now: fixedClock });
  try {
    const f = fixture(db, fixedClock, true);
    await f.enqueue();
    await f.process();
    f.complete.mockResolvedValue({ content: '{"facts":[{}]}', requestId: "bad", toolCalls: [], finishReason: "stop", usage: { costMicros: 10 } });
    await f.process();
    expect(await f.jobs()).toContainEqual(expect.objectContaining({ status: "dead", attempts: 1, lastReason: "errors.audit_extraction_evidence_invalid" }));
    expect(f.complete.mock.calls.length).toBeLessThanOrEqual(3);
  } finally { db.close(); }
});

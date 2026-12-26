import { randomUUID } from "node:crypto";

import { expect, it, vi } from "vitest";

import { createLlmWikiBundle } from "@aicr/plugin-knowledge-llm-wiki";
import { loadBundledModelCatalog } from "@aicr/plugin-model-providers";
import { digestStructured, type WorkspaceId, type WorkspaceUid } from "@aicr/plugin-sdk";
import type { Queue, StateStore } from "@aicr/plugin-sdk/contracts/storage";
import { createTestCall, createTestScope } from "@aicr/plugin-sdk/testing";
import { createPostgresStorageBundle } from "@aicr/plugin-storage-postgres";
import { createSqliteStorageBundle } from "@aicr/plugin-storage-sqlite";
import { createGitRevisionSource } from "@aicr/plugin-vcs-git";
import { BackgroundBudgetLedger, ModelCapacityLedger, parsePluginPlatformConfig, resolveBackgroundBudgetPolicy, resolveWorkspacePlatformConfig } from "@aicr/runtime";

import { configureModelBindings } from "../src/bootstrap/model-bindings.js";
import { configureKnowledgeAudit } from "../src/workers/knowledge-audit.js";

const workspaceUid = "work" as WorkspaceUid;
const host = createTestCall({ scope: createTestScope({ workspaceId: "system" as WorkspaceId }) });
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

function fixture({ stateStore, queue }: { stateStore: StateStore; queue: Queue }, now: () => number, shadow = false) {
  const config = parsePluginPlatformConfig(JSON.stringify({ plugin_platform: {
    schema_version: "1.0.0", host: { model_bindings: { test: binding } }, workspaces: { work: {} },
    defaults: { background_budget: { zero_review_extra_allowance_micros: 1_000_000 },
      knowledge: { maintenance_chain: ["test"], periodic_audit: {
        interval_minutes: 1, units_per_tick: 1, extractor_chain: ["test"],
        ...(shadow ? { eval_candidates: [{ id: "comparison", chain: ["test"], weight: 1 }] } : {}),
      } } },
  } }));
  const settings = resolveWorkspacePlatformConfig(config, workspaceUid);
  const bindings = configureModelBindings(config);
  const current = bindings.pin(workspaceUid, ["test"])!;
  expect(current).not.toBe(baseline());
  const state = { revision: baseline() as string | undefined, authorized: true };
  const refreshConfig = vi.fn(async () => {});
  const resolve = vi.fn(async () => ({ kind: "git" as const, repositoryId: "repo", headRevision: "head", viewDigest: "view" }));
  const body = Buffer.from("const test = 1;");
  const complete = vi.fn(async () => ({ content: '{"facts":[]}', requestId: "request", toolCalls: [],
    finishReason: "stop" as const, usage: { costMicros: 10 } }));
  const budgetLedger = new BackgroundBudgetLedger(stateStore, now);
  const worker = configureKnowledgeAudit({
    stateStore, queue, now, refreshConfig, repositories: [{ workspaceUid, repo: "repo", kind: "git" }],
    isAuthorized: () => state.authorized, resolveConfig: () => settings, bindingDigest: () => "vcs",
    modelRevision: () => state.revision, assertBindingRevision: bindings.assertRevision,
    source: { ...createGitRevisionSource({ repositories: {} }).source, resolve,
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
    readBody: () => body, wiki: createLlmWikiBundle({ stateStore, now }),
    budgetLedger, modelCapacity: new ModelCapacityLedger(stateStore, 8, now),
    modelPrice: bindings.modelPrice, modelProvider: { ...bindings.modelProvider, complete },
  });
  return { state, current, complete, resolve, refreshConfig, enqueue: () => worker.enqueueDue(host),
    process: () => worker.processNext("worker", host),
    jobs: async () => (await queue.inspect!({ workspaceUid }, call)).items,
    budget: () => budgetLedger.getSnapshot(workspaceUid, resolveBackgroundBudgetPolicy(settings.background_budget), call),
    row: async () => (await stateStore.read<{ cycle?: { id: string }; nextAt: number; pending?: string }>(schedule, call))?.value };
}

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

const pg = process.env["AICR_PG_TEST_URL"];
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

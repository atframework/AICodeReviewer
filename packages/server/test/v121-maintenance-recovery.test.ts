import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { expect, it } from "vitest";

import { createLlmWikiBundle } from "@aicr/plugin-knowledge-llm-wiki";
import type { WorkspaceId, WorkspaceUid } from "@aicr/plugin-sdk";
import type { Queue, StateStore } from "@aicr/plugin-sdk/contracts/storage";
import { createTestCall, createTestScope } from "@aicr/plugin-sdk/testing";
import { createFilesystemBlobStore } from "@aicr/plugin-storage-filesystem";
import { createPostgresStorageBundle } from "@aicr/plugin-storage-postgres";
import { createSqliteStorageBundle } from "@aicr/plugin-storage-sqlite";
import { createGitRevisionSource } from "@aicr/plugin-vcs-git";
import type { ReviewRunRecord } from "@aicr/review";
import { BackgroundBudgetLedger, ModelCapacityLedger, parsePluginPlatformConfig, resolveBackgroundBudgetPolicy, resolveWorkspacePlatformConfig } from "@aicr/runtime";

import { configureModelBindings } from "../src/bootstrap/model-bindings.js";
import { configureBackgroundReplies } from "../src/workers/background-replies.js";
import { configureKnowledgeMaintenance } from "../src/workers/knowledge-maintenance.js";
import { configureKnowledgeRecovery, coverageKey, progressKey, type KnowledgeCoverage } from "../src/workers/knowledge-recovery.js";

const workspaceUid = "ws" as WorkspaceUid;
const repositoryId = "fixture";
const runId = "review-1";
const now = Date.now;

it.each(["disabled", "rebound", "budget", "account", "during pin"])("defers a maintenance send after a policy change (%s)", async (change) => {
  const db = createSqliteStorageBundle({ dbPath: ":memory:", now });
  try {
    const call = createTestCall({ scope: createTestScope({ workspaceUid, workspaceId: "ws" as WorkspaceId }) });
    const binding = { provider: "openai_compatible", model: "fixture", endpoint: "https://model.invalid", workspaces: ["ws"],
      input_per_mtok_micros: 100, output_per_mtok_micros: 100 };
    const config = (mode?: string) => resolveWorkspacePlatformConfig(parsePluginPlatformConfig(JSON.stringify({
      plugin_platform: { schema_version: "1.0.0", host: { model_bindings: { judge: binding, other: binding } }, workspaces: { ws: {} }, defaults: {
        model_chains: { maintenance: [mode === "rebound" ? "other" : "judge"] },
        knowledge: mode === "disabled" ? {} : { maintenance_chain: "maintenance", ...(mode === "account" ? { budget_mode: "shared" } : {}) },
        background_budget: { zero_review_extra_allowance_micros: mode === "budget" ? 0 : 1_000_000 },
      } },
    })), workspaceUid);
    const original = config();
    let current = original;
    let changing = true;
    const stateStore: StateStore = { ...db.stateStore, async commit(update, scope) {
      const receipt = await db.stateStore.commit(update, scope);
      if (changing && change === "during pin" && update.mutations.some((item) => item.collection === "review_knowledge_request")) {
        current = config("disabled");
      }
      return receipt;
    } };
    const run = { workspaceUid, runId, status: "completed", createdAt: now(),
      revisions: { kind: "git", repositoryId, viewDigest: "view", headRevision: "head" },
      intent: { sourceInstanceId: "git", repositoryId, targetKind: "commit", targetId: "head" },
    } as ReviewRunRecord;
    const ledger = new BackgroundBudgetLedger(stateStore, now);
    const sent: string[] = [];
    const maintain = configureKnowledgeMaintenance({
      stateStore, now, wiki: createLlmWikiBundle({ stateStore, now }), readBody: () => undefined,
      authorize: () => "binding", modelRevision: () => "same-catalog", resolveConfig: () => current,
      async refreshConfig() { current = config(changing ? change : undefined); },
      source: {
        ...createGitRevisionSource({ repositories: {} }).source,
        async changeStatus() { return { state: "integrated" }; },
        async listChanges() { return { items: [{ path: "x", status: "added", binary: false }], snapshot: "head", truncated: false }; },
        async *diffStream() { yield Buffer.from("diff --git a/x b/x\n+fact\n"); },
      },
      budgetLedger: ledger, modelCapacity: new ModelCapacityLedger(stateStore, 8, now),
      modelPrice: () => ({ inputPerMTokMicros: 100, outputPerMTokMicros: 100, contextWindow: 180000, maxOutputTokens: 8192 }),
      modelProvider: { ...configureModelBindings(undefined).modelProvider, async complete(request) {
        sent.push(request.modelRef);
        return { content: '{"decisions":[]}', requestId: "r", toolCalls: [], finishReason: "stop", usage: { costMicros: 10 } };
      } },
    });
    const job = { run, changedPaths: ["x"] };
    expect(await maintain(job, call)).toBe("deferred_budget");
    expect(sent).toEqual([]);
    expect(await ledger.getSnapshot(workspaceUid, resolveBackgroundBudgetPolicy(original.background_budget), call))
      .toMatchObject({ backgroundReservedMicros: 0, unknownCostCalls: 0, backgroundSettledMicros: 0 });
    changing = false;
    current = original;
    expect(await maintain(job, call)).toBe("completed");
    expect(sent).toEqual(["judge"]);
    const policy = resolveBackgroundBudgetPolicy(original.background_budget);
    expect((await ledger.forKnowledge("unlimited").getSnapshot(workspaceUid, policy, call)).backgroundSettledMicros).toBe(10);
    expect((await ledger.getSnapshot(workspaceUid, policy, call)).backgroundSettledMicros).toBe(0);
  } finally { db.close(); }
});

async function exercise(db: { stateStore: StateStore; queue: Queue }, interruptedFormal = false) {
  // Each recovery has its own 60-second deadline. A module-scoped call
  // would charge earlier SQLite scenarios against the PostgreSQL case.
  const call = createTestCall({ fence: 0, scope: createTestScope({ workspaceUid, workspaceId: "ws" as WorkspaceId }) });
  const root = resolve("build/tmp/v121-source");
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, "maintenance-"));
  try {
    const git = (...args: string[]) => execFileSync("git", ["-c", "core.autocrlf=false", "-c", "user.name=Test",
      "-c", "user.email=test@example.invalid", ...args], { cwd: dir, encoding: "utf8", windowsHide: true });
    git("init", "-q", "-b", "main");
    git("commit", "-q", "--allow-empty", "-m", "initial");
    const base = git("rev-parse", "HEAD").trim();
    git("switch", "-q", "-c", "review");
    writeFileSync(join(dir, "fact.txt"), "data".repeat(42000) + "trailing\n");
    git("add", "fact.txt");
    git("commit", "-q", "-m", "new fact");
    const sourceRevision = git("rev-parse", "HEAD").trim();
    const handle = createGitRevisionSource({ repositories: { fixture: dir } });
    const revisions = await handle.source.resolve({ repo: repositoryId, target: { head: sourceRevision, base } }, call);
    const run = { workspaceUid, runId, status: "completed", createdAt: now(), revisions,
      intent: { sourceInstanceId: "git", repositoryId, targetKind: "commit", targetId: sourceRevision },
    } as ReviewRunRecord;
    const job = { run, changedPaths: ["fact.txt"] };
    const { blobStore, keyService } = createFilesystemBlobStore({ rootDir: join(dir, "private"), now });
    const backgroundReplies = configureBackgroundReplies({
      store: db.stateStore, blobs: blobStore, now, destroyScope: (scope) => keyService.revokeAndDestroyScopeKey(scope),
    });
    function config(active: boolean) {
      return resolveWorkspacePlatformConfig(parsePluginPlatformConfig(JSON.stringify({ plugin_platform: {
        schema_version: "1.0.0", host: {}, workspaces: { ws: {} },
        defaults: { knowledge: active ? { maintenance_chain: ["judge"] } : {}, background_budget: {
          daily_cost_micros: 0,
        } },
      } })), workspaceUid);
    }
    let settings = config(false);
    let interrupted = false;
    const stateStore: StateStore = { ...db.stateStore, async commit(change, scope) {
      const result = await db.stateStore.commit(change, scope);
      if (!interrupted && change.mutations.some((mutation) => mutation.collection === "review_knowledge_progress")) {
        interrupted = true;
        throw Error("crash after part commit");
      }
      return result;
    } };
    const received: string[] = [];
    const options: Parameters<typeof configureKnowledgeMaintenance>[0] = {
      stateStore, wiki: createLlmWikiBundle({ stateStore, now }), source: handle.source, readBody: handle.readCachedBody,
      authorize: () => "binding", now, resolveConfig: () => settings,
      budgetLedger: new BackgroundBudgetLedger(stateStore, now), modelCapacity: new ModelCapacityLedger(stateStore, 8, now),
      modelPrice: () => ({ inputPerMTokMicros: 100, outputPerMTokMicros: 100, contextWindow: 180000, maxOutputTokens: 8192 }),
      backgroundReplies,
      modelProvider: { ...configureModelBindings(undefined).modelProvider, async complete(request) {
        const payload = JSON.parse(String(request.messages[1]?.content));
        received.push(payload.patch);
        const decisions = payload.patch.includes("trailing") ? [
          { action: "add", title: "Fact", fact: "Full evidence", evidenceId: payload.obligations[0].id },
        ] : [];
        return { content: JSON.stringify({ decisions }), requestId: "reply", toolCalls: [],
          finishReason: "stop", usage: { costMicros: 10 } };
      } },
    };
    await stateStore.commit({ preconditions: [], mutations: [{ collection: "review_run", key: runId, op: "put", value: run }] }, call);
    const maintain = configureKnowledgeMaintenance(options);
    if (!interruptedFormal) expect(await maintain(job, call)).toBe("deferred_configuration");
    settings = config(true);
    const recover = configureKnowledgeRecovery(options);
    const request = { workspaceUid, repositoryId, sourceRevision,
      deltaKey: (interruptedFormal ? "ws:formal:" : "ws:temporary:") + runId };
    if (!interruptedFormal) expect((await recover(request, call)).status).toBe("blocked");
    git("branch", "-f", "main", sourceRevision);
    if (interruptedFormal) await expect(maintain(job, call)).rejects.toThrow("crash after part commit");
    else await expect(maintain(job, call)).rejects.toThrow("errors.knowledge_recovery_confirmation_required");
    const preview = await recover(request, call);
    expect(preview).toMatchObject({ status: "preview", paths: 1, parts: 4, remainingParts: interruptedFormal ? 3 : 4, uncovered: [] });
    expect(received).toHaveLength(interruptedFormal ? 1 : 0);
    await expect(recover({ ...request, actor: "admin", confirm: "mismatch" }, call)).rejects.toThrow("errors.knowledge_recovery_stale");
    await expect(recover({ ...request, repositoryId: "other" }, call)).rejects.toThrow("errors.knowledge_recovery_denied");
    const confirmed = { ...request, actor: "admin", confirm: preview.previewId };
    expect((await recover(confirmed, call)).status).toBe("pending");
    expect((await recover(confirmed, call)).status).toBe("pending");
    git("switch", "-q", "main");
    git("commit", "-q", "--allow-empty", "-m", "advance after preview");
    const audit = await stateStore.scan({ collection: "admin_audit_events", limit: 10 }, call);
    expect(audit.items).toHaveLength(1);
    const lease = await db.queue.claim({ topics: ["review.maintain_knowledge"], holderId: "recovery", ttlMs: 60_000 }, call);
    expect(lease?.job.payload).toMatchObject({ runId, changedPaths: ["fact.txt"] });
    expect(await db.queue.claim({ topics: ["review.maintain_knowledge"], holderId: "duplicate", ttlMs: 60_000 }, call)).toBeFalsy();
    const scoped = { ...call, fence: lease!.fence, queueLease: { jobId: lease!.job.jobId, leaseId: lease!.leaseId,
      holderId: lease!.holderId, fence: lease!.fence } };
    if (!interruptedFormal) await expect(maintain(job, scoped)).rejects.toThrow("crash after part commit");
    const formal = "ws:formal:" + runId;
    expect((await stateStore.read(progressKey(formal), scoped))?.value).toMatchObject({ reviewed: 1 });
    expect(received).toHaveLength(1);
    expect(await configureKnowledgeMaintenance(options)(job, scoped)).toBe("completed");
    expect(await maintain(job, scoped)).toBe("completed");
    expect(received).toHaveLength(4);
    expect(received[0]).toContain("+data");
    expect(received.join("")).toBe(git("diff", "-M", base, sourceRevision, "--"));
    const saved = (await stateStore.read<KnowledgeCoverage>(coverageKey(formal), scoped))!.value;
    expect(saved.manifest.uncovered).toEqual([]);
    expect((await options.wiki.findBySourcePath(saved.scope, "fact.txt", scoped))).toHaveLength(1);
    expect((await recover(confirmed, scoped)).status).toBe("completed");
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

it("K02 reuses the formal receipt after an administrator resumes an interrupted manifest", async () => {
  const db = createSqliteStorageBundle({ dbPath: ":memory:", now });
  try { await exercise(db, true); } finally { db.close(); }
}, 60_000);

it("S01/S03 SQLite recovery requires a source-bound preview, resumes with no duplicate sends and publishes the last part", async () => {
  const db = createSqliteStorageBundle({ dbPath: ":memory:", now });
  try { await exercise(db); } finally { db.close(); }
}, 60_000);

it.skipIf(!process.env.AICR_PG_TEST_URL)("S01/S03 PostgreSQL recovery verifies the same authorization and receipt boundaries", async () => {
  const db = createPostgresStorageBundle({ connectionString: process.env.AICR_PG_TEST_URL!, namespace: "v121-source-" + randomUUID(), now });
  try {
    await db.ensureSchema();
    await exercise(db);
  } finally { await db.close(); }
}, 60_000);

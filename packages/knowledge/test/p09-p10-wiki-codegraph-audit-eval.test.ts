import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createCodeGraphPlugin } from "@aicr/plugin-knowledge-codegraph";
import { createLlmWikiBundle } from "@aicr/plugin-knowledge-llm-wiki";
import {
  ErrorCode,
  type AttemptId,
  type Call,
  type GenerationId,
  type InstanceId,
  type PermissionHandle,
  type WorkspaceId,
  type WorkspaceUid,
} from "@aicr/plugin-sdk";
import type { Scorer } from "@aicr/plugin-sdk/contracts/evaluation";
import type { Judge, KnowledgeEntry, Retriever } from "@aicr/plugin-sdk/contracts/knowledge";
import { FakeClock } from "@aicr/plugin-sdk/testing";
import { createPostgresStorageBundle } from "@aicr/plugin-storage-postgres";
import { createSqliteStorageBundle } from "@aicr/plugin-storage-sqlite";
import { BackgroundBudgetLedger } from "@aicr/runtime";

import {
  buildKnowledgeScopeKey,
  computeLongTermUpdateGain,
  computeMarginalContribution,
  createWeightedRrfFusionPolicy,
  detectSharedKnowledgeGap,
  evaluateMetamorphicSuite,
  KnowledgeMaintenanceEngine,
  KnowledgeStrategyOptimizer,
  makeSourceRef,
  PeriodicPartitionedAuditScheduler,
  queryMultiKnowledgeBases,
  runExternalScorerPlugin,
  RuntimeDiagnosticsStore,
  sampleKnowledgeEvaluations,
} from "../src/index.js";

const TMP_ROOT = resolve("build/tmp/p09-p10-knowledge");

vi.mock(import("node:crypto"), async load => {
  const crypto = await load();
  return { ...crypto, randomUUID: vi.fn(crypto.randomUUID) };
});

function makeCall(ws: WorkspaceUid = "payments" as WorkspaceUid): Call {
  const signal = new AbortController().signal;
  const deadlineMs = Date.now() + 60_000;
  return {
    callId: `call-${Math.random().toString(36).slice(2, 8)}`,
    logicalCallId: "log-kb",
    operationId: `op-${Math.random().toString(36).slice(2, 8)}`,
    attemptId: "att-1" as AttemptId,
    permissionHandle: `perm-${ws}` as PermissionHandle,
    scope: {
      workspaceId: ws as unknown as WorkspaceId,
      workspaceUid: ws,
      instanceId: "inst-kb" as InstanceId,
      generation: "gen-1" as GenerationId,
      deadlineMs,
      signal,
    },
    fence: 1,
    deadlineMs,
    signal,
  };
}

describe("P09 & P10 — LLM Wiki Maintenance, Unmerged Isolation, CodeGraph, Weighted RRF Fusion, Partitioned Audit & Continuous Auto-Optimization", () => {
  let testDir: string;

  beforeEach(() => {
    testDir = join(TMP_ROOT, `run-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    mkdirSync(testDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(testDir, { recursive: true, force: true });
  });

  it("T100: completes a judged Wiki update from its first write receipt without asking the judge again", async () => {
    const file = join(testDir, "resume.sqlite");
    const workspace = "payments" as WorkspaceUid;
    const call = makeCall(workspace);
    const repositoryId = "org/recovery";
    const scope = buildKnowledgeScopeKey({ workspaceUid: workspace, repositoryId, purpose: "formal", permissionDomain: "default" });
    const revision = "committed-fixture";
    const source = makeSourceRef("config/service.ts", revision, scope);
    let judgeCalls = 0;
    const first = createSqliteStorageBundle({ dbPath: file });
    const judge = {
      async evaluateDelta() {
        judgeCalls++;
        return ["timeout", "heartbeat"].map((id) => ({
          action: "add" as const, reasonCode: "code_change", citations: [source],
          proposedEntry: {
            id, scope, version: 0, title: id, fact: `Approved rule for ${id}.`, citations: [source],
            status: "active" as const, purpose: "formal" as const, createdAt: 0,
          },
        }));
      },
    };
    let key: string;
    try {
      const wiki = createLlmWikiBundle({ stateStore: first.stateStore });
      const engine = new KnowledgeMaintenanceEngine({ stateStore: first.stateStore, judge, primaryStore: {
        ...wiki.store,
        async commit(change, scope) {
          await wiki.store.commit(change, scope);
          throw Error("fixture stopped after committed Wiki write");
        },
      } });
      key = (await engine.recordReviewDelta({
        workspaceUid: workspace, repositoryId, rootRunId: "knowledge-recovery", sourceRevision: revision, isUnmerged: false,
        finishReason: "no_findings", changedPaths: ["config/service.ts"], hitEntryIds: [], missedQueries: [],
        obligations: [{ id: "config", question: "Review changed service rules", sourceRefs: [source], relationType: "project_rule" }],
      }, call)).deltaKey;
      await expect(engine.runIncrementalMaintenance({ deltaKey: key }, call)).rejects.toThrow("stopped after committed Wiki write");
      expect((await wiki.store.snapshot(scope, call)).version).toBe(1);
    } finally {
      first.close();
    }

    const successor = createSqliteStorageBundle({ dbPath: file });
    try {
      const wiki = createLlmWikiBundle({ stateStore: successor.stateStore });
      const engine = new KnowledgeMaintenanceEngine({ stateStore: successor.stateStore, primaryStore: wiki.store, judge });
      const result = await engine.runIncrementalMaintenance({ deltaKey: key }, { ...call, callId: "successor", fence: 2 });
      expect(result).toMatchObject({ status: "completed", committedEntries: ["timeout", "heartbeat"], versions: [
        { id: "timeout", previous: null, head: 1 }, { id: "heartbeat", previous: null, head: 2 },
      ] });
      expect(judgeCalls).toBe(1);
      expect((await wiki.store.snapshot(scope, call)).version).toBe(2);
      for (const id of result.committedEntries) expect((await wiki.store.history({ scope, id }, call)).items).toHaveLength(1);
    } finally {
      successor.close();
    }
  });

  it("P09 (T06, T09, T77-T79, T82, T91): LLM Wiki incremental maintenance, conflict resolution, late-commit protection, unmerged isolation -> merge verify & isolated diagnostics", async () => {
    const clock = new FakeClock(Date.parse("2026-04-10T10:00:00Z"));
    const sqlite = createSqliteStorageBundle({ dbPath: join(testDir, "p09.sqlite"), now: () => clock.now() });
    const wiki = createLlmWikiBundle({ stateStore: sqlite.stateStore, now: () => clock.now() });
    const diagStore = new RuntimeDiagnosticsStore(sqlite.stateStore, () => clock.now());
    const budgetLedger = new BackgroundBudgetLedger(sqlite.stateStore, () => clock.now());
    const ws = "payments" as WorkspaceUid;
    const call = makeCall(ws);

    try {
      const formalScope = buildKnowledgeScopeKey({ workspaceUid: ws, purpose: "formal", permissionDomain: "default", repositoryId: "org/app" });
      const emptySnapshot = await wiki.retriever.pin({ scope: formalScope, revision: "rev-1" }, call);

      // 1. Seed initial Wiki fact: default timeout is 30s
      await wiki.store.commit(
        {
          operationId: "seed-1",
          expectedVersion: null,
          inputDigest: "d-seed",
          payload: {
            id: "config-timeout",
            scope: formalScope,
            version: 1,
            title: "HTTP Client Default Timeout",
            fact: "Default timeout is 30 seconds.",
            citations: [makeSourceRef("src/config.ts", "rev-1", formalScope)],
            applicablePaths: ["src/config.ts"],
            status: "active",
            createdAt: clock.now(),
            purpose: "formal",
          },
        },
        call,
      );
      const firstSnapshot = await wiki.retriever.pin({ scope: formalScope, revision: "rev-1" }, call);
      const stranger = makeCall("another-workspace" as WorkspaceUid);
      await expect(wiki.store.history({ scope: formalScope, id: "config-timeout" }, stranger)).rejects.toThrow(ErrorCode.Denied);
      await expect(wiki.retriever.search({ query: "timeout", snapshot: firstSnapshot, limit: { currency: "USD" } }, stranger))
        .rejects.toThrow(ErrorCode.Denied);

      // Record a runtime diagnostic failure -> MUST NOT appear in Wiki knowledge retrieval!
      await diagStore.record({ workspaceUid: ws, runId: "r-err", category: "tool_timeout", summary: "Timeout hitting 30s during sandbox probe" }, call);
      expect(await diagStore.listForWorkspace(ws, call)).toHaveLength(1);

      let judgeCalls = 0;
      const judge: Judge = {
        async checkFreshness({ obligations, entries }) {
          judgeCalls += 1;
          const out: Awaited<ReturnType<Judge["checkFreshness"]>>[number][] = [];
          for (const ob of obligations) {
            const existing = entries.find((e) => e.id === ob.id);
            if (existing && ob.expectedFact && existing.fact !== ob.expectedFact) {
              out.push({
                action: "update",
                targetEntryId: existing.id,
                proposedEntry: {
                  ...existing,
                  fact: ob.expectedFact,
                  citations: ob.sourceRefs,
                },
                reasonCode: "source_updated_fact",
                citations: ob.sourceRefs,
              });
            }
          }
          return out;
        },
        async findGaps({ obligations, observations }) {
          const existingIds = new Set((observations as KnowledgeEntry[]).map((e) => e.id));
          return obligations
            .filter((ob) => !existingIds.has(ob.id) && ob.expectedFact)
            .map((ob) => ({
              action: "add" as const,
              proposedEntry: {
                id: ob.id,
                scope: formalScope,
                version: 1,
                title: ob.question,
                fact: ob.expectedFact!,
                citations: ob.sourceRefs,
                applicablePaths: ob.sourceRefs.map((r) => r.path ?? "").filter(Boolean),
                status: "active" as const,
                createdAt: clock.now(),
                purpose: "formal" as const,
              },
              reasonCode: "missing_fact_added",
              citations: ob.sourceRefs,
            }));
        },
        async resolveConflict({ candidate, sources }) {
          return { action: "update", targetEntryId: candidate.id, proposedEntry: candidate, reasonCode: "model_replace", citations: sources };
        },
      };

      const engine = new KnowledgeMaintenanceEngine({
        stateStore: sqlite.stateStore,
        primaryStore: wiki.store,
        judge,
        budgetLedger,
        budgetPolicy: { model_cost_ratio: 0.3, concurrency_ratio: 0.25, daily_maintenance_allowance_micros: 2_000_000, currency: "USD" },
        findEntriesBySourcePath: (s, p, c) => wiki.findBySourcePath(s, p, c),
        now: () => clock.now(),
      });

      // 2. Zero-finding formal review updates timeout 30s -> 3s AND adds missing env override!
      clock.advance(60_000);
      const rev2Time = clock.now();
      const d1 = await engine.recordReviewDelta(
        {
          workspaceUid: ws,
          rootRunId: "run-formal-2",
          repositoryId: "org/app",
          isUnmerged: false,
          sourceRevision: "rev-2",
          commitTimestampMs: rev2Time,
          finishReason: "no_findings",
          changedPaths: ["src/config.ts"],
          hitEntryIds: [],
          missedQueries: ["env timeout override"],
          obligations: [
            { id: "config-timeout", question: "HTTP Client Default Timeout", sourceRefs: [makeSourceRef("src/config.ts", "rev-2", formalScope)], expectedFact: "Default timeout is 3 seconds.", relationType: "fact" },
            { id: "config-env-override", question: "Timeout Env Override", sourceRefs: [makeSourceRef("src/config.ts", "rev-2", formalScope)], expectedFact: "AICR_TIMEOUT_MS overrides default timeout.", relationType: "fact" },
          ],
        },
        call,
      );
      // Duplicate delta registration for same rootRunId is idempotent!
      const d1Dup = await engine.recordReviewDelta(
        { workspaceUid: ws, rootRunId: "run-formal-2", repositoryId: "org/app", isUnmerged: false, sourceRevision: "rev-2", finishReason: "no_findings", changedPaths: ["src/config.ts"], hitEntryIds: [], missedQueries: [], obligations: [] },
        call,
      );
      expect(d1Dup.deltaKey).toBe(d1.deltaKey);

      const m1 = await engine.runIncrementalMaintenance({ deltaKey: d1.deltaKey, estimatedCostMicros: 500_000, actualCostMicros: 400_000 }, call);
      expect(m1.status).toBe("completed");
      expect(m1.committedEntries).toEqual(["config-timeout", "config-env-override"]);

      // Verify v1 history preserved AND latest is v2 (3 seconds); restore v1 works via new v3 commit!
      const hist = await wiki.store.history({ scope: formalScope, id: "config-timeout" }, call);
      expect(hist.items).toHaveLength(2);
      expect(hist.items[0]!.fact).toContain("30 seconds");
      expect(hist.items[1]!.fact).toContain("3 seconds");
      const query = { query: "timeout", limit: { currency: "USD" } };
      expect((await wiki.retriever.search({ ...query, snapshot: emptySnapshot }, call)).items).toEqual([]);
      const prior = await wiki.retriever.search({ ...query, snapshot: firstSnapshot }, call);
      expect(prior.items.map(({ version, text }) => ({ version, text }))).toEqual([
        { version: 1, text: expect.stringContaining("30 seconds") },
      ]);

      // 3. Late-arriving older commit (rev-0, older timestamp) MUST NOT overwrite 3s back to 30s!
      const dStale = await engine.recordReviewDelta(
        {
          workspaceUid: ws,
          rootRunId: "run-late-old-branch",
          repositoryId: "org/app",
          isUnmerged: false,
          sourceRevision: "rev-0",
          commitTimestampMs: rev2Time - 3_600_000,
          finishReason: "completed",
          changedPaths: ["src/config.ts"],
          hitEntryIds: ["config-timeout"],
          missedQueries: [],
          obligations: [
            { id: "config-timeout", question: "HTTP Client Default Timeout", sourceRefs: [makeSourceRef("src/config.ts", "rev-0", formalScope)], expectedFact: "Default timeout is 30 seconds.", relationType: "fact" },
          ],
        },
        call,
      );
      const mStale = await engine.runIncrementalMaintenance({ deltaKey: dStale.deltaKey }, call);
      expect(mStale.skippedStaleOverwrites).toEqual(["config-timeout"]);
      expect((await wiki.store.readVersion({ scope: formalScope, id: "config-timeout", version: 2 }, call))?.fact).toContain("3 seconds");

      // 4. Cancelled run triggers ZERO Judge calls! (T91)
      const callsBeforeCancel = judgeCalls;
      const dCancel = await engine.recordReviewDelta(
        { workspaceUid: ws, rootRunId: "run-cancelled", repositoryId: "org/app", isUnmerged: false, sourceRevision: "rev-3", finishReason: "cancelled", changedPaths: ["src/config.ts"], hitEntryIds: [], missedQueries: [], obligations: [] },
        call,
      );
      const mCancel = await engine.runIncrementalMaintenance({ deltaKey: dCancel.deltaKey }, call);
      expect(mCancel.status).toBe("skipped_cancelled");
      expect(judgeCalls).toBe(callsBeforeCancel);

      // 5. Unmerged PR knowledge stays strictly isolated in temporary scope -> on merge, sealed & re-verified into formal! (T77, T78)
      const dPr = await engine.recordReviewDelta(
        {
          workspaceUid: ws,
          rootRunId: "run-pr-42",
          repositoryId: "org/app",
          isUnmerged: true,
          changeIdentity: "pr#42",
          changeOpenSeq: 1,
          sourceRevision: "pr42-sha1",
          finishReason: "completed",
          changedPaths: ["src/billing.ts"],
          hitEntryIds: [],
          missedQueries: [],
          obligations: [
            { id: "pr42-rule", question: "Billing precision", sourceRefs: [makeSourceRef("src/billing.ts", "pr42-sha1", "tmp")], expectedFact: "Use integer micros.", relationType: "fact" },
          ],
        },
        call,
      );
      await engine.runIncrementalMaintenance({ deltaKey: dPr.deltaKey }, call);

      // Formal search MUST NOT see unmerged pr42-rule!
      const fSnap = await wiki.retriever.pin({ scope: formalScope, revision: "rev-2" }, call);
      const fHits = await wiki.retriever.search({ query: "integer micros", snapshot: fSnap, limit: { currency: "USD", maxCalls: 5 } }, call);
      expect(fHits.items.some((i) => i.entryId === "pr42-rule")).toBe(false);

      // Merge PR#42 -> seals temp entry & re-verifies final merged fact into formal store!
      const integrated = await engine.onChangeIntegrated(
        {
          workspaceUid: ws,
          repositoryId: "org/app",
          tempScopeKey: dPr.scopeKey,
          mergedRevision: "main-merge-42",
          changedPaths: ["src/billing.ts"],
          finalMergedObligations: [
            { id: "billing-micros", question: "Billing precision", sourceRefs: [makeSourceRef("src/billing.ts", "main-merge-42", formalScope)], expectedFact: "All billing uses integer micros.", relationType: "fact" },
          ],
        },
        call,
      );
      expect(integrated.sealedTempEntries).toBe(1);
      expect(integrated.formalCommittedEntries).toEqual(["billing-micros"]);
      const fSnapAfter = await wiki.retriever.pin({ scope: formalScope, revision: "main-merge-42" }, call);
      const fHitsAfter = await wiki.retriever.search({ query: "integer micros", snapshot: fSnapAfter, limit: { currency: "USD", maxCalls: 5 } }, call);
      expect(fHitsAfter.items.some((i) => i.entryId === "billing-micros")).toBe(true);
    } finally {
      sqlite.close();
    }
  });

  it("P10 (T05-T07, T10, T66-T75, T92, T93, T96): CodeGraph incremental parity + revocation, RRF fusion, Partitioned Audit, Long-Term Gain, Marginal Contribution, Metamorphic, External Scorer & Auto-Optimization", async () => {
    const clock = new FakeClock(Date.parse("2026-04-10T10:00:00Z"));
    const sqlite = createSqliteStorageBundle({ dbPath: join(testDir, "p10.sqlite"), now: () => clock.now() });
    const ws = "payments" as WorkspaceUid;
    const call = makeCall(ws);

    try {
      // 1. Formal CodeGraph: 2 same-named functions, cross-file call, dynamic dispatch, incremental sync === clean rebuild, path revocation! (T05, T10)
      const srcDir = join(testDir, "codegraph-src");
      mkdirSync(join(srcDir, "a"), { recursive: true });
      mkdirSync(join(srcDir, "b"), { recursive: true });
      writeFileSync(join(srcDir, "a/auth.ts"), "export function verify(tok: string) {\n  return checkToken(tok);\n}\nexport function checkToken(t: string) {\n  return t.length > 0;\n}\n", "utf8");
      writeFileSync(join(srcDir, "b/handler.ts"), "import { checkToken } from '../a/auth';\nexport function verify(req: any) {\n  return handlers[req.kind](req);\n}\nexport function handleLogin(t: string) {\n  return checkToken(t);\n}\n", "utf8");

      const rootDir = join(testDir, "native-indices");
      const cg = createCodeGraphPlugin({ rootDir, now: () => clock.now() });
      const graphScope = buildKnowledgeScopeKey({ workspaceUid: ws, purpose: "formal", permissionDomain: "default", repositoryId: "org/app" });
      const idx1 = await cg.indexer.build({ tree: { treeId: "t1", rootRef: srcDir, snapshotDigest: "s1", readOnly: true }, version: "rev-1", knowledgeScope: graphScope }, call);
      expect(idx1.parserVersion).toBe("codegraph-1.6.0");
      const pinnedGraph = await cg.retriever.pin({ scope: graphScope, revision: "rev-1" }, call);
      const graphQuery = { snapshot: pinnedGraph, query: "handleLogin", limit: { currency: "USD" as const } };
      const search = await cg.retriever.search(graphQuery, call);
      expect(search.items).toHaveLength(1);
      const tokenSymbol = (await cg.retriever.search({ ...graphQuery, query: "checkToken" }, call)).items.find((hit) => hit.citations[0]?.path === "a/auth.ts");
      expect(tokenSymbol).toBeDefined();
      const callers = await cg.retriever.expand({ hit: tokenSymbol!, limit: graphQuery.limit }, call);
      expect([...new Set(callers.map(({ citations }) => citations[0]?.path))].sort()).toEqual(["a/auth.ts", "b/handler.ts"]);
      expect(callers.some(({ text }) => text.includes("handleLogin"))).toBe(true);
      expect(await cg.inspection.probe({ snapshot: pinnedGraph, obligationId: "verification", query: "dynamic_dispatch:verify" }, call))
        .toMatchObject({ state: "inapplicable", reasonCode: "dynamic_dispatch_unknown" });
      const otherWorkspace = makeCall("other");
      expect((await cg.retriever.search(graphQuery, otherWorkspace)).items).toHaveLength(0);
      expect(await cg.retriever.expand({ hit: search.items[0]!, limit: graphQuery.limit }, otherWorkspace)).toHaveLength(0);
      expect(await cg.retriever.hydrate(search.items[0]!, otherWorkspace)).toHaveLength(0);
      expect((await cg.retriever.search({ ...graphQuery, snapshot: { ...pinnedGraph, revision: "rev-2" } }, call)).items).toHaveLength(0);

      // Update b/handler.ts and delete a/auth.ts -> incremental sync matches clean full rebuild digest 100%!
      rmSync(join(srcDir, "a/auth.ts"));
      rmSync(join(srcDir, "b/handler.ts"));
      writeFileSync(join(srcDir, "b/service.ts"), "export function handleLogin(t: string) {\n  return t.trim();\n}\n", "utf8");
      clock.advance(1000);
      const tree = { treeId: "t2", rootRef: srcDir, snapshotDigest: "s2", readOnly: true };
      const idxInc = await cg.indexer.incremental({ previous: idx1, tree, deltaRef: makeSourceRef("b/service.ts", "rev-2", graphScope) }, call);
      const idxClean = await cg.indexer.build({ tree, version: "rev-2", knowledgeScope: graphScope }, call);
      expect(idxInc.manifestDigest).toBe(idxClean.manifestDigest);
      const snapshotFor = (snapshotId: string) => ({ ...pinnedGraph, snapshotId, revision: "rev-2" });
      const reopened = createCodeGraphPlugin({ rootDir });
      const incremental = await reopened.retriever.search({ ...graphQuery, snapshot: snapshotFor(idxInc.indexId) }, call);
      const clean = await cg.retriever.search({ ...graphQuery, snapshot: snapshotFor(idxClean.indexId) }, call);
      expect(incremental.items.map(({ text, citations }) => ({ text, citations }))).toEqual(clean.items.map(({ text, citations }) => ({ text, citations })));
      expect(incremental.items[0]?.citations[0]?.path).toBe("b/service.ts");
      expect((await cg.retriever.search({ ...graphQuery, query: "checkToken", snapshot: snapshotFor(idxInc.indexId) }, call)).items).toHaveLength(0);

      // Revoking b/handler.ts immediately clears its nodes from CodeGraph!
      await cg.revokePath("b/handler.ts", call);
      expect((await reopened.retriever.search(graphQuery, call)).items).toHaveLength(0);
      expect(await cg.retriever.hydrate(search.items[0]!, call)).toHaveLength(0);

      // 2. Weighted RRF Fusion exact worked example (knowledge.md): A=[X,Y], B=[Y,Z], k=60 -> Y > X > Z; shadow isolated!
      const makeStubRetriever = (backendId: string, ids: readonly string[]): Retriever => ({
        capabilities: async () => ({ backendId, relationTypes: ["fact"], supportsExactProbe: true, supportsEnumerate: true, readOnly: true }),
        pin: async ({ scope, revision }) => ({ snapshotId: `${backendId}-s`, scope, version: 1, revision, purpose: "formal" }),
        search: async () => ({
          items: ids.map((id, i) => ({
            entryId: id,
            backendId,
            version: 1,
            score: 1 - i * 0.1,
            text: `Fact ${id}`,
            citations: [makeSourceRef(`src/${id}.ts`, "rev-1", "s")],
            relationType: "fact",
          })),
          snapshot: `${backendId}-s`,
          truncated: false,
        }),
        expand: async () => [],
        hydrate: async (h) => h.citations,
        cancel: async (qId) => ({ id: qId, operationId: "op", state: "confirmed", at: clock.now(), digest: "d" }),
      });

      const fusion = createWeightedRrfFusionPolicy({
        memberWeights: { "llm-wiki": 1, codegraph: 1 },
        shadowBackends: ["shadow-rag"],
        rrfK: 60,
      });
      const rMap = new Map<string, Retriever>([
        ["llm-wiki", makeStubRetriever("llm-wiki", ["X", "Y"])],
        ["codegraph", makeStubRetriever("codegraph", ["Y", "Z"])],
        ["shadow-rag", makeStubRetriever("shadow-rag", ["Z", "W"])],
        ["billion-context", makeStubRetriever("billion-context", ["SESSION_ONLY"])],
      ]);
      const sMap = new Map([
        ["llm-wiki", { snapshotId: "s1", scope: "ws", version: 1, revision: "rev-1", purpose: "formal" as const }],
        ["codegraph", { snapshotId: "s2", scope: "ws", version: 1, revision: "rev-1", purpose: "formal" as const }],
        ["shadow-rag", { snapshotId: "s3", scope: "ws", version: 1, revision: "rev-1", purpose: "formal" as const }],
        ["billion-context", { snapshotId: "s4", scope: "ws", version: 1, revision: "rev-1", purpose: "formal" as const }],
      ]);

      const fusedRes = await queryMultiKnowledgeBases(
        { mode: "fusion", primaryId: "llm-wiki", retrievers: rMap, snapshots: sMap, fusionPolicy: fusion, query: "test", limit: { currency: "USD", maxCalls: 10 } },
        call,
      );
      expect(fusedRes.formalEvidence.map((e) => e.entryId)).toEqual(["Y", "X", "Z"]);
      expect(fusedRes.formalEvidence[0]!.score).toBeCloseTo(1 / 62 + 1 / 61, 6);
      expect(fusedRes.formalEvidence[0]!.citations).toHaveLength(1);
      expect(fusedRes.shadowEvidenceByBackend["shadow-rag"]?.map((e) => e.entryId)).toEqual(["Z", "W"]);
      // billion-context NEVER participates in knowledge fusion!
      expect(fusedRes.formalEvidence.some((e) => e.backendId === "billion-context")).toBe(false);

      const wikiRetriever = rMap.get("llm-wiki")!;
      const graphRetriever = rMap.get("codegraph")!;
      async function transform(mode: "duplicate" | "conflict" | "revoked") {
        const retrievers = new Map(rMap);
        if (mode === "duplicate") retrievers.set("llm-wiki", {
          ...wikiRetriever,
          async search(query, call) {
            const page = await wikiRetriever.search(query, call);
            const first = page.items[0]!;
            return { ...page, items: [first, { ...first, entryId: "duplicate-id", text: " Fact  X " }, ...page.items.slice(1)] };
          },
        });
        if (mode === "conflict") retrievers.set("codegraph", {
          ...graphRetriever,
          async search(query, call) {
            const page = await graphRetriever.search(query, call);
            return { ...page, items: page.items.map((item) => item.entryId === "Y" ? { ...item, text: "Conflicting fact Y" } : item) };
          },
        });
        const fusionPolicy = createWeightedRrfFusionPolicy({
          memberWeights: { "llm-wiki": 1, codegraph: 1 },
          shadowBackends: ["shadow-rag"],
          ...(mode === "revoked" ? { isSourceRevoked: (path: string) => path === "src/Y.ts" } : {}),
        });
        return (await queryMultiKnowledgeBases({
          mode: "fusion", primaryId: "llm-wiki", retrievers, snapshots: sMap, fusionPolicy, query: "test", limit: { currency: "USD", maxCalls: 10 },
        }, call)).formalEvidence;
      }
      const duplicated = await transform("duplicate");
      const conflicting = await transform("conflict");
      const revoked = await transform("revoked");
      const metamorphicResults = evaluateMetamorphicSuite([
        {
          caseId: "duplicate-source", transformation: "duplicate_source",
          passed: JSON.stringify(duplicated) === JSON.stringify(fusedRes.formalEvidence), blocksRolloutOnFailure: false,
        },
        {
          caseId: "separate-conflicting-facts", transformation: "conflict_isolation",
          passed: conflicting.filter(({ entryId }) => entryId === "Y").map(({ text }) => text).sort().join("|") === "Conflicting fact Y|Fact Y",
          blocksRolloutOnFailure: false,
        },
        {
          caseId: "revoked-source", transformation: "revocation_non_resurrection",
          passed: revoked.length === 2 && revoked.every(({ citations }) => citations.every(({ path }) => path !== "src/Y.ts")),
          blocksRolloutOnFailure: true,
        },
      ]);
      expect(metamorphicResults).toEqual({ violationRate: 0, blockedByCriticalFailure: false, failedCaseIds: [] });

      // 3. Periodic Partitioned Audit Scheduler: free check when 0 paid budget -> blocked_budget -> resumes cleanly when budget returns! (T06, T07, T10, T93)
      const scheduler = new PeriodicPartitionedAuditScheduler(sqlite.stateStore, () => clock.now());
      const cycle = await scheduler.startCycle(
        {
          workspaceUid: ws,
          repositoryId: "org/app",
          revision: "rev-10",
          maxFilesPerPartition: 2,
          units: [
            { unitId: "u1", module: "auth", path: "src/auth/a.ts", bytes: 100, revision: "rev-10", contentDigest: "d1" },
            { unitId: "u2", module: "auth", path: "src/auth/b.ts", bytes: 200, revision: "rev-10", contentDigest: "d2" },
            { unitId: "u3", module: "billing", path: "src/billing/c.ts", bytes: 300, revision: "rev-10", contentDigest: "d3" },
          ],
        },
        call,
      );

      // Tick 1: 0 paid budget -> free unit u1 verifies, paid unit u2 stays blocked_budget (NOT falsely counted as verified!)
      const tick1 = await scheduler.runTick(
        {
          cycleId: cycle.cycleId,
          maxUnitsThisTick: 2,
          paidBudgetAvailable: false,
          inspectUnit: async (u) => ({ obligationsChecked: 1, allMissingCount: u.unitId === "u1" ? 1 : 0, requiresPaidModel: u.unitId !== "u1" }),
        },
        call,
      );
      expect(tick1.metrics.verifiedUnits).toBe(1);
      expect(tick1.metrics.blockedBudgetUnits).toBe(1);
      expect(tick1.metrics.unitCoverage).toBeCloseTo(1 / 3, 4);
      expect(tick1.metrics.partitionCoverage).toBe(0);

      // Tick 2: paid budget restored -> finishes remaining units u2 & u3 -> 100% unit/byte/partition coverage!
      const tick2 = await scheduler.runTick(
        {
          cycleId: cycle.cycleId,
          maxUnitsThisTick: 5,
          paidBudgetAvailable: true,
          inspectUnit: async () => ({ obligationsChecked: 1, allMissingCount: 0, requiresPaidModel: true }),
        },
        call,
      );
      expect(tick2.metrics.unitCoverage).toBe(1);
      expect(tick2.metrics.byteCoverage).toBe(1);
      expect(tick2.metrics.partitionCoverage).toBe(1);

      // Shared gap detection: all applicable confirm missing -> all_missing!
      const wikiBundle = createLlmWikiBundle({ stateStore: sqlite.stateStore, now: () => clock.now() });
      const emptyScope = buildKnowledgeScopeKey({ workspaceUid: ws, purpose: "formal", permissionDomain: "default", repositoryId: "empty" });
      const wSnap = await wikiBundle.retriever.pin({ scope: emptyScope, revision: "rev-1" }, call);
      const wikiInspection = { backendId: "llm-wiki", inspection: wikiBundle.inspection, snapshot: wSnap };
      const sharedGap = await detectSharedKnowledgeGap(
        { obligationId: "ob-missing", query: "nonexistent_symbol_xyz", inspections: [{ ...wikiInspection, exactEntryId: "fixture-key" }] },
        call,
      );
      expect(sharedGap.classification).toBe("all_missing");
      const noProof = await detectSharedKnowledgeGap(
        { obligationId: "ob-unknown", query: "nonexistent_symbol_xyz", inspections: [wikiInspection] }, call,
      );
      expect(noProof).toEqual({ classification: "unknown", perBackend: { "llm-wiki": "unknown" } });
      const otherBackend = { ...wikiInspection, backendId: "another-backend", inspection: { async probe() {
        return { state: "present" as const, entryIds: ["verified-fixture"] };
      } } };
      const crossCheck = await detectSharedKnowledgeGap(
        { obligationId: "ob-unknown", query: "nonexistent_symbol_xyz", inspections: [wikiInspection, otherBackend] }, call,
      );
      expect(crossCheck.classification).toBe("unknown");

      // 4. Continuous Evaluation, Long-Term Gain, Marginal Contribution, Metamorphic, External Scorer & Authorized Auto-Optimization (T66-T75, T96)
      const sampling = sampleKnowledgeEvaluations({ workspaceUid: ws, rootRunId: "r-10", applicableUpdateIds: ["upd-1", "upd-2"] });
      expect(sampling.updateSelectionProbability).toBeCloseTo(0.05, 6); // 10% / 2 updates

      const gain = computeLongTermUpdateGain({
        updateId: "upd-1",
        observedDays: 30,
        requiredWindowDays: 90,
        opportunities: [
          { changeId: "c1", retrieved: true, adoptedCorrectly: true, pairedEvaluated: true, defectsWithUpdate: 2, defectsWithoutUpdate: 1 },
          { changeId: "c2", retrieved: true, adoptedCorrectly: false, pairedEvaluated: true, defectsWithUpdate: 1, defectsWithoutUpdate: 1 },
          { changeId: "c1", retrieved: true, adoptedCorrectly: true, pairedEvaluated: true, defectsWithUpdate: 2, defectsWithoutUpdate: 1 }, // dup changeId deduped!
        ],
      });
      expect(gain.uniqueOpportunities).toBe(2);
      expect(gain.reuseRate).toBe(0.5);
      expect(gain.status).toBe("observing"); // 30d < 90d window!

      const marginal = computeMarginalContribution({ scoreWithoutB: 0.72, scoreWithB: 0.84, costWithoutB: 1000, costWithB: 1300 });
      expect(marginal.qualityGain).toBeCloseTo(0.12, 4);
      expect(marginal.costDelta).toBe(300);

      const metaFail = evaluateMetamorphicSuite([
        { caseId: "m1", transformation: "distractor_stability", passed: true, blocksRolloutOnFailure: false },
        { caseId: "m2", transformation: "revocation_non_resurrection", passed: false, blocksRolloutOnFailure: true },
      ]);
      expect(metaFail.blockedByCriticalFailure).toBe(true);

      // A scorer sees labeled trial results and returns only approved metric points.
      const extScorer: Scorer = {
        async score(input) {
          const matches = new Set(input.trial.data?.["covered"] as string[]);
          const numerator = input.labels.checklistIds.filter((id) => matches.has(id)).length;
          const denominator = input.labels.checklistIds.length;
          return {
            trialId: input.trial.trialId,
            scorerId: "ext.scorer",
            metricVersion: "1.0.0",
            comparable: true,
            points: [{ key: "ext.path_coverage", version: "1.0", numerator, denominator, value: numerator / denominator, unit: "ratio" }],
          };
        },
      };
      const checklistIds = Array.from({ length: 10 }, (_, index) => "check-" + index);
      const scoreInput = {
        trial: { trialId: "t1", caseId: "c1", changeId: "ch1", arm: "fusion", status: "completed" as const,
          usageRefs: [], costMicros: 100, durationMs: 50, data: { covered: checklistIds.slice(0, 7) } },
        labels: { caseId: "c1", checklistIds, confirmedDefectIds: [] },
      };
      const approval = { scorerId: "ext.scorer", metricVersion: "1.0.0",
        points: [{ key: "ext.path_coverage", version: "1.0", unit: "ratio" as const }] };
      const scored = await runExternalScorerPlugin(extScorer, scoreInput, approval, call);
      expect(scored.points[0]?.value).toBe(0.7);
      const declaredPoint = scored.points[0]!;
      for (const report of [
        { ...scored, trialId: "foreign" },
        { ...scored, metricVersion: "unapproved" },
        { ...scored, points: [{ ...declaredPoint, key: "host.metric" }] },
        { ...scored, points: [{ ...declaredPoint, value: 1 }] },
        { ...scored, points: [{ ...declaredPoint, numerator: 12 }] },
        { ...scored, points: [{ ...declaredPoint, version: "0.9" }] },
      ]) {
        await expect(runExternalScorerPlugin({ score: async () => report }, scoreInput, approval, call))
          .rejects.toThrow(ErrorCode.InvalidContract);
      }
      const unsolicited = { ...scored, points: [{ ...declaredPoint, privateLabel: "do not carry into statistics" }] };
      expect(await runExternalScorerPlugin({ score: async () => unsolicited }, scoreInput, approval, call)).toEqual(scored);

    } finally {
      sqlite.close();
    }
  });

  const postgresUrl = process.env["AICR_PG_TEST_URL"];
  async function verifyCanary(connectionString?: string) {
    const clock = new FakeClock(Date.now());
    const bundle = connectionString
      ? createPostgresStorageBundle({ connectionString, namespace: `kb-canary-${randomUUID()}` })
      : createSqliteStorageBundle({ dbPath: join(testDir, "strategy.sqlite") });
    const call = makeCall();
    try {
      if ("ensureSchema" in bundle) await bundle.ensureSchema();
      const optimizer = new KnowledgeStrategyOptimizer(bundle.stateStore, () => clock.now());
      const scopeKey = "formal:repo";
      const stable = { topK: 48, rrfK: 60, memberWeights: { "llm-wiki": 1, codegraph: 1 } };
      await optimizer.initializePolicy(scopeKey, stable, "generation-1", call);
      const bounds = { allowedTargets: ["ranking", "fusion"] as const, topKRange: [16, 64] as const, rrfKRange: [20, 100] as const, canaryPercent: 10 };
      const start = { scopeKey, bounds, expectedPolicyVersion: 1, candidate: { ...stable, topK: 64 }, authorization: "generation-1",
        expiresAt: clock.now() + 100_000, shadowGain: 0.2, evidenceComplete: true, metamorphicBlocked: false };
      const metrics = { netGain: 0.08, severeRegression: false, sufficientSamples: true, completeUsage: true };
      const settle = { scopeKey, authorization: start.authorization, metrics };
      const read = () => bundle.stateStore.read({ collection: "knowledge_retrieval_strategy", key: scopeKey }, call);

      expect(await optimizer.settleCanary({ ...settle, trialId: "absent" }, call)).toBe("stale");
      expect(await optimizer.startCanary({ ...start, evidenceComplete: false }, call)).toBeUndefined();
      expect(await optimizer.startCanary({ ...start, metamorphicBlocked: true }, call)).toBeUndefined();
      expect(await optimizer.startCanary({ ...start, bounds: { ...bounds, canaryPercent: 0 } }, call)).toBeUndefined();
      for (const candidate of [
        { ...start.candidate, topK: 128 },
        { ...start.candidate, topK: Number.NaN },
        { ...start.candidate, memberWeights: { "llm-wiki": 1, unbound: 1 } },
        { ...start.candidate, memberWeights: { ...stable.memberWeights, codegraph: 0 } },
      ]) {
        await expect(optimizer.startCanary({ ...start, candidate }, call)).rejects.toThrow(ErrorCode.InvalidContract);
      }
      await expect(optimizer.startCanary({ ...start, bounds: { ...bounds, allowedTargets: ["fusion"] } }, call))
        .rejects.toThrow(ErrorCode.InvalidContract);

      // The trial ID seeds the 200 assignments. Fresh random IDs can put
      // 40 or more in the 10% cohort even with correct deterministic routing.
      vi.mocked(randomUUID).mockReturnValueOnce("00000000-0000-4000-8000-000000000001");
      const trial = await optimizer.startCanary(start, call);
      expect(trial).toMatchObject({ percent: 10, candidate: start.candidate });
      expect((await read())?.value).toMatchObject({ ...stable, status: "canary", trial });
      const sample = async (expected: number) => {
        const selected = [];
        for (let index = 0; index < 200; index++) {
          const pick = await optimizer.selectForReview(scopeKey, start.authorization, "review-" + index, 10, call);
          if (pick?.trial?.assigned) selected.push(pick);
        }
        expect(selected.length).toBeGreaterThan(4);
        expect(selected.length).toBeLessThan(40);
        expect(selected).toHaveLength(expected);
        return selected[0]!;
      };
      const selected = await sample(13);
      expect(await optimizer.parametersForReview(selected, call)).toEqual(start.candidate);
      expect(await optimizer.selectForReview(scopeKey, "generation-2", "review-1", 10, call)).toBeUndefined();
      expect(await optimizer.startCanary({ ...start, candidate: { ...stable, rrfK: 70 } }, call)).toBeUndefined();
      expect(await optimizer.settleCanary({ ...settle, trialId: "another-trial" }, call)).toBe("stale");
      expect(await optimizer.settleCanary({ ...settle, trialId: trial!.id, metrics: { ...metrics, completeUsage: false } }, call)).toBe("waiting");
      expect(await optimizer.settleCanary({ ...settle, trialId: trial!.id, metrics: { ...metrics, sufficientSamples: false } }, call)).toBe("waiting");
      expect((await read())?.value).toMatchObject({ ...stable, status: "canary", trial });

      const restarted = new KnowledgeStrategyOptimizer(bundle.stateStore, () => clock.now());
      expect(await restarted.settleCanary({ ...settle, trialId: trial!.id }, call)).toBe("promoted");
      expect((await read())?.value).toMatchObject({ ...start.candidate, policyVersion: 2, status: "active" });
      expect(await restarted.parametersForReview(selected, call)).toEqual(start.candidate);
      expect(await restarted.startCanary(start, call)).toBeUndefined();
      const retry = { ...start, expectedPolicyVersion: 2, candidate: { ...stable, rrfK: 50 } };
      vi.mocked(randomUUID).mockReturnValueOnce("00000000-0000-4000-8000-000000000002");
      const second = await restarted.startCanary(retry, call);
      const rejected = await sample(18);
      expect(await restarted.settleCanary({ ...settle, trialId: trial!.id }, call)).toBe("stale");
      expect(await restarted.settleCanary({ ...settle, trialId: second!.id,
        metrics: { ...metrics, severeRegression: true, sufficientSamples: false, completeUsage: false } }, call)).toBe("rolled_back");
      expect((await read())?.value).toEqual({ ...start.candidate, authorization: start.authorization,
        policyVersion: 3, status: "rolled_back", updatedAt: clock.now() });
      expect(await restarted.parametersForReview(rejected, call)).toEqual(start.candidate);
      const third = await restarted.startCanary({ ...retry, expectedPolicyVersion: 3 }, call);
      expect(await restarted.settleCanary({ ...settle, trialId: third!.id, authorization: "generation-2" }, call)).toBe("rolled_back");
      const last = await restarted.startCanary({ ...retry, expectedPolicyVersion: 4 }, call);
      clock.advance(100_000);
      expect(await restarted.settleCanary({ ...settle, trialId: last!.id }, call)).toBe("rolled_back");
      expect((await read())?.value).toMatchObject({ ...start.candidate, policyVersion: 5, status: "rolled_back" });
      const receipts = (await bundle.stateStore.scan<{ reason: string }>({
        collection: "knowledge_retrieval_decisions", prefix: scopeKey + ":",
      }, call)).items;
      expect(receipts.map(({ value }) => value.reason).sort()).toEqual(["accepted", "authorization_changed", "expired", "severe_regression"]);
      const packingTrial = { ...start, expectedPolicyVersion: 5, candidate: { ...start.candidate, packing: "fit" as const },
        expiresAt: clock.now() + 60_000 };
      await expect(restarted.startCanary(packingTrial, call)).rejects.toThrow(ErrorCode.InvalidContract);
      const pack = await restarted.startCanary({ ...packingTrial, bounds: { ...bounds, allowedTargets: ["packing"] } }, call);
      expect(await restarted.settleCanary({ ...settle, trialId: pack!.id }, call)).toBe("promoted");
      const packedPolicy = await restarted.selectForReview(scopeKey, start.authorization, "next-review", 10, call);
      expect(packedPolicy?.stable).toEqual(packingTrial.candidate);
    } finally {
      await bundle.close();
    }
  }

  it("T74 (SQLite): settles only the persisted trial and protects the stable policy", () => verifyCanary());
  it.skipIf(!postgresUrl)("T74 (PostgreSQL): settles only the persisted trial and protects the stable policy", () => verifyCanary(postgresUrl));
});

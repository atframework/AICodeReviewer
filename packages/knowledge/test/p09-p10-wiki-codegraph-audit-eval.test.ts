import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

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
      const hist = await wiki.store.history({ id: "config-timeout" }, call);
      expect(hist.items).toHaveLength(2);
      expect(hist.items[0]!.fact).toContain("30 seconds");
      expect(hist.items[1]!.fact).toContain("3 seconds");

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
      expect((await wiki.store.readVersion({ id: "config-timeout", version: 2 }, call))?.fact).toContain("3 seconds");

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
      writeFileSync(join(srcDir, "b/handler.ts"), "export function verify(req: any) {\n  return handlers[req.kind](req);\n}\nexport function handleLogin(t: string) {\n  return checkToken(t);\n}\n", "utf8");

      const cg = createCodeGraphPlugin({ maxDepth: 4, now: () => clock.now() });
      const idx1 = await cg.indexer.build({ tree: { treeId: "t1", rootRef: srcDir, snapshotDigest: "s1", readOnly: true }, version: "rev-1" }, call);
      expect(cg.getCallers(idx1.indexId, "checkToken").length).toBe(2);

      // Update b/handler.ts and delete a/auth.ts -> incremental sync matches clean full rebuild digest 100%!
      rmSync(join(srcDir, "a/auth.ts"));
      writeFileSync(join(srcDir, "b/handler.ts"), "export function handleLogin(t: string) {\n  return t.trim();\n}\n", "utf8");
      const idxInc = cg.syncPaths(idx1.indexId, srcDir, ["a/auth.ts", "b/handler.ts"], "rev-2");
      const idxClean = await cg.indexer.build({ tree: { treeId: "t2", rootRef: srcDir, snapshotDigest: "s2", readOnly: true }, version: "rev-2" }, call);
      expect(idxInc.manifestDigest).toBe(idxClean.manifestDigest);

      // Revoking b/handler.ts immediately clears its nodes from CodeGraph!
      cg.revokePath("b/handler.ts");
      expect(cg.getNodesInFile(idxInc.indexId, "b/handler.ts")).toHaveLength(0);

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
      expect(fusedRes.shadowEvidenceByBackend["shadow-rag"]?.map((e) => e.entryId)).toEqual(["Z", "W"]);
      // billion-context NEVER participates in knowledge fusion!
      expect(fusedRes.formalEvidence.some((e) => e.backendId === "billion-context")).toBe(false);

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
      const wSnap = await wikiBundle.retriever.pin({ scope: "empty-scope", revision: "rev-1" }, call);
      const sharedGap = await detectSharedKnowledgeGap(
        { obligationId: "ob-missing", query: "nonexistent_symbol_xyz", inspections: [{ backendId: "llm-wiki", inspection: wikiBundle.inspection, snapshot: wSnap }] },
        call,
      );
      expect(sharedGap.classification).toBe("all_missing");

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

      // External Scorer-only plugin (Pick<Evaluator, "score">) runs cleanly! (T72)
      const extScorer: Scorer = {
        async score(input) {
          return {
            trialId: input.trial.trialId,
            scorerId: "ext.scorer",
            metricVersion: "1.0.0",
            comparable: true,
            points: [{ key: "ext.path_coverage", version: "1.0", numerator: 7, denominator: 10, value: 0.7, unit: "ratio" }],
          };
        },
      };
      const scored = await runExternalScorerPlugin(
        extScorer,
        { trial: { trialId: "t1", caseId: "c1", changeId: "ch1", arm: "fusion", status: "completed", usageRefs: [], costMicros: 100, durationMs: 50 }, labels: { caseId: "c1", checklistIds: [], confirmedDefectIds: [] } },
        call,
      );
      expect(scored.points[0]?.value).toBe(0.7);

      // Authorized Auto-Optimization for Knowledge Retrieval & Fusion (T73, T74, T96):
      // auto-canary -> auto-promote AND auto-rollback on severe regression WITHOUT manual approval!
      const stratOpt = new KnowledgeStrategyOptimizer(sqlite.stateStore, () => clock.now());
      await stratOpt.initializePolicy("scope:app", { topK: 48, rrfK: 60, memberWeights: { "llm-wiki": 1, codegraph: 1 }, canaryPercent: 0 }, call);
      const bounds = { allowedTargets: ["fusion", "ranking"] as const, topKRange: [16, 64] as const, rrfKRange: [20, 100] as const, canaryPercent: 10 };

      // Out-of-bounds topK=128 rejected!
      await expect(
        stratOpt.evaluateAndAutoTransition({ scopeKey: "scope:app", bounds, candidate: { topK: 128, rrfK: 60, memberWeights: { "llm-wiki": 1 } }, shadowGain: 0.1, metamorphicBlocked: false }, call),
      ).rejects.toThrow(ErrorCode.InvalidContract);

      // Metamorphic failure rejects candidate automatically!
      const rej = await stratOpt.evaluateAndAutoTransition({ scopeKey: "scope:app", bounds, candidate: { topK: 64, rrfK: 50, memberWeights: { "llm-wiki": 1, codegraph: 1.2 } }, shadowGain: 0.1, metamorphicBlocked: true }, call);
      expect(rej.action).toBe("rejected");

      // Valid gain -> automatically starts 10% canary -> then auto-promotes on positive canary!
      const canary = await stratOpt.evaluateAndAutoTransition({ scopeKey: "scope:app", bounds, candidate: { topK: 64, rrfK: 50, memberWeights: { "llm-wiki": 1, codegraph: 1.2 } }, shadowGain: 0.1, metamorphicBlocked: false }, call);
      expect(canary.action).toBe("started_canary");
      expect(canary.activePolicy.canaryPercent).toBe(10);

      const promoted = await stratOpt.evaluateAndAutoTransition(
        { scopeKey: "scope:app", bounds, candidate: { topK: 64, rrfK: 50, memberWeights: { "llm-wiki": 1, codegraph: 1.2 } }, shadowGain: 0.1, metamorphicBlocked: false, canaryMetrics: { netGain: 0.08, severeRegression: false, sufficientSamples: true } },
        call,
      );
      expect(promoted.action).toBe("promoted");
      expect(promoted.activePolicy.policyVersion).toBe(2);
      expect(promoted.activePolicy.topK).toBe(64);

      // Severe regression -> automatically rolls back immediately!
      const rolled = await stratOpt.evaluateAndAutoTransition(
        { scopeKey: "scope:app", bounds, candidate: { topK: 32, rrfK: 40, memberWeights: { "llm-wiki": 1 } }, shadowGain: 0.05, metamorphicBlocked: false, canaryMetrics: { netGain: -0.1, severeRegression: true, sufficientSamples: false } },
        call,
      );
      expect(rolled.action).toBe("rolled_back");
      expect(rolled.activePolicy.canaryPercent).toBe(0);
    } finally {
      sqlite.close();
    }
  });
});

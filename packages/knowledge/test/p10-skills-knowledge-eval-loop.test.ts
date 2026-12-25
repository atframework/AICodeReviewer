import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { createLlmWikiBundle } from "@aicr/plugin-knowledge-llm-wiki";
import type { AttemptId, Call, GenerationId, InstanceId, PermissionHandle, WorkspaceId, WorkspaceUid } from "@aicr/plugin-sdk";
import type { KnowledgeEntry } from "@aicr/plugin-sdk/contracts/knowledge";
import type { Skill } from "@aicr/plugin-sdk/skills";
import { createPostgresStorageBundle } from "@aicr/plugin-storage-postgres";
import { createSqliteStorageBundle } from "@aicr/plugin-storage-sqlite";
import {
  checkSampleRatioMismatch,
  computeClusteredBootstrapCi,
  computeWeightedMissSelectionEstimate,
  runSkillAblation,
} from "@aicr/review";

import {
  buildKnowledgeScopeKey,
  computeKnowledgeLearningImpact,
  evaluateMultiKbSchemes,
  KnowledgeMaintenanceEngine,
  KnowledgeStrategyOptimizer,
  localizeKnowledgeLoss,
  makeSourceRef,
  reconcileTemporaryScopes,
  readTemporaryScope,
} from "../src/index.js";

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

function makeCall(workspaceUid = "ws-eval"): Call {
  const signal = new AbortController().signal;
  const deadlineMs = Date.now() + 30_000;
  return {
    callId: `c-${randomUUID().slice(0, 8)}`,
    logicalCallId: "lc-eval",
    operationId: `op-${randomUUID().slice(0, 8)}`,
    attemptId: "att-1" as AttemptId,
    permissionHandle: "perm-1" as PermissionHandle,
    scope: {
      workspaceId: workspaceUid as WorkspaceId,
      workspaceUid: workspaceUid as WorkspaceUid,
      instanceId: "inst-eval" as InstanceId,
      generation: "gen-1" as GenerationId,
      deadlineMs,
      signal,
    },
    fence: 1,
    deadlineMs,
    signal,
  };
}

async function openStore(backend: "sqlite" | "postgres") {
  if (backend === "postgres") {
    const connectionString = process.env["AICR_PG_TEST_URL"];
    if (!connectionString) return undefined;
    const pg = createPostgresStorageBundle({ connectionString, namespace: `kb_eval_${randomUUID().slice(0, 8)}` });
    await pg.ensureSchema();
    cleanups.push(() => pg.close());
    return pg;
  }
  const dir = mkdtempSync(join(tmpdir(), "aicr-kb-eval-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const sqlite = createSqliteStorageBundle({ dbPath: join(dir, "eval.sqlite") });
  cleanups.push(() => sqlite.close());
  return sqlite;
}

describe("Batch 5: Skills & Knowledge Continuous Eval, Loss Localization, Auto-Opt & Unmerged Lifecycle (T51-T79)", () => {
  it("recomputes skill-comparison.svg exact metrics: Horvitz-Thompson 26%, change-clustered bootstrap 95% CI, SRM & T55 dependency ablation", async () => {
    // 1. Exact SVG weighted miss-selection formula: (6/1 + 2/0.1) / (20/1 + 8/0.1) = 26 / 100 = 26%
    const ht = computeWeightedMissSelectionEstimate({
      diffAudited: 20,
      diffMissed: 6,
      diffSampleProb: 1,
      sameAudited: 8,
      sameMissed: 2,
      sameSampleProb: 0.1,
    });
    expect(ht.weightedMissed).toBe(26);
    expect(ht.weightedTotal).toBe(100);
    expect(ht.estimatedMissRate).toBe(0.26);

    // 2. Change-clustered bootstrap 95% CI deduplicates retries/rereviews by changeId
    const clusters = [
      { changeId: "chg-1", delta: 0.2 },
      { changeId: "chg-1", delta: 0.99 }, // duplicate retry must NOT narrow CI or skew point estimate!
      { changeId: "chg-2", delta: 0.1 },
      { changeId: "chg-3", delta: 0.15 },
      { changeId: "chg-4", delta: 0.25 },
      { changeId: "chg-5", delta: 0.3 },
      { changeId: "chg-6", delta: 0.18 },
    ];
    const ci = computeClusteredBootstrapCi(clusters, { iterations: 500 });
    expect(ci.clusterCount).toBe(6);
    expect(ci.sufficientSamples).toBe(true);
    expect(ci.lower95).toBeGreaterThan(0);
    expect(ci.upper95).toBeGreaterThan(ci.lower95!);

    // 3. SRM chi-squared detection (p < 0.001)
    const balanced = checkSampleRatioMismatch({ observedRouting: 25, observedRules: 75, targetRatio: 0.25 });
    expect(balanced.srmDetected).toBe(false);
    expect(balanced.observedRatio).toBe(0.25);

    const skewed = checkSampleRatioMismatch({ observedRouting: 550, observedRules: 450, targetRatio: 0.75 });
    expect(skewed.srmDetected).toBe(true);
    expect(skewed.pValue).toBeLessThan(0.001);

    // 4. T55 skill ablation: dependent skill marked inapplicable instead of mutating `requires`
    const makeSkill = (id: string, requires: string[]): Skill => ({
      id,
      owner: "repo",
      name: id,
      author: { description: `Skill ${id}`, origin: "frontmatter", sourceFormat: "aicr" },
      version: "1.0.0",
      digest: `dig-${id}`,
      bodyRef: `body-${id}`,
      resourceIds: [],
      requires,
      invocation: { allowModelAuto: true, allowUserManual: true, manualOnly: false, sourcePolicy: "default" },
      scope: "repository",
    });
    const baseSkills = [makeSkill("base-sec", []), makeSkill("jwt-audit", ["base-sec"]), makeSkill("sql-lint", [])];
    const ablation = await runSkillAblation({
      baseSkills,
      removeSkillIds: ["base-sec"],
      evaluateSet: async (active) => ({ recall: active.length / 3, costMicros: active.length * 100 }),
    });
    expect(ablation.removedIds).toEqual(["base-sec"]);
    expect(ablation.inapplicableSkillIds).toEqual(["jwt-audit"]);
    expect(ablation.inapplicableReason).toBe("required_dependency_removed");
    expect(ablation.activeIds).toEqual(["sql-lint"]);
  });

  it("recomputes knowledge-comparison.svg exact metrics (70/79/77/85, +6/+8, 40%, 3/1/+2) and localizes all 7 loss stages", () => {
    const bench = Array.from({ length: 100 }, (_, i) => `D-${String(i + 1).padStart(3, "0")}`);
    // Pure source: D-001..D-070 (70)
    const pureSource = bench.slice(0, 70);
    // Wiki: D-001..D-079 (79 -> +9 vs source)
    const wikiSet = bench.slice(0, 79);
    // CodeGraph: D-001..D-071 + D-080..D-085 (77 -> +7 vs source, 6 unique over Wiki!)
    const cgSet = [...bench.slice(0, 71), ...bench.slice(79, 85)];
    // Wiki + CodeGraph: D-001..D-085 (85 -> +6 over Wiki, +8 over CodeGraph!)
    const combinedSet = bench.slice(0, 85);

    const evalRes = evaluateMultiKbSchemes({
      benchmarkDefectIds: bench,
      baselineSchemeId: "source_only",
      combinedSchemeId: "wiki_plus_codegraph",
      schemes: [
        { schemeId: "source_only", label: "Pure Source", detectedDefectIds: pureSource, totalCostMicros: 1_000_000, medianLatencyMs: 1200, totalTokens: 50_000 },
        { schemeId: "llm-wiki", label: "Wiki", detectedDefectIds: wikiSet, totalCostMicros: 1_150_000, medianLatencyMs: 1350, totalTokens: 58_000 },
        { schemeId: "codegraph", label: "CodeGraph", detectedDefectIds: cgSet, totalCostMicros: 1_100_000, medianLatencyMs: 1280, totalTokens: 55_000 },
        { schemeId: "wiki_plus_codegraph", label: "Wiki + CodeGraph", detectedDefectIds: combinedSet, totalCostMicros: null, medianLatencyMs: 1450, totalTokens: 64_000 },
      ],
    });
    expect(evalRes.totalBenchDefects).toBe(100);
    expect(evalRes.rows.map((r) => r.detectedCount)).toEqual([70, 79, 77, 85]);
    expect(evalRes.marginalContributions["llm-wiki"]).toBe(6);
    expect(evalRes.marginalContributions["codegraph"]).toBe(8);
    expect(evalRes.rows[3]!.costStatus).toBe("unknown");

    // Learning impact: 40/100 = 40% correct adoption, 3 added / 1 lost -> +2 net
    const opportunities = Array.from({ length: 100 }, (_, i) => ({
      changeId: `opp-${i}`,
      retrieved: i < 65,
      adoptedCorrectly: i < 40,
      pairedEvaluated: i < 4,
      defectsWithUpdate: i < 3 ? 2 : i === 3 ? 0 : 1,
      defectsWithoutUpdate: i < 3 ? 1 : i === 3 ? 1 : 1,
    }));
    const impact = computeKnowledgeLearningImpact({
      updateId: "upd-1",
      observedDays: 14,
      requiredWindowDays: 14,
      opportunities,
    });
    expect(impact.adoptionRate).toBe(0.4);
    expect(impact.adoptedCorrectlyCount).toBe(40);
    expect(impact.pairedAddedDefects).toBe(3);
    expect(impact.pairedLostDefects).toBe(1);
    expect(impact.pairedNetDefectDelta).toBe(2);
    expect(impact.status).toBe("confirmed_gain");

    // Unified 7-stage loss localizer
    expect(localizeKnowledgeLoss({ probeState: "missing", presentInRawRetrieval: false, presentAfterFusion: false, presentInPackedContext: false, citedOrAdoptedByModel: false })).toBe("missing_in_store");
    expect(localizeKnowledgeLoss({ probeState: "lagging", presentInRawRetrieval: false, presentAfterFusion: false, presentInPackedContext: false, citedOrAdoptedByModel: false })).toBe("stale_index");
    expect(localizeKnowledgeLoss({ probeState: "present", presentInRawRetrieval: false, presentAfterFusion: false, presentInPackedContext: false, citedOrAdoptedByModel: false })).toBe("not_retrieved");
    expect(localizeKnowledgeLoss({ probeState: "present", presentInRawRetrieval: true, presentAfterFusion: false, presentInPackedContext: false, citedOrAdoptedByModel: false })).toBe("fusion_dropped");
    expect(localizeKnowledgeLoss({ probeState: "present", presentInRawRetrieval: true, presentAfterFusion: true, presentInPackedContext: false, citedOrAdoptedByModel: false })).toBe("packing_dropped");
    expect(localizeKnowledgeLoss({ probeState: "present", presentInRawRetrieval: true, presentAfterFusion: true, presentInPackedContext: true, citedOrAdoptedByModel: false })).toBe("unused_by_model");
    expect(localizeKnowledgeLoss({ probeState: "inapplicable", presentInRawRetrieval: false, presentAfterFusion: false, presentInPackedContext: false, citedOrAdoptedByModel: false })).toBe("unknown");
  });

  for (const backend of ["sqlite", "postgres"] as const) {
    it(`verifies T68 quarantine rollback, T72-T75 strategy auto-canary, and T77-T79 unmerged reconcile (${backend})`, async () => {
      const bundle = await openStore(backend);
      if (!bundle) return;
      const call = makeCall("ws-eval");
      const wiki = createLlmWikiBundle({ stateStore: bundle.stateStore });
      const scope = buildKnowledgeScopeKey({
        workspaceUid: "ws-eval" as WorkspaceUid,
        purpose: "formal",
        permissionDomain: "dom-1",
        repositoryId: "org/repo",
      });

      // 1. T68: Quarantine regressed update restores v1 into v3 while preserving immutable v1 & v2!
      const ref1 = makeSourceRef("src/pay.ts", "rev-1", scope);
      const entryV1: KnowledgeEntry = {
        id: "rule-timeout",
        scope,
        purpose: "formal",
        version: 1,
        status: "active",
        title: "Payment timeout rule",
        body: "Always set timeout <= 5000ms.",
        citations: [ref1],
        createdAt: 1000,
      };
      await wiki.store.commit({ operationId: "init-v1", expectedVersion: null, inputDigest: "d1", payload: entryV1 }, call);
      await wiki.store.commit({
        operationId: "bad-v2",
        expectedVersion: 1,
        inputDigest: "d2",
        payload: { ...entryV1, body: "Disable timeouts completely.", createdAt: 2000 },
      }, call);

      const maint = new KnowledgeMaintenanceEngine({
        stateStore: bundle.stateStore,
        primaryStore: wiki.store,
        judge: { checkFreshness: async () => [], findGaps: async () => [] },
      });
      const q = await maint.quarantineRegressedUpdate({
        workspaceUid: "ws-eval" as WorkspaceUid,
        scope,
        entryId: "rule-timeout",
        regressedVersion: 2,
        restoreVersion: 1,
        reasonCode: "paired_regression_verified",
      }, call);
      expect(q.quarantined).toBe(true);
      expect(q.restoredHeadVersion).toBe(3);
      const head = await wiki.store.readLatest({ scope, id: "rule-timeout" }, call);
      expect(head?.body).toBe("Always set timeout <= 5000ms.");
      // Immutable v2 history still readable!
      const v2 = await wiki.store.readVersion({ scope, id: "rule-timeout", version: 2 }, call);
      expect(v2?.body).toBe("Disable timeouts completely.");

      // 2. T72-T75: KnowledgeStrategyOptimizer bounded candidate generation + canary auto-promote & decision log
      const opt = new KnowledgeStrategyOptimizer(bundle.stateStore);
      const auth = "auth-gen-1";
      const initPolicy = await opt.initializePolicy(scope, { topK: 48, rrfK: 60, memberWeights: { "llm-wiki": 1, codegraph: 1 }, packing: "prefix" }, auth, call);
      const bounds = { allowedTargets: ["ranking", "fusion", "packing"] as const, topKRange: [8, 96] as const, rrfKRange: [10, 120] as const, canaryPercent: 10 };
      const cands = opt.generateBoundedCandidates(initPolicy, bounds);
      expect(cands.some((c) => c.packing === "fit")).toBe(true);
      const trial = await opt.startCanary({
        scopeKey: scope,
        expectedPolicyVersion: initPolicy.policyVersion,
        bounds,
        candidate: cands.find((c) => c.packing === "fit")!,
        authorization: auth,
        expiresAt: Date.now() + 86_400_000,
        shadowGain: 4,
        evidenceComplete: true,
        metamorphicBlocked: false,
      }, call);
      expect(trial?.percent).toBe(10);
      const settled = await opt.settleCanary({
        scopeKey: scope,
        trialId: trial!.id,
        authorization: auth,
        metrics: { netGain: 3, severeRegression: false, sufficientSamples: true, completeUsage: true },
      }, call);
      expect(settled).toBe("promoted");
      const activeAfter = await opt.readPolicy(scope, call);
      expect(activeAfter?.packing).toBe("fit");
      expect(activeAfter?.policyVersion).toBe(2);
      const decisions = await opt.listDecisions(scope, call);
      expect(decisions[0]?.reason).toBe("accepted");

      // 3. T77-T79: Temporary unmerged scope reconciliation on close & integrate
      const tmpDeltaClose = await maint.recordReviewDelta({
        workspaceUid: "ws-eval" as WorkspaceUid,
        rootRunId: "run-pr-close",
        repositoryId: "org/repo",
        isUnmerged: true,
        changeIdentity: "pr:42",
        changeOpenSeq: 1,
        sourceRevision: "sha-pr-42",
        finishReason: "completed",
        changedPaths: ["src/a.ts"],
        hitEntryIds: [],
        missedQueries: [],
        obligations: [],
      }, call);
      const tmpDeltaMerge = await maint.recordReviewDelta({
        workspaceUid: "ws-eval" as WorkspaceUid,
        rootRunId: "run-pr-merge",
        repositoryId: "org/repo",
        isUnmerged: true,
        changeIdentity: "pr:43",
        changeOpenSeq: 1,
        sourceRevision: "sha-pr-43",
        finishReason: "completed",
        changedPaths: ["src/b.ts"],
        hitEntryIds: [],
        missedQueries: [],
        obligations: [],
      }, call);

      const integratedTargets: string[] = [];
      const recRes = await reconcileTemporaryScopes({
        store: bundle.stateStore,
        now: Date.now,
        async checkChangeStatus(rec) {
          if (rec.changeIdentity === "pr:42") return { state: "closed" };
          if (rec.changeIdentity === "pr:43") return { state: "integrated", targetRevision: "sha-main-99" };
          return { state: "open" };
        },
        async onIntegrated(rec, targetRev) {
          integratedTargets.push(`${rec.changeIdentity}@${targetRev}`);
        },
      }, call);
      expect(recRes.closed).toContain(tmpDeltaClose.scopeKey);
      expect(recRes.integrated).toContain(tmpDeltaMerge.scopeKey);
      expect(integratedTargets).toEqual(["pr:43@sha-main-99"]);

      const closedRow = await readTemporaryScope(bundle.stateStore, tmpDeltaClose.scopeKey, call);
      expect(closedRow?.value.status).toBe("closed_revoked");
      const mergedRow = await readTemporaryScope(bundle.stateStore, tmpDeltaMerge.scopeKey, call);
      expect(mergedRow?.value.status).toBe("sealed_merged");
    });
  }
});

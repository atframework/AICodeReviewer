import { randomUUID } from "node:crypto";

import {
  createSdkError,
  digestStructured,
  ErrorCode,
  type Call,
  type WorkspaceUid,
} from "@aicr/plugin-sdk";
import type { Evaluator, Metrics, Scorer } from "@aicr/plugin-sdk/contracts/evaluation";
import type {
  FusionPolicy,
  Inspection,
  KnowledgeEvidence,
  KnowledgeSnapshot,
  Retriever,
} from "@aicr/plugin-sdk/contracts/knowledge";
import type { StateStore } from "@aicr/plugin-sdk/contracts/storage";
import { computeDeterministicSlot, isSlotInPercentage } from "@aicr/plugin-sdk/skills";

// ---------------------------------------------------------------------------
// 1. Weighted Reciprocal Rank Fusion (RRF) & Multi-KB Query Coordinator (knowledge.md §查询与融合)
// ---------------------------------------------------------------------------

export interface RrfFusionConfig {
  /** Member weights by backendId (default weight = 1). */
  readonly memberWeights: Readonly<Record<string, number>>;
  /** Shadow-only backend IDs — NEVER affect formal RRF ranking! */
  readonly shadowBackends?: readonly string[];
  /** RRF smoothing constant k (default 60). */
  readonly rrfK?: number;
  /** Optional revoked source check stripping revoked citations from all backends! */
  readonly isSourceRevoked?: (refPath: string) => boolean;
}

export function createWeightedRrfFusionPolicy(config: RrfFusionConfig): FusionPolicy {
  const k = config.rrfK ?? 60;
  const shadowSet = new Set(config.shadowBackends ?? []);
  const decisions = new Map<string, Readonly<Record<string, unknown>>>();

  return {
    async plan(input) {
      // Strictly exclude any session context plugin (like billion-context) if accidentally passed!
      const eligible = input.availableBackends.filter((b) => b.backendId !== "billion-context");
      const members = eligible.filter((b) => !shadowSet.has(b.backendId) && b.backendId in config.memberWeights).map((b) => b.backendId);
      const shadowMembers = eligible.filter((b) => shadowSet.has(b.backendId)).map((b) => b.backendId);
      return { members, shadowMembers };
    },

    async filter(evidence) {
      return evidence.filter((ev) => {
        if (shadowSet.has(ev.backendId)) return false;
        if (config.isSourceRevoked && ev.citations.some((c) => c.path && config.isSourceRevoked!(c.path))) {
          return false;
        }
        return true;
      });
    },

    async dedupe(evidence) {
      // Keep highest rank per (backendId, entryId) before cross-backend RRF scoring
      const seen = new Set<string>();
      const out: KnowledgeEvidence[] = [];
      for (const ev of evidence) {
        const key = `${ev.backendId}::${ev.entryId}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(ev);
      }
      return out;
    },

    async rank(evidence) {
      // Group ranks by backend (1-based rank per backend list)
      const rankCounters = new Map<string, number>();
      const fused = new Map<string, { score: number; representative: KnowledgeEvidence; citations: KnowledgeEvidence["citations"][number][] }>();

      for (const ev of evidence) {
        if (shadowSet.has(ev.backendId)) continue;
        const nextRank = (rankCounters.get(ev.backendId) ?? 0) + 1;
        rankCounters.set(ev.backendId, nextRank);
        const weight = config.memberWeights[ev.backendId] ?? 1;
        const contribution = weight / (k + nextRank);

        const existing = fused.get(ev.entryId);
        if (existing) {
          existing.score += contribution;
          existing.citations.push(...ev.citations);
        } else {
          fused.set(ev.entryId, { score: contribution, representative: ev, citations: [...ev.citations] });
        }
      }

      const ranked = [...fused.values()]
        .sort((a, b) => b.score - a.score || a.representative.entryId.localeCompare(b.representative.entryId))
        .map((item) => ({
          ...item.representative,
          score: item.score,
          citations: item.citations,
        }));

      decisions.set("latest", { k, count: ranked.length, topIds: ranked.slice(0, 5).map((r) => r.entryId) });
      return ranked;
    },

    async pack(input) {
      const maxTokens = input.limit.maxTokens ?? 16_384;
      const maxItems = input.limit.maxCalls ?? 48;
      const packed: { readonly entryId: string; readonly backendId: string; readonly tokens: number; readonly text: string }[] = [];
      let used = 0;
      for (const sel of input.selections) {
        if (packed.length >= maxItems) break;
        const tokens = Math.max(1, Math.ceil(sel.text.length / 4));
        if (used + tokens > maxTokens) break;
        used += tokens;
        packed.push({ entryId: sel.entryId, backendId: sel.backendId, tokens, text: sel.text });
      }
      return packed;
    },

    async explain(decisionId) {
      return decisions.get(decisionId) ?? decisions.get("latest") ?? {};
    },
  };
}

/**
 * Parallel multi-KB query coordinator supporting `primary` | `fallback` | `fusion` + async shadow isolation!
 */
export async function queryMultiKnowledgeBases(input: {
  readonly mode: "primary" | "fallback" | "fusion";
  readonly primaryId: string;
  readonly retrievers: ReadonlyMap<string, Retriever>;
  readonly snapshots: ReadonlyMap<string, KnowledgeSnapshot>;
  readonly fusionPolicy: FusionPolicy;
  readonly query: string;
  readonly limit: { readonly currency: string; readonly maxTokens?: number; readonly maxCalls?: number };
}, call: Call): Promise<{
  readonly formalEvidence: readonly KnowledgeEvidence[];
  readonly shadowEvidenceByBackend: Readonly<Record<string, readonly KnowledgeEvidence[]>>;
  readonly degradedBackends: readonly string[];
}> {
  const capsList = await Promise.all([...input.retrievers.values()].map((r) => r.capabilities(call)));
  const plan = await input.fusionPolicy.plan({ query: input.query, availableBackends: capsList }, call);

  const degradedBackends: string[] = [];
  const formalRaw: KnowledgeEvidence[] = [];
  const shadowEvidenceByBackend: Record<string, readonly KnowledgeEvidence[]> = {};

  if (input.mode === "primary") {
    const r = input.retrievers.get(input.primaryId);
    const snap = input.snapshots.get(input.primaryId);
    if (r && snap) {
      try {
        const res = await r.search({ query: input.query, snapshot: snap, limit: input.limit }, call);
        formalRaw.push(...res.items);
      } catch {
        degradedBackends.push(input.primaryId);
      }
    }
  } else if (input.mode === "fallback") {
    for (const id of plan.members) {
      const r = input.retrievers.get(id);
      const snap = input.snapshots.get(id);
      if (!r || !snap) continue;
      try {
        const res = await r.search({ query: input.query, snapshot: snap, limit: input.limit }, call);
        if (res.items.length > 0) {
          formalRaw.push(...res.items);
          break;
        }
      } catch {
        degradedBackends.push(id);
      }
    }
  } else {
    // fusion: parallel fan-out across all formal members
    const results = await Promise.all(
      plan.members.map(async (id) => {
        const r = input.retrievers.get(id);
        const snap = input.snapshots.get(id);
        if (!r || !snap) return [];
        try {
          return (await r.search({ query: input.query, snapshot: snap, limit: input.limit }, call)).items;
        } catch {
          degradedBackends.push(id);
          return [];
        }
      }),
    );
    for (const list of results) formalRaw.push(...list);
  }

  // Shadow members run completely isolated — NEVER touch formalRaw!
  await Promise.all(
    plan.shadowMembers.map(async (id) => {
      const r = input.retrievers.get(id);
      const snap = input.snapshots.get(id);
      if (!r || !snap) return;
      try {
        const res = await r.search({ query: input.query, snapshot: snap, limit: input.limit }, call);
        shadowEvidenceByBackend[id] = res.items;
      } catch {
        shadowEvidenceByBackend[id] = [];
      }
    }),
  );

  const filtered = await input.fusionPolicy.filter(formalRaw, call);
  const deduped = await input.fusionPolicy.dedupe(filtered, call);
  const ranked = await input.fusionPolicy.rank(deduped, call);
  return { formalEvidence: ranked, shadowEvidenceByBackend, degradedBackends };
}

// ---------------------------------------------------------------------------
// 2. Periodic Partitioned Audit Scheduler & 4-Ratio Coverage Calculator (T06, T07, T10, T93)
// ---------------------------------------------------------------------------

const AUDIT_CYCLE_COLLECTION = "knowledge_audit_cycle";

export interface AuditSourceUnit {
  readonly unitId: string;
  readonly module: string;
  readonly path: string;
  readonly bytes: number;
  readonly revision: string;
  readonly contentDigest: string;
}

export interface AuditUnitReceipt {
  readonly unitId: string;
  readonly partitionId: string;
  readonly state: "pending" | "blocked_budget" | "blocked_denied" | "failed" | "verified";
  readonly obligationsChecked: number;
  readonly allMissingCount: number;
  readonly updatedAt: number;
}

export interface AuditCycleRecord {
  readonly cycleId: string;
  readonly workspaceUid: WorkspaceUid;
  readonly repositoryId: string;
  readonly revision: string;
  readonly manifestDigest: string;
  readonly partitions: Readonly<Record<string, { readonly partitionId: string; readonly unitIds: readonly string[]; readonly lastTouchedAt: number }>>;
  readonly units: Readonly<Record<string, AuditSourceUnit>>;
  readonly receipts: Readonly<Record<string, AuditUnitReceipt>>;
  readonly status: "running" | "paused" | "completed";
  readonly createdAt: number;
}

export interface AuditCoverageMetrics {
  readonly unitCoverage: number;
  readonly byteCoverage: number;
  readonly partitionCoverage: number;
  readonly factVerificationRate: number;
  readonly verifiedUnits: number;
  readonly totalUnits: number;
  readonly blockedBudgetUnits: number;
  readonly obligationsChecked: number;
  readonly allMissingCount: number;
}

export function computeAuditCoverageMetrics(cycle: AuditCycleRecord): AuditCoverageMetrics {
  const unitList = Object.values(cycle.units);
  const totalUnits = unitList.length;
  const totalBytes = unitList.reduce((acc, u) => acc + u.bytes, 0);
  let verifiedUnits = 0;
  let verifiedBytes = 0;
  let blockedBudgetUnits = 0;
  let obligationsChecked = 0;
  let allMissingCount = 0;

  for (const u of unitList) {
    const r = cycle.receipts[u.unitId];
    if (r?.state === "verified") {
      verifiedUnits += 1;
      verifiedBytes += u.bytes;
    } else if (r?.state === "blocked_budget") {
      blockedBudgetUnits += 1;
    }
    obligationsChecked += r?.obligationsChecked ?? 0;
    allMissingCount += r?.allMissingCount ?? 0;
  }

  const parts = Object.values(cycle.partitions).filter((p) => p.unitIds.length > 0);
  const verifiedPartitions = parts.filter((p) => p.unitIds.every((uid) => cycle.receipts[uid]?.state === "verified")).length;

  return {
    unitCoverage: totalUnits > 0 ? verifiedUnits / totalUnits : 1,
    byteCoverage: totalBytes > 0 ? verifiedBytes / totalBytes : 1,
    partitionCoverage: parts.length > 0 ? verifiedPartitions / parts.length : 1,
    factVerificationRate: totalUnits > 0 ? verifiedUnits / totalUnits : 1,
    verifiedUnits,
    totalUnits,
    blockedBudgetUnits,
    obligationsChecked,
    allMissingCount,
  };
}

/**
 * Shared-gap detection across multiple applicable Knowledge Inspections (knowledge-audit.md):
 * Marks `all_missing` ONLY when EVERY applicable backend with exact probe confirms `missing`!
 */
export async function detectSharedKnowledgeGap(input: {
  readonly obligationId: string;
  readonly query: string;
  readonly inspections: readonly { readonly backendId: string; readonly inspection: Inspection; readonly snapshot: KnowledgeSnapshot }[];
}, call: Call): Promise<{
  readonly classification: "covered" | "partial_gap" | "all_missing" | "unknown" | "unsupported_scope";
  readonly perBackend: Readonly<Record<string, string>>;
}> {
  if (input.inspections.length === 0) {
    return { classification: "unsupported_scope", perBackend: {} };
  }
  const perBackend: Record<string, string> = {};
  let applicableCount = 0;
  let presentCount = 0;
  let missingCount = 0;
  let unknownCount = 0;

  for (const item of input.inspections) {
    const res = await item.inspection.probe(
      { obligationId: input.obligationId, query: input.query, snapshot: item.snapshot },
      call,
    );
    perBackend[item.backendId] = res.state;
    if (res.state === "inapplicable") continue;
    applicableCount += 1;
    if (res.state === "present") presentCount += 1;
    else if (res.state === "missing") missingCount += 1;
    else unknownCount += 1;
  }

  if (applicableCount === 0) return { classification: "unsupported_scope", perBackend };
  if (presentCount === applicableCount) return { classification: "covered", perBackend };
  if (missingCount === applicableCount && unknownCount === 0) return { classification: "all_missing", perBackend };
  if (presentCount > 0) return { classification: "partial_gap", perBackend };
  return { classification: "unknown", perBackend };
}

export class PeriodicPartitionedAuditScheduler {
  private readonly store: StateStore;
  private readonly now: () => number;

  constructor(store: StateStore, now: () => number = Date.now) {
    this.store = store;
    this.now = now;
  }

  /**
   * Freeze manifest and deterministically partition by module + file/byte caps (T06, T07).
   */
  async startCycle(input: {
    readonly workspaceUid: WorkspaceUid;
    readonly repositoryId: string;
    readonly revision: string;
    readonly units: readonly AuditSourceUnit[];
    readonly maxFilesPerPartition?: number;
    readonly maxBytesPerPartition?: number;
  }, call: Call): Promise<AuditCycleRecord> {
    const maxFiles = input.maxFilesPerPartition ?? 2048;
    const maxBytes = input.maxBytesPerPartition ?? 64 * 1024 * 1024;
    const sorted = [...input.units].sort((a, b) => a.module.localeCompare(b.module) || a.path.localeCompare(b.path));

    const partitions: Record<string, { readonly partitionId: string; readonly unitIds: string[]; readonly lastTouchedAt: number }> = {};
    const unitMap: Record<string, AuditSourceUnit> = {};
    const receipts: Record<string, AuditUnitReceipt> = {};

    const byModule = new Map<string, AuditSourceUnit[]>();
    for (const u of sorted) {
      unitMap[u.unitId] = u;
      const arr = byModule.get(u.module) ?? [];
      arr.push(u);
      byModule.set(u.module, arr);
    }

    for (const [mod, modUnits] of byModule.entries()) {
      let bucketIdx = 0;
      let curUnits: string[] = [];
      let curBytes = 0;
      const flush = () => {
        if (curUnits.length === 0) return;
        const pid = `${mod}#b${bucketIdx}`;
        partitions[pid] = { partitionId: pid, unitIds: [...curUnits], lastTouchedAt: 0 };
        for (const uid of curUnits) {
          receipts[uid] = { unitId: uid, partitionId: pid, state: "pending", obligationsChecked: 0, allMissingCount: 0, updatedAt: this.now() };
        }
        bucketIdx += 1;
        curUnits = [];
        curBytes = 0;
      };
      for (const u of modUnits) {
        if (curUnits.length >= maxFiles || (curUnits.length > 0 && curBytes + u.bytes > maxBytes)) {
          flush();
        }
        curUnits.push(u.unitId);
        curBytes += u.bytes;
      }
      flush();
    }

    const cycleId = `audit-${randomUUID().slice(0, 12)}`;
    const record: AuditCycleRecord = {
      cycleId,
      workspaceUid: input.workspaceUid,
      repositoryId: input.repositoryId,
      revision: input.revision,
      manifestDigest: digestStructured(sorted.map((u) => ({ id: u.unitId, d: u.contentDigest }))),
      partitions,
      units: unitMap,
      receipts,
      status: "running",
      createdAt: this.now(),
    };
    await this.store.commit(
      {
        preconditions: [{ collection: AUDIT_CYCLE_COLLECTION, key: cycleId, expectedVersion: null }],
        mutations: [{ collection: AUDIT_CYCLE_COLLECTION, op: "put", key: cycleId, value: record }],
      },
      call,
    );
    return record;
  }

  /**
   * Execute one fair-rotation audit tick (T07, T93):
   * - Selects stalest incomplete partition first (anti-starvation!).
   * - If `paidBudgetAvailable === false`, runs FREE deterministic check and marks paid units `blocked_budget`
   *   WITHOUT inflating coverage; resumes exact blocked units once budget returns!
   */
  async runTick(input: {
    readonly cycleId: string;
    readonly maxUnitsThisTick: number;
    readonly paidBudgetAvailable: boolean;
    readonly inspectUnit: (unit: AuditSourceUnit) => Promise<{ readonly obligationsChecked: number; readonly allMissingCount: number; readonly requiresPaidModel: boolean }>;
  }, call: Call): Promise<{ readonly cycle: AuditCycleRecord; readonly metrics: AuditCoverageMetrics; readonly processedUnitIds: readonly string[] }> {
    const row = await this.store.read<AuditCycleRecord>({ collection: AUDIT_CYCLE_COLLECTION, key: input.cycleId }, call);
    if (!row) throw createSdkError(ErrorCode.NotFound, "errors.audit_cycle_not_found");
    const cycle = row.value;

    const incompletePartitions = Object.values(cycle.partitions)
      .filter((p) => p.unitIds.some((uid) => cycle.receipts[uid]?.state !== "verified"))
      .sort((a, b) => a.lastTouchedAt - b.lastTouchedAt || a.partitionId.localeCompare(b.partitionId));

    const nextReceipts: Record<string, AuditUnitReceipt> = { ...cycle.receipts };
    const nextPartitions = { ...cycle.partitions };
    const processedUnitIds: string[] = [];

    for (const part of incompletePartitions) {
      if (processedUnitIds.length >= input.maxUnitsThisTick) break;
      for (const uid of part.unitIds) {
        if (processedUnitIds.length >= input.maxUnitsThisTick) break;
        const cur = nextReceipts[uid];
        if (!cur || cur.state === "verified") continue;
        const unit = cycle.units[uid]!;
        const res = await input.inspectUnit(unit);
        processedUnitIds.push(uid);

        if (res.requiresPaidModel && !input.paidBudgetAvailable) {
          nextReceipts[uid] = { ...cur, state: "blocked_budget", updatedAt: this.now() };
        } else {
          nextReceipts[uid] = {
            ...cur,
            state: "verified",
            obligationsChecked: res.obligationsChecked,
            allMissingCount: res.allMissingCount,
            updatedAt: this.now(),
          };
        }
      }
      nextPartitions[part.partitionId] = { ...part, lastTouchedAt: this.now() };
    }

    const allVerified = Object.values(nextReceipts).every((r) => r.state === "verified");
    const updated: AuditCycleRecord = {
      ...cycle,
      partitions: nextPartitions,
      receipts: nextReceipts,
      status: allVerified ? "completed" : "running",
    };
    await this.store.commit(
      {
        preconditions: [{ collection: AUDIT_CYCLE_COLLECTION, key: input.cycleId, expectedVersion: row.version }],
        mutations: [{ collection: AUDIT_CYCLE_COLLECTION, op: "put", key: input.cycleId, value: updated }],
      },
      call,
    );
    return { cycle: updated, metrics: computeAuditCoverageMetrics(updated), processedUnitIds };
  }
}

// ---------------------------------------------------------------------------
// 3. Continuous Evaluation, Long-Term Gain, Marginal Contribution, Metamorphic & Auto-Optimization (T66-T75, T96)
// ---------------------------------------------------------------------------

export interface KnowledgeSamplingDecision {
  readonly runRetrievalShadow: boolean;
  readonly runFullPaired: boolean;
  readonly runAgreedAudit: boolean;
  readonly selectedUpdateIdForGain?: string;
  readonly updateSelectionProbability: number;
}

/**
 * Shared 10,000-slot sampling for knowledge evaluation (knowledge-evaluation.md §配置与抽样范围):
 * Default 20% retrieval shadow, 5% full paired, 10% agreement audit, and `updateGainPercent / N` across N applicable updates!
 */
export function sampleKnowledgeEvaluations(input: {
  readonly workspaceUid: string;
  readonly rootRunId: string;
  readonly applicableUpdateIds: readonly string[];
  readonly retrievalShadowPercent?: number;
  readonly reviewShadowPercent?: number;
  readonly agreementAuditPercent?: number;
  readonly updateGainPercent?: number;
}): KnowledgeSamplingDecision {
  const sRet = computeDeterministicSlot(JSON.stringify(["knowledge.retrieval", input.workspaceUid, input.rootRunId]));
  const sRev = computeDeterministicSlot(JSON.stringify(["knowledge.review", input.workspaceUid, input.rootRunId]));
  const sAgr = computeDeterministicSlot(JSON.stringify(["knowledge.agreement", input.workspaceUid, input.rootRunId]));
  const sUpd = computeDeterministicSlot(JSON.stringify(["knowledge.update_gain", input.workspaceUid, input.rootRunId]));

  const updPct = input.updateGainPercent ?? 10;
  const n = input.applicableUpdateIds.length;
  let selectedUpdateIdForGain: string | undefined;
  const prob = n > 0 ? (updPct / 100) / n : 0;
  if (n > 0 && isSlotInPercentage(sUpd, updPct)) {
    const pickSlot = computeDeterministicSlot(JSON.stringify(["knowledge.update_pick", input.workspaceUid, input.rootRunId]));
    selectedUpdateIdForGain = input.applicableUpdateIds[pickSlot % n];
  }

  return {
    runRetrievalShadow: isSlotInPercentage(sRet, input.retrievalShadowPercent ?? 20),
    runFullPaired: isSlotInPercentage(sRev, input.reviewShadowPercent ?? 5),
    runAgreedAudit: isSlotInPercentage(sAgr, input.agreementAuditPercent ?? 10),
    ...(selectedUpdateIdForGain ? { selectedUpdateIdForGain } : {}),
    updateSelectionProbability: prob,
  };
}

export interface UpdateOpportunityObservation {
  readonly changeId: string;
  readonly retrieved: boolean;
  readonly adoptedCorrectly: boolean;
  readonly pairedEvaluated: boolean;
  readonly defectsWithUpdate: number;
  readonly defectsWithoutUpdate: number;
}

export function computeLongTermUpdateGain(input: {
  readonly updateId: string;
  readonly observedDays: number;
  readonly requiredWindowDays: number;
  readonly opportunities: readonly UpdateOpportunityObservation[];
}): {
  readonly updateId: string;
  readonly status: "observing" | "confirmed_gain" | "no_gain" | "regressed";
  readonly uniqueOpportunities: number;
  readonly retrievalRate: number;
  readonly reuseRate: number;
  readonly pairedNetDefectDelta: number;
} {
  // Deduplicate by unique changeId (T68, T92)
  const uniq = [...new Map(input.opportunities.map((o) => [o.changeId, o])).values()];
  const total = uniq.length;
  const retrieved = uniq.filter((o) => o.retrieved).length;
  const adopted = uniq.filter((o) => o.adoptedCorrectly).length;
  const paired = uniq.filter((o) => o.pairedEvaluated);
  const netDelta = paired.reduce((acc, o) => acc + (o.defectsWithUpdate - o.defectsWithoutUpdate), 0);

  let status: "observing" | "confirmed_gain" | "no_gain" | "regressed" = "observing";
  if (input.observedDays >= input.requiredWindowDays && paired.length > 0) {
    status = netDelta > 0 ? "confirmed_gain" : netDelta < 0 ? "regressed" : "no_gain";
  }

  return {
    updateId: input.updateId,
    status,
    uniqueOpportunities: total,
    retrievalRate: total > 0 ? retrieved / total : 0,
    reuseRate: total > 0 ? adopted / total : 0,
    pairedNetDefectDelta: netDelta,
  };
}

/**
 * Multi-KB marginal contribution calculator: `Q(S + B) - Q(S)` and `Q(S) - Q(S - B)` (T70).
 */
export function computeMarginalContribution(input: {
  readonly scoreWithoutB: number;
  readonly scoreWithB: number;
  readonly costWithoutB: number;
  readonly costWithB: number;
}): { readonly qualityGain: number; readonly costDelta: number; readonly costPerGainUnit: number | null } {
  const qualityGain = Number((input.scoreWithB - input.scoreWithoutB).toFixed(6));
  const costDelta = input.costWithB - input.costWithoutB;
  return {
    qualityGain,
    costDelta,
    costPerGainUnit: qualityGain > 0 ? Math.round(costDelta / qualityGain) : null,
  };
}

export interface MetamorphicCaseResult {
  readonly caseId: string;
  readonly transformation: "distractor_stability" | "timeout_override" | "revocation_non_resurrection" | "file_move_consistency";
  readonly passed: boolean;
  readonly blocksRolloutOnFailure: boolean;
}

export function evaluateMetamorphicSuite(results: readonly MetamorphicCaseResult[]): {
  readonly violationRate: number;
  readonly blockedByCriticalFailure: boolean;
  readonly failedCaseIds: readonly string[];
} {
  const failed = results.filter((r) => !r.passed);
  return {
    violationRate: results.length > 0 ? failed.length / results.length : 0,
    blockedByCriticalFailure: failed.some((f) => f.blocksRolloutOnFailure),
    failedCaseIds: failed.map((f) => f.caseId),
  };
}

export async function runExternalScorerPlugin(
  scorer: Scorer,
  input: Parameters<Evaluator["score"]>[0],
  call: Call,
): Promise<Metrics> {
  return scorer.score(input, call);
}

// ---------------------------------------------------------------------------
// Authorized Auto-Optimization / Canary / Rollout / Rollback for Knowledge Retrieval & Fusion (T73, T74, T96)
// Unlike Skill Optimization (suggestions ONLY), Knowledge Retrieval & Fusion policies auto-validate,
// canary, promote, and rollback within authorized workspace bounds WITHOUT manual approval!
// ---------------------------------------------------------------------------

const KB_STRATEGY_COLLECTION = "knowledge_retrieval_strategy";

export interface KnowledgeRetrievalPolicy {
  readonly policyVersion: number;
  readonly topK: number;
  readonly rrfK: number;
  readonly memberWeights: Readonly<Record<string, number>>;
  readonly status: "active" | "canary" | "rolled_back";
  readonly canaryPercent: number;
  readonly updatedAt: number;
}

export interface KnowledgePolicyBounds {
  readonly allowedTargets: readonly ("query" | "ranking" | "fusion" | "packing")[];
  readonly topKRange: readonly [number, number];
  readonly rrfKRange: readonly [number, number];
  readonly canaryPercent: number;
}

export class KnowledgeStrategyOptimizer {
  private readonly store: StateStore;
  private readonly now: () => number;

  constructor(store: StateStore, now: () => number = Date.now) {
    this.store = store;
    this.now = now;
  }

  async initializePolicy(scopeKey: string, initial: Omit<KnowledgeRetrievalPolicy, "policyVersion" | "status" | "updatedAt">, call: Call): Promise<KnowledgeRetrievalPolicy> {
    const rec: KnowledgeRetrievalPolicy = { ...initial, policyVersion: 1, status: "active", updatedAt: this.now() };
    await this.store.commit(
      {
        preconditions: [{ collection: KB_STRATEGY_COLLECTION, key: scopeKey, expectedVersion: null }],
        mutations: [{ collection: KB_STRATEGY_COLLECTION, op: "put", key: scopeKey, value: rec }],
      },
      call,
    );
    return rec;
  }

  /**
   * Automatically validate -> canary -> promote OR rollback a retrieval/fusion parameter candidate
   * within authorized bounds WITHOUT manual approval (T73, T74, T96).
   */
  async evaluateAndAutoTransition(input: {
    readonly scopeKey: string;
    readonly bounds: KnowledgePolicyBounds;
    readonly candidate: { readonly topK: number; readonly rrfK: number; readonly memberWeights: Readonly<Record<string, number>> };
    readonly shadowGain: number;
    readonly metamorphicBlocked: boolean;
    readonly canaryMetrics?: { readonly netGain: number; readonly severeRegression: boolean; readonly sufficientSamples: boolean };
  }, call: Call): Promise<{ readonly action: "rejected" | "started_canary" | "promoted" | "rolled_back"; readonly activePolicy: KnowledgeRetrievalPolicy }> {
    const row = await this.store.read<KnowledgeRetrievalPolicy>({ collection: KB_STRATEGY_COLLECTION, key: input.scopeKey }, call);
    if (!row) throw createSdkError(ErrorCode.NotFound, "errors.kb_strategy_not_initialized");
    const current = row.value;

    // 1. Validate bounds strictly!
    if (
      input.candidate.topK < input.bounds.topKRange[0] ||
      input.candidate.topK > input.bounds.topKRange[1] ||
      input.candidate.rrfK < input.bounds.rrfKRange[0] ||
      input.candidate.rrfK > input.bounds.rrfKRange[1]
    ) {
      throw createSdkError(ErrorCode.InvalidContract, "errors.kb_strategy_out_of_authorized_bounds");
    }

    // 2. Hard safety block: metamorphic revocation failure or shadow non-improvement keeps current active policy!
    if (input.metamorphicBlocked || input.shadowGain <= 0) {
      return { action: "rejected", activePolicy: current };
    }

    // 3. If canaryMetrics provided, auto-promote OR auto-rollback immediately!
    if (input.canaryMetrics) {
      if (input.canaryMetrics.severeRegression || (input.canaryMetrics.sufficientSamples && input.canaryMetrics.netGain <= 0)) {
        const rolledBack: KnowledgeRetrievalPolicy = {
          ...current,
          status: "rolled_back",
          canaryPercent: 0,
          updatedAt: this.now(),
        };
        await this.store.commit(
          {
            preconditions: [{ collection: KB_STRATEGY_COLLECTION, key: input.scopeKey, expectedVersion: row.version }],
            mutations: [{ collection: KB_STRATEGY_COLLECTION, op: "put", key: input.scopeKey, value: rolledBack }],
          },
          call,
        );
        return { action: "rolled_back", activePolicy: rolledBack };
      }

      if (input.canaryMetrics.sufficientSamples && input.canaryMetrics.netGain > 0) {
        const promoted: KnowledgeRetrievalPolicy = {
          policyVersion: current.policyVersion + 1,
          topK: input.candidate.topK,
          rrfK: input.candidate.rrfK,
          memberWeights: input.candidate.memberWeights,
          status: "active",
          canaryPercent: 100,
          updatedAt: this.now(),
        };
        await this.store.commit(
          {
            preconditions: [{ collection: KB_STRATEGY_COLLECTION, key: input.scopeKey, expectedVersion: row.version }],
            mutations: [{ collection: KB_STRATEGY_COLLECTION, op: "put", key: input.scopeKey, value: promoted }],
          },
          call,
        );
        return { action: "promoted", activePolicy: promoted };
      }
    }

    // 4. Otherwise automatically enter canary at bounds.canaryPercent (default 10%)!
    const canaryPolicy: KnowledgeRetrievalPolicy = {
      ...current,
      status: "canary",
      canaryPercent: input.bounds.canaryPercent,
      updatedAt: this.now(),
    };
    await this.store.commit(
      {
        preconditions: [{ collection: KB_STRATEGY_COLLECTION, key: input.scopeKey, expectedVersion: row.version }],
        mutations: [{ collection: KB_STRATEGY_COLLECTION, op: "put", key: input.scopeKey, value: canaryPolicy }],
      },
      call,
    );
    return { action: "started_canary", activePolicy: canaryPolicy };
  }
}

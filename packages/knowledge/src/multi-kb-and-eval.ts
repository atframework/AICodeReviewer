import { randomUUID } from "node:crypto";

import {
  createSdkError,
  digestStructured,
  ErrorCode,
  type Call,
  type WorkspaceUid,
} from "@aicr/plugin-sdk";
import type { Evaluator, MetricPoint, Metrics, Scorer } from "@aicr/plugin-sdk/contracts/evaluation";
import type {
  FusionPolicy,
  Inspection,
  KnowledgeEvidence,
  KnowledgeRetrievalParameters,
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
  readonly packing?: KnowledgeRetrievalParameters["packing"];
  /** Optional revoked source check stripping revoked citations from all backends! */
  readonly isSourceRevoked?: (refPath: string) => boolean;
}

function factKey(hit: KnowledgeEvidence): string {
  const scopes = hit.scope ? [hit.scope] : [...new Set(hit.citations.map(({ scope }) => scope))].sort();
  return digestStructured([scopes, hit.relationType, hit.text.trim().replace(/\s+/gu, " ")]);
}

function distinctCitations(citations: KnowledgeEvidence["citations"]): KnowledgeEvidence["citations"] {
  return [...new Map(citations.map((ref) => [digestStructured(ref), ref])).values()];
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
      const entries = new Map<string, KnowledgeEvidence>();
      for (const ev of evidence) {
        const key = digestStructured([ev.backendId, factKey(ev)]);
        const earlier = entries.get(key);
        // Preserve the first result's rank and all distinct evidence for this fact.
        entries.set(key, earlier ? { ...earlier, citations: distinctCitations([...earlier.citations, ...ev.citations]) } : ev);
      }
      return [...entries.values()];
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

        // Entry IDs belong to a backend. A shared ID cannot make conflicting text agree.
        const key = factKey(ev);
        const existing = fused.get(key);
        if (existing) {
          existing.score += contribution;
          existing.citations.push(...ev.citations);
        } else {
          fused.set(key, { score: contribution, representative: ev, citations: [...ev.citations] });
        }
      }

      const ranked = [...fused.values()]
        .sort((a, b) => b.score - a.score || a.representative.entryId.localeCompare(b.representative.entryId) ||
          a.representative.backendId.localeCompare(b.representative.backendId))
        .map((item) => ({
          ...item.representative,
          score: item.score,
          citations: distinctCitations(item.citations),
        }));

      decisions.set("latest", { k, count: ranked.length, topIds: ranked.slice(0, 5).map((r) => r.entryId) });
      return ranked;
    },

    async pack(input) {
      const maxTokens = input.limit.maxTokens ?? Infinity;
      const maxItems = input.limit.maxCalls ?? 48;
      const packed: { readonly entryId: string; readonly backendId: string; readonly tokens: number; readonly text: string }[] = [];
      let used = 0;
      for (const sel of input.selections) {
        if (packed.length >= maxItems) break;
        const tokens = Math.max(1, Math.ceil(sel.text.length / 4));
        if (used + tokens > maxTokens) {
          if (config.packing === "fit") continue;
          break;
        }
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
  readonly paths?: readonly string[];
  readonly limit: { readonly currency: string; readonly maxTokens?: number; readonly maxCalls?: number };
}, call: Call): Promise<{
  readonly formalEvidence: readonly KnowledgeEvidence[];
  readonly shadowEvidenceByBackend: Readonly<Record<string, readonly KnowledgeEvidence[]>>;
  readonly degradedBackends: readonly string[];
  readonly memberQueries: readonly { readonly backendId: string; readonly elapsedMs: number;
    readonly status: "completed" | "failed" | "cancelled" }[];
}> {
  const capsList = await Promise.all([...input.retrievers.values()].map((r) => r.capabilities(call)));
  const plan = await input.fusionPolicy.plan({ query: input.query, availableBackends: capsList }, call);

  const degradedBackends: string[] = [];
  const formalRaw: KnowledgeEvidence[] = [];
  const shadowEvidenceByBackend: Record<string, readonly KnowledgeEvidence[]> = {};
  const memberQueries: { backendId: string; elapsedMs: number; status: "completed" | "failed" | "cancelled" }[] = [];
  const search = async (backendId: string, r: Retriever, snapshot: KnowledgeSnapshot) => {
    const startedAt = performance.now();
    let status: typeof memberQueries[number]["status"] = "completed";
    try {
      return await r.search({ query: input.query, ...(input.paths ? { paths: input.paths } : {}), snapshot, limit: input.limit }, call);
    } catch (error) {
      status = call.signal.aborted ? "cancelled" : "failed";
      throw error;
    } finally {
      memberQueries.push({ backendId, elapsedMs: performance.now() - startedAt, status });
    }
  };

  if (input.mode === "primary") {
    const r = input.retrievers.get(input.primaryId);
    const snap = input.snapshots.get(input.primaryId);
    if (r && snap) {
      try {
        const res = await search(input.primaryId, r, snap);
        formalRaw.push(...res.items);
      } catch {
        degradedBackends.push(input.primaryId);
      }
    }
  } else if (input.mode === "fallback") {
    const fallbackOrder = [input.primaryId, ...plan.members.filter((id) => id !== input.primaryId)];
    for (const id of fallbackOrder) {
      const r = input.retrievers.get(id);
      const snap = input.snapshots.get(id);
      if (!r || !snap) continue;
      try {
        const res = await search(id, r, snap);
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
          return (await search(id, r, snap)).items;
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
        const res = await search(id, r, snap);
        shadowEvidenceByBackend[id] = res.items;
      } catch {
        shadowEvidenceByBackend[id] = [];
      }
    }),
  );

  const filtered = await input.fusionPolicy.filter(formalRaw, call);
  const deduped = await input.fusionPolicy.dedupe(filtered, call);
  const ranked = await input.fusionPolicy.rank(deduped, call);
  return { formalEvidence: ranked, shadowEvidenceByBackend, degradedBackends, memberQueries };
}

// ---------------------------------------------------------------------------
// 2. Periodic Partitioned Audit Scheduler & 4-Ratio Coverage Calculator (T06, T07, T10, T93)
// ---------------------------------------------------------------------------

const AUDIT_CYCLE_COLLECTION = "knowledge_audit_cycle";

export interface AuditSourceSlice {
  readonly digest?: string;
  readonly fragment?: boolean;
  readonly byteStart: number;
  readonly byteEnd: number;
  readonly firstLine: number;
  readonly firstOwnedLine: number;
}

export interface AuditSourceUnit {
  readonly unitId: string;
  readonly module: string;
  readonly path: string;
  readonly bytes: number;
  readonly revision: string;
  readonly contentDigest: string;
  readonly slice?: AuditSourceSlice;
  readonly sourceIssue?: "audit_file_limit" | "audit_binary" | "audit_sensitive";
}

export interface AuditUnitReceipt {
  readonly reason?: string;
  readonly unitId: string;
  readonly partitionId: string;
  readonly state: "pending" | "blocked_budget" | "blocked_denied" | "failed" | "verified";
  readonly obligationsChecked: number;
  readonly obligationsTotal?: number;
  readonly sourceChecked?: boolean;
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
  readonly unitCoverage: number | null;
  readonly byteCoverage: number | null;
  readonly partitionCoverage: number | null;
  readonly factVerificationRate: number | null;
  readonly verifiedUnits: number;
  readonly totalUnits: number;
  readonly blockedBudgetUnits: number;
  readonly sourceCheckedUnits: number;
  readonly verifiedBytes: number;
  readonly totalBytes: number;
  readonly verifiedPartitions: number;
  readonly totalPartitions: number;
  readonly obligationsChecked: number;
  readonly obligationsTotal: number;
  readonly allMissingCount: number;
}

export function computeAuditCoverageMetrics(cycle: AuditCycleRecord): AuditCoverageMetrics {
  const unitList = Object.values(cycle.units);
  const totalUnits = unitList.length;
  const totalBytes = unitList.reduce((acc, u) => acc + u.bytes, 0);
  let verifiedUnits = 0;
  let verifiedBytes = 0;
  let blockedBudgetUnits = 0;
  let sourceCheckedUnits = 0;
  let obligationsChecked = 0;
  let obligationsTotal = 0;
  let allMissingCount = 0;

  for (const u of unitList) {
    const r = cycle.receipts[u.unitId];
    if (r?.state === "verified") {
      verifiedUnits += 1;
      verifiedBytes += u.bytes;
    } else if (r?.state === "blocked_budget") {
      blockedBudgetUnits += 1;
    }
    if (r?.sourceChecked || r?.state === "verified") sourceCheckedUnits += 1;
    obligationsChecked += r?.obligationsChecked ?? 0;
    obligationsTotal += r?.obligationsTotal ?? r?.obligationsChecked ?? 0;
    allMissingCount += r?.allMissingCount ?? 0;
  }

  const parts = Object.values(cycle.partitions).filter((p) => p.unitIds.length > 0);
  const verifiedPartitions = parts.filter((p) => p.unitIds.every((uid) => cycle.receipts[uid]?.state === "verified")).length;

  return {
    unitCoverage: totalUnits ? verifiedUnits / totalUnits : null,
    byteCoverage: totalBytes ? verifiedBytes / totalBytes : null,
    partitionCoverage: parts.length ? verifiedPartitions / parts.length : null,
    factVerificationRate: obligationsTotal ? obligationsChecked / obligationsTotal : null,
    verifiedUnits,
    totalUnits,
    blockedBudgetUnits,
    sourceCheckedUnits,
    verifiedBytes,
    totalBytes,
    verifiedPartitions,
    totalPartitions: parts.length,
    obligationsChecked,
    obligationsTotal,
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
  readonly inspections: readonly {
    readonly backendId: string;
    readonly inspection: Inspection;
    readonly snapshot: KnowledgeSnapshot;
    readonly exactEntryId?: string;
  }[];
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
      {
        obligationId: input.obligationId, query: input.query, snapshot: item.snapshot,
        ...(item.exactEntryId ? { exactEntryId: item.exactEntryId } : {}),
      },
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
  if (presentCount > 0 && missingCount > 0) return { classification: "partial_gap", perBackend };
  return { classification: "unknown", perBackend };
}

export class PeriodicPartitionedAuditScheduler {
  private readonly store: StateStore;
  private readonly now: () => number;

  constructor(store: StateStore, now: () => number = Date.now) {
    this.store = store;
    this.now = now;
  }

  async getCycle(cycleId: string, call: Call): Promise<AuditCycleRecord | undefined> {
    const row = await this.store.read<AuditCycleRecord>({ collection: AUDIT_CYCLE_COLLECTION, key: cycleId }, call);
    if (row && row.value.workspaceUid !== (call.scope.workspaceUid ?? call.scope.workspaceId)) {
      throw createSdkError(ErrorCode.Denied, "errors.audit_cycle_scope_denied");
    }
    return row?.value;
  }

  /**
   * Freeze manifest and deterministically partition by module + file/byte caps (T06, T07).
   */
  async startCycle(input: {
    readonly workspaceUid: WorkspaceUid;
    readonly cycleId?: string;
    readonly repositoryId: string;
    readonly revision: string;
    readonly units: readonly AuditSourceUnit[];
    readonly maxFilesPerPartition?: number;
    readonly maxBytesPerPartition?: number;
  }, call: Call): Promise<AuditCycleRecord> {
    if (input.workspaceUid !== (call.scope.workspaceUid ?? call.scope.workspaceId)) {
      throw createSdkError(ErrorCode.Denied, "errors.audit_cycle_scope_denied");
    }
    const cycleId = input.cycleId ?? `audit-${randomUUID().slice(0, 12)}`;
    const existing = await this.getCycle(cycleId, call);
    if (existing) {
      if (existing.revision !== input.revision || existing.repositoryId !== input.repositoryId) {
        throw createSdkError(ErrorCode.Conflict, "errors.audit_cycle_revision_conflict");
      }
      return existing;
    }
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
    readonly finishBeforeMs?: number;
    readonly paidBudgetAvailable: boolean;
    readonly inspectUnit: (unit: AuditSourceUnit) => Promise<{
      readonly obligationsChecked: number;
      readonly obligationsTotal?: number;
      readonly sourceChecked?: boolean;
      readonly allMissingCount: number;
      readonly requiresPaidModel: boolean;
      readonly state?: AuditUnitReceipt["state"];
      readonly reason?: string;
    }>;
  }, call: Call): Promise<{ readonly cycle: AuditCycleRecord; readonly metrics: AuditCoverageMetrics; readonly processedUnitIds: readonly string[] }> {
    const row = await this.store.read<AuditCycleRecord>({ collection: AUDIT_CYCLE_COLLECTION, key: input.cycleId }, call);
    if (!row) throw createSdkError(ErrorCode.NotFound, "errors.audit_cycle_not_found");
    const cycle = row.value;
    if (cycle.workspaceUid !== (call.scope.workspaceUid ?? call.scope.workspaceId)) {
      throw createSdkError(ErrorCode.Denied, "errors.audit_cycle_scope_denied");
    }

    // A permanently invalid receipt can be reconsidered by a new cycle
    // (new revision or processing version), not by every scheduler tick.
    const runnable = (receipt: AuditUnitReceipt) => receipt.state === "pending" || receipt.state === "blocked_budget";
    const incompletePartitions = Object.values(cycle.partitions)
      .filter((p) => p.unitIds.some((uid) => runnable(cycle.receipts[uid]!)))
      .sort((a, b) => a.lastTouchedAt - b.lastTouchedAt || a.partitionId.localeCompare(b.partitionId));

    const nextReceipts: Record<string, AuditUnitReceipt> = { ...cycle.receipts };
    const nextPartitions = { ...cycle.partitions };
    const processedUnitIds: string[] = [];

    // Each write is both CAS guarded and fenced by the caller's queue lease.
    // Never read a successor's version into a stale in-memory snapshot.
    let expectedVersion = row.version;
    let updated = cycle;
    const key = { collection: AUDIT_CYCLE_COLLECTION, key: input.cycleId };
    const checkpoint = async () => {
      const complete = Object.values(nextReceipts).every((receipt) => receipt.state === "verified");
      updated = { ...cycle, partitions: { ...nextPartitions }, receipts: { ...nextReceipts }, status: complete ? "completed" : Object.values(nextReceipts).some(runnable) ? "running" : "paused" };
      await this.store.commit({
        preconditions: [{ ...key, expectedVersion }],
        mutations: [{ ...key, op: "put", value: updated }],
        ...(call.queueLease ? { lease: call.queueLease } : {}),
      }, call);
      expectedVersion++;
    };
    let slowestMs = 0;
    if (!incompletePartitions.length && cycle.status === "running") await checkpoint();
    partitions: for (const part of incompletePartitions) {
      if (processedUnitIds.length >= input.maxUnitsThisTick) break;
      const oldestFirst = [...part.unitIds].sort((left, right) => nextReceipts[left]!.updatedAt - nextReceipts[right]!.updatedAt);
      for (const uid of oldestFirst) {
        if (processedUnitIds.length >= input.maxUnitsThisTick) break;
        const cur = nextReceipts[uid];
        if (!cur || !runnable(cur)) continue;
        const unit = cycle.units[uid]!;
        call.signal.throwIfAborted();
        const start = this.now();
        if (input.finishBeforeMs !== undefined && start + slowestMs >= input.finishBeforeMs) break partitions;
        const res = await input.inspectUnit(unit);
        processedUnitIds.push(uid);

        if (res.requiresPaidModel && !input.paidBudgetAvailable) {
          nextReceipts[uid] = { ...cur, state: "blocked_budget", reason: "budget_unavailable", sourceChecked: cur.sourceChecked || res.sourceChecked || false, updatedAt: this.now() };
        } else {
          nextReceipts[uid] = {
            unitId: uid, partitionId: cur.partitionId,
            ...(res.reason ? { reason: res.reason } : {}),
            state: res.state ?? "verified",
            obligationsChecked: res.obligationsChecked,
            obligationsTotal: res.obligationsTotal ?? res.obligationsChecked,
            sourceChecked: cur.sourceChecked || res.sourceChecked || false,
            allMissingCount: res.allMissingCount,
            updatedAt: this.now(),
          };
        }
        nextPartitions[part.partitionId] = { ...part, lastTouchedAt: this.now() };
        await checkpoint();
        slowestMs = Math.max(slowestMs, this.now() - start);
      }
    }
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

export type KnowledgeLossStage =
  | "missing_in_store"
  | "stale_index"
  | "not_retrieved"
  | "fusion_dropped"
  | "packing_dropped"
  | "unused_by_model"
  | "unknown";

export interface KnowledgeLossLocalizationInput {
  readonly probeState: "present" | "missing" | "lagging" | "denied" | "inapplicable" | "unknown";
  readonly indexBehindBase?: boolean;
  readonly presentInRawRetrieval: boolean;
  readonly presentAfterFusion: boolean;
  readonly presentInPackedContext: boolean;
  readonly citedOrAdoptedByModel: boolean;
}

/**
 * Unified per-stage knowledge loss localizer (knowledge-evaluation.md):
 * Accurately distinguishes store absence, stale index, retrieval miss, fusion drop,
 * packing drop, model non-adoption, and unknown/inapplicable states.
 */
export function localizeKnowledgeLoss(input: KnowledgeLossLocalizationInput): KnowledgeLossStage | "adopted" {
  if (input.citedOrAdoptedByModel) return "adopted";
  if (input.presentInPackedContext) return "unused_by_model";
  if (input.presentAfterFusion) return "packing_dropped";
  if (input.presentInRawRetrieval) return "fusion_dropped";
  if (input.indexBehindBase || input.probeState === "lagging") return "stale_index";
  if (input.probeState === "missing") return "missing_in_store";
  if (input.probeState === "present") return "not_retrieved";
  return "unknown";
}

export interface MultiKbSchemeInput {
  readonly schemeId: string;
  readonly label: string;
  readonly detectedDefectIds: readonly string[];
  readonly totalCostMicros: number | null;
  readonly medianLatencyMs: number | null;
  readonly totalTokens: number | null;
}

export interface MultiKbSchemeComparisonRow {
  readonly schemeId: string;
  readonly label: string;
  readonly detectedCount: number;
  readonly totalBenchDefects: number;
  readonly recallRate: number | null;
  readonly addedVsBaseline: readonly string[];
  readonly lostVsBaseline: readonly string[];
  readonly netDeltaVsBaseline: number;
  readonly totalCostMicros: number | null;
  readonly costStatus: "exact" | "unknown";
  readonly medianLatencyMs: number | null;
  readonly totalTokens: number | null;
}

/**
 * Multi-KB 4-arm comparison & bidirectional marginal contribution evaluator (T70, knowledge-comparison.svg):
 * Computes exact detected counts, Added/Lost/Net relative to ANY chosen baseline scheme,
 * and bidirectional marginal contributions (e.g. `Q(Wiki+CG) - Q(Wiki) = +6`, `Q(Wiki+CG) - Q(CG) = +8`).
 */
export function evaluateMultiKbSchemes(input: {
  readonly benchmarkDefectIds: readonly string[];
  readonly schemes: readonly MultiKbSchemeInput[];
  readonly baselineSchemeId: string;
  readonly combinedSchemeId?: string;
}): {
  readonly totalBenchDefects: number;
  readonly baselineSchemeId: string;
  readonly rows: readonly MultiKbSchemeComparisonRow[];
  readonly marginalContributions: Readonly<Record<string, number>>;
} {
  const benchSet = new Set(input.benchmarkDefectIds);
  const totalBenchDefects = benchSet.size;
  const baseline = input.schemes.find((s) => s.schemeId === input.baselineSchemeId) ?? input.schemes[0];
  const baseDetected = new Set((baseline?.detectedDefectIds ?? []).filter((id) => benchSet.has(id)));

  const rows: MultiKbSchemeComparisonRow[] = input.schemes.map((scheme) => {
    const det = new Set(scheme.detectedDefectIds.filter((id) => benchSet.has(id)));
    const added = [...det].filter((id) => !baseDetected.has(id)).sort();
    const lost = [...baseDetected].filter((id) => !det.has(id)).sort();
    return {
      schemeId: scheme.schemeId,
      label: scheme.label,
      detectedCount: det.size,
      totalBenchDefects,
      recallRate: totalBenchDefects > 0 ? Number((det.size / totalBenchDefects).toFixed(6)) : null,
      addedVsBaseline: added,
      lostVsBaseline: lost,
      netDeltaVsBaseline: added.length - lost.length,
      totalCostMicros: scheme.totalCostMicros,
      costStatus: scheme.totalCostMicros !== null ? "exact" : "unknown",
      medianLatencyMs: scheme.medianLatencyMs,
      totalTokens: scheme.totalTokens,
    };
  });

  const marginalContributions: Record<string, number> = {};
  const combined = input.combinedSchemeId
    ? rows.find((r) => r.schemeId === input.combinedSchemeId)
    : undefined;
  if (combined) {
    for (const row of rows) {
      if (row.schemeId !== combined.schemeId) {
        marginalContributions[row.schemeId] = combined.detectedCount - row.detectedCount;
      }
    }
  }

  return {
    totalBenchDefects,
    baselineSchemeId: baseline?.schemeId ?? input.baselineSchemeId,
    rows,
    marginalContributions,
  };
}

export interface KnowledgeLearningImpactResult {
  readonly updateId: string;
  readonly status: "observing" | "insufficient_evidence" | "no_applicable_opportunities" | "confirmed_gain" | "no_gain" | "regressed";
  readonly uniqueOpportunities: number;
  readonly retrievedCount: number;
  readonly adoptedCorrectlyCount: number;
  readonly adoptionRate: number | null;
  readonly pairedAddedDefects: number;
  readonly pairedLostDefects: number;
  readonly pairedNetDefectDelta: number;
}

/**
 * Long-term knowledge learning impact calculator (T69, knowledge-comparison.svg):
 * Computes exact adoption rate (e.g. `40 / 100 = 40%`), paired added/lost/net defects (`3 / 1`, `+2`),
 * and explicit non-fabricated status when opportunities or labels are insufficient.
 */
export function computeKnowledgeLearningImpact(input: {
  readonly updateId: string;
  readonly observedDays: number;
  readonly requiredWindowDays: number;
  readonly opportunities: readonly UpdateOpportunityObservation[];
  readonly minPairedSamples?: number;
}): KnowledgeLearningImpactResult {
  const uniq = [...new Map(input.opportunities.map((o) => [o.changeId, o])).values()];
  const total = uniq.length;
  const retrievedCount = uniq.filter((o) => o.retrieved).length;
  const adoptedCorrectlyCount = uniq.filter((o) => o.adoptedCorrectly).length;
  const paired = uniq.filter((o) => o.pairedEvaluated);

  let pairedAddedDefects = 0;
  let pairedLostDefects = 0;
  for (const o of paired) {
    if (o.defectsWithUpdate > o.defectsWithoutUpdate) pairedAddedDefects += o.defectsWithUpdate - o.defectsWithoutUpdate;
    if (o.defectsWithoutUpdate > o.defectsWithUpdate) pairedLostDefects += o.defectsWithoutUpdate - o.defectsWithUpdate;
  }
  const pairedNetDefectDelta = pairedAddedDefects - pairedLostDefects;
  const minPaired = input.minPairedSamples ?? 1;

  let status: KnowledgeLearningImpactResult["status"];
  if (total === 0) {
    status = "no_applicable_opportunities";
  } else if (input.observedDays < input.requiredWindowDays) {
    status = "observing";
  } else if (paired.length < minPaired) {
    status = "insufficient_evidence";
  } else {
    status = pairedNetDefectDelta > 0 ? "confirmed_gain" : pairedNetDefectDelta < 0 ? "regressed" : "no_gain";
  }

  return {
    updateId: input.updateId,
    status,
    uniqueOpportunities: total,
    retrievedCount,
    adoptedCorrectlyCount,
    adoptionRate: total > 0 ? Number((adoptedCorrectlyCount / total).toFixed(6)) : null,
    pairedAddedDefects,
    pairedLostDefects,
    pairedNetDefectDelta,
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
  readonly transformation: "distractor_stability" | "timeout_override" | "revocation_non_resurrection" | "file_move_consistency"
    | "duplicate_source" | "conflict_isolation";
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
  approval: {
    readonly scorerId: string;
    readonly metricVersion: string;
    readonly points: readonly Pick<MetricPoint, "key" | "version" | "unit">[];
  },
  call: Call,
): Promise<Metrics> {
  const invalid = () => createSdkError(ErrorCode.InvalidContract, "errors.knowledge_score_invalid");
  if (input.trial.caseId !== input.labels.caseId) throw invalid();
  call.signal.throwIfAborted();
  const reported = await scorer.score(input, call);
  call.signal.throwIfAborted();
  if (reported?.trialId !== input.trial.trialId || reported.scorerId !== approval.scorerId ||
      reported.metricVersion !== approval.metricVersion || typeof reported.comparable !== "boolean" ||
      !Array.isArray(reported.points) || reported.points.length > approval.points.length) throw invalid();
  const declared = new Map(approval.points.map((point) => [point.key, point]));
  const nonnegative = (amount: number) => Number.isFinite(amount) && amount >= 0;
  const points = reported.points.map((point): MetricPoint => {
    if (!point || typeof point !== "object") throw invalid();
    const { key, version, unit, numerator, denominator, value, unknownCount } = point;
    const declaration = declared.get(key);
    if (!declaration || declaration.version !== version || declaration.unit !== unit ||
        !nonnegative(numerator) || !nonnegative(denominator) || (value !== null && !nonnegative(value)) ||
        (unknownCount !== undefined && (!Number.isSafeInteger(unknownCount) || unknownCount < 0))) throw invalid();
    if (unit === "ratio" && (!Number.isSafeInteger(numerator) || !Number.isSafeInteger(denominator) ||
        numerator > denominator || (denominator > 0 ? value !== numerator / denominator : value !== null))) throw invalid();
    declared.delete(key);
    // Only preserve the declared number and its unit. Plugin fields cannot add labels or other data.
    return { key, version, unit, numerator, denominator, value, ...(unknownCount !== undefined ? { unknownCount } : {}) };
  });
  return { trialId: input.trial.trialId, scorerId: approval.scorerId, metricVersion: approval.metricVersion,
    points, comparable: reported.comparable && points.length === approval.points.length };
}

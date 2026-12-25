import { randomUUID } from "node:crypto";

import {
  createSdkError,
  digestStructured,
  ErrorCode,
  type Call,
  type WorkspaceUid,
} from "@aicr/plugin-sdk";
import {
  computeDeterministicSlot,
  DEFAULT_SKILL_ROUTE_CONFIG,
  isSlotInPercentage,
  type Skill,
  type SkillRouteConfig,
} from "@aicr/plugin-sdk/skills";
import type { StateStore } from "@aicr/plugin-sdk/contracts/storage";

const ASSIGNMENT_COLLECTION = "skill_rollout_assignment";
const SUGGESTION_COLLECTION = "skill_optimization_suggestion";

export interface RolloutVariant {
  readonly id: string;
  readonly weightPercent: number;
  readonly searchMode: "metadata" | "fulltext";
  readonly useSummary?: boolean;
}

export interface SkillRolloutAssignment {
  readonly workspaceUid: WorkspaceUid;
  readonly rootRunId: string;
  readonly rolloutSlot: number;
  readonly variantSlot: number;
  readonly selectionShadowSlot: number;
  readonly reviewShadowSlot: number;
  readonly agreedAuditSlot: number;
  readonly assignedGroup: "routing" | "rules";
  readonly variantId?: string;
  readonly runSelectionShadow: boolean;
  readonly runFullPairedReview: boolean;
  readonly runAgreedAudit: boolean;
  readonly effectiveRolloutPercent: number;
  readonly assignedAt: number;
}

/**
 * Deterministic 10,000-slot rollout & paired-evaluation assignment (T36, T37, T51):
 * - Defaults: enabled=true, 75% routing (0..7499), 20% selection shadow, 5% full paired, 10% agreed audit.
 * - Persisted atomically on (workspaceUid, rootRunId) so retries, takeovers, and config updates NEVER change an old run's group!
 */
export async function assignSkillRolloutForRun(input: {
  readonly store: StateStore;
  readonly workspaceUid: WorkspaceUid;
  readonly rootRunId: string;
  readonly config?: SkillRouteConfig;
  readonly variants?: readonly RolloutVariant[];
  readonly namespaceVersion?: string;
  readonly now?: () => number;
}, call: Call): Promise<SkillRolloutAssignment> {
  const key = `${input.workspaceUid}:${input.rootRunId}`;
  const existing = await input.store.read<SkillRolloutAssignment>({ collection: ASSIGNMENT_COLLECTION, key }, call);
  if (existing) return existing.value;

  const cfg = input.config ?? DEFAULT_SKILL_ROUTE_CONFIG;
  const ns = input.namespaceVersion ?? "v1";
  const now = input.now ?? Date.now;

  // Validate variant weights sum strictly to 10,000 bps if provided!
  if (input.variants && input.variants.length > 0) {
    const sumBps = input.variants.reduce((acc, v) => acc + Math.round(v.weightPercent * 100), 0);
    if (sumBps !== 10_000) {
      throw createSdkError(ErrorCode.InvalidContract, "errors.skill_variant_weights_must_sum_100", { args: { sumBps } });
    }
  }

  const effectiveRolloutPercent = cfg.enabled ? cfg.model_routing_percent : 0;
  const rolloutSlot = computeDeterministicSlot(JSON.stringify([ns, "rollout", input.workspaceUid, input.rootRunId]));
  const variantSlot = computeDeterministicSlot(JSON.stringify([ns, "variant", input.workspaceUid, input.rootRunId]));
  const selectionShadowSlot = computeDeterministicSlot(JSON.stringify([ns, "selection_shadow", input.workspaceUid, input.rootRunId]));
  const reviewShadowSlot = computeDeterministicSlot(JSON.stringify([ns, "review_shadow", input.workspaceUid, input.rootRunId]));
  const agreedAuditSlot = computeDeterministicSlot(JSON.stringify([ns, "agreed_audit", input.workspaceUid, input.rootRunId]));

  const assignedGroup: "routing" | "rules" =
    effectiveRolloutPercent > 0 && isSlotInPercentage(rolloutSlot, effectiveRolloutPercent) ? "routing" : "rules";

  let variantId: string | undefined;
  if (assignedGroup === "routing" && input.variants && input.variants.length > 0) {
    const sorted = [...input.variants].sort((a, b) => a.id.localeCompare(b.id));
    let acc = 0;
    for (const v of sorted) {
      acc += Math.round(v.weightPercent * 100);
      if (variantSlot < acc) {
        variantId = v.id;
        break;
      }
    }
  }

  // Online shadow evaluations are disabled whenever routing is disabled or rollout=0% (skill-routing.md)
  const evalActive = cfg.enabled && effectiveRolloutPercent > 0;
  const record: SkillRolloutAssignment = {
    workspaceUid: input.workspaceUid,
    rootRunId: input.rootRunId,
    rolloutSlot,
    variantSlot,
    selectionShadowSlot,
    reviewShadowSlot,
    agreedAuditSlot,
    assignedGroup,
    ...(variantId ? { variantId } : {}),
    runSelectionShadow: evalActive && isSlotInPercentage(selectionShadowSlot, cfg.shadow_selection_percent),
    runFullPairedReview: evalActive && isSlotInPercentage(reviewShadowSlot, cfg.full_paired_percent),
    runAgreedAudit: evalActive && isSlotInPercentage(agreedAuditSlot, cfg.agreed_audit_percent),
    effectiveRolloutPercent,
    assignedAt: now(),
  };

  await input.store.commit(
    {
      preconditions: [{ collection: ASSIGNMENT_COLLECTION, key, expectedVersion: null }],
      mutations: [{ collection: ASSIGNMENT_COLLECTION, op: "put", key, value: record }],
    },
    call,
  );
  return record;
}

// ---------------------------------------------------------------------------
// Paired Evaluation, Shared-Miss Detection & Offline Ablation (T52-T56, T92)
// ---------------------------------------------------------------------------

export interface PairedSkillEvalSample {
  readonly changeId: string;
  readonly runId: string;
  readonly formalGroup: "routing" | "rules";
  readonly routingSelectedIds: readonly string[];
  readonly rulesSelectedIds: readonly string[];
  readonly routingFoundDefects: readonly string[];
  readonly rulesFoundDefects: readonly string[];
  readonly groundTruthDefects: readonly string[];
  readonly formalCostMicros: number;
  readonly shadowCostMicros: number;
  readonly shadowDeliveredExternally: false;
  readonly shadowMutatedKnowledge: false;
}

export interface PairedSkillEvalSummary {
  readonly uniqueChanges: number;
  readonly totalRunsEvaluated: number;
  readonly selectionAgreementRate: number;
  readonly sharedMissChanges: readonly string[];
  readonly routingRecall: number;
  readonly rulesRecall: number;
  readonly recallDelta: number;
  readonly formalTotalCostMicros: number;
  readonly shadowTotalCostMicros: number;
}

/**
 * Compute change-level paired skill routing metrics (T52-T56, T92):
 * - Deduplicates by unique `changeId` so retries/rereviews NEVER inflate sample size!
 * - Separates formal vs shadow costs and detects shared misses (where BOTH groups missed a ground-truth defect!).
 */
export function summarizePairedSkillEvaluations(samples: readonly PairedSkillEvalSample[]): PairedSkillEvalSummary {
  const byChange = new Map<string, PairedSkillEvalSample>();
  let formalTotalCostMicros = 0;
  let shadowTotalCostMicros = 0;

  for (const s of samples) {
    // Physical cost accumulates across all actual physical runs, while effectiveness deduplicates by changeId!
    formalTotalCostMicros += s.formalCostMicros;
    shadowTotalCostMicros += s.shadowCostMicros;
    if (!byChange.has(s.changeId)) {
      byChange.set(s.changeId, s);
    }
  }

  const unique = [...byChange.values()];
  let agreed = 0;
  let truthTotal = 0;
  let routingHits = 0;
  let rulesHits = 0;
  const sharedMissChanges: string[] = [];

  for (const s of unique) {
    const rSet = new Set(s.routingSelectedIds);
    const pSet = new Set(s.rulesSelectedIds);
    if (rSet.size === pSet.size && [...rSet].every((id) => pSet.has(id))) {
      agreed += 1;
    }
    const rFound = new Set(s.routingFoundDefects);
    const pFound = new Set(s.rulesFoundDefects);
    let missedByBoth = false;
    for (const gt of s.groundTruthDefects) {
      truthTotal += 1;
      const hitR = rFound.has(gt);
      const hitP = pFound.has(gt);
      if (hitR) routingHits += 1;
      if (hitP) rulesHits += 1;
      if (!hitR && !hitP) missedByBoth = true;
    }
    if (missedByBoth) sharedMissChanges.push(s.changeId);
  }

  const routingRecall = truthTotal > 0 ? routingHits / truthTotal : 1;
  const rulesRecall = truthTotal > 0 ? rulesHits / truthTotal : 1;

  return {
    uniqueChanges: unique.length,
    totalRunsEvaluated: samples.length,
    selectionAgreementRate: unique.length > 0 ? agreed / unique.length : 1,
    sharedMissChanges,
    routingRecall,
    rulesRecall,
    recallDelta: routingRecall - rulesRecall,
    formalTotalCostMicros,
    shadowTotalCostMicros,
  };
}

export interface WeightedMissSelectionEstimate {
  readonly diffAudited: number;
  readonly diffMissed: number;
  readonly diffSampleProb: number;
  readonly sameAudited: number;
  readonly sameMissed: number;
  readonly sameSampleProb: number;
  readonly weightedMissed: number;
  readonly weightedTotal: number;
  readonly estimatedMissRate: number | null;
}

/**
 * Horvitz-Thompson inverse-probability-weighted miss-selection estimator (skill-routing.md & skill-comparison.svg):
 * `rate = (m_diff / p_diff + m_same / p_same) / (n_diff / p_diff + n_same / p_same)`.
 * With default `p_diff = 1`, `p_same = 0.1`, reproduces `(6 + 2 * 10) / (20 + 8 * 10) = 26%`.
 */
export function computeWeightedMissSelectionEstimate(input: {
  readonly diffAudited: number;
  readonly diffMissed: number;
  readonly diffSampleProb?: number;
  readonly sameAudited: number;
  readonly sameMissed: number;
  readonly sameSampleProb?: number;
}): WeightedMissSelectionEstimate {
  const diffProb = input.diffSampleProb ?? 1;
  const sameProb = input.sameSampleProb ?? 0.1;
  if (!(diffProb > 0 && diffProb <= 1) || !(sameProb > 0 && sameProb <= 1)) {
    throw createSdkError(ErrorCode.InvalidContract, "errors.skill_eval_probability_invalid");
  }
  const weightedMissed = input.diffMissed / diffProb + input.sameMissed / sameProb;
  const weightedTotal = input.diffAudited / diffProb + input.sameAudited / sameProb;
  return {
    diffAudited: input.diffAudited,
    diffMissed: input.diffMissed,
    diffSampleProb: diffProb,
    sameAudited: input.sameAudited,
    sameMissed: input.sameMissed,
    sameSampleProb: sameProb,
    weightedMissed: Number(weightedMissed.toFixed(6)),
    weightedTotal: Number(weightedTotal.toFixed(6)),
    estimatedMissRate: weightedTotal > 0 ? Number((weightedMissed / weightedTotal).toFixed(6)) : null,
  };
}

export interface ClusteredBootstrapCiResult {
  readonly clusterCount: number;
  readonly pointEstimate: number | null;
  readonly lower95: number | null;
  readonly upper95: number | null;
  readonly sufficientSamples: boolean;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/**
 * Deterministic change-clustered bootstrap 95% confidence interval for paired metric deltas
 * (T54, T92 — clusters by unique `changeId` so retries/rereviews never narrow the CI!).
 */
export function computeClusteredBootstrapCi(
  clusters: readonly { readonly changeId: string; readonly delta: number }[],
  options: { readonly iterations?: number; readonly minClusters?: number } = {},
): ClusteredBootstrapCiResult {
  // Deduplicate by unique changeId
  const uniq = [...new Map(clusters.map((c) => [c.changeId, c.delta])).entries()]
    .sort(([a], [b]) => a.localeCompare(b));
  const n = uniq.length;
  const minClusters = options.minClusters ?? 5;
  if (n === 0) {
    return { clusterCount: 0, pointEstimate: null, lower95: null, upper95: null, sufficientSamples: false };
  }
  const values = uniq.map(([, d]) => d);
  const pointEstimate = values.reduce((a, b) => a + b, 0) / n;
  if (n < minClusters) {
    return {
      clusterCount: n,
      pointEstimate: Number(pointEstimate.toFixed(6)),
      lower95: null,
      upper95: null,
      sufficientSamples: false,
    };
  }
  const iterations = options.iterations ?? 1000;
  const seedHex = digestStructured(uniq).slice(0, 8);
  const rand = mulberry32(Number.parseInt(seedHex, 16));
  const means: number[] = [];
  for (let b = 0; b < iterations; b++) {
    let sum = 0;
    for (let i = 0; i < n; i++) {
      sum += values[Math.floor(rand() * n)]!;
    }
    means.push(sum / n);
  }
  means.sort((a, b) => a - b);
  const lowerIdx = Math.max(0, Math.floor(0.025 * (iterations - 1)));
  const upperIdx = Math.min(iterations - 1, Math.ceil(0.975 * (iterations - 1)));
  return {
    clusterCount: n,
    pointEstimate: Number(pointEstimate.toFixed(6)),
    lower95: Number(means[lowerIdx]!.toFixed(6)),
    upper95: Number(means[upperIdx]!.toFixed(6)),
    sufficientSamples: true,
  };
}

export interface SampleRatioMismatchResult {
  readonly observedRouting: number;
  readonly observedRules: number;
  readonly total: number;
  readonly targetRatio: number;
  readonly observedRatio: number | null;
  readonly chiSquared: number | null;
  readonly pValue: number | null;
  readonly srmDetected: boolean;
}

function erfcApprox(x: number): number {
  const z = Math.abs(x);
  const t = 1 / (1 + 0.5 * z);
  const ans =
    t *
    Math.exp(
      -z * z -
        1.26551223 +
        t *
          (1.00002368 +
            t *
              (0.37409196 +
                t *
                  (0.09678418 +
                    t *
                      (-0.18628806 +
                        t *
                          (0.27886807 +
                            t * (-1.13520398 + t * (1.48851587 + t * (-0.82215223 + t * 0.17087277)))))))),
    );
  return x >= 0 ? ans : 2 - ans;
}

/**
 * Sample Ratio Mismatch (SRM) chi-squared goodness-of-fit test (1 df, threshold p < 0.001).
 */
export function checkSampleRatioMismatch(input: {
  readonly observedRouting: number;
  readonly observedRules: number;
  readonly targetRatio: number;
  readonly alpha?: number;
}): SampleRatioMismatchResult {
  const total = input.observedRouting + input.observedRules;
  if (total === 0 || input.targetRatio <= 0 || input.targetRatio >= 1) {
    return {
      observedRouting: input.observedRouting,
      observedRules: input.observedRules,
      total,
      targetRatio: input.targetRatio,
      observedRatio: total > 0 ? input.observedRouting / total : null,
      chiSquared: null,
      pValue: null,
      srmDetected: false,
    };
  }
  const expRouting = total * input.targetRatio;
  const expRules = total * (1 - input.targetRatio);
  const chiSquared =
    (input.observedRouting - expRouting) ** 2 / expRouting +
    (input.observedRules - expRules) ** 2 / expRules;
  // For df = 1, P(chi^2 >= x) = erfc(sqrt(x / 2))
  const pValue = erfcApprox(Math.sqrt(chiSquared / 2));
  const alpha = input.alpha ?? 0.001;
  return {
    observedRouting: input.observedRouting,
    observedRules: input.observedRules,
    total,
    targetRatio: input.targetRatio,
    observedRatio: Number((input.observedRouting / total).toFixed(6)),
    chiSquared: Number(chiSquared.toFixed(6)),
    pValue: Number(pValue.toFixed(8)),
    srmDetected: pValue < alpha,
  };
}

/**
 * Offline single & combined skill ablation runner (T55):
 * Strictly prevents removed skills from being silently re-enabled via `requires` dependencies,
 * and marks dependent skills whose required skill was removed as `inapplicable` instead of mutating `requires`!
 */
export async function runSkillAblation(input: {
  readonly baseSkills: readonly Skill[];
  readonly removeSkillIds: readonly string[];
  readonly evaluateSet: (activeSkills: readonly Skill[]) => Promise<{ readonly recall: number; readonly costMicros: number }>;
}): Promise<{
  readonly removedIds: readonly string[];
  readonly activeIds: readonly string[];
  readonly inapplicableSkillIds: readonly string[];
  readonly inapplicableReason?: "required_dependency_removed";
  readonly baseline: { readonly recall: number; readonly costMicros: number };
  readonly ablated: { readonly recall: number; readonly costMicros: number };
  readonly recallDrop: number;
}> {
  const removed = new Set(input.removeSkillIds);
  // Transitively mark any skill whose `requires` references a removed or inapplicable skill as inapplicable (T55).
  const unavailable = new Set<string>(removed);
  const inapplicable = new Set<string>();
  let changed = true;
  while (changed) {
    changed = false;
    for (const s of input.baseSkills) {
      if (unavailable.has(s.id)) continue;
      if (s.requires.some((dep) => unavailable.has(dep))) {
        unavailable.add(s.id);
        inapplicable.add(s.id);
        changed = true;
      }
    }
  }
  const remaining = input.baseSkills.filter((s) => !unavailable.has(s.id));

  const baseline = await input.evaluateSet(input.baseSkills);
  const ablated = await input.evaluateSet(remaining);
  return {
    removedIds: [...removed],
    activeIds: remaining.map((s) => s.id),
    inapplicableSkillIds: [...inapplicable],
    ...(inapplicable.size > 0 ? { inapplicableReason: "required_dependency_removed" as const } : {}),
    baseline,
    ablated,
    recallDrop: baseline.recall - ablated.recall,
  };
}

// ---------------------------------------------------------------------------
// Suggestion & Draft-Only Skill Self-Improvement Engine (T57-T65)
// STRICT RULE: NEVER auto-apply, auto-commit, auto-PR, auto-rollout, or auto-rollback skills!
// ---------------------------------------------------------------------------

export interface SkillOptimizationPolicy {
  readonly analyze: boolean;
  readonly propose: boolean;
  readonly draft_missing: boolean;
  readonly max_rounds: number;
  readonly stop_after_no_gain: number;
  readonly auto_apply?: never;
  readonly auto_commit?: never;
  readonly auto_rollout?: never;
}

export function validateSkillOptimizationPolicy(raw: Readonly<Record<string, unknown>>): SkillOptimizationPolicy {
  // Hard architectural guardrail (T57, T96): reject ANY attempt to configure automated skill publication!
  for (const forbidden of ["auto_apply", "auto_commit", "auto_pr", "auto_rollout", "auto_rollback", "auto_publish"]) {
    if (forbidden in raw && raw[forbidden] !== undefined) {
      throw createSdkError(ErrorCode.Denied, "errors.skill_auto_apply_forbidden", { args: { field: forbidden } });
    }
  }
  return {
    analyze: raw["analyze"] !== false,
    propose: raw["propose"] === true,
    draft_missing: raw["draft_missing"] === true,
    max_rounds: typeof raw["max_rounds"] === "number" && raw["max_rounds"] > 0 ? raw["max_rounds"] : 5,
    stop_after_no_gain: typeof raw["stop_after_no_gain"] === "number" && raw["stop_after_no_gain"] > 0 ? raw["stop_after_no_gain"] : 2,
  };
}

export { splitSamplesByFamily, type FamilySample } from "@aicr/runtime";

export type SkillSuggestionKind = "summary" | "description" | "paths" | "body" | "new_skill";

export interface SkillSuggestionRecord {
  readonly suggestionId: string;
  readonly workspaceUid: WorkspaceUid;
  readonly kind: SkillSuggestionKind;
  readonly targetSkillId?: string;
  readonly sourceVersion: string;
  readonly proposedDiff: string;
  readonly draftMarkdown?: string;
  readonly rationale: string;
  readonly status: "proposed" | "verified_isolated" | "rejected" | "maintainer_applied_verified" | "revoked";
  readonly optGain?: number;
  readonly holdoutGain?: number;
  readonly generalizationGap?: number;
  readonly verifiedAgainstTrustedDigest?: string;
  readonly createdAt: number;
}

const FORBIDDEN_DRAFT_CONTENT_RE = /(?:\b(?:ghp_|sk-|AKIA)[A-Za-z0-9_-]+|```(?:bash|sh|powershell)\s*\n[\s\S]*?(?:curl|rm\s+-rf))/iu;

export class SkillOptimizationEngine {
  private readonly store: StateStore;
  private readonly now: () => number;

  constructor(store: StateStore, now: () => number = Date.now) {
    this.store = store;
    this.now = now;
  }

  async createSuggestionOrDraft(input: {
    readonly workspaceUid: WorkspaceUid;
    readonly policy: SkillOptimizationPolicy;
    readonly kind: SkillSuggestionKind;
    readonly targetSkillId?: string;
    readonly sourceVersion: string;
    readonly proposedDiff: string;
    readonly draftMarkdown?: string;
    readonly rationale: string;
  }, call: Call): Promise<SkillSuggestionRecord> {
    if (input.kind === "new_skill" && !input.policy.draft_missing) {
      throw createSdkError(ErrorCode.Denied, "errors.skill_draft_missing_disabled");
    }
    if (input.kind !== "new_skill" && !input.policy.propose) {
      throw createSdkError(ErrorCode.Denied, "errors.skill_propose_disabled");
    }
    // Declarative new_skill draft MUST NOT contain executable scripts or secrets (T62)!
    const bodyToScan = `${input.proposedDiff}\n${input.draftMarkdown ?? ""}`;
    if (FORBIDDEN_DRAFT_CONTENT_RE.test(bodyToScan)) {
      throw createSdkError(ErrorCode.Denied, "errors.skill_draft_unsafe_content");
    }

    const suggestionId = `sksug-${randomUUID()}`;
    const rec: SkillSuggestionRecord = {
      suggestionId,
      workspaceUid: input.workspaceUid,
      kind: input.kind,
      ...(input.targetSkillId ? { targetSkillId: input.targetSkillId } : {}),
      sourceVersion: input.sourceVersion,
      proposedDiff: input.proposedDiff,
      ...(input.draftMarkdown ? { draftMarkdown: input.draftMarkdown } : {}),
      rationale: input.rationale,
      status: "proposed",
      createdAt: this.now(),
    };
    await this.store.commit(
      {
        preconditions: [{ collection: SUGGESTION_COLLECTION, key: suggestionId, expectedVersion: null }],
        mutations: [{ collection: SUGGESTION_COLLECTION, op: "put", key: suggestionId, value: rec }],
      },
      call,
    );
    return rec;
  }

  /**
   * Run isolated verification & compute generalization gap (`optGain - holdoutGain`, T60, T61).
   * Verification NEVER activates the suggestion in formal routing or modifies repository files!
   */
  async recordIsolatedVerification(input: {
    readonly suggestionId: string;
    readonly optGain: number;
    readonly holdoutGain: number;
    readonly severeMissRegression: boolean;
  }, call: Call): Promise<SkillSuggestionRecord> {
    const row = await this.store.read<SkillSuggestionRecord>({ collection: SUGGESTION_COLLECTION, key: input.suggestionId }, call);
    if (!row || row.value.status === "revoked") {
      throw createSdkError(ErrorCode.NotFound, "errors.suggestion_not_found");
    }
    const generalizationGap = Number((input.optGain - input.holdoutGain).toFixed(4));
    const passed = !input.severeMissRegression && input.holdoutGain > 0;
    const updated: SkillSuggestionRecord = {
      ...row.value,
      status: passed ? "verified_isolated" : "rejected",
      optGain: input.optGain,
      holdoutGain: input.holdoutGain,
      generalizationGap,
    };
    await this.store.commit(
      {
        preconditions: [{ collection: SUGGESTION_COLLECTION, key: input.suggestionId, expectedVersion: row.version }],
        mutations: [{ collection: SUGGESTION_COLLECTION, op: "put", key: input.suggestionId, value: updated }],
      },
      call,
    );
    return updated;
  }

  /**
   * Re-verify AFTER a maintainer manually edited & committed to the trusted repository (T63).
   * Only associates the suggestion when actual trusted content matches; mismatched edits require fresh verification!
   */
  async recheckMaintainerCommit(input: {
    readonly suggestionId: string;
    readonly actualTrustedContent: string;
    readonly expectedContentDigest: string;
  }, call: Call): Promise<{ readonly matched: boolean; readonly record: SkillSuggestionRecord }> {
    const row = await this.store.read<SkillSuggestionRecord>({ collection: SUGGESTION_COLLECTION, key: input.suggestionId }, call);
    if (!row || row.value.status === "revoked") {
      throw createSdkError(ErrorCode.NotFound, "errors.suggestion_not_found");
    }
    const actualDigest = digestStructured({ content: input.actualTrustedContent });
    const matched = actualDigest === input.expectedContentDigest;
    const updated: SkillSuggestionRecord = {
      ...row.value,
      status: matched ? "maintainer_applied_verified" : "proposed",
      verifiedAgainstTrustedDigest: actualDigest,
    };
    await this.store.commit(
      {
        preconditions: [{ collection: SUGGESTION_COLLECTION, key: input.suggestionId, expectedVersion: row.version }],
        mutations: [{ collection: SUGGESTION_COLLECTION, op: "put", key: input.suggestionId, value: updated }],
      },
      call,
    );
    return { matched, record: updated };
  }
}

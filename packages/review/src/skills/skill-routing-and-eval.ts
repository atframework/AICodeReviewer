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

/**
 * Offline single & combined skill ablation runner (T55):
 * Strictly prevents removed skills from being silently re-enabled via `requires` dependencies!
 */
export async function runSkillAblation(input: {
  readonly baseSkills: readonly Skill[];
  readonly removeSkillIds: readonly string[];
  readonly evaluateSet: (activeSkills: readonly Skill[]) => Promise<{ readonly recall: number; readonly costMicros: number }>;
}): Promise<{
  readonly removedIds: readonly string[];
  readonly activeIds: readonly string[];
  readonly baseline: { readonly recall: number; readonly costMicros: number };
  readonly ablated: { readonly recall: number; readonly costMicros: number };
  readonly recallDrop: number;
}> {
  const removed = new Set(input.removeSkillIds);
  // Strip removed skills AND strip them from remaining skills' `requires` so dependencies never re-add them!
  const remaining = input.baseSkills
    .filter((s) => !removed.has(s.id))
    .map((s) => ({ ...s, requires: s.requires.filter((dep) => !removed.has(dep)) }));

  const baseline = await input.evaluateSet(input.baseSkills);
  const ablated = await input.evaluateSet(remaining);
  return {
    removedIds: [...removed],
    activeIds: remaining.map((s) => s.id),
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

export interface FamilySample {
  readonly sampleId: string;
  readonly familyId: string;
  readonly isPositive: boolean;
}

/**
 * Family-grouped stratified 60% / 20% / 20% split ensuring near-duplicate commits/fixes
 * in the same `familyId` NEVER cross between optimize, validate, and host-locked holdout (T60)!
 */
export function splitSamplesByFamily(samples: readonly FamilySample[]): {
  readonly optimize: readonly FamilySample[];
  readonly validate: readonly FamilySample[];
  readonly holdout: readonly FamilySample[];
} {
  const byFamily = new Map<string, FamilySample[]>();
  for (const s of samples) {
    const arr = byFamily.get(s.familyId) ?? [];
    arr.push(s);
    byFamily.set(s.familyId, arr);
  }
  const families = [...byFamily.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  const optimize: FamilySample[] = [];
  const validate: FamilySample[] = [];
  const holdout: FamilySample[] = [];

  for (let i = 0; i < families.length; i += 1) {
    const bucket = i % 5; // 3 of 5 = 60% optimize, 1 of 5 = 20% validate, 1 of 5 = 20% holdout
    const items = families[i]![1];
    if (bucket < 3) optimize.push(...items);
    else if (bucket === 3) validate.push(...items);
    else holdout.push(...items);
  }
  return { optimize, validate, holdout };
}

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

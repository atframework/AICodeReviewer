import { randomUUID } from "node:crypto";

import {
  createSdkError,
  digestStructured,
  ErrorCode,
  type Call,
  type Limit,
} from "@aicr/plugin-sdk";
import type { Checkpoint } from "@aicr/plugin-sdk/agent";
import type {
  CandidateLeaf,
  Compactor,
  Cut,
  PrefixDiff,
  PrefixPlan,
  PrefixPolicy,
  Segment,
  SegmentPlan,
  ToolPresenter,
  VisibleResult,
} from "@aicr/plugin-sdk/context";
import type { CacheUsage } from "@aicr/plugin-sdk/contracts/model";

export interface ContextBudgetInput {
  /** Model total context window W. */
  readonly contextWindow: number;
  /** Optional provider-specific max input tokens M (defaults to W). */
  readonly maxInputTokens?: number;
  /** Reserved output tokens R (including reasoning tokens counted against output). */
  readonly reserveOutputTokens: number;
  /** Tokenizer safety margin S. */
  readonly safetyTokens: number;
  /** Planning margin for next tool batch F. */
  readonly toolReserveTokens: number;
  /** Configured trigger_tokens (default 1,048,576). */
  readonly triggerTokens?: number;
  /** Configured threshold_percent (default 75). */
  readonly thresholdPercent?: number;
  /** Configured target_ratio (default 0.75). */
  readonly targetRatio?: number;
}

export interface ContextBudget {
  /** Hard input limit H = min(M, W - R) - S. */
  readonly hardLimit: number;
  /** Active compaction trigger T = max(1, min(trigger_tokens, floor(W * pct / 100), H)). */
  readonly triggerThreshold: number;
  /** Planning target cap Q = min(T - 1, H - F). */
  readonly planningCap: number;
  /** Post-compaction target = min(Q, floor(T * target_ratio)). */
  readonly targetTokens: number;
}

/**
 * Exact context budget formulas (docs/design/plugin-platform/context-execution.md §预算和触发条件, T13-T15).
 */
export function computeContextBudget(input: ContextBudgetInput): ContextBudget {
  const W = input.contextWindow;
  const M = input.maxInputTokens ?? W;
  const R = input.reserveOutputTokens;
  const S = input.safetyTokens;
  const F = input.toolReserveTokens;
  const triggerCfg = input.triggerTokens ?? 1_048_576;
  const pct = input.thresholdPercent ?? 75;
  const targetRatio = input.targetRatio ?? 0.75;

  const H = Math.min(M, W - R) - S;
  const T = Math.max(1, Math.min(triggerCfg, Math.floor((W * pct) / 100), Math.max(1, H)));
  const Q = Math.min(T - 1, H - F);
  const target = Q > 0 ? Math.min(Q, Math.floor(T * targetRatio)) : Math.max(1, Math.floor(H * targetRatio));

  return {
    hardLimit: H,
    triggerThreshold: T,
    planningCap: Q,
    targetTokens: target,
  };
}

/**
 * Exact Pi `reserveTokens` conversion so Pi's strict-greater-than `I > W - reserveTokens`
 * fires at `I >= T` while preserving output space R (context-execution.md §与 Pi 交接和恢复).
 */
export function computePiReserveTokens(contextWindow: number, triggerThreshold: number, reserveOutputTokens: number): number {
  return Math.max(1, contextWindow - triggerThreshold + 1, reserveOutputTokens);
}

export interface ContextGateDecision {
  readonly action: "send" | "compact" | "switch_model_or_split" | "overflow_denied";
  readonly inputTokens: number;
  readonly budget: ContextBudget;
  readonly reasonCode: string;
}

/**
 * Evaluate exact T-1 / T / T+1 and H / H+1 boundaries (T13, T14, T15).
 */
export function evaluateContextGate(input: {
  readonly inputTokens: number;
  readonly budget: ContextBudget;
  readonly autoCompact: boolean;
  readonly alreadyFailedFingerprint?: boolean;
}): ContextGateDecision {
  const { inputTokens, budget, autoCompact, alreadyFailedFingerprint } = input;
  if (budget.hardLimit <= 0) {
    return { action: "switch_model_or_split", inputTokens, budget, reasonCode: "non_positive_hard_limit" };
  }
  if (inputTokens > budget.hardLimit) {
    if (autoCompact && !alreadyFailedFingerprint) {
      return { action: "compact", inputTokens, budget, reasonCode: "exceeds_hard_limit" };
    }
    return { action: "switch_model_or_split", inputTokens, budget, reasonCode: "hard_limit_exceeded_auto_off" };
  }
  if (autoCompact && !alreadyFailedFingerprint && inputTokens >= budget.triggerThreshold) {
    return { action: "compact", inputTokens, budget, reasonCode: "reached_trigger_threshold" };
  }
  return { action: "send", inputTokens, budget, reasonCode: "within_limits" };
}

export interface ToolBatchItemSpec {
  readonly toolCallId: string;
  readonly minStatusTokens: number;
  readonly maxItemTokens: number;
  readonly weight?: number;
  readonly actualTokens?: number;
}

/**
 * Deterministic fair-share tool batch budget allocation with minimum-status lock
 * and unused-token redistribution in call order (context-execution.md §工具输出如何进入模型, T13).
 */
export function allocateToolBatchBudgets(input: {
  readonly availableTokens: number;
  readonly items: readonly ToolBatchItemSpec[];
}): ReadonlyMap<string, number> {
  const result = new Map<string, number>();
  if (input.items.length === 0) return result;

  const minSum = input.items.reduce((acc, it) => acc + it.minStatusTokens, 0);
  if (minSum > input.availableTokens) {
    throw createSdkError(ErrorCode.ContextOverflow, "errors.tool_batch_min_status_overflow", {
      args: { required: minSum, available: input.availableTokens },
    });
  }

  // Phase 1: lock minStatusTokens and distribute remainder proportionally by weight
  let remaining = input.availableTokens - minSum;
  const totalWeight = input.items.reduce((acc, it) => acc + (it.weight ?? 1), 0);
  const initialAlloc = input.items.map((it) => {
    const share = Math.floor((remaining * (it.weight ?? 1)) / totalWeight);
    return Math.min(it.maxItemTokens, it.minStatusTokens + share);
  });

  // Distribute integer rounding remainder stably in call order
  let allocatedTotal = initialAlloc.reduce((a, b) => a + b, 0);
  let leftover = input.availableTokens - allocatedTotal;
  for (let i = 0; i < input.items.length && leftover > 0; i += 1) {
    const cap = input.items[i]!.maxItemTokens;
    if (initialAlloc[i]! < cap) {
      const add = Math.min(leftover, cap - initialAlloc[i]!);
      initialAlloc[i]! += add;
      leftover -= add;
    }
  }

  // Phase 2: if actualTokens are known after batch completion, redistribute unused quota stably!
  const hasActuals = input.items.every((it) => it.actualTokens !== undefined);
  if (!hasActuals) {
    for (let i = 0; i < input.items.length; i += 1) {
      result.set(input.items[i]!.toolCallId, initialAlloc[i]!);
    }
    return result;
  }

  const finalAlloc = input.items.map((it, i) => Math.min(initialAlloc[i]!, Math.max(it.minStatusTokens, it.actualTokens!)));
  allocatedTotal = finalAlloc.reduce((a, b) => a + b, 0);
  remaining = input.availableTokens - allocatedTotal;

  for (let i = 0; i < input.items.length && remaining > 0; i += 1) {
    const it = input.items[i]!;
    const wanted = Math.min(it.maxItemTokens, it.actualTokens!);
    if (finalAlloc[i]! < wanted) {
      const add = Math.min(remaining, wanted - finalAlloc[i]!);
      finalAlloc[i]! += add;
      remaining -= add;
    }
  }

  for (let i = 0; i < input.items.length; i += 1) {
    result.set(input.items[i]!.toolCallId, finalAlloc[i]!);
  }
  return result;
}

/**
 * Single overflow recovery ledger per logical request (context-execution.md, T15).
 */
export class OverflowRecoveryTracker {
  private readonly counts = new Map<string, number>();
  private readonly maxPerLogicalRequest: number;

  constructor(maxPerLogicalRequest = 1) {
    this.maxPerLogicalRequest = maxPerLogicalRequest;
  }

  tryConsume(logicalRequestId: string, tokensBefore: number, tokensAfter: number): boolean {
    if (tokensAfter >= tokensBefore) {
      // Must strictly shrink input before consuming an overflow recovery!
      return false;
    }
    const used = this.counts.get(logicalRequestId) ?? 0;
    if (used >= this.maxPerLogicalRequest) {
      return false;
    }
    this.counts.set(logicalRequestId, used + 1);
    return true;
  }

  usedCount(logicalRequestId: string): number {
    return this.counts.get(logicalRequestId) ?? 0;
  }
}

/**
 * Validate provider cache usage invariants (context-cache.md §管理与测量, T08).
 * Flags anomalies (`read + write > inputTotal`, negative counts, or missing usage)
 * so they are excluded from cache ratio denominators instead of zero-filled!
 */
export function validateCacheUsage(usage: CacheUsage | undefined): {
  readonly validForRatio: boolean;
  readonly anomalyReason?: string;
  readonly ordinaryInputTokens?: number;
} {
  if (!usage || usage.usageMissing || usage.inputTokens === undefined) {
    return { validForRatio: false, anomalyReason: "usage_missing" };
  }
  const read = usage.cacheReadTokens ?? 0;
  const write = usage.cacheWriteTokens ?? 0;
  if (usage.inputTokens < 0 || read < 0 || write < 0 || (usage.outputTokens ?? 0) < 0) {
    return { validForRatio: false, anomalyReason: "negative_token_count" };
  }
  if (read + write > usage.inputTokens) {
    return { validForRatio: false, anomalyReason: "cache_exceeds_input_total" };
  }
  return {
    validForRatio: usage.cacheReadTokens !== undefined,
    ordinaryInputTokens: usage.inputTokens - read - write,
  };
}

/**
 * Deduplicate identical read-only tool outputs while preserving first copy and
 * keeping tool-call pairing intact (context-execution.md Level 1).
 */
export function deduplicateReadOnlySegments(segments: readonly Segment[]): readonly Segment[] {
  const seenByDigest = new Map<string, string>();
  return segments.map((seg) => {
    if (seg.trust !== "tool_output" || seg.required || seg.tokens <= 64) {
      return seg;
    }
    const firstId = seenByDigest.get(seg.digest);
    if (!firstId) {
      seenByDigest.set(seg.digest, seg.id);
      return seg;
    }
    return {
      ...seg,
      tokens: Math.min(seg.tokens, 24),
      bodyRef: `dedup-ref:${firstId}`,
    };
  });
}

/**
 * Bounded PrefixPolicy computing stable-prefix layout and exact first-diverging-segment
 * diagnostics for prompt caching analysis (context-cache.md, T08).
 */
export function createPrefixPolicy(): PrefixPolicy {
  return {
    async plan(plan: SegmentPlan): Promise<PrefixPlan> {
      const stable: Segment[] = [];
      const dynamic: Segment[] = [];
      for (const seg of plan.segments) {
        if (seg.trust === "platform" || seg.trust === "workspace" || seg.trust === "trusted_source") {
          stable.push(seg);
        } else {
          dynamic.push(seg);
        }
      }
      const stableIds = stable.map((s) => `${s.id}@${s.digest.slice(0, 12)}`);
      const dynamicIds = dynamic.map((s) => `${s.id}@${s.digest.slice(0, 12)}`);
      return {
        stablePrefixIds: stableIds,
        dynamicSuffixIds: dynamicIds,
        prefixDigest: digestStructured(stableIds),
      };
    },

    async explain(previous: PrefixPlan, current: PrefixPlan): Promise<PrefixDiff> {
      const prevAll = [...previous.stablePrefixIds, ...previous.dynamicSuffixIds];
      const currAll = [...current.stablePrefixIds, ...current.dynamicSuffixIds];
      const minLen = Math.min(prevAll.length, currAll.length);
      for (let i = 0; i < minLen; i += 1) {
        if (prevAll[i] !== currAll[i]) {
          const segId = currAll[i]!.split("@")[0]!;
          const reasonCode =
            i < previous.stablePrefixIds.length ? "stable_prefix_changed" : "dynamic_suffix_changed";
          return {
            matchedSegments: i,
            firstDiffIndex: i,
            firstDiffSegmentId: segId,
            reasonCode,
          };
        }
      }
      if (prevAll.length !== currAll.length) {
        const idx = minLen;
        const nextSeg = (currAll[idx] ?? prevAll[idx] ?? "tail").split("@")[0]!;
        return {
          matchedSegments: minLen,
          firstDiffIndex: idx,
          firstDiffSegmentId: nextSeg,
          reasonCode: currAll.length > prevAll.length ? "suffix_appended" : "history_compacted_or_truncated",
        };
      }
      return { matchedSegments: prevAll.length, firstDiffIndex: null, reasonCode: "exact_match" };
    },
  };
}

/**
 * Paginated ToolPresenter storing full tool receipts and presenting deterministic bounded views.
 */
export function createToolPresenter(artifactStore: Map<string, string>): ToolPresenter {
  return {
    async present(input): Promise<VisibleResult> {
      const full = artifactStore.get(input.receiptRef) ?? "";
      const digest = digestStructured({ ref: input.receiptRef, full });
      const maxChars = Math.max(64, input.limit * 4);
      if (full.length <= maxChars) {
        return {
          complete: true,
          text: full,
          artifactRef: input.receiptRef,
          digest,
          omittedBytes: 0,
          status: "ok",
        };
      }
      const head = full.slice(0, maxChars);
      return {
        complete: false,
        text: head,
        artifactRef: input.receiptRef,
        digest,
        cursor: String(maxChars),
        omittedBytes: Buffer.byteLength(full.slice(maxChars), "utf8"),
        status: "truncated",
      };
    },

    async read(input): Promise<VisibleResult> {
      const full = artifactStore.get(input.artifactRef);
      if (full === undefined) {
        throw createSdkError(ErrorCode.NotFound, "errors.artifact_not_found", { args: { ref: input.artifactRef } });
      }
      const actualDigest = digestStructured({ ref: input.artifactRef, full });
      if (actualDigest !== input.digest) {
        throw createSdkError(ErrorCode.Conflict, "errors.artifact_digest_mismatch");
      }
      const start = input.cursor ? Number.parseInt(input.cursor, 10) : 0;
      const maxChars = Math.max(64, input.limit * 4);
      const slice = full.slice(start, start + maxChars);
      const nextOffset = start + slice.length;
      const complete = nextOffset >= full.length;
      return {
        complete,
        text: slice,
        artifactRef: input.artifactRef,
        digest: actualDigest,
        ...(complete ? {} : { cursor: String(nextOffset) }),
        omittedBytes: complete ? 0 : Buffer.byteLength(full.slice(nextOffset), "utf8"),
        status: complete ? "ok" : "truncated",
      };
    },
  };
}

/**
 * Validating Compactor ensuring:
 * - Protected (required) segments and active tool pairs are NEVER dropped.
 * - Empty summary or non-shrinking compaction (`tokensAfter >= tokensBefore`) is REJECTED (T14)!
 */
export function createValidatingCompactor(options: {
  readonly summarize: (segmentsToCompact: readonly Segment[], limit: Limit, call: Call) => Promise<{ readonly summaryText: string; readonly summaryTokens: number }>;
  readonly getPlanForLeaf: (leaf: string) => SegmentPlan | undefined;
}): Compactor {
  return {
    async propose(plan: SegmentPlan): Promise<Cut | null> {
      const compactable = plan.segments.filter((s) => !s.required);
      if (compactable.length < 2) return null;
      // Keep the most recent non-required segment intact; compact earlier prefix
      const toCompact = compactable.slice(0, compactable.length - 1);
      const firstKept = compactable[compactable.length - 1]!;
      const protectedIds = plan.segments.filter((s) => s.required).map((s) => s.id);
      const preservedPairIds = [...new Set(plan.segments.filter((s) => s.pairId).map((s) => s.pairId!))];
      return {
        fromSegmentId: toCompact[0]!.id,
        toSegmentId: toCompact[toCompact.length - 1]!.id,
        firstKeptSegmentId: firstKept.id,
        protectedIds,
        preservedPairIds,
        targetTokens: plan.target,
      };
    },

    async compact(input, call): Promise<CandidateLeaf> {
      const plan = options.getPlanForLeaf(input.expectedLeaf);
      if (!plan) {
        throw createSdkError(ErrorCode.NotFound, "errors.compaction_leaf_not_found", { args: { leaf: input.expectedLeaf } });
      }
      const startIdx = plan.segments.findIndex((s) => s.id === input.cut.fromSegmentId);
      const endIdx = plan.segments.findIndex((s) => s.id === input.cut.toSegmentId);
      if (startIdx < 0 || endIdx < startIdx) {
        throw createSdkError(ErrorCode.InvalidContract, "errors.compaction_invalid_cut");
      }
      const targetSlice = plan.segments.slice(startIdx, endIdx + 1).filter((s) => !s.required);
      const tokensBefore = targetSlice.reduce((sum, s) => sum + s.tokens, 0);

      const { summaryText, summaryTokens } = await options.summarize(targetSlice, input.limit, call);
      if (!summaryText.trim()) {
        throw createSdkError(ErrorCode.InvalidContract, "errors.compaction_empty_summary");
      }
      // Reject zero-gain or expanding compaction (T14)!
      if (summaryTokens >= tokensBefore) {
        throw createSdkError(ErrorCode.Conflict, "errors.compaction_no_net_reduction", {
          args: { tokensBefore, tokensAfter: summaryTokens },
        });
      }

      const keptSegments = plan.segments.filter((s) => s.required || !targetSlice.some((t) => t.id === s.id));
      const summarySegment: Segment = {
        id: `summary-${randomUUID().slice(0, 8)}`,
        owner: "aicr.compactor",
        digest: digestStructured({ summaryText, parentLeaf: input.expectedLeaf }),
        role: "system",
        bodyRef: `summary-body:${randomUUID()}`,
        tokens: summaryTokens,
        required: false,
        trust: "workspace",
        sourceRefs: targetSlice.flatMap((s) => s.sourceRefs),
      };
      const totalTokens = keptSegments.reduce((sum, s) => sum + s.tokens, 0) + summaryTokens;
      if (totalTokens > plan.hardLimit) {
        throw createSdkError(ErrorCode.ContextOverflow, "errors.compaction_still_exceeds_hard_limit", {
          args: { totalTokens, hardLimit: plan.hardLimit },
        });
      }

      const leaf = `leaf-${randomUUID().slice(0, 12)}`;
      return {
        leaf,
        parentLeaf: input.expectedLeaf,
        summarySegment,
        keptSegmentIds: keptSegments.map((s) => s.id),
        totalTokens,
        digest: digestStructured({ leaf, parentLeaf: input.expectedLeaf, summaryDigest: summarySegment.digest }),
      };
    },

    async restore(checkpoint: Checkpoint): Promise<SegmentPlan> {
      const plan = options.getPlanForLeaf(checkpoint.leaf);
      if (!plan) {
        throw createSdkError(ErrorCode.NotFound, "errors.checkpoint_leaf_not_found", { args: { leaf: checkpoint.leaf } });
      }
      return plan;
    },
  };
}

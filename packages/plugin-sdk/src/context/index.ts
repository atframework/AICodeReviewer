import { z } from "zod";

import type { Checkpoint, Turn } from "../agent/index.js";
import type { Call, Limit, Page, Receipt } from "../schemas/index.js";

export const CONTEXT_SUMMARY_PURPOSE = "review_context_summary";
export const ContextBackend = {
  Pi: "@aicr/plugin-engine-pi",
  BillionContext: "@aicr/plugin-context-billion-context",
} as const;

const contextReserveSchema = z.strictObject({
  output_tokens: z.number().int().positive().default(4_096),
  safety_tokens: z.number().int().nonnegative().default(1_024),
  tool_tokens: z.number().int().nonnegative().default(2_048),
});
const contextCompactionSchema = z.strictObject({
  auto: z.boolean().default(true),
  trigger_tokens: z.number().int().positive().default(1_048_576),
  threshold_percent: z.number().positive().max(100).default(75),
  target_ratio: z.number().positive().max(1).default(0.75),
  max_summary_calls: z.number().int().positive().default(16),
});

const contextExecutionFields = z.strictObject({
  model_window_tokens: z.number().int().positive().optional(),
  max_input_tokens: z.number().int().positive().optional(),
  reserve: contextReserveSchema.default(() => contextReserveSchema.parse({})),
  compaction: contextCompactionSchema.default(() => contextCompactionSchema.parse({})),
});

export const contextExecutionConfigSchema = contextExecutionFields.refine(({ model_window_tokens: window, max_input_tokens: input, reserve }) =>
  Math.min(input ?? Infinity, (window ?? Infinity) - reserve.output_tokens) > reserve.safety_tokens,
{ message: "The model window must have space for input after output and safety reserves" });

export const contextExecutionOverridesSchema = z.strictObject({
  model_window_tokens: contextExecutionFields.shape.model_window_tokens.unwrap(),
  max_input_tokens: contextExecutionFields.shape.max_input_tokens.unwrap(),
  reserve: z.strictObject({
    output_tokens: contextReserveSchema.shape.output_tokens.unwrap(),
    safety_tokens: contextReserveSchema.shape.safety_tokens.unwrap(),
    tool_tokens: contextReserveSchema.shape.tool_tokens.unwrap(),
  }).partial(),
  compaction: z.strictObject({
    auto: contextCompactionSchema.shape.auto.unwrap(),
    trigger_tokens: contextCompactionSchema.shape.trigger_tokens.unwrap(),
    threshold_percent: contextCompactionSchema.shape.threshold_percent.unwrap(),
    target_ratio: contextCompactionSchema.shape.target_ratio.unwrap(),
    max_summary_calls: contextCompactionSchema.shape.max_summary_calls.unwrap(),
  }).partial(),
}).partial();

export type ContextExecutionConfig = z.infer<typeof contextExecutionConfigSchema>;
export const DEFAULT_CONTEXT_EXECUTION_CONFIG = contextExecutionConfigSchema.parse({});

export const contextStageSchema = z.enum(["filter", "rank", "pack"]);
export type ContextStage = z.infer<typeof contextStageSchema>;

export const segmentSchema = z.object({
  id: z.string().min(1),
  owner: z.string().min(1),
  digest: z.string().min(1),
  role: z.string().min(1),
  bodyRef: z.string().min(1),
  tokens: z.number().int().nonnegative(),
  required: z.boolean(),
  trust: z.enum(["platform", "workspace", "trusted_source", "untrusted_code", "tool_output", "external"]),
  pairId: z.string().min(1).optional(),
  sourceRefs: z.array(z.string().min(1)),
  expiresAt: z.number().int().nonnegative().optional(),
}).strict();

export type Segment = z.infer<typeof segmentSchema>;

export interface SegmentPlan {
  readonly leaf: string;
  readonly digest: string;
  readonly segments: readonly Segment[];
  readonly hardLimit: number;
  readonly target: number;
}

export const segmentPatchSchema = z.object({
  op: z.enum(["add", "replace", "drop", "move"]),
  expectedDigest: z.string().min(1),
  segmentId: z.string().min(1),
  value: segmentSchema.optional(),
  beforeId: z.string().min(1).optional(),
}).strict();

export type SegmentPatch = z.infer<typeof segmentPatchSchema>;

export interface VisibleResult {
  readonly complete: boolean;
  readonly text: string;
  readonly artifactRef: string;
  readonly digest: string;
  readonly cursor?: string;
  readonly omittedBytes: number;
  readonly status: "ok" | "truncated" | "error";
}

export interface Cut {
  readonly fromSegmentId: string;
  readonly toSegmentId: string;
  readonly firstKeptSegmentId: string;
  readonly protectedIds: readonly string[];
  readonly preservedPairIds: readonly string[];
  readonly targetTokens: number;
}

export interface CandidateLeaf {
  readonly leaf: string;
  readonly parentLeaf: string;
  readonly summarySegment: Segment;
  readonly keptSegmentIds: readonly string[];
  readonly totalTokens: number;
  readonly digest: string;
}

export interface LeafRef {
  readonly branch: string;
  readonly leaf: string;
  readonly digest: string;
}

export interface PrefixPlan {
  readonly stablePrefixIds: readonly string[];
  readonly dynamicSuffixIds: readonly string[];
  readonly prefixDigest: string;
}

export interface PrefixDiff {
  readonly matchedSegments: number;
  readonly firstDiffIndex: number | null;
  readonly firstDiffSegmentId?: string;
  readonly reasonCode?: string;
}

export interface ContextContributor {
  collect(turn: Turn, call: Call): Promise<readonly Segment[]>;
}

export interface ContextPolicy {
  transform(input: { readonly stage: ContextStage; readonly plan: SegmentPlan }, call: Call): Promise<readonly SegmentPatch[]>;
}

export interface ToolPresenter {
  present(input: { readonly receiptRef: string; readonly limit: number; readonly toolCallId: string }, call: Call): Promise<VisibleResult>;
  read(input: { readonly artifactRef: string; readonly digest: string; readonly cursor?: string; readonly limit: number }, call: Call): Promise<VisibleResult>;
}

export interface Compactor {
  propose(plan: SegmentPlan, call: Call): Promise<Cut | null>;
  compact(input: { readonly cut: Cut; readonly expectedLeaf: string; readonly limit: Limit }, call: Call): Promise<CandidateLeaf>;
  restore(checkpoint: Checkpoint, call: Call): Promise<SegmentPlan>;
}

export interface SessionMemory {
  append(input: { readonly leaf: string; readonly entryRefs: readonly string[] }, call: Call): Promise<LeafRef>;
  recall(input: { readonly leaf: string; readonly query: string; readonly cursor?: string }, call: Call): Promise<Page<Segment>>;
  fork(input: { readonly leaf: string; readonly scopeRef: string }, call: Call): Promise<LeafRef>;
  expire(input: { readonly branch: string; readonly cutoff: number }, call: Call): Promise<Receipt>;
}

export interface PrefixPolicy {
  plan(plan: SegmentPlan, call: Call): Promise<PrefixPlan>;
  explain(previous: PrefixPlan, current: PrefixPlan, call: Call): Promise<PrefixDiff>;
}

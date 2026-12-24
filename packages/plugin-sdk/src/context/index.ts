import { z } from "zod";

import type { Checkpoint, Turn } from "../agent/index.js";
import type { Call, Limit, Page, Receipt } from "../schemas/index.js";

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

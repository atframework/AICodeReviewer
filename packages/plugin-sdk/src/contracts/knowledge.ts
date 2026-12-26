import { z } from "zod";

import { mergeLayeredFields, type BodyRef, type Call, type Change, type LayeredConfigResolution, type Limit, type Page, type Receipt, type Ref } from "../schemas/index.js";

// ---------------------------------------------------------------------------
// Unmerged Knowledge Config (docs/design/plugin-platform/knowledge.md)
// ---------------------------------------------------------------------------

export const unmergedKnowledgeConfigSchema = z.object({
  enabled: z.boolean().default(true),
  same_repo_pr_reuse: z.boolean().default(true),
  fork_pr_scope: z.enum(["run_only", "change"]).default("run_only"),
  shelved_cl_reuse: z.boolean().default(true),
  ttl_days: z.number().int().min(0).max(30).default(7),
}).strict();

export type UnmergedKnowledgeConfig = z.infer<typeof unmergedKnowledgeConfigSchema>;
export const DEFAULT_UNMERGED_KNOWLEDGE_CONFIG: UnmergedKnowledgeConfig = unmergedKnowledgeConfigSchema.parse({});
/** @deprecated Agreement evidence uses per-request model capacity. */
export const MAX_AGREEMENT_EVIDENCE_BYTES = 64 * 1024;

export function mergeUnmergedKnowledgeConfig(layers: {
  readonly deployment?: Partial<UnmergedKnowledgeConfig>;
  readonly workspaceDefaults?: Partial<UnmergedKnowledgeConfig>;
  readonly workspaceInstance?: Partial<UnmergedKnowledgeConfig>;
}): LayeredConfigResolution<UnmergedKnowledgeConfig> {
  const merged = mergeLayeredFields(DEFAULT_UNMERGED_KNOWLEDGE_CONFIG, layers);
  return {
    effective: unmergedKnowledgeConfigSchema.parse(merged.effective),
    sources: merged.sources,
  };
}

// ---------------------------------------------------------------------------
// Knowledge Ports (docs/design/plugin-platform/ports.md)
// ---------------------------------------------------------------------------

export interface KnowledgeSnapshot {
  readonly snapshotId: string;
  readonly scope: string;
  readonly version: number;
  readonly revision: string;
  readonly purpose: "formal" | "temporary";
  readonly changeIdentity?: string;
}

export interface KnowledgeEntry {
  readonly id: string;
  readonly scope: string;
  readonly version: number;
  readonly title: string;
  readonly fact: string;
  readonly citations: readonly Ref[];
  readonly applicablePaths?: readonly string[];
  readonly conditions?: readonly string[];
  readonly status: "active" | "superseded" | "tombstoned";
  readonly createdAt: number;
  readonly purpose: "formal" | "temporary";
}

export interface KnowledgeSource {
  enumerateChanges(cursor: string | undefined, call: Call): Promise<Page<{ readonly changeId: string; readonly ref: Ref }>>;
  read(ref: Ref, call: Call): Promise<BodyRef>;
  verify(ref: Ref, call: Call): Promise<{ readonly valid: boolean; readonly reasonCode?: string }>;
  revoke(ref: Ref, call: Call): Promise<Receipt>;
}

export interface KnowledgeStore {
  snapshot(scope: string, call: Call): Promise<KnowledgeSnapshot>;
  readLatest(input: { readonly scope: string; readonly id: string }, call: Call): Promise<KnowledgeEntry | null>;
  readVersion(input: { readonly scope: string; readonly id: string; readonly version: number }, call: Call): Promise<KnowledgeEntry | null>;
  history(input: { readonly scope: string; readonly id: string; readonly cursor?: string }, call: Call): Promise<Page<KnowledgeEntry>>;
  commit(change: Change<KnowledgeEntry>, call: Call): Promise<{ readonly head: number; readonly receipt: Receipt }>;
  restore(change: Change<{ readonly scope: string; readonly id: string; readonly targetVersion: number }>, call: Call): Promise<{ readonly head: number; readonly receipt: Receipt }>;
  tombstone(change: Change<{ readonly scope: string; readonly id: string; readonly reasonCode: string }>, call: Call): Promise<{ readonly head: number; readonly receipt: Receipt }>;
}

export interface IndexWatermark {
  readonly indexId: string;
  readonly offset: number;
  readonly lag: number;
  readonly syncedRevision: string;
}

export interface KnowledgeIndexer {
  applyDelta(changeSet: readonly Change<KnowledgeEntry>[], call: Call): Promise<{ readonly offset: number }>;
  checkpoint(indexId: string, call: Call): Promise<IndexWatermark>;
  lag(indexId: string, call: Call): Promise<IndexWatermark>;
  rebuild(indexId: string, call: Call): Promise<Receipt>;
  compact(indexId: string, call: Call): Promise<Receipt>;
  drop(indexId: string, call: Call): Promise<Receipt>;
}

export interface RetrieverCaps {
  readonly backendId: string;
  readonly relationTypes: readonly string[];
  readonly supportsExactProbe: boolean;
  readonly supportsEnumerate: boolean;
  readonly readOnly: boolean;
}

export interface KnowledgeEvidence {
  readonly entryId: string;
  readonly scope?: string;
  readonly backendId: string;
  readonly version: number;
  readonly score: number;
  readonly text: string;
  readonly citations: readonly Ref[];
  readonly relationType: string;
}

export interface KnowledgeRetrievalParameters {
  readonly topK: number;
  readonly rrfK: number;
  readonly memberWeights: Readonly<Record<string, number>>;
  readonly packing?: "prefix" | "fit";
}

export interface KnowledgeStrategySelection {
  readonly scope: string;
  readonly authorization: string;
  readonly policyVersion: number;
  readonly stable: KnowledgeRetrievalParameters;
  readonly trial?: { readonly id: string; readonly assigned: boolean; readonly candidate: KnowledgeRetrievalParameters };
}

export interface KnowledgeStrategyUse {
  readonly policyVersion: number;
  readonly trialId?: string;
  readonly assignedCandidate: boolean;
  readonly used: "candidate" | "stable" | "fallback";
}

export interface Retriever {
  capabilities(call: Call): Promise<RetrieverCaps>;
  pin(input: { readonly scope: string; readonly revision: string }, call: Call): Promise<KnowledgeSnapshot>;
  search(input: { readonly query: string; readonly paths?: readonly string[]; readonly snapshot: KnowledgeSnapshot; readonly cursor?: string; readonly limit: Limit }, call: Call): Promise<Page<KnowledgeEvidence>>;
  expand(input: { readonly hit: KnowledgeEvidence; readonly limit: Limit }, call: Call): Promise<readonly KnowledgeEvidence[]>;
  hydrate(hit: KnowledgeEvidence, call: Call): Promise<readonly Ref[]>;
  cancel(queryId: string, call: Call): Promise<Receipt>;
}

export interface Inspection {
  probe(input: {
    readonly obligationId: string;
    readonly query: string;
    readonly snapshot: KnowledgeSnapshot;
    /** Backend-issued entry key. A free-text query cannot establish exact absence. */
    readonly exactEntryId?: string;
  }, call: Call): Promise<{
    readonly state: "present" | "missing" | "stale" | "inapplicable" | "denied" | "lagging" | "unknown";
    readonly entryIds: readonly string[];
    readonly reasonCode?: string;
  }>;
  enumerate?(input: { readonly snapshot: KnowledgeSnapshot; readonly cursor?: string }, call: Call): Promise<Page<{ readonly id: string; readonly version: number }>>;
}

export interface FusionPolicy {
  plan(input: { readonly query: string; readonly availableBackends: readonly RetrieverCaps[] }, call: Call): Promise<{ readonly members: readonly string[]; readonly shadowMembers: readonly string[] }>;
  filter(evidence: readonly KnowledgeEvidence[], call: Call): Promise<readonly KnowledgeEvidence[]>;
  dedupe(evidence: readonly KnowledgeEvidence[], call: Call): Promise<readonly KnowledgeEvidence[]>;
  rank(evidence: readonly KnowledgeEvidence[], call: Call): Promise<readonly KnowledgeEvidence[]>;
  pack(input: { readonly selections: readonly KnowledgeEvidence[]; readonly limit: Limit }, call: Call): Promise<readonly { readonly entryId: string; readonly backendId: string; readonly tokens: number; readonly text: string }[]>;
  explain(decisionId: string, call: Call): Promise<Readonly<Record<string, unknown>>>;
}

export interface Embedding {
  embed(input: { readonly textRefs: readonly BodyRef[]; readonly model: string }, call: Call): Promise<{ readonly vectorRefs: readonly string[]; readonly dimensions: number }>;
}

export interface Reranker {
  score(input: { readonly query: string; readonly hits: readonly KnowledgeEvidence[]; readonly model: string }, call: Call): Promise<{ readonly ordered: readonly KnowledgeEvidence[]; readonly usageRef?: string }>;
}

export interface KnowledgeObligation {
  readonly id: string;
  readonly question: string;
  readonly sourceRefs: readonly Ref[];
  readonly expectedFact?: string;
  readonly relationType: string;
}

export interface Extractor {
  extract(input: { readonly sourceRef: Ref; readonly kind: "delta" | "audit_unit" }, call: Call): Promise<readonly KnowledgeObligation[]>;
}

export interface JudgeDecision {
  readonly action: "add" | "update" | "keep" | "tombstone" | "defer";
  readonly targetEntryId?: string;
  readonly proposedEntry?: KnowledgeEntry;
  readonly reasonCode: string;
  readonly citations: readonly Ref[];
}

export interface Judge {
  evaluateDelta?(input: { readonly obligations: readonly KnowledgeObligation[]; readonly entries: readonly KnowledgeEntry[] }, call: Call): Promise<readonly JudgeDecision[]>;
  checkFreshness(input: { readonly obligations: readonly KnowledgeObligation[]; readonly entries: readonly KnowledgeEntry[] }, call: Call): Promise<readonly JudgeDecision[]>;
  findGaps(input: { readonly obligations: readonly KnowledgeObligation[]; readonly observations: readonly unknown[] }, call: Call): Promise<readonly JudgeDecision[]>;
  resolveConflict(input: { readonly existing: KnowledgeEntry; readonly candidate: KnowledgeEntry; readonly sources: readonly Ref[] }, call: Call): Promise<JudgeDecision>;
}

import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import {
  createSdkError,
  definePlugin,
  digestStructured,
  ErrorCode,
  Port,
  type ContributionId,
  type Page,
  type Receipt,
} from "@aicr/plugin-sdk";
import type { Checkpoint } from "@aicr/plugin-sdk/agent";
import type {
  CandidateLeaf,
  Compactor,
  Cut,
  LeafRef,
  Segment,
  SegmentPlan,
  SessionMemory,
} from "@aicr/plugin-sdk/context";

import { BillionContextTool } from "./recall.js";

export { prepareBillionContextCandidate, supportsBillionContextIsolation } from "./upstream.js";
export { BillionContextTool, createBillionContextRecallTools } from "./recall.js";

/**
 * Allowed tool surface for `billion-context` (context-execution.md §billion-context, T16).
 * Delegation (`delegate: false`) is ALWAYS enforced so AICR has only ONE subagent scheduler!
 */
export const BILLION_CONTEXT_ALLOWED_TOOLS = [
  BillionContextTool.Compress,
  BillionContextTool.Decompress,
  BillionContextTool.Search,
  BillionContextTool.Status,
] as const;

export interface BcpBlockV1 {
  readonly schemaVersion: 1;
  readonly blockId: string;
  readonly branch: string;
  readonly leaf: string;
  readonly summary: string;
  readonly originalTokens: number;
  readonly summaryTokens: number;
  readonly compressedEntries: readonly { readonly entryId: string; readonly content: string; readonly sourceRefs: readonly string[] }[];
  readonly digest: string;
  readonly createdAt: number;
}

export interface AcpSidecarFile {
  readonly schemaVersion: 1;
  readonly delegate: false;
  readonly allowedTools: readonly string[];
  readonly blocks: readonly BcpBlockV1[];
  readonly sidecarDigest: string;
}

export interface BillionContextConfig {
  readonly runPrivateDir: string;
  readonly delegate?: boolean;
  readonly declaredTools?: readonly string[];
  readonly resolveEntryText?: (ref: string) => { readonly text: string; readonly tokens: number; readonly sourceRefs: readonly string[] };
  readonly now?: () => number;
}

interface BranchState {
  readonly branch: string;
  readonly parentBranch?: string;
  readonly allowedScopes: ReadonlySet<string>;
  readonly entries: { readonly id: string; readonly ref: string; readonly text: string; readonly tokens: number; readonly sourceRefs: readonly string[]; readonly revoked?: boolean }[];
  readonly blockIds: string[];
  leaf: string;
  createdAt: number;
}

export interface BillionContextBundle {
  readonly memory: SessionMemory;
  readonly compactor: Compactor;
  /** Decompress a specific BCP block within the caller's branch after re-verifying permissions & revocation! */
  decompressBlock(input: { readonly branch: string; readonly blockId: string; readonly revokedSourceRefs?: ReadonlySet<string> }): BcpBlockV1;
  /** Revoke a sourceRef immediately across active branches and sidecar blocks (T16). */
  revokeSourceRef(sourceRef: string): number;
  /** Inspect sidecar config written for isolation auditing. */
  getAcpConfigPath(): string;
}

/**
 * Formal first-release `billion-context` session context plugin (`plugins/context/billion-context`).
 * Strictly implements ONLY `SessionMemory` + `Compactor` (NEVER `KnowledgeStore`, `Retriever`, or `Inspection`,
 * so it NEVER enters knowledge-base retrieval comparisons!).
 */
export function createBillionContextPlugin(config: BillionContextConfig): BillionContextBundle {
  // Enforce single-scheduler invariant at load time (T16): refuse activation if delegate !== false or extra tools appear!
  if (config.delegate === true) {
    throw createSdkError(ErrorCode.Denied, "errors.billion_context_delegate_forbidden");
  }
  const declaredTools = config.declaredTools ?? [...BILLION_CONTEXT_ALLOWED_TOOLS];
  const allowedSet = new Set<string>(BILLION_CONTEXT_ALLOWED_TOOLS);
  for (const t of declaredTools) {
    if (!allowedSet.has(t)) {
      throw createSdkError(ErrorCode.Denied, "errors.billion_context_unauthorized_tool", { args: { tool: t } });
    }
  }

  const rootDir = resolve(config.runPrivateDir);
  mkdirSync(rootDir, { recursive: true });
  const now = config.now ?? Date.now;
  const acpConfigPath = join(rootDir, "acp.json");
  const sidecarPath = join(rootDir, "session.acp.json");

  writeFileSync(
    acpConfigPath,
    JSON.stringify({ delegate: false, tools: [...BILLION_CONTEXT_ALLOWED_TOOLS] }, null, 2),
    "utf8",
  );

  const branches = new Map<string, BranchState>();
  const leafToBranch = new Map<string, string>();
  const blocksById = new Map<string, BcpBlockV1>();
  const revokedSources = new Set<string>();
  const savedPlansByLeaf = new Map<string, SegmentPlan>();
  let lastValidSidecar: AcpSidecarFile | null = null;

  function ensureBranch(branchId: string, leaf: string): BranchState {
    let br = branches.get(branchId);
    if (!br) {
      br = {
        branch: branchId,
        allowedScopes: new Set(["*"]),
        entries: [],
        blockIds: [],
        leaf,
        createdAt: now(),
      };
      branches.set(branchId, br);
    }
    leafToBranch.set(leaf, branchId);
    return br;
  }

  function persistSidecar(): void {
    const blocks = [...blocksById.values()];
    const sidecarDigest = digestStructured(blocks.map((b) => ({ id: b.blockId, digest: b.digest })));
    const payload: AcpSidecarFile = {
      schemaVersion: 1,
      delegate: false,
      allowedTools: [...BILLION_CONTEXT_ALLOWED_TOOLS],
      blocks,
      sidecarDigest,
    };
    writeFileSync(sidecarPath, JSON.stringify(payload, null, 2), "utf8");
    lastValidSidecar = payload;
  }

  function loadVerifiedSidecar(): AcpSidecarFile | null {
    if (!existsSync(sidecarPath)) return lastValidSidecar;
    try {
      const parsed = JSON.parse(readFileSync(sidecarPath, "utf8")) as AcpSidecarFile & { readonly schemaVersion?: number };
      // Unknown higher schemaVersion -> skip safely without overwriting, fallback to last valid checkpoint!
      if (parsed.schemaVersion !== undefined && parsed.schemaVersion !== 1) {
        return lastValidSidecar;
      }
      const recomputed = digestStructured((parsed.blocks ?? []).map((b) => ({ id: b.blockId, digest: b.digest })));
      if (parsed.sidecarDigest !== recomputed || parsed.delegate !== false) {
        return lastValidSidecar;
      }
      return parsed;
    } catch {
      return lastValidSidecar;
    }
  }

  function isEntryAuthorized(sourceRefs: readonly string[], extraRevoked?: ReadonlySet<string>): boolean {
    for (const ref of sourceRefs) {
      if (revokedSources.has(ref) || extraRevoked?.has(ref)) return false;
    }
    return true;
  }

  const memory: SessionMemory = {
    async append(input): Promise<LeafRef> {
      const branchId = leafToBranch.get(input.leaf) ?? "main";
      const br = ensureBranch(branchId, input.leaf);
      for (const ref of input.entryRefs) {
        const resolved = config.resolveEntryText?.(ref) ?? { text: ref, tokens: Math.max(1, Math.ceil(ref.length / 4)), sourceRefs: [ref] };
        br.entries.push({
          id: `ent-${br.entries.length + 1}`,
          ref,
          text: resolved.text,
          tokens: resolved.tokens,
          sourceRefs: resolved.sourceRefs,
        });
      }
      const nextLeaf = `bc-leaf-${branchId}-${br.entries.length}`;
      br.leaf = nextLeaf;
      leafToBranch.set(nextLeaf, branchId);
      const digest = digestStructured({ branchId, leaf: nextLeaf, count: br.entries.length });
      return { branch: branchId, leaf: nextLeaf, digest };
    },

    async recall(input): Promise<Page<Segment>> {
      const branchId = leafToBranch.get(input.leaf);
      if (!branchId) {
        return { items: [], snapshot: input.leaf, truncated: false };
      }
      const br = branches.get(branchId);
      if (!br) return { items: [], snapshot: input.leaf, truncated: false };

      const qTokens = input.query.toLowerCase().split(/\s+/u).filter((t) => t.length >= 2);
      const hits: Segment[] = [];

      // 1. Search ONLY this branch's authorized entries (strict branch isolation — never leaks sibling branches!)
      for (const e of br.entries) {
        if (e.revoked || !isEntryAuthorized(e.sourceRefs)) continue;
        if (qTokens.length === 0 || qTokens.some((qt) => e.text.toLowerCase().includes(qt))) {
          hits.push({
            id: e.id,
            owner: "aicr.context.billion-context",
            digest: digestStructured({ id: e.id, text: e.text }),
            role: "user",
            bodyRef: e.ref,
            tokens: e.tokens,
            required: false,
            trust: "untrusted_code",
            sourceRefs: [...e.sourceRefs],
          });
        }
      }

      // 2. Search verified sidecar BCP blocks owned by THIS branch only
      const sidecar = loadVerifiedSidecar();
      if (sidecar) {
        for (const blk of sidecar.blocks) {
          if (blk.branch !== branchId) continue;
          const blkRefs = blk.compressedEntries.flatMap((ce) => ce.sourceRefs);
          if (!isEntryAuthorized(blkRefs)) continue;
          if (qTokens.length === 0 || qTokens.some((qt) => blk.summary.toLowerCase().includes(qt))) {
            hits.push({
              id: blk.blockId,
              owner: "aicr.context.billion-context",
              digest: blk.digest,
              role: "system",
              bodyRef: `bcp:${blk.blockId}`,
              tokens: blk.summaryTokens,
              required: false,
              trust: "workspace",
              sourceRefs: blkRefs,
            });
          }
        }
      }

      return { items: hits, snapshot: `${branchId}:${input.leaf}`, truncated: false };
    },

    async fork(input): Promise<LeafRef> {
      const parentBranchId = leafToBranch.get(input.leaf);
      if (!parentBranchId) {
        throw createSdkError(ErrorCode.NotFound, "errors.billion_context_leaf_not_found", { args: { leaf: input.leaf } });
      }
      const parent = branches.get(parentBranchId)!;
      const forkBranchId = `fork-${randomUUID().slice(0, 8)}`;
      const forkLeaf = `bc-leaf-${forkBranchId}-0`;
      // Inherit ONLY currently authorized ancestor entries (revoked entries excluded!)
      const inherited = parent.entries
        .filter((e) => !e.revoked && isEntryAuthorized(e.sourceRefs))
        .map((e) => ({ ...e }));

      const forked: BranchState = {
        branch: forkBranchId,
        parentBranch: parentBranchId,
        allowedScopes: new Set([input.scopeRef]),
        entries: inherited,
        blockIds: [...parent.blockIds],
        leaf: forkLeaf,
        createdAt: now(),
      };
      branches.set(forkBranchId, forked);
      leafToBranch.set(forkLeaf, forkBranchId);
      return {
        branch: forkBranchId,
        leaf: forkLeaf,
        digest: digestStructured({ forkBranchId, parentLeaf: input.leaf, inherited: inherited.length }),
      };
    },

    async expire(input, call): Promise<Receipt> {
      const br = branches.get(input.branch);
      if (br) {
        for (const blkId of br.blockIds) {
          blocksById.delete(blkId);
        }
        for (const [lf, bid] of leafToBranch.entries()) {
          if (bid === input.branch) leafToBranch.delete(lf);
        }
        branches.delete(input.branch);
      }
      if (branches.size === 0) {
        rmSync(sidecarPath, { force: true });
        lastValidSidecar = null;
      } else {
        persistSidecar();
      }
      return {
        id: `exp-${input.branch}`,
        operationId: call.operationId,
        state: "confirmed",
        at: now(),
        digest: digestStructured({ branch: input.branch, cutoff: input.cutoff }),
      };
    },
  };

  const compactor: Compactor = {
    async propose(plan: SegmentPlan): Promise<Cut | null> {
      savedPlansByLeaf.set(plan.leaf, plan);
      const compactable = plan.segments.filter((s) => !s.required);
      if (compactable.length < 2) return null;
      const toCompact = compactable.slice(0, compactable.length - 1);
      return {
        fromSegmentId: toCompact[0]!.id,
        toSegmentId: toCompact[toCompact.length - 1]!.id,
        firstKeptSegmentId: compactable[compactable.length - 1]!.id,
        protectedIds: plan.segments.filter((s) => s.required).map((s) => s.id),
        preservedPairIds: [...new Set(plan.segments.filter((s) => s.pairId).map((s) => s.pairId!))],
        targetTokens: plan.target,
      };
    },

    async compact(input): Promise<CandidateLeaf> {
      const plan = savedPlansByLeaf.get(input.expectedLeaf);
      if (!plan) {
        throw createSdkError(ErrorCode.NotFound, "errors.billion_context_plan_not_found");
      }
      const startIdx = plan.segments.findIndex((s) => s.id === input.cut.fromSegmentId);
      const endIdx = plan.segments.findIndex((s) => s.id === input.cut.toSegmentId);
      if (startIdx < 0 || endIdx < startIdx) {
        throw createSdkError(ErrorCode.InvalidContract, "errors.billion_context_invalid_cut");
      }
      const targetSegs = plan.segments.slice(startIdx, endIdx + 1).filter((s) => !s.required);
      const originalTokens = targetSegs.reduce((acc, s) => acc + s.tokens, 0);
      const summary = `Compressed ${targetSegs.length} segments [${targetSegs.map((s) => s.id).join(",")}]`;
      const summaryTokens = Math.max(16, Math.min(Math.floor(originalTokens * 0.25), Math.ceil(summary.length / 3)));
      if (summaryTokens >= originalTokens) {
        throw createSdkError(ErrorCode.Conflict, "errors.compaction_no_net_reduction");
      }

      const branchId = leafToBranch.get(input.expectedLeaf) ?? "main";
      const br = ensureBranch(branchId, input.expectedLeaf);
      const blockId = `bcp-${randomUUID().slice(0, 12)}`;
      const nextLeaf = `bc-compact-${blockId}`;
      const compressedEntries = targetSegs.map((s) => ({
        entryId: s.id,
        content: s.bodyRef,
        sourceRefs: [...s.sourceRefs],
      }));
      const block: BcpBlockV1 = {
        schemaVersion: 1,
        blockId,
        branch: branchId,
        leaf: nextLeaf,
        summary,
        originalTokens,
        summaryTokens,
        compressedEntries,
        digest: digestStructured({ blockId, compressedEntries, summary }),
        createdAt: now(),
      };
      blocksById.set(blockId, block);
      br.blockIds.push(blockId);
      br.leaf = nextLeaf;
      leafToBranch.set(nextLeaf, branchId);
      persistSidecar();

      const kept = plan.segments.filter((s) => s.required || !targetSegs.some((t) => t.id === s.id));
      const summarySegment: Segment = {
        id: blockId,
        owner: "aicr.context.billion-context",
        digest: block.digest,
        role: "system",
        bodyRef: `bcp:${blockId}`,
        tokens: summaryTokens,
        required: false,
        trust: "workspace",
        sourceRefs: targetSegs.flatMap((s) => s.sourceRefs),
      };
      const totalTokens = kept.reduce((acc, s) => acc + s.tokens, 0) + summaryTokens;
      savedPlansByLeaf.set(nextLeaf, {
        ...plan,
        leaf: nextLeaf,
        segments: [...kept.filter((s) => s.required), summarySegment, ...kept.filter((s) => !s.required)],
      });

      return {
        leaf: nextLeaf,
        parentLeaf: input.expectedLeaf,
        summarySegment,
        keptSegmentIds: kept.map((s) => s.id),
        totalTokens,
        digest: block.digest,
      };
    },

    async restore(checkpoint: Checkpoint): Promise<SegmentPlan> {
      // Verify sidecar integrity before restoring checkpoint (paired checkpoint rule!)
      const sidecar = loadVerifiedSidecar();
      if (!sidecar && blocksById.size > 0) {
        throw createSdkError(ErrorCode.Conflict, "errors.billion_context_sidecar_corrupted");
      }
      const plan = savedPlansByLeaf.get(checkpoint.leaf);
      if (!plan) {
        throw createSdkError(ErrorCode.NotFound, "errors.billion_context_checkpoint_missing");
      }
      // Filter out any segments whose sourceRefs were revoked since checkpoint creation!
      const filteredSegments = plan.segments.filter((s) => isEntryAuthorized(s.sourceRefs));
      return { ...plan, segments: filteredSegments };
    },
  };

  return {
    memory,
    compactor,
    decompressBlock(input) {
      const sidecar = loadVerifiedSidecar();
      const blk = sidecar?.blocks.find((b) => b.blockId === input.blockId);
      if (!blk || blk.branch !== input.branch) {
        throw createSdkError(ErrorCode.NotFound, "errors.billion_context_block_not_found");
      }
      const refs = blk.compressedEntries.flatMap((ce) => ce.sourceRefs);
      if (!isEntryAuthorized(refs, input.revokedSourceRefs)) {
        throw createSdkError(ErrorCode.Denied, "errors.billion_context_source_revoked");
      }
      return blk;
    },
    revokeSourceRef(sourceRef: string): number {
      revokedSources.add(sourceRef);
      let invalidated = 0;
      for (const br of branches.values()) {
        for (const e of br.entries) {
          if (e.sourceRefs.includes(sourceRef)) {
            (e as { revoked?: boolean }).revoked = true;
            invalidated += 1;
          }
        }
      }
      for (const [id, blk] of blocksById.entries()) {
        if (blk.compressedEntries.some((ce) => ce.sourceRefs.includes(sourceRef))) {
          blocksById.delete(id);
          invalidated += 1;
        }
      }
      if (invalidated > 0 && existsSync(sidecarPath)) {
        persistSidecar();
      }
      return invalidated;
    },
    getAcpConfigPath: () => acpConfigPath,
  };
}

export default definePlugin<BillionContextConfig>({
  async activate(ctx) {
    const bundle = createBillionContextPlugin(ctx.config);
    ctx.provide(Port.SessionMemory, "billion-context" as ContributionId, bundle.memory);
    ctx.provide(Port.Compactor, "billion-context" as ContributionId, bundle.compactor);
  },
});

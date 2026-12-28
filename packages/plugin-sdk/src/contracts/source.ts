import { z } from "zod";

import type { Batch, Entry, Item, ReadBatch, TreeQuery } from "../agent-resources/index.js";
import { mergeLayeredFields, type BodyRef, type Call, type LayeredConfigResolution, type Limit, type Page, type RangeRef, type Receipt, type Ref } from "../schemas/index.js";

export { collectSourceBytes, readDiff, readSourceFile, readSourceRange, sourceLines, streamSourceCommand, writeSourceFile } from "./source-stream.js";

// ---------------------------------------------------------------------------
// Target Review Range Defaults (docs/design/plugin-platform/operations.md)
// ---------------------------------------------------------------------------

export const reviewRangeConfigSchema = z.object({
  max_files: z.number().int().positive().optional(),
  max_patch_bytes: z.number().int().positive().optional(),
  fetch_extra: z.object({
    max_files: z.number().int().positive().optional(),
    max_bytes: z.number().int().positive().optional(),
  }).strict().default({}),
}).strict();

export type ReviewRangeConfig = z.infer<typeof reviewRangeConfigSchema>;

// Keep all field names for the layered merge's unknown-key check. Undefined
// means inherited/unspecified, independently of each adapter's page size.
export const DEFAULT_REVIEW_RANGE_CONFIG: ReviewRangeConfig = {
  max_files: undefined, max_patch_bytes: undefined, fetch_extra: { max_files: undefined, max_bytes: undefined },
};

export function mergeReviewRangeConfig(layers: {
  readonly deployment?: Partial<ReviewRangeConfig>;
  readonly workspaceDefaults?: Partial<ReviewRangeConfig>;
  readonly workspaceInstance?: Partial<ReviewRangeConfig>;
}): LayeredConfigResolution<ReviewRangeConfig> {
  const merged = mergeLayeredFields(DEFAULT_REVIEW_RANGE_CONFIG, layers);
  return {
    effective: reviewRangeConfigSchema.parse(merged.effective),
    sources: merged.sources,
  };
}

// ---------------------------------------------------------------------------
// VCS / RevisionSource, SourceLease, Indexer, Search, Sandbox
// ---------------------------------------------------------------------------

export interface RevisionSet {
  readonly kind: "git" | "svn" | "p4";
  readonly repositoryId: string;
  readonly viewDigest: string;
  readonly baseRevision?: string;
  readonly diffBaseRevision?: string;
  readonly headRevision: string;
  /** Verified at the source, when the provider returns a submitted file inventory. */
  readonly headAuthor?: string;
  readonly hasVisibleChanges?: boolean;
  readonly headTimestampMs?: number;
  readonly parentRevisions?: readonly string[];
  readonly repositoryUuid?: string;
  readonly repositoryPath?: string;
  readonly pegRevision?: string;
  readonly streamName?: string;
  readonly isFork?: boolean;
  readonly integrationSource?: IntegrationSource;
}

export interface IntegrationSource {
  readonly ref: string;
  readonly kind: "origin" | "local";
  readonly revision: string;
  readonly refreshedAt: number;
}

export interface ChangedFileEntry {
  readonly path: string;
  readonly oldPath?: string;
  readonly status: "added" | "modified" | "deleted" | "renamed" | "copied";
  readonly binary: boolean;
  readonly mode?: string;
}

export interface ChangeStatusResult {
  readonly state: "open" | "integrated" | "closed" | "unknown";
  readonly revision?: string;
  readonly targetRevision?: string;
  readonly next?: string;
  readonly integrationSource?: IntegrationSource;
  readonly reasonCode?: string;
}

export interface AttributionLine {
  readonly line: number;
  readonly revision?: string;
  readonly author?: string;
  readonly authorEmail?: string;
  readonly summary?: string;
}

export interface TreeRef {
  readonly treeId: string;
  readonly rootRef: string;
  readonly snapshotDigest: string;
  readonly readOnly: boolean;
}

interface RepositorySelection {
  readonly repo: string;
  readonly repositoryPath?: string;
}

export interface FileRequest extends RepositorySelection {
  readonly revision: string;
  readonly path: string;
}

export interface DiffRequest extends RepositorySelection {
  readonly base?: string;
  readonly head: string;
  readonly paths?: readonly string[];
  readonly limit: Limit;
}

export interface RevisionSource {
  resolve(input: { readonly repo: string; readonly target: Readonly<Record<string, unknown>> }, call: Call): Promise<RevisionSet>;
  listChanges(input: RepositorySelection & { readonly base?: string; readonly head: string; readonly cursor?: string; readonly limit?: Limit }, call: Call): Promise<Page<ChangedFileEntry>>;
  diff(input: DiffRequest, call: Call): Promise<BodyRef>;
  /** Complete stream. Consume to EOF before publishing or trusting a shelf digest. */
  diffStream?(input: DiffRequest, call: Call): AsyncIterable<Uint8Array>;
  listTree(input: TreeQuery, call: Call): Promise<Page<Entry>>;
  statMany(input: Batch, call: Call): Promise<readonly Item<Entry>[]>;
  readMany(input: ReadBatch, call: Call): Promise<readonly Item<BodyRef>[]>;
  readRange(input: FileRequest & { readonly range?: RangeRef }, call: Call): Promise<BodyRef>;
  /** Raw bytes from a fixed revision in the caller's authorized view. */
  fileStream?(input: FileRequest, call: Call): AsyncIterable<Uint8Array>;
  history?(input: { readonly ref: Ref; readonly cursor?: string }, call: Call): Promise<Page<{ readonly revision: string; readonly author?: string; readonly committedAt?: number }>>;
  blame?(input: RepositorySelection & { readonly revision: string; readonly path: string; readonly range?: RangeRef }, call: Call): Promise<Page<AttributionLine>>;
  materialize(input: RepositorySelection & { readonly snapshot: string; readonly paths: readonly string[]; readonly maxBytes?: number }, call: Call): Promise<TreeRef>;
  release(tree: TreeRef, call: Call): Promise<Receipt>;
  changeStatus?(input: RepositorySelection & { readonly changeRef: Ref; readonly cursor?: string }, call: Call): Promise<ChangeStatusResult>;
}

export interface Lease {
  readonly leaseId: string;
  readonly holderId: string;
  readonly fence: number;
  readonly expiresAt: number;
  readonly treeDigest: string;
}

export interface SourceLease {
  acquire(input: { readonly snapshot: string; readonly view: string }, call: Call): Promise<Lease>;
  renew(input: { readonly leaseId: string; readonly fence: number }, call: Call): Promise<Lease>;
  verify(leaseId: string, call: Call): Promise<{ readonly validUntil: number }>;
  release(leaseId: string, call: Call): Promise<Receipt>;
}

export interface IndexRef {
  readonly indexId: string;
  readonly source: string;
  readonly permissionPartition: string;
  readonly parserVersion: string;
  readonly manifestDigest: string;
  readonly syncedRevision: string;
}

export interface Indexer {
  build(input: { readonly tree: TreeRef; readonly version: string; readonly knowledgeScope?: string }, call: Call): Promise<IndexRef>;
  incremental(input: { readonly previous: IndexRef; readonly deltaRef: Ref; readonly tree?: TreeRef }, call: Call): Promise<IndexRef>;
  verify(input: { readonly index: IndexRef; readonly snapshot: string }, call: Call): Promise<{ readonly complete: boolean; readonly coverageRatio: number }>;
  stats(index: IndexRef, call: Call): Promise<{ readonly files: number; readonly bytes: number; readonly builtAt: number }>;
  expire(index: IndexRef, call: Call): Promise<Receipt>;
}

export interface SearchHit {
  readonly id: string;
  readonly ref: Ref;
  readonly startLine: number;
  readonly endLine: number;
  readonly preview: string;
  readonly score: number;
  readonly reason: string;
}

export interface Search {
  plan(input: { readonly question: string; readonly scope: string }, call: Call): Promise<readonly string[]>;
  query(input: { readonly index: IndexRef; readonly query: string; readonly cursor?: string }, call: Call): Promise<Page<SearchHit>>;
  expand(input: { readonly hit: SearchHit; readonly depth: number }, call: Call): Promise<readonly SearchHit[]>;
  rerank(input: { readonly hits: readonly SearchHit[]; readonly question: string }, call: Call): Promise<readonly SearchHit[]>;
  cite(hit: SearchHit, call: Call): Promise<Ref>;
}

export type IsolationLevel = "native" | "restricted_process" | "container";

export interface SandboxCaps {
  readonly isolationLevel: IsolationLevel;
  readonly networkIsolation: boolean;
  readonly readOnlyRoot: boolean;
  readonly processTreeKill: boolean;
  readonly memoryLimit: boolean;
}

export interface SandboxProfile {
  readonly requiredIsolation: IsolationLevel;
  readonly allowNetwork: boolean;
  readonly allowedHosts?: readonly string[];
  readonly maxMemoryBytes: number;
  readonly maxCpuSeconds: number;
  readonly maxProcesses: number;
  readonly timeoutMs: number;
}

export interface SandboxRef {
  readonly sandboxId: string;
  readonly isolationLevel: IsolationLevel;
  readonly workDirRef: string;
  readonly fence: number;
}

export type ProcessEvent =
  | { readonly kind: "stdout"; readonly data: string }
  | { readonly kind: "stderr"; readonly data: string }
  | { readonly kind: "exit"; readonly exitCode: number; readonly signal?: string; readonly durationMs: number };

export interface Sandbox {
  probe(hostProfile: Readonly<Record<string, unknown>>, call: Call): Promise<SandboxCaps>;
  negotiate(input: { readonly required: SandboxProfile; readonly available: SandboxCaps }, call: Call): Promise<SandboxProfile>;
  prepare(input: { readonly profile: SandboxProfile; readonly tree: TreeRef }, call: Call): Promise<SandboxRef>;
  spawn(input: { readonly ref: SandboxRef; readonly programId: string; readonly args: readonly string[]; readonly stdinRef?: BodyRef }, call: Call): AsyncIterable<ProcessEvent>;
  abort(input: { readonly ref: SandboxRef; readonly reason: string }, call: Call): Promise<Receipt>;
  collect(ref: SandboxRef, call: Call): Promise<{ readonly exitCode: number; readonly durationMs: number; readonly peakMemoryBytes?: number }>;
  dispose(ref: SandboxRef, call: Call): Promise<Receipt>;
}

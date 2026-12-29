import { z } from "zod";

import { mergeLayeredFields, type BodyRef, type Call, type Change, type LayeredConfigResolution, type Page, type QueueLeaseGuard, type RangeRef, type Receipt } from "../schemas/index.js";

// ---------------------------------------------------------------------------
// Plugin Data Policy Config (docs/design/plugin-platform/plugin-data.md)
// ---------------------------------------------------------------------------

export const MAX_PLUGIN_UNINSTALL_RETENTION_DAYS = 30;

export const pluginDataConfigSchema = z.object({
  uninstall_retention_days: z.number().int().min(0).max(MAX_PLUGIN_UNINSTALL_RETENTION_DAYS).default(7),
  migration_batch_size: z.number().int().positive().default(1000),
}).strict();

export type PluginDataConfig = z.infer<typeof pluginDataConfigSchema>;
export const DEFAULT_PLUGIN_DATA_CONFIG: PluginDataConfig = pluginDataConfigSchema.parse({});

export function mergePluginDataConfig(layers: {
  readonly deployment?: Partial<PluginDataConfig>;
  readonly workspaceDefaults?: Partial<PluginDataConfig>;
  readonly workspaceInstance?: Partial<PluginDataConfig>;
}): LayeredConfigResolution<PluginDataConfig> {
  const merged = mergeLayeredFields(DEFAULT_PLUGIN_DATA_CONFIG, layers);
  return {
    effective: pluginDataConfigSchema.parse(merged.effective),
    sources: merged.sources,
  };
}

// ---------------------------------------------------------------------------
// Storage Capability Report & DataMigration Port
// ---------------------------------------------------------------------------

export interface StorageCapabilityReport {
  readonly backendId: string;
  readonly independentRevocation: boolean;
  readonly expiryDecryptionDenied: boolean;
  readonly historyPurgeSupported: boolean;
  readonly externalDeletionLedger: boolean;
  readonly eligibleForPrivateContent: boolean;
  readonly missingCapabilities: readonly string[];
}

export interface MigrationStep {
  readonly datasetRef: string;
  readonly sourceRef: string;
  readonly targetRef: string;
  readonly from: number;
  readonly to: number;
  readonly operationId: string;
}

export interface DataMigration {
  preflight(step: MigrationStep, call: Call): Promise<{
    readonly supported: boolean;
    readonly requiredBytes: number;
    readonly reasonCode?: string;
  }>;
  migrateBatch(
    input: MigrationStep & { readonly cursor?: string; readonly limit: number; readonly batchId: string },
    call: Call,
  ): Promise<{ readonly next?: string; readonly written: number; readonly receiptRef: string }>;
  verify(step: MigrationStep, call: Call): Promise<{
    readonly passed: boolean;
    readonly checksRef: string;
  }>;
}

// ---------------------------------------------------------------------------
// StateStore, ConfigStore, Queue, Cache, BlobStore
// ---------------------------------------------------------------------------

export interface StateMutation {
  readonly collection: string;
  readonly op: "put" | "delete";
  readonly key: string;
  readonly value?: unknown;
  readonly expectedVersion?: number | null;
}

export interface StatePrecondition {
  readonly collection: string;
  readonly key: string;
  readonly expectedVersion: number | null;
  readonly expectedFence?: number;
}

export interface OutboxEntry {
  readonly key: string;
  readonly topic: string;
  readonly payload: unknown;
  readonly dueAt: number;
  readonly priority?: number;
}

export interface StateCommit {
  readonly preconditions: readonly StatePrecondition[];
  readonly mutations: readonly StateMutation[];
  readonly outbox?: readonly OutboxEntry[];
  readonly lease?: QueueLeaseGuard;
}

export interface StateRow<T = unknown> {
  readonly key: string;
  readonly version: number;
  readonly fence?: number;
  readonly value: T;
  readonly updatedAt: number;
}

export interface StateStore {
  /** Background accounting only. Return serialized value sizes without transferring potentially large document bodies. */
  scanSizes?(input: { collection: string; cursor?: string; limit: number }, call: Call): Promise<readonly {
    key: string; bytes: number; workspace: string | null;
  }[]>;
  read<T = unknown>(input: { readonly collection: string; readonly key: string; readonly version?: number }, call: Call): Promise<StateRow<T> | null>;
  /** Optional batch reads for projections. Resolve changed keys in the same collection under the caller's namespace. */
  scanVersions?(input: { readonly collection: string; readonly cursor?: string; readonly limit: number }, call: Call): Promise<readonly Pick<StateRow, "key" | "version" | "updatedAt">[]>;
  readMany?<T = unknown>(input: { readonly collection: string; readonly keys: readonly string[] }, call: Call): Promise<readonly StateRow<T>[]>;
  scan<T = unknown>(input: { readonly collection: string; readonly prefix?: string; readonly cursor?: string; readonly limit?: number }, call: Call): Promise<Page<StateRow<T>>>;
  commit(input: StateCommit, call: Call): Promise<Receipt>;
  migrate(input: { readonly schema: string; readonly expected: number }, call: Call): Promise<{ readonly revision: number }>;
  capabilities?(call: Call): Promise<StorageCapabilityReport>;
}

export interface ConfigSnapshot {
  /** Set by a committed managed candidate, never inferred from arbitrary legacy JSON. */
  readonly managed?: boolean;
  readonly generation: string;
  readonly revision: number;
  readonly digest: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly publishedAt: number;
}

export interface ConfigStore {
  head(call: Call): Promise<string | null>;
  get(generation: string, call: Call): Promise<ConfigSnapshot | null>;
  stage(change: Change<Readonly<Record<string, unknown>>> & { readonly managed?: boolean }, call: Call): Promise<{ readonly candidateId: string; readonly digest: string }>;
  /** A managed candidate persists as its own idempotency receipt after publication. */
  candidate(candidateId: string, call: Call): Promise<{
    readonly digest: string;
    readonly payload: Readonly<Record<string, unknown>>;
    readonly generation: string | null;
  } | null>;
  publish(input: { readonly candidateId: string; readonly expectedGeneration: string | null; readonly digest?: string }, call: Call): Promise<Receipt>;
  history(cursor: string | undefined, call: Call): Promise<Page<ConfigSnapshot>>;
}

export interface QueueJob {
  readonly jobId: string;
  /** Last persisted retry reason, when available, including pre-upgrade jobs. */
  readonly lastReason?: string;
  readonly topic: string;
  readonly key: string;
  readonly payload: unknown;
  readonly dueAt: number;
  readonly priority: number;
  readonly attempts: number;
}

export interface QueueLease {
  readonly job: QueueJob;
  readonly leaseId: string;
  readonly holderId: string;
  readonly fence: number;
  readonly expiresAt: number;
}

export interface QueueJobInspection {
  readonly jobId: string;
  readonly topic: string;
  readonly workspace: string;
  readonly key: string;
  readonly status: "queued" | "leased" | "running" | "retrying" | "dead" | "completed" | "cancelled";
  readonly attempts: number;
  readonly priority: number;
  readonly dueAt: number;
  readonly leaseExpiresAt?: number | null;
  readonly lastReason?: string | null;
  readonly updatedAt?: number;
  readonly runId?: string;
  /** Positive proof of an empty reference set, without exposing the job payload. */
  readonly unlabelledKnowledgeShadow?: true;
}

export interface QueueInspectionResult {
  readonly total?: number;
  readonly deadByWorkspace?: readonly { readonly workspace: string; readonly count: number }[];
  readonly waitingByWorkspace?: readonly { readonly workspace: string; readonly count: number }[];
  readonly summary: {
    readonly queued: number;
    readonly leased: number;
    readonly running: number;
    readonly retrying: number;
    readonly dead: number;
    readonly completed: number;
  };
  readonly items: readonly QueueJobInspection[];
}

export interface Queue {
  enqueue(input: OutboxEntry, call: Call): Promise<Receipt>;
  /** Only the host scheduler can claim across its workspaces. Other calls use their bound workspace. */
  claim(input: { readonly topics?: readonly string[]; readonly holderId: string; readonly ttlMs: number; readonly allWorkspaces?: boolean }, call: Call): Promise<QueueLease | null>;
  renew(input: { readonly leaseId: string; readonly fence: number; readonly ttlMs: number }, call: Call): Promise<QueueLease>;
  ack(input: { readonly leaseId: string; readonly fence: number }, call: Call): Promise<Receipt>;
  /** Deferral returns the current attempt to the budget. The lease fence always advances on reclaim. */
  retry(input: { readonly leaseId: string; readonly fence: number; readonly nextDueAt: number; readonly reasonCode: string; readonly defer?: boolean }, call: Call): Promise<Receipt>;
  deadLetter(input: { readonly leaseId: string; readonly fence: number; readonly reasonCode: string }, call: Call): Promise<Receipt>;
  inspect?(input: {
    /** Read phase totals and dead-letter counts per workspace without inspecting payloads. */
    readonly summaryOnly?: boolean;
    /** In summary mode also count queued jobs waiting for this reason, per authorized workspace. */
    readonly waitingReason?: string;
    readonly workspaceUid?: string;
    readonly workspaces?: readonly string[];
    readonly status?: string;
    readonly limit?: number;
    readonly offset?: number;
    readonly query?: string;
    /** When present, select jobs in the given review order, before pagination. */
    readonly runs?: readonly { readonly workspace: string; readonly runId: string; readonly rank: number }[];
    readonly onlyRuns?: boolean;
    /** Select exact job IDs for local receipt checks. Never selects outside the supplied workspace scope. */
    readonly jobIds?: readonly string[];
  }, call: Call): Promise<QueueInspectionResult>;
  retryDeadJob?(input: { readonly jobId: string; readonly workspaceUid: string }, call: Call): Promise<Receipt>;
  cancelJob?(input: { readonly jobId: string; readonly workspaceUid: string }, call: Call): Promise<Receipt>;
}

export interface Cache {
  getMany(input: { readonly namespace: string; readonly keys: readonly string[] }, call: Call): Promise<{ readonly hits: Readonly<Record<string, BodyRef>>; readonly misses: readonly string[] }>;
  put(input: { readonly namespace: string; readonly key: string; readonly ref: BodyRef; readonly ttlMs: number; readonly expectedEpoch?: number }, call: Call): Promise<{ readonly stored: boolean; readonly epoch: number }>;
  invalidate(input: { readonly scope: string; readonly epoch: number }, call: Call): Promise<Receipt>;
}

export const PluginDataBlob = { Permission: "storage:plugin-data" } as const;

export interface BlobUpload {
  readonly uploadId: string;
  readonly scope: string;
  readonly mediaType: string;
  readonly expiresAt?: number;
}

export interface BlobMeta {
  readonly version: string;
  readonly digest: string;
  readonly byteLength: number;
  readonly mediaType: string;
  readonly scope: string;
  readonly expiresAt?: number;
  readonly deleted?: boolean;
}

export interface BlobStore {
  begin(meta: { readonly scope: string; readonly mediaType: string; readonly expiresAt?: number }, call: Call): Promise<BlobUpload>;
  part(input: { readonly uploadId: string; readonly index: number; readonly digest: string; readonly body: Uint8Array }, call: Call): Promise<{ readonly partRef: string }>;
  complete(input: { readonly uploadId: string; readonly parts: readonly string[]; readonly condition?: "if_not_exists" | "always" }, call: Call): Promise<{ readonly version: string; readonly ref: BodyRef }>;
  abort(uploadId: string, call: Call): Promise<Receipt>;
  read(input: { readonly version: string; readonly range?: RangeRef }, call: Call): AsyncIterable<Uint8Array>;
  head(version: string, call: Call): Promise<BlobMeta | null>;
  delete(version: string, call: Call): Promise<Receipt>;
  sweep(beforeMs: number, call: Call): Promise<Receipt>;
  capabilities?(call: Call): Promise<StorageCapabilityReport>;
}

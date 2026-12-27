import {
  createSdkError,
  digestStructured,
  ErrorCode,
  SdkError,
  type Call,
  type WorkspaceUid,
} from "@aicr/plugin-sdk";
import {
  DEFAULT_PLUGIN_DATA_CONFIG,
  MAX_PLUGIN_UNINSTALL_RETENTION_DAYS,
  type DataMigration,
  type MigrationStep,
  type StateCommit,
  type StatePrecondition,
  type StateRow,
  type StateStore,
  type StorageCapabilityReport,
} from "@aicr/plugin-sdk/contracts/storage";

const DATASET_COLLECTION = "plugin_dataset";
const MIGRATION_COLLECTION = "migration_step";
const MIGRATION_BATCH_COLLECTION = "migration_batch";
const PURGE_COLLECTION = "purge_job";
const DAY_MS = 86_400_000;
const purgeJobId = (ownershipKey: string) => `purge-${digestStructured(ownershipKey)}`;
type DatasetRegistration = Pick<PluginDatasetOwnership, "workspaceUid" | "pluginId" | "instanceId" | "installationId" |
  "datasetId" | "kind" | "schemaVersion" | "storageLocations">;
type DatasetUninstall = { readonly ownershipKey: string; readonly retentionDays?: number; readonly backendIds: readonly string[] };

interface MigrationProgress {
  readonly step: MigrationStep;
  readonly sourceVersion: number;
  readonly batchSize: number;
  readonly cursor?: string;
  readonly totalWritten: number;
  readonly readyToVerify: boolean;
  readonly switched?: PluginDatasetOwnership;
}

export interface PluginDatasetOwnership {
  readonly ownershipKey: string;
  readonly workspaceUid: WorkspaceUid;
  readonly pluginId: string;
  readonly instanceId: string;
  readonly installationId: string;
  readonly datasetId: string;
  readonly kind: "durable" | "rebuildable";
  readonly schemaVersion: number;
  readonly activeDataPointer: string;
  readonly status: "active" | "sealed" | "purging" | "purged";
  readonly revocationSeq: number;
  readonly postSwitchWrites: number;
  readonly uninstalledAt?: number;
  readonly purgeAt?: number;
  readonly storageLocations: readonly string[];
  readonly keyScope: string;
}

export interface PurgeJobRecord {
  readonly jobId: string;
  readonly ownershipKey: string;
  readonly workspaceUid: WorkspaceUid;
  readonly installationId: string;
  readonly purgeAt: number;
  readonly revocationSeq: number;
  readonly state: "scheduled" | "access_blocked_pending_backends" | "verified_purged";
  readonly backendChecks: Readonly<Record<string, "pending" | "verified" | "failed">>;
  readonly keyCutoffPending?: true;
  readonly lastError?: string;
}

/**
 * Storage capability gate (docs/design/plugin-platform/plugin-data.md §存储能力检查, T95).
 * Refuses to store private plugin content on any backend lacking independent revocation,
 * expiry decryption denial, history purge, or external deletion ledger.
 */
export function assertStorageEligibleForPrivateContent(report: StorageCapabilityReport): void {
  const missing: string[] = [];
  if (!report.independentRevocation) missing.push("independentRevocation");
  if (!report.expiryDecryptionDenied) missing.push("expiryDecryptionDenied");
  if (!report.historyPurgeSupported) missing.push("historyPurgeSupported");
  if (!report.externalDeletionLedger) missing.push("externalDeletionLedger");
  if (!report.eligibleForPrivateContent || missing.length > 0) {
    throw createSdkError(ErrorCode.Denied, "errors.storage_ineligible_for_private_content", {
      args: { backendId: report.backendId, missing: missing.join(",") },
    });
  }
}

export interface PurgeBackendAdapter {
  readonly backendId: string;
  deleteScope(input: { readonly scope: string; readonly locations: readonly string[] }): Promise<void>;
  verifyPurged(input: { readonly scope: string; readonly locations: readonly string[] }): Promise<boolean>;
}

/**
 * Host-owned Plugin Data Manager handling:
 * - dataset ownership per (workspaceUid, pluginId, instanceId, installationId, datasetId)
 * - resumable batch migration + verification + atomic pointer switch + safe rollback guard (T83, T84)
 * - unattended uninstall sealing, retention shortening, authorized recovery, and multi-backend verified purge (T85, T86, T87, T95)
 */
export class PluginDataManager {
  private readonly store: StateStore;
  private readonly now: () => number;
  private readonly retentionDays: (workspaceUid: WorkspaceUid) => number | undefined;
  private readonly onShortenKeyExpiry?: (scope: string, cutoffMs: number) => void | Promise<unknown>;
  private readonly onDestroyKey?: (scope: string) => void | Promise<unknown>;

  constructor(options: {
    readonly store: StateStore;
    readonly now?: () => number;
    readonly retentionDays?: (workspaceUid: WorkspaceUid) => number | undefined;
    readonly onShortenKeyExpiry?: (scope: string, cutoffMs: number) => void | Promise<unknown>;
    readonly onDestroyKey?: (scope: string) => void | Promise<unknown>;
  }) {
    this.store = options.store;
    this.now = options.now ?? Date.now;
    this.retentionDays = options.retentionDays ?? (() => DEFAULT_PLUGIN_DATA_CONFIG.uninstall_retention_days);
    if (options.onShortenKeyExpiry) this.onShortenKeyExpiry = options.onShortenKeyExpiry;
    if (options.onDestroyKey) this.onDestroyKey = options.onDestroyKey;
  }

  async registerDataset(input: DatasetRegistration, call: Call, installation?: StatePrecondition): Promise<PluginDatasetOwnership> {
    const ownershipKey = `${input.workspaceUid}:${input.pluginId}:${input.instanceId}:${input.installationId}:${input.datasetId}`;
    const key = { collection: DATASET_COLLECTION, key: ownershipKey };
    if (input.workspaceUid !== (call.scope.workspaceUid ?? call.scope.workspaceId)) {
      throw createSdkError(ErrorCode.Denied, "errors.workspace_denied");
    }
    const existing = await this.store.read<PluginDatasetOwnership>(key, call);
    if (existing) return verifyRegistration(existing.value);
    const record: PluginDatasetOwnership = {
      ownershipKey,
      workspaceUid: input.workspaceUid,
      pluginId: input.pluginId,
      instanceId: input.instanceId,
      installationId: input.installationId,
      datasetId: input.datasetId,
      kind: input.kind,
      schemaVersion: input.schemaVersion,
      activeDataPointer: `${ownershipKey}:v${input.schemaVersion}`,
      status: "active",
      revocationSeq: 0,
      postSwitchWrites: 0,
      storageLocations: [...input.storageLocations],
      keyScope: `plugin_data:${ownershipKey}`,
    };
    try {
      await this.store.commit({ preconditions: [{ ...key, expectedVersion: null }, ...(installation ? [installation] : [])],
        mutations: [{ ...key, op: "put", value: record }] }, call);
    } catch (error) {
      if (!(error instanceof SdkError && error.code === ErrorCode.Conflict)) throw error;
      const winner = await this.store.read<PluginDatasetOwnership>(key, call);
      if (!winner) throw error;
      return verifyRegistration(winner.value);
    }
    return record;

    function verifyRegistration(current: PluginDatasetOwnership) {
      if (current.status !== "active" || current.schemaVersion !== input.schemaVersion || current.kind !== input.kind ||
          digestStructured(current.storageLocations) !== digestStructured(input.storageLocations)) {
        throw createSdkError(ErrorCode.Conflict, "errors.dataset_registration_changed");
      }
      return current;
    }
  }

  /**
   * Execute resumable batch migration into an isolated candidate namespace, verify,
   * and atomically flip the active data pointer (T83, T84).
   */
  async upgradeDataset(input: {
    readonly ownershipKey: string;
    readonly targetSchemaVersion: number;
    readonly migration: DataMigration;
    readonly batchSize: number;
    readonly operationId: string;
    readonly maxBatchesBeforeInterrupt?: number;
  }, call: Call): Promise<{ readonly completed: boolean; readonly totalWritten: number; readonly nextCursor?: string; readonly ownership: PluginDatasetOwnership }> {
    if (!Number.isSafeInteger(input.batchSize) || input.batchSize <= 0 || !Number.isSafeInteger(input.targetSchemaVersion) ||
        input.targetSchemaVersion <= 0 || !input.operationId || input.operationId.length > 128) {
      throw createSdkError(ErrorCode.InvalidContract, "errors.migration_request_invalid");
    }
    const dataset = { collection: DATASET_COLLECTION, key: input.ownershipKey };
    const row = await this.store.read<PluginDatasetOwnership>(dataset, call);
    if (!row || row.value.workspaceUid !== (call.scope.workspaceUid ?? call.scope.workspaceId)) {
      throw createSdkError(ErrorCode.Denied, "errors.dataset_not_active");
    }
    const owner = row.value;
    const source = { ...dataset, expectedVersion: row.version };
    const progressKey = { collection: MIGRATION_COLLECTION, key: `${digestStructured(input.ownershipKey)}:${digestStructured(input.operationId)}` };
    let progress = await this.store.read<MigrationProgress>(progressKey, call);
    if (progress && (progress.value.step.to !== input.targetSchemaVersion || progress.value.batchSize !== input.batchSize)) {
      throw createSdkError(ErrorCode.Conflict, "errors.migration_operation_changed");
    }
    if (progress?.value.switched) return { completed: true, totalWritten: progress.value.totalWritten, ownership: progress.value.switched };
    if (owner.status !== "active" || (progress && progress.value.sourceVersion !== row.version)) {
      throw createSdkError(ErrorCode.Conflict, "errors.migration_source_changed");
    }
    if (!progress) {
      const step: MigrationStep = {
        datasetRef: owner.datasetId, sourceRef: owner.activeDataPointer, targetRef: `${owner.ownershipKey}:v${input.targetSchemaVersion}:cand:${input.operationId}`,
        from: owner.schemaVersion, to: input.targetSchemaVersion, operationId: input.operationId,
      };
      const preflight = await input.migration.preflight(step, call);
      if (!preflight.supported) throw createSdkError(ErrorCode.InvalidContract, preflight.reasonCode ?? "errors.migration_unsupported");
      await this.store.commit({ preconditions: [source, { ...progressKey, expectedVersion: null }], mutations: [{
        ...progressKey, op: "put", value: { step, sourceVersion: row.version, batchSize: input.batchSize, totalWritten: 0,
          readyToVerify: false } satisfies MigrationProgress,
      }] }, call);
      progress = await this.store.read<MigrationProgress>(progressKey, call);
      if (!progress) throw createSdkError(ErrorCode.NotFound, "errors.migration_progress_missing");
    }
    const step = progress.value.step;
    let batchesRun = 0;
    while (!progress.value.readyToVerify) {
      const { cursor, totalWritten } = progress.value;
      if (input.maxBatchesBeforeInterrupt !== undefined && batchesRun >= input.maxBatchesBeforeInterrupt) {
        return { completed: false, totalWritten, ...(cursor ? { nextCursor: cursor } : {}), ownership: owner };
      }
      const batchId = digestStructured([progressKey.key, cursor ?? null]);
      const batch = { collection: MIGRATION_BATCH_COLLECTION, key: `${progressKey.key}:${batchId}` };
      if (await this.store.read(batch, call)) throw createSdkError(ErrorCode.Conflict, "errors.migration_cursor_cycle");
      call.signal.throwIfAborted();
      await this.store.commit({ preconditions: [source, { ...progressKey, expectedVersion: progress.version }], mutations: [] }, call);
      const { written, next, receiptRef } = await input.migration.migrateBatch({ ...step, ...(cursor ? { cursor } : {}), limit: input.batchSize, batchId }, call);
      if (next !== undefined && (typeof next !== "string" || next.length === 0 || next.length > 4096 || next === cursor)) {
        throw createSdkError(ErrorCode.InvalidContract, "errors.migration_cursor_invalid");
      }
      if (typeof receiptRef !== "string" || !receiptRef || receiptRef.length > 4096 || !Number.isSafeInteger(written) || written < 0 ||
          written > input.batchSize || !Number.isSafeInteger(totalWritten + written)) {
        throw createSdkError(ErrorCode.InvalidContract, "errors.migration_batch_receipt_invalid");
      }
      const nextProgress: MigrationProgress = { step, sourceVersion: row.version, batchSize: input.batchSize,
        ...(next === undefined ? {} : { cursor: next }), totalWritten: totalWritten + written, readyToVerify: next === undefined };
      await this.store.commit({ preconditions: [source, { ...progressKey, expectedVersion: progress.version }, { ...batch, expectedVersion: null }],
        mutations: [{ ...progressKey, op: "put", value: nextProgress }, { ...batch, op: "put", value: { receiptDigest: digestStructured(receiptRef), written } }] }, call);
      progress = await this.store.read<MigrationProgress>(progressKey, call);
      if (!progress) throw createSdkError(ErrorCode.NotFound, "errors.migration_progress_missing");
      if (progress.value.switched) return { completed: true, totalWritten: progress.value.totalWritten, ownership: progress.value.switched };
      batchesRun++;
    }

    const verification = await input.migration.verify(step, call);
    if (!verification.passed) {
      throw createSdkError(ErrorCode.InvalidContract, "errors.migration_verification_failed", {
        args: { checksRef: verification.checksRef },
      });
    }

    const switched: PluginDatasetOwnership = {
      ...owner,
      schemaVersion: input.targetSchemaVersion,
      activeDataPointer: step.targetRef,
      postSwitchWrites: 0,
    };
    await this.store.commit(
      {
        preconditions: [source, { ...progressKey, expectedVersion: progress.version }],
        mutations: [{ ...dataset, op: "put", value: switched },
          { ...progressKey, op: "put", value: { ...progress.value, switched } }],
      },
      call,
    );
    return { completed: true, totalWritten: progress.value.totalWritten, ownership: switched };
  }

  private async deleteMigrationRecords(ownershipKey: string, call: Call): Promise<void> {
    const prefix = `${digestStructured(ownershipKey)}:`;
    for (const collection of [MIGRATION_COLLECTION, MIGRATION_BATCH_COLLECTION]) {
      let cursor: string | undefined;
      do {
        const page = await this.store.scan({ collection, prefix, limit: 100, ...(cursor ? { cursor } : {}) }, call);
        if (page.items.length) await this.store.commit({
          preconditions: page.items.map(({ key, version }) => ({ collection, key, expectedVersion: version })),
          mutations: page.items.map(({ key }) => ({ collection, key, op: "delete" })),
        }, call);
        cursor = page.next;
      } while (cursor);
    }
  }

  async recordPostSwitchWrite(ownershipKey: string, call: Call): Promise<void> {
    const key = { collection: DATASET_COLLECTION, key: ownershipKey };
    for (let attempt = 0; ; attempt++) {
      const row = await this.store.read<PluginDatasetOwnership>(key, call);
      if (!row || row.value.workspaceUid !== (call.scope.workspaceUid ?? call.scope.workspaceId) || row.value.status !== "active") {
        throw createSdkError(ErrorCode.Denied, "errors.dataset_not_active");
      }
      try {
        await this.store.commit({ preconditions: [{ ...key, expectedVersion: row.version }],
          mutations: [{ ...key, op: "put", value: { ...row.value, postSwitchWrites: row.value.postSwitchWrites + 1 } }] }, call);
        return;
      } catch (error) {
        if (attempt >= 7 || !(error instanceof SdkError && error.code === ErrorCode.Conflict)) throw error;
      }
    }
  }

  /**
   * Safe rollback check: refuses blind pointer rollback when new writes occurred
   * after version switch and no safe reverse migration path is provided (T84).
   */
  async rollbackDataset(input: {
    readonly ownershipKey: string;
    readonly previousPointer: string;
    readonly previousSchemaVersion: number;
    readonly canPreservePostSwitchWrites: boolean;
  }, call: Call): Promise<PluginDatasetOwnership> {
    const row = await this.store.read<PluginDatasetOwnership>({ collection: DATASET_COLLECTION, key: input.ownershipKey }, call);
    if (!row || row.value.workspaceUid !== (call.scope.workspaceUid ?? call.scope.workspaceId)) {
      throw createSdkError(ErrorCode.NotFound, "errors.dataset_not_found");
    }
    if (row.value.status !== "active") throw createSdkError(ErrorCode.Denied, "errors.dataset_not_active");
    if (row.value.postSwitchWrites > 0 && !input.canPreservePostSwitchWrites) {
      throw createSdkError(ErrorCode.Conflict, "errors.unsafe_rollback_post_switch_writes", {
        args: { postSwitchWrites: row.value.postSwitchWrites },
      });
    }
    const rolled: PluginDatasetOwnership = {
      ...row.value,
      schemaVersion: input.previousSchemaVersion,
      activeDataPointer: input.previousPointer,
    };
    await this.store.commit(
      {
        preconditions: [{ collection: DATASET_COLLECTION, key: input.ownershipKey, expectedVersion: row.version }],
        mutations: [{ collection: DATASET_COLLECTION, op: "put", key: input.ownershipKey, value: rolled }],
      },
      call,
    );
    return rolled;
  }

  /**
   * Seal dataset on uninstall and schedule unattended host purge (T85, T86).
   * `retentionDays = 0` immediately blocks recovery and marks purge due now.
   */
  async uninstallDataset(input: DatasetUninstall, call: Call): Promise<{ readonly ownership: PluginDatasetOwnership; readonly purgeJob: PurgeJobRecord }> {
    const plan = await this.prepareDatasetUninstall(input, call);
    if (plan.transaction) await this.store.commit(plan.transaction, call);
    const persisted = await this.store.read<PurgeJobRecord>({ collection: PURGE_COLLECTION, key: plan.purgeJob.jobId }, call);
    if (!persisted) throw createSdkError(ErrorCode.NotFound, "errors.dataset_purge_job_missing");
    return { ownership: plan.ownership, purgeJob: (await this.applyPendingKeyCutoff(plan.ownership, persisted, call)).value };
  }

  async prepareDatasetUninstall(input: DatasetUninstall, call: Call, at = this.now()): Promise<{
    readonly ownership: PluginDatasetOwnership; readonly purgeJob: PurgeJobRecord; readonly transaction?: StateCommit;
  }> {
    const row = await this.store.read<PluginDatasetOwnership>({ collection: DATASET_COLLECTION, key: input.ownershipKey }, call);
    if (!row || row.value.workspaceUid !== (call.scope.workspaceUid ?? call.scope.workspaceId)) {
      throw createSdkError(ErrorCode.NotFound, "errors.dataset_not_found");
    }
    const jobId = purgeJobId(input.ownershipKey);
    const previous = await this.store.read<PurgeJobRecord>({ collection: PURGE_COLLECTION, key: jobId }, call);
    if (previous) return { ownership: row.value, purgeJob: previous.value };
    if (row.value.status !== "active") throw createSdkError(ErrorCode.Denied, "errors.dataset_not_active");
    const configuredDays = this.retentionDays(row.value.workspaceUid) ?? DEFAULT_PLUGIN_DATA_CONFIG.uninstall_retention_days;
    const requestedDays = input.retentionDays ?? configuredDays;
    const effectiveDays = row.value.kind === "rebuildable" ? 0 : Math.min(requestedDays, configuredDays);
    const purgeAt = at + effectiveDays * DAY_MS;
    if (!Number.isSafeInteger(requestedDays) || requestedDays < 0 || requestedDays > MAX_PLUGIN_UNINSTALL_RETENTION_DAYS ||
        !Number.isSafeInteger(effectiveDays) || effectiveDays < 0 || !Number.isSafeInteger(purgeAt) || !input.backendIds.length) {
      throw createSdkError(ErrorCode.InvalidContract, "errors.invalid_dataset_purge_policy");
    }
    const nextRevSeq = row.value.revocationSeq + 1;

    const updated: PluginDatasetOwnership = {
      ...row.value,
      status: effectiveDays === 0 ? "purging" : "sealed",
      revocationSeq: nextRevSeq,
      uninstalledAt: at,
      purgeAt,
    };
    const backendChecks: Record<string, "pending" | "verified" | "failed"> = {};
    for (const b of input.backendIds) backendChecks[b] = "pending";
    const purgeJob: PurgeJobRecord = {
      jobId,
      ownershipKey: input.ownershipKey,
      workspaceUid: row.value.workspaceUid,
      installationId: row.value.installationId,
      purgeAt,
      revocationSeq: nextRevSeq,
      state: effectiveDays === 0 ? "access_blocked_pending_backends" : "scheduled",
      backendChecks,
      keyCutoffPending: true,
    };

    return { ownership: updated, purgeJob, transaction: {
        preconditions: [
          { collection: DATASET_COLLECTION, key: input.ownershipKey, expectedVersion: row.version },
          { collection: PURGE_COLLECTION, key: jobId, expectedVersion: null },
        ],
        mutations: [
          { collection: DATASET_COLLECTION, op: "put", key: input.ownershipKey, value: updated },
          { collection: PURGE_COLLECTION, op: "put", key: jobId, value: purgeJob },
        ],
    } };
  }

  /**
   * Shorten sealed retention from original `uninstalledAt` (never extends an already shorter deadline! T95).
   */
  async shortenRetention(input: {
    readonly ownershipKey: string;
    readonly newRetentionDays: number;
  }, call: Call): Promise<PluginDatasetOwnership> {
    if (!Number.isSafeInteger(input.newRetentionDays) || input.newRetentionDays < 0 ||
        input.newRetentionDays > MAX_PLUGIN_UNINSTALL_RETENTION_DAYS) {
      throw createSdkError(ErrorCode.InvalidContract, "errors.invalid_dataset_purge_policy");
    }
    const row = await this.store.read<PluginDatasetOwnership>({ collection: DATASET_COLLECTION, key: input.ownershipKey }, call);
    if (!row || row.value.workspaceUid !== (call.scope.workspaceUid ?? call.scope.workspaceId) ||
        row.value.uninstalledAt === undefined || row.value.status === "purged") {
      throw createSdkError(ErrorCode.NotFound, "errors.sealed_dataset_not_found");
    }
    const policyDays = this.retentionDays(row.value.workspaceUid);
    const candidatePurgeAt = row.value.uninstalledAt + Math.min(input.newRetentionDays, policyDays ?? Infinity) * DAY_MS;
    const effectivePurgeAt =
      row.value.purgeAt !== undefined ? Math.min(row.value.purgeAt, candidatePurgeAt) : candidatePurgeAt;

    const expiredNow = this.now() >= effectivePurgeAt;
    const jobKey = { collection: PURGE_COLLECTION, key: purgeJobId(input.ownershipKey) };
    const matchingJob = await this.store.read<PurgeJobRecord>(jobKey, call);
    if (!matchingJob) throw createSdkError(ErrorCode.NotFound, "errors.dataset_purge_job_missing");
    if (effectivePurgeAt === row.value.purgeAt) {
      await this.applyPendingKeyCutoff(row.value, matchingJob, call);
      return row.value;
    }

    const updated: PluginDatasetOwnership = {
      ...row.value,
      purgeAt: effectivePurgeAt,
      revocationSeq: row.value.revocationSeq + 1,
      status: expiredNow ? "purging" : row.value.status,
    };
    await this.store.commit(
      {
        preconditions: [
          { collection: DATASET_COLLECTION, key: input.ownershipKey, expectedVersion: row.version },
          { ...jobKey, expectedVersion: matchingJob.version },
        ],
        mutations: [
          { collection: DATASET_COLLECTION, op: "put", key: input.ownershipKey, value: updated },
          { ...jobKey, op: "put", value: { ...matchingJob.value, purgeAt: effectivePurgeAt, revocationSeq: updated.revocationSeq,
            state: expiredNow ? "access_blocked_pending_backends" : matchingJob.value.state,
            keyCutoffPending: true } satisfies PurgeJobRecord },
        ],
      },
      call,
    );
    const persisted = await this.store.read<PurgeJobRecord>(jobKey, call);
    if (!persisted) throw createSdkError(ErrorCode.NotFound, "errors.dataset_purge_job_missing");
    await this.applyPendingKeyCutoff(updated, persisted, call);
    return updated;
  }

  /**
   * Authorized recovery before `purgeAt` (strictly refused once `now >= purgeAt`! T86).
   */
  async recoverSealedDataset(input: {
    readonly ownershipKey: string;
    readonly newInstallationId: string;
  }, call: Call): Promise<PluginDatasetOwnership> {
    const row = await this.store.read<PluginDatasetOwnership>({ collection: DATASET_COLLECTION, key: input.ownershipKey }, call);
    if (!row || row.value.workspaceUid !== (call.scope.workspaceUid ?? call.scope.workspaceId)) {
      throw createSdkError(ErrorCode.NotFound, "errors.dataset_not_found");
    }
    const owner = row.value;
    if (owner.status !== "sealed") {
      throw createSdkError(ErrorCode.Expired, "errors.dataset_recovery_unavailable");
    }
    const policyDays = this.retentionDays(owner.workspaceUid);
    const policyCutoff = owner.uninstalledAt === undefined || policyDays === undefined ? Infinity :
      owner.uninstalledAt + policyDays * DAY_MS;
    if (this.now() >= Math.min(owner.purgeAt ?? Infinity, policyCutoff)) {
      throw createSdkError(ErrorCode.Expired, "errors.dataset_recovery_expired");
    }
    const purgeJob = await this.store.read<PurgeJobRecord>({ collection: PURGE_COLLECTION, key: purgeJobId(input.ownershipKey) }, call);
    if (!purgeJob || purgeJob.value.keyCutoffPending) throw createSdkError(ErrorCode.Conflict, "errors.dataset_key_cutoff_pending");
    const newKey = `${owner.workspaceUid}:${owner.pluginId}:${owner.instanceId}:${input.newInstallationId}:${owner.datasetId}`;
    const recovered: PluginDatasetOwnership = {
      ...owner,
      ownershipKey: newKey,
      installationId: input.newInstallationId,
      status: "active",
      revocationSeq: 0,
      keyScope: `plugin_data:${newKey}`,
    };
    await this.store.commit(
      {
        preconditions: [{ collection: DATASET_COLLECTION, key: input.ownershipKey, expectedVersion: row.version }],
        mutations: [
          { collection: DATASET_COLLECTION, op: "put", key: input.ownershipKey, value: { ...owner, status: "purging", purgeAt: this.now() } },
          { collection: DATASET_COLLECTION, op: "put", key: newKey, value: recovered },
        ],
      },
      call,
    );
    return recovered;
  }

  /**
   * Unattended host-driven expiration purger (works without plugin code, admin login, or model budget! T86, T87).
   * Marks `"verified_purged"` ONLY when EVERY backend confirms deletion AND passes post-delete verification!
   */
  async runUnattendedPurgeSweep(
    backends: readonly PurgeBackendAdapter[],
    call: Call,
  ): Promise<{ readonly verifiedPurged: readonly string[]; readonly pendingBacklog: readonly string[] }> {
    const currentMs = this.now();
    const backendMap = new Map(backends.map((b) => [b.backendId, b]));
    const verifiedPurged: string[] = [];
    const pendingBacklog: string[] = [];
    for await (const pending of this.scanPurgeJobs(call)) {
      let row = pending;
      let job = row.value;
      if (job.state === "verified_purged") continue;
      const ownerKey = { collection: DATASET_COLLECTION, key: job.ownershipKey };
      let ownerRow = await this.store.read<PluginDatasetOwnership>(ownerKey, call);
      if (!ownerRow) {
        pendingBacklog.push(job.jobId);
        continue;
      }
      try {
        const retentionDays = this.retentionDays(ownerRow.value.workspaceUid);
        if (retentionDays !== undefined && ownerRow.value.uninstalledAt !== undefined &&
            ownerRow.value.uninstalledAt + retentionDays * DAY_MS < job.purgeAt) {
          const workspaceUid = ownerRow.value.workspaceUid;
          const workspaceCall = { ...call, scope: { ...call.scope, workspaceId: String(workspaceUid), workspaceUid } };
          // Reuse the manual shortening operation so startup reconciliation
          // records the earlier deadline before contacting the key service.
          await this.shortenRetention({ ownershipKey: job.ownershipKey, newRetentionDays: retentionDays }, workspaceCall);
          const refreshed = await this.store.read<PurgeJobRecord>({ collection: PURGE_COLLECTION, key: job.jobId }, call);
          ownerRow = await this.store.read<PluginDatasetOwnership>(ownerKey, call);
          if (!refreshed || !ownerRow || refreshed.value.state === "verified_purged") continue;
          row = refreshed;
          job = row.value;
        }
        if (currentMs < job.purgeAt && !job.keyCutoffPending) continue;
        if (job.keyCutoffPending) {
          row = await this.applyPendingKeyCutoff(ownerRow.value, row, call);
          job = row.value;
        } else {
          await this.onDestroyKey?.(ownerRow.value.keyScope);
        }
      } catch (error) {
        call.signal.throwIfAborted();
        if (error instanceof SdkError && error.code === ErrorCode.LostLease) throw error;
        pendingBacklog.push(job.jobId);
        continue;
      }
      if (currentMs < job.purgeAt) continue;

      const owner = ownerRow.value;
      const nextChecks: Record<string, "pending" | "verified" | "failed"> = { ...job.backendChecks };
      let lastError: string | undefined;

      for (const backendId of Object.keys(nextChecks)) {
        if (nextChecks[backendId] === "verified") continue;
        const adapter = backendMap.get(backendId);
        if (!adapter) {
          nextChecks[backendId] = "failed";
          lastError = `backend_offline:${backendId}`;
          continue;
        }
        try {
          await adapter.deleteScope({
            scope: owner.keyScope,
            locations: owner.storageLocations,
          });
          const clean = await adapter.verifyPurged({
            scope: owner.keyScope,
            locations: owner.storageLocations,
          });
          nextChecks[backendId] = clean ? "verified" : "failed";
          if (!clean) lastError = `backend_residual_found:${backendId}`;
        } catch (err) {
          nextChecks[backendId] = "failed";
          lastError = err instanceof Error ? err.message : String(err);
        }
      }

      let allVerified = Object.values(nextChecks).every((s) => s === "verified");
      if (allVerified) {
        try {
          await this.deleteMigrationRecords(owner.ownershipKey, call);
        } catch (error) {
          call.signal.throwIfAborted();
          if (error instanceof SdkError && error.code === ErrorCode.LostLease) throw error;
          allVerified = false;
          lastError = "migration_state_cleanup_failed";
        }
      }
      const nextJob: PurgeJobRecord = {
        ...job,
        state: allVerified ? "verified_purged" : "access_blocked_pending_backends",
        backendChecks: nextChecks,
        ...(lastError ? { lastError } : {}),
      };

      try {
        await this.store.commit(
          {
            preconditions: [
              { collection: PURGE_COLLECTION, key: job.jobId, expectedVersion: row.version },
              { collection: DATASET_COLLECTION, key: job.ownershipKey, expectedVersion: ownerRow.version },
            ],
            mutations: [
              { collection: PURGE_COLLECTION, op: "put", key: job.jobId, value: nextJob },
              { collection: DATASET_COLLECTION, op: "put", key: owner.ownershipKey,
                value: { ...owner, status: allVerified ? "purged" : "purging" } satisfies PluginDatasetOwnership },
            ],
          },
          call,
        );
      } catch (error) {
        if (error instanceof SdkError && error.code === ErrorCode.Conflict) continue;
        throw error;
      }

      if (allVerified) verifiedPurged.push(job.jobId);
      else pendingBacklog.push(job.jobId);
    }

    return { verifiedPurged, pendingBacklog };
  }

  private async applyPendingKeyCutoff(owner: PluginDatasetOwnership, row: StateRow<PurgeJobRecord>, call: Call): Promise<StateRow<PurgeJobRecord>> {
    if (!row.value.keyCutoffPending) return row;
    // Persist logical revocation and the deadline before contacting the key
    // service. An interrupted uninstall leaves a job the host can resume.
    if (this.now() >= row.value.purgeAt) await this.onDestroyKey?.(owner.keyScope);
    else await this.onShortenKeyExpiry?.(owner.keyScope, row.value.purgeAt);
    const { keyCutoffPending: _pending, ...confirmed } = row.value;
    const key = { collection: PURGE_COLLECTION, key: row.key };
    try {
      await this.store.commit({
        preconditions: [{ ...key, expectedVersion: row.version }],
        mutations: [{ ...key, op: "put", value: confirmed }],
      }, call);
    } catch (error) {
      if (!(error instanceof SdkError && error.code === ErrorCode.Conflict)) throw error;
      // An unattended sweep can confirm the same cutoff during the key call.
      // Keep its latest backend progress and reject any other revocation.
      const winner = await this.store.read<PurgeJobRecord>(key, call);
      if (!winner || winner.version <= row.version || winner.value.keyCutoffPending !== undefined ||
          winner.value.jobId !== confirmed.jobId || winner.value.workspaceUid !== confirmed.workspaceUid ||
          winner.value.ownershipKey !== confirmed.ownershipKey || winner.value.installationId !== confirmed.installationId ||
          winner.value.revocationSeq !== confirmed.revocationSeq || winner.value.purgeAt !== confirmed.purgeAt) throw error;
      return winner;
    }
    const next = await this.store.read<PurgeJobRecord>(key, call);
    if (!next) throw createSdkError(ErrorCode.NotFound, "errors.dataset_purge_job_missing");
    return next;
  }

  async getPurgeSummary(call: Call): Promise<{ readonly pending: number; readonly verified: number }> {
    const workspace = call.scope.workspaceUid ?? call.scope.workspaceId;
    let pending = 0;
    let verified = 0;
    for await (const { value } of this.scanPurgeJobs(call)) {
      if (value.workspaceUid !== workspace) continue;
      if (value.state === "verified_purged") verified++;
      else pending++;
    }
    return { pending, verified };
  }

  async listDatasetsForInstallation(
    installationId: string,
    call: Call,
  ): Promise<readonly { readonly ownership: PluginDatasetOwnership; readonly purgeJob?: PurgeJobRecord }[]> {
    const workspace = call.scope.workspaceUid ?? call.scope.workspaceId;
    const prefix = `${workspace}:`;
    const results: { readonly ownership: PluginDatasetOwnership; readonly purgeJob?: PurgeJobRecord }[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.store.scan<PluginDatasetOwnership>(
        { collection: DATASET_COLLECTION, prefix, ...(cursor ? { cursor } : {}), limit: 200 },
        call,
      );
      for (const item of page.items) {
        if (item.value.installationId !== installationId) continue;
        const job = await this.store.read<PurgeJobRecord>({ collection: PURGE_COLLECTION, key: purgeJobId(item.value.ownershipKey) }, call);
        results.push({ ownership: item.value, ...(job ? { purgeJob: job.value } : {}) });
      }
      cursor = page.next;
    } while (cursor);
    return results;
  }

  private async *scanPurgeJobs(call: Call) {
    let cursor: string | undefined;
    do {
      const page = await this.store.scan<PurgeJobRecord>(
        { collection: PURGE_COLLECTION, ...(cursor ? { cursor } : {}), limit: 500 }, call,
      );
      yield* page.items;
      cursor = page.next;
    } while (cursor);
  }
}

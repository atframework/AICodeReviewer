import { randomUUID } from "node:crypto";

import {
  createSdkError,
  ErrorCode,
  type Call,
  type WorkspaceUid,
} from "@aicr/plugin-sdk";
import type {
  DataMigration,
  MigrationStep,
  StateStore,
  StorageCapabilityReport,
} from "@aicr/plugin-sdk/contracts/storage";

const DATASET_COLLECTION = "plugin_dataset";
const MIGRATION_COLLECTION = "migration_step";
const PURGE_COLLECTION = "purge_job";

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
  private readonly onShortenKeyExpiry?: (scope: string, cutoffMs: number) => void;
  private readonly onDestroyKey?: (scope: string) => void;

  constructor(options: {
    readonly store: StateStore;
    readonly now?: () => number;
    readonly onShortenKeyExpiry?: (scope: string, cutoffMs: number) => void;
    readonly onDestroyKey?: (scope: string) => void;
  }) {
    this.store = options.store;
    this.now = options.now ?? Date.now;
    if (options.onShortenKeyExpiry) this.onShortenKeyExpiry = options.onShortenKeyExpiry;
    if (options.onDestroyKey) this.onDestroyKey = options.onDestroyKey;
  }

  async registerDataset(input: {
    readonly workspaceUid: WorkspaceUid;
    readonly pluginId: string;
    readonly instanceId: string;
    readonly installationId: string;
    readonly datasetId: string;
    readonly kind: "durable" | "rebuildable";
    readonly schemaVersion: number;
    readonly storageLocations: readonly string[];
  }, call: Call): Promise<PluginDatasetOwnership> {
    const ownershipKey = `${input.workspaceUid}:${input.pluginId}:${input.instanceId}:${input.installationId}:${input.datasetId}`;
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
    await this.store.commit(
      {
        preconditions: [{ collection: DATASET_COLLECTION, key: ownershipKey, expectedVersion: null }],
        mutations: [{ collection: DATASET_COLLECTION, op: "put", key: ownershipKey, value: record }],
      },
      call,
    );
    return record;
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
    const row = await this.store.read<PluginDatasetOwnership>({ collection: DATASET_COLLECTION, key: input.ownershipKey }, call);
    if (!row || row.value.status !== "active") {
      throw createSdkError(ErrorCode.Denied, "errors.dataset_not_active", { args: { ownershipKey: input.ownershipKey } });
    }
    const owner = row.value;
    const step: MigrationStep = {
      datasetRef: owner.datasetId,
      sourceRef: owner.activeDataPointer,
      targetRef: `${owner.ownershipKey}:v${input.targetSchemaVersion}:cand:${input.operationId}`,
      from: owner.schemaVersion,
      to: input.targetSchemaVersion,
      operationId: input.operationId,
    };

    const pre = await input.migration.preflight(step, call);
    if (!pre.supported) {
      throw createSdkError(ErrorCode.InvalidContract, pre.reasonCode ?? "errors.migration_unsupported");
    }

    const progressKey = `${input.ownershipKey}:${input.operationId}`;
    const prevProgress = await this.store.read<{ readonly cursor?: string; readonly totalWritten: number }>(
      { collection: MIGRATION_COLLECTION, key: progressKey },
      call,
    );
    let cursor = prevProgress?.value.cursor;
    let totalWritten = prevProgress?.value.totalWritten ?? 0;
    let batchesRun = 0;

    while (true) {
      if (input.maxBatchesBeforeInterrupt !== undefined && batchesRun >= input.maxBatchesBeforeInterrupt) {
        return { completed: false, totalWritten, ...(cursor ? { nextCursor: cursor } : {}), ownership: owner };
      }
      const batchId = `${input.operationId}:${owner.datasetId}:${step.from}->${step.to}:${cursor ?? "start"}`;
      const res = await input.migration.migrateBatch({ ...step, ...(cursor ? { cursor } : {}), limit: input.batchSize, batchId }, call);
      totalWritten += res.written;
      cursor = res.next;
      batchesRun += 1;

      const progressRow = await this.store.read<{ readonly cursor?: string; readonly totalWritten: number }>(
        { collection: MIGRATION_COLLECTION, key: progressKey },
        call,
      );
      await this.store.commit(
        {
          preconditions: [{ collection: MIGRATION_COLLECTION, key: progressKey, expectedVersion: progressRow ? progressRow.version : null }],
          mutations: [{ collection: MIGRATION_COLLECTION, op: "put", key: progressKey, value: { ...(cursor ? { cursor } : {}), totalWritten } }],
        },
        call,
      );

      if (!cursor) break;
    }

    const verification = await input.migration.verify(step, call);
    if (!verification.passed) {
      throw createSdkError(ErrorCode.InvalidContract, "errors.migration_verification_failed", {
        args: { checksRef: verification.checksRef },
      });
    }

    // Re-read ownership to ensure no revocation or concurrent write invalidated our migration.
    const latest = await this.store.read<PluginDatasetOwnership>({ collection: DATASET_COLLECTION, key: input.ownershipKey }, call);
    if (!latest || latest.value.revocationSeq !== owner.revocationSeq || latest.value.status !== "active") {
      throw createSdkError(ErrorCode.Conflict, "errors.migration_revoked_midflight");
    }

    const switched: PluginDatasetOwnership = {
      ...latest.value,
      schemaVersion: input.targetSchemaVersion,
      activeDataPointer: step.targetRef,
      postSwitchWrites: 0,
    };
    await this.store.commit(
      {
        preconditions: [{ collection: DATASET_COLLECTION, key: input.ownershipKey, expectedVersion: latest.version }],
        mutations: [{ collection: DATASET_COLLECTION, op: "put", key: input.ownershipKey, value: switched }],
      },
      call,
    );
    return { completed: true, totalWritten, ownership: switched };
  }

  async recordPostSwitchWrite(ownershipKey: string, call: Call): Promise<void> {
    const row = await this.store.read<PluginDatasetOwnership>({ collection: DATASET_COLLECTION, key: ownershipKey }, call);
    if (!row || row.value.status !== "active") {
      throw createSdkError(ErrorCode.Denied, "errors.dataset_not_active");
    }
    await this.store.commit(
      {
        preconditions: [{ collection: DATASET_COLLECTION, key: ownershipKey, expectedVersion: row.version }],
        mutations: [{ collection: DATASET_COLLECTION, op: "put", key: ownershipKey, value: { ...row.value, postSwitchWrites: row.value.postSwitchWrites + 1 } }],
      },
      call,
    );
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
    if (!row) throw createSdkError(ErrorCode.NotFound, "errors.dataset_not_found");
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
  async uninstallDataset(input: {
    readonly ownershipKey: string;
    readonly retentionDays: number;
    readonly backendIds: readonly string[];
  }, call: Call): Promise<{ readonly ownership: PluginDatasetOwnership; readonly purgeJob: PurgeJobRecord }> {
    const row = await this.store.read<PluginDatasetOwnership>({ collection: DATASET_COLLECTION, key: input.ownershipKey }, call);
    if (!row) throw createSdkError(ErrorCode.NotFound, "errors.dataset_not_found");
    const at = this.now();
    const effectiveDays = row.value.kind === "rebuildable" ? 0 : input.retentionDays;
    const purgeAt = at + effectiveDays * 86_400_000;
    const nextRevSeq = row.value.revocationSeq + 1;

    this.onShortenKeyExpiry?.(row.value.keyScope, purgeAt);
    if (effectiveDays === 0) {
      this.onDestroyKey?.(row.value.keyScope);
    }

    const updated: PluginDatasetOwnership = {
      ...row.value,
      status: effectiveDays === 0 ? "purging" : "sealed",
      revocationSeq: nextRevSeq,
      uninstalledAt: at,
      purgeAt,
    };
    const jobId = `purge-${randomUUID()}`;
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
    };

    await this.store.commit(
      {
        preconditions: [{ collection: DATASET_COLLECTION, key: input.ownershipKey, expectedVersion: row.version }],
        mutations: [
          { collection: DATASET_COLLECTION, op: "put", key: input.ownershipKey, value: updated },
          { collection: PURGE_COLLECTION, op: "put", key: jobId, value: purgeJob },
        ],
      },
      call,
    );
    return { ownership: updated, purgeJob };
  }

  /**
   * Shorten sealed retention from original `uninstalledAt` (never extends an already shorter deadline! T95).
   */
  async shortenRetention(input: {
    readonly ownershipKey: string;
    readonly newRetentionDays: number;
  }, call: Call): Promise<PluginDatasetOwnership> {
    const row = await this.store.read<PluginDatasetOwnership>({ collection: DATASET_COLLECTION, key: input.ownershipKey }, call);
    if (!row || row.value.uninstalledAt === undefined) {
      throw createSdkError(ErrorCode.NotFound, "errors.sealed_dataset_not_found");
    }
    const candidatePurgeAt = row.value.uninstalledAt + input.newRetentionDays * 86_400_000;
    const effectivePurgeAt =
      row.value.purgeAt !== undefined ? Math.min(row.value.purgeAt, candidatePurgeAt) : candidatePurgeAt;

    this.onShortenKeyExpiry?.(row.value.keyScope, effectivePurgeAt);
    const expiredNow = this.now() >= effectivePurgeAt;
    if (expiredNow) {
      this.onDestroyKey?.(row.value.keyScope);
    }

    const updated: PluginDatasetOwnership = {
      ...row.value,
      purgeAt: effectivePurgeAt,
      revocationSeq: row.value.revocationSeq + 1,
      status: expiredNow ? "purging" : row.value.status,
    };
    const jobs = await this.store.scan<PurgeJobRecord>({ collection: PURGE_COLLECTION, limit: 500 }, call);
    const matchingJob = jobs.items.find((j) => j.value.ownershipKey === input.ownershipKey);

    await this.store.commit(
      {
        preconditions: [{ collection: DATASET_COLLECTION, key: input.ownershipKey, expectedVersion: row.version }],
        mutations: [
          { collection: DATASET_COLLECTION, op: "put", key: input.ownershipKey, value: updated },
          ...(matchingJob
            ? [{ collection: PURGE_COLLECTION, op: "put" as const, key: matchingJob.key, value: { ...matchingJob.value, purgeAt: effectivePurgeAt } }]
            : []),
        ],
      },
      call,
    );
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
    if (!row) throw createSdkError(ErrorCode.NotFound, "errors.dataset_not_found");
    const owner = row.value;
    if (owner.status !== "sealed") {
      throw createSdkError(ErrorCode.Expired, "errors.dataset_recovery_unavailable");
    }
    if (owner.purgeAt !== undefined && this.now() >= owner.purgeAt) {
      throw createSdkError(ErrorCode.Expired, "errors.dataset_recovery_expired");
    }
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
    const jobs = await this.store.scan<PurgeJobRecord>({ collection: PURGE_COLLECTION, limit: 500 }, call);

    const verifiedPurged: string[] = [];
    const pendingBacklog: string[] = [];

    for (const row of jobs.items) {
      const job = row.value;
      if (job.state === "verified_purged") continue;
      if (currentMs < job.purgeAt) continue;

      const ownerRow = await this.store.read<PluginDatasetOwnership>({ collection: DATASET_COLLECTION, key: job.ownershipKey }, call);
      const owner = ownerRow?.value;
      if (owner) {
        this.onDestroyKey?.(owner.keyScope);
      }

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
            scope: owner?.keyScope ?? job.ownershipKey,
            locations: owner?.storageLocations ?? [],
          });
          const clean = await adapter.verifyPurged({
            scope: owner?.keyScope ?? job.ownershipKey,
            locations: owner?.storageLocations ?? [],
          });
          nextChecks[backendId] = clean ? "verified" : "failed";
          if (!clean) lastError = `backend_residual_found:${backendId}`;
        } catch (err) {
          nextChecks[backendId] = "failed";
          lastError = err instanceof Error ? err.message : String(err);
        }
      }

      const allVerified = Object.values(nextChecks).every((s) => s === "verified");
      const nextJob: PurgeJobRecord = {
        ...job,
        state: allVerified ? "verified_purged" : "access_blocked_pending_backends",
        backendChecks: nextChecks,
        ...(lastError ? { lastError } : {}),
      };

      await this.store.commit(
        {
          preconditions: [{ collection: PURGE_COLLECTION, key: job.jobId, expectedVersion: row.version }],
          mutations: [
            { collection: PURGE_COLLECTION, op: "put", key: job.jobId, value: nextJob },
            ...(ownerRow && owner
              ? [{
                  collection: DATASET_COLLECTION,
                  op: "put" as const,
                  key: owner.ownershipKey,
                  value: { ...owner, status: allVerified ? ("purged" as const) : ("purging" as const) },
                }]
              : []),
          ],
        },
        call,
      );

      if (allVerified) verifiedPurged.push(job.jobId);
      else pendingBacklog.push(job.jobId);
    }

    return { verifiedPurged, pendingBacklog };
  }
}

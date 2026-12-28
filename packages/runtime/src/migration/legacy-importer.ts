import { createHash } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { Call } from "@aicr/plugin-sdk";
import type { StateMutation, StateStore } from "@aicr/plugin-sdk/contracts/storage";

/**
 * Standalone offline legacy archive, selective read-only importer, and cutover/rollback
 * coordinator (P13, plan.md "全新部署与归档").
 *
 * Isolation rule: exported ONLY under `@aicr/runtime/migration` and NEVER imported by
 * normal online runtime entrypoints (`@aicr/runtime` main barrel or online server startup).
 */

export type ForbiddenLegacyRecordKind =
  | "legacy_session"
  | "executable_plugin"
  | "secret"
  | "expired_detail"
  | "unconfirmed_delivery";

export interface LegacyKnowledgeRecord {
  readonly sourceId: string;
  readonly version: string;
  readonly legacyWorkspaceId: string;
  readonly title: string;
  readonly content: string;
  readonly sourceRepo?: string;
  readonly sourceRevision?: string;
  readonly sourcePath?: string;
}

export interface LegacyReviewHistoryRecord {
  readonly sourceId: string;
  readonly version: string;
  readonly legacyWorkspaceId: string;
  readonly repoRef: string;
  readonly revision: string;
  readonly summary: string;
  readonly findingsCount: number;
  readonly createdAtMs: number;
}

export interface LegacyDeliveryReceiptRecord {
  readonly receiptId: string;
  readonly channelId: string;
  readonly externalRef: string;
  readonly status: "delivered" | "failed" | "unknown";
  readonly recordedAtMs: number;
}

export interface LegacyForbiddenRecord {
  readonly kind: ForbiddenLegacyRecordKind;
  readonly sourceId: string;
  readonly version: string;
  readonly legacyWorkspaceId: string;
}

export interface LegacyArchiveInput {
  readonly archiveId: string;
  readonly legacySchemaVersion: string;
  readonly cutoverWatermark: string;
  readonly legacyConfigText: string;
  readonly knowledgeEntries: readonly LegacyKnowledgeRecord[];
  readonly reviewHistoryEntries: readonly LegacyReviewHistoryRecord[];
  readonly deliveryReceipts: readonly LegacyDeliveryReceiptRecord[];
  /**
   * Optional records present in a raw legacy export that must be rejected during
   * archive/import (7-day details, secrets, legacy sessions, executable plugins,
   * unconfirmed deliveries).
   */
  readonly forbiddenRecords?: readonly LegacyForbiddenRecord[];
}

export interface ArchiveFileDigest {
  readonly relativePath: string;
  readonly sha256: string;
  readonly bytes: number;
}

export interface LegacyArchiveManifest {
  readonly archiveId: string;
  readonly formatVersion: "legacy-archive-v1";
  readonly legacySchemaVersion: string;
  readonly cutoverWatermark: string;
  readonly createdAtIso: string;
  readonly excludedPermanentItems: {
    readonly executionDetailsExcluded: number;
    readonly secretsEscrowedSeparately: number;
  };
  readonly files: readonly ArchiveFileDigest[];
}

export interface ImportedKnowledgeEntry {
  readonly importKey: string;
  readonly archiveId: string;
  readonly targetWorkspaceUid: string;
  readonly sourceId: string;
  readonly version: string;
  readonly title: string;
  readonly content: string;
  readonly verificationStatus: "verified" | "pending_verification";
  readonly sourceCitation?: {
    readonly repo: string;
    readonly revision: string;
    readonly path: string;
  };
}

export interface ImportedReadOnlyReviewRecord {
  readonly importKey: string;
  readonly archiveId: string;
  readonly targetWorkspaceUid: string;
  readonly sourceId: string;
  readonly version: string;
  readonly repoRef: string;
  readonly revision: string;
  readonly summary: string;
  readonly findingsCount: number;
  readonly createdAtMs: number;
  readonly readOnlyHistory: true;
  readonly canPublish: false;
  readonly canReplay: false;
  readonly canLearnKnowledge: false;
}

export interface RejectedImportItem {
  readonly kind: ForbiddenLegacyRecordKind | "unmapped_workspace";
  readonly sourceId: string;
  readonly version: string;
  readonly reason: string;
}

export interface SelectiveImportPreview {
  readonly archiveId: string;
  readonly acceptedKnowledge: readonly ImportedKnowledgeEntry[];
  readonly acceptedHistory: readonly ImportedReadOnlyReviewRecord[];
  readonly duplicateKeys: readonly string[];
  readonly rejected: readonly RejectedImportItem[];
  readonly estimatedBytes: number;
}

export interface SelectiveImportTargetStore {
  hasImportKey(importKey: string): boolean | Promise<boolean>;
  saveImportedKnowledge(entry: ImportedKnowledgeEntry): void;
  saveImportedReviewHistory(record: ImportedReadOnlyReviewRecord): void;
  commit?(): Promise<void>;
}

// Keep historical evidence separate from live review runs, delivery jobs and
// Wiki entries. No live worker may interpret an imported row as executable.
export function createLegacyImportStore(state: StateStore, call: Call) {
  const collection = "legacy_import_entries";
  const workspace = call.scope.workspaceUid ?? call.scope.workspaceId;
  const prefix = `ws:${encodeURIComponent(workspace)}:`;
  const mutations: StateMutation[] = [];
  function stage(value: ImportedKnowledgeEntry | ImportedReadOnlyReviewRecord) {
    if (value.targetWorkspaceUid !== workspace) throw new Error("legacy_import_workspace_mismatch");
    mutations.push({ collection, key: prefix + value.importKey, op: "put", expectedVersion: null, value });
  }
  return {
    async hasImportKey(importKey: string) {
      return (await state.read({ collection, key: prefix + importKey }, call)) !== null;
    },
    saveImportedKnowledge: stage,
    saveImportedReviewHistory: stage,
    async commit() {
      if (!mutations.length) return;
      await state.commit({ preconditions: [], mutations }, call);
      mutations.length = 0;
    },
    async list(cursor?: string) {
      const page = await state.scan<ImportedKnowledgeEntry | ImportedReadOnlyReviewRecord>(
        { collection, prefix, limit: 100, ...(cursor ? { cursor } : {}) }, call,
      );
      return { entries: page.items.map((row) => row.value), next: page.next };
    },
  };
}

export class InMemorySelectiveImportStore implements SelectiveImportTargetStore {
  private readonly keys = new Set<string>();
  public readonly knowledge: ImportedKnowledgeEntry[] = [];
  public readonly history: ImportedReadOnlyReviewRecord[] = [];

  hasImportKey(importKey: string): boolean {
    return this.keys.has(importKey);
  }

  saveImportedKnowledge(entry: ImportedKnowledgeEntry): void {
    if (this.keys.has(entry.importKey)) return;
    this.keys.add(entry.importKey);
    this.knowledge.push(entry);
  }

  saveImportedReviewHistory(record: ImportedReadOnlyReviewRecord): void {
    if (this.keys.has(record.importKey)) return;
    this.keys.add(record.importKey);
    this.history.push(record);
  }
}

export interface CutoverLegacyState {
  readonly activeWriters: number;
  readonly inFlightRuns: readonly string[];
  readonly deferredRuns: readonly string[];
  readonly unconfirmedDeliveries: readonly string[];
  readonly inFlightMaintenanceJobs: readonly string[];
  readonly lastConsumedCursor: string;
  readonly drainRequired?: boolean;
}

export interface CutoverBoundaryRecord {
  readonly frozen: boolean;
  readonly watermark: string;
  readonly lastConsumedCursor: string;
  readonly unconfirmedDeliveries: readonly string[];
  readonly deferredRuns: readonly string[];
  readonly recordedAtIso: string;
}

export interface RollbackDrillInput {
  readonly newIngressPaused: boolean;
  readonly legacySchemaVersion: string;
  readonly newSchemaVersion: string;
  readonly newDbPath: string;
  readonly snapshotOutputPath: string;
  readonly newAcceptedRuns: readonly string[];
  readonly confirmedExternalEffects: readonly string[];
  readonly unknownDeliveryIntents: readonly string[];
}

export interface RollbackDrillResult {
  readonly rolledBack: boolean;
  readonly readOnlySnapshotPath: string;
  readonly readOnlySnapshotSha256: string;
  readonly legacyCannotReadNewSchema: true;
  readonly replayBlockedUnknownIntents: readonly string[];
  readonly newAcceptedRunCount: number;
  readonly confirmedExternalEffectCount: number;
}

function sha256Hex(buf: Buffer | string): string {
  return createHash("sha256").update(buf).digest("hex");
}

function buildImportKey(archiveId: string, sourceId: string, version: string): string {
  return [archiveId, sourceId, version].map(encodeURIComponent).join(":");
}

/**
 * Packages legacy artifacts into an independent read-only archive directory with SHA-256
 * manifest verification. Automatically excludes 7-day execution details and raw secrets.
 */
export async function createLegacyArchive(
  input: LegacyArchiveInput,
  archiveDir: string,
): Promise<LegacyArchiveManifest> {
  await mkdir(archiveDir, { recursive: true });

  const forbidden = input.forbiddenRecords ?? [];
  const executionDetailsExcluded = forbidden.filter((r) => r.kind === "expired_detail").length;
  const secretsEscrowedSeparately = forbidden.filter((r) => r.kind === "secret").length;
  // Never persist raw secrets or 7-day detail payloads inside the permanent archive; keep
  // metadata tombstones only for forbidden-import auditing in preview/import tests.
  const sanitizedForbiddenAudit = forbidden.map((r) => ({
    kind: r.kind,
    sourceId: r.sourceId,
    version: r.version,
    legacyWorkspaceId: r.legacyWorkspaceId,
  }));

  const sections: readonly { readonly name: string; readonly content: string }[] = [
    { name: "config.yaml", content: input.legacyConfigText },
    { name: "knowledge.json", content: JSON.stringify(input.knowledgeEntries, null, 2) },
    { name: "reviews.json", content: JSON.stringify(input.reviewHistoryEntries, null, 2) },
    { name: "receipts.json", content: JSON.stringify(input.deliveryReceipts, null, 2) },
    { name: "excluded-audit.json", content: JSON.stringify(sanitizedForbiddenAudit, null, 2) },
  ];

  const files: ArchiveFileDigest[] = [];
  for (const section of sections) {
    const filePath = join(archiveDir, section.name);
    const bytes = Buffer.from(section.content, "utf8");
    await writeFile(filePath, bytes);
    files.push({
      relativePath: section.name,
      sha256: sha256Hex(bytes),
      bytes: bytes.byteLength,
    });
  }

  const manifest: LegacyArchiveManifest = {
    archiveId: input.archiveId,
    formatVersion: "legacy-archive-v1",
    legacySchemaVersion: input.legacySchemaVersion,
    cutoverWatermark: input.cutoverWatermark,
    createdAtIso: new Date().toISOString(),
    excludedPermanentItems: {
      executionDetailsExcluded,
      secretsEscrowedSeparately,
    },
    files,
  };
  await writeFile(join(archiveDir, "manifest.json"), JSON.stringify(manifest, null, 2), "utf8");
  return manifest;
}

/**
 * Verifies every archive file against its recorded SHA-256 digest and readability.
 */
export async function verifyLegacyArchive(
  archiveDir: string,
): Promise<{ readonly valid: boolean; readonly manifest?: LegacyArchiveManifest; readonly errors: readonly string[] }> {
  return readLegacyArchive(archiveDir);
}

async function readLegacyArchive(
  archiveDir: string,
  sections?: Map<string, string>,
): Promise<{ readonly valid: boolean; readonly manifest?: LegacyArchiveManifest; readonly errors: readonly string[] }> {
  const errors: string[] = [];
  let manifest: LegacyArchiveManifest;
  try {
    const raw = await readFile(join(archiveDir, "manifest.json"), "utf8");
    manifest = JSON.parse(raw) as LegacyArchiveManifest;
  } catch (err) {
    return { valid: false, errors: [`manifest_unreadable: ${err instanceof Error ? err.message : String(err)}`] };
  }

  if (manifest.formatVersion !== "legacy-archive-v1") {
    errors.push(`unsupported_format_version: ${String(manifest.formatVersion)}`);
  }

  const required = new Set(["config.yaml", "knowledge.json", "reviews.json", "receipts.json", "excluded-audit.json"]);
  if (!Array.isArray(manifest.files) || !manifest.archiveId) return { valid: false, errors: ["invalid_manifest"] };
  for (const entry of manifest.files) {
    if (!required.delete(entry.relativePath)) {
      errors.push(`unexpected_file: ${entry.relativePath}`);
      continue;
    }
    try {
      const data = await readFile(join(archiveDir, entry.relativePath));
      const actualSha = sha256Hex(data);
      if (actualSha !== entry.sha256) {
        errors.push(`checksum_mismatch: ${entry.relativePath}`);
      }
      if (data.byteLength !== entry.bytes) {
        errors.push(`size_mismatch: ${entry.relativePath}`);
      }
      if (entry.relativePath !== "config.yaml") sections?.set(entry.relativePath, data.toString("utf8"));
    } catch {
      errors.push(`missing_file: ${entry.relativePath}`);
    }
  }

  for (const path of required) errors.push(`missing_digest: ${path}`);
  return errors.length === 0 ? { valid: true, manifest, errors: [] } : { valid: false, manifest, errors };
}

/**
 * Previews selective read-only import before writing anything to the new platform store.
 */
export async function previewSelectiveImport(
  archiveDir: string,
  options: {
    readonly workspaceMap: Readonly<Record<string, string>>;
    readonly targetStore: SelectiveImportTargetStore;
    readonly includeKnowledge?: boolean;
    readonly includeReviewHistory?: boolean;
  },
): Promise<SelectiveImportPreview> {
  // Import the exact bytes checked against the manifest, even if the source
  // directory changes between verification and the storage transaction.
  const sections = new Map<string, string>();
  const verified = await readLegacyArchive(archiveDir, sections);
  if (!verified.valid || !verified.manifest) {
    throw new Error(`legacy_archive_corrupted: ${verified.errors.join(", ")}`);
  }
  const archiveId = verified.manifest.archiveId;
  const knowledgeRaw = JSON.parse(sections.get("knowledge.json")!) as LegacyKnowledgeRecord[];
  const reviewsRaw = JSON.parse(sections.get("reviews.json")!) as LegacyReviewHistoryRecord[];
  const receiptsRaw = JSON.parse(sections.get("receipts.json")!) as LegacyDeliveryReceiptRecord[];
  const excludedRaw = JSON.parse(sections.get("excluded-audit.json")!) as LegacyForbiddenRecord[];

  const acceptedKnowledge: ImportedKnowledgeEntry[] = [];
  const acceptedHistory: ImportedReadOnlyReviewRecord[] = [];
  const duplicateKeys: string[] = [];
  const seen = new Set<string>();
  async function duplicate(key: string) {
    if (seen.has(key) || await options.targetStore.hasImportKey(key)) {
      duplicateKeys.push(key);
      return true;
    }
    seen.add(key);
    return false;
  }
  const rejected: RejectedImportItem[] = [];
  let estimatedBytes = 0;

  // Reject all forbidden record categories unconditionally.
  for (const item of excludedRaw) {
    rejected.push({
      kind: item.kind,
      sourceId: item.sourceId,
      version: item.version,
      reason: `forbidden_legacy_category:${item.kind}`,
    });
  }
  for (const receipt of receiptsRaw) {
    if (receipt.status === "unknown") {
      rejected.push({
        kind: "unconfirmed_delivery",
        sourceId: receipt.receiptId,
        version: String(receipt.recordedAtMs),
        reason: "unconfirmed_delivery_never_imported",
      });
    }
  }

  if (options.includeKnowledge !== false) {
    for (const k of knowledgeRaw) {
      const targetWorkspaceUid = options.workspaceMap[k.legacyWorkspaceId];
      if (!Object.hasOwn(options.workspaceMap, k.legacyWorkspaceId) || !targetWorkspaceUid) {
        rejected.push({
          kind: "unmapped_workspace",
          sourceId: k.sourceId,
          version: k.version,
          reason: `unmapped_workspace:${k.legacyWorkspaceId}`,
        });
        continue;
      }
      const importKey = buildImportKey(archiveId, k.sourceId, k.version);
      if (await duplicate(importKey)) continue;
      const hasCitation = Boolean(k.sourceRepo && k.sourceRevision && k.sourcePath);
      const entry: ImportedKnowledgeEntry = {
        importKey,
        archiveId,
        targetWorkspaceUid,
        sourceId: k.sourceId,
        version: k.version,
        title: k.title,
        content: k.content,
        verificationStatus: hasCitation ? "verified" : "pending_verification",
        ...(hasCitation
          ? {
              sourceCitation: {
                repo: k.sourceRepo!,
                revision: k.sourceRevision!,
                path: k.sourcePath!,
              },
            }
          : {}),
      };
      acceptedKnowledge.push(entry);
      estimatedBytes += Buffer.byteLength(JSON.stringify(entry), "utf8");
    }
  }

  if (options.includeReviewHistory !== false) {
    for (const r of reviewsRaw) {
      const targetWorkspaceUid = options.workspaceMap[r.legacyWorkspaceId];
      if (!Object.hasOwn(options.workspaceMap, r.legacyWorkspaceId) || !targetWorkspaceUid) {
        rejected.push({
          kind: "unmapped_workspace",
          sourceId: r.sourceId,
          version: r.version,
          reason: `unmapped_workspace:${r.legacyWorkspaceId}`,
        });
        continue;
      }
      const importKey = buildImportKey(archiveId, r.sourceId, r.version);
      if (await duplicate(importKey)) continue;
      const record: ImportedReadOnlyReviewRecord = {
        importKey,
        archiveId,
        targetWorkspaceUid,
        sourceId: r.sourceId,
        version: r.version,
        repoRef: r.repoRef,
        revision: r.revision,
        summary: r.summary,
        findingsCount: r.findingsCount,
        createdAtMs: r.createdAtMs,
        readOnlyHistory: true,
        canPublish: false,
        canReplay: false,
        canLearnKnowledge: false,
      };
      acceptedHistory.push(record);
      estimatedBytes += Buffer.byteLength(JSON.stringify(record), "utf8");
    }
  }

  return {
    archiveId,
    acceptedKnowledge,
    acceptedHistory,
    duplicateKeys,
    rejected,
    estimatedBytes,
  };
}

/**
 * Executes idempotent selective import keyed by `archiveId + sourceId + version`.
 */
export async function executeSelectiveImport(
  archiveDir: string,
  options: {
    readonly workspaceMap: Readonly<Record<string, string>>;
    readonly targetStore: SelectiveImportTargetStore;
    readonly includeKnowledge?: boolean;
    readonly includeReviewHistory?: boolean;
  },
): Promise<{
  readonly importedKnowledgeCount: number;
  readonly importedHistoryCount: number;
  readonly skippedDuplicateCount: number;
  readonly rejectedCount: number;
  readonly preview: SelectiveImportPreview;
}> {
  const preview = await previewSelectiveImport(archiveDir, options);
  for (const entry of preview.acceptedKnowledge) {
    options.targetStore.saveImportedKnowledge(entry);
  }
  for (const record of preview.acceptedHistory) {
    options.targetStore.saveImportedReviewHistory(record);
  }
  await options.targetStore.commit?.();
  return {
    importedKnowledgeCount: preview.acceptedKnowledge.length,
    importedHistoryCount: preview.acceptedHistory.length,
    skippedDuplicateCount: preview.duplicateKeys.length,
    rejectedCount: preview.rejected.length,
    preview,
  };
}

/**
 * Enforces schema-boundary isolation so legacy binaries can never open new platform tables.
 */
export function assertLegacyCannotReadNewSchema(legacySchemaVersion: string, newSchemaVersion: string): void {
  if (!newSchemaVersion.startsWith("platform-") || legacySchemaVersion === newSchemaVersion) {
    throw new Error(`schema_isolation_violated: legacy=${legacySchemaVersion} new=${newSchemaVersion}`);
  }
}

/**
 * Cutover freeze & emergency rollback coordinator (plan.md "全新部署与归档").
 */
export class CutoverAndRollbackCoordinator {
  freezeLegacyIngress(state: CutoverLegacyState): CutoverBoundaryRecord {
    if (state.activeWriters !== 1) {
      throw new Error(`cutover_requires_single_writer: activeWriters=${state.activeWriters}`);
    }
    if (state.drainRequired && state.inFlightRuns.length > 0) {
      throw new Error(`cutover_blocked_by_inflight_runs: count=${state.inFlightRuns.length}`);
    }
    const watermark = sha256Hex(
      `${state.lastConsumedCursor}|${state.deferredRuns.join(",")}|${state.unconfirmedDeliveries.join(",")}|${state.inFlightMaintenanceJobs.join(",")}`,
    );
    return {
      frozen: true,
      watermark,
      lastConsumedCursor: state.lastConsumedCursor,
      unconfirmedDeliveries: [...state.unconfirmedDeliveries],
      deferredRuns: [...state.deferredRuns],
      recordedAtIso: new Date().toISOString(),
    };
  }

  async executeEmergencyRollback(input: RollbackDrillInput): Promise<RollbackDrillResult> {
    if (!input.newIngressPaused) {
      throw new Error("rollback_requires_paused_new_ingress");
    }
    assertLegacyCannotReadNewSchema(input.legacySchemaVersion, input.newSchemaVersion);

    // Snapshot new DB read-only for post-mortem reconciliation.
    const dbBytes = await readFile(input.newDbPath);
    const dbStat = await stat(input.newDbPath);
    if (dbStat.size === 0) {
      throw new Error("new_db_snapshot_empty");
    }
    await writeFile(input.snapshotOutputPath, dbBytes);

    return {
      rolledBack: true,
      readOnlySnapshotPath: input.snapshotOutputPath,
      readOnlySnapshotSha256: sha256Hex(dbBytes),
      legacyCannotReadNewSchema: true,
      // Unknown-outcome external deliveries are NEVER replayed on rollback.
      replayBlockedUnknownIntents: [...input.unknownDeliveryIntents],
      newAcceptedRunCount: input.newAcceptedRuns.length,
      confirmedExternalEffectCount: input.confirmedExternalEffects.length,
    };
  }
}

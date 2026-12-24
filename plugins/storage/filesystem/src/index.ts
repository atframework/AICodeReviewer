import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import {
  createSdkError,
  definePlugin,
  digestStructured,
  ErrorCode,
  Port,
  type BodyRef,
  type ContributionId,
  type Receipt,
} from "@aicr/plugin-sdk";
import type { BlobMeta, BlobStore, BlobUpload, StorageCapabilityReport } from "@aicr/plugin-sdk/contracts/storage";

/**
 * Local restricted KeyService + independent DeletionLedger (docs/design/plugin-platform/plugin-data.md §存储能力检查).
 *
 * Keys are stored separately from object blobs and check BOTH revocation and
 * wall-clock expiry BEFORE every decrypt operation. Deletion records live in
 * an independent append-only ledger directory outside normal DB backups so
 * restoring an old backup replays deletions and NEVER resurrects expired data.
 */
export interface KeyRecord {
  readonly scope: string;
  readonly keyHex: string;
  readonly createdAt: number;
  expiresAt?: number;
  revokedAt?: number;
  revocationSeq: number;
}

export interface DeletionRecord {
  readonly recordId: string;
  readonly kind: "scope_revoke" | "scope_shorten" | "version_delete";
  readonly target: string;
  readonly effectiveCutoffMs: number;
  readonly recordedAt: number;
  readonly revocationSeq: number;
}

export class LocalKeyAndDeletionService {
  private readonly keyFile: string;
  private readonly ledgerFile: string;
  private readonly now: () => number;
  private keys = new Map<string, KeyRecord>();
  private deletions: DeletionRecord[] = [];
  private seq = 0;

  constructor(options: { readonly keyStoreDir: string; readonly deletionLedgerDir: string; readonly now?: () => number }) {
    mkdirSync(options.keyStoreDir, { recursive: true });
    mkdirSync(options.deletionLedgerDir, { recursive: true });
    this.keyFile = join(options.keyStoreDir, "keys.json");
    this.ledgerFile = join(options.deletionLedgerDir, "deletions.jsonl");
    this.now = options.now ?? Date.now;
    this.reload();
  }

  reload(): void {
    this.keys.clear();
    this.deletions = [];
    if (existsSync(this.keyFile)) {
      const parsed = JSON.parse(readFileSync(this.keyFile, "utf8")) as KeyRecord[];
      for (const rec of parsed) {
        this.keys.set(rec.scope, rec);
        this.seq = Math.max(this.seq, rec.revocationSeq);
      }
    }
    if (existsSync(this.ledgerFile)) {
      const lines = readFileSync(this.ledgerFile, "utf8").split(/\r?\n/u).filter(Boolean);
      for (const line of lines) {
        const rec = JSON.parse(line) as DeletionRecord;
        this.deletions.push(rec);
        this.seq = Math.max(this.seq, rec.revocationSeq);
      }
    }
    // Replay deletion ledger against loaded keys (guarantees old backups cannot resurrect deleted/shortened keys!).
    this.replayDeletionLedger();
  }

  replayDeletionLedger(): number {
    let applied = 0;
    for (const del of this.deletions) {
      if (del.kind === "scope_revoke") {
        const k = this.keys.get(del.target);
        if (k && k.revokedAt === undefined) {
          k.revokedAt = del.effectiveCutoffMs;
          k.revocationSeq = Math.max(k.revocationSeq, del.revocationSeq);
          applied += 1;
        }
      } else if (del.kind === "scope_shorten") {
        const k = this.keys.get(del.target);
        if (k && (k.expiresAt === undefined || del.effectiveCutoffMs < k.expiresAt)) {
          k.expiresAt = del.effectiveCutoffMs;
          k.revocationSeq = Math.max(k.revocationSeq, del.revocationSeq);
          applied += 1;
        }
      }
    }
    if (applied > 0) this.persistKeys();
    return applied;
  }

  getOrCreateScopeKey(scope: string, expiresAt?: number): Buffer {
    const existing = this.keys.get(scope);
    const currentMs = this.now();
    if (existing) {
      if (existing.revokedAt !== undefined) {
        throw createSdkError(ErrorCode.Denied, "errors.key_revoked", { args: { scope } });
      }
      if (existing.expiresAt !== undefined && currentMs >= existing.expiresAt) {
        throw createSdkError(ErrorCode.Expired, "errors.key_expired", { args: { scope } });
      }
      // Check external ledger too in case another process revoked/shortened it.
      this.assertLedgerAllowsScope(scope, currentMs);
      return Buffer.from(existing.keyHex, "hex");
    }
    this.assertLedgerAllowsScope(scope, currentMs);
    const keyBuf = randomBytes(32);
    const record: KeyRecord = {
      scope,
      keyHex: keyBuf.toString("hex"),
      createdAt: currentMs,
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      revocationSeq: this.seq,
    };
    this.keys.set(scope, record);
    this.persistKeys();
    return keyBuf;
  }

  resolveDecryptKey(scope: string): Buffer {
    const currentMs = this.now();
    this.assertLedgerAllowsScope(scope, currentMs);
    const rec = this.keys.get(scope);
    if (!rec) {
      throw createSdkError(ErrorCode.Denied, "errors.key_destroyed", { args: { scope } });
    }
    if (rec.revokedAt !== undefined) {
      throw createSdkError(ErrorCode.Denied, "errors.key_revoked", { args: { scope } });
    }
    if (rec.expiresAt !== undefined && currentMs >= rec.expiresAt) {
      throw createSdkError(ErrorCode.Expired, "errors.key_expired", { args: { scope } });
    }
    return Buffer.from(rec.keyHex, "hex");
  }

  /**
   * Shorten key expiry (never extends an already shorter deadline!).
   * Persists to the independent deletion ledger BEFORE reporting success (T95).
   */
  shortenScopeExpiry(scope: string, newExpiresAt: number): DeletionRecord {
    const at = this.now();
    this.seq += 1;
    const rec = this.keys.get(scope);
    const effectiveExpiry = rec?.expiresAt !== undefined ? Math.min(rec.expiresAt, newExpiresAt) : newExpiresAt;
    if (rec) {
      rec.expiresAt = effectiveExpiry;
      rec.revocationSeq = this.seq;
      this.persistKeys();
    }
    const del: DeletionRecord = {
      recordId: `del-${randomUUID()}`,
      kind: "scope_shorten",
      target: scope,
      effectiveCutoffMs: effectiveExpiry,
      recordedAt: at,
      revocationSeq: this.seq,
    };
    this.appendDeletion(del);
    return del;
  }

  revokeAndDestroyScopeKey(scope: string): DeletionRecord {
    const at = this.now();
    this.seq += 1;
    this.keys.delete(scope);
    this.persistKeys();
    const del: DeletionRecord = {
      recordId: `del-${randomUUID()}`,
      kind: "scope_revoke",
      target: scope,
      effectiveCutoffMs: at,
      recordedAt: at,
      revocationSeq: this.seq,
    };
    this.appendDeletion(del);
    return del;
  }

  recordVersionDeletion(version: string): DeletionRecord {
    const at = this.now();
    this.seq += 1;
    const del: DeletionRecord = {
      recordId: `del-${randomUUID()}`,
      kind: "version_delete",
      target: version,
      effectiveCutoffMs: at,
      recordedAt: at,
      revocationSeq: this.seq,
    };
    this.appendDeletion(del);
    return del;
  }

  isVersionDeleted(version: string): boolean {
    return this.deletions.some((d) => d.kind === "version_delete" && d.target === version);
  }

  listDeletions(): readonly DeletionRecord[] {
    return [...this.deletions];
  }

  private assertLedgerAllowsScope(scope: string, currentMs: number): void {
    for (const del of this.deletions) {
      if (del.target !== scope) continue;
      if (del.kind === "scope_revoke") {
        throw createSdkError(ErrorCode.Denied, "errors.key_revoked", { args: { scope } });
      }
      if (del.kind === "scope_shorten" && currentMs >= del.effectiveCutoffMs) {
        throw createSdkError(ErrorCode.Expired, "errors.key_expired", { args: { scope } });
      }
    }
  }

  private persistKeys(): void {
    writeFileSync(this.keyFile, JSON.stringify([...this.keys.values()], null, 2), "utf8");
  }

  private appendDeletion(rec: DeletionRecord): void {
    this.deletions.push(rec);
    writeFileSync(this.ledgerFile, this.deletions.map((d) => JSON.stringify(d)).join("\n") + "\n", "utf8");
  }
}

export interface FilesystemBlobStoreConfig {
  readonly rootDir: string;
  readonly keyStoreDir?: string;
  readonly deletionLedgerDir?: string;
  readonly now?: () => number;
  readonly failKeyService?: boolean;
}

interface StoredBlobEnvelope {
  readonly version: string;
  readonly scope: string;
  readonly mediaType: string;
  readonly digest: string;
  readonly byteLength: number;
  readonly ivHex: string;
  readonly authTagHex: string;
  readonly createdAt: number;
  readonly expiresAt?: number;
}

export interface FilesystemBlobStoreHandle {
  readonly blobStore: BlobStore;
  readonly keyService: LocalKeyAndDeletionService;
}

export function createFilesystemBlobStore(config: FilesystemBlobStoreConfig): FilesystemBlobStoreHandle {
  const rootDir = resolve(config.rootDir);
  const uploadsDir = join(rootDir, "uploads");
  const objectsDir = join(rootDir, "objects");
  mkdirSync(uploadsDir, { recursive: true });
  mkdirSync(objectsDir, { recursive: true });

  const now = config.now ?? Date.now;
  const keyService = new LocalKeyAndDeletionService({
    keyStoreDir: config.keyStoreDir ?? join(rootDir, "keys"),
    deletionLedgerDir: config.deletionLedgerDir ?? join(rootDir, "deletion-ledger"),
    now,
  });

  const activeUploads = new Map<string, { readonly meta: BlobUpload; readonly createdAt: number; readonly parts: Map<number, { readonly ref: string; readonly body: Uint8Array; readonly digest: string }> }>();

  function safeVersionName(version: string): string {
    if (!/^[A-Za-z0-9._-]+$/u.test(version)) {
      throw createSdkError(ErrorCode.InvalidContract, "errors.blob_invalid_version", { args: { version } });
    }
    return version;
  }

  const blobStore: BlobStore = {
    async begin(meta): Promise<BlobUpload> {
      const uploadId = `upl-${randomUUID()}`;
      const upload: BlobUpload = {
        uploadId,
        scope: meta.scope,
        mediaType: meta.mediaType,
        ...(meta.expiresAt !== undefined ? { expiresAt: meta.expiresAt } : {}),
      };
      activeUploads.set(uploadId, { meta: upload, createdAt: now(), parts: new Map() });
      mkdirSync(join(uploadsDir, uploadId), { recursive: true });
      return upload;
    },

    async part(input): Promise<{ readonly partRef: string }> {
      const upload = activeUploads.get(input.uploadId);
      if (!upload) {
        throw createSdkError(ErrorCode.NotFound, "errors.blob_upload_not_found", { args: { uploadId: input.uploadId } });
      }
      const computed = createHash("sha256").update(input.body).digest("hex");
      if (computed !== input.digest) {
        throw createSdkError(ErrorCode.InvalidContract, "errors.blob_part_digest_mismatch", {
          args: { index: input.index },
        });
      }
      const partRef = `${input.uploadId}:part:${input.index}:${computed.slice(0, 12)}`;
      writeFileSync(join(uploadsDir, input.uploadId, `${input.index}.part`), input.body);
      upload.parts.set(input.index, { ref: partRef, body: new Uint8Array(input.body), digest: computed });
      return { partRef };
    },

    async complete(input): Promise<{ readonly version: string; readonly ref: BodyRef }> {
      const upload = activeUploads.get(input.uploadId);
      if (!upload) {
        throw createSdkError(ErrorCode.NotFound, "errors.blob_upload_not_found", { args: { uploadId: input.uploadId } });
      }
      const orderedParts = [...upload.parts.entries()].sort((a, b) => a[0] - b[0]);
      if (orderedParts.length !== input.parts.length) {
        throw createSdkError(ErrorCode.InvalidContract, "errors.blob_parts_count_mismatch");
      }
      const plaintext = Buffer.concat(orderedParts.map(([, p]) => Buffer.from(p.body)));
      const digest = createHash("sha256").update(plaintext).digest("hex");
      const version = input.condition === "if_not_exists" ? `v-${digest.slice(0, 24)}` : `v-${randomUUID()}`;
      const metaPath = join(objectsDir, `${safeVersionName(version)}.meta.json`);
      const dataPath = join(objectsDir, `${safeVersionName(version)}.enc`);

      if (input.condition === "if_not_exists" && existsSync(metaPath)) {
        throw createSdkError(ErrorCode.Conflict, "errors.blob_already_exists", { args: { version } });
      }

      const key = keyService.getOrCreateScopeKey(upload.meta.scope, upload.meta.expiresAt);
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
      const authTag = cipher.getAuthTag();

      const envelope: StoredBlobEnvelope = {
        version,
        scope: upload.meta.scope,
        mediaType: upload.meta.mediaType,
        digest,
        byteLength: plaintext.byteLength,
        ivHex: iv.toString("hex"),
        authTagHex: authTag.toString("hex"),
        createdAt: now(),
        ...(upload.meta.expiresAt !== undefined ? { expiresAt: upload.meta.expiresAt } : {}),
      };

      writeFileSync(dataPath, encrypted);
      writeFileSync(metaPath, JSON.stringify(envelope, null, 2), "utf8");
      rmSync(join(uploadsDir, input.uploadId), { recursive: true, force: true });
      activeUploads.delete(input.uploadId);

      const ref: BodyRef = {
        id: version,
        kind: "blob",
        digest,
        byteLength: plaintext.byteLength,
        mediaType: upload.meta.mediaType,
        scope: upload.meta.scope,
        ...(upload.meta.expiresAt !== undefined ? { expiresAt: upload.meta.expiresAt } : {}),
      };
      return { version, ref };
    },

    async abort(uploadId, call): Promise<Receipt> {
      activeUploads.delete(uploadId);
      rmSync(join(uploadsDir, uploadId), { recursive: true, force: true });
      return {
        id: uploadId,
        operationId: call.operationId,
        state: "confirmed",
        at: now(),
        digest: digestStructured({ uploadId, aborted: true }),
      };
    },

    async *read(input): AsyncIterable<Uint8Array> {
      const safeVer = safeVersionName(input.version);
      if (keyService.isVersionDeleted(safeVer)) {
        throw createSdkError(ErrorCode.Expired, "errors.blob_deleted", { args: { version: safeVer } });
      }
      const metaPath = join(objectsDir, `${safeVer}.meta.json`);
      const dataPath = join(objectsDir, `${safeVer}.enc`);
      if (!existsSync(metaPath) || !existsSync(dataPath)) {
        throw createSdkError(ErrorCode.NotFound, "errors.blob_not_found", { args: { version: safeVer } });
      }
      const meta = JSON.parse(readFileSync(metaPath, "utf8")) as StoredBlobEnvelope;
      if (meta.expiresAt !== undefined && now() >= meta.expiresAt) {
        throw createSdkError(ErrorCode.Expired, "errors.blob_expired", { args: { version: safeVer } });
      }
      const key = keyService.resolveDecryptKey(meta.scope);
      const encrypted = readFileSync(dataPath);
      const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(meta.ivHex, "hex"));
      decipher.setAuthTag(Buffer.from(meta.authTagHex, "hex"));
      const plaintext = Buffer.concat([decipher.update(encrypted), decipher.final()]);
      const actualDigest = createHash("sha256").update(plaintext).digest("hex");
      if (actualDigest !== meta.digest) {
        throw createSdkError(ErrorCode.InternalError, "errors.blob_corrupted", { args: { version: safeVer } });
      }
      if (input.range) {
        if (input.range.unit === "lines") {
          const lines = plaintext.toString("utf8").split(/\r?\n/u);
          const slice = lines.slice(Math.max(0, input.range.start - 1), input.range.end).join("\n");
          yield Buffer.from(slice, "utf8");
          return;
        }
        yield plaintext.subarray(input.range.start, input.range.end);
        return;
      }
      yield plaintext;
    },

    async head(version): Promise<BlobMeta | null> {
      const safeVer = safeVersionName(version);
      if (keyService.isVersionDeleted(safeVer)) return null;
      const metaPath = join(objectsDir, `${safeVer}.meta.json`);
      if (!existsSync(metaPath)) return null;
      const meta = JSON.parse(readFileSync(metaPath, "utf8")) as StoredBlobEnvelope;
      return {
        version: meta.version,
        digest: meta.digest,
        byteLength: meta.byteLength,
        mediaType: meta.mediaType,
        scope: meta.scope,
        ...(meta.expiresAt !== undefined ? { expiresAt: meta.expiresAt } : {}),
      };
    },

    async delete(version, call): Promise<Receipt> {
      const safeVer = safeVersionName(version);
      keyService.recordVersionDeletion(safeVer);
      rmSync(join(objectsDir, `${safeVer}.meta.json`), { force: true });
      rmSync(join(objectsDir, `${safeVer}.enc`), { force: true });
      return {
        id: safeVer,
        operationId: call.operationId,
        state: "confirmed",
        at: now(),
        digest: digestStructured({ version: safeVer, deleted: true }),
      };
    },

    async sweep(beforeMs, call): Promise<Receipt> {
      let sweptCount = 0;
      // 1. Clean expired objects and replayed deletions
      for (const file of readdirSync(objectsDir)) {
        if (!file.endsWith(".meta.json")) continue;
        const metaPath = join(objectsDir, file);
        const meta = JSON.parse(readFileSync(metaPath, "utf8")) as StoredBlobEnvelope;
        const shouldRemove =
          keyService.isVersionDeleted(meta.version) ||
          (meta.expiresAt !== undefined && meta.expiresAt <= beforeMs);
        if (shouldRemove) {
          keyService.recordVersionDeletion(meta.version);
          rmSync(metaPath, { force: true });
          rmSync(join(objectsDir, `${meta.version}.enc`), { force: true });
          sweptCount += 1;
        }
      }
      // 2. Clean orphaned incomplete uploads older than beforeMs
      for (const [uploadId, entry] of activeUploads.entries()) {
        if (entry.createdAt <= beforeMs) {
          activeUploads.delete(uploadId);
          rmSync(join(uploadsDir, uploadId), { recursive: true, force: true });
          sweptCount += 1;
        }
      }
      return {
        id: `blob-sweep-${now()}`,
        operationId: call.operationId,
        state: "confirmed",
        at: now(),
        digest: digestStructured({ sweptCount }),
      };
    },

    async capabilities(): Promise<StorageCapabilityReport> {
      const ok = !config.failKeyService;
      return {
        backendId: "filesystem",
        independentRevocation: ok,
        expiryDecryptionDenied: ok,
        historyPurgeSupported: true,
        externalDeletionLedger: ok,
        eligibleForPrivateContent: ok,
        missingCapabilities: ok ? [] : ["independentRevocation", "expiryDecryptionDenied", "externalDeletionLedger"],
      };
    },
  };

  return { blobStore, keyService };
}

export default definePlugin<FilesystemBlobStoreConfig>({
  async activate(ctx) {
    const handle = createFilesystemBlobStore(ctx.config);
    ctx.provide(Port.BlobStore, "filesystem" as ContributionId, handle.blobStore);
  },
});

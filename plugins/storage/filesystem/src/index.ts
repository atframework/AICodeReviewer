import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { constants, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setImmediate as yieldToIo, setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { deflateRaw, inflateRawSync } from "node:zlib";

import {
  createSdkError,
  definePlugin,
  digestStructured,
  ErrorCode,
  Port,
  SdkError,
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

function readJsonFile<T>(file: string): T | undefined {
  try {
    return JSON.parse(readFileSync(join(file, "record.json"), "utf8")) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

// A directory rename publishes the complete record on both Windows and POSIX.
// A winner always leaves a non-empty directory, which rename cannot overwrite.
async function renamePublishedDirectory(source: string, destination: string, isPublished: () => boolean): Promise<boolean> {
  for (let attempt = 1; ; attempt++) {
    try {
      renameSync(source, destination);
      return true;
    } catch (error) {
      if (isPublished()) return false;
      const code = (error as NodeJS.ErrnoException).code;
      // Windows can hold a directory open briefly after flushing its files.
      if (process.platform !== "win32" || attempt === 8 || (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES")) throw error;
      await delay(25 * attempt);
    }
  }
}

async function publishJsonFile(file: string, value: unknown): Promise<void> {
  const tmp = `${file}.${randomUUID()}.tmp`;
  mkdirSync(tmp, { mode: 0o700 });
  try {
    writeFileSync(join(tmp, "record.json"), JSON.stringify(value), { encoding: "utf8", flag: "wx", mode: 0o600, flush: true });
    await renamePublishedDirectory(tmp, file, () => existsSync(join(file, "record.json")));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

export class LocalKeyAndDeletionService {
  private readonly keyDir: string;
  private readonly ledgerDir: string;
  private readonly now: () => number;
  private readonly inspectOnly: boolean;
  private seq = 0;

  constructor(options: { readonly keyStoreDir: string; readonly deletionLedgerDir: string; readonly now?: () => number; readonly inspectOnly?: boolean }) {
    this.keyDir = options.keyStoreDir;
    this.ledgerDir = options.deletionLedgerDir;
    this.now = options.now ?? Date.now;
    this.inspectOnly = options.inspectOnly === true;
    // An offline export must honor the ledger without replaying it into the source.
    if (this.inspectOnly) return;
    mkdirSync(this.keyDir, { recursive: true });
    mkdirSync(this.ledgerDir, { recursive: true });
    this.replayDeletionLedger();
  }

  private keyPath(scope: string): string {
    return join(this.keyDir, `${digestStructured(scope)}.json`);
  }

  private ledgerPath(target: string, kind: "scope" | "version"): string {
    return join(this.ledgerDir, `${kind}-${digestStructured(target)}`);
  }

  replayDeletionLedger(): number {
    let removed = 0;
    for (const record of this.listDeletions()) {
      this.seq = Math.max(this.seq, record.revocationSeq);
      if (record.kind === "scope_revoke" && existsSync(this.keyPath(record.target))) {
        rmSync(this.keyPath(record.target), { recursive: true, force: true });
        removed++;
      }
    }
    return removed;
  }

  async getOrCreateScopeKey(scope: string, expiresAt?: number): Promise<Buffer> {
    const currentMs = this.now();
    this.assertLedgerAllowsScope(scope, currentMs);
    const file = this.keyPath(scope);
    if (!existsSync(file)) {
      if (expiresAt !== undefined && expiresAt <= currentMs) {
        throw createSdkError(ErrorCode.Expired, "errors.key_expired", { args: { scope } });
      }
      await publishJsonFile(file, {
        scope,
        keyHex: randomBytes(32).toString("hex"),
        createdAt: currentMs,
        ...(expiresAt !== undefined ? { expiresAt } : {}),
        revocationSeq: this.seq,
      } satisfies KeyRecord);
    }
    // Even if another process won publication, everyone reads its key.
    return this.resolveDecryptKey(scope);
  }

  resolveDecryptKey(scope: string): Buffer {
    const rec = readJsonFile<KeyRecord>(this.keyPath(scope));
    const currentMs = this.now();
    this.assertLedgerAllowsScope(scope, currentMs);
    if (!rec) throw createSdkError(ErrorCode.Denied, "errors.key_destroyed", { args: { scope } });
    if (rec.revokedAt !== undefined) throw createSdkError(ErrorCode.Denied, "errors.key_revoked", { args: { scope } });
    if (rec.expiresAt !== undefined && currentMs >= rec.expiresAt) {
      throw createSdkError(ErrorCode.Expired, "errors.key_expired", { args: { scope } });
    }
    return Buffer.from(rec.keyHex, "hex");
  }

  shortenScopeExpiry(scope: string, newExpiresAt: number): Promise<DeletionRecord> {
    const dir = this.ledgerPath(scope, "scope");
    const cutoff = this.scopeCutoff(dir);
    const key = readJsonFile<KeyRecord>(this.keyPath(scope));
    const expiry = Math.min(cutoff, key?.expiresAt ?? Infinity, newExpiresAt);
    return this.record(dir, `cutoff-${expiry}.json`, scope, "scope_shorten", expiry);
  }

  async revokeAndDestroyScopeKey(scope: string): Promise<DeletionRecord> {
    const record = await this.record(this.ledgerPath(scope, "scope"), "revoked.json", scope, "scope_revoke", this.now());
    rmSync(this.keyPath(scope), { recursive: true, force: true });
    return record;
  }

  recordVersionDeletion(version: string): Promise<DeletionRecord> {
    return this.record(this.ledgerPath(version, "version"), "deleted.json", version, "version_delete", this.now());
  }

  isVersionDeleted(version: string): boolean {
    return existsSync(join(this.ledgerPath(version, "version"), "deleted.json"));
  }

  listDeletions(): readonly DeletionRecord[] {
    return readdirSync(this.ledgerDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .flatMap((entry) => {
        const dir = join(this.ledgerDir, entry.name);
        return this.recordNames(dir).flatMap((file) => readJsonFile<DeletionRecord>(join(dir, file)) ?? []);
      });
  }

  private recordNames(dir: string): string[] {
    try {
      return readdirSync(dir).filter((file) => file.endsWith(".json"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  }

  private scopeCutoff(dir: string): number {
    return this.recordNames(dir).reduce((min, file) => {
      const cutoff = /^cutoff-(\d+)\.json$/u.exec(file);
      return cutoff ? Math.min(min, Number(cutoff[1])) : min;
    }, Infinity);
  }

  private assertLedgerAllowsScope(scope: string, currentMs: number): void {
    const dir = this.ledgerPath(scope, "scope");
    if (existsSync(join(dir, "revoked.json"))) {
      if (!this.inspectOnly) rmSync(this.keyPath(scope), { recursive: true, force: true });
      throw createSdkError(ErrorCode.Denied, "errors.key_revoked", { args: { scope } });
    }
    if (currentMs >= this.scopeCutoff(dir)) {
      throw createSdkError(ErrorCode.Expired, "errors.key_expired", { args: { scope } });
    }
  }

  private async record(dir: string, name: string, target: string, kind: DeletionRecord["kind"], effectiveCutoffMs: number): Promise<DeletionRecord> {
    mkdirSync(dir, { recursive: true });
    const file = join(dir, name);
    const recordedAt = this.now();
    this.seq = Math.max(this.seq + 1, recordedAt);
    await publishJsonFile(file, {
      recordId: `del-${randomUUID()}`, kind, target, effectiveCutoffMs, recordedAt, revocationSeq: this.seq,
    } satisfies DeletionRecord);
    return readJsonFile<DeletionRecord>(file)!;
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
  readonly compression?: "deflate-raw";
  readonly ivHex: string;
  readonly authTagHex: string;
  readonly createdAt: number;
  readonly expiresAt?: number;
}

export interface FilesystemBlobStoreHandle {
  readonly blobStore: BlobStore;
  scopeUsage(): { at: number; bytes: ReadonlyMap<string, number>; partial?: boolean } | undefined;
  readonly keyService: LocalKeyAndDeletionService;
  getUploadScope(uploadId: string): string | undefined;
  readonly purgeAdapter: {
    readonly backendId: "filesystem";
    deleteScope(input: { readonly scope: string }): Promise<void>;
    verifyPurged(input: { readonly scope: string }): Promise<boolean>;
  };
}

const BLOB_METADATA_FILE = "record.json";
const BLOB_CIPHERTEXT_FILE = "body.enc";
const UPLOAD_STAGING_AGE_MS = 300_000;
const compress = promisify(deflateRaw);

function encryptPayload(payload: Buffer, key: Buffer) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(payload), cipher.final()]);
  return { encrypted, ivHex: iv.toString("hex"), authTagHex: cipher.getAuthTag().toString("hex") };
}

function readPayload(objectDir: string, meta: StoredBlobEnvelope, key: Buffer) {
  const encrypted = readFileSync(join(objectDir, BLOB_CIPHERTEXT_FILE));
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(meta.ivHex, "hex"));
  decipher.setAuthTag(Buffer.from(meta.authTagHex, "hex"));
  const payload = Buffer.concat([decipher.update(encrypted), decipher.final()]);
  let plaintext = payload;
  if (meta.compression !== undefined) {
    try {
      if (meta.compression !== "deflate-raw" || !Number.isSafeInteger(meta.byteLength) || meta.byteLength <= 0) {
        throw new Error("Invalid compressed blob metadata");
      }
      plaintext = inflateRawSync(payload, { maxOutputLength: meta.byteLength });
    } catch (cause) {
      throw createSdkError(ErrorCode.InternalError, "errors.blob_corrupted", { args: { version: meta.version }, cause });
    }
  }
  const actualDigest = createHash("sha256").update(plaintext).digest("hex");
  if (actualDigest !== meta.digest || plaintext.length !== meta.byteLength) {
    throw createSdkError(ErrorCode.InternalError, "errors.blob_corrupted", { args: { version: meta.version } });
  }
  return plaintext;
}

function safeVersionName(version: string): string {
  if (!/^v-[a-f0-9]+(?:-[a-f0-9]+)*$/u.test(version)) {
    throw createSdkError(ErrorCode.InvalidContract, "errors.blob_invalid_version", { args: { version } });
  }
  return version;
}

/**
 * Offline only, with every writer stopped. Stage an alternate object tree for
 * the v1.2.9 reader. Keep the current keys, deletion ledger and DB in place.
 */
export async function exportRollbackObjects(rootDir: string, apply = false) {
  const objects = join(rootDir, "objects");
  const keyStoreDir = join(rootDir, "keys");
  const deletionLedgerDir = join(rootDir, "deletion-ledger");
  const destination = join(rootDir, "objects-v1.2.9");
  for (const dir of [objects, keyStoreDir, deletionLedgerDir]) {
    if (!lstatSync(dir).isDirectory()) throw new Error("invalid_blob_directory");
  }
  if (apply && lstatSync(destination, { throwIfNoEntry: false })) throw new Error("rollback_export_exists");
  const before = lstatSync(objects, { bigint: true });
  const keys = new LocalKeyAndDeletionService({ keyStoreDir, deletionLedgerDir, inspectOnly: true });
  const staging = apply ? mkdtempSync(join(rootDir, ".export-")) : undefined;
  const totals = { compressed: 0, unchanged: 0, excluded: 0, expandedBytes: 0, unchangedBytes: 0, copiedBytes: 0 };
  try {
    for (const entry of readdirSync(objects, { withFileTypes: true })) {
      const version = safeVersionName(entry.name);
      const dir = join(objects, version);
      if (!entry.isDirectory()) throw new Error("invalid_blob_directory");
      if (keys.isVersionDeleted(version)) { totals.excluded++; continue; }
      if (!lstatSync(join(dir, BLOB_METADATA_FILE)).isFile()) throw new Error("invalid_blob_metadata");
      const meta = readJsonFile<StoredBlobEnvelope>(dir);
      if (!meta || meta.version !== version) throw new Error("invalid_blob_metadata");
      if (meta.expiresAt !== undefined && meta.expiresAt <= Date.now()) { totals.excluded++; continue; }
      let key: Buffer;
      try {
        key = keys.resolveDecryptKey(meta.scope);
      } catch (error) {
        if (error instanceof SdkError && (error.code === ErrorCode.Expired || error.messageKey === "errors.key_revoked")) {
          totals.excluded++;
          continue;
        }
        throw error;
      }
      if (!lstatSync(join(dir, BLOB_CIPHERTEXT_FILE)).isFile()) throw new Error("invalid_blob_body");
      const plaintext = readPayload(dir, meta, key);
      if (meta.compression) {
        totals.compressed++;
        totals.expandedBytes += plaintext.byteLength;
      } else {
        totals.unchanged++;
        totals.unchangedBytes += plaintext.byteLength;
      }
      if (!staging) continue;
      const target = join(staging, version);
      mkdirSync(target, { mode: 0o700 });
      if (!meta.compression) {
        // Published files are immutable. Two links survive removal of either tree.
        for (const file of [BLOB_METADATA_FILE, BLOB_CIPHERTEXT_FILE]) {
          const source = join(dir, file);
          const dest = join(target, file);
          try {
            linkSync(source, dest);
          } catch (error) {
            // Some shared volumes and Windows sandboxes disable hard links.
            if (!["EPERM", "EXDEV", "EMLINK", "ENOSYS", "ENOTSUP", "EOPNOTSUPP"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
            copyFileSync(source, dest, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL);
            totals.copiedBytes += lstatSync(dest).size;
          }
        }
        continue;
      }
      const { encrypted, ivHex, authTagHex } = encryptPayload(plaintext, key);
      const legacy = { ...meta, ivHex, authTagHex };
      delete legacy.compression;
      writeFileSync(join(target, BLOB_CIPHERTEXT_FILE), encrypted, { mode: 0o600, flush: true });
      writeFileSync(join(target, BLOB_METADATA_FILE), JSON.stringify(legacy), { mode: 0o600, flush: true });
      readPayload(target, legacy, key);
    }
    if (staging) {
      // This catches an accidental publication or purge during the walk. The
      // operator must still keep all writers stopped through the switch.
      const after = lstatSync(objects, { bigint: true });
      if (before.ino !== after.ino || before.mtimeNs !== after.mtimeNs) throw new Error("rollback_source_changed");
      if (!await renamePublishedDirectory(staging, destination, () => existsSync(destination))) {
        throw new Error("rollback_export_exists");
      }
    }
    return { destination, ...totals };
  } finally {
    if (staging) rmSync(staging, { recursive: true, force: true });
  }
}

export function createFilesystemBlobStore(config: FilesystemBlobStoreConfig): FilesystemBlobStoreHandle {
  const rootDir = resolve(config.rootDir);
  const uploadsDir = join(rootDir, "uploads");
  const objectsDir = join(rootDir, "objects");
  mkdirSync(uploadsDir, { recursive: true });
  mkdirSync(objectsDir, { recursive: true });

  const now = config.now ?? Date.now;
  let measured: ReturnType<FilesystemBlobStoreHandle["scopeUsage"]>;
  const keyService = new LocalKeyAndDeletionService({
    keyStoreDir: config.keyStoreDir ?? join(rootDir, "keys"),
    deletionLedgerDir: config.deletionLedgerDir ?? join(rootDir, "deletion-ledger"),
    now,
  });

  const activeUploads = new Map<string, { readonly meta: BlobUpload; readonly createdAt: number; readonly parts: Map<number, { readonly ref: string; readonly body: Uint8Array; readonly digest: string }> }>();

  async function deleteObject(version: string): Promise<void> {
    const safeVersion = safeVersionName(version);
    await keyService.recordVersionDeletion(safeVersion);
    rmSync(join(objectsDir, safeVersion), { recursive: true, force: true });
  }

  function* storedObjects() {
    for (const entry of readdirSync(objectsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const version = safeVersionName(entry.name);
      const meta = readJsonFile<StoredBlobEnvelope>(join(objectsDir, version));
      if (meta) yield { version, meta };
    }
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
      upload.parts.set(input.index, { ref: partRef, body: new Uint8Array(input.body), digest: computed });
      return { partRef };
    },

    async complete(input): Promise<{ readonly version: string; readonly ref: BodyRef }> {
      const upload = activeUploads.get(input.uploadId);
      if (!upload) {
        throw createSdkError(ErrorCode.NotFound, "errors.blob_upload_not_found", { args: { uploadId: input.uploadId } });
      }
      const orderedParts = [...upload.parts.entries()].sort((a, b) => a[0] - b[0]);
      if (orderedParts.length !== input.parts.length || orderedParts.some(([, part], i) => part.ref !== input.parts[i])) {
        throw createSdkError(ErrorCode.InvalidContract, "errors.blob_parts_count_mismatch");
      }
      const plaintext = Buffer.concat(orderedParts.map(([, p]) => Buffer.from(p.body)));
      const digest = createHash("sha256").update(plaintext).digest("hex");
      const version = input.condition === "if_not_exists" ? `v-${digestStructured([upload.meta.scope, digest]).slice(0, 24)}` : `v-${randomUUID()}`;
      const objectDir = join(objectsDir, safeVersionName(version));
      if (keyService.isVersionDeleted(version)) throw createSdkError(ErrorCode.Expired, "errors.blob_deleted", { args: { version } });
      if (existsSync(objectDir)) {
        throw createSdkError(ErrorCode.Conflict, "errors.blob_already_exists", { args: { version } });
      }

      // Session snapshots repeatedly include history. Compress each text object independently
      // before encryption, keeping IDs, digests and ranges in original byte coordinates.
      const text = upload.meta.mediaType.startsWith("text/") || upload.meta.mediaType === "application/json";
      const packed = text && plaintext.length >= 4096 ? await compress(plaintext, { level: 1 }) : undefined;
      const compressed = packed && packed.length < plaintext.length ? packed : undefined;
      const key = await keyService.getOrCreateScopeKey(upload.meta.scope, upload.meta.expiresAt);
      const { encrypted, ivHex, authTagHex } = encryptPayload(compressed ?? plaintext, key);

      const envelope: StoredBlobEnvelope = {
        version,
        scope: upload.meta.scope,
        mediaType: upload.meta.mediaType,
        digest,
        byteLength: plaintext.byteLength,
        ...(compressed ? { compression: "deflate-raw" } : {}),
        ivHex,
        authTagHex,
        createdAt: now(),
        ...(upload.meta.expiresAt !== undefined ? { expiresAt: upload.meta.expiresAt } : {}),
      };

      // Publish metadata and ciphertext together. A crash or concurrent writer cannot leave a mixed object.
      const staging = join(uploadsDir, input.uploadId);
      mkdirSync(staging, { mode: 0o700 });
      try {
        writeFileSync(join(staging, BLOB_CIPHERTEXT_FILE), encrypted, { mode: 0o600, flush: true });
        writeFileSync(join(staging, BLOB_METADATA_FILE), JSON.stringify(envelope), { encoding: "utf8", mode: 0o600, flush: true });
        if (!await renamePublishedDirectory(staging, objectDir, () => existsSync(objectDir))) {
          throw createSdkError(ErrorCode.Conflict, "errors.blob_already_exists", { args: { version } });
        }
        try {
          keyService.resolveDecryptKey(upload.meta.scope);
          if (keyService.isVersionDeleted(version)) throw createSdkError(ErrorCode.Expired, "errors.blob_deleted", { args: { version } });
        } catch (error) {
          rmSync(objectDir, { recursive: true, force: true });
          throw error;
        }
      } finally {
        rmSync(staging, { recursive: true, force: true });
        activeUploads.delete(input.uploadId);
      }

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
      const objectDir = join(objectsDir, safeVer);
      const meta = readJsonFile<StoredBlobEnvelope>(objectDir);
      if (!meta) {
        throw createSdkError(ErrorCode.NotFound, "errors.blob_not_found", { args: { version: safeVer } });
      }
      if (meta.expiresAt !== undefined && now() >= meta.expiresAt) {
        throw createSdkError(ErrorCode.Expired, "errors.blob_expired", { args: { version: safeVer } });
      }
      const key = keyService.resolveDecryptKey(meta.scope);
      const plaintext = readPayload(objectDir, meta, key);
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
      const meta = readJsonFile<StoredBlobEnvelope>(join(objectsDir, safeVer));
      if (!meta) return null;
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
      await deleteObject(version);
      return {
        id: version,
        operationId: call.operationId,
        state: "confirmed",
        at: now(),
        digest: digestStructured({ version, deleted: true }),
      };
    },

    async sweep(beforeMs, call): Promise<Receipt> {
      let sweptCount = 0;
      let visited = 0;
      let partial = false;
      // Reuse the retention walk. Ciphertext size reflects compression, unlike
      // byteLength, and no plaintext or key needs to be read for accounting.
      const bytes = !measured || now() - measured.at >= 900_000 ? new Map<string, number>() : undefined;
      // 1. Clean expired objects and replayed deletions
      for (const { version, meta } of storedObjects()) {
        if (++visited % 256 === 0) await yieldToIo();
        const shouldRemove =
          keyService.isVersionDeleted(version) ||
          (meta.expiresAt !== undefined && meta.expiresAt <= beforeMs);
        if (shouldRemove) {
          await deleteObject(version);
          sweptCount += 1;
        } else if (bytes) {
          const dir = join(objectsDir, version);
          try {
            const body = lstatSync(join(dir, BLOB_CIPHERTEXT_FILE), { throwIfNoEntry: false });
            const record = lstatSync(join(dir, BLOB_METADATA_FILE), { throwIfNoEntry: false });
            if (body?.isFile() && record?.isFile()) {
              bytes.set(meta.scope, (bytes.get(meta.scope) ?? 0) + body.size + record.size);
            } else partial = true;
          } catch {
            // Accounting errors must not interrupt data expiry.
            partial = true;
          }
        }
      }
      if (bytes) measured = { at: now(), bytes, partial };
      // 2. Clean orphaned incomplete uploads older than beforeMs
      for (const [uploadId, entry] of activeUploads.entries()) {
        if (entry.createdAt + UPLOAD_STAGING_AGE_MS <= beforeMs) {
          activeUploads.delete(uploadId);
          sweptCount += 1;
        }
      }
      for (const entry of readdirSync(uploadsDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || !/^upl-[a-f0-9-]+$/u.test(entry.name)) continue;
        const dir = join(uploadsDir, entry.name);
        const stats = lstatSync(dir, { throwIfNoEntry: false });
        if (stats && stats.mtimeMs + UPLOAD_STAGING_AGE_MS <= beforeMs) {
          rmSync(dir, { recursive: true, force: true });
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

  return {
    blobStore, keyService,
    scopeUsage: () => measured,
    getUploadScope: (id) => activeUploads.get(id)?.meta.scope,
    purgeAdapter: {
      backendId: "filesystem",
      async deleteScope({ scope }) {
        await keyService.revokeAndDestroyScopeKey(scope);
        for (const { version, meta } of storedObjects()) if (meta.scope === scope) await deleteObject(version);
      },
      async verifyPurged({ scope }) {
        for (const { meta } of storedObjects()) if (meta.scope === scope) return false;
        return true;
      },
    },
  };
}

export default definePlugin<FilesystemBlobStoreConfig>({
  async activate(ctx) {
    const handle = createFilesystemBlobStore(ctx.config);
    ctx.provide(Port.BlobStore, "filesystem" as ContributionId, handle.blobStore);
  },
});

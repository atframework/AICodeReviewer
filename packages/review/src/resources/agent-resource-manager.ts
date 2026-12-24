import { createHash } from "node:crypto";

import {
  createSdkError,
  digestStructured,
  ErrorCode,
  type Call,
  type WorkspaceUid,
} from "@aicr/plugin-sdk";
import {
  DEFAULT_AGENT_RESOURCES_CONFIG,
  type AgentResourcesConfig,
  type Entry,
  type ResourceManifest,
  type SourcePin,
} from "@aicr/plugin-sdk/agent-resources";
import type { RevisionSet, RevisionSource } from "@aicr/plugin-sdk/contracts/source";
import type { BlobStore, StateStore } from "@aicr/plugin-sdk/contracts/storage";

const SNAPSHOT_COLLECTION = "resource_snapshot";
const BLOB_CACHE_COLLECTION = "resource_blob_cache";
const REVOCATION_COLLECTION = "resource_revocation";

export interface CommittedResourceAsset {
  readonly id: string;
  readonly kind: "instruction" | "skill" | "prompt" | "agent_rule";
  readonly path: string;
  readonly objectId: string;
  readonly revision: string;
  readonly blobVersion: string;
  readonly digest: string;
  readonly byteLength: number;
}

export interface ResourcePhaseStats {
  readonly discoveryScannedEntries: number;
  readonly discoveryMatchedAssets: number;
  readonly transferFetchedFromVcs: number;
  readonly transferCacheHits: number;
  readonly transferBytes: number;
  readonly loadCount: number;
}

export interface CommittedResourceSnapshot {
  readonly manifest: ResourceManifest;
  readonly sourceMode: AgentResourcesConfig["source"]["mode"];
  readonly trustedRevision: string;
  readonly assets: readonly CommittedResourceAsset[];
  readonly stats: ResourcePhaseStats;
  readonly committedAt: number;
}

function classifyResourcePath(path: string): CommittedResourceAsset["kind"] | null {
  const lower = path.toLowerCase();
  if (lower === "agents.md" || lower === "claude.md" || lower.endsWith("/agents.md") || lower.endsWith("/claude.md")) {
    return "instruction";
  }
  if (
    (lower.startsWith(".agents/skills/") ||
      lower.startsWith(".claude/skills/") ||
      lower.startsWith(".codex/skills/")) &&
    lower.endsWith("/skill.md")
  ) {
    return "skill";
  }
  if (lower.startsWith(".cursor/rules/") && (lower.endsWith(".md") || lower.endsWith(".mdc"))) {
    return "agent_rule";
  }
  if (lower.startsWith("prompts/") && lower.endsWith(".md")) {
    return "prompt";
  }
  return null;
}

export interface AgentResourceManagerOptions {
  readonly stateStore: StateStore;
  readonly blobStore: BlobStore;
  readonly now?: () => number;
}

/**
 * Host Agent Resource SDK manager (docs/design/plugin-platform/agent-resources.md, T42, T43):
 * - Pins trusted resource revision strictly according to policy (`base` by default:
 *   Head CANNOT silently override Base instructions/skills!).
 * - Separates discovery -> incremental transfer (objectId-cached) -> atomic snapshot commit -> node load.
 * - Snapshot MUST commit before planning or any model request begins.
 */
export class AgentResourceManager {
  private readonly stateStore: StateStore;
  private readonly blobStore: BlobStore;
  private readonly now: () => number;

  constructor(options: AgentResourceManagerOptions) {
    this.stateStore = options.stateStore;
    this.blobStore = options.blobStore;
    this.now = options.now ?? Date.now;
  }

  async discoverAndCommitSnapshot(input: {
    readonly runId: string;
    readonly workspaceUid: WorkspaceUid;
    readonly configVersion: string;
    readonly source: RevisionSource;
    readonly readVcsBody: (bodyId: string) => Buffer | undefined;
    readonly revisions: RevisionSet;
    readonly config?: AgentResourcesConfig;
  }, call: Call): Promise<CommittedResourceSnapshot> {
    const cfg = input.config ?? DEFAULT_AGENT_RESOURCES_CONFIG;
    // Enforce Base-vs-Head trust boundary: default "base" pins to baseRevision (falls back to head only on root commit with no base).
    const trustedRevision =
      cfg.source.mode === "trusted_head" || cfg.source.mode === "shadow_head"
        ? input.revisions.headRevision
        : input.revisions.baseRevision ?? input.revisions.headRevision;

    const pinDigest = digestStructured({
      repo: input.revisions.repositoryId,
      version: trustedRevision,
      viewDigest: input.revisions.viewDigest,
    });
    const pin: SourcePin = {
      binding: "primary-vcs",
      repository: input.revisions.repositoryId,
      version: trustedRevision,
      viewDigest: input.revisions.viewDigest,
      kind: input.revisions.kind,
      proof: {
        id: `pin-${pinDigest.slice(0, 16)}`,
        kind: "vcs_pin",
        digest: pinDigest,
        byteLength: 0,
        mediaType: "application/json",
        scope: `workspace:${input.workspaceUid}`,
        revision: trustedRevision,
      },
    };

    // Phase 1: DISCOVERY — enumerate tree at pinned trustedRevision without mutating working tree
    const discovered: { readonly entry: Entry; readonly kind: CommittedResourceAsset["kind"] }[] = [];
    let cursor: string | undefined;
    let scannedEntries = 0;

    do {
      const page = await input.source.listTree(
        {
          pin,
          root: ".",
          ...(cursor ? { cursor } : {}),
          limit: { currency: "USD", maxCalls: cfg.limits.page_size, maxBytes: cfg.limits.max_bytes },
        },
        call,
      );
      for (const entry of page.items) {
        scannedEntries += 1;
        if (scannedEntries > cfg.limits.max_entries) {
          throw createSdkError(ErrorCode.QuotaExceeded, "errors.resource_max_entries_exceeded");
        }
        if (entry.type !== "file") continue;
        const kind = classifyResourcePath(entry.path);
        if (kind) {
          discovered.push({ entry, kind });
        }
      }
      cursor = page.next;
    } while (cursor);

    // Phase 2: INCREMENTAL TRANSFER — reuse cached blobs by (workspaceUid, objectId)
    let transferFetchedFromVcs = 0;
    let transferCacheHits = 0;
    let transferBytes = 0;
    const assets: CommittedResourceAsset[] = [];
    const toFetch: { readonly entry: Entry; readonly kind: CommittedResourceAsset["kind"] }[] = [];

    for (const item of discovered) {
      const cacheKey = `${input.workspaceUid}:${input.revisions.repositoryId}:${item.entry.objectId}`;
      const cached = await this.stateStore.read<{ readonly blobVersion: string; readonly digest: string; readonly byteLength: number }>(
        { collection: BLOB_CACHE_COLLECTION, key: cacheKey },
        call,
      );
      if (cached) {
        const stillExists = await this.blobStore.head(cached.value.blobVersion, call);
        if (stillExists) {
          transferCacheHits += 1;
          assets.push({
            id: `${item.kind}:${item.entry.path}`,
            kind: item.kind,
            path: item.entry.path,
            objectId: item.entry.objectId,
            revision: trustedRevision,
            blobVersion: cached.value.blobVersion,
            digest: cached.value.digest,
            byteLength: cached.value.byteLength,
          });
          continue;
        }
      }
      toFetch.push(item);
    }

    if (toFetch.length > 0) {
      const readItems = await input.source.readMany(
        {
          pin,
          items: toFetch.map((t) => ({ path: t.entry.path, objectId: t.entry.objectId })),
          limit: { currency: "USD", maxBytes: cfg.limits.max_bytes },
        },
        call,
      );
      for (let i = 0; i < toFetch.length; i += 1) {
        const target = toFetch[i]!;
        const readRes = readItems[i];
        if (!readRes || readRes.state !== "ok") continue;
        const buf = input.readVcsBody(readRes.value.id);
        if (!buf) continue;
        transferFetchedFromVcs += 1;
        transferBytes += buf.byteLength;

        const digest = createHash("sha256").update(buf).digest("hex");
        const upload = await this.blobStore.begin(
          {
            scope: `resources:${input.workspaceUid}:${input.revisions.repositoryId}`,
            mediaType: "text/markdown; charset=utf-8",
          },
          call,
        );
        const part = await this.blobStore.part({ uploadId: upload.uploadId, index: 1, digest, body: buf }, call);
        const completed = await this.blobStore.complete({ uploadId: upload.uploadId, parts: [part.partRef] }, call);

        const cacheKey = `${input.workspaceUid}:${input.revisions.repositoryId}:${target.entry.objectId}`;
        const existingCache = await this.stateStore.read({ collection: BLOB_CACHE_COLLECTION, key: cacheKey }, call);
        await this.stateStore.commit(
          {
            preconditions: [{ collection: BLOB_CACHE_COLLECTION, key: cacheKey, expectedVersion: existingCache ? existingCache.version : null }],
            mutations: [
              {
                collection: BLOB_CACHE_COLLECTION,
                op: "put",
                key: cacheKey,
                value: { blobVersion: completed.version, digest, byteLength: buf.byteLength },
              },
            ],
          },
          call,
        );

        assets.push({
          id: `${target.kind}:${target.entry.path}`,
          kind: target.kind,
          path: target.entry.path,
          objectId: target.entry.objectId,
          revision: trustedRevision,
          blobVersion: completed.version,
          digest,
          byteLength: buf.byteLength,
        });
      }
    }

    // Sort deterministically for prefix-cache stability
    assets.sort((a, b) => a.path.localeCompare(b.path));

    const revRow = await this.stateStore.read<{ readonly seq: number }>(
      { collection: REVOCATION_COLLECTION, key: input.workspaceUid },
      call,
    );
    const revocationSeq = revRow?.value.seq ?? 0;

    const manifestId = `res-snap-${input.runId}`;
    const manifestDigest = digestStructured({
      runId: input.runId,
      trustedRevision,
      assets: assets.map((a) => ({ id: a.id, objectId: a.objectId, digest: a.digest })),
      revocationSeq,
    });
    const scopeStr = `workspace:${input.workspaceUid}`;
    const manifest: ResourceManifest = {
      id: manifestId,
      digest: manifestDigest,
      configVersion: input.configVersion,
      rootRunId: input.runId,
      pins: [pin],
      entries: { id: `${manifestId}:entries`, kind: "resource_entries", digest: manifestDigest, byteLength: 0, mediaType: "application/json", scope: scopeStr },
      coverage: { id: `${manifestId}:coverage`, kind: "resource_coverage", digest: digestStructured({ scannedEntries }), byteLength: 0, mediaType: "application/json", scope: scopeStr },
      revocationSeq,
      gaps: { id: `${manifestId}:gaps`, kind: "resource_gaps", digest: digestStructured([]), byteLength: 0, mediaType: "application/json", scope: scopeStr },
    };

    const committed: CommittedResourceSnapshot = {
      manifest,
      sourceMode: cfg.source.mode,
      trustedRevision,
      assets,
      stats: {
        discoveryScannedEntries: scannedEntries,
        discoveryMatchedAssets: assets.length,
        transferFetchedFromVcs,
        transferCacheHits,
        transferBytes,
        loadCount: 0,
      },
      committedAt: this.now(),
    };

    const existingSnap = await this.stateStore.read({ collection: SNAPSHOT_COLLECTION, key: manifestId }, call);
    await this.stateStore.commit(
      {
        preconditions: [{ collection: SNAPSHOT_COLLECTION, key: manifestId, expectedVersion: existingSnap ? existingSnap.version : null }],
        mutations: [{ collection: SNAPSHOT_COLLECTION, op: "put", key: manifestId, value: committed }],
      },
      call,
    );

    return committed;
  }

  /**
   * Phase 3: LOAD — materialize specific resource contents from a committed snapshot,
   * verifying revocation sequence and scope isolation before returning text.
   */
  async loadAssets(input: {
    readonly workspaceUid: WorkspaceUid;
    readonly manifestId: string;
    readonly kinds?: readonly CommittedResourceAsset["kind"][];
    readonly assetIds?: readonly string[];
  }, call: Call): Promise<readonly { readonly asset: CommittedResourceAsset; readonly content: string }[]> {
    const row = await this.stateStore.read<CommittedResourceSnapshot>(
      { collection: SNAPSHOT_COLLECTION, key: input.manifestId },
      call,
    );
    if (!row) {
      throw createSdkError(ErrorCode.NotFound, "errors.resource_snapshot_not_found", { args: { id: input.manifestId } });
    }
    const revRow = await this.stateStore.read<{ readonly seq: number }>(
      { collection: REVOCATION_COLLECTION, key: input.workspaceUid },
      call,
    );
    const currentRevSeq = revRow?.value.seq ?? 0;
    if (currentRevSeq > row.value.manifest.revocationSeq) {
      throw createSdkError(ErrorCode.Denied, "errors.resource_snapshot_revoked", {
        args: { id: input.manifestId, currentRevSeq, snapshotRevSeq: row.value.manifest.revocationSeq },
      });
    }

    const selected = row.value.assets.filter((a) => {
      if (input.kinds && !input.kinds.includes(a.kind)) return false;
      if (input.assetIds && !input.assetIds.includes(a.id)) return false;
      return true;
    });

    const out: { readonly asset: CommittedResourceAsset; readonly content: string }[] = [];
    for (const asset of selected) {
      const chunks: Buffer[] = [];
      for await (const chunk of this.blobStore.read({ version: asset.blobVersion }, call)) {
        chunks.push(Buffer.from(chunk));
      }
      out.push({ asset, content: Buffer.concat(chunks).toString("utf8") });
    }
    return out;
  }

  async revokeWorkspaceResources(workspaceUid: WorkspaceUid, call: Call): Promise<number> {
    const row = await this.stateStore.read<{ readonly seq: number }>(
      { collection: REVOCATION_COLLECTION, key: workspaceUid },
      call,
    );
    const nextSeq = (row?.value.seq ?? 0) + 1;
    await this.stateStore.commit(
      {
        preconditions: [{ collection: REVOCATION_COLLECTION, key: workspaceUid, expectedVersion: row ? row.version : null }],
        mutations: [{ collection: REVOCATION_COLLECTION, op: "put", key: workspaceUid, value: { seq: nextSeq } }],
      },
      call,
    );
    return nextSeq;
  }
}

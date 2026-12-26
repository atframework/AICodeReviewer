import { createHash } from "node:crypto";

import {
  createSdkError,
  digestStructured,
  ErrorCode,
  SdkError,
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
  readonly kind: "instruction" | "skill" | "skill_policy" | "prompt" | "agent_rule";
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
  readonly trustedRevision?: string;
  readonly assets: readonly CommittedResourceAsset[];
  readonly gaps?: readonly { readonly id: string; readonly reason: string }[];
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
  if ((lower.startsWith(".agents/skills/") || lower.startsWith(".codex/skills/")) &&
      lower.endsWith("/agents/openai.yaml")) return "skill_policy";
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
    readonly trustedRevisions?: RevisionSet;
    readonly extraRevisions?: readonly { readonly binding: string; readonly namespace: string; readonly revisions: RevisionSet }[];
    readonly sourceGaps?: readonly { readonly id: string; readonly reason: string }[];
  }, call: Call): Promise<CommittedResourceSnapshot> {
    const cfg = input.config ?? DEFAULT_AGENT_RESOURCES_CONFIG;
    const manifestId = `res-snap-${input.runId}`;
    const previous = await this.stateStore.read<CommittedResourceSnapshot>({ collection: SNAPSHOT_COLLECTION, key: manifestId }, call);
    if (previous) {
      await this.assertSnapshotAccess(previous.value, input.workspaceUid, call);
      return previous.value;
    }
    if (input.workspaceUid !== (call.scope.workspaceUid ?? call.scope.workspaceId)) {
      throw createSdkError(ErrorCode.Denied, "errors.resource_workspace_denied");
    }
    const deadlineMs = Math.min(call.deadlineMs, this.now() + cfg.limits.deadline_ms);
    const signal = AbortSignal.any([call.signal, AbortSignal.timeout(Math.max(1, deadlineMs - this.now()))]);
    call = { ...call, deadlineMs, signal, scope: { ...call.scope, deadlineMs, signal } };
    const revocationKey = { collection: REVOCATION_COLLECTION, key: input.workspaceUid };
    const revRow = await this.stateStore.read<{ readonly seq: number }>(revocationKey, call);
    if (cfg.source.mode === "trusted_ref" && !input.trustedRevisions) {
      throw createSdkError(ErrorCode.InvalidContract, "errors.resource_trusted_ref_missing");
    }
    const primary = input.trustedRevisions ?? input.revisions;
    // Head in shadow mode belongs to a separate review. A root commit has no Base resources.
    const trustedRevision = cfg.source.mode === "trusted_ref" || cfg.source.mode === "trusted_head"
      ? primary.headRevision : primary.baseRevision;
    const sources = [
      ...(trustedRevision ? [{
        revisions: primary, version: trustedRevision,
        binding: cfg.source.mode === "trusted_ref" ? cfg.source.binding : "primary-vcs", namespace: "",
      }] : []),
      ...(input.extraRevisions ?? []).map(({ revisions, binding, namespace }) => ({ revisions, binding, namespace, version: revisions.headRevision })),
    ];
    const pins = sources.map(({ revisions, version, binding, namespace }) => {
      const pinDigest = digestStructured([revisions.repositoryId, revisions.viewDigest, version, binding, namespace]);
      const pin: SourcePin = {
        binding, repository: revisions.repositoryId, ...(revisions.repositoryPath ? { repositoryPath: revisions.repositoryPath } : {}),
        version, viewDigest: revisions.viewDigest, kind: revisions.kind,
        proof: {
          id: `pin-${pinDigest.slice(0, 16)}`, kind: "vcs_pin", digest: pinDigest, byteLength: 0,
          mediaType: "application/json", scope: `workspace:${input.workspaceUid}`, revision: version,
        },
      };
      return { pin, namespace };
    });

    type Discovered = Pick<CommittedResourceAsset, "id" | "kind"> & { readonly entry: Entry };
    const discovered = new Map<SourcePin, Discovered[]>();
    const ids = new Set<string>();
    const enabled = new Set(cfg.enabled_providers);
    const providers = { instruction: "instructions", agent_rule: "instructions", skill: "skills", skill_policy: "skills", prompt: "prompts" };
    let scannedEntries = 0;
    for (const { pin, namespace } of pins) {
      const entries: Discovered[] = [];
      discovered.set(pin, entries);
      const cursors = new Set<string>();
      let cursor: string | undefined;
      do {
        signal.throwIfAborted();
        const page = await input.source.listTree({
          pin, root: ".", ...(cursor ? { cursor } : {}),
          limit: { currency: "USD", maxCalls: cfg.limits.page_size, ...(cfg.limits.max_bytes ? { maxBytes: cfg.limits.max_bytes } : {}) },
        }, call);
        for (const entry of page.items) {
          scannedEntries++;
          if (cfg.limits.max_entries !== undefined && scannedEntries > cfg.limits.max_entries) throw createSdkError(ErrorCode.QuotaExceeded, "errors.resource_max_entries_exceeded");
          if (entry.type !== "file") continue;
          const kind = classifyResourcePath(entry.path);
          if (!kind || !enabled.has(providers[kind])) continue;
          const id = `${namespace ? `${namespace}/` : ""}${kind}:${entry.path}`;
          if (ids.has(id)) throw createSdkError(ErrorCode.Conflict, "errors.resource_id_duplicate", { args: { id } });
          ids.add(id);
          entries.push({ entry, kind, id });
        }
        cursor = page.next;
        if (cursor && cursors.has(cursor)) throw createSdkError(ErrorCode.Conflict, "errors.resource_tree_cursor_repeated");
        if (cursor) cursors.add(cursor);
      } while (cursor);
    }

    // Phase 2: INCREMENTAL TRANSFER — reuse cached blobs by (workspaceUid, objectId)
    let transferFetchedFromVcs = 0;
    let transferCacheHits = 0;
    let transferBytes = 0;
    const assets: CommittedResourceAsset[] = [];
    type CachedBody = Pick<CommittedResourceAsset, "blobVersion" | "digest" | "byteLength">;
    const gaps = [...(input.sourceGaps ?? [])];
    const cacheFor = (pin: SourcePin, entry: Entry) => ({
      collection: BLOB_CACHE_COLLECTION,
      key: digestStructured([input.workspaceUid, pin.kind, pin.repository, pin.repositoryPath ?? "", entry.objectId]),
    });
    const assemble = (pin: SourcePin, item: Discovered, body: CachedBody): CommittedResourceAsset => ({
      id: item.id, kind: item.kind, path: item.entry.path, objectId: item.entry.objectId, revision: pin.version, ...body,
    });
    const batchSize = Math.min(128, cfg.limits.page_size);
    for (const [pin, entries] of discovered) {
      const toFetch = [];
      for (const entry of entries) {
        signal.throwIfAborted();
        const cached = await this.stateStore.read<CachedBody>(cacheFor(pin, entry.entry), call);
        if (cached && await this.blobStore.head(cached.value.blobVersion, call)) {
          assets.push(assemble(pin, entry, cached.value));
          transferCacheHits++;
        } else {
          toFetch.push(entry);
        }
      }
      for (let i = 0; i < toFetch.length; i += batchSize) {
        signal.throwIfAborted();
        const batch = toFetch.slice(i, i + batchSize);
        const remaining = (cfg.limits.max_bytes ?? Infinity) - transferBytes;
        if (remaining <= 0) {
          for (const { id } of batch) gaps.push({ id, reason: "resource_max_bytes_exceeded" });
          continue;
        }
        const read = await input.source.readMany({
          pin, items: batch.map(({ entry }) => ({ path: entry.path, objectId: entry.objectId })),
          limit: { currency: "USD", ...(Number.isFinite(remaining) ? { maxBytes: remaining } : {}) },
        }, call);
        for (const [index, item] of batch.entries()) {
          const result = read[index];
          const body = result?.state === "ok" && result.path === item.entry.path ? input.readVcsBody(result.value.id) : undefined;
          if (!body || transferBytes + body.byteLength > (cfg.limits.max_bytes ?? Infinity)) {
            gaps.push({ id: item.id, reason: body ? "resource_max_bytes_exceeded" : "resource_content_unavailable" });
            continue;
          }
          transferBytes += body.byteLength;
          transferFetchedFromVcs++;
          const digest = createHash("sha256").update(body).digest("hex");
          const upload = await this.blobStore.begin({
            scope: `resources:${encodeURIComponent(input.workspaceUid)}:${encodeURIComponent(pin.repository)}`, mediaType: "text/markdown; charset=utf-8",
          }, call);
          const part = await this.blobStore.part({ uploadId: upload.uploadId, index: 1, digest, body }, call);
          const { version } = await this.blobStore.complete({ uploadId: upload.uploadId, parts: [part.partRef] }, call);
          const cache = cacheFor(pin, item.entry);
          const existing = await this.stateStore.read<CachedBody>(cache, call);
          let value: CachedBody = { blobVersion: version, digest, byteLength: body.byteLength };
          if (existing?.value.digest === digest && await this.blobStore.head(existing.value.blobVersion, call)) {
            await this.blobStore.delete(version, call);
            assets.push(assemble(pin, item, existing.value));
            continue;
          }
          try {
            await this.stateStore.commit({
              preconditions: [{ ...cache, expectedVersion: existing?.version ?? null }],
              mutations: [{ ...cache, op: "put", value }],
            }, call);
          } catch (error) {
            await this.blobStore.delete(version, call);
            if (!(error instanceof SdkError) || error.code !== ErrorCode.Conflict) throw error;
            const saved = await this.stateStore.read<CachedBody>(cache, call);
            if (!saved || saved.value.digest !== digest) throw error;
            value = saved.value;
          }
          assets.push(assemble(pin, item, value));
        }
      }
    }
    const loadedIds = new Set(assets.map(({ id }) => id));
    if (assets.some(({ id }) => /^instruction:(?:agents|claude)\.md$/iu.test(id))) loadedIds.add("instructions/root");
    for (const required of cfg.required) {
      if (!loadedIds.has(required)) throw createSdkError(ErrorCode.NotFound, "errors.resource_required_missing", { args: { required } });
    }

    // Sort deterministically for prefix-cache stability
    assets.sort((a, b) => a.id.localeCompare(b.id));

    const revocationSeq = revRow?.value.seq ?? 0;

    const manifestDigest = digestStructured({
      runId: input.runId,
      pins: pins.map(({ pin }) => pin.proof.digest),
      assets: assets.map((a) => ({ id: a.id, objectId: a.objectId, digest: a.digest })),
      revocationSeq,
      gaps,
    });
    const scopeStr = `workspace:${input.workspaceUid}`;
    const manifest: ResourceManifest = {
      id: manifestId,
      digest: manifestDigest,
      configVersion: input.configVersion,
      rootRunId: input.runId,
      pins: pins.map(({ pin }) => pin),
      entries: { id: `${manifestId}:entries`, kind: "resource_entries", digest: manifestDigest, byteLength: 0, mediaType: "application/json", scope: scopeStr },
      coverage: { id: `${manifestId}:coverage`, kind: "resource_coverage", digest: digestStructured({ scannedEntries }), byteLength: 0, mediaType: "application/json", scope: scopeStr },
      revocationSeq,
      gaps: { id: `${manifestId}:gaps`, kind: "resource_gaps", digest: digestStructured(gaps), byteLength: 0, mediaType: "application/json", scope: scopeStr },
    };

    const committed: CommittedResourceSnapshot = {
      manifest,
      sourceMode: cfg.source.mode,
      ...(trustedRevision ? { trustedRevision } : {}),
      assets,
      gaps,
      stats: {
        discoveryScannedEntries: scannedEntries,
        discoveryMatchedAssets: ids.size,
        transferFetchedFromVcs,
        transferCacheHits,
        transferBytes,
        loadCount: 0,
      },
      committedAt: this.now(),
    };

    await this.stateStore.commit(
      {
        preconditions: [
          { collection: SNAPSHOT_COLLECTION, key: manifestId, expectedVersion: null },
          { ...revocationKey, expectedVersion: revRow?.version ?? null },
        ],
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
    const snapshot = await this.readSnapshot(input, call);
    const selected = snapshot.assets.filter((a) => {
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
    await this.assertSnapshotAccess(snapshot, input.workspaceUid, call);
    return out;
  }

  async readSnapshot(input: { readonly workspaceUid: WorkspaceUid; readonly manifestId: string }, call: Call): Promise<CommittedResourceSnapshot> {
    const row = await this.stateStore.read<CommittedResourceSnapshot>({ collection: SNAPSHOT_COLLECTION, key: input.manifestId }, call);
    if (!row) throw createSdkError(ErrorCode.NotFound, "errors.resource_snapshot_not_found", { args: { id: input.manifestId } });
    await this.assertSnapshotAccess(row.value, input.workspaceUid, call);
    return row.value;
  }

  async assertSnapshotAccess(snapshot: CommittedResourceSnapshot, workspaceUid: WorkspaceUid, call: Call): Promise<void> {
    if (snapshot.manifest.entries.scope !== `workspace:${workspaceUid}` || workspaceUid !== (call.scope.workspaceUid ?? call.scope.workspaceId)) {
      throw createSdkError(ErrorCode.Denied, "errors.resource_workspace_denied");
    }
    const revRow = await this.stateStore.read<{ readonly seq: number }>({ collection: REVOCATION_COLLECTION, key: workspaceUid }, call);
    const currentRevSeq = revRow?.value.seq ?? 0;
    if (currentRevSeq > snapshot.manifest.revocationSeq) {
      throw createSdkError(ErrorCode.Denied, "errors.resource_snapshot_revoked", {
        args: { id: snapshot.manifest.id, currentRevSeq, snapshotRevSeq: snapshot.manifest.revocationSeq },
      });
    }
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

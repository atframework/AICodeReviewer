import { createHash, randomUUID } from "node:crypto";
import { statfs } from "node:fs/promises";
import { cpSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve, toNamespacedPath } from "node:path";

import type { CodeGraph, Node as GraphNode } from "@colbymchenry/codegraph";
import type * as NativeCodeGraph from "@colbymchenry/codegraph";
import { createSdkError, definePlugin, digestStructured, ErrorCode, Port, type Call, type ContributionId, type Ref } from "@aicr/plugin-sdk";
import type { Inspection, KnowledgeEvidence, KnowledgeSnapshot, Retriever } from "@aicr/plugin-sdk/contracts/knowledge";
import type { Indexer, IndexRef, TreeRef } from "@aicr/plugin-sdk/contracts/source";

const require = createRequire(import.meta.url);
const BACKEND = "codegraph";
const VERSION = "1.6.0";
const NATIVE_INDEX_DIR = ".codegraph";
const MANIFEST = "index.json";
const EXCLUDED = new Set([NATIVE_INDEX_DIR, ".git", "node_modules"]);
const indexIdPattern = /^cg-[a-f0-9-]{36}$/u;
const workspaceFor = (call: Call) => call.scope.workspaceUid ?? call.scope.workspaceId;

interface SourceFile {
  readonly path: string;
  readonly digest: string;
  readonly bytes: number;
}

interface Manifest {
  readonly index: IndexRef;
  readonly files: readonly SourceFile[];
  readonly builtAt: number;
  readonly buildMs: number;
  readonly indexedFiles: number;
  readonly failedFiles: number;
  readonly indexedBytes: number;
  readonly coverage: number;
}

export interface CodeGraphConfig {
  readonly rootDir: string;
  readonly allowedPathsFilter?: (path: string) => boolean;
  readonly now?: () => number;
}

function readJson<T>(path: string): T | undefined {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function nativeLibrary(): typeof NativeCodeGraph {
  return require("@colbymchenry/codegraph") as typeof NativeCodeGraph;
}

export function createCodeGraphPlugin(config: CodeGraphConfig) {
  const root = resolve(config.rootDir);
  const now = config.now ?? Date.now;
  // Keep the SQLite WAL path short and preserve long paths for the native Windows adapter.
  const workspaceDir = (call: Call) => join(root, digestStructured(workspaceFor(call)).slice(0, 40));
  const graphDir = (indexId: string, call: Call) => join(workspaceDir(call), indexId, "source");
  const pointerPath = (scope: string, revision: string, call: Call) => join(workspaceDir(call), "by-revision", digestStructured([scope, revision]));
  const revokedDir = (call: Call) => join(workspaceDir(call), "revoked");
  const isAllowed = (path: string, call: Call) =>
    config.allowedPathsFilter?.(path) !== false && !readJson<{ revoked: true }>(join(revokedDir(call), digestStructured(path)));

  function manifests(call: Call): readonly Manifest[] {
    try {
      return readdirSync(workspaceDir(call)).flatMap((entry) => lookup(entry, call) ?? []);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  }

  function lookup(indexId: string, call: Call): Manifest | undefined {
    if (!indexIdPattern.test(indexId)) return undefined;
    return readJson<Manifest>(join(workspaceDir(call), indexId, MANIFEST));
  }

  function pinned(snapshot: KnowledgeSnapshot, call: Call): Manifest | undefined {
    const manifest = lookup(snapshot.snapshotId, call);
    return manifest?.index.permissionPartition === snapshot.scope && manifest.index.syncedRevision === snapshot.revision ? manifest : undefined;
  }

  function authorizedScope(scope: string, call: Call): boolean {
    const workspace = encodeURIComponent(workspaceFor(call));
    return scope.startsWith(`${workspace}:formal:`) || scope.startsWith(`${workspace}:temporary:`);
  }

  /** Copy only approved regular files to the private directory CodeGraph can index. */
  function materializeTree(source: string, target: string, call: Call): SourceFile[] {
    const files: SourceFile[] = [];
    const visit = (dir: string, prefix: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        call.signal.throwIfAborted();
        if (EXCLUDED.has(entry.name.toLowerCase()) || entry.isSymbolicLink()) continue;
        const path = prefix ? `${prefix}/${entry.name}` : entry.name;
        const fullPath = join(dir, entry.name);
        if (entry.isDirectory()) visit(fullPath, path);
        else if (entry.isFile() && isAllowed(path, call)) {
          const contents = readFileSync(fullPath);
          const destination = join(target, path);
          mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
          writeFileSync(destination, contents, { mode: 0o600 });
          files.push({ path, bytes: contents.length, digest: createHash("sha256").update(contents).digest("hex") });
        }
      }
    };
    visit(source, "");
    return files.sort((a, b) => a.path.localeCompare(b.path));
  }

  async function build(tree: TreeRef, scope: string, revision: string, call: Call, previous?: Manifest): Promise<IndexRef> {
    if (!tree.readOnly || !authorizedScope(scope, call)) throw createSdkError(ErrorCode.Denied, "errors.codegraph_scope_mismatch");
    const library = nativeLibrary();
    const indexId = `cg-${randomUUID()}`;
    const output = graphDir(indexId, call);
    mkdirSync(output, { recursive: true, mode: 0o700 });
    const startedAt = now();
    try {
      const files = materializeTree(resolve(tree.rootRef), output, call);
      const previousFiles = new Map(previous?.files.map((file) => [file.path, file.digest]));
      const changed = files.filter((file) => previousFiles.get(file.path) !== file.digest).map((file) => file.path);
      const kept = new Set(files.map((file) => file.path));
      const removed = [...previousFiles.keys()].filter((path) => !kept.has(path));
      const canSync = previous?.coverage === 1;
      if (canSync) cpSync(join(graphDir(previous.index.indexId, call), NATIVE_INDEX_DIR), join(output, NATIVE_INDEX_DIR), { recursive: true });
      const nativeRoot = toNamespacedPath(output);
      const graph = canSync ? await library.CodeGraph.open(nativeRoot, { sync: false }) : await library.CodeGraph.init(nativeRoot, { index: false });
      let stats: ReturnType<CodeGraph["getStats"]>;
      let failedFiles = 0;
      let discovered = 0;
      try {
        if (canSync) {
          const paths = [...changed, ...removed];
          if (paths.length) await graph.sync({ paths, signal: call.signal });
          failedFiles = changed.filter((path) => {
            const language = library.detectLanguage(path);
            return language && library.isLanguageSupported(language) && !graph.getFile(path);
          }).length;
        } else {
          const full = await graph.indexAll({ signal: call.signal });
          discovered = full.filesDiscovered ?? full.filesIndexed + full.filesErrored + full.filesSkipped;
          failedFiles = Math.max(full.filesErrored, discovered - full.filesIndexed - full.filesSkipped);
          if (!full.success && !failedFiles) throw createSdkError(ErrorCode.InternalError, "errors.codegraph_index_failed");
        }
        stats = graph.getStats();
      } finally {
        graph.close();
      }
      // Queries reopen the native database without syncing. Incremental builds
      // get a new source tree, so the staged plaintext need not survive indexing.
      for (const entry of readdirSync(output)) {
        if (entry !== NATIVE_INDEX_DIR) rmSync(join(output, entry), { recursive: true, force: true, maxRetries: 3 });
      }
      call.signal.throwIfAborted();
      if (files.some(({ path }) => !isAllowed(path, call))) throw createSdkError(ErrorCode.Denied, "errors.codegraph_scope_changed");
      const index: IndexRef = {
        indexId, source: tree.treeId, permissionPartition: scope, parserVersion: `codegraph-${VERSION}`,
        manifestDigest: digestStructured(files), syncedRevision: revision,
      };
      const manifest: Manifest = {
        index, files, builtAt: now(), buildMs: now() - startedAt,
        indexedFiles: stats.fileCount, indexedBytes: stats.dbSizeBytes, failedFiles,
        coverage: failedFiles ? stats.fileCount / Math.max(discovered, stats.fileCount + failedFiles) : 1,
      };
      const pending = join(dirname(output), `${MANIFEST}.tmp`);
      writeFileSync(pending, JSON.stringify(manifest), { encoding: "utf8", mode: 0o600, flush: true });
      renameSync(pending, join(dirname(output), MANIFEST));
      const pointer = pointerPath(scope, revision, call);
      const pendingPointer = `${pointer}.${indexId}`;
      mkdirSync(dirname(pointer), { recursive: true, mode: 0o700 });
      try {
        writeFileSync(pendingPointer, JSON.stringify(indexId), { encoding: "utf8", mode: 0o600, flush: true });
        renameSync(pendingPointer, pointer);
      } finally {
        rmSync(pendingPointer, { force: true });
      }
      return index;
    } catch (error) {
      rmSync(dirname(output), { recursive: true, force: true });
      throw error;
    }
  }

  async function withIndex<T>(manifest: Manifest, call: Call, query: (graph: CodeGraph) => T): Promise<T> {
    call.signal.throwIfAborted();
    const graph = await nativeLibrary().CodeGraph.open(toNamespacedPath(graphDir(manifest.index.indexId, call)), { readOnly: true, sync: false });
    try {
      call.signal.throwIfAborted();
      return query(graph);
    } finally {
      graph.close();
    }
  }

  function citation(manifest: Manifest, node: GraphNode, call: Call): Ref | undefined {
    const path = node.filePath.replaceAll("\\", "/");
    const file = manifest.files.find((source) => source.path === path);
    if (!file || !isAllowed(path, call)) return undefined;
    return {
      id: node.id, kind: "symbol", digest: file.digest, byteLength: file.bytes, mediaType: "text/plain",
      path, scope: manifest.index.permissionPartition, revision: manifest.index.syncedRevision,
    };
  }

  function evidence(manifest: Manifest, node: GraphNode, call: Call, score: number, relationType = "symbol", note = ""): KnowledgeEvidence[] {
    const cite = citation(manifest, node, call);
    if (!cite) return [];
    return [{
      entryId: `${manifest.index.indexId}:${node.id}`, backendId: BACKEND, version: 1, score, relationType,
      text: `${node.kind} ${node.qualifiedName} (${cite.path}:${node.startLine})${note}`, citations: [cite],
    }];
  }

  const indexer: Indexer = {
    build: ({ tree, version, knowledgeScope }, call) => build(tree, knowledgeScope ?? "", version, call),
    async incremental({ previous, deltaRef, tree }, call) {
      const manifest = lookup(previous.indexId, call);
      if (!manifest || !tree || !deltaRef.revision || deltaRef.scope !== manifest.index.permissionPartition) {
        throw createSdkError(ErrorCode.InvalidContract, "errors.codegraph_incremental_snapshot_required");
      }
      return build(tree, manifest.index.permissionPartition, deltaRef.revision, call, manifest);
    },
    async verify({ index, snapshot }, call) {
      const manifest = lookup(index.indexId, call);
      const valid = manifest?.index.syncedRevision === snapshot && manifest.index.manifestDigest === index.manifestDigest;
      const coverage = valid ? manifest.coverage : 0;
      return { complete: coverage === 1, coverageRatio: coverage };
    },
    async stats(index, call) {
      const manifest = lookup(index.indexId, call);
      return { files: manifest?.indexedFiles ?? 0, bytes: manifest?.indexedBytes ?? 0, builtAt: manifest?.builtAt ?? 0 };
    },
    async expire(index, call) {
      if (lookup(index.indexId, call)) rmSync(dirname(graphDir(index.indexId, call)), { recursive: true, force: true });
      return { id: index.indexId, operationId: call.operationId, state: "confirmed", at: now(), digest: index.manifestDigest };
    },
  };

  const retriever: Retriever = {
    async capabilities() {
      return { backendId: BACKEND, relationTypes: ["symbol", "calls"], supportsExactProbe: true, supportsEnumerate: false, readOnly: true };
    },
    async pin({ scope, revision }, call) {
      const indexId = authorizedScope(scope, call) ? readJson<string>(pointerPath(scope, revision, call)) : undefined;
      const manifest = indexId && lookup(indexId, call);
      return { snapshotId: manifest ? manifest.index.indexId : "unbuilt", scope, revision, version: 1, purpose: scope.includes(":temporary:") ? "temporary" : "formal" };
    },
    async search({ query, paths, snapshot, cursor, limit }, call) {
      const manifest = pinned(snapshot, call);
      if (!manifest) return { items: [], snapshot: snapshot.snapshotId, truncated: false };
      const size = Math.max(1, Math.min(200, limit.maxCalls ?? 20));
      const offset = cursor && /^\d{1,9}$/u.test(cursor) ? Number(cursor) : 0;
      return withIndex(manifest, call, (graph) => {
        const matches = paths?.length
          ? paths.flatMap((path) => isAllowed(path, call) ? graph.getNodesInFile(path) : [])
              .filter((node) => node.kind !== "file")
              .slice(offset, offset + size + 1)
              .map((node, rank) => ({ node, score: 1 / (1 + offset + rank) }))
          : graph.searchNodes(query, { limit: size + 1, offset });
        return {
          items: matches.slice(0, size).flatMap(({ node, score }) => evidence(manifest, node, call, score)),
          snapshot: snapshot.snapshotId, truncated: matches.length > size,
          ...(matches.length > size ? { next: String(offset + size) } : {}),
        };
      });
    },
    async expand({ hit, limit }, call) {
      const [indexId, ...parts] = hit.entryId.split(":");
      const manifest = lookup(indexId ?? "", call);
      if (!manifest) return [];
      return withIndex(manifest, call, (graph) => {
        const target = graph.getNode(parts.join(":"));
        if (!target || !citation(manifest, target, call)) return [];
        return graph.getCallers(target.id, 1).slice(0, limit.maxCalls ?? 10).flatMap(({ node, edge }) =>
          evidence(manifest, node, call, 0.75, "calls", ` → ${target.qualifiedName} (static graph, confirm against pinned source; provenance=${edge.provenance ?? "unknown"})`),
        );
      });
    },
    async hydrate(hit, call) {
      const manifest = lookup(hit.entryId.split(":", 1)[0] ?? "", call);
      if (!manifest) return [];
      return hit.citations.filter((ref) => ref.scope === manifest.index.permissionPartition && ref.revision === manifest.index.syncedRevision &&
        ref.path !== undefined && isAllowed(ref.path, call) && manifest.files.some((file) => file.path === ref.path && file.digest === ref.digest));
    },
    async cancel(queryId, call) {
      return { id: queryId, operationId: call.operationId, state: "confirmed", at: now(), digest: digestStructured(queryId) };
    },
  };

  const inspection: Inspection = {
    async probe({ snapshot, query }, call) {
      const manifest = pinned(snapshot, call);
      if (!manifest) return { state: "lagging", entryIds: [], reasonCode: "codegraph_not_built" };
      if (query.startsWith("dynamic_dispatch:")) return { state: "inapplicable", entryIds: [], reasonCode: "dynamic_dispatch_unknown" };
      return withIndex(manifest, call, (graph) => {
        const [path, symbol] = query.includes("#") ? query.split("#", 2) : [undefined, query];
        if (path && !isAllowed(path, call)) return { state: "denied", entryIds: [] };
        const entryIds = graph.getNodesByName(symbol ?? "")
          .filter((node) => (!path || node.filePath.replaceAll("\\", "/") === path) && citation(manifest, node, call))
          .map(({ id }) => `${manifest.index.indexId}:${id}`);
        if (entryIds.length) return { state: "present", entryIds };
        if (manifest.coverage < 1 || !path || !graph.getFile(path)) return { state: "inapplicable", entryIds, reasonCode: "codegraph_absence_unverified" };
        return { state: "missing", entryIds };
      });
    },
  };

  return {
    indexer, retriever, inspection,
    async storage() {
      mkdirSync(root, { recursive: true, mode: 0o700 });
      const disk = await statfs(root);
      return { total: disk.blocks * disk.bsize, available: disk.bavail * disk.bsize,
        ...(disk.files > 0 ? { freeFiles: disk.ffree } : {}) };
    },
    supportsPath(path: string) {
      if (path.split("/").some((segment) => EXCLUDED.has(segment.toLowerCase()))) return false;
      const library = nativeLibrary();
      const language = library.detectLanguage(path);
      return language !== undefined && library.isLanguageSupported(language);
    },
    async revokePath(path: string, call: Call) {
      mkdirSync(revokedDir(call), { recursive: true, mode: 0o700 });
      writeFileSync(join(revokedDir(call), digestStructured(path)), JSON.stringify({ revoked: true }), { mode: 0o600, flush: true });
      for (const record of manifests(call)) {
        if (record.files.some((file) => file.path === path)) await indexer.expire(record.index, call);
      }
    },
    /** Garbage-collect superseded CodeGraph index directories no longer pinned by any active revision pointer. */
    async sweepStaleIndexes(maxAgeMs: number): Promise<number> {
      let swept = 0;
      let workspaceDirs: string[];
      try {
        workspaceDirs = readdirSync(root);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
        throw error;
      }
      const cutoff = now() - maxAgeMs;
      for (const wsEntry of workspaceDirs) {
        const wsPath = join(root, wsEntry);
        const pinnedIds = new Set<string>();
        const pointerDir = join(wsPath, "by-revision");
        try {
          for (const pFile of readdirSync(pointerDir)) {
            const targetId = readJson<string>(join(pointerDir, pFile));
            if (targetId) pinnedIds.add(targetId);
          }
        } catch {
          // no pointers yet
        }
        let entries: string[];
        try {
          entries = readdirSync(wsPath);
        } catch {
          continue;
        }
        for (const entry of entries) {
          if (!indexIdPattern.test(entry) || pinnedIds.has(entry)) continue;
          const manifest = readJson<Manifest>(join(wsPath, entry, MANIFEST));
          if (!manifest || manifest.builtAt <= cutoff) {
            rmSync(join(wsPath, entry), { recursive: true, force: true });
            swept++;
          }
        }
      }
      return swept;
    },
  };
}

export default definePlugin<CodeGraphConfig>({
  async activate(ctx) {
    const bundle = createCodeGraphPlugin(ctx.config);
    ctx.provide(Port.Indexer, BACKEND as ContributionId, bundle.indexer);
    ctx.provide(Port.Retriever, BACKEND as ContributionId, bundle.retriever);
    ctx.provide(Port.Inspection, BACKEND as ContributionId, bundle.inspection);
  },
});

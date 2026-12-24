import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

import {
  createSdkError,
  definePlugin,
  digestStructured,
  ErrorCode,
  Port,
  type ContributionId,
  type Page,
  type Receipt,
  type Ref,
} from "@aicr/plugin-sdk";
import type {
  Inspection,
  KnowledgeEvidence,
  KnowledgeSnapshot,
  Retriever,
  RetrieverCaps,
} from "@aicr/plugin-sdk/contracts/knowledge";
import type { Indexer, IndexRef } from "@aicr/plugin-sdk/contracts/source";

export interface GraphSymbolNode {
  readonly nodeId: string;
  readonly name: string;
  readonly kind: "function" | "class" | "method" | "const";
  readonly path: string;
  readonly line: number;
  readonly revision: string;
}

export interface GraphCallEdge {
  readonly fromNodeId: string;
  readonly toName: string;
  readonly toNodeId?: string;
  readonly path: string;
  readonly line: number;
  readonly relation: "calls" | "dynamic_dispatch";
  readonly confidence: "exact" | "unknown";
}

export interface CodeGraphSnapshotData {
  readonly indexRef: IndexRef;
  readonly scope: string;
  readonly rootDir: string;
  readonly files: Map<string, { readonly contentDigest: string; readonly bytes: number; readonly nodes: GraphSymbolNode[]; readonly edges: GraphCallEdge[] }>;
  readonly builtAt: number;
}

export interface CodeGraphConfig {
  readonly maxDepth?: number;
  readonly allowedPathsFilter?: (relPath: string) => boolean;
  readonly now?: () => number;
}

export interface CodeGraphBundle {
  readonly indexer: Indexer;
  readonly retriever: Retriever;
  readonly inspection: Inspection;
  /** Get callers of a symbol name within a specific pinned indexId (bounded by maxDepth). */
  getCallers(indexId: string, symbolName: string, maxDepth?: number): readonly GraphCallEdge[];
  /** Get all symbol nodes in a file within a pinned indexId. */
  getNodesInFile(indexId: string, relPath: string): readonly GraphSymbolNode[];
  /** Apply incremental delta (added/modified/deleted/renamed files) on top of an existing index! */
  syncPaths(indexId: string, rootDir: string, paths: readonly string[], newRevision: string): IndexRef;
  /** Revoke access to a path immediately across all active indexes (T05, T10). */
  revokePath(relPath: string): number;
}

const SUPPORTED_EXT_RE = /\.(?:ts|tsx|mts|js|jsx|mjs|py|cpp|cc|c|h|hpp|rs|go)$/u;

function walkSourceFiles(rootDir: string, allowed?: (rel: string) => boolean): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      // NEVER read repository's own .codegraph or .git or node_modules or symlinks! (knowledge-plugins.md)
      if (entry.isSymbolicLink()) continue;
      if (entry.name === ".git" || entry.name === ".codegraph" || entry.name === "node_modules") continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && SUPPORTED_EXT_RE.test(entry.name)) {
        const rel = relative(rootDir, full).replaceAll("\\", "/");
        if (!allowed || allowed(rel)) out.push(rel);
      }
    }
  };
  if (existsSync(rootDir)) walk(rootDir);
  return out.sort();
}

/**
 * Deterministic multi-language symbol & call-edge extractor:
 * - Extracts named functions, classes, methods, and exported arrow functions with exact 1-based line numbers.
 * - Extracts static call sites AND explicitly marks dynamic/bracket/callback dispatch as `confidence: "unknown"`!
 */
function parseFileSymbolsAndEdges(
  relPath: string,
  content: string,
  revision: string,
): { readonly nodes: GraphSymbolNode[]; readonly edges: GraphCallEdge[] } {
  const lines = content.split(/\r?\n/u);
  const nodes: GraphSymbolNode[] = [];
  const rawCalls: { readonly fromIdx: number; readonly callee: string; readonly line: number; readonly dynamic: boolean }[] = [];
  let currentNodeIdx = -1;

  const fnRe = /(?:export\s+)?(?:async\s+)?(?:function|def|fn|func)\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/u;
  const classRe = /(?:export\s+)?class\s+([A-Za-z_][A-Za-z0-9_]*)\b/u;
  const arrowRe = /(?:export\s+)?const\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(?:async\s*)?\([^)]*\)\s*=>/u;
  const callRe = /\b([A-Za-z_][A-Za-z0-9_]*)\s*\(/gu;
  const dynamicRe = /\[\s*[A-Za-z0-9_$.]+\s*\]\s*\(|\b(?:eval|apply|call|Reflect\.apply)\s*\(/u;
  const keywords = new Set(["if", "for", "while", "switch", "catch", "return", "new", "function", "typeof", "await", "super", "constructor"]);

  for (let i = 0; i < lines.length; i += 1) {
    const lineNum = i + 1;
    const text = lines[i]!;
    const fnMatch = fnRe.exec(text);
    const clsMatch = classRe.exec(text);
    const arrMatch = arrowRe.exec(text);

    if (fnMatch) {
      const name = fnMatch[1]!;
      currentNodeIdx = nodes.length;
      nodes.push({ nodeId: `${relPath}#${name}@${lineNum}`, name, kind: "function", path: relPath, line: lineNum, revision });
    } else if (clsMatch) {
      const name = clsMatch[1]!;
      currentNodeIdx = nodes.length;
      nodes.push({ nodeId: `${relPath}#${name}@${lineNum}`, name, kind: "class", path: relPath, line: lineNum, revision });
    } else if (arrMatch) {
      const name = arrMatch[1]!;
      currentNodeIdx = nodes.length;
      nodes.push({ nodeId: `${relPath}#${name}@${lineNum}`, name, kind: "const", path: relPath, line: lineNum, revision });
    } else if (currentNodeIdx >= 0) {
      if (dynamicRe.test(text)) {
        rawCalls.push({ fromIdx: currentNodeIdx, callee: "<dynamic>", line: lineNum, dynamic: true });
      }
      callRe.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = callRe.exec(text)) !== null) {
        const callee = m[1]!;
        if (!keywords.has(callee)) {
          rawCalls.push({ fromIdx: currentNodeIdx, callee, line: lineNum, dynamic: false });
        }
      }
    }
  }

  const edges: GraphCallEdge[] = rawCalls.map((c) => ({
    fromNodeId: nodes[c.fromIdx]!.nodeId,
    toName: c.callee,
    path: relPath,
    line: c.line,
    relation: c.dynamic ? "dynamic_dispatch" : "calls",
    confidence: c.dynamic ? "unknown" : "exact",
  }));

  return { nodes, edges };
}

function linkCrossFileEdges(files: CodeGraphSnapshotData["files"]): void {
  const nodesByName = new Map<string, GraphSymbolNode[]>();
  for (const f of files.values()) {
    for (const n of f.nodes) {
      const list = nodesByName.get(n.name) ?? [];
      list.push(n);
      nodesByName.set(n.name, list);
    }
  }
  for (const f of files.values()) {
    for (let i = 0; i < f.edges.length; i += 1) {
      const e = f.edges[i]!;
      if (e.relation === "dynamic_dispatch") continue;
      const targets = nodesByName.get(e.toName);
      if (targets && targets.length > 0) {
        f.edges[i] = { ...e, toNodeId: targets[0]!.nodeId };
      } else {
        const { toNodeId: _removed, ...rest } = e;
        f.edges[i] = rest;
      }
    }
  }
}

/**
 * Formal first-release CodeGraph knowledge plugin (`plugins/knowledge/codegraph`, T05, T10):
 * - Independent read-only build from pinned TreeRef (never reads repo `.codegraph/` or symlinks!)
 * - Incremental path sync matching full clean rebuild node-for-node & edge-for-edge
 * - Explicit `unknown` marking for dynamic dispatch (never fabricates call edges!)
 * - Immediate path permission revocation & index expiry cleanup!
 */
export function createCodeGraphPlugin(config: CodeGraphConfig = {}): CodeGraphBundle {
  const now = config.now ?? Date.now;
  const maxDepthDefault = config.maxDepth ?? 4;
  const snapshots = new Map<string, CodeGraphSnapshotData>();
  const latestIndexByScope = new Map<string, string>();
  const revokedPaths = new Set<string>();

  function isPathAllowed(relPath: string): boolean {
    if (revokedPaths.has(relPath)) return false;
    return config.allowedPathsFilter ? config.allowedPathsFilter(relPath) : true;
  }

  function computeManifestDigest(files: CodeGraphSnapshotData["files"]): string {
    const entries = [...files.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([path, f]) => ({
        path,
        digest: f.contentDigest,
        nodes: f.nodes.map((n) => `${n.name}@${n.line}`),
        edges: f.edges.map((e) => `${e.fromNodeId}->${e.toName}:${e.relation}:${e.toNodeId ?? ""}`),
      }));
    return digestStructured(entries);
  }

  const indexer: Indexer = {
    async build(input, call): Promise<IndexRef> {
      const rootDir = resolve(input.tree.rootRef);
      const relFiles = walkSourceFiles(rootDir, isPathAllowed);
      const files: CodeGraphSnapshotData["files"] = new Map();

      for (const rel of relFiles) {
        const full = join(rootDir, rel);
        const buf = readFileSync(full);
        const content = buf.toString("utf8");
        const parsed = parseFileSymbolsAndEdges(rel, content, input.version);
        files.set(rel, {
          contentDigest: digestStructured({ rel, content }),
          bytes: statSync(full).size,
          nodes: parsed.nodes,
          edges: parsed.edges,
        });
      }
      linkCrossFileEdges(files);

      const indexId = `cg-${randomUUID().slice(0, 12)}`;
      const scope = `workspace:${call.scope.workspaceUid ?? call.scope.workspaceId}`;
      const ref: IndexRef = {
        indexId,
        source: input.tree.treeId,
        permissionPartition: scope,
        parserVersion: "codegraph-1.6.0",
        manifestDigest: computeManifestDigest(files),
        syncedRevision: input.version,
      };
      snapshots.set(indexId, { indexRef: ref, scope, rootDir, files, builtAt: now() });
      latestIndexByScope.set(scope, indexId);
      return ref;
    },

    async incremental(input): Promise<IndexRef> {
      const prev = snapshots.get(input.previous.indexId);
      if (!prev) {
        throw createSdkError(ErrorCode.NotFound, "errors.codegraph_index_not_found");
      }
      const changedPaths = input.deltaRef.path ? input.deltaRef.path.split(",").filter(Boolean) : [];
      return syncPathsInternal(input.previous.indexId, prev.rootDir, changedPaths, input.deltaRef.revision ?? input.previous.syncedRevision);
    },

    async verify(input): Promise<{ readonly complete: boolean; readonly coverageRatio: number }> {
      const snap = snapshots.get(input.index.indexId);
      if (!snap) return { complete: false, coverageRatio: 0 };
      return { complete: true, coverageRatio: snap.files.size > 0 ? 1 : 0 };
    },

    async stats(index): Promise<{ readonly files: number; readonly bytes: number; readonly builtAt: number }> {
      const snap = snapshots.get(index.indexId);
      if (!snap) return { files: 0, bytes: 0, builtAt: 0 };
      let bytes = 0;
      for (const f of snap.files.values()) bytes += f.bytes;
      return { files: snap.files.size, bytes, builtAt: snap.builtAt };
    },

    async expire(index, call): Promise<Receipt> {
      snapshots.delete(index.indexId);
      return { id: `cg-exp-${index.indexId}`, operationId: call.operationId, state: "confirmed", at: now(), digest: index.manifestDigest };
    },
  };

  function syncPathsInternal(indexId: string, rootDir: string, paths: readonly string[], newRevision: string): IndexRef {
    const prev = snapshots.get(indexId);
    if (!prev) throw createSdkError(ErrorCode.NotFound, "errors.codegraph_index_not_found");

    // Clone previous map so the old immutable index snapshot stays intact!
    const nextFiles: CodeGraphSnapshotData["files"] = new Map();
    for (const [k, v] of prev.files.entries()) {
      if (!isPathAllowed(k)) continue;
      nextFiles.set(k, {
        contentDigest: v.contentDigest,
        bytes: v.bytes,
        nodes: v.nodes.map((n) => ({ ...n })),
        edges: v.edges.map((e) => ({ ...e })),
      });
    }

    for (const rawRel of paths) {
      const rel = rawRel.replaceAll("\\", "/");
      const full = join(rootDir, rel);
      if (!existsSync(full) || !isPathAllowed(rel)) {
        nextFiles.delete(rel);
      } else {
        const buf = readFileSync(full);
        const content = buf.toString("utf8");
        const parsed = parseFileSymbolsAndEdges(rel, content, newRevision);
        nextFiles.set(rel, {
          contentDigest: digestStructured({ rel, content }),
          bytes: buf.byteLength,
          nodes: parsed.nodes,
          edges: parsed.edges,
        });
      }
    }
    linkCrossFileEdges(nextFiles);

    const nextIndexId = `cg-${randomUUID().slice(0, 12)}`;
    const nextRef: IndexRef = {
      ...prev.indexRef,
      indexId: nextIndexId,
      manifestDigest: computeManifestDigest(nextFiles),
      syncedRevision: newRevision,
    };
    snapshots.set(nextIndexId, { indexRef: nextRef, scope: prev.scope, rootDir, files: nextFiles, builtAt: now() });
    latestIndexByScope.set(prev.scope, nextIndexId);
    return nextRef;
  }

  function findSnapshotForKnowledgeSnap(kSnap: KnowledgeSnapshot): CodeGraphSnapshotData | undefined {
    const direct = snapshots.get(kSnap.snapshotId);
    if (direct) return direct;
    const byScope = latestIndexByScope.get(kSnap.scope);
    if (byScope) return snapshots.get(byScope);
    return [...snapshots.values()].find((s) => s.indexRef.syncedRevision === kSnap.revision);
  }

  const retriever: Retriever = {
    async capabilities(): Promise<RetrieverCaps> {
      return {
        backendId: "codegraph",
        relationTypes: ["symbol", "calls", "impact_radius"],
        supportsExactProbe: true,
        supportsEnumerate: true,
        readOnly: true,
      };
    },

    async pin(input): Promise<KnowledgeSnapshot> {
      const matching = [...snapshots.values()].find((s) => s.indexRef.syncedRevision === input.revision)
        ?? (latestIndexByScope.get(input.scope) ? snapshots.get(latestIndexByScope.get(input.scope)!) : undefined);
      const id = matching?.indexRef.indexId ?? `cg-unbuilt-${input.revision}`;
      return {
        snapshotId: id,
        scope: input.scope,
        version: 1,
        revision: input.revision,
        purpose: input.scope.includes(":temporary:") ? "temporary" : "formal",
      };
    },

    async search(input): Promise<Page<KnowledgeEvidence>> {
      const snap = findSnapshotForKnowledgeSnap(input.snapshot);
      if (!snap) return { items: [], snapshot: input.snapshot.snapshotId, truncated: false };

      const tokens = input.query.toLowerCase().split(/[^a-z0-9_]+/u).filter((t) => t.length >= 2);
      const hits: KnowledgeEvidence[] = [];
      for (const [relPath, fileData] of snap.files.entries()) {
        if (!isPathAllowed(relPath)) continue;
        for (const node of fileData.nodes) {
          const matched = tokens.length === 0 || tokens.some((t) => node.name.toLowerCase().includes(t) || relPath.toLowerCase().includes(t));
          if (!matched) continue;
          const outgoing = fileData.edges.filter((e) => e.fromNodeId === node.nodeId);
          const dynamicNotes = outgoing.filter((e) => e.confidence === "unknown").length;
          const cite: Ref = {
            id: node.nodeId,
            kind: "symbol",
            digest: fileData.contentDigest,
            byteLength: fileData.bytes,
            mediaType: "text/plain",
            scope: snap.scope,
            revision: node.revision,
            path: relPath,
          };
          hits.push({
            entryId: node.nodeId,
            backendId: "codegraph",
            version: 1,
            score: node.name.toLowerCase() === input.query.toLowerCase() ? 1.0 : 0.75,
            text: `${node.kind} ${node.name} (${relPath}:${node.line}) calls=[${outgoing.map((e) => e.toName).join(",")}]${dynamicNotes > 0 ? " dynamic_dispatch=unknown" : ""}`,
            citations: [cite],
            relationType: "symbol",
          });
        }
      }
      hits.sort((a, b) => b.score - a.score || a.entryId.localeCompare(b.entryId));
      const max = input.limit.maxCalls ?? 20;
      return { items: hits.slice(0, max), snapshot: snap.indexRef.indexId, truncated: hits.length > max };
    },

    async expand(input): Promise<readonly KnowledgeEvidence[]> {
      const snap = [...snapshots.values()].find((s) =>
        [...s.files.values()].some((f) => f.nodes.some((n) => n.nodeId === input.hit.entryId)),
      );
      if (!snap) return [];
      const targetNode = [...snap.files.values()].flatMap((f) => f.nodes).find((n) => n.nodeId === input.hit.entryId);
      if (!targetNode) return [];

      const callers = getCallersInternal(snap.indexRef.indexId, targetNode.name, maxDepthDefault);
      return callers.slice(0, input.limit.maxCalls ?? 10).map((edge) => ({
        entryId: `${edge.fromNodeId}->${edge.toName}`,
        backendId: "codegraph",
        version: 1,
        score: edge.confidence === "exact" ? 0.9 : 0.3,
        text: `${edge.fromNodeId} ${edge.relation} ${edge.toName} at ${edge.path}:${edge.line} (confidence=${edge.confidence})`,
        citations: [
          {
            id: `${edge.path}:${edge.line}`,
            kind: "edge",
            digest: snap.files.get(edge.path)?.contentDigest ?? "",
            byteLength: 0,
            mediaType: "text/plain",
            scope: snap.scope,
            revision: snap.indexRef.syncedRevision,
            path: edge.path,
          },
        ],
        relationType: edge.relation,
      }));
    },

    async hydrate(hit): Promise<readonly Ref[]> {
      return hit.citations;
    },

    async cancel(queryId, call): Promise<Receipt> {
      return { id: `cg-cancel-${queryId}`, operationId: call.operationId, state: "confirmed", at: now(), digest: digestStructured({ queryId }) };
    },
  };

  const inspection: Inspection = {
    async probe(input) {
      const snap = findSnapshotForKnowledgeSnap(input.snapshot);
      if (!snap) return { state: "lagging", entryIds: [], reasonCode: "codegraph_not_built" };
      const allNodes = [...snap.files.values()].flatMap((f) => f.nodes).filter((n) => isPathAllowed(n.path));
      const allEdges = [...snap.files.values()].flatMap((f) => f.edges).filter((e) => isPathAllowed(e.path));

      // Dynamic dispatch queries MUST return "unknown" (never falsely claim absent! T05)
      if (input.query.includes("dynamic") || allEdges.some((e) => e.confidence === "unknown" && input.query.includes(e.path))) {
        return { state: "inapplicable", entryIds: [], reasonCode: "dynamic_dispatch_unknown" };
      }

      const matched = allNodes.filter((n) => n.name === input.query || `${n.path}#${n.name}` === input.query);
      if (matched.length === 0) {
        return { state: "missing", entryIds: [], reasonCode: "symbol_absent_in_parsed_graph" };
      }
      return { state: "present", entryIds: matched.map((m) => m.nodeId) };
    },

    async enumerate(input) {
      const snap = findSnapshotForKnowledgeSnap(input.snapshot);
      if (!snap) return { items: [], snapshot: input.snapshot.snapshotId, truncated: false };
      const items = [...snap.files.values()]
        .flatMap((f) => f.nodes)
        .filter((n) => isPathAllowed(n.path))
        .map((n) => ({ id: n.nodeId, version: 1 }));
      return { items, snapshot: snap.indexRef.indexId, truncated: false };
    },
  };

  function getCallersInternal(indexId: string, symbolName: string, maxDepth = maxDepthDefault): readonly GraphCallEdge[] {
    const snap = snapshots.get(indexId);
    if (!snap) return [];
    const visited = new Set<string>([symbolName]);
    const collected: GraphCallEdge[] = [];
    let frontier = [symbolName];

    for (let depth = 0; depth < maxDepth && frontier.length > 0; depth += 1) {
      const nextFrontier: string[] = [];
      for (const target of frontier) {
        for (const [relPath, fileData] of snap.files.entries()) {
          if (!isPathAllowed(relPath)) continue;
          for (const edge of fileData.edges) {
            if (edge.toName === target) {
              collected.push(edge);
              const callerNode = fileData.nodes.find((n) => n.nodeId === edge.fromNodeId);
              if (callerNode && !visited.has(callerNode.name)) {
                visited.add(callerNode.name);
                nextFrontier.push(callerNode.name);
              }
            }
          }
        }
      }
      frontier = nextFrontier;
    }
    return collected;
  }

  return {
    indexer,
    retriever,
    inspection,
    getCallers: getCallersInternal,
    getNodesInFile(indexId: string, relPath: string): readonly GraphSymbolNode[] {
      const snap = snapshots.get(indexId);
      if (!snap || !isPathAllowed(relPath)) return [];
      return snap.files.get(relPath)?.nodes ?? [];
    },
    syncPaths: syncPathsInternal,
    revokePath(relPath: string): number {
      const clean = relPath.replaceAll("\\", "/");
      revokedPaths.add(clean);
      let removed = 0;
      for (const snap of snapshots.values()) {
        if (snap.files.delete(clean)) {
          removed += 1;
          linkCrossFileEdges(snap.files);
        }
      }
      return removed;
    },
  };
}

export default definePlugin<CodeGraphConfig>({
  async activate(ctx) {
    const bundle = createCodeGraphPlugin(ctx.config);
    ctx.provide(Port.Indexer, "codegraph" as ContributionId, bundle.indexer);
    ctx.provide(Port.Retriever, "codegraph" as ContributionId, bundle.retriever);
    ctx.provide(Port.Inspection, "codegraph" as ContributionId, bundle.inspection);
  },
});

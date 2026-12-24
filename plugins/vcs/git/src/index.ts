import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, normalize, resolve } from "node:path";
import { promisify } from "node:util";

import {
  createSdkError,
  definePlugin,
  digestStructured,
  ErrorCode,
  Port,
  type BodyRef,
  type ContributionId,
  type Page,
  type Receipt,
} from "@aicr/plugin-sdk";
import type { Entry, Item } from "@aicr/plugin-sdk/agent-resources";
import type {
  AttributionLine,
  ChangedFileEntry,
  ChangeStatusResult,
  RevisionSet,
  RevisionSource,
  TreeRef,
} from "@aicr/plugin-sdk/contracts/source";

const execFileAsync = promisify(execFile);

export interface GitRevisionSourceConfig {
  /** Map from logical repositoryId -> local bare or non-bare Git repository directory. */
  readonly repositories: Readonly<Record<string, string>>;
  readonly materializeRootDir?: string;
  readonly gitBinary?: string;
  readonly now?: () => number;
}

export interface GitRevisionSourceHandle {
  readonly source: RevisionSource;
  /** Resolve an inline or stored body by BodyRef id (used by tools/resource loader). */
  readCachedBody(bodyId: string): Buffer | undefined;
}

function sanitizeRepoPath(relPath: string): string {
  const normalized = normalize(relPath).replaceAll("\\", "/").replace(/^\/+/u, "");
  if (!normalized || normalized === ".." || normalized.startsWith("../") || normalized.includes("/../")) {
    throw createSdkError(ErrorCode.Denied, "errors.vcs_path_traversal_denied", { args: { path: relPath } });
  }
  return normalized;
}

export function createGitRevisionSource(config: GitRevisionSourceConfig): GitRevisionSourceHandle {
  const gitBin = config.gitBinary ?? "git";
  const now = config.now ?? Date.now;
  const bodies = new Map<string, Buffer>();
  const materializedTrees = new Map<string, string>();
  const repoPathById = new Map<string, string>(
    Object.entries(config.repositories).map(([id, dir]) => [id, resolve(dir)]),
  );

  function resolveRepoDir(repoId: string): string {
    const dir = repoPathById.get(repoId);
    if (!dir) {
      throw createSdkError(ErrorCode.NotFound, "errors.vcs_repo_not_configured", { args: { repoId } });
    }
    return dir;
  }

  async function runGit(repoDir: string, args: readonly string[], signal?: AbortSignal): Promise<Buffer> {
    try {
      const { stdout } = await execFileAsync(gitBin, [...args], {
        cwd: repoDir,
        encoding: "buffer",
        maxBuffer: 64 * 1024 * 1024,
        windowsHide: true,
        ...(signal ? { signal } : {}),
      });
      return stdout;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (signal?.aborted) {
        throw createSdkError(ErrorCode.Cancelled, "errors.vcs_git_cancelled");
      }
      throw createSdkError(ErrorCode.TransportError, "errors.vcs_git_command_failed", {
        args: { command: args[0] ?? "git", message: msg.slice(0, 300) },
        cause: err,
      });
    }
  }

  function storeBody(buf: Buffer, mediaType: string, scope: string, revision?: string, path?: string): BodyRef {
    const digest = createHash("sha256").update(buf).digest("hex");
    const id = `gitbody-${digest.slice(0, 24)}-${bodies.size + 1}`;
    bodies.set(id, buf);
    return {
      id,
      kind: "inline",
      digest,
      byteLength: buf.byteLength,
      mediaType,
      scope,
      ...(revision ? { revision } : {}),
      ...(path ? { path } : {}),
    };
  }

  // Keep track of which repoDir owns each revision sha so readRange/listChanges work cleanly.
  const repoByRevision = new Map<string, string>();

  function findRepoForRevision(revision: string): string {
    const known = repoByRevision.get(revision);
    if (known) return known;
    const first = repoPathById.values().next().value as string | undefined;
    if (!first) {
      throw createSdkError(ErrorCode.NotFound, "errors.vcs_no_repositories");
    }
    return first;
  }

  const source: RevisionSource = {
    async resolve(input, call): Promise<RevisionSet> {
      const repoDir = resolveRepoDir(input.repo);
      const headRef = String(input.target["head"] ?? "HEAD");
      const baseRef = typeof input.target["base"] === "string" ? input.target["base"] : undefined;

      const headSha = (await runGit(repoDir, ["rev-parse", "--verify", `${headRef}^{commit}`], call.signal))
        .toString("utf8")
        .trim();
      repoByRevision.set(headSha, repoDir);

      let baseSha: string | undefined;
      let diffBaseSha: string | undefined;
      if (baseRef) {
        baseSha = (await runGit(repoDir, ["rev-parse", "--verify", `${baseRef}^{commit}`], call.signal))
          .toString("utf8")
          .trim();
        repoByRevision.set(baseSha, repoDir);
        try {
          diffBaseSha = (await runGit(repoDir, ["merge-base", baseSha, headSha], call.signal))
            .toString("utf8")
            .trim();
        } catch {
          diffBaseSha = baseSha;
        }
      }

      const parentsLine = (await runGit(repoDir, ["show", "-s", "--format=%P", headSha], call.signal))
        .toString("utf8")
        .trim();
      const parentRevisions = parentsLine ? parentsLine.split(/\s+/u).filter(Boolean) : [];
      if (!baseSha && parentRevisions.length > 0) {
        baseSha = parentRevisions[0];
        diffBaseSha = parentRevisions[0];
        if (baseSha) repoByRevision.set(baseSha, repoDir);
      }

      const viewDigest = digestStructured({
        kind: "git",
        repositoryId: input.repo,
        baseRevision: baseSha ?? "",
        headRevision: headSha,
        isFork: Boolean(input.target["isFork"]),
      });

      return {
        kind: "git",
        repositoryId: input.repo,
        viewDigest,
        ...(baseSha ? { baseRevision: baseSha } : {}),
        ...(diffBaseSha ? { diffBaseRevision: diffBaseSha } : {}),
        headRevision: headSha,
        parentRevisions,
        ...(input.target["isFork"] !== undefined ? { isFork: Boolean(input.target["isFork"]) } : {}),
      };
    },

    async listChanges(input, call): Promise<Page<ChangedFileEntry>> {
      const repoDir = findRepoForRevision(input.head);
      // Use name-status separately from numstat for unambiguous parsing
      const statusOut = (
        await runGit(
          repoDir,
          input.base
            ? ["diff", "--name-status", "-M", `${input.base}..${input.head}`]
            : ["diff-tree", "--no-commit-id", "--name-status", "-r", "-M", input.head],
          call.signal,
        )
      ).toString("utf8");
      const numstatOut = (
        await runGit(
          repoDir,
          input.base
            ? ["diff", "--numstat", "-M", `${input.base}..${input.head}`]
            : ["diff-tree", "--no-commit-id", "--numstat", "-r", "-M", input.head],
          call.signal,
        )
      ).toString("utf8");
      const binaryPaths = new Set<string>();
      for (const line of numstatOut.split(/\r?\n/u)) {
        const parts = line.split("\t");
        if (parts.length >= 3 && parts[0] === "-" && parts[1] === "-") {
          binaryPaths.add(parts[parts.length - 1]!);
        }
      }

      const entries: ChangedFileEntry[] = [];
      for (const line of statusOut.split(/\r?\n/u)) {
        if (!line.trim()) continue;
        const parts = line.split("\t");
        const code = parts[0] ?? "";
        if (code.startsWith("R") && parts.length >= 3) {
          entries.push({ path: parts[2]!, oldPath: parts[1]!, status: "renamed", binary: binaryPaths.has(parts[2]!) });
        } else if (code.startsWith("C") && parts.length >= 3) {
          entries.push({ path: parts[2]!, oldPath: parts[1]!, status: "copied", binary: binaryPaths.has(parts[2]!) });
        } else if (parts.length >= 2) {
          const status = code === "A" ? "added" : code === "D" ? "deleted" : "modified";
          entries.push({ path: parts[1]!, status, binary: binaryPaths.has(parts[1]!) });
        }
      }

      const start = input.cursor ? Number.parseInt(input.cursor, 10) : 0;
      const maxItems = input.limit?.maxCalls ?? 2048;
      const slice = entries.slice(start, start + maxItems);
      const truncated = start + slice.length < entries.length;
      return {
        items: slice,
        ...(truncated ? { next: String(start + slice.length) } : {}),
        snapshot: `${input.base ?? "root"}..${input.head}`,
        truncated,
      };
    },

    async diff(input, call): Promise<BodyRef> {
      const repoDir = findRepoForRevision(input.head);
      const args = input.base
        ? ["diff", "--unified=3", "-M", `${input.base}..${input.head}`]
        : ["show", "--format=", "--unified=3", input.head];
      if (input.paths && input.paths.length > 0) {
        args.push("--", ...input.paths.map(sanitizeRepoPath));
      }
      let buf = await runGit(repoDir, args, call.signal);
      if (input.limit.maxBytes !== undefined && buf.byteLength > input.limit.maxBytes) {
        buf = buf.subarray(0, input.limit.maxBytes);
      }
      return storeBody(buf, "text/x-diff; charset=utf-8", `vcs:git:${call.scope.workspaceUid}`, input.head);
    },

    async listTree(input, call): Promise<Page<Entry>> {
      const repoDir = resolveRepoDir(input.pin.repository);
      const cleanRoot = input.root === "." || input.root === "" ? "" : sanitizeRepoPath(input.root);
      const args = ["ls-tree", "-r", "-l", input.pin.version];
      if (cleanRoot) args.push("--", cleanRoot);

      let out: string;
      try {
        out = (await runGit(repoDir, args, call.signal)).toString("utf8");
      } catch {
        // Missing root subtree yields empty list cleanly
        return { items: [], snapshot: input.pin.version, truncated: false };
      }

      const all: Entry[] = [];
      for (const line of out.split(/\r?\n/u)) {
        if (!line.trim()) continue;
        // Format: <mode> <type> <object> <size>\t<path>
        const tabIdx = line.indexOf("\t");
        if (tabIdx < 0) continue;
        const meta = line.slice(0, tabIdx).trim().split(/\s+/u);
        const filePath = line.slice(tabIdx + 1);
        const mode = meta[0] ?? "";
        const objType = meta[1] ?? "blob";
        const objectId = meta[2] ?? "";
        const sizeRaw = meta[3] ?? "-";
        const type: Entry["type"] =
          mode === "120000" ? "link" : objType === "blob" ? "file" : objType === "tree" ? "tree" : "unsupported";
        const parsedSize = sizeRaw === "-" ? undefined : Number.parseInt(sizeRaw, 10);
        all.push({
          path: filePath,
          type,
          objectId,
          ...(parsedSize !== undefined && !Number.isNaN(parsedSize) ? { size: parsedSize } : {}),
        });
      }

      const start = input.cursor ? Number.parseInt(input.cursor, 10) : 0;
      const maxItems = input.limit.maxCalls ?? 2048;
      const slice = all.slice(start, start + maxItems);
      const truncated = start + slice.length < all.length;
      return {
        items: slice,
        ...(truncated ? { next: String(start + slice.length) } : {}),
        snapshot: input.pin.version,
        truncated,
      };
    },

    async statMany(input, call): Promise<readonly Item<Entry>[]> {
      const repoDir = resolveRepoDir(input.pin.repository);
      const results: Item<Entry>[] = [];
      for (const rawPath of input.paths) {
        const clean = sanitizeRepoPath(rawPath);
        try {
          const out = (await runGit(repoDir, ["ls-tree", "-l", input.pin.version, "--", clean], call.signal))
            .toString("utf8")
            .trim();
          if (!out) {
            results.push({ path: clean, state: "missing", reasonCode: "path_not_in_tree" });
            continue;
          }
          const line = out.split(/\r?\n/u)[0]!;
          const tabIdx = line.indexOf("\t");
          const meta = line.slice(0, tabIdx).trim().split(/\s+/u);
          const mode = meta[0] ?? "";
          const objType = meta[1] ?? "blob";
          const objectId = meta[2] ?? "";
          const sizeRaw = meta[3] ?? "-";
          const parsedSize = sizeRaw === "-" ? undefined : Number.parseInt(sizeRaw, 10);
          results.push({
            path: clean,
            state: "ok",
            value: {
              path: clean,
              type: mode === "120000" ? "link" : objType === "blob" ? "file" : objType === "tree" ? "tree" : "unsupported",
              objectId,
              ...(parsedSize !== undefined && !Number.isNaN(parsedSize) ? { size: parsedSize } : {}),
            },
          });
        } catch {
          results.push({ path: clean, state: "missing", reasonCode: "stat_failed" });
        }
      }
      return results;
    },

    async readMany(input, call): Promise<readonly Item<BodyRef>[]> {
      const repoDir = resolveRepoDir(input.pin.repository);
      const results: Item<BodyRef>[] = [];
      let usedBytes = 0;
      for (const req of input.items) {
        const clean = sanitizeRepoPath(req.path);
        try {
          // Read pinned blob directly by immutable Git objectId!
          const actualId = (await runGit(repoDir, ["rev-parse", `${input.pin.version}:${clean}`], call.signal))
            .toString("utf8")
            .trim();
          if (req.objectId && actualId !== req.objectId) {
            results.push({ path: clean, state: "changed", reasonCode: "object_id_mismatch" });
            continue;
          }
          const buf = await runGit(repoDir, ["cat-file", "blob", actualId], call.signal);
          if (input.limit.maxBytes !== undefined && usedBytes + buf.byteLength > input.limit.maxBytes) {
            results.push({ path: clean, state: "over_limit", reasonCode: "read_batch_byte_limit" });
            continue;
          }
          usedBytes += buf.byteLength;
          results.push({
            path: clean,
            state: "ok",
            value: storeBody(buf, "text/plain; charset=utf-8", `vcs:git:${call.scope.workspaceUid}`, input.pin.version, clean),
          });
        } catch {
          results.push({ path: clean, state: "missing", reasonCode: "blob_unreadable" });
        }
      }
      return results;
    },

    async readRange(input, call): Promise<BodyRef> {
      const repoDir = findRepoForRevision(input.revision);
      const clean = sanitizeRepoPath(input.path);
      const raw = await runGit(repoDir, ["show", `${input.revision}:${clean}`], call.signal);
      let slice = raw;
      if (input.range) {
        if (input.range.unit === "lines") {
          const lines = raw.toString("utf8").split(/\r?\n/u);
          const subset = lines.slice(Math.max(0, input.range.start - 1), input.range.end).join("\n");
          slice = Buffer.from(subset, "utf8");
        } else {
          slice = raw.subarray(input.range.start, input.range.end);
        }
      }
      return storeBody(slice, "text/plain; charset=utf-8", `vcs:git:${call.scope.workspaceUid}`, input.revision, clean);
    },

    async blame(input, call): Promise<Page<AttributionLine>> {
      const repoDir = findRepoForRevision(input.revision);
      const clean = sanitizeRepoPath(input.path);
      const args = ["blame", "--porcelain"];
      if (input.range && input.range.unit === "lines") {
        args.push(`-L${input.range.start},${input.range.end}`);
      }
      args.push(input.revision, "--", clean);
      const out = (await runGit(repoDir, args, call.signal)).toString("utf8");
      const items: AttributionLine[] = [];
      let curRev = "";
      let curLine = 0;
      let curAuthor = "";
      let curEmail = "";
      let curSummary = "";
      for (const line of out.split(/\r?\n/u)) {
        const headerMatch = /^([0-9a-f]{40})\s+\d+\s+(\d+)/u.exec(line);
        if (headerMatch) {
          curRev = headerMatch[1]!;
          curLine = Number.parseInt(headerMatch[2]!, 10);
        } else if (line.startsWith("author ")) {
          curAuthor = line.slice(7);
        } else if (line.startsWith("author-mail ")) {
          curEmail = line.slice(12).replace(/^<|>$/gu, "");
        } else if (line.startsWith("summary ")) {
          curSummary = line.slice(8);
        } else if (line.startsWith("\t")) {
          items.push({
            line: curLine,
            revision: curRev,
            author: curAuthor,
            authorEmail: curEmail,
            summary: curSummary,
          });
        }
      }
      return { items, snapshot: input.revision, truncated: false };
    },

    async materialize(input, call): Promise<TreeRef> {
      const rootBase = config.materializeRootDir ?? resolve("build/tmp/git-trees");
      const treeId = `tree-${randomUUID()}`;
      const dir = join(rootBase, treeId);
      mkdirSync(dir, { recursive: true });
      const repoDir = findRepoForRevision(input.snapshot);
      for (const rawPath of input.paths) {
        const clean = sanitizeRepoPath(rawPath);
        const content = await runGit(repoDir, ["show", `${input.snapshot}:${clean}`], call.signal);
        const full = join(dir, clean);
        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, content);
      }
      materializedTrees.set(treeId, dir);
      return {
        treeId,
        rootRef: dir,
        snapshotDigest: digestStructured({ snapshot: input.snapshot, paths: input.paths }),
        readOnly: true,
      };
    },

    async release(tree, call): Promise<Receipt> {
      const dir = materializedTrees.get(tree.treeId);
      if (dir) {
        rmSync(dir, { recursive: true, force: true });
        materializedTrees.delete(tree.treeId);
      }
      return {
        id: `rel-${tree.treeId}`,
        operationId: call.operationId,
        state: "confirmed",
        at: now(),
        digest: tree.snapshotDigest,
      };
    },

    async changeStatus(input, call): Promise<ChangeStatusResult> {
      const rev = input.changeRef.revision;
      if (!rev) return { state: "unknown" };
      const repoDir = findRepoForRevision(rev);
      const targetBranch = input.changeRef.path ?? "HEAD";
      try {
        await runGit(repoDir, ["merge-base", "--is-ancestor", rev, targetBranch], call.signal);
        const targetSha = (await runGit(repoDir, ["rev-parse", targetBranch], call.signal)).toString("utf8").trim();
        return { state: "integrated", revision: rev, targetRevision: targetSha };
      } catch {
        return { state: "open", revision: rev };
      }
    },
  };

  return {
    source,
    readCachedBody(bodyId: string): Buffer | undefined {
      return bodies.get(bodyId);
    },
  };
}

export default definePlugin<GitRevisionSourceConfig>({
  async activate(ctx) {
    const handle = createGitRevisionSource(ctx.config);
    ctx.provide(Port.RevisionSource, "git" as ContributionId, handle.source);
  },
});

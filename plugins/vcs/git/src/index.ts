import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, normalize, resolve } from "node:path";
import { promisify } from "node:util";

import {
  createSdkError,
  SdkError,
  definePlugin,
  digestStructured,
  ErrorCode,
  Port,
  type BodyRef,
  type Call,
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

import { parseGitChangedFiles } from "./changed-files.js";

const execFileAsync = promisify(execFile);
const GIT_OBJECT_ID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;

function gitExitCode(error: unknown): number | undefined {
  const cause: unknown = error instanceof SdkError ? error.cause : undefined;
  return typeof cause === "object" && cause !== null && "code" in cause && typeof cause.code === "number" ? cause.code : undefined;
}

function asCommit(ref: string): string {
  if (ref.startsWith("^") || ref.startsWith("-") || ref.includes("..") || /\^(?:@|!|-)/u.test(ref)) {
    throw createSdkError(ErrorCode.InvalidContract, "errors.vcs_git_commit_required");
  }
  return `${ref}^{commit}`;
}

export interface GitRevisionSourceConfig {
  /** Map from logical repositoryId -> local bare or non-bare Git repository directory. */
  readonly repositories?: Readonly<Record<string, string>>;
  /** When present, repository IDs resolve only in the caller's workspace. */
  readonly workspaceRepositories?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly materializeRootDir?: string;
  readonly gitBinary?: string;
  readonly now?: () => number;
}

export interface GitRevisionSourceHandle {
  readonly source: RevisionSource;
  /** Resolve an inline or stored body by BodyRef id (used by tools/resource loader). */
  readCachedBody(bodyId: string, consume?: boolean): Buffer | undefined;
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
    Object.entries(config.repositories ?? {}).map(([id, dir]) => [id, resolve(dir)]),
  );
  const workspaceRepoPaths = config.workspaceRepositories && new Map(
    Object.entries(config.workspaceRepositories).map(([workspace, repositories]) => [
      workspace,
      new Map(Object.entries(repositories).map(([id, dir]) => [id, resolve(dir)])),
    ]),
  );

  function resolveRepoDir(repoId: string, call: Call): string {
    const dir = workspaceRepoPaths
      ? workspaceRepoPaths.get(call.scope.workspaceUid ?? call.scope.workspaceId)?.get(repoId)
      : repoPathById.get(repoId);
    if (!dir) {
      throw createSdkError(ErrorCode.NotFound, "errors.vcs_repo_not_configured", { args: { repoId } });
    }
    return dir;
  }

  async function runGit(repoDir: string, args: readonly string[], signal?: AbortSignal): Promise<Buffer> {
    try {
      const { stdout } = await execFileAsync(gitBin, ["-c", "safe.directory=*", "--literal-pathspecs", "--no-replace-objects", ...args], {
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
    const id = `gitbody-${randomUUID()}`;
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

  const source: RevisionSource = {
    async resolve(input, call): Promise<RevisionSet> {
      const repoDir = resolveRepoDir(input.repo, call);
      const headRef = String(input.target["head"] ?? "HEAD");
      const baseRef = typeof input.target["base"] === "string" ? input.target["base"] : undefined;

      const refs = baseRef ? [asCommit(headRef), asCommit(baseRef)] : [asCommit(headRef)];
      let logOutput: Buffer;
      try {
        logOutput = await runGit(repoDir, ["log", "--no-walk=unsorted", "--no-notes", "--no-show-signature",
          "--format=%H%x09%ct%x09%P", "--end-of-options", ...refs, "--"], call.signal);
      } catch (firstErr) {
        // When a deployed clone does not yet have a newly pushed commit locally,
        // fetch from origin once (without failing local-only repositories that have no remote).
        let fetched = false;
        try {
          const origin = (await runGit(repoDir, ["remote", "get-url", "origin"], call.signal)).toString("utf8").trim();
          if (origin) {
            await runGit(repoDir, ["-c", "credential.helper=", "fetch", "--no-tags", "origin"], call.signal);
            fetched = true;
          }
        } catch {
          fetched = false;
        }
        if (!fetched) throw firstErr;
        logOutput = await runGit(repoDir, ["log", "--no-walk=unsorted", "--no-notes", "--no-show-signature",
          "--format=%H%x09%ct%x09%P", "--end-of-options", ...refs, "--"], call.signal);
      }
      const rows = logOutput.toString("utf8").trimEnd().split(/\r?\n/u);
      const [headSha, commitTime, parentsLine] = rows[0]?.split("\t") ?? [];
      const parentRevisions = parentsLine?.split(" ") ?? [];
      const headTimestampMs = Number(commitTime) * 1_000;
      // No-walk deduplicates equal commits. Both arguments have already been
      // resolved as commits, so a single row with an explicit base is valid.
      const baseSha = baseRef ? rows[1]?.split("\t")[0] ?? headSha : parentRevisions[0];
      if (!headSha || !GIT_OBJECT_ID.test(headSha) || (baseSha && !GIT_OBJECT_ID.test(baseSha)) || rows.length > refs.length) {
        throw createSdkError(ErrorCode.InvalidContract, "errors.vcs_git_commit_required");
      }
      let diffBaseSha = baseSha;
      if (baseRef && baseSha && baseSha !== headSha && !parentRevisions.includes(baseSha)) {
        try {
          diffBaseSha = (await runGit(repoDir, ["merge-base", baseSha, headSha], call.signal))
            .toString("utf8")
            .trim();
        } catch (error) {
          if (gitExitCode(error) !== 1) throw error;
        }
      }

      const viewDigest = digestStructured({
        kind: "git",
        repositoryId: input.repo,
        baseRevision: baseSha ?? "",
        headRevision: headSha,
        ...(Number.isSafeInteger(headTimestampMs) ? { headTimestampMs } : {}),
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
      const repoDir = resolveRepoDir(input.repo, call);
      const format = ["--raw", "--numstat", "-z", "-M"];
      const args = input.base ? ["diff", ...format, `${input.base}..${input.head}`, "--"]
        : ["diff-tree", "--root", "--no-commit-id", "-r", ...format, input.head, "--"];
      const entries = parseGitChangedFiles(await runGit(repoDir, args, call.signal));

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
      const repoDir = resolveRepoDir(input.repo, call);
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
      const repoDir = resolveRepoDir(input.pin.repository, call);
      const cleanRoot = input.root === "." || input.root === "" ? "" : sanitizeRepoPath(input.root);
      const args = ["ls-tree", "-r", "-l", "-z", input.pin.version];
      if (cleanRoot) args.push("--", cleanRoot);

      const out = (await runGit(repoDir, args, call.signal)).toString("utf8");

      const all: Entry[] = [];
      for (const line of out.split("\0")) {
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
      const repoDir = resolveRepoDir(input.pin.repository, call);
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
      const repoDir = resolveRepoDir(input.pin.repository, call);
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
      const repoDir = resolveRepoDir(input.repo, call);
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
      const repoDir = resolveRepoDir(input.repo, call);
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
      const repoDir = resolveRepoDir(input.repo, call);
      const rootBase = config.materializeRootDir ?? resolve("build/tmp/git-trees");
      const treeId = `tree-${randomUUID()}`;
      const dir = join(rootBase, treeId);
      mkdirSync(dir, { recursive: true });
      try {
        let bytes = 0;
        for (const rawPath of input.paths) {
          const clean = sanitizeRepoPath(rawPath);
          const content = await runGit(repoDir, ["cat-file", "blob", `${input.snapshot}:${clean}`], call.signal);
          bytes += content.byteLength;
          if (bytes > (input.maxBytes ?? Infinity)) throw createSdkError(ErrorCode.QuotaExceeded, "errors.vcs_materialize_bytes_exceeded");
          const full = join(dir, clean);
          mkdirSync(dirname(full), { recursive: true, mode: 0o700 });
          writeFileSync(full, content, { mode: 0o600 });
        }
      } catch (error) {
        rmSync(dir, { recursive: true, force: true });
        throw error;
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
      if (!rev || !GIT_OBJECT_ID.test(rev)) return { state: "unknown" };
      const repoDir = resolveRepoDir(input.repo, call);
      const targetBranch = input.changeRef.path ?? "HEAD";
      try {
        const targetSha = (await runGit(repoDir,
          ["rev-parse", "--verify", "--end-of-options", `${targetBranch}^{commit}`], call.signal)).toString("utf8").trim();
        try {
          await runGit(repoDir, ["merge-base", "--is-ancestor", rev, targetSha], call.signal);
        } catch (error) {
          // Exit 1 is a verified non-ancestor only with complete history.
          if (gitExitCode(error) !== 1) throw error;
          const shallow = (await runGit(repoDir, ["rev-parse", "--is-shallow-repository"], call.signal)).toString("utf8").trim();
          return shallow === "false" ? { state: "open", revision: rev, targetRevision: targetSha } : { state: "unknown" };
        }
        return { state: "integrated", revision: rev, targetRevision: targetSha };
      } catch {
        call.signal.throwIfAborted();
        return { state: "unknown" };
      }
    },
  };

  return {
    source,
    readCachedBody(bodyId: string, consume?: boolean): Buffer | undefined {
      const body = bodies.get(bodyId);
      if (consume) bodies.delete(bodyId);
      return body;
    },
  };
}

export default definePlugin<GitRevisionSourceConfig>({
  async activate(ctx) {
    const handle = createGitRevisionSource(ctx.config);
    ctx.provide(Port.RevisionSource, "git" as ContributionId, handle.source);
  },
});

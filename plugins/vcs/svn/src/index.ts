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
  ChangedFileEntry,
  ChangeStatusResult,
  RevisionSet,
  RevisionSource,
  TreeRef,
} from "@aicr/plugin-sdk/contracts/source";

const execFileAsync = promisify(execFile);

export interface SvnRevisionSourceConfig {
  /** Map from repositoryId -> SVN repo URL (e.g. file:///... or https://...). */
  readonly repositories: Readonly<Record<string, string>>;
  readonly svnBinary?: string;
  readonly materializeRootDir?: string;
  readonly now?: () => number;
}

export interface SvnRevisionSourceHandle {
  readonly source: RevisionSource;
  readCachedBody(bodyId: string): Buffer | undefined;
}

function cleanSvnPath(p: string): string {
  const norm = normalize(p).replaceAll("\\", "/").replace(/^\/+/u, "");
  if (norm === ".." || norm.startsWith("../") || norm.includes("/../")) {
    throw createSdkError(ErrorCode.Denied, "errors.vcs_path_traversal_denied", { args: { path: p } });
  }
  return norm === "." ? "" : norm;
}

/**
 * Real SVN RevisionSource pinning repository UUID + peg revisions (`url/path@rev`)
 * so historical path reuse/replacement (T44) ALWAYS reads the exact historical object!
 */
export function createSvnRevisionSource(config: SvnRevisionSourceConfig): SvnRevisionSourceHandle {
  const svnBin = config.svnBinary ?? "svn";
  const now = config.now ?? Date.now;
  const bodies = new Map<string, Buffer>();
  const materialized = new Map<string, string>();
  const repoUrlByRev = new Map<string, string>();

  function getRepoUrl(repoId: string): string {
    const url = config.repositories[repoId];
    if (!url) {
      throw createSdkError(ErrorCode.NotFound, "errors.vcs_svn_repo_not_configured", { args: { repoId } });
    }
    return url.replace(/\/+$/u, "");
  }

  function findRepoUrlForRev(rev: string): string {
    const known = repoUrlByRev.get(rev);
    if (known) return known;
    const first = Object.values(config.repositories)[0];
    if (!first) throw createSdkError(ErrorCode.NotFound, "errors.vcs_no_repositories");
    return first.replace(/\/+$/u, "");
  }

  async function runSvn(args: readonly string[], signal?: AbortSignal): Promise<Buffer> {
    try {
      const { stdout } = await execFileAsync(svnBin, ["--non-interactive", ...args], {
        encoding: "buffer",
        maxBuffer: 64 * 1024 * 1024,
        windowsHide: true,
        ...(signal ? { signal } : {}),
      });
      return stdout;
    } catch (err) {
      if (signal?.aborted) {
        throw createSdkError(ErrorCode.Cancelled, "errors.vcs_svn_cancelled");
      }
      const msg = err instanceof Error ? err.message : String(err);
      throw createSdkError(ErrorCode.TransportError, "errors.vcs_svn_command_failed", {
        args: { command: args[0] ?? "svn", message: msg.slice(0, 300) },
        cause: err,
      });
    }
  }

  function storeBody(buf: Buffer, mediaType: string, scope: string, revision?: string, path?: string): BodyRef {
    const digest = createHash("sha256").update(buf).digest("hex");
    const id = `svnbody-${digest.slice(0, 24)}-${bodies.size + 1}`;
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
      const repoUrl = getRepoUrl(input.repo);
      const subpath = typeof input.target["subpath"] === "string" ? cleanSvnPath(input.target["subpath"]) : "";
      const targetUrl = subpath ? `${repoUrl}/${subpath}` : repoUrl;
      const headArg = input.target["head"] !== undefined ? String(input.target["head"]) : "HEAD";
      const baseArg = input.target["base"] !== undefined ? String(input.target["base"]) : undefined;

      const infoXml = (await runSvn(["info", "--xml", "-r", headArg, `${targetUrl}@${headArg}`], call.signal)).toString("utf8");
      const revMatch = /revision="(\d+)"/u.exec(infoXml);
      const uuidMatch = /<uuid>([^<]+)<\/uuid>/u.exec(infoXml);
      if (!revMatch) {
        throw createSdkError(ErrorCode.NotFound, "errors.vcs_svn_revision_unresolved");
      }
      const headRev = revMatch[1]!;
      const repositoryUuid = uuidMatch?.[1] ?? "unknown-uuid";
      const baseRev = baseArg ?? String(Math.max(0, Number.parseInt(headRev, 10) - 1));
      repoUrlByRev.set(headRev, targetUrl);
      repoUrlByRev.set(baseRev, targetUrl);

      return {
        kind: "svn",
        repositoryId: input.repo,
        repositoryUuid,
        pegRevision: headRev,
        baseRevision: baseRev,
        diffBaseRevision: baseRev,
        headRevision: headRev,
        viewDigest: digestStructured({ kind: "svn", repositoryUuid, targetUrl, baseRev, headRev }),
      };
    },

    async listChanges(input, call): Promise<Page<ChangedFileEntry>> {
      const repoUrl = findRepoUrlForRev(input.head);
      const base = input.base ?? String(Math.max(0, Number.parseInt(input.head, 10) - 1));
      const xml = (await runSvn(["diff", "--summarize", "--xml", `${repoUrl}@${base}`, `${repoUrl}@${input.head}`], call.signal)).toString("utf8");
      const entries: ChangedFileEntry[] = [];
      const re = /<path\b([^>]*)>([^<]+)<\/path>/gu;
      let match: RegExpExecArray | null;
      while ((match = re.exec(xml)) !== null) {
        const attrs = match[1] ?? "";
        const fullUrl = match[2]!.trim();
        if (attrs.includes('kind="dir"')) continue;
        const rel = fullUrl.startsWith(repoUrl) ? fullUrl.slice(repoUrl.length).replace(/^\/+/u, "") : fullUrl;
        const status: ChangedFileEntry["status"] = attrs.includes('item="added"')
          ? "added"
          : attrs.includes('item="deleted"')
            ? "deleted"
            : "modified";
        entries.push({ path: rel, status, binary: false });
      }
      return { items: entries, snapshot: `${base}..${input.head}`, truncated: false };
    },

    async diff(input, call): Promise<BodyRef> {
      const repoUrl = findRepoUrlForRev(input.head);
      const base = input.base ?? String(Math.max(0, Number.parseInt(input.head, 10) - 1));
      let buf = await runSvn(["diff", `${repoUrl}@${base}`, `${repoUrl}@${input.head}`], call.signal);
      if (input.limit.maxBytes !== undefined && buf.byteLength > input.limit.maxBytes) {
        buf = buf.subarray(0, input.limit.maxBytes);
      }
      return storeBody(buf, "text/x-diff; charset=utf-8", `vcs:svn:${call.scope.workspaceUid}`, input.head);
    },

    async listTree(input, call): Promise<Page<Entry>> {
      const repoUrl = getRepoUrl(input.pin.repository);
      const rootClean = cleanSvnPath(input.root);
      const targetUrl = rootClean ? `${repoUrl}/${rootClean}` : repoUrl;
      let xml: string;
      try {
        xml = (await runSvn(["list", "-R", "--xml", `${targetUrl}@${input.pin.version}`], call.signal)).toString("utf8");
      } catch {
        return { items: [], snapshot: input.pin.version, truncated: false };
      }

      const items: Entry[] = [];
      const entryRe = /<entry\s+kind="(file|dir)">([\s\S]*?)<\/entry>/gu;
      let m: RegExpExecArray | null;
      while ((m = entryRe.exec(xml)) !== null) {
        const kind = m[1]!;
        const inner = m[2]!;
        const nameMatch = /<name>([^<]+)<\/name>/u.exec(inner);
        const commitMatch = /<commit\s+revision="(\d+)">/u.exec(inner);
        const sizeMatch = /<size>(\d+)<\/size>/u.exec(inner);
        if (!nameMatch) continue;
        const path = rootClean ? `${rootClean}/${nameMatch[1]!}` : nameMatch[1]!;
        const createdRev = commitMatch?.[1] ?? input.pin.version;
        // Pin objectId using (path + lastChangedRev + pegRevision) so replaced paths get distinct IDs!
        const objectId = digestStructured({ path, createdRev, peg: input.pin.version }).slice(0, 32);
        items.push({
          path,
          type: kind === "file" ? "file" : "tree",
          objectId,
          ...(sizeMatch ? { size: Number.parseInt(sizeMatch[1]!, 10) } : {}),
        });
      }
      const start = input.cursor ? Number.parseInt(input.cursor, 10) : 0;
      const limit = input.limit.maxCalls ?? 2048;
      const slice = items.slice(start, start + limit);
      const truncated = start + slice.length < items.length;
      return { items: slice, ...(truncated ? { next: String(start + slice.length) } : {}), snapshot: input.pin.version, truncated };
    },

    async statMany(input, call): Promise<readonly Item<Entry>[]> {
      const repoUrl = getRepoUrl(input.pin.repository);
      const out: Item<Entry>[] = [];
      for (const raw of input.paths) {
        const clean = cleanSvnPath(raw);
        try {
          const xml = (await runSvn(["info", "--xml", `${repoUrl}/${clean}@${input.pin.version}`], call.signal)).toString("utf8");
          const kind = /kind="dir"/u.test(xml) ? "tree" : "file";
          const commitMatch = /<commit\s+revision="(\d+)">/u.exec(xml);
          const objectId = digestStructured({ path: clean, createdRev: commitMatch?.[1] ?? input.pin.version, peg: input.pin.version }).slice(0, 32);
          out.push({ path: clean, state: "ok", value: { path: clean, type: kind, objectId } });
        } catch {
          out.push({ path: clean, state: "missing", reasonCode: "svn_path_missing_at_peg" });
        }
      }
      return out;
    },

    async readMany(input, call): Promise<readonly Item<BodyRef>[]> {
      const repoUrl = getRepoUrl(input.pin.repository);
      const out: Item<BodyRef>[] = [];
      let used = 0;
      for (const req of input.items) {
        const clean = cleanSvnPath(req.path);
        try {
          // ALWAYS use `@peg` syntax so replaced/reused paths fetch the exact historical revision!
          const buf = await runSvn(["cat", `${repoUrl}/${clean}@${input.pin.version}`], call.signal);
          if (input.limit.maxBytes !== undefined && used + buf.byteLength > input.limit.maxBytes) {
            out.push({ path: clean, state: "over_limit", reasonCode: "svn_read_byte_limit" });
            continue;
          }
          used += buf.byteLength;
          out.push({
            path: clean,
            state: "ok",
            value: storeBody(buf, "text/plain; charset=utf-8", `vcs:svn:${call.scope.workspaceUid}`, input.pin.version, clean),
          });
        } catch {
          out.push({ path: clean, state: "missing", reasonCode: "svn_cat_failed" });
        }
      }
      return out;
    },

    async readRange(input, call): Promise<BodyRef> {
      const repoUrl = findRepoUrlForRev(input.revision);
      const clean = cleanSvnPath(input.path);
      const raw = await runSvn(["cat", `${repoUrl}/${clean}@${input.revision}`], call.signal);
      let slice = raw;
      if (input.range) {
        if (input.range.unit === "lines") {
          const lines = raw.toString("utf8").split(/\r?\n/u);
          slice = Buffer.from(lines.slice(Math.max(0, input.range.start - 1), input.range.end).join("\n"), "utf8");
        } else {
          slice = raw.subarray(input.range.start, input.range.end);
        }
      }
      return storeBody(slice, "text/plain; charset=utf-8", `vcs:svn:${call.scope.workspaceUid}`, input.revision, clean);
    },

    async materialize(input, call): Promise<TreeRef> {
      const rootBase = config.materializeRootDir ?? resolve("build/tmp/svn-trees");
      const treeId = `svn-tree-${randomUUID()}`;
      const dir = join(rootBase, treeId);
      mkdirSync(dir, { recursive: true });
      const repoUrl = findRepoUrlForRev(input.snapshot);
      for (const raw of input.paths) {
        const clean = cleanSvnPath(raw);
        const buf = await runSvn(["cat", `${repoUrl}/${clean}@${input.snapshot}`], call.signal);
        const full = join(dir, clean);
        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, buf);
      }
      materialized.set(treeId, dir);
      return { treeId, rootRef: dir, snapshotDigest: digestStructured({ snapshot: input.snapshot, paths: input.paths }), readOnly: true };
    },

    async release(tree, call): Promise<Receipt> {
      const dir = materialized.get(tree.treeId);
      if (dir) {
        rmSync(dir, { recursive: true, force: true });
        materialized.delete(tree.treeId);
      }
      return { id: `rel-${tree.treeId}`, operationId: call.operationId, state: "confirmed", at: now(), digest: tree.snapshotDigest };
    },

    async changeStatus(input): Promise<ChangeStatusResult> {
      return { state: "integrated", ...(input.changeRef.revision ? { revision: input.changeRef.revision } : {}) };
    },
  };

  return {
    source,
    readCachedBody: (id) => bodies.get(id),
  };
}

export { createSvnHookTrigger, type SvnHookTriggerConfig } from "./hook-trigger.js";

export default definePlugin<SvnRevisionSourceConfig>({
  async activate(ctx) {
    const handle = createSvnRevisionSource(ctx.config);
    ctx.provide(Port.RevisionSource, "svn" as ContributionId, handle.source);
  },
});

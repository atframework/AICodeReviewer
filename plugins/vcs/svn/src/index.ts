import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { dirname, join, normalize, resolve } from "node:path";

import {
  createSdkError,
  definePlugin,
  digestStructured,
  ErrorCode,
  Port,
  SdkError,
  type BodyRef,
  type Call,
  type ContributionId,
  type Page,
  type Receipt,
} from "@aicr/plugin-sdk";
import type { Entry, Item } from "@aicr/plugin-sdk/agent-resources";
import { collectSourceBytes, readSourceRange, sourceLines, streamSourceCommand, writeSourceFile } from "@aicr/plugin-sdk/contracts/source";
import type {
  ChangedFileEntry,
  ChangeStatusResult,
  RevisionSet,
  RevisionSource,
  TreeRef,
} from "@aicr/plugin-sdk/contracts/source";

function xmlPath(value: string) {
  return value.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'").replaceAll("&amp;", "&");
}

export interface SvnRevisionSourceConfig {
  /** Map from repositoryId -> SVN repo URL (e.g. file:///... or https://...). */
  readonly repositories?: Readonly<Record<string, string>>;
  readonly workspaceRepositories?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly svnBinary?: string;
  readonly materializeRootDir?: string;
  readonly now?: () => number;
}

export interface SvnRevisionSourceHandle {
  readonly source: RevisionSource;
  readCachedBody(bodyId: string, consume?: boolean): Buffer | undefined;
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

  function getRepoUrl(repoId: string, call: Call, subpath = ""): string {
    const workspace = call.scope.workspaceUid ?? call.scope.workspaceId;
    const repositories = config.workspaceRepositories
      ? Object.hasOwn(config.workspaceRepositories, workspace) ? config.workspaceRepositories[workspace] : undefined
      : config.repositories;
    const url = repositories && Object.hasOwn(repositories, repoId) ? repositories[repoId] : undefined;
    if (!url) {
      throw createSdkError(ErrorCode.NotFound, "errors.vcs_svn_repo_not_configured", { args: { repoId } });
    }
    const base = url.replace(/\/+$/u, "");
    const path = cleanSvnPath(subpath);
    return path ? `${base}/${path.split("/").map(encodeURIComponent).join("/")}` : base;
  }

  const svnStream = (args: readonly string[], signal?: AbortSignal) =>
    streamSourceCommand(svnBin, ["--non-interactive", ...args], {
      signal, vcs: "svn", failure: (diagnostic) => /\b[EW]160013:/u.test(diagnostic)
        ? createSdkError(ErrorCode.NotFound, "errors.vcs_svn_missing_at_peg")
        : createSdkError(ErrorCode.TransportError, "errors.vcs_svn_command_failed"),
    });
  const runSvn = (args: readonly string[], signal?: AbortSignal) => collectSourceBytes(svnStream(args, signal));
  const diffStream: NonNullable<RevisionSource["diffStream"]> = async function* (input, call) {
    const url = getRepoUrl(input.repo, call, input.repositoryPath);
    const base = input.base ?? String(Math.max(0, Number.parseInt(input.head, 10) - 1));
    const output = svnStream(["diff", url + "@" + base, url + "@" + input.head], call.signal);
    if (!input.paths?.length) return yield* output;
    const paths = new Set(input.paths.map(cleanSvnPath));
    let visible = false;
    for await (const { bytes, lineStart } of sourceLines(output)) {
      if (lineStart && bytes.subarray(0, 7).toString() === "Index: ") {
        visible = paths.has(bytes.subarray(7).toString().replace(/\r?\n$/u, ""));
      }
      if (visible) yield bytes;
    }
  };

  function storeBody(buf: Buffer, mediaType: string, scope: string, revision?: string, path?: string): BodyRef {
    const digest = createHash("sha256").update(buf).digest("hex");
    const id = `svnbody-${randomUUID()}`;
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
      const subpath = typeof input.target["subpath"] === "string" ? cleanSvnPath(input.target["subpath"]) : "";
      const targetUrl = getRepoUrl(input.repo, call, subpath);
      const headArg = input.target["head"] !== undefined ? String(input.target["head"]) : "HEAD";
      const baseArg = input.target["base"] !== undefined ? String(input.target["base"]) : undefined;
      if (baseArg !== undefined && !/^\d+$/u.test(baseArg)) {
        throw createSdkError(ErrorCode.InvalidContract, "errors.vcs_svn_base_revision_invalid");
      }

      const infoXml = (await runSvn(["info", "--xml", "-r", headArg, `${targetUrl}@${headArg}`], call.signal)).toString("utf8");
      const revMatch = /revision="(\d+)"/u.exec(infoXml);
      const uuidMatch = /<uuid>([^<]+)<\/uuid>/u.exec(infoXml);
      if (!revMatch) {
        throw createSdkError(ErrorCode.NotFound, "errors.vcs_svn_revision_unresolved");
      }
      const headRev = revMatch[1]!;
      const repositoryUuid = uuidMatch?.[1] ?? "unknown-uuid";
      const baseRev = baseArg ?? String(Math.max(0, Number.parseInt(headRev, 10) - 1));

      return {
        kind: "svn",
        repositoryId: input.repo,
        ...(subpath ? { repositoryPath: subpath } : {}),
        repositoryUuid,
        pegRevision: headRev,
        baseRevision: baseRev,
        diffBaseRevision: baseRev,
        headRevision: headRev,
        viewDigest: digestStructured({ kind: "svn", repositoryUuid, targetUrl, baseRev, headRev }),
      };
    },

    async listChanges(input, call): Promise<Page<ChangedFileEntry>> {
      const repoUrl = getRepoUrl(input.repo, call, input.repositoryPath);
      const base = input.base ?? String(Math.max(0, Number.parseInt(input.head, 10) - 1));
      const xml = (await runSvn(["diff", "--summarize", "--xml", `${repoUrl}@${base}`, `${repoUrl}@${input.head}`], call.signal)).toString("utf8");
      const entries: ChangedFileEntry[] = [];
      const re = /<path\b([^>]*)>([^<]+)<\/path>/gu;
      let match: RegExpExecArray | null;
      while ((match = re.exec(xml)) !== null) {
        const attrs = match[1] ?? "";
        const fullUrl = xmlPath(match[2]!.trim());
        if (attrs.includes('kind="dir"')) continue;
        if (!fullUrl.startsWith(repoUrl + "/")) throw createSdkError(ErrorCode.Denied, "errors.vcs_svn_path_outside_scope");
        const rel = decodeURIComponent(fullUrl.slice(repoUrl.length + 1));
        const status: ChangedFileEntry["status"] = attrs.includes('item="added"')
          ? "added"
          : attrs.includes('item="deleted"')
            ? "deleted"
            : "modified";
        entries.push({ path: rel, status, binary: false });
      }
      const start = Number(input.cursor ?? 0);
      if (!Number.isSafeInteger(start) || start < 0) throw createSdkError(ErrorCode.InvalidContract, "errors.vcs_svn_cursor_invalid");
      const items = entries.slice(start, start + (input.limit?.maxCalls ?? 2048));
      const next = start + items.length;
      return { items, snapshot: `${base}..${input.head}`, truncated: next < entries.length,
        ...(next < entries.length ? { next: String(next) } : {}) };
    },

    diffStream,
    async diff(input, call): Promise<BodyRef> {
      const buf = await collectSourceBytes(diffStream(input, call), input.limit.maxBytes);
      return storeBody(buf, "text/x-diff; charset=utf-8", `vcs:svn:${call.scope.workspaceUid}`, input.head);
    },

    async listTree(input, call): Promise<Page<Entry>> {
      const repoUrl = getRepoUrl(input.pin.repository, call, input.pin.repositoryPath);
      const rootClean = cleanSvnPath(input.root);
      const targetUrl = rootClean ? `${repoUrl}/${rootClean.split("/").map(encodeURIComponent).join("/")}` : repoUrl;
      let xml: string;
      try {
        xml = (await runSvn(["list", "-R", "--xml", `${targetUrl}@${input.pin.version}`], call.signal)).toString("utf8");
      } catch (error) {
        // Transport or access failures cannot prove a child is absent.
        if (rootClean && error instanceof SdkError && error.messageKey === "errors.vcs_svn_missing_at_peg") {
          return { items: [], snapshot: input.pin.version, truncated: false };
        }
        throw error;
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
      const repoUrl = getRepoUrl(input.pin.repository, call, input.pin.repositoryPath);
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
      const repoUrl = getRepoUrl(input.pin.repository, call, input.pin.repositoryPath);
      const out: Item<BodyRef>[] = [];
      let used = 0;
      for (const req of input.items) {
        const clean = cleanSvnPath(req.path);
        try {
          // ALWAYS use `@peg` syntax so replaced/reused paths fetch the exact historical revision!
          const buf = await collectSourceBytes(svnStream(["cat", `${repoUrl}/${clean}@${input.pin.version}`], call.signal),
            input.limit.maxBytes === undefined ? undefined : input.limit.maxBytes - used + 1);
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

    fileStream(input, call) {
      const repoUrl = getRepoUrl(input.repo, call, input.repositoryPath);
      return svnStream(["cat", `${repoUrl}/${cleanSvnPath(input.path)}@${input.revision}`], call.signal);
    },

    async readRange(input, call): Promise<BodyRef> {
      const repoUrl = getRepoUrl(input.repo, call, input.repositoryPath);
      const clean = cleanSvnPath(input.path);
      const slice = await readSourceRange(svnStream(["cat", `${repoUrl}/${clean}@${input.revision}`], call.signal), input.range);
      return storeBody(slice, "text/plain; charset=utf-8", `vcs:svn:${call.scope.workspaceUid}`, input.revision, clean);
    },

    async materialize(input, call): Promise<TreeRef> {
      const rootBase = config.materializeRootDir ?? resolve("build/tmp/svn-trees");
      const treeId = `svn-tree-${randomUUID()}`;
      const dir = join(rootBase, treeId);
      mkdirSync(dir, { recursive: true });
      try {
        const repoUrl = getRepoUrl(input.repo, call, input.repositoryPath);
        let bytes = 0;
        for (const raw of input.paths) {
          const clean = cleanSvnPath(raw);
          const full = join(dir, clean);
          mkdirSync(dirname(full), { recursive: true, mode: 0o700 });
          bytes += await writeSourceFile(full, svnStream(["cat", `${repoUrl}/${clean}@${input.snapshot}`], call.signal),
            input.maxBytes === undefined ? undefined : input.maxBytes - bytes);
        }
      } catch (error) {
        rmSync(dir, { recursive: true, force: true });
        throw error;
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

    async changeStatus(input, call): Promise<ChangeStatusResult> {
      getRepoUrl(input.repo, call, input.repositoryPath);
      return { state: "integrated", ...(input.changeRef.revision ? { revision: input.changeRef.revision } : {}) };
    },
  };

  return {
    source,
    readCachedBody(id, consume) {
      const body = bodies.get(id);
      if (consume) bodies.delete(id);
      return body;
    },
  };
}

export { createSvnHookTrigger, type SvnHookTriggerConfig } from "./hook-trigger.js";

export default definePlugin<SvnRevisionSourceConfig>({
  async activate(ctx) {
    const handle = createSvnRevisionSource(ctx.config);
    ctx.provide(Port.RevisionSource, "svn" as ContributionId, handle.source);
  },
});

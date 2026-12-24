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

export interface P4StreamConfig {
  readonly depotPrefix: string;
  readonly streamName: string;
  readonly viewMappings: readonly string[];
  readonly p4Port?: string;
  readonly p4User?: string;
}

export type P4CommandRunner = (args: readonly string[], signal?: AbortSignal) => Promise<Buffer>;

export interface P4RevisionSourceConfig {
  readonly repositories: Readonly<Record<string, P4StreamConfig>>;
  readonly p4Binary?: string;
  readonly runCommand?: P4CommandRunner;
  readonly materializeRootDir?: string;
  readonly now?: () => number;
}

export interface P4RevisionSourceHandle {
  readonly source: RevisionSource;
  readCachedBody(bodyId: string): Buffer | undefined;
}

function cleanRelPath(p: string): string {
  const norm = normalize(p).replaceAll("\\", "/").replace(/^\/+/u, "");
  if (norm === ".." || norm.startsWith("../") || norm.includes("/../")) {
    throw createSdkError(ErrorCode.Denied, "errors.vcs_path_traversal_denied", { args: { path: p } });
  }
  return norm === "." ? "" : norm;
}

/**
 * Perforce (P4) RevisionSource supporting:
 * - Committed baseline (`@<baseCl>`) vs shelved changelist (`@=<shelvedCl>`) pinning (T45)
 * - Stream view mapping digest (`viewDigest`) so stream import/view edits invalidate cache cleanly
 * - Shelved CL lifecycle (`open` / `integrated` / `closed` via `p4 describe -s`) for T77/T78!
 */
export function createP4RevisionSource(config: P4RevisionSourceConfig): P4RevisionSourceHandle {
  const p4Bin = config.p4Binary ?? "p4";
  const now = config.now ?? Date.now;
  const bodies = new Map<string, Buffer>();
  const materialized = new Map<string, string>();
  const streamByRev = new Map<string, P4StreamConfig>();

  function getStream(repoId: string): P4StreamConfig {
    const s = config.repositories[repoId];
    if (!s) throw createSdkError(ErrorCode.NotFound, "errors.vcs_p4_repo_not_configured", { args: { repoId } });
    return s;
  }

  function findStreamForRev(rev: string): P4StreamConfig {
    const known = streamByRev.get(rev);
    if (known) return known;
    const first = Object.values(config.repositories)[0];
    if (!first) throw createSdkError(ErrorCode.NotFound, "errors.vcs_no_repositories");
    return first;
  }

  async function runP4(stream: P4StreamConfig, args: readonly string[], signal?: AbortSignal): Promise<Buffer> {
    const fullArgs: string[] = [];
    if (stream.p4Port) fullArgs.push("-p", stream.p4Port);
    if (stream.p4User) fullArgs.push("-u", stream.p4User);
    fullArgs.push(...args);
    if (config.runCommand) {
      return config.runCommand(fullArgs, signal);
    }
    try {
      const { stdout } = await execFileAsync(p4Bin, fullArgs, {
        encoding: "buffer",
        maxBuffer: 64 * 1024 * 1024,
        windowsHide: true,
        ...(signal ? { signal } : {}),
      });
      return stdout;
    } catch (err) {
      if (signal?.aborted) throw createSdkError(ErrorCode.Cancelled, "errors.vcs_p4_cancelled");
      const msg = err instanceof Error ? err.message : String(err);
      throw createSdkError(ErrorCode.TransportError, "errors.vcs_p4_command_failed", {
        args: { command: args[0] ?? "p4", message: msg.slice(0, 300) },
        cause: err,
      });
    }
  }

  function storeBody(buf: Buffer, mediaType: string, scope: string, revision?: string, path?: string): BodyRef {
    const digest = createHash("sha256").update(buf).digest("hex");
    const id = `p4body-${digest.slice(0, 24)}-${bodies.size + 1}`;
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
      const stream = getStream(input.repo);
      const isShelved = Boolean(input.target["shelved"]);
      const headCl = String(input.target["head"] ?? input.target["changelist"] ?? "");
      if (!headCl) {
        throw createSdkError(ErrorCode.InvalidContract, "errors.vcs_p4_missing_changelist");
      }
      // Query committed baseline CL if not explicitly provided
      let baseCl = typeof input.target["base"] === "string" ? input.target["base"] : undefined;
      if (!baseCl) {
        const changesOut = (await runP4(stream, ["changes", "-m", "1", "-s", "submitted", `${stream.depotPrefix}/...`], call.signal)).toString("utf8");
        const m = /Change\s+(\d+)/u.exec(changesOut);
        baseCl = m?.[1] ?? String(Math.max(1, Number.parseInt(headCl, 10) - 1));
      }

      const headRevision = isShelved ? `@=${headCl}` : `@${headCl}`;
      const baseRevision = `@${baseCl}`;
      streamByRev.set(headRevision, stream);
      streamByRev.set(baseRevision, stream);

      const viewDigest = digestStructured({
        kind: "p4",
        streamName: stream.streamName,
        viewMappings: stream.viewMappings,
        baseRevision,
        headRevision,
      });

      return {
        kind: "p4",
        repositoryId: input.repo,
        streamName: stream.streamName,
        viewDigest,
        baseRevision,
        diffBaseRevision: baseRevision,
        headRevision,
      };
    },

    async listChanges(input, call): Promise<Page<ChangedFileEntry>> {
      const stream = findStreamForRev(input.head);
      const isShelved = input.head.startsWith("@=");
      const clNum = input.head.replace(/^@=?/u, "");
      const out = (await runP4(stream, isShelved ? ["describe", "-s", "-S", clNum] : ["describe", "-s", clNum], call.signal)).toString("utf8");
      const items: ChangedFileEntry[] = [];
      const lineRe = /^\.\.\.\s+(\/\/[^\s#]+)#\d+\s+(\w+)/gmu;
      let m: RegExpExecArray | null;
      while ((m = lineRe.exec(out)) !== null) {
        const depotFile = m[1]!;
        const action = m[2]!;
        const rel = depotFile.startsWith(stream.depotPrefix)
          ? depotFile.slice(stream.depotPrefix.length).replace(/^\/+/u, "")
          : depotFile;
        const status: ChangedFileEntry["status"] =
          action === "add" || action === "branch" ? "added" : action === "delete" ? "deleted" : "modified";
        items.push({ path: rel, status, binary: false });
      }
      return { items, snapshot: input.head, truncated: false };
    },

    async diff(input, call): Promise<BodyRef> {
      const stream = findStreamForRev(input.head);
      const isShelved = input.head.startsWith("@=");
      const clNum = input.head.replace(/^@=?/u, "");
      let buf = await runP4(stream, isShelved ? ["describe", "-du", "-S", clNum] : ["describe", "-du", clNum], call.signal);
      if (input.limit.maxBytes !== undefined && buf.byteLength > input.limit.maxBytes) {
        buf = buf.subarray(0, input.limit.maxBytes);
      }
      return storeBody(buf, "text/x-diff; charset=utf-8", `vcs:p4:${call.scope.workspaceUid}`, input.head);
    },

    async listTree(input, call): Promise<Page<Entry>> {
      const stream = getStream(input.pin.repository);
      const rootClean = cleanRelPath(input.root);
      const revSpec = input.pin.version.startsWith("@") ? input.pin.version : `@${input.pin.version}`;
      const depotGlob = rootClean ? `${stream.depotPrefix}/${rootClean}/...${revSpec}` : `${stream.depotPrefix}/...${revSpec}`;
      const out = (await runP4(stream, ["files", "-e", depotGlob], call.signal)).toString("utf8");
      const items: Entry[] = [];
      const re = /^(\/\/[^#]+)#(\d+)\s+-\s+(\w+)\s+change\s+(\d+)/gmu;
      let m: RegExpExecArray | null;
      while ((m = re.exec(out)) !== null) {
        const depotPath = m[1]!;
        const fileRev = m[2]!;
        const action = m[3]!;
        const change = m[4]!;
        if (action === "delete" || action === "move/delete") continue;
        const rel = depotPath.startsWith(stream.depotPrefix)
          ? depotPath.slice(stream.depotPrefix.length).replace(/^\/+/u, "")
          : depotPath;
        const objectId = digestStructured({ depotPath, fileRev, change, view: input.pin.viewDigest }).slice(0, 32);
        items.push({ path: rel, type: "file", objectId });
      }
      return { items, snapshot: input.pin.version, truncated: false };
    },

    async statMany(input, call): Promise<readonly Item<Entry>[]> {
      const stream = getStream(input.pin.repository);
      const revSpec = input.pin.version.startsWith("@") ? input.pin.version : `@${input.pin.version}`;
      const out: Item<Entry>[] = [];
      for (const raw of input.paths) {
        const clean = cleanRelPath(raw);
        try {
          const res = (await runP4(stream, ["files", "-e", `${stream.depotPrefix}/${clean}${revSpec}`], call.signal)).toString("utf8");
          const m = /^(\/\/[^#]+)#(\d+)\s+-\s+(\w+)\s+change\s+(\d+)/mu.exec(res);
          if (!m || m[3] === "delete") {
            out.push({ path: clean, state: "missing", reasonCode: "p4_file_not_present" });
            continue;
          }
          const objectId = digestStructured({ depotPath: m[1]!, fileRev: m[2]!, change: m[4]!, view: input.pin.viewDigest }).slice(0, 32);
          out.push({ path: clean, state: "ok", value: { path: clean, type: "file", objectId } });
        } catch {
          out.push({ path: clean, state: "missing", reasonCode: "p4_stat_failed" });
        }
      }
      return out;
    },

    async readMany(input, call): Promise<readonly Item<BodyRef>[]> {
      const stream = getStream(input.pin.repository);
      const revSpec = input.pin.version.startsWith("@") ? input.pin.version : `@${input.pin.version}`;
      const out: Item<BodyRef>[] = [];
      let used = 0;
      for (const req of input.items) {
        const clean = cleanRelPath(req.path);
        try {
          const buf = await runP4(stream, ["print", "-q", `${stream.depotPrefix}/${clean}${revSpec}`], call.signal);
          if (input.limit.maxBytes !== undefined && used + buf.byteLength > input.limit.maxBytes) {
            out.push({ path: clean, state: "over_limit", reasonCode: "p4_read_byte_limit" });
            continue;
          }
          used += buf.byteLength;
          out.push({
            path: clean,
            state: "ok",
            value: storeBody(buf, "text/plain; charset=utf-8", `vcs:p4:${call.scope.workspaceUid}`, input.pin.version, clean),
          });
        } catch {
          out.push({ path: clean, state: "missing", reasonCode: "p4_print_failed" });
        }
      }
      return out;
    },

    async readRange(input, call): Promise<BodyRef> {
      const stream = findStreamForRev(input.revision);
      const clean = cleanRelPath(input.path);
      const revSpec = input.revision.startsWith("@") ? input.revision : `@${input.revision}`;
      const raw = await runP4(stream, ["print", "-q", `${stream.depotPrefix}/${clean}${revSpec}`], call.signal);
      let slice = raw;
      if (input.range && input.range.unit === "lines") {
        const lines = raw.toString("utf8").split(/\r?\n/u);
        slice = Buffer.from(lines.slice(Math.max(0, input.range.start - 1), input.range.end).join("\n"), "utf8");
      }
      return storeBody(slice, "text/plain; charset=utf-8", `vcs:p4:${call.scope.workspaceUid}`, input.revision, clean);
    },

    async materialize(input, call): Promise<TreeRef> {
      const rootBase = config.materializeRootDir ?? resolve("build/tmp/p4-trees");
      const treeId = `p4-tree-${randomUUID()}`;
      const dir = join(rootBase, treeId);
      mkdirSync(dir, { recursive: true });
      const stream = findStreamForRev(input.snapshot);
      const revSpec = input.snapshot.startsWith("@") ? input.snapshot : `@${input.snapshot}`;
      for (const raw of input.paths) {
        const clean = cleanRelPath(raw);
        const buf = await runP4(stream, ["print", "-q", `${stream.depotPrefix}/${clean}${revSpec}`], call.signal);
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

    async changeStatus(input, call): Promise<ChangeStatusResult> {
      const rev = input.changeRef.revision;
      if (!rev) return { state: "unknown" };
      const stream = findStreamForRev(rev);
      const clNum = rev.replace(/^@=?/u, "");
      try {
        const out = (await runP4(stream, ["describe", "-s", clNum], call.signal)).toString("utf8");
        if (/\*pending\*/u.test(out)) return { state: "open", revision: rev };
        if (/Change\s+\d+\s+by/u.test(out)) return { state: "integrated", revision: rev, targetRevision: `@${clNum}` };
        return { state: "closed", revision: rev };
      } catch {
        return { state: "closed", revision: rev };
      }
    },
  };

  return {
    source,
    readCachedBody: (id) => bodies.get(id),
  };
}

export { createP4HookTrigger, type P4HookTriggerConfig } from "./hook-trigger.js";
export {
  compileP4StreamView,
  intersectP4Pattern,
  p4ChangeViewRow,
  p4SpecLines,
  type FixedP4StreamView,
} from "./p4-stream-view.js";

export default definePlugin<P4RevisionSourceConfig>({
  async activate(ctx) {
    const handle = createP4RevisionSource(ctx.config);
    ctx.provide(Port.RevisionSource, "p4" as ContributionId, handle.source);
  },
});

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
  type Call,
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

import { compileP4StreamView, type FixedP4StreamView } from "./p4-stream-view.js";
import { fixedShelfRevision, isP4Deleted, P4_CHANGELIST, readShelfInventory, shelfPin, type ShelfFile, type ShelfPin } from "./shelf.js";

const execFileAsync = promisify(execFile);

interface VerifiedShelf {
  readonly pin: ShelfPin;
  readonly byDepot: ReadonlyMap<string, ShelfFile>;
}

export interface P4StreamConfig {
  readonly depotPrefix: string;
  readonly streamName: string;
  readonly viewMappings: readonly string[];
  readonly p4Port?: string;
  readonly p4User?: string;
  readonly p4Client?: string;
  readonly p4Charset?: string;
  readonly fixedView?: FixedP4StreamView;
}

export type P4CommandRunner = (args: readonly string[], signal?: AbortSignal) => Promise<Buffer>;

export interface P4RevisionSourceConfig {
  readonly repositories?: Readonly<Record<string, P4StreamConfig>>;
  readonly workspaceRepositories?: Readonly<Record<string, Readonly<Record<string, P4StreamConfig>>>>;
  readonly p4Binary?: string;
  readonly runCommand?: P4CommandRunner;
  readonly materializeRootDir?: string;
  readonly now?: () => number;
}

export interface P4RevisionSourceHandle {
  readonly source: RevisionSource;
  readCachedBody(bodyId: string, consume?: boolean): Buffer | undefined;
}

function cleanRelPath(p: string): string {
  const norm = normalize(p).replaceAll("\\", "/").replace(/^\/+/u, "");
  if (norm === ".." || norm.startsWith("../") || norm.includes("/../")) {
    throw createSdkError(ErrorCode.Denied, "errors.vcs_path_traversal_denied", { args: { path: p } });
  }
  return norm === "." ? "" : norm;
}

function localPath(path: string): string {
  return path.replace(/%(23|40|2a|25)/giu, (_match, suffix: string) => String.fromCharCode(Number.parseInt(suffix, 16)));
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
  const views = new WeakMap<P4StreamConfig, ReturnType<typeof compileP4StreamView>>();

  function getStream(repoId: string, call: Call): P4StreamConfig {
    const workspace = call.scope.workspaceUid ?? call.scope.workspaceId;
    const repositories = config.workspaceRepositories
      ? Object.hasOwn(config.workspaceRepositories, workspace) ? config.workspaceRepositories[workspace] : undefined
      : config.repositories;
    const s = repositories && Object.hasOwn(repositories, repoId) ? repositories[repoId] : undefined;
    if (!s) throw createSdkError(ErrorCode.NotFound, "errors.vcs_p4_repo_not_configured", { args: { repoId } });
    return s;
  }

  function viewFor(stream: P4StreamConfig) {
    let view = views.get(stream);
    if (!view) {
      view = compileP4StreamView(stream.fixedView ?? {
        name: stream.streamName, client: "aicr-fixed-review", insensitive: false,
        mappings: [`${stream.depotPrefix}/... //aicr-fixed-review/...`], limits: [],
      });
      views.set(stream, view);
    }
    return view;
  }

  function fileSpec(stream: P4StreamConfig, path: string, version: string): string {
    const view = viewFor(stream);
    const escaped = path.replace(/[%@#*]/gu, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
    if (escaped.includes("...")) throw createSdkError(ErrorCode.Denied, "errors.vcs_p4_file_wildcard_denied");
    const depot = view.candidates(escaped)[0];
    if (!depot) throw createSdkError(ErrorCode.Denied, "errors.vcs_p4_path_not_in_view", { args: { path } });
    const pin = shelfPin(version);
    const num = Number(pin?.change ?? version.replace(/^@/u, ""));
    const accepted = view.changeLimit(depot, num);
    if (!Number.isSafeInteger(num) || num <= 0 || accepted === undefined) {
      throw createSdkError(ErrorCode.Denied, "errors.vcs_p4_revision_not_in_view");
    }
    return `${depot}${accepted === num && version.startsWith("@=") ? "@=" : "@"}${accepted}`;
  }

  async function runP4(stream: P4StreamConfig, args: readonly string[], signal?: AbortSignal): Promise<Buffer> {
    const fullArgs: string[] = [];
    if (stream.p4Port) fullArgs.push("-p", stream.p4Port);
    if (stream.p4User) fullArgs.push("-u", stream.p4User);
    if (stream.p4Client) fullArgs.push("-c", stream.p4Client);
    if (stream.p4Charset) fullArgs.push("-C", stream.p4Charset);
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
    const id = `p4body-${randomUUID()}`;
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

  async function readShelf(stream: P4StreamConfig, change: string, call: Call) {
    const view = viewFor(stream);
    const output = await runP4(stream, ["-Mj", "-ztag", "describe", "-s", "-S", change], call.signal);
    return readShelfInventory(output.toString("utf8"), change,
      (depot) => view.pathsFor(depot).length > 0 && view.changeLimit(depot, Number(change)) === Number(change));
  }

  function shelfChanged() {
    return createSdkError(ErrorCode.Conflict, "errors.vcs_p4_shelf_changed");
  }

  async function verifyShelf(stream: P4StreamConfig, revision: string, call: Call): Promise<VerifiedShelf | undefined> {
    const pin = shelfPin(revision);
    if (!pin) return undefined;
    const result = await readShelf(stream, pin.change, call);
    if (result.digest !== pin.inventoryDigest) throw shelfChanged();
    return { pin, byDepot: new Map(result.files.map((file) => [file.depot, file])) };
  }

  async function diffParts(stream: P4StreamConfig, change: string, shelved: boolean, call: Call) {
    const view = viewFor(stream);
    const output = (await runP4(stream, shelved ? ["describe", "-du", "-a", "-S", change]
      : ["describe", "-du", "-a", change], call.signal)).toString("utf8");
    const parts = [];
    // Forward only complete sections in the approved view.
    for (const section of output.matchAll(/^==== (\/\/[^\r\n]+?)#\d+[^\r\n]* ====\r?\n([\s\S]*?)(?=^==== |$(?![\s\S]))/gmu)) {
      const depot = section[1]!;
      if (view.changeLimit(depot, Number(change)) !== Number(change)) continue;
      for (const mapped of view.pathsFor(depot)) {
        const path = localPath(mapped);
        parts.push({ path, content: `--- a/${path}\n+++ b/${path}\n${section[2] ?? ""}` });
      }
    }
    return parts;
  }

  async function readFile(stream: P4StreamConfig, path: string, revision: string, call: Call, shelf?: VerifiedShelf) {
    const spec = fileSpec(stream, path, revision);
    const suffix = `@=${shelf?.pin.change}`;
    if (!shelf || !spec.endsWith(suffix)) return runP4(stream, ["print", "-q", spec], call.signal);
    const file = shelf.byDepot.get(spec.slice(0, -suffix.length));
    if (!file?.digest) throw createSdkError(ErrorCode.NotFound, "errors.vcs_p4_shelf_file_missing");
    const raw = await runP4(stream, ["print", "-q", "-K", spec], call.signal);
    // P4 reports its normalized size and digest. On Windows the CLI can
    // translate text line endings in stdout without changing the depot file.
    const matches = (bytes: Buffer) => bytes.byteLength === file.size && createHash("md5").update(bytes).digest("hex") === file.digest;
    if (matches(raw)) return raw;
    if (/^(?:text|unicode|utf8)(?:\+.*)?$/u.test(file.type)) {
      const normalized = Buffer.from(raw.toString("utf8").replaceAll("\r\n", "\n"), "utf8");
      if (matches(normalized)) return normalized;
    }
    throw shelfChanged();
  }

  const source: RevisionSource = {
    async resolve(input, call): Promise<RevisionSet> {
      const stream = getStream(input.repo, call);
      viewFor(stream);
      let headInput = String(input.target["head"] ?? input.target["changelist"] ?? "");
      if (!headInput && input.target["latestSubmitted"] === true) {
        const changes = await runP4(stream, ["changes", "-m", "1", "-s", "submitted", `${stream.depotPrefix}/...`], call.signal);
        headInput = /^Change\s+(\d+)\b/mu.exec(changes.toString("utf8"))?.[1] ?? "";
      }
      const isShelved = Boolean(input.target["shelved"]) || headInput.startsWith("@=");
      const requestedShelf = headInput.includes("~") ? shelfPin(headInput) : undefined;
      const headCl = requestedShelf?.change ?? headInput.replace(/^@=?/u, "");
      if (!P4_CHANGELIST.test(headCl)) {
        throw createSdkError(ErrorCode.InvalidContract, "errors.vcs_p4_missing_changelist");
      }
      // Query committed baseline CL if not explicitly provided
      let baseCl = typeof input.target["base"] === "string" ? input.target["base"].replace(/^@/u, "") : undefined;
      if (baseCl !== undefined && (!P4_CHANGELIST.test(baseCl) || (!isShelved && Number(baseCl) >= Number(headCl)))) {
        throw createSdkError(ErrorCode.InvalidContract, "errors.vcs_p4_base_invalid");
      }
      if (baseCl) {
        const baseline = (await runP4(stream, ["describe", "-s", baseCl], call.signal)).toString("utf8");
        if (!baseline.startsWith(`Change ${baseCl} by `) || baseline.includes("*pending*")) {
          throw createSdkError(ErrorCode.Denied, "errors.vcs_p4_base_unverified");
        }
      } else if (isShelved || Number(headCl) > 1) {
        const range = isShelved ? "" : `@1,${Number(headCl) - 1}`;
        const changesOut = (await runP4(stream, ["changes", "-m", "1", "-s", "submitted", `${stream.depotPrefix}/...${range}`], call.signal)).toString("utf8");
        const m = /Change\s+(\d+)/u.exec(changesOut);
        baseCl = m?.[1];
      }

      let headRevision = `@${headCl}`;
      const baseRevision = baseCl ? `@${baseCl}` : undefined;
      if (isShelved) {
        const inventory = await readShelf(stream, headCl, call);
        const parts = await diffParts(stream, headCl, true, call);
        if ((await readShelf(stream, headCl, call)).digest !== inventory.digest) throw shelfChanged();
        headRevision = fixedShelfRevision(headCl, inventory.digest, digestStructured(parts));
        if (requestedShelf && headRevision !== headInput) throw shelfChanged();
      } else {
        const description = (await runP4(stream, ["describe", "-s", headCl], call.signal)).toString("utf8");
        if (!description.startsWith(`Change ${headCl} by `) || description.includes("*pending*")) {
          throw createSdkError(ErrorCode.NotFound, "errors.vcs_p4_revision_unresolved");
        }
      }

      const viewDigest = digestStructured({
        kind: "p4",
        streamName: stream.streamName,
        viewMappings: stream.viewMappings,
        fixedView: stream.fixedView,
        depotPrefix: stream.depotPrefix,
      });

      return {
        kind: "p4",
        repositoryId: input.repo,
        streamName: stream.streamName,
        viewDigest,
        ...(baseRevision ? { baseRevision, diffBaseRevision: baseRevision } : {}),
        headRevision,
      };
    },

    async listChanges(input, call): Promise<Page<ChangedFileEntry>> {
      const stream = getStream(input.repo, call);
      const view = viewFor(stream);
      const shelf = await verifyShelf(stream, input.head, call);
      const items: ChangedFileEntry[] = [];
      const clNum = shelf?.pin.change ?? input.head.replace(/^@/u, "");
      const committed = async () => {
        const out = (await runP4(stream, ["describe", "-s", clNum], call.signal)).toString("utf8");
        return [...out.matchAll(/^\.\.\.\s+(\/\/[^\s#]+)#\d+\s+([\w/]+)/gmu)].map((row) => ({ depot: row[1]!, action: row[2]! }));
      };
      for (const { depot, action } of shelf?.byDepot.values() ?? await committed()) {
        if (view.changeLimit(depot, Number(clNum)) !== Number(clNum)) continue;
        const status: ChangedFileEntry["status"] =
          action === "add" || action === "branch" || action === "move/add" ? "added" : isP4Deleted(action) ? "deleted" : "modified";
        for (const path of view.pathsFor(depot)) items.push({ path: localPath(path), status, binary: false });
      }
      const start = Number(input.cursor ?? 0);
      if (!Number.isSafeInteger(start) || start < 0) throw createSdkError(ErrorCode.InvalidContract, "errors.vcs_p4_cursor_invalid");
      const page = items.slice(start, start + (input.limit?.maxCalls ?? 2_048));
      const next = start + page.length;
      return { items: page, snapshot: input.head, ...(next < items.length ? { next: String(next) } : {}), truncated: next < items.length };
    },

    async diff(input, call): Promise<BodyRef> {
      const stream = getStream(input.repo, call);
      const pin = (await verifyShelf(stream, input.head, call))?.pin;
      const parts = await diffParts(stream, pin?.change ?? input.head.replace(/^@/u, ""), Boolean(pin), call);
      if (pin && digestStructured(parts) !== pin.patchDigest) throw shelfChanged();
      const selected = input.paths?.length ? parts.filter(({ path }) => input.paths?.includes(path)) : parts;
      let buf = Buffer.from(selected.map(({ content }) => content).join("\n"), "utf8");
      if (input.limit.maxBytes !== undefined && buf.byteLength > input.limit.maxBytes) {
        buf = buf.subarray(0, input.limit.maxBytes);
      }
      return storeBody(buf, "text/x-diff; charset=utf-8", `vcs:p4:${call.scope.workspaceUid}`, input.head);
    },

    async listTree(input, call): Promise<Page<Entry>> {
      const stream = getStream(input.pin.repository, call);
      const view = viewFor(stream);
      const rootClean = cleanRelPath(input.root);
      const shelf = await verifyShelf(stream, input.pin.version, call);
      const requested = Number(shelf?.pin.change ?? input.pin.version.replace(/^@/u, ""));
      const specs = view.sourceSpecs.flatMap((spec) => {
        const at = view.changeLimit(spec, requested);
        return at === undefined || (shelf && at === requested) ? [] : [`${spec}@${at}`];
      });
      const out = specs.length ? (await runP4(stream, ["files", "-e", ...specs], call.signal)).toString("utf8") : "";
      const items = new Map<string, Entry>();
      const re = /^(\/\/[^#]+)#(\d+)\s+-\s+([\w/]+)\s+change\s+(\d+)/gmu;
      let m: RegExpExecArray | null;
      while ((m = re.exec(out)) !== null) {
        const depotPath = m[1]!;
        const fileRev = m[2]!;
        const action = m[3]!;
        const change = m[4]!;
        if (isP4Deleted(action)) continue;
        const limit = view.changeLimit(depotPath, requested);
        if (limit === undefined || Number(change) > limit) continue;
        const objectId = digestStructured({ depotPath, fileRev, change, view: input.pin.viewDigest }).slice(0, 32);
        for (const mapped of view.pathsFor(depotPath)) {
          const path = localPath(mapped);
          if (rootClean && !path.startsWith(`${rootClean}/`)) continue;
          items.set(path, { path, type: "file", objectId });
        }
      }
      for (const file of shelf?.byDepot.values() ?? []) {
        if (isP4Deleted(file.action)) continue;
        for (const mapped of view.pathsFor(file.depot)) {
          const path = localPath(mapped);
          if (rootClean && !path.startsWith(`${rootClean}/`)) continue;
          items.set(path, { path, type: "file", objectId: digestStructured([file, input.pin.viewDigest]) });
        }
      }
      const entries = [...items.values()].sort((a, b) => a.path.localeCompare(b.path));
      const start = Number(input.cursor ?? 0);
      if (!Number.isSafeInteger(start) || start < 0) throw createSdkError(ErrorCode.InvalidContract, "errors.vcs_p4_cursor_invalid");
      const page = entries.slice(start, start + (input.limit.maxCalls ?? 2_048));
      const next = start + page.length;
      return { items: page, snapshot: input.pin.version, ...(next < entries.length ? { next: String(next) } : {}), truncated: next < entries.length };
    },

    async statMany(input, call): Promise<readonly Item<Entry>[]> {
      const stream = getStream(input.pin.repository, call);
      const shelf = await verifyShelf(stream, input.pin.version, call);
      const out: Item<Entry>[] = [];
      for (const raw of input.paths) {
        const clean = cleanRelPath(raw);
        try {
          const spec = fileSpec(stream, clean, input.pin.version);
          const suffix = `@=${shelf?.pin.change}`;
          if (shelf && spec.endsWith(suffix)) {
            const file = shelf.byDepot.get(spec.slice(0, -suffix.length));
            out.push(file?.digest ? { path: clean, state: "ok", value: { path: clean, type: "file", objectId: digestStructured([file, input.pin.viewDigest]) } }
              : { path: clean, state: "missing", reasonCode: "p4_file_not_present" });
            continue;
          }
          const res = (await runP4(stream, ["files", "-e", spec], call.signal)).toString("utf8");
          const m = /^(\/\/[^#]+)#(\d+)\s+-\s+([\w/]+)\s+change\s+(\d+)/mu.exec(res);
          if (!m || isP4Deleted(m[3]!)) {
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
      const stream = getStream(input.pin.repository, call);
      const shelf = await verifyShelf(stream, input.pin.version, call);
      const out: Item<BodyRef>[] = [];
      let used = 0;
      for (const req of input.items) {
        const clean = cleanRelPath(req.path);
        try {
          const buf = await readFile(stream, clean, input.pin.version, call, shelf);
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
      const stream = getStream(input.repo, call);
      const clean = cleanRelPath(input.path);
      const shelf = await verifyShelf(stream, input.revision, call);
      const raw = await readFile(stream, clean, input.revision, call, shelf);
      let slice = raw;
      if (input.range && input.range.unit === "lines") {
        const lines = raw.toString("utf8").split(/\r?\n/u);
        slice = Buffer.from(lines.slice(Math.max(0, input.range.start - 1), input.range.end).join("\n"), "utf8");
      } else if (input.range) {
        slice = raw.subarray(input.range.start, input.range.end);
      }
      return storeBody(slice, "text/plain; charset=utf-8", `vcs:p4:${call.scope.workspaceUid}`, input.revision, clean);
    },

    async materialize(input, call): Promise<TreeRef> {
      const rootBase = config.materializeRootDir ?? resolve("build/tmp/p4-trees");
      const treeId = `p4-tree-${randomUUID()}`;
      const dir = join(rootBase, treeId);
      mkdirSync(dir, { recursive: true });
      try {
        const stream = getStream(input.repo, call);
        const shelf = await verifyShelf(stream, input.snapshot, call);
        let bytes = 0;
        for (const raw of input.paths) {
          const clean = cleanRelPath(raw);
          const buf = await readFile(stream, clean, input.snapshot, call, shelf);
          bytes += buf.byteLength;
          if (bytes > (input.maxBytes ?? Infinity)) throw createSdkError(ErrorCode.QuotaExceeded, "errors.vcs_materialize_bytes_exceeded");
          const full = join(dir, clean);
          mkdirSync(dirname(full), { recursive: true, mode: 0o700 });
          writeFileSync(full, buf, { mode: 0o600 });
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
      const rev = input.changeRef.revision;
      if (!rev) return { state: "unknown" };
      const stream = getStream(input.repo, call);
      const clNum = rev.includes("~") ? shelfPin(rev)?.change : rev.replace(/^@=?/u, "");
      if (!clNum || !P4_CHANGELIST.test(clNum)) return { state: "unknown" };
      try {
        const out = (await runP4(stream, ["describe", "-s", clNum], call.signal)).toString("utf8");
        if (/\*pending\*/u.test(out)) return { state: "open", revision: rev };
        if (/Change\s+\d+\s+by/u.test(out)) return { state: "integrated", revision: rev, targetRevision: `@${clNum}` };
        return { state: "unknown", revision: rev };
      } catch {
        call.signal.throwIfAborted();
        return { state: "unknown", revision: rev };
      }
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

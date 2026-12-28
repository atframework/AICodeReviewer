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
import { collectSourceBytes, readSourceRange, streamSourceCommand, writeSourceFile } from "@aicr/plugin-sdk/contracts/source";
import type {
  ChangedFileEntry,
  ChangeStatusResult,
  RevisionSet,
  RevisionSource,
  TreeRef,
} from "@aicr/plugin-sdk/contracts/source";

import { fileStats, pagedInventory, shelfStat } from "./inventory.js";
import { compileP4StreamView, type FixedP4StreamView } from "./p4-stream-view.js";
import { fixedShelfRevision, isP4Deleted, P4_CHANGELIST, readShelfInventory, shelfPin, type ShelfFile, type ShelfPin } from "./shelf.js";

import { p4Patch, shelfPatchDigest, verifiedShelfFile } from "./patch.js";
import { p4Environment, p4Failure, serviceTickets } from "./service-ticket.js";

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
  submittedChanges(repo: string, after: number | undefined, limit: number, call: Call): Promise<readonly number[]>;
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

function escapeP4Path(path: string) {
  const escaped = path.replace(/[%@#*]/gu, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
  if (escaped.includes("...")) throw createSdkError(ErrorCode.Denied, "errors.vcs_p4_file_wildcard_denied");
  return escaped;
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
  const treePage = pagedInventory<Entry>();
  const changePage = pagedInventory<ChangedFileEntry>();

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
    const depot = view.candidates(escapeP4Path(path))[0];
    if (!depot) throw createSdkError(ErrorCode.Denied, "errors.vcs_p4_path_not_in_view", { args: { path } });
    const pin = shelfPin(version);
    const num = Number(pin?.change ?? version.replace(/^@/u, ""));
    const accepted = view.changeLimit(depot, num);
    if (!Number.isSafeInteger(num) || num <= 0 || accepted === undefined) {
      throw createSdkError(ErrorCode.Denied, "errors.vcs_p4_revision_not_in_view");
    }
    return `${depot}${accepted === num && version.startsWith("@=") ? "@=" : "@"}${accepted}`;
  }

  const tickets = serviceTickets(p4Bin, now);
  async function* p4Stream(stream: P4StreamConfig, args: readonly string[], signal?: AbortSignal) {
    const fullArgs: string[] = [];
    if (stream.p4Port) fullArgs.push("-p", stream.p4Port);
    if (stream.p4User) fullArgs.push("-u", stream.p4User);
    if (stream.p4Client) fullArgs.push("-c", stream.p4Client);
    if (stream.p4Charset) fullArgs.push("-C", stream.p4Charset);
    fullArgs.push(...args);
    if (config.runCommand) {
      yield await config.runCommand(fullArgs, signal);
      return;
    }
    await tickets.ensure(stream, signal);
    yield* streamSourceCommand(p4Bin, fullArgs, {
      signal, vcs: "p4", env: p4Environment(), failure: (diagnostic) => {
        const error = p4Failure(diagnostic);
        if (error.messageKey === "errors.vcs_p4_auth_required") tickets.invalidate();
        return error;
      },
    });
  }
  const runP4 = (stream: P4StreamConfig, args: readonly string[], signal?: AbortSignal) =>
    collectSourceBytes(p4Stream(stream, args, signal));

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

  async function readSubmitted(stream: P4StreamConfig, change: string, call: Call) {
    // The hook may omit its files and author. Use the same server inventory
    // for the hook and the poller, including exclusions and pinned imports.
    const view = viewFor(stream);
    const output = await runP4(stream, ["-Mj", "-ztag", "describe", "-s", change], call.signal);
    try {
      const record = JSON.parse(output.toString("utf8")) as Record<string, unknown>;
      const headAuthor = record["user"];
      if (record["change"] !== change || record["status"] !== "submitted" || typeof headAuthor !== "string" || !headAuthor) {
        throw new Error("invalid_submission");
      }
      const hasVisibleChanges = Object.entries(record).some(([field, depot]) =>
        /^depotFile\d+$/u.test(field) && typeof depot === "string" && view.pathsFor(depot).length > 0 &&
        view.changeLimit(depot, Number(change)) === Number(change));
      return { headAuthor, hasVisibleChanges };
    } catch (cause) {
      throw createSdkError(ErrorCode.NotFound, "errors.vcs_p4_revision_unresolved", { cause });
    }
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

  function patch(stream: P4StreamConfig, change: string, shelved: boolean, call: Call,
    inspect: Parameters<typeof p4Patch>[6], paths?: readonly string[]) {
    if (!P4_CHANGELIST.test(change)) throw createSdkError(ErrorCode.InvalidContract, "errors.vcs_p4_missing_changelist");
    const output = p4Stream(stream, ["describe", "-du", "-a", ...(shelved ? ["-S"] : []), change], call.signal);
    return p4Patch(output, viewFor(stream), Number(change), config.materializeRootDir ?? resolve("build/tmp/p4-trees"),
      call.signal, localPath, inspect, paths);
  }

  const diffStream: NonNullable<RevisionSource["diffStream"]> = async function* (input, call) {
    const stream = getStream(input.repo, call);
    const pin = (await verifyShelf(stream, input.head, call))?.pin;
    yield* patch(stream, pin?.change ?? input.head.replace(/^@/u, ""), Boolean(pin), call, async (sections, content) => {
      if (pin && await shelfPatchDigest(sections, content) !== pin.patchDigest) throw shelfChanged();
    }, input.paths);
  };

  async function* readFile(stream: P4StreamConfig, path: string, revision: string, call: Call, shelf?: VerifiedShelf) {
    const spec = fileSpec(stream, path, revision);
    const suffix = `@=${shelf?.pin.change}`;
    // Match fstat's normalized depot bytes even on Windows. P4D 2025.2
    // accepts the formatting switches only with an explicit output target.
    if (!shelf || !spec.endsWith(suffix)) {
      return yield* p4Stream(stream, ["print", "-q", "-o", "-", "-L", "unix", "-Q", "utf8", "-B", "0", spec], call.signal);
    }
    const file = shelf.byDepot.get(spec.slice(0, -suffix.length));
    if (!file?.digest) throw createSdkError(ErrorCode.NotFound, "errors.vcs_p4_shelf_file_missing");
    yield* verifiedShelfFile(p4Stream(stream, ["print", "-q", "-K", spec], call.signal), file,
      config.materializeRootDir ?? resolve("build/tmp/p4-trees"), call.signal);
  }

  const source: RevisionSource = {
    async resolve(input, call): Promise<RevisionSet> {
      const stream = getStream(input.repo, call);
      viewFor(stream);
      let headInput = String(input.target["head"] ?? input.target["changelist"] ?? "");
      if (!headInput && input.target["latestSubmitted"] === true) {
        const changes = await runP4(stream, ["changes", "-m", "1", "-s", "submitted", `${stream.depotPrefix}/...`], call.signal);
        headInput = /^Change\s+(\d+)\b/mu.exec(changes.toString("utf8"))?.[1] ?? "";
        if (!headInput) throw createSdkError(ErrorCode.NotFound, "errors.vcs_p4_view_empty");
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
        // P4D can scan the full history even with -m 1. A hit in the newest
        // interval is also the global predecessor. Sparse streams need the full query.
        const previous = async (start: number) => {
          const range = isShelved ? "" : `@${start},${Number(headCl) - 1}`;
          const output = await runP4(stream, ["changes", "-m", "1", "-s", "submitted", `${stream.depotPrefix}/...${range}`], call.signal);
          return /Change\s+(\d+)/u.exec(output.toString("utf8"))?.[1];
        };
        const start = isShelved ? 1 : Math.max(1, Number(headCl) - 128);
        baseCl = await previous(start);
        if (!baseCl && start > 1) baseCl = await previous(1);
      }

      let headRevision = `@${headCl}`;
      const submitted = isShelved ? undefined : await readSubmitted(stream, headCl, call);
      const baseRevision = baseCl ? `@${baseCl}` : undefined;
      if (isShelved) {
        const inventory = await readShelf(stream, headCl, call);
        let patchDigest = "";
        await collectSourceBytes(patch(stream, headCl, true, call, async (sections, content) => {
          patchDigest = await shelfPatchDigest(sections, content);
        }), 0);
        if ((await readShelf(stream, headCl, call)).digest !== inventory.digest) throw shelfChanged();
        headRevision = fixedShelfRevision(headCl, inventory.digest, patchDigest);
        if (requestedShelf && headRevision !== headInput) throw shelfChanged();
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
        ...submitted,
        viewDigest,
        ...(baseRevision ? { baseRevision, diffBaseRevision: baseRevision } : {}),
        headRevision,
      };
    },

    async listChanges(input, call): Promise<Page<ChangedFileEntry>> {
      const stream = getStream(input.repo, call);
      const view = viewFor(stream);
      return changePage(call, input.repo, input.head, input.cursor, input.limit?.maxCalls, async () => {
        const shelf = await verifyShelf(stream, input.head, call);
        const items: ChangedFileEntry[] = [];
        const clNum = shelf?.pin.change ?? input.head.replace(/^@/u, "");
        const committed = async () => {
          const out = (await runP4(stream, ["describe", "-s", clNum], call.signal)).toString("utf8");
          return [...out.matchAll(/^\.\.\.\s+(\/\/[^\r\n]+?)#\d+\s+([\w/]+)/gmu)].map((row) => ({ depot: row[1]!, action: row[2]! }));
        };
        for (const { depot, action } of shelf?.byDepot.values() ?? await committed()) {
          if (view.changeLimit(depot, Number(clNum)) !== Number(clNum)) continue;
          const status: ChangedFileEntry["status"] =
            action === "add" || action === "branch" || action === "move/add" ? "added" : isP4Deleted(action) ? "deleted" : "modified";
          for (const path of view.pathsFor(depot)) items.push({ path: localPath(path), status, binary: false });
        }
        return items;
      });
    },

    diffStream,
    async diff(input, call): Promise<BodyRef> {
      const buf = await collectSourceBytes(diffStream(input, call), input.limit.maxBytes);
      return storeBody(buf, "text/x-diff; charset=utf-8", `vcs:p4:${call.scope.workspaceUid}`, input.head);
    },

    async listTree(input, call): Promise<Page<Entry>> {
      const { pin } = input;
      const stream = getStream(pin.repository, call);
      const view = viewFor(stream);
      const root = cleanRelPath(input.root).replace(/\/$/u, "");
      return treePage(call, [pin, root], pin.version, input.cursor, input.limit.maxCalls, async () => {
        const shelf = await verifyShelf(stream, pin.version, call);
        const cl = shelf?.pin.change ?? pin.version.replace(/^@/u, "");
        if (!P4_CHANGELIST.test(cl)) throw createSdkError(ErrorCode.InvalidContract, "errors.vcs_p4_missing_changelist");
        const requested = Number(cl);
        const specs = new Set<string>();
        // A direct binding maps directories one-to-one. Fixed views can have
        // imports or overlays, so keep their full mapping and ChangeView checks.
        const targets = root && !stream.fixedView
          ? [`${stream.depotPrefix}/${escapeP4Path(root)}/...`] : view.sourceSpecs;
        for (const spec of targets) {
          const at = view.changeLimit(spec, requested);
          if (at !== undefined && (!shelf || at !== requested)) specs.add(spec + "@" + at);
        }
        const items = new Map<string, Entry>();
        const visible = (depot: string) => view.pathsFor(depot)
          .filter((mapped) => view.samePath(view.candidates(mapped)[0]!, depot))
          .map(localPath).filter((path) => !root || path.startsWith(root + "/"));
        const scan = async (targets: Set<string>, older?: Set<string>) => {
          const run = (args: string[]) => p4Stream(stream, args, call.signal);
          for await (const { depotPath, change, stat } of fileStats(targets, pin.viewDigest, run)) {
            const limit = view.changeLimit(depotPath, requested);
            if (limit === undefined || (shelf && limit === requested)) continue;
            const paths = visible(depotPath);
            if (!paths.length) continue;
            if (change > limit) {
              // A nested ChangeView can pin a narrower path than the
              // wildcard. Recover its earlier revision in one batched pass.
              if (!older || limit === requested) throw createSdkError(ErrorCode.Conflict, "errors.vcs_p4_revision_not_in_view");
              older.add(fileSpec(stream, paths[0]!, pin.version));
            } else if (stat) {
              for (const path of paths) items.set(path, { path, type: "file", ...stat });
            }
          }
        };
        const older = new Set<string>();
        await scan(specs, older);
        if (older.size) await scan(older);
        for (const file of shelf?.byDepot.values() ?? []) {
          if (isP4Deleted(file.action)) continue;
          for (const path of visible(file.depot)) {
            items.set(path, { path, type: "file", ...shelfStat(file, pin.viewDigest) });
          }
        }
        return [...items.values()].sort((a, b) => a.path.localeCompare(b.path));
      });
    },

    async statMany(input, call): Promise<readonly Item<Entry>[]> {
      const { pin } = input;
      const stream = getStream(pin.repository, call);
      const view = viewFor(stream);
      const shelf = await verifyShelf(stream, pin.version, call);
      const key = (path: string) => stream.fixedView?.insensitive ? path.toLowerCase() : path;
      const specs = new Set<string>();
      const stats = new Map<string, Pick<Entry, "objectId" | "size">>();
      const requested = input.paths.map((raw) => {
        const path = cleanRelPath(raw);
        const spec = fileSpec(stream, path, pin.version);
        const depot = spec.slice(0, spec.lastIndexOf("@"));
        if (shelf && spec.endsWith("@=" + shelf.pin.change)) {
          const file = shelf.byDepot.get(depot);
          if (file?.digest) stats.set(key(depot), shelfStat(file, pin.viewDigest));
        } else {
          specs.add(spec);
        }
        return { path, depot: key(depot) };
      });
      const cl = Number(shelf?.pin.change ?? pin.version.replace(/^@/u, ""));
      for await (const { depotPath, change, stat } of fileStats(specs, pin.viewDigest, (args) => p4Stream(stream, args, call.signal))) {
        const limit = view.changeLimit(depotPath, cl);
        if (stat && limit !== undefined && change <= limit && (!shelf || limit !== cl)) stats.set(key(depotPath), stat);
      }
      return requested.map(({ path, depot }) => {
        const stat = stats.get(depot);
        return stat ? { path, state: "ok", value: { path, type: "file", ...stat } } :
          { path, state: "missing", reasonCode: "p4_file_not_present" };
      });
    },

    async readMany(input, call): Promise<readonly Item<BodyRef>[]> {
      const stream = getStream(input.pin.repository, call);
      const shelf = await verifyShelf(stream, input.pin.version, call);
      const out: Item<Buffer>[] = [];
      let used = 0;
      for (const req of input.items) {
        const clean = cleanRelPath(req.path);
        try {
          const buf = await collectSourceBytes(readFile(stream, clean, input.pin.version, call, shelf),
            input.limit.maxBytes === undefined ? undefined : input.limit.maxBytes - used + 1);
          if (input.limit.maxBytes !== undefined && used + buf.byteLength > input.limit.maxBytes) {
            out.push({ path: clean, state: "over_limit", reasonCode: "p4_read_byte_limit" });
            continue;
          }
          used += buf.byteLength;
          out.push({ path: clean, state: "ok", value: buf });
        } catch (error) {
          call.signal.throwIfAborted();
          if (!(error instanceof SdkError) || error.code !== ErrorCode.NotFound) throw error;
          out.push({ path: clean, state: "missing", reasonCode: "p4_print_failed" });
        }
      }
      // A cancelled batch has no consumer to release partially staged bodies.
      call.signal.throwIfAborted();
      return out.map(item => item.state !== "ok" ? item : {
        ...item, value: storeBody(item.value, "text/plain; charset=utf-8", `vcs:p4:${call.scope.workspaceUid}`, input.pin.version, item.path),
      });
    },

    async *fileStream(input, call) {
      const stream = getStream(input.repo, call);
      const shelf = await verifyShelf(stream, input.revision, call);
      yield* readFile(stream, cleanRelPath(input.path), input.revision, call, shelf);
    },

    async readRange(input, call): Promise<BodyRef> {
      const stream = getStream(input.repo, call);
      const clean = cleanRelPath(input.path);
      const shelf = await verifyShelf(stream, input.revision, call);
      const slice = await readSourceRange(readFile(stream, clean, input.revision, call, shelf), input.range);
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
        const paths = input.paths.map((raw) => cleanRelPath(raw));
        // Overlap independent pinned prints on remote depots. Shelves, aliases and
        // shared byte budgets still require ordered reads.
        const ordered = shelf || input.maxBytes !== undefined ||
          new Set(paths.map((path) => path.toLowerCase())).size !== paths.length;
        const stop = new AbortController();
        const signal = AbortSignal.any([call.signal, stop.signal]);
        const reader = { ...call, signal, scope: { ...call.scope, signal } };
        let bytes = 0;
        let next = 0;
        async function download() {
          try {
            while (!signal.aborted && next < paths.length) {
              const clean = paths[next++]!;
              const full = join(dir, clean);
              mkdirSync(dirname(full), { recursive: true, mode: 0o700 });
              const size = await writeSourceFile(full, readFile(stream, clean, input.snapshot, reader, shelf),
                input.maxBytes === undefined ? undefined : input.maxBytes - bytes);
              bytes += size;
            }
          } catch (error) {
            // Stop siblings, but drain all writers before removing the directory.
            stop.abort(error);
          }
        }
        await Promise.all(Array.from({ length: Math.min(ordered ? 1 : 4, paths.length) }, download));
        signal.throwIfAborted();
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
      } catch (error) {
        call.signal.throwIfAborted();
        return { state: "unknown", revision: rev, reasonCode: error instanceof SdkError ? error.messageKey : "errors.vcs_p4_command_failed" };
      }
    },
  };

  return {
    source,
    async submittedChanges(repo, after, limit, call) {
      const stream = getStream(repo, call);
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 ||
          (after !== undefined && (!Number.isSafeInteger(after) || after < 0))) {
        throw createSdkError(ErrorCode.InvalidContract, "errors.vcs_p4_range_invalid");
      }
      // -r and a depot range page oldest first, so the cursor never leaps over
      // earlier changes when more than one page arrived while the service was down.
      const range = after === undefined ? "" : `@${after + 1},#head`;
      const out = await runP4(stream, ["-ztag", "-F", "%change%", "changes",
        ...(after === undefined ? [] : ["-r"]), "-s", "submitted", "-m", String(limit), stream.depotPrefix + "/..." + range], call.signal);
      const lines = out.toString("utf8").trim().split(/\r?\n/u).filter(Boolean);
      const changes = lines.map(Number);
      if (changes.length > limit || changes.some((n, i) => !P4_CHANGELIST.test(lines[i]!) || !Number.isSafeInteger(n) ||
          (after === undefined ? n >= (changes[i - 1] ?? Infinity) : n <= (changes[i - 1] ?? after)))) {
        throw createSdkError(ErrorCode.InvalidContract, "errors.vcs_p4_invalid_changes");
      }
      return changes;
    },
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

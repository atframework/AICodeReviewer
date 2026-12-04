import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { renameSync, statSync } from "node:fs";
import {
  copyFile,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";

import type { ResolvedSearchTgrepConfig, WorkspaceLayout } from "@aicr/core";
import type { TgrepQueryObservation } from "@aicr/mcp-output";
import type { SearchObservation, SearchSnapshotLease, SearchSnapshotLeases } from "@aicr/store";

import { createTgrepIndexMetrics, type TgrepSnapshotOutcome } from "./metrics.js";
import { measureTgrepCacheRoots, type TgrepCacheFootprint } from "./tgrep-cache-footprint.js";
import { identifyCacheRoot, readCacheIdentity } from "./tgrep-cache-identity.js";

export const TGREP_CACHE_DIR_NAME = ".tgrep-cache";
export const TGREP_SANDBOX_MOUNT_PATH = "/workspace/tgrep-cache";
const SANDBOX_CHECKOUT = `${TGREP_SANDBOX_MOUNT_PATH}/checkout`;
const SANDBOX_INDEX = `${TGREP_SANDBOX_MOUNT_PATH}/index`;
const READY_FILE = "ready.json";
const SNAPSHOT_PREFIX = "aicr-tgrep-";
const RETIRED_PREFIX = ".aicr-retired-snapshot-";
const RENEW_SNAPSHOT_LEASE_MS = 2 * 60 * 1000;

export interface TgrepSearchHandle {
  readonly enabled: boolean;
  readonly state: "ready" | "degraded";
  readonly cacheRoot: string;
  readonly checkoutDir: string;
  readonly indexDir: string;
  readonly sandboxIndexDir?: string;
  readonly detail?: string;
  readonly release?: () => void | Promise<void>;
  readonly observeQuery?: (observation: TgrepQueryObservation, occurredAt?: number) => void;
}

export interface TgrepPrepareInput {
  readonly workspaceId: string;
  readonly layout: WorkspaceLayout;
  /** The ordinary --no-checkout clone used by the Git adapter. */
  readonly sourceRoot: string;
  readonly revision: string;
  readonly signal?: AbortSignal | undefined;
}

interface SnapshotMeta {
  readonly identity: string;
  readonly revision: string;
  readonly builtAt: number;
}

export interface TgrepIndexManagerOptions {
  readonly config: ResolvedSearchTgrepConfig;
  readonly spawnProcess?: typeof spawn;
  readonly now?: () => number;
  readonly measureCacheRoots?: typeof measureTgrepCacheRoots;
  readonly observe?: (entry: SearchObservation) => void;
  readonly observeCapacity?: (entry: TgrepCacheFootprint & { id: string; workspace: string }) => Promise<void>;
  readonly snapshotLeases?: SearchSnapshotLeases;
  readonly logger?: (record: {
    level: "warn";
    msg: string;
    [key: string]: unknown;
  }) => void;
}

async function readJson(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as unknown;
  } catch {
    return undefined;
  }
}

async function directories(path: string): Promise<string[]> {
  try {
    return (await readdir(path, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

function snapshotPaths(cacheRoot: string) {
  return {
    cacheRoot,
    checkoutDir: join(cacheRoot, "checkout"),
    indexDir: join(cacheRoot, "index"),
    sandboxIndexDir: join(cacheRoot, "sandbox-index"),
  };
}

function waitForCommand(child: ChildProcess, command: string): Promise<void> {
  return new Promise((resolveCommand, reject) => {
    child.once("error", () => reject(new Error(`${command} could not run`)));
    child.once("close", (code) => {
      if (code === 0) resolveCommand();
      else reject(new Error(`${command} failed (exit ${code})`));
    });
  });
}

/**
 * Share immutable Git snapshots between reviews of the same source and head.
 * A review holds its snapshot through follow-ups and sandbox teardown. Replicas
 * sharing a persistent store and physical cache coordinate snapshot retirement.
 */
export class TgrepIndexManager {
  readonly metrics = createTgrepIndexMetrics();
  private readonly config: ResolvedSearchTgrepConfig;
  private readonly spawnProcess: typeof spawn;
  private readonly now: () => number;
  private readonly measureCacheRoots: typeof measureTgrepCacheRoots;
  private readonly observe: TgrepIndexManagerOptions["observe"];
  private readonly observeCapacity: TgrepIndexManagerOptions["observeCapacity"];
  private readonly snapshotLeases: TgrepIndexManagerOptions["snapshotLeases"];
  private readonly log: NonNullable<TgrepIndexManagerOptions["logger"]>;
  private readonly leases = new Map<string, number>();
  private readonly locks = new Map<string, Promise<unknown>>();

  constructor(options: TgrepIndexManagerOptions) {
    this.config = options.config;
    this.spawnProcess = options.spawnProcess ?? spawn;
    this.now = options.now ?? Date.now;
    this.measureCacheRoots = options.measureCacheRoots ?? measureTgrepCacheRoots;
    this.observe = options.observe;
    this.observeCapacity = options.observeCapacity;
    this.snapshotLeases = options.snapshotLeases;
    this.log =
      options.logger ?? ((record) => console.warn(JSON.stringify(record)));
  }

  cacheRootFor(input: {
    workspaceId: string;
    layout: WorkspaceLayout;
  }): string {
    if (this.config.dataDir === undefined)
      return join(input.layout.instanceRoot, TGREP_CACHE_DIR_NAME);
    const safeId = input.workspaceId.replace(/[^A-Za-z0-9_-]+/gu, "_");
    const hash = createHash("sha256")
      .update(resolve(input.layout.instanceRoot))
      .digest("hex")
      .slice(0, 16);
    return join(this.config.dataDir, `${safeId.slice(0, 80)}-${hash}`);
  }

  async prepare(input: TgrepPrepareInput): Promise<TgrepSearchHandle> {
    const { workspaceId } = input;
    const cacheRoot = this.cacheRootFor(input);
    const degraded = {
      ...snapshotPaths(cacheRoot),
      enabled: this.config.enabled,
      state: "degraded" as const,
    };
    if (!this.config.enabled) {
      this.recordLookup(workspaceId, "bypass");
      return { ...degraded, detail: "disabled" };
    }

    const scheduledAt = performance.now();
    return this.serialize(cacheRoot, async () => {
      const waitedMs = performance.now() - scheduledAt;
      if (input.signal?.aborted) {
        this.recordLookup(workspaceId, "bypass", waitedMs);
        return { ...degraded, detail: "cancelled" };
      }
      let outcome: TgrepSnapshotOutcome = "error";
      try {
        input.signal?.throwIfAborted();
        await mkdir(cacheRoot, { recursive: true });
        if (!(await lstat(cacheRoot)).isDirectory())
          throw new Error("tgrep cache must be a directory, without symlinks");
        const cacheIdentity = this.snapshotLeases ? await identifyCacheRoot(cacheRoot, workspaceId) : undefined;
        if (this.snapshotLeases && !cacheIdentity) throw new Error("Shared tgrep cache identity is unavailable");
        const identity = await realpath(input.sourceRoot);
        if (input.signal?.aborted) {
          outcome = "bypass";
          return { ...degraded, detail: "cancelled" };
        }
        let snapshot = await this.findSnapshot(
          cacheRoot,
          identity,
          input.revision,
        );
        outcome = snapshot === undefined ? "miss" : "hit";
        if (snapshot === undefined) {
          const startedAt = performance.now();
          try {
            snapshot = await this.buildSnapshot(cacheRoot, identity, input);
            this.recordBuild(workspaceId, "ready", performance.now() - startedAt);
          } catch (error) {
            this.recordBuild(workspaceId, "failed", performance.now() - startedAt);
            throw error;
          }
        }
        const shared = cacheIdentity && await this.snapshotLeases?.acquire({ root: cacheIdentity.id, snapshot: basename(snapshot) });
        const release = this.lease(snapshot, shared);
        try {
          input.signal?.throwIfAborted();
          const now = new Date(this.now());
          // Acquisition can follow a concurrent retirement. Only hand out a still-ready path.
          await utimes(join(snapshot, READY_FILE), now, now);
        } catch (error) {
          await release();
          throw error;
        }
        return {
          ...snapshotPaths(snapshot),
          enabled: true,
          state: "ready",
          release,
          observeQuery: this.observe ? (query: TgrepQueryObservation, occurredAt?: number) => this.recordQuery(workspaceId, query, occurredAt) : this.metrics.query,
        };
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        this.log({
          level: "warn",
          msg: "tgrep index unavailable; review falls back to plain search",
          workspaceId: input.workspaceId,
          error: detail,
        });
        return { ...degraded, detail };
      } finally {
        if (this.observeCapacity && !this.snapshotLeases && (outcome === "hit" || outcome === "miss")) {
          await identifyCacheRoot(cacheRoot, workspaceId).catch(() => {
            this.log({ level: "warn", msg: "tgrep cache inventory identity unavailable", workspaceId });
          });
        }
        this.recordLookup(workspaceId, outcome, waitedMs);
      }
    });
  }

  recordLookup(workspace: string, outcome: TgrepSnapshotOutcome, durationMs?: number): void {
    this.metrics.lookup(outcome, durationMs);
    this.observe?.({ id: randomUUID(), workspace, occurredAt: this.now(), kind: "lookup", outcome,
      ...(durationMs === undefined ? {} : { durationMs }) });
  }

  private recordBuild(workspace: string, outcome: "ready" | "failed", durationMs: number): void {
    this.metrics.build(outcome, durationMs);
    this.observe?.({ id: randomUUID(), workspace, occurredAt: this.now(), kind: "build", outcome, durationMs });
  }

  private recordQuery(workspace: string, query: TgrepQueryObservation, occurredAt = this.now()): void {
    this.metrics.query(query);
    this.observe?.({ id: query.queryId, workspace, occurredAt, kind: "query", outcome: query.outcome,
      durationMs: query.durationMs, truncated: query.truncated, ...(query.plan ? { plan: query.plan } : {}) });
  }

  private async findSnapshot(
    cacheRoot: string,
    identity: string,
    revision: string,
  ): Promise<string | undefined> {
    let latest: { path: string; builtAt: number } | undefined;
    for (const name of await directories(cacheRoot)) {
      if (!name.startsWith(SNAPSHOT_PREFIX)) continue;
      const path = join(cacheRoot, name);
      const meta = (await readJson(join(path, READY_FILE))) as
        SnapshotMeta | undefined;
      if (
        meta?.identity === identity &&
        meta.revision === revision &&
        this.now() - meta.builtAt < this.config.indexTtlMs &&
        (!latest || meta.builtAt > latest.builtAt)
      ) {
        const { indexDir, sandboxIndexDir, checkoutDir } = snapshotPaths(path);
        const available = await Promise.all(
          [
            checkoutDir,
            join(indexDir, "meta.json"),
            join(sandboxIndexDir, "meta.json"),
          ].map((item) => stat(item).catch(() => undefined)),
        );
        if (available.every(Boolean)) latest = { path, builtAt: meta.builtAt };
      }
    }
    return latest?.path;
  }

  private async buildSnapshot(
    cacheRoot: string,
    identity: string,
    input: TgrepPrepareInput,
  ): Promise<string> {
    const timeout = AbortSignal.timeout(this.config.buildTimeoutMs);
    const signal = input.signal
      ? AbortSignal.any([input.signal, timeout])
      : timeout;
    await this.run("tgrep", ["--version"], signal);
    // tgrep records the absolute checkout root, so build at its final path.
    // ready.json is written last. Readers ignore incomplete generations.
    const snapshot = await mkdtemp(join(cacheRoot, SNAPSHOT_PREFIX));
    const { checkoutDir, indexDir, sandboxIndexDir } = snapshotPaths(snapshot);
    try {
      await mkdir(checkoutDir);
      await this.archive(input.sourceRoot, input.revision, checkoutDir, signal);
      await this.run(
        "tgrep",
        [
          "index",
          "--no-ignore",
          "--hidden",
          "--index-path",
          indexDir,
          checkoutDir,
        ],
        signal,
      );
      await this.createSandboxIndex(indexDir, sandboxIndexDir);
      signal.throwIfAborted();
      const meta: SnapshotMeta = {
        identity,
        revision: input.revision,
        builtAt: this.now(),
      };
      await writeFile(join(snapshot, READY_FILE), JSON.stringify(meta));
      return snapshot;
    } catch (error) {
      await rm(snapshot, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
  }

  private async createSandboxIndex(
    indexDir: string,
    sandboxIndexDir: string,
  ): Promise<void> {
    // tgrep v1.2.7 resolves IndexMeta.root_path before using an on-disk index.
    // Share the immutable posting files and give the sandbox its own metadata.
    const meta = (await readJson(join(indexDir, "meta.json"))) as
      { root_path?: unknown; complete?: unknown } | undefined;
    if (typeof meta?.root_path !== "string" || meta.complete !== true)
      throw new Error("tgrep did not publish a complete index");
    await mkdir(sandboxIndexDir);
    for (const name of [
      "files.bin",
      "files-extra.bin",
      "index.bin",
      "lookup.bin",
    ]) {
      const source = join(indexDir, name);
      const target = join(sandboxIndexDir, name);
      try {
        await link(source, target);
      } catch (error) {
        if (
          !["EPERM", "EACCES", "ENOTSUP", "EXDEV"].includes(
            (error as NodeJS.ErrnoException).code ?? "",
          )
        )
          throw error;
        await copyFile(source, target);
      }
    }
    await writeFile(
      join(sandboxIndexDir, "meta.json"),
      JSON.stringify({ ...meta, root_path: SANDBOX_CHECKOUT }),
    );
  }

  private async run(
    command: string,
    args: string[],
    signal: AbortSignal,
  ): Promise<void> {
    signal.throwIfAborted();
    await waitForCommand(
      this.spawnProcess(command, args, {
        signal,
        killSignal: "SIGKILL",
        stdio: "ignore",
      }),
      `${command} ${args[0]}`,
    );
  }

  private async archive(
    sourceRoot: string,
    revision: string,
    checkoutDir: string,
    signal: AbortSignal,
  ): Promise<void> {
    signal.throwIfAborted();
    const producer = this.spawnProcess(
      "git",
      [
        "-C",
        sourceRoot,
        "archive",
        "--format=tar",
        "--end-of-options",
        revision,
      ],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
    // GNU tar can close stdin at the end markers before Git finishes writing
    // padding. Read the Git-generated archive through EOF.
    const consumer = this.spawnProcess(
      "tar",
      ["-x", "--ignore-zeros"],
      // Avoid platform-specific -C path parsing in MSYS GNU tar and bsdtar.
      { cwd: checkoutDir, stdio: ["pipe", "ignore", "ignore"] },
    );
    const jobs = [
      waitForCommand(producer, "git archive"),
      waitForCommand(consumer, "tar extraction"),
      pipeline(producer.stdout!, consumer.stdin!, { signal }),
    ];
    try {
      await Promise.all(jobs);
    } catch (error) {
      producer.kill("SIGKILL");
      consumer.kill("SIGKILL");
      await Promise.allSettled(jobs);
      throw error;
    }
  }

  private lease(snapshot: string, shared?: SearchSnapshotLease): () => Promise<void> {
    this.leases.set(snapshot, (this.leases.get(snapshot) ?? 0) + 1);
    let released = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let reported = false;
    const renew = async (): Promise<void> => {
      if (released || !shared) return;
      try {
        if (!await shared.renew()) {
          this.log({ level: "warn", msg: "tgrep snapshot lease expired" });
          return;
        }
        reported = false;
      } catch {
        if (!reported) this.log({ level: "warn", msg: "tgrep snapshot lease could not be renewed" });
        reported = true;
      }
      if (!released) scheduleRenewal();
    };
    const scheduleRenewal = () => {
      timer = setTimeout(() => { void renew(); }, RENEW_SNAPSHOT_LEASE_MS);
      timer.unref();
    };
    if (shared) scheduleRenewal();
    return async () => {
      if (released) return;
      released = true;
      clearTimeout(timer);
      const count = this.leases.get(snapshot) ?? 1;
      if (count === 1) this.leases.delete(snapshot);
      else this.leases.set(snapshot, count - 1);
      await shared?.release().catch(() => {
        this.log({ level: "warn", msg: "tgrep snapshot lease could not be released" });
      });
    };
  }

  private activeLeases(): number {
    return [...this.leases.values()].reduce((sum, count) => sum + count, 0);
  }

  prometheus(): string {
    return this.metrics.prometheus(this.activeLeases());
  }

  metricSeries() {
    return this.metrics.series(this.activeLeases());
  }

  statistics() {
    return this.metrics.snapshot(this.activeLeases());
  }

  async sweepAndMeasure(workspacesRoot: string): Promise<void> {
    const roots = new Set<string>();
    await this.sweep(roots);
    await this.sweepWorkspacesRoot(workspacesRoot, roots);
    const observed = new Map<string, TgrepCacheFootprint>();
    try {
      const footprint = await this.measureCacheRoots(roots, SNAPSHOT_PREFIX, READY_FILE, undefined, undefined,
        this.observeCapacity ? (root, sample) => { observed.set(root, sample); } : undefined);
      this.metrics.inventory(footprint, this.now());
      if (footprint.incomplete) {
        this.metrics.inventoryError();
        this.log({ level: "warn", msg: "tgrep cache inventory incomplete", readySnapshots: footprint.readySnapshots });
      }
    } catch (error) {
      this.metrics.inventoryError();
      this.log({ level: "warn", msg: "tgrep cache inventory failed", error: error instanceof Error ? error.message : String(error) });
    }
    for (const [root, sample] of observed) {
      try {
        const identity = await readCacheIdentity(root);
        if (identity) await this.observeCapacity?.({ ...sample, id: identity.id, workspace: identity.workspace });
      } catch {
        this.log({ level: "warn", msg: "tgrep cache inventory could not be stored" });
      }
    }
  }

  async sweep(roots?: Set<string>): Promise<void> {
    if (this.config.dataDir === undefined) return;
    for (const name of await directories(this.config.dataDir)) {
      const path = join(this.config.dataDir, name);
      roots?.add(path);
      await this.sweepCacheRoot(path);
    }
  }

  async sweepWorkspacesRoot(workspacesRoot: string, roots?: Set<string>): Promise<void> {
    for (const name of await directories(workspacesRoot)) {
      const path = join(workspacesRoot, name);
      if (name === TGREP_CACHE_DIR_NAME) {
        roots?.add(path);
        await this.sweepCacheRoot(path);
      }
      else if (
        ![
          "source",
          "agent",
          "runs",
          "tmp",
          "context-repos",
          "templates",
          ".metadata",
        ].includes(name)
      )
        await this.sweepWorkspacesRoot(path, roots);
    }
  }

  private async sweepCacheRoot(cacheRoot: string): Promise<void> {
    await this.serialize(cacheRoot, async () => {
      const cacheIdentity = this.snapshotLeases ? await readCacheIdentity(cacheRoot) : undefined;
      const snapshots: { path: string; lastUsed: number; identity?: string }[] =
        [];
      for (const name of await directories(cacheRoot)) {
        if (name.startsWith(RETIRED_PREFIX)) {
          await rm(join(cacheRoot, name), { recursive: true, force: true });
          continue;
        }
        if (!name.startsWith(SNAPSHOT_PREFIX)) continue;
        const path = join(cacheRoot, name);
        const readyPath = join(path, READY_FILE);
        const [ready, meta] = await Promise.all([
          stat(readyPath).catch(() => undefined),
          readJson(readyPath) as Promise<SnapshotMeta | undefined>,
        ]);
        const lastUsed = ready ?? (await stat(path).catch(() => undefined));
        if (lastUsed)
          snapshots.push({
            path,
            lastUsed: lastUsed.mtimeMs,
            ...(typeof meta?.identity === "string"
              ? { identity: meta.identity }
              : {}),
          });
      }
      const retained = new Set<string>();
      for (const snapshot of snapshots.sort(
        (a, b) => b.lastUsed - a.lastUsed,
      )) {
        const superseded =
          snapshot.identity !== undefined && retained.has(snapshot.identity);
        if (snapshot.identity !== undefined) retained.add(snapshot.identity);
        if (
          !this.leases.has(snapshot.path) &&
          (superseded ||
            this.now() - snapshot.lastUsed >= this.config.cleanupAfterMs)
        ) {
          if (this.snapshotLeases) {
            if (!cacheIdentity) continue;
            const retired = join(cacheRoot, `${RETIRED_PREFIX}${randomUUID()}`);
            const moved = await this.snapshotLeases.retire({ root: cacheIdentity.id, snapshot: basename(snapshot.path) }, () => {
              const ready = statSync(join(snapshot.path, READY_FILE), { throwIfNoEntry: false });
              const lastUsed = ready ?? statSync(snapshot.path, { throwIfNoEntry: false });
              if (!lastUsed) return false;
              const staleAfter = ready ? this.config.cleanupAfterMs : Math.max(this.config.buildTimeoutMs, this.config.cleanupAfterMs);
              if (!superseded && this.now() - lastUsed.mtimeMs < staleAfter) return false;
              try {
                renameSync(snapshot.path, retired);
                return true;
              } catch (error) {
                if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
                throw error;
              }
            });
            if (moved) await rm(retired, { recursive: true, force: true });
          } else {
            await rm(snapshot.path, { recursive: true, force: true });
          }
        }
      }
      // Retire the old daemon-based layout after its retention period. Never
      // signal a PID from disk, which may have been reused by another process.
      const legacyFile = join(cacheRoot, "meta.json");
      const legacy = (await readJson(legacyFile)) as
        { schemaVersion?: number; lastUsedAt?: string } | undefined;
      if (
        legacy?.schemaVersion === 1 &&
        legacy.lastUsedAt &&
        this.now() - Date.parse(legacy.lastUsedAt) >= this.config.cleanupAfterMs
      ) {
        await rm(join(cacheRoot, "checkout"), { recursive: true, force: true });
        await rm(join(cacheRoot, "index"), { recursive: true, force: true });
        await rm(legacyFile, { force: true });
      }
    });
  }

  private async serialize<T>(
    cacheRoot: string,
    task: () => Promise<T>,
  ): Promise<T> {
    const previous = this.locks.get(cacheRoot) ?? Promise.resolve();
    const next = previous.then(task, task);
    this.locks.set(cacheRoot, next);
    try {
      return await next;
    } finally {
      if (this.locks.get(cacheRoot) === next) this.locks.delete(cacheRoot);
    }
  }
}

export function tgrepSearchPaths(
  handle: TgrepSearchHandle,
  container: boolean,
) {
  return container
    ? { checkoutDir: SANDBOX_CHECKOUT, indexDir: SANDBOX_INDEX }
    : { checkoutDir: handle.checkoutDir, indexDir: handle.indexDir };
}

/** Advertise only the search surfaces usable by this review route. */
export function buildTgrepGuidance(
  handle: TgrepSearchHandle | undefined,
  route: "builtin" | "host-tools" | "native" | "container",
): string {
  if (route === "builtin") {
    return "Use aicr.search_code when available to locate related source. Verify indexed excerpts against the fixed revision with aicr.fetch_more_context. If indexed search is unavailable, request specific paths directly.";
  }
  if (
    handle?.state !== "ready" ||
    (route === "container" && handle.sandboxIndexDir === undefined)
  ) {
    return "Indexed search is unavailable for this run. Use read-only search on materialized files if you have shell access, or request specific paths with aicr.fetch_more_context.";
  }
  const { checkoutDir, indexDir } = tgrepSearchPaths(
    handle,
    route === "container",
  );
  return [
    "Indexed search is available for this Git revision. Use aicr.search_code to locate related source. Its results are excerpts, so read the relevant current source before reporting.",
    ...(route === "host-tools"
      ? [
          "Submit aicr.search_code as a JSON tool call and wait for its results in the next pass.",
        ]
      : [
          `Read-only Git snapshot at ${JSON.stringify(checkoutDir)}. If tgrep is installed in this sandbox, use tgrep --hidden --index-path ${JSON.stringify(indexDir)} -- "<pattern>" ${JSON.stringify(checkoutDir)}.`,
          "If the sandbox cannot execute indexed search, submit aicr.search_code using the JSON tool-call format and wait for the host result in the next pass.",
        ]),
  ].join("\n");
}

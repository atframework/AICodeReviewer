import { lstat, opendir, readdir } from "node:fs/promises";
import { basename, dirname, join, parse, resolve } from "node:path";
import { setImmediate as yieldToIo } from "node:timers/promises";

import { digestStructured, type Call } from "@aicr/plugin-sdk";
import type { WorkspaceFootprint } from "@aicr/plugin-sdk/browser";
import type { ConfigStore, StateStore } from "@aicr/plugin-sdk/contracts/storage";
import type { FilesystemBlobStoreHandle } from "@aicr/plugin-storage-filesystem";
import type { PluginPlatformConfig } from "@aicr/runtime";

type Category = keyof WorkspaceFootprint["bytes"];
type Snapshot = { byWorkspace: Map<string, WorkspaceFootprint>; shared: number; at: number };
interface Options {
  dataDir: string;
  configDir: string;
  configPath?: string;
  scopeUsage: FilesystemBlobStoreHandle["scopeUsage"];
  accounting?: { stateStore: StateStore; configStore: ConfigStore; systemCall: () => Call };
  now: () => number;
}

function emptyFootprint(at: number): WorkspaceFootprint {
  return { at, total: 0, partial: false, bytes: {
    repository: 0, knowledge: 0, config: 0, improvement: 0, artifacts: 0, replay: 0, logs: 0, cache: 0, other: 0,
  } };
}

function directoryCategory(name: string): Category {
  switch (name) {
    case "source": case "repositories": return "repository";
    case "wiki": case "knowledge": case "indexes": return "knowledge";
    case "agent": case "config": case "config.yaml": case "config-history": return "config";
    case "reports": case "agent-improvement": case "evaluations": return "improvement";
    case "runs": case "artifacts": return "artifacts";
    case "timeline": case "replay": return "replay";
    case "logs": return "logs";
    case "tmp": case "cache": return "cache";
    default: return "other";
  }
}

async function measureState({ stateStore, configStore, systemCall }: NonNullable<Options["accounting"]>,
  workspaces: Map<string, WorkspaceFootprint>, signal: AbortSignal) {
  if (!stateStore.scanSizes) return;
  for (const item of workspaces.values()) item.logical = { knowledge: 0, improvement: 0, config: 0 };
  // These logical bytes are already inside the shared database. Never add
  // them to file totals or assign a shared/encrypted layer to its publisher.
  const collections = {
    knowledge: ["wiki_entry_latest", "wiki_entry_history", "knowledge_audit_cycle", "review_knowledge_delta"],
    improvement: ["chain_evaluation", "review_evaluation_daily", "review_evaluation_skill_samples", "admin_issue_cards"],
  };
  for (const kind of ["knowledge", "improvement"] as const) {
    for (const collection of collections[kind]) {
      let cursor: string | undefined;
      const limit = collection === "knowledge_audit_cycle" ? 4 : 200;
      do {
        signal.throwIfAborted();
        const rows = await stateStore.scanSizes({ collection, limit, ...(cursor && { cursor }) }, systemCall());
        for (const { workspace, key, bytes } of rows) {
          const owner = workspace ?? (/^(wiki_entry_|review_evaluation_)/u.test(collection) ? key.split(":")[0] : undefined);
          const item = owner && workspaces.get(owner);
          if (item) item.logical![kind] += bytes;
        }
        cursor = rows.length === limit ? rows.at(-1)?.key : undefined;
        await yieldToIo();
      } while (cursor);
    }
  }
  let cursor: string | undefined;
  do {
    signal.throwIfAborted();
    const page = await configStore.history(cursor, systemCall());
    for (const snapshot of page.items) {
      const layers = snapshot.payload["layers"] as { workspaces?: Record<string, unknown> } | undefined;
      for (const [workspace, value] of Object.entries(layers?.workspaces ?? {})) {
        const item = workspaces.get(workspace);
        if (item) item.logical!.config += Buffer.byteLength(JSON.stringify(value));
      }
    }
    cursor = page.next;
    await yieldToIo();
  } while (cursor);
}

// Only host-configured repository roots and the service's own directories are
// eligible. No browser-supplied path, symlink target or file content is read.
export async function measureWorkspaceFiles(options: Options, config: PluginPlatformConfig, signal: AbortSignal): Promise<Snapshot> {
  const at = options.now();
  const byWorkspace = new Map<string, WorkspaceFootprint>();
  const snapshot = { byWorkspace, shared: 0, at };
  const roots = new Map<string, { owner: string | undefined; category: Category; required: boolean }>();
  type Repo = { id: string; bytes: number };
  const projectRoots = new Map<string, Repo | undefined>();
  const hardlinks = new Map<string, { owner?: string; category: Category; repo?: Repo; size: number }>();
  async function checkParents(path: string) {
    const parent = dirname(path);
    if (parent === path) return;
    await checkParents(parent);
    if ((await lstat(parent)).isSymbolicLink()) throw new Error("symbolic_link");
  }
  const add = (path: string, category: Category, owner?: string, required = false) => {
    const key = resolve(path);
    if (key === parse(key).root) {
      if (owner) byWorkspace.get(owner)!.partial = true;
      return;
    }
    const prior = roots.get(key);
    roots.set(key, { owner: prior && prior.owner !== owner ? undefined : owner, category, required: prior?.required || required });
  };
  const { dataDir, configDir } = options;
  // The deployed container has separate mounts for logs and workspaces,
  // including legacy P4/SVN copies without a local Git binding.
  const mounted = resolve(dataDir) === "/app/data" && resolve(configDir) === "/app";
  if (mounted) add("/app/logs", "logs");
  const cacheDir = join(dataDir, "search", "tgrep");
  const cacheOwners = new Map<string, string | undefined>();
  for (const [workspace, settings] of Object.entries(config.plugin_platform.workspaces)) {
    const item = emptyFootprint(at);
    byWorkspace.set(workspace, item);
    add(join(dataDir, "codegraph", digestStructured(workspace).slice(0, 40)), "knowledge", workspace);
    const tag = workspace.replace(/[^A-Za-z0-9_-]+/gu, "_").slice(0, 80);
    cacheOwners.set(tag, cacheOwners.has(tag) ? undefined : workspace);
    const homes = new Set<string>();
    if (mounted && /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/u.test(workspace)) homes.add(join("/app/workspaces", workspace));
    for (const [id, configured] of Object.entries(settings.git_repositories ?? {})) {
      const root = resolve(configDir, configured);
      add(root, "repository", workspace, true);
      projectRoots.set(root, projectRoots.has(root) ? undefined : { id, bytes: 0 });
      const home = dirname(dirname(root));
      if (basename(dirname(root)) === "source" && basename(home) === workspace) homes.add(home);
    }
    for (const home of homes) {
      try {
        await checkParents(home);
        const stat = await lstat(home);
        if (stat.isSymbolicLink()) { item.partial = true; continue; }
        for (const name of await readdir(home)) {
          add(join(home, name), directoryCategory(name), workspace);
        }
      } catch (err) { if ((err as NodeJS.ErrnoException).code !== "ENOENT") item.partial = true; }
    }
  }
  try {
    await checkParents(join(cacheDir, "entry"));
    for (const dir of await readdir(cacheDir)) add(join(cacheDir, dir), "cache", cacheOwners.get(dir.replace(/-[a-f0-9]{16}$/u, "")));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") for (const item of byWorkspace.values()) item.partial = true;
  }
  for (const name of ["platform.sqlite", "platform.sqlite-wal", "platform.sqlite-shm", "logs", "trees", "agent-improvement", "review-long-tasks"]) {
    add(join(dataDir, name), directoryCategory(name));
  }
  if (options.configPath) add(options.configPath, "config");
  function credit(owner: string | undefined, category: Category, size: number, repo?: Repo) {
    const item = owner && byWorkspace.get(owner);
    if (item) {
      item.bytes[category] += size;
      item.total += size;
      if (repo) repo.bytes += size;
    } else snapshot.shared += size;
  }
  async function visit(path: string, root: string, category: Category, owner: string | undefined, required: boolean) {
    if (path !== root && roots.has(path)) return;
    signal.throwIfAborted();
    try {
      if (path === root) await checkParents(path);
      const stat = await lstat(path, { bigint: true });
      if (stat.isSymbolicLink()) {
        if (owner && path === root) byWorkspace.get(owner)!.partial = true;
      } else if (stat.isDirectory()) {
        const repo = projectRoots.get(root);
        if (path === root && repo && owner) (byWorkspace.get(owner)!.repositories ??= []).push(repo);
        for await (const entry of await opendir(path)) {
          if (!entry.isSymbolicLink()) await visit(join(path, entry.name), root, category, owner, true);
        }
      } else if (stat.isFile()) {
        const repo = projectRoots.get(root);
        const size = Number(stat.size);
        if (stat.nlink > 1n) {
          const id = stat.dev + ":" + stat.ino;
          const previous = hardlinks.get(id);
          if (previous) {
            if (previous.owner && previous.owner !== owner) {
              credit(previous.owner, previous.category, -previous.size, previous.repo);
              credit(undefined, category, previous.size);
              delete previous.owner;
            } else if (previous.repo && previous.repo !== repo && previous.owner) {
              previous.repo.bytes -= previous.size;
              delete previous.repo;
            }
            return;
          }
          hardlinks.set(id, { ...(owner && { owner }), category, ...(repo && { repo }), size });
        }
        credit(owner, category, size, repo);
      }
    } catch (err) {
      signal.throwIfAborted();
      if (owner && (required || (err as NodeJS.ErrnoException).code !== "ENOENT")) byWorkspace.get(owner)!.partial = true;
    }
  }
  for (const [path, root] of roots) await visit(path, path, root.category, root.owner, root.required);
  const objects = options.scopeUsage();
  if (!objects || objects.partial) for (const item of byWorkspace.values()) item.partial = true;
  for (const [scope, size] of objects?.bytes ?? []) {
    const parts = /^(timeline|resources|workspace):([^:/]+)(?:[:/]|$)/u.exec(scope);
    let owner = parts?.[2];
    if (owner && parts?.[1] === "resources") {
      try { owner = decodeURIComponent(owner); } catch { owner = undefined; }
    }
    credit(owner, parts?.[1] === "timeline" ? "replay" : "artifacts", size);
  }
  if (options.accounting) {
    try { await measureState(options.accounting, byWorkspace, signal); }
    catch {
      signal.throwIfAborted();
      for (const item of byWorkspace.values()) item.partial = true;
    }
  }
  return snapshot;
}

export function workspaceStorage(options: Options) {
  let sample: Snapshot | undefined;
  let current: PluginPlatformConfig | undefined;
  let pending: Promise<void> | undefined;
  const controller = new AbortController();
  return {
    read(config: PluginPlatformConfig) {
      if (current !== config) { current = config; sample = undefined; }
      if (!pending && (!sample || options.now() - sample.at >= 900_000 || (sample.at < (options.scopeUsage()?.at ?? 0)))) {
        pending = measureWorkspaceFiles(options, config, controller.signal).then((next) => {
          if (current !== config) return;
          for (const [id, item] of next.byWorkspace) {
            const previous = sample?.byWorkspace.get(id);
            if (previous) item.previous = previous.total;
            // At most one point per hour for the last month, held in memory.
            const recent = (previous?.history ?? []).filter((point) => point.at > next.at - 30 * 86_400_000);
            if (Math.floor((recent.at(-1)?.at ?? -1) / 3_600_000) === Math.floor(next.at / 3_600_000)) recent.pop();
            item.history = [...recent, { at: next.at, bytes: item.total }];
          }
          sample = next;
        }).catch(() => {
          if (!controller.signal.aborted) console.error("workspace_storage_measurement_failed");
        }).finally(() => { pending = undefined; });
      }
      return { sample, measuring: Boolean(pending) };
    },
    async stop() { controller.abort(); await pending; },
  };
}

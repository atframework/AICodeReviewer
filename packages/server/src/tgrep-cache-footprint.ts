import { lstat, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { cacheIdentityDirectory } from "./tgrep-cache-identity.js";
import { regularJson, snapshotInvalidMarker } from "./tgrep-index-seal.js";

export type TgrepCacheComponent = "checkout" | "index" | "residual";

export interface TgrepCacheFootprint {
  readonly bytes: Readonly<Record<TgrepCacheComponent, bigint>>;
  readonly readySnapshots: number;
  readonly expiredSnapshots?: number;
  readonly incomplete: boolean;
}

class TgrepInventoryLimit extends Error {}

export async function measureTgrepCacheRoots(
  cacheRoots: Iterable<string>,
  snapshotPrefix: string,
  readyMarker: string,
  signal: AbortSignal = AbortSignal.timeout(10_000),
  entryLimit = 100_000,
  observeRoot?: (root: string, footprint: TgrepCacheFootprint) => void,
  expiry?: { now: number; ttlMs: number },
): Promise<TgrepCacheFootprint> {
  const bytes: Record<TgrepCacheComponent, bigint> = { checkout: 0n, index: 0n, residual: 0n };
  const identities = new Set<string>();
  const rootsSeen = new Set<string>();
  let visited = 0;
  let readySnapshots = 0;
  let expired = 0, unknownAge = 0;
  const status = async (path: string) => {
    signal.throwIfAborted();
    if (++visited > entryLimit) throw new TgrepInventoryLimit();
    try { return await lstat(path, { bigint: true }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  };
  const walk = async (path: string, component: TgrepCacheComponent): Promise<void> => {
    const entry = await status(path);
    if (entry?.isDirectory()) {
      const entries = await readdir(path).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return [];
      });
      for (const name of entries.sort()) await walk(join(path, name), component);
    } else if (entry?.isFile()) {
      if (entry.nlink > 1n && entry.ino === 0n) throw new Error("tgrep cache inventory cannot identify linked files");
      if (entry.ino !== 0n) {
        const identity = `${entry.dev}:${entry.ino}`;
        if (identities.has(identity)) return;
        identities.add(identity);
      }
      bytes[component] += entry.size;
    }
  };
  try {
    for (const cacheRoot of [...new Set(Array.from(cacheRoots, root => resolve(root)))].sort()) {
      const directory = await status(cacheRoot);
      if (!directory?.isDirectory()) continue;
      const identity = directory.ino === 0n ? cacheRoot : `${directory.dev}:${directory.ino}`;
      if (rootsSeen.has(identity)) continue;
      rootsSeen.add(identity);
      const baseline = { ...bytes };
      const readyAtStart = readySnapshots;
      const expiredAtStart = expired, unknownAtStart = unknownAge;
      let completed = false;
      try {
        for (const name of (await readdir(cacheRoot)).sort()) {
          if (name === cacheIdentityDirectory) continue;
          const path = join(cacheRoot, name);
          if (!name.startsWith(snapshotPrefix) || !(await status(path))?.isDirectory() ||
              !(await status(join(path, readyMarker)))?.isFile() || await status(join(path, snapshotInvalidMarker))) {
            await walk(path, "residual");
            continue;
          }
          readySnapshots++;
          if (expiry) {
            const meta = await regularJson(join(path, readyMarker), 8192).catch(() => null) as { builtAt?: number } | null;
            if (!Number.isFinite(meta?.builtAt)) unknownAge++;
            else if (expiry.now - meta!.builtAt! >= expiry.ttlMs) expired++;
          }
          for (const child of (await readdir(path)).sort()) {
            await walk(join(path, child), child === "checkout" ? "checkout" : "index");
          }
        }
        signal.throwIfAborted();
        completed = true;
      } finally {
        observeRoot?.(cacheRoot, { bytes: { checkout: bytes.checkout - baseline.checkout, index: bytes.index - baseline.index,
          residual: bytes.residual - baseline.residual }, readySnapshots: readySnapshots - readyAtStart,
          ...(expiry && completed && unknownAge === unknownAtStart ? { expiredSnapshots: expired - expiredAtStart } : {}), incomplete: !completed });
      }
    }
    signal.throwIfAborted();
    return { bytes, readySnapshots, ...(expiry && !unknownAge ? { expiredSnapshots: expired } : {}), incomplete: false };
  } catch (error) {
    if (error instanceof TgrepInventoryLimit || (signal.aborted && error === signal.reason)) {
      return { bytes, readySnapshots, incomplete: true };
    }
    throw error;
  }
}

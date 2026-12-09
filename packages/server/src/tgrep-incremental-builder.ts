import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, lstat, mkdir, open, readFile, readdir, rename, rm, rmdir, statfs, unlink, utimes } from "node:fs/promises";
import { join } from "node:path";
import { copyOrdinaryIndex, fileHash, publishJson, regularJson, TgrepIndexVerifier, type IndexSeal } from "./tgrep-index-seal.js";
import { PINNED_TGREP_VERSION } from "./tgrep-reconcile-runner.js";

export const builderDirectory = ".aicr-tgrep-builder-v1";
const lockFile = ".aicr-tgrep-builder.lock";
const maxEntries = 100_000;
const maxSourceBytes = 512 * 1024 * 1024;
const maxIndexBytes = 1024 * 1024 * 1024;
const inventoryHashConcurrency = 4;
const localFilesystems = new Set([0xef53, 0x58465342, 0x9123683e, 0x794c7630, 0x01021994]);
type FileHandle = Awaited<ReturnType<typeof open>>;
type Release = () => Promise<void>;
type Lock = { readonly release: Release; readonly fd?: number };

export interface TgrepIncrementalHost {
  lock(cacheRoot: string, signal: AbortSignal): Promise<Lock | undefined>;
  probe(lock: Lock, signal: AbortSignal): Promise<boolean>;
  update(mode: "seed" | "reconcile", checkout: string, index: string, lock: Lock, signal: AbortSignal, budgetMs: number): Promise<void>;
}

function exit(command: string, args: string[], signal: AbortSignal, inherited: FileHandle["fd"] | undefined): Promise<number | null> {
  signal.throwIfAborted();
  return new Promise(resolve => {
    const child = spawn(command, args, {
      signal, killSignal: "SIGKILL", stdio: ["ignore", "ignore", "ignore", inherited ?? "ignore"],
      env: { PATH: process.env.PATH, LANG: "C", LC_ALL: "C", TZ: "UTC" },
    });
    child.once("error", () => { /* The close event also follows failed startup. */ });
    child.once("close", resolve);
  });
}

async function isolate(args: string[], fd: number | undefined, signal: AbortSignal, paths?: { checkout: string; index: string }) {
  // Load the installed, standalone runner before entering Landlock. The child
  // can start without access to the app tree or to its configuration.
  const runner = await readFile(new URL("./tgrep-reconcile-runner.js", import.meta.url), "utf8");
  const runtimePaths = (await Promise.all(["/usr", "/lib", "/lib64", "/proc"].map(async path =>
    await lstat(path).then(() => path, () => undefined)))).filter(path => path !== undefined);
  const allow = (access: string, path: string) => ["--landlock-rule", `path-beneath:${access}:${path}`];
  const rules = [
    ...runtimePaths.flatMap(path => allow("read-dir,read-file,execute", path)),
    ...allow("read-file,execute", process.execPath),
    ...allow("read-file,write-file", "/dev/null"),
    ...allow("read-file", "/dev/urandom"),
    ...(paths ? [...allow("read-dir,read-file", paths.checkout),
      ...allow("read-dir,read-file,write-file,remove-dir,remove-file,make-dir,make-reg,refer,truncate", paths.index)] : []),
  ];
  return exit("unshare", ["--user", "--map-root-user", "--net", "--pid", "--fork", "--kill-child",
    "--mount-proc", "sh", "-ec",
    'ip link set lo up && exec setpriv --no-new-privs --bounding-set=-all --inh-caps=-all --ambient-caps=-all "$@"',
    "aicr-tgrep", "--landlock-access", "fs", ...rules, process.execPath, "--openssl-config=/dev/null",
    "--input-type=module", "--eval", runner, "--", "aicr-tgrep-builder", ...args], signal, fd);
}

export const linuxIncrementalHost: TgrepIncrementalHost = {
  async lock(cacheRoot, signal) {
    if (process.platform !== "linux" || !localFilesystems.has((await statfs(cacheRoot)).type >>> 0)) return undefined;
    const handle = await open(join(cacheRoot, lockFile), constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
    try {
      if (!(await handle.stat()).isFile() || await exit("flock", ["-n", "3"], signal, handle.fd) !== 0) {
        await handle.close();
        return undefined;
      }
      return { fd: handle.fd, release: () => handle.close() };
    } catch (error) {
      await handle.close();
      throw error;
    }
  },
  async probe(lock, signal) {
    return await isolate(["probe"], lock.fd, AbortSignal.any([signal, AbortSignal.timeout(4000)])) === 0;
  },
  async update(mode, checkout, index, lock, signal, budgetMs) {
    // The wrapper and its PID namespace retain the same open flock descriptor.
    // The inner deadline also stops the writer if its AICR parent disappears.
    if (await isolate([mode, checkout, index, String(budgetMs)], lock.fd, signal, { checkout, index }) !== 0)
      throw new Error("isolated tgrep build did not complete");
  },
};

interface ArchiveFile {
  readonly hash: string;
  readonly mode: number;
  readonly mtime: number;
  readonly ctime: number;
  readonly ino: bigint;
  readonly size: number;
}
interface ArchiveTree {
  readonly files: Map<string, ArchiveFile>;
  readonly dirs: Set<string>;
  readonly digest: string;
}

class UnsupportedTree extends Error {}

async function inventory(root: string, signal: AbortSignal, expected?: { readonly tree: ArchiveTree; readonly checkMetadata: boolean }): Promise<ArchiveTree> {
  const files = new Map<string, ArchiveFile>();
  const dirs = new Set<string>();
  const hashes = createHash("sha256");
  const entries: ({ readonly kind: "dir"; readonly path: string } | {
    readonly kind: "file"; readonly path: string; readonly absolute: string; readonly mode: number; readonly expectedHash?: string;
    readonly stat: { readonly mtimeMs: number | bigint; readonly ctimeMs: number | bigint; readonly ino: bigint; readonly size: bigint };
  })[] = [];
  let count = 0;
  let bytes = 0;
  async function walk(relative: string): Promise<void> {
    if (!(await lstat(join(root, relative))).isDirectory()) throw new UnsupportedTree();
    const names = (await readdir(join(root, relative))).sort();
    const folded = new Set<string>();
    for (const name of names) {
      signal.throwIfAborted();
      const key = name.toLowerCase();
      if (++count > maxEntries || folded.has(key) || name.includes("\\") || name.includes("\ufffd")) throw new UnsupportedTree();
      folded.add(key);
      const path = join(relative, name);
      const absolute = join(root, path);
      const entry = await lstat(absolute, { bigint: true });
      if (entry.isDirectory()) {
        dirs.add(path);
        entries.push({ kind: "dir", path });
        await walk(path);
        continue;
      }
      if (!entry.isFile() || entry.nlink !== 1n) throw new UnsupportedTree();
      bytes += Number(entry.size);
      if (bytes > maxSourceBytes) throw new UnsupportedTree();
      const mode = Number(entry.mode & 0o111n);
      const cached = expected?.tree.files.get(path);
      if (expected?.checkMetadata && (!cached || cached.mode !== mode || cached.mtime !== Number(entry.mtimeMs) ||
        cached.ctime !== Number(entry.ctimeMs) || cached.ino !== entry.ino || cached.size !== Number(entry.size))) {
        throw new UnsupportedTree();
      }
      entries.push({ kind: "file", path, absolute, mode, stat: entry, ...(cached ? { expectedHash: cached.hash } : {}) });
    }
  }
  await walk("");
  // Hash a small bounded batch in parallel, then append results in the original
  // deterministic tree order. The digest and validation semantics are unchanged.
  for (let offset = 0; offset < entries.length; offset += inventoryHashConcurrency) {
    const batch = entries.slice(offset, offset + inventoryHashConcurrency);
    const batchHashes = await Promise.all(batch.map(entry => entry.kind === "file" && entry.expectedHash === undefined
      ? fileHash(entry.absolute, signal) : Promise.resolve(entry.kind === "file" ? entry.expectedHash ?? "" : "")));
    for (const [index, entry] of batch.entries()) {
      if (entry.kind === "dir") {
        hashes.update(JSON.stringify([entry.path, "dir"]));
        continue;
      }
      const hash = batchHashes[index]!;
      files.set(entry.path, { hash, mode: entry.mode, mtime: Number(entry.stat.mtimeMs), ctime: Number(entry.stat.ctimeMs),
        ino: entry.stat.ino, size: Number(entry.stat.size) });
      hashes.update(JSON.stringify([entry.path, entry.mode, hash]));
    }
  }
  if (expected && (files.size !== expected.tree.files.size || dirs.size !== expected.tree.dirs.size)) throw new UnsupportedTree();
  const digest = hashes.digest("hex");
  if (expected && digest !== expected.tree.digest) throw new UnsupportedTree();
  return { files, dirs, digest };
}

async function copyChanges(
  source: string,
  target: string,
  temporary: string,
  tree: ArchiveTree,
  previous: ArchiveTree | undefined,
  signal: AbortSignal,
) {
  const changes = { added: 0, modified: 0, removed: 0, unchanged: 0 };
  for (const path of previous?.files.keys() ?? []) {
    signal.throwIfAborted();
    if (tree.files.has(path)) continue;
    await unlink(join(target, path));
    changes.removed++;
  }
  for (const path of Array.from(previous?.dirs ?? []).reverse()) {
    signal.throwIfAborted();
    if (!tree.dirs.has(path)) await rmdir(join(target, path));
  }
  for (const path of tree.dirs) {
    signal.throwIfAborted();
    if (!previous?.dirs.has(path)) await mkdir(join(target, path));
  }
  for (const [path, file] of tree.files) {
    signal.throwIfAborted();
    const old = previous?.files.get(path);
    if (old && old.hash === file.hash && old.mode === file.mode) {
      changes.unchanged++;
      continue;
    }
    await copyFile(join(source, path), temporary, constants.COPYFILE_EXCL);
    // A different inode and timestamp preserve the evidence used by stale refresh,
    // including same-length replacements from Git archives with the same timestamp.
    if (old) await utimes(temporary, new Date(), new Date(Math.max(Date.now(), old.mtime + 2000)));
    const replaced = join(target, path);
    await rename(temporary, replaced);
    if (old && (await lstat(replaced, { bigint: true })).ino === old.ino) throw new UnsupportedTree();
    if (old) changes.modified++;
    else changes.added++;
  }
  return changes;
}

interface BuilderRecord {
  readonly scope: string;
  readonly tree: string;
  readonly index: IndexSeal;
  readonly verifiedAt: number;
}
export type IncrementalResult = "incremental" | "seeded" | "unsupported" | "unavailable";

export class TgrepIncrementalBuilder {
  private readonly verifier = new TgrepIndexVerifier();
  private verified?: { readonly root: string; readonly scope: string; readonly verifiedAt: number; readonly tree: ArchiveTree };

  constructor(
    private readonly host: TgrepIncrementalHost,
    private readonly now: () => number,
  ) {}

  async build(input: {
    cacheRoot: string;
    scope: string;
    revision: string;
    source: string;
    output: string;
    signal: AbortSignal;
    budgetMs: number;
    retentionMs: number;
    started: () => void;
    publish: () => Promise<void>;
    report: (changes: { added: number; modified: number; removed: number; unchanged: number }) => void;
  }): Promise<IncrementalResult> {
    const { cacheRoot, scope, source, output, signal } = input;
    const lock = await this.host.lock(cacheRoot, signal);
    if (!lock) return "unavailable";
    const root = join(cacheRoot, builderDirectory);
    const checkout = join(root, "checkout");
    const index = join(root, "index");
    const recordPath = join(root, "verified.json");
    let dirty = false;
    try {
      if (!await this.host.probe(lock, signal)) return "unavailable";
      const tree = await inventory(source, signal);
      let previous: ArchiveTree | undefined;
      if ((await lstat(root).catch(() => undefined))?.isDirectory()) {
        const record = await regularJson(recordPath, 8192).catch(() => undefined) as BuilderRecord | undefined;
        if (record?.scope === scope && record.index && this.now() - record.verifiedAt < input.retentionMs) {
          try {
            await this.verifier.inspect(index, checkout, record.index, signal);
            const cached = this.verified?.root === root && this.verified.scope === scope && this.verified.verifiedAt === record.verifiedAt
              ? this.verified : undefined;
            let candidate: ArchiveTree;
            try {
              candidate = await inventory(checkout, signal, cached ? { tree: cached.tree, checkMetadata: true } : undefined);
            } catch (error) {
              if (!cached || !(error instanceof UnsupportedTree)) throw error;
              candidate = await inventory(checkout, signal);
            }
            if (candidate.digest === record.tree) previous = candidate;
          } catch {
            signal.throwIfAborted();
          }
        }
      }
      if (previous) input.started();
      dirty = true;
      if (!previous) {
        await rm(root, { recursive: true, force: true });
        await mkdir(root, { mode: 0o700 });
        await mkdir(checkout);
        await mkdir(index);
      }
      // An interrupted write has no verified predecessor. Drop the marker before
      // any changes and leave the target revision in a private write intent.
      await rm(recordPath, { force: true });
      await publishJson(join(root, "intent.json"), { scope, revision: input.revision });
      const changes = await copyChanges(source, checkout, join(root, "replacement"), tree, previous, signal);
      const checkoutTree = await inventory(checkout, signal, { tree, checkMetadata: false });
      await this.host.update(previous ? "reconcile" : "seed", checkout, index, lock, signal, input.budgetMs);
      const names = await readdir(index);
      let size = 0;
      for (const name of names) {
        signal.throwIfAborted();
        size += (await lstat(join(index, name))).size;
        if (size > maxIndexBytes) throw new UnsupportedTree();
      }
      const seal = await this.verifier.seal(index, checkout, signal);
      await copyOrdinaryIndex(index, checkout, output, source);
      signal.throwIfAborted();
      await rm(join(root, "intent.json"));
      const verifiedAt = this.now();
      await publishJson(recordPath, { scope, tree: tree.digest, index: seal, verifiedAt } satisfies BuilderRecord);
      await input.publish();
      dirty = false;
      this.verified = { root, scope, verifiedAt, tree: checkoutTree };
      if (previous) input.report(changes);
      return previous ? "incremental" : "seeded";
    } catch (error) {
      if (dirty) {
        await rm(output, { recursive: true, force: true }).catch(() => {});
        // Keep the dirty directory until a later lock acquisition proves any
        // surviving process in the namespace has released its descriptor.
        await rm(recordPath, { force: true }).catch(() => {});
      }
      if (error instanceof UnsupportedTree && !dirty) return "unsupported";
      throw error;
    } finally {
      await lock.release();
    }
  }

  async sweep(cacheRoot: string, lastAllowed: number): Promise<void> {
    const root = join(cacheRoot, builderDirectory);
    const last = await lstat(root).catch(() => undefined);
    if (!last?.isDirectory() || last.mtimeMs > lastAllowed) return;
    const lock = await this.host.lock(cacheRoot, AbortSignal.timeout(2000));
    if (!lock) return;
    try {
      const current = await lstat(root).catch(() => undefined);
      if (!current?.isDirectory() || current.mtimeMs > lastAllowed) return;
      await rm(root, { recursive: true, force: true });
    } finally {
      await lock.release();
    }
  }
}

export async function incrementalScope(workspace: string, cacheRoot: string, sourceRoot: string, version: string): Promise<string> {
  const [cache, source] = await Promise.all([cacheRoot, sourceRoot].map(path => lstat(path, { bigint: true })));
  return createHash("sha256").update(JSON.stringify([
    workspace, sourceRoot, cache!.dev.toString(), cache!.ino.toString(), source!.dev.toString(), source!.ino.toString(),
    "git-archive:tar", "tgrep:no-ignore:hidden", version, PINNED_TGREP_VERSION, builderDirectory,
  ])).digest("hex");
}

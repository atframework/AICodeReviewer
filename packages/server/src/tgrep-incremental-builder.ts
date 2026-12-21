import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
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
  const runtimePaths = (await Promise.all(["/usr", "/lib", "/lib64"].map(async path =>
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
    // A container can forbid remounting procfs when only part of it is visible.
    // Hide it entirely in a private mount namespace. No host procfs access in Landlock.
    "--mount", "--propagation", "private", "sh", "-ec",
    'mount -t tmpfs -o ro,nosuid,nodev,noexec,size=4k,mode=000 tmpfs /proc && ip link set lo up && exec setpriv --no-new-privs --bounding-set=-all --inh-caps=-all --ambient-caps=-all "$@"',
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
  readonly mtime: bigint;
  readonly ctime: bigint;
  readonly ino: bigint;
  readonly size: number;
}
interface ArchiveTree {
  readonly files: Map<string, ArchiveFile>;
  readonly dirs: Set<string>;
  readonly digest: string;
}

class UnsupportedTree extends Error {}

function fingerprint(entry: BigIntStats, hash: string): ArchiveFile {
  return { hash, mode: Number(entry.mode & 0o111n), mtime: entry.mtimeNs, ctime: entry.ctimeNs,
    ino: entry.ino, size: Number(entry.size) };
}

async function hashSource(path: string, size: number, signal: AbortSignal) {
  if (size > 128 * 1024) return fileHash(path, signal);
  // Bound small reads even if a file grows after the directory check.
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const data = Buffer.allocUnsafe(size + 1);
    let offset = 0;
    while (offset < data.length) {
      signal.throwIfAborted();
      const { bytesRead } = await handle.read(data, offset, data.length - offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== size) throw new UnsupportedTree();
    return createHash("sha256").update(data.subarray(0, size)).digest("hex");
  } finally { await handle.close(); }
}

async function inventory(root: string, signal: AbortSignal, cached?: ArchiveTree): Promise<ArchiveTree> {
  const files = new Map<string, ArchiveFile>();
  const dirs = new Set<string>();
  const hashes = createHash("sha256");
  const entries: ({ kind: "dir"; path: string } | { kind: "file"; path: string; file: ArchiveFile })[] = [];
  let count = 0;
  let bytes = 0;
  let identical = !!cached;
  async function walk(relative: string): Promise<void> {
    signal.throwIfAborted();
    const names = (await readdir(join(root, relative))).sort();
    count += names.length;
    if (count > maxEntries) throw new UnsupportedTree();
    const folded = new Set<string>();
    const batchSize = 16;
    for (let offset = 0; offset < names.length; offset += batchSize) {
      signal.throwIfAborted();
      const paths = names.slice(offset, offset + batchSize).map(name => {
        const key = name.toLowerCase();
        if (folded.has(key) || name.includes("\\") || name.includes("\ufffd")) throw new UnsupportedTree();
        folded.add(key);
        return join(relative, name);
      });
      const stats = await Promise.all(paths.map(path => lstat(join(root, path), { bigint: true })));
      // Always consume in archive order, independent of the order of completed I/O.
      for (const [index, path] of paths.entries()) {
        const entry = stats[index]!;
        if (entry.isDirectory()) {
          dirs.add(path);
          if (!cached?.dirs.has(path)) identical = false;
          entries.push({ kind: "dir", path });
          await walk(path);
          continue;
        }
        if (!entry.isFile() || entry.nlink !== 1n) throw new UnsupportedTree();
        bytes += Number(entry.size);
        if (bytes > maxSourceBytes) throw new UnsupportedTree();
        const old = cached?.files.get(path);
        const file = fingerprint(entry, "");
        const same = old && old.ino !== 0n && old.ino === file.ino && old.size === file.size &&
          old.mode === file.mode && old.mtime === file.mtime && old.ctime === file.ctime;
        if (!same) identical = false;
        entries.push({ kind: "file", path, file: same ? old : file });
      }
    }
  }
  if (!(await lstat(root)).isDirectory()) throw new UnsupportedTree();
  await walk("");
  if (identical && cached && count === cached.files.size + cached.dirs.size) return cached;
  for (let offset = 0; offset < entries.length; offset += inventoryHashConcurrency) {
    signal.throwIfAborted();
    const batch = entries.slice(offset, offset + inventoryHashConcurrency);
    const batchHashes = await Promise.all(batch.map(entry => entry.kind === "dir" ? "" :
      entry.file.hash || hashSource(join(root, entry.path), entry.file.size, signal)));
    for (const [index, entry] of batch.entries()) {
      if (entry.kind === "dir") {
        hashes.update(JSON.stringify([entry.path, "dir"]));
        continue;
      }
      const hash = batchHashes[index]!;
      files.set(entry.path, entry.file.hash ? entry.file : { ...entry.file, hash });
      hashes.update(JSON.stringify([entry.path, entry.file.mode, hash]));
    }
  }
  return { files, dirs, digest: hashes.digest("hex") };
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
  // Under the exclusive builder lock, unchanged files retain the just-verified
  // stamps. Record each replacement once instead of walking the tree a third time.
  const files = new Map<string, ArchiveFile>();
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
      files.set(path, old);
      changes.unchanged++;
      continue;
    }
    await copyFile(join(source, path), temporary, constants.COPYFILE_EXCL);
    // A different inode and timestamp preserve the evidence used by stale refresh,
    // including same-length replacements from Git archives with the same timestamp.
    if (old) await utimes(temporary, new Date(), new Date(Math.max(Date.now(), Number(old.mtime / 1_000_000n) + 2000)));
    const replaced = join(target, path);
    await rename(temporary, replaced);
    const entry = await lstat(replaced, { bigint: true });
    const copied = fingerprint(entry, file.hash);
    if (!entry.isFile() || entry.nlink !== 1n || copied.mode !== file.mode || copied.size !== file.size ||
        (old && copied.ino === old.ino)) throw new UnsupportedTree();
    files.set(path, copied);
    if (old) changes.modified++;
    else changes.added++;
  }
  return { changes, checkoutTree: { files, dirs: tree.dirs, digest: tree.digest } };
}

interface BuilderRecord {
  readonly scope: string;
  readonly tree: string;
  readonly index: IndexSeal;
  readonly verifiedAt: number;
}
export type IncrementalResult = "incremental" | "seeded" | "unsupported" | "unavailable" | "isolation_unavailable";

export class TgrepIncrementalBuilder {
  private readonly verifier = new TgrepIndexVerifier();
  private probeAfter = 0;
  // Retain recent manifests across interleaved repositories without multiplying
  // the single-tree entry cap by the number of workspaces.
  private readonly verified = new Map<string, { scope: string; verifiedAt: number; tree: ArchiveTree }>();

  private remember(root: string, scope: string, verifiedAt: number, tree: ArchiveTree) {
    this.verified.delete(root);
    this.verified.set(root, { scope, verifiedAt, tree });
    let entries = 0;
    for (const { tree: item } of this.verified.values()) entries += item.files.size + item.dirs.size;
    for (const [path, item] of this.verified) {
      if (this.verified.size <= 8 && entries <= maxEntries) break;
      entries -= item.tree.files.size + item.tree.dirs.size;
      this.verified.delete(path);
    }
  }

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
    signal.throwIfAborted();
    if (this.now() < this.probeAfter) return "isolation_unavailable";
    const lock = await this.host.lock(cacheRoot, signal);
    if (!lock) return "unavailable";
    const root = join(cacheRoot, builderDirectory);
    const checkout = join(root, "checkout");
    const index = join(root, "index");
    const recordPath = join(root, "verified.json");
    let dirty = false;
    try {
      if (!await this.host.probe(lock, signal)) {
        signal.throwIfAborted();
        this.probeAfter = this.now() + 60_000;
        return "isolation_unavailable";
      }
      const tree = await inventory(source, signal);
      let previous: ArchiveTree | undefined;
      if ((await lstat(root).catch(() => undefined))?.isDirectory()) {
        const record = await regularJson(recordPath, 8192).catch(() => undefined) as BuilderRecord | undefined;
        if (record?.scope === scope && record.index && this.now() - record.verifiedAt < input.retentionMs) {
          try {
            await this.verifier.inspect(index, checkout, record.index, signal);
            const saved = this.verified.get(root);
            const cached = saved?.scope === scope && saved.verifiedAt === record.verifiedAt && saved.tree.digest === record.tree
              ? saved.tree : undefined;
            const candidate = await inventory(checkout, signal, cached);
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
      const { changes, checkoutTree } = await copyChanges(source, checkout, join(root, "replacement"), tree, previous, signal);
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
      this.remember(root, scope, verifiedAt, checkoutTree);
      if (previous) input.report(changes);
      return previous ? "incremental" : "seeded";
    } catch (error) {
      if (dirty) {
        this.verified.delete(root);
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
      this.verified.delete(root);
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

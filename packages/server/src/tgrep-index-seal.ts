import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, lstat, mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { join, toNamespacedPath } from "node:path";

export const postingFiles = ["files.bin", "files-extra.bin", "index.bin", "lookup.bin"] as const;
export const snapshotInvalidMarker = "invalid.json";
const indexFiles = [...postingFiles, "meta.json"] as const;
type IndexMember = typeof indexFiles[number];
export type IndexSeal = Readonly<Record<IndexMember, string>>;
export type InvalidIndex = "missing" | "malformed" | "binding" | "content";

export class InvalidTgrepIndex extends Error {
  constructor(readonly reason: InvalidIndex) { super(`Invalid tgrep index: ${reason}`); }
}

export async function regularJson(path: string, maxBytes = 16 * 1024 * 1024): Promise<unknown> {
  try {
    const status = await lstat(path);
    if (!status.isFile() || status.size > maxBytes) throw new InvalidTgrepIndex("malformed");
    return JSON.parse(await readFile(path, "utf8")) as unknown;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new InvalidTgrepIndex("missing");
    if (error instanceof SyntaxError) throw new InvalidTgrepIndex("malformed");
    throw error;
  }
}

export async function publishJson(path: string, value: unknown): Promise<void> {
  const staging = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(staging, JSON.stringify(value), { flag: "wx", mode: 0o600 });
    await rename(staging, path);
  } finally {
    await rm(staging, { force: true });
  }
}

export async function fileHash(path: string, signal?: AbortSignal): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path, { ...(signal ? { signal } : {}) })) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

export async function indexMeta(index: string, checkout: string): Promise<Record<string, unknown>> {
  if (!(await lstat(index).catch(() => undefined))?.isDirectory()) throw new InvalidTgrepIndex("missing");
  const meta = await regularJson(join(index, "meta.json")) as Record<string, unknown> | null;
  if (meta?.complete !== true || typeof meta.root_path !== "string" || meta.hidden_complete === false)
    throw new InvalidTgrepIndex("malformed");
  if (meta.root_path !== checkout && meta.root_path !== toNamespacedPath(checkout)) {
    const canonical = await realpath(checkout).catch(() => checkout);
    if (meta.root_path !== canonical && meta.root_path !== toNamespacedPath(canonical)) throw new InvalidTgrepIndex("binding");
  }
  return meta;
}

export async function copyOrdinaryIndex(source: string, sourceCheckout: string, target: string, targetCheckout: string): Promise<void> {
  const meta = await indexMeta(source, sourceCheckout);
  await mkdir(target);
  for (const name of postingFiles) await copyFile(join(source, name), join(target, name));
  await publishJson(join(target, "meta.json"), { ...meta, root_path: targetCheckout });
}

export class TgrepIndexVerifier {
  // ctime and identity detect replacement even when size and mtime were preserved.
  private readonly digests = new Map<string, { stamp: string; sha: string }>();

  async inspect(index: string, checkout: string, seal?: IndexSeal, signal?: AbortSignal): Promise<void> {
    await indexMeta(index, checkout);
    await this.readMembers(index, seal, false, signal);
  }

  async seal(index: string, checkout: string, signal?: AbortSignal): Promise<IndexSeal> {
    await indexMeta(index, checkout);
    return this.readMembers(index, undefined, true, signal);
  }

  private async readMembers(index: string, seal: IndexSeal | undefined, hash: boolean, signal?: AbortSignal): Promise<IndexSeal> {
    const members = {} as Record<IndexMember, string>;
    for (const name of indexFiles) {
      signal?.throwIfAborted();
      const path = join(index, name);
      const entry = await lstat(path, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") throw new InvalidTgrepIndex("missing");
        throw error;
      });
      if (!entry.isFile()) throw new InvalidTgrepIndex("malformed");
      if (!hash && seal === undefined) continue;
      const stamp = [entry.dev, entry.ino, entry.size, entry.mtimeNs, entry.ctimeNs].join(":");
      const cached = this.digests.get(path);
      const sha = cached?.stamp === stamp && entry.ino !== 0n ? cached.sha : await fileHash(path, signal);
      if (seal && seal[name] !== sha) throw new InvalidTgrepIndex("content");
      if (this.digests.size >= 512) this.digests.clear();
      this.digests.set(path, { stamp, sha });
      members[name] = sha;
    }
    return members;
  }
}

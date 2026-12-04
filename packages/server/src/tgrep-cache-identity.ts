import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdtemp, open, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { withTransientIoRetry } from "@aicr/core";

export const cacheIdentityDirectory = ".aicr-inventory";
const identityFilename = "root.json";
const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

interface CacheIdentity {
  readonly version: 1;
  readonly id: string;
  readonly workspace: string;
}

function validWorkspace(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && Buffer.byteLength(value) <= 512 && !/\p{Cc}/u.test(value);
}

export async function readCacheIdentity(cacheRoot: string): Promise<CacheIdentity | undefined> {
  const marker = join(cacheRoot, cacheIdentityDirectory);
  try {
    if (!(await lstat(cacheRoot)).isDirectory() || !(await lstat(marker)).isDirectory()) return undefined;
    const filename = join(marker, identityFilename);
    const identityFile = await lstat(filename, { bigint: true });
    if (!identityFile.isFile() || identityFile.size > 4096n) return undefined;
    const handle = await open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    let value: unknown;
    try {
      const opened = await handle.stat({ bigint: true });
      if (!opened.isFile() || opened.dev !== identityFile.dev || opened.ino !== identityFile.ino || opened.size > 4096n) return undefined;
      const buffer = Buffer.alloc(4097);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      if (bytesRead > 4096) return undefined;
      value = JSON.parse(buffer.toString("utf8", 0, bytesRead));
    } finally { await handle.close(); }
    if (typeof value !== "object" || value === null) return undefined;
    const data = value as Partial<CacheIdentity>;
    if (data.version !== 1 || typeof data.id !== "string" || !uuidV4.test(data.id) || !validWorkspace(data.workspace)) return undefined;
    return { version: data.version, id: data.id, workspace: data.workspace };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" || error instanceof SyntaxError) return undefined;
    throw error;
  }
}

/** A pre-populated directory can win one install without overwriting another published identity. */
export async function identifyCacheRoot(cacheRoot: string, workspace: string): Promise<CacheIdentity | undefined> {
  if (!validWorkspace(workspace) || !(await lstat(cacheRoot)).isDirectory()) return undefined;
  const present = await readCacheIdentity(cacheRoot);
  if (present) return present.workspace === workspace ? present : undefined;
  const marker = join(cacheRoot, cacheIdentityDirectory);
  try {
    await lstat(marker);
    const winner = await readCacheIdentity(cacheRoot);
    return winner?.workspace === workspace ? winner : undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const proposed: CacheIdentity = { version: 1, id: randomUUID(), workspace };
  const staging = await mkdtemp(join(cacheRoot, ".aicr-inventory-pending-"));
  try {
    await writeFile(join(staging, identityFilename), JSON.stringify(proposed), { mode: 0o600, flag: "wx" });
    return await withTransientIoRetry(async () => {
      try {
        await rename(staging, marker);
        return proposed;
      } catch (error) {
        // Windows can report both a competing install and a temporary file lock as EPERM.
        const exists = await lstat(marker).then(() => true, (failure: NodeJS.ErrnoException) => {
          if (failure.code !== "ENOENT") throw failure;
          return false;
        });
        if (!exists) throw error;
        const winner = await readCacheIdentity(cacheRoot);
        return winner?.workspace === workspace ? winner : undefined;
      }
    }, { attempts: 4, baseMs: 25, maxMs: 100, jitter: false,
      isRetryable: error => ["EBUSY", "EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "") });
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

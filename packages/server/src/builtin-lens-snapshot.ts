import { mkdir, open, realpath, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { BuiltinLensInput } from "@aicr/agents";
import type { ScopedTree } from "@aicr/vcs";

const MAX_FILES = 48;
const MAX_FILE_BYTES = 128 * 1024;
const MAX_TOTAL_BYTES = 2 * 1024 * 1024;
const SOURCE_EXTENSION = /\.(?:[cm]?[jt]sx?|py|go|rs|[ch](?:pp|xx)?|cc|cs|java|rb)$/iu;
const WINDOWS_DEVICE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu;

function sourcePath(path: string): boolean {
  return path.length <= 512 && !/[\\:"<>|?*]/u.test(path) && SOURCE_EXTENSION.test(path) &&
    path.split("/").every(segment => segment.length > 0 && !segment.startsWith(".") &&
      !/[. ]$/u.test(segment) && !WINDOWS_DEVICE.test(segment) &&
      [...segment].every(character => character.charCodeAt(0) >= 32));
}

/** Copy only text source this review materialized from its pinned Git tree. */
export async function createBuiltinLensSnapshot(
  tree: ScopedTree, changedPaths: readonly string[], revision: string, root: string, signal?: AbortSignal,
): Promise<BuiltinLensInput | undefined> {
  const changed = new Set(changedPaths);
  const sourceRoot = await realpath(tree.rootDir);
  const paths: string[] = [];
  const seen = new Set<string>();
  let bytes = 0;
  for (const path of tree.fetchedFiles) {
    signal?.throwIfAborted();
    if (paths.length >= MAX_FILES || bytes >= MAX_TOTAL_BYTES) break;
    if (!changed.has(path) || !sourcePath(path)) continue;
    const normalized = path.toLowerCase();
    if (seen.has(normalized)) continue;
    const file = join(sourceRoot, path);
    if (await realpath(file).catch(() => undefined) !== file) continue;
    const maxBytes = Math.min(MAX_FILE_BYTES, MAX_TOTAL_BYTES - bytes);
    const handle = await open(file, "r").catch(() => undefined);
    if (!handle) continue;
    let content: Buffer;
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > maxBytes) continue;
      const buffer = Buffer.alloc(maxBytes + 1);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      if (bytesRead > maxBytes || bytesRead !== stat.size) continue;
      content = buffer.subarray(0, bytesRead);
    } finally { await handle.close(); }
    if (content.includes(0)) continue;
    const target = join(root, path);
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    await writeFile(target, content, { flag: "wx", mode: 0o400 });
    paths.push(path);
    seen.add(normalized);
    bytes += content.length;
  }
  return paths.length ? { root, paths, revision } : undefined;
}

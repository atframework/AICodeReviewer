import { randomUUID } from "node:crypto";
import { link, lstat, mkdir, open, realpath, unlink } from "node:fs/promises";
import { join } from "node:path";

import { isBuiltinSessionCheckpoint, type BuiltinSessionCheckpoint } from "@aicr/agents";
import { isPlainObject } from "@aicr/core";

export const MAX_BUILTIN_SESSION_BYTES = 3 * 1024 * 1024;
const MAX_SESSION_ENTRIES = 16_384;
const PI_ENTRY_ID = /^[\da-f]{8}$/iu;

function committedPrefix(bytes: Buffer, leafId: string): Buffer {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const seen = new Set<string>();
  let start = 0;
  for (let index = 0; index < MAX_SESSION_ENTRIES; index++) {
    const end = bytes.indexOf(10, start);
    if (end < 0) break;
    const entry: unknown = JSON.parse(decoder.decode(bytes.subarray(start, end)));
    if (!isPlainObject(entry)) break;
    if (index === 0) {
      if (entry.type !== "session" || entry.version !== 3 || typeof entry.id !== "string") break;
    } else {
      const { id, parentId, type } = entry;
      if (typeof type !== "string" || type === "session" || typeof id !== "string" || !PI_ENTRY_ID.test(id) || seen.has(id) ||
          (parentId !== null && (typeof parentId !== "string" || !seen.has(parentId)))) break;
      if (id === leafId) return bytes.subarray(0, end + 1);
      seen.add(id);
    }
    start = end + 1;
  }
  throw new Error("The Pi session has no valid committed checkpoint leaf.");
}

export async function readBuiltinSessionFile(directory: string, checkpoint: BuiltinSessionCheckpoint): Promise<string | undefined> {
  if (!isBuiltinSessionCheckpoint(checkpoint)) throw new TypeError("Invalid built-in session checkpoint.");
  const path = join(await realpath(directory), checkpoint.file);
  const prior = await lstat(path, { bigint: true });
  if (!prior.isFile() || prior.size <= 0n) throw new Error("Invalid built-in session file.");
  if (prior.size > BigInt(MAX_BUILTIN_SESSION_BYTES)) return undefined;
  const file = await open(path, "r");
  try {
    const actual = await file.stat({ bigint: true });
    if (!actual.isFile() || actual.dev !== prior.dev || actual.ino !== prior.ino ||
        actual.size !== prior.size || actual.mtimeNs !== prior.mtimeNs) throw new Error("The Pi session changed while opening.");
    const bytes = Buffer.alloc(Number(actual.size));
    let offset = 0;
    while (offset < bytes.length) {
      const next = await file.read(bytes, offset, bytes.length - offset, offset);
      if (next.bytesRead === 0) throw new Error("The Pi session changed while reading.");
      offset += next.bytesRead;
    }
    const final = await file.stat({ bigint: true });
    if (final.size !== actual.size || final.mtimeNs !== actual.mtimeNs) throw new Error("The Pi session changed while reading.");
    return committedPrefix(bytes, checkpoint.leafId).toString("utf8");
  } finally {
    await file.close();
  }
}

export async function writeBuiltinSessionFile(directory: string, checkpoint: BuiltinSessionCheckpoint, jsonl: string): Promise<void> {
  if (!isBuiltinSessionCheckpoint(checkpoint)) throw new TypeError("Invalid built-in session checkpoint.");
  const bytes = Buffer.from(jsonl, "utf8");
  if (bytes.length > MAX_BUILTIN_SESSION_BYTES || committedPrefix(bytes, checkpoint.leafId).length !== bytes.length) {
    throw new Error("The saved Pi session exceeds its boundary or contains an uncommitted entry.");
  }
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const root = await realpath(directory);
  const temporary = join(root, `.aicr-checkpoint-${randomUUID()}.tmp`);
  const file = await open(temporary, "wx", 0o600);
  try {
    try {
      await file.writeFile(bytes);
      await file.sync();
    } finally {
      await file.close();
    }
    await link(temporary, join(root, checkpoint.file));
  } finally {
    await unlink(temporary);
  }
}

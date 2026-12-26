import { createSdkError, digestStructured, ErrorCode, type Call, type Page } from "@aicr/plugin-sdk";
import type { Entry } from "@aicr/plugin-sdk/agent-resources";
import { sourceLines } from "@aicr/plugin-sdk/contracts/source";

import { p4Failure } from "./service-ticket.js";
import { isP4Deleted, type ShelfFile } from "./shelf.js";

/** Only retain an unfinished traversal within its authorized call. Losing the
 * cache on failover is safe: the numeric cursor indexes a sorted pinned tree. */
export function pagedInventory<T>() {
  const active = new WeakMap<Call, Map<string, readonly T[]>>();
  return async (call: Call, identity: unknown, version: string, cursor: string | undefined, pageSize: number | undefined,
    load: () => Promise<readonly T[]>): Promise<Page<T>> => {
    call.signal.throwIfAborted();
    const start = Number(cursor ?? 0);
    const length = pageSize ?? 2048;
    if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(length) || length < 1) {
      throw createSdkError(ErrorCode.InvalidContract, "errors.vcs_p4_cursor_invalid");
    }
    const key = digestStructured([identity, version]);
    const cached = start ? active.get(call)?.get(key) : undefined;
    const entries = cached ?? await load();
    call.signal.throwIfAborted();
    const items = entries.slice(start, start + length);
    const next = start + items.length;
    if (next < entries.length) {
      if (!cached) {
        const traversals = active.get(call) ?? new Map<string, readonly T[]>();
        traversals.set(key, entries);
        active.set(call, traversals);
      }
      return { items, snapshot: version, next: String(next), truncated: true };
    }
    active.get(call)?.delete(key);
    return { items, snapshot: version, truncated: false };
  };
}

type Stat = Pick<Entry, "objectId" | "size">;
export function shelfStat(file: ShelfFile, viewDigest: string): Stat {
  return { objectId: digestStructured([file, viewDigest]), size: file.size };
}

// Keep argv below the Windows process limit. This is transport batching only.
function* batches(specs: ReadonlySet<string>) {
  let bytes = 0;
  let batch: string[] = [];
  for (const spec of specs) {
    const length = Buffer.byteLength(spec) + 3;
    if (batch.length && bytes + length > 20_000) {
      yield batch;
      batch = [];
      bytes = 0;
    }
    batch.push(spec);
    bytes += length;
  }
  if (batch.length) yield batch;
}

const invalid = () => createSdkError(ErrorCode.InvalidContract, "errors.vcs_p4_invalid_file_stat");

function parse(line: string) {
  let row: Record<string, unknown>;
  try { row = JSON.parse(line); } catch { throw invalid(); }
  if (!row || typeof row !== "object") throw invalid();
  if (row.severity !== undefined) {
    // EV_EMPTY is a normal result for an absent path in a batched stat.
    if (row.generic === 17 && row.severity === 2) return;
    throw p4Failure(typeof row.data === "string" ? row.data : "");
  }
  const { depotFile: depotPath, headRev: fileRev, headAction: action, headChange: change, fileSize, headType } = row;
  if (typeof depotPath !== "string" || !depotPath.startsWith("//") || /[\uFFFD\\@#*]|\.\.\./u.test(depotPath) ||
      depotPath.slice(2).split("/").some((part) => !part || part === "." || part === "..") || typeof action !== "string" ||
      typeof fileRev !== "string" || !/^[1-9]\d*$/u.test(fileRev) || typeof change !== "string" || !/^[1-9]\d*$/u.test(change)) {
    throw invalid();
  }
  const size = fileSize === undefined ? undefined : Number(fileSize);
  if (size !== undefined && (typeof fileSize !== "string" || !/^\d+$/u.test(fileSize) || !Number.isSafeInteger(size))) throw invalid();
  // fstat measures uncompressed depot bytes. UTF-16 and versioned charsets
  // can be transcoded even by print -Q utf8, so those still need streaming.
  const converted = typeof headType === "string" && (/^utf16(?:\+|$)/u.test(headType) ||
    (/^unicode(?:\+|$)/u.test(headType) && row.headCharset !== undefined && row.headCharset !== "utf8"));
  return { depotPath, fileRev, action, change, size: converted ? undefined : size };
}

export async function* fileStats(specs: ReadonlySet<string>, view: string,
  run: (args: string[]) => AsyncIterable<Buffer>) {
  for (const group of batches(specs)) {
    // With @CL, head* is relative to that changelist, not today's head.
    // Request only the fields needed for identity and canonical length.
    const output = run(["-Mj", "-ztag", "fstat", "-Osl", "-T",
      "depotFile,headRev,headAction,headChange,headType,headCharset,fileSize", ...group]);
    for await (const { lineStart, bytes } of sourceLines(output)) {
      if (!lineStart) throw invalid();
      const record = parse(bytes.toString("utf8"));
      if (!record) continue;
      const { depotPath, fileRev, change, action, size } = record;
      const stat: Stat | undefined = isP4Deleted(action) ? undefined :
        { objectId: digestStructured({ depotPath, fileRev, change, view }).slice(0, 32), size };
      yield { depotPath, change: Number(change), stat };
    }
  }
}

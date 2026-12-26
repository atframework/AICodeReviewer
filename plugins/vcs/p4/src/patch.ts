import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { StringDecoder } from "node:string_decoder";

import { createSdkError, ErrorCode } from "@aicr/plugin-sdk";
import { sourceLines, writeSourceFile } from "@aicr/plugin-sdk/contracts/source";

import type { compileP4StreamView } from "./p4-stream-view.js";
import type { ShelfFile } from "./shelf.js";

/** Confirm P4's pinned inventory digest before releasing any shelved bytes.
 * The Windows client can add CR to text, even when using print -K. */
export async function* verifiedShelfFile(output: AsyncIterable<Buffer>, expected: ShelfFile, root: string, signal: AbortSignal) {
  await mkdir(root, { recursive: true, mode: 0o700 });
  const dir = await mkdtemp(join(root, "p4-shelf-"));
  const file = join(dir, "content");
  const read = () => createReadStream(file, { signal }) as AsyncIterable<Buffer>;
  async function* normalized() {
    let trailing = false;
    for await (const part of read()) {
      const text: string = (trailing ? "\r" : "") + part.toString("latin1");
      trailing = text.endsWith("\r");
      yield Buffer.from((trailing ? text.slice(0, -1) : text).replaceAll("\r\n", "\n"), "latin1");
    }
    if (trailing) yield Buffer.of(13);
  }
  async function matches(parts: AsyncIterable<Buffer>) {
    const hash = createHash("md5");
    let size = 0;
    for await (const part of parts) {
      size += part.length;
      hash.update(part);
    }
    return size === expected.size && hash.digest("hex") === expected.digest;
  }
  try {
    await writeSourceFile(file, output);
    if (await matches(read())) return yield* read();
    if (/^(?:text|unicode|utf8)(?:\+.*)?$/u.test(expected.type) && await matches(normalized())) return yield* normalized();
    throw createSdkError(ErrorCode.Conflict, "errors.vcs_p4_shelf_changed");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

interface Section {
  readonly path: string;
  readonly start: number;
  end: number;
}

// Match digestStructured([{ path, content }, ...]) for shelves pinned before
// v1.2.1. Canonical object keys are ordered as "content", then "path".
export async function shelfPatchDigest(sections: readonly Section[], content: (section: Section) => AsyncIterable<Buffer>) {
  const hash = createHash("sha256").update("[");
  let first = true;
  for (const section of sections) {
    const decoder = new StringDecoder("utf8");
    if (!first) hash.update(",");
    first = false;
    hash.update('{"content":"');
    for await (const part of content(section)) hash.update(JSON.stringify(decoder.write(part)).slice(1, -1));
    hash.update(JSON.stringify(decoder.end()).slice(1, -1));
    hash.update('","path":').update(JSON.stringify(section.path)).update("}");
  }
  return hash.update("]").digest("hex");
}

/**
 * P4's describe output contains every depot path in a change. Only write
 * permitted sections, including repeated view mappings. Spooling lets a shelf
 * verify all bytes before exposing even the first chunk to a reader.
 */
export async function* p4Patch(output: AsyncIterable<Buffer>, view: ReturnType<typeof compileP4StreamView>,
  change: number, root: string, signal: AbortSignal, localPath: (path: string) => string,
  inspect: (sections: readonly Section[], content: (section: Section) => AsyncIterable<Buffer>) => Promise<void>,
  paths?: readonly string[]): AsyncGenerator<Buffer> {
  const sections: Section[] = [];
  const selected = paths?.length ? new Set(paths) : undefined;
  async function* visible() {
    let offset = 0;
    let current: Section[] = [];
    for await (const { bytes, lineStart } of sourceLines(output)) {
      if (lineStart && bytes.subarray(0, 5).toString() === "==== ") {
        const depot = /^==== (\/\/[^\r\n]+?)#\d+[^\r\n]* ====\r?\n$/u.exec(bytes.toString())?.[1];
        current = !depot || view.changeLimit(depot, change) !== change ? [] :
          view.pathsFor(depot).map((path) => ({ path: localPath(path), start: offset, end: offset }));
        sections.push(...current);
      } else if (current.length) {
        offset += bytes.length;
        for (const section of current) section.end = offset;
        yield bytes;
      }
    }
  }

  await mkdir(root, { recursive: true, mode: 0o700 });
  const dir = await mkdtemp(join(root, "p4-patch-"));
  const file = join(dir, "content");
  try {
    await pipeline(visible(), createWriteStream(file, { mode: 0o600 }), { signal });
    async function* content(section: Section) {
      signal.throwIfAborted();
      yield Buffer.from("--- a/" + section.path + "\n+++ b/" + section.path + "\n");
      if (section.end > section.start) {
        yield* createReadStream(file, { start: section.start, end: section.end - 1, signal }) as AsyncIterable<Buffer>;
      }
    }
    await inspect(sections, content);
    let first = true;
    for (const section of sections) {
      if (selected && !selected.has(section.path)) continue;
      if (!first) yield Buffer.from("\n");
      first = false;
      yield* content(section);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

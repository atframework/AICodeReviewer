import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";

import { createSdkError, ErrorCode } from "../errors/index.js";
import type { Call, RangeRef } from "../schemas/index.js";

import type { DiffRequest, FileRequest, RevisionSource } from "./source.js";

export async function* readSourceFile(source: RevisionSource, request: FileRequest, call: Call,
  readBody: (id: string) => Buffer | undefined): AsyncGenerator<Uint8Array> {
  if (source.fileStream) {
    yield* source.fileStream(request, call);
    return;
  }
  const ref = await source.readRange(request, call);
  const body = readBody(ref.id);
  if (!body || body.length !== ref.byteLength || ref.path !== request.path || ref.revision !== request.revision) {
    throw createSdkError(ErrorCode.NotFound, "errors.vcs_file_unavailable");
  }
  yield body;
}

/** Stream the entire selected immutable range, including the legacy inline adapter case. */
export async function* readDiff(source: RevisionSource, request: DiffRequest, call: Call,
  readBody: (id: string) => Buffer | undefined): AsyncGenerator<Uint8Array> {
  const limit = { ...request.limit };
  delete limit.maxBytes;
  if (source.diffStream) {
    yield* source.diffStream({ ...request, limit }, call);
    return;
  }
  const ref = await source.diff({ ...request, limit }, call);
  const body = readBody(ref.id);
  if (!body || body.length !== ref.byteLength) throw createSdkError(ErrorCode.NotFound, "errors.vcs_diff_unavailable");
  yield body;
}

/**
 * Drain stderr concurrently and retain only a small diagnostic sample for local
 * classification. Never expose the command line or raw stderr to callers.
 */
export async function* streamSourceCommand(program: string, args: readonly string[], options: {
  readonly vcs: "git" | "svn" | "p4";
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal | undefined;
  readonly stdin?: Buffer;
  readonly failure?: (stderr: string, code: number | null) => Error;
}): AsyncGenerator<Buffer> {
  const { signal, vcs } = options;
  const cancelled = () => createSdkError(ErrorCode.Cancelled, "errors.vcs_" + vcs + "_cancelled");
  if (signal?.aborted) throw cancelled();
  const proc = spawn(program, args, {
    cwd: options.cwd, env: options.env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
  });
  let failed = false;
  proc.once("error", () => { failed = true; });
  proc.stdin.on("error", () => { failed = true; });
  const closed = new Promise<number | null>((resolve) => proc.once("close", resolve));
  let diagnostic = "";
  proc.stderr.on("data", (part: Buffer) => {
    if (diagnostic.length < 4096) diagnostic += part.subarray(0, 4096).toString("utf8");
  });
  proc.stderr.on("error", () => { failed = true; });
  const terminate = () => {
    if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
  };
  signal?.addEventListener("abort", terminate, { once: true });
  try {
    proc.stdin.end(options.stdin);
    for await (const bytes of proc.stdout) {
      if (signal?.aborted) throw cancelled();
      yield bytes as Buffer;
    }
    const code = await closed;
    if (signal?.aborted) throw cancelled();
    if (failed || code !== 0) {
      throw options.failure?.(diagnostic, code) ??
        createSdkError(ErrorCode.TransportError, "errors.vcs_" + vcs + "_command_failed", { cause: { code } });
    }
  } finally {
    signal?.removeEventListener("abort", terminate);
    terminate();
    await closed;
  }
}

/** Only the requested preview is held in memory. Always verify the producer's final exit status. */
export async function collectSourceBytes(parts: AsyncIterable<Uint8Array>, maxBytes?: number): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  let length = 0;
  for await (const part of parts) {
    const size = maxBytes === undefined ? part.byteLength : Math.min(part.byteLength, maxBytes - length);
    if (size > 0) {
      chunks.push(part.subarray(0, size));
      length += size;
    }
  }
  return Buffer.concat(chunks, length);
}

/** Preserve original bytes and delimiters. Long lines are continuations, never new header candidates. */
export async function* sourceLines(parts: AsyncIterable<Uint8Array>, blockSize = 64 * 1024) {
  if (blockSize < 4) throw createSdkError(ErrorCode.InvalidContract, "errors.vcs_invalid_block_size");
  let pending = Buffer.alloc(0);
  let lineStart = true;
  for await (const part of parts) {
    for (let i = 0; i < part.length; i += blockSize) {
      const chunk = part.subarray(i, i + blockSize);
      const data = pending.length ? Buffer.concat([pending, chunk]) : Buffer.from(chunk);
      let start = 0;
      while (start < data.length) {
        const newline = data.subarray(start, start + blockSize).indexOf(10);
        if (newline < 0 && data.length - start <= blockSize) break;
        let end = start + (newline < 0 ? blockSize : newline + 1);
        if (newline < 0) {
          // A split may fall within a UTF-8 sequence. Avoid indefinite waiting
          // on invalid binary data by examining at most three continuation bytes.
          while (end > start + blockSize - 3 && (data[end]! & 0xc0) === 0x80) end--;
        }
        yield { bytes: data.subarray(start, end), lineStart };
        start = end;
        lineStart = newline >= 0;
      }
      pending = data.subarray(start);
    }
  }
  if (pending.length) yield { bytes: pending, lineStart };
}

export async function readSourceRange(parts: AsyncIterable<Buffer>, range?: RangeRef): Promise<Buffer> {
  if (!range) return collectSourceBytes(parts);
  const chunks: Buffer[] = [];
  let offset = 0;
  let line = 1;
  for await (const part of parts) {
    if (range.unit === "bytes") {
      if (offset < range.end && offset + part.length > range.start) {
        chunks.push(part.subarray(Math.max(range.start - offset, 0), range.end - offset));
      }
      offset += part.length;
    } else if (line <= range.end) {
      let start = line >= range.start ? 0 : part.length;
      let end = part.length;
      for (let i = 0; i < part.length; i++) {
        if (part[i] === 10) {
          line++;
          if (line === range.start) start = i + 1;
          if (line > range.end) {
            end = i + 1;
            break;
          }
        }
      }
      if (start < end) chunks.push(part.subarray(start, end));
    }
  }
  const bytes = Buffer.concat(chunks);
  if (range.unit === "bytes") return bytes;
  const text = bytes.toString("utf8").replaceAll("\r\n", "\n");
  return Buffer.from(line > range.end && text.endsWith("\n") ? text.slice(0, -1) : text);
}

export async function writeSourceFile(path: string, parts: AsyncIterable<Buffer>, maxBytes?: number): Promise<number> {
  let length = 0;
  async function* checked() {
    for await (const part of parts) {
      length += part.length;
      if (maxBytes !== undefined && length > maxBytes) {
        throw createSdkError(ErrorCode.QuotaExceeded, "errors.vcs_materialize_bytes_exceeded");
      }
      yield part;
    }
  }
  await pipeline(checked(), createWriteStream(path, { mode: 0o600 }));
  return length;
}

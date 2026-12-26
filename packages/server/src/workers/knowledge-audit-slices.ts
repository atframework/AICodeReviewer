import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";

import type { AuditSourceSlice } from "@aicr/knowledge";
import { createSdkError, ErrorCode } from "@aicr/plugin-sdk";
import { sourceLines } from "@aicr/plugin-sdk/contracts/source";
import { redactSecrets } from "@aicr/runtime";

const MAX_OVERLAP_BYTES = 2_048;

export function auditDigest(body: Uint8Array) {
  return createHash("sha256").update(body).digest("hex");
}

/** Verify the entire pinned file before releasing any slice to the model.
 * The manifest retains offsets and digests, never the stream or its contents. */
export async function auditSourceSlices(parts: AsyncIterable<Uint8Array>, maxBytes: number, maxFileBytes?: number) {
  const slices: { slice: AuditSourceSlice; bytes: number }[] = [];
  let offset = 0;
  let line = 1;
  let firstOwnedLine = 1;
  let previous: Buffer | undefined;
  let overlap = 0;
  let owned = 0;
  let blocks: Buffer[] = [];
  let scanTail = "";
  let reason: "audit_file_limit" | "audit_binary" | "audit_sensitive" | undefined;
  const flush = (fragment = false) => {
    if (!owned) return;
    const body = Buffer.concat(blocks);
    const text = scanTail + body.subarray(overlap).toString("utf8");
    // A PEM body may span arbitrarily many blocks. Deny as soon as its
    // header appears, before waiting for the closing marker.
    if (redactSecrets(text).classes.length || /-----BEGIN [A-Z ]*PRIVATE KEY-----/u.test(text)) reason = "audit_sensitive";
    scanTail = text.slice(-MAX_OVERLAP_BYTES);
    slices.push({ bytes: owned, slice: { byteStart: offset - body.length, byteEnd: offset,
      firstLine: firstOwnedLine - (overlap ? 1 : 0), firstOwnedLine, digest: auditDigest(body),
      ...(fragment ? { fragment: true } : {}) } });
    blocks = [];
    owned = overlap = 0;
  };
  if (maxBytes < 4) throw createSdkError(ErrorCode.InvalidContract, "errors.audit_source_limit");
  for await (const { bytes, lineStart } of sourceLines(parts, maxBytes)) {
    const ended = bytes.at(-1) === 10;
    // A line without LF can be the last line or part of a long line. A
    // full-sized block is ambiguous until the following block arrives.
    const fragment = !lineStart || (!ended && bytes.length >= maxBytes - 3);
    if (fragment || owned + overlap + bytes.length > maxBytes) flush();
    if (!owned) {
      firstOwnedLine = line;
      if (!fragment && previous && previous.length <= MAX_OVERLAP_BYTES && previous.length + bytes.length <= maxBytes) {
        overlap = previous.length;
        blocks.push(previous);
      }
    }
    offset += bytes.length;
    if (maxFileBytes !== undefined && offset > maxFileBytes) reason = "audit_file_limit";
    if (bytes.includes(0) || !isUtf8(bytes)) reason = "audit_binary";
    if (reason) return { reason, slices: [], bytes: offset };
    owned += bytes.length;
    blocks.push(bytes);
    previous = fragment ? undefined : bytes;
    if (fragment) flush(true);
    if (ended) line++;
  }
  flush();
  return { reason, slices: reason ? [] : slices, bytes: offset };
}

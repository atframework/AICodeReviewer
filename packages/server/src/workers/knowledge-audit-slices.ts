import type { AuditSourceSlice } from "@aicr/knowledge";

const LINE_FEED = 10;
const MAX_OVERLAP_BYTES = 2_048;

export function auditSourceSlices(body: Buffer, maxBytes: number): readonly { readonly slice: AuditSourceSlice; readonly bytes: number }[] {
  const slices: { slice: AuditSourceSlice; bytes: number }[] = [];
  let firstOwnedLine = 1;
  let start = 0;
  while (start < body.length) {
    const previousLine = start > 1 ? body.lastIndexOf(LINE_FEED, start - 2) + 1 : 0;
    let byteStart = start > 0 && start - previousLine <= MAX_OVERLAP_BYTES ? previousLine : start;
    let limit = Math.min(body.length, byteStart + maxBytes);
    let lineEnd = body.lastIndexOf(LINE_FEED, limit - 1);
    if (limit < body.length && lineEnd < start && byteStart < start) {
      // Give a line that nearly fills the quota its full space before adding context.
      byteStart = start;
      limit = Math.min(body.length, start + maxBytes);
      lineEnd = body.lastIndexOf(LINE_FEED, limit - 1);
    }
    if (limit < body.length && lineEnd < start) {
      // Keep oversized lines in the coverage denominator as units still awaiting review.
      lineEnd = body.indexOf(LINE_FEED, limit);
    }
    const end = limit === body.length || lineEnd < start ? body.length : lineEnd + 1;
    const firstLine = byteStart < start ? firstOwnedLine - 1 : firstOwnedLine;
    slices.push({ bytes: end - start, slice: { byteStart, byteEnd: end, firstLine, firstOwnedLine } });
    for (let newline = body.indexOf(LINE_FEED, start); newline !== -1 && newline < end; newline = body.indexOf(LINE_FEED, newline + 1)) {
      firstOwnedLine++;
    }
    start = end;
  }
  return slices;
}

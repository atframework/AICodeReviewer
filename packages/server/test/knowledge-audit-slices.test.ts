import { expect, it } from "vitest";

import { auditDigest, auditSourceSlices } from "../src/workers/knowledge-audit-slices.js";

async function* chunks(body: Buffer, size = 7) {
  for (let offset = 0; offset < body.length; offset += size) yield body.subarray(offset, offset + size);
}

it("keeps original line offsets and counts overlapping text only once", async () => {
  const body = Buffer.from("甲\nshort\nother\n" + "x".repeat(20) + "\nlast");
  const { slices } = await auditSourceSlices(chunks(body), 12);
  expect(slices.map(({ bytes }) => bytes)).toEqual([10, 6, 12, 9, 4]);
  expect(slices.map(({ slice }) => slice.firstOwnedLine)).toEqual([1, 3, 4, 4, 5]);
  expect(slices.map(({ slice }) => slice.firstLine)).toEqual([1, 2, 4, 4, 5]);
  expect(slices.reduce((total, { bytes }) => total + bytes, 0)).toBe(body.length);
  for (const { slice } of slices) {
    expect(slice.byteEnd - slice.byteStart).toBeLessThanOrEqual(12);
    expect(auditDigest(body.subarray(slice.byteStart, slice.byteEnd))).toBe(slice.digest);
  }
});

it("publishes no partial manifest for binary, secret or explicitly over-limit input", async () => {
  for (const source of ["-----BEGIN PRIVATE KEY-----\n" + "a".repeat(8192) + "\n-----END PRIVATE KEY-----",
    "before\ntoken=" + "x".repeat(24) + "\nafter"]) {
    expect(await auditSourceSlices(chunks(Buffer.from(source)), 12)).toMatchObject({ slices: [], reason: "audit_sensitive" });
  }
  expect(await auditSourceSlices(chunks(Buffer.from("x\n\0")), 12)).toMatchObject({ slices: [], reason: "audit_binary" });
  expect(await auditSourceSlices(chunks(Buffer.alloc(50, 97)), 12, 32)).toMatchObject({ slices: [], reason: "audit_file_limit" });
});

it("hashes a full single line beyond 32 MiB without dropping a split UTF-8 character or CRLF", async () => {
  const block = Buffer.alloc(1024 * 1024, 97);
  const tail = Buffer.from("终\r\n末尾");
  async function* parts() {
    for (let i = 0; i < 33; i++) yield block;
    yield* chunks(tail, 1);
  }
  const { slices, bytes, reason } = await auditSourceSlices(parts(), 65536);
  expect(reason).toBeUndefined();
  expect(bytes).toBe(block.length * 33 + tail.length);
  expect(slices.reduce((sum, item) => sum + item.bytes, 0)).toBe(bytes);
  expect(slices.at(-2)?.slice).toMatchObject({ firstLine: 1, fragment: true, digest: auditDigest(Buffer.from("终\r\n")) });
  expect(slices.at(-1)?.slice).toMatchObject({ firstLine: 2, byteEnd: bytes, digest: auditDigest(Buffer.from("末尾")) });
});

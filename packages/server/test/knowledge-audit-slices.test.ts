import { expect, it } from "vitest";

import { auditSourceSlices } from "../src/workers/knowledge-audit-slices.js";

it("keeps original line offsets and counts overlapping text only once", () => {
  const body = Buffer.from("甲\nshort\nother\n" + "x".repeat(20) + "\nlast");
  const slices = auditSourceSlices(body, 12);
  expect(slices.map(({ bytes }) => bytes)).toEqual([10, 6, 21, 4]);
  expect(slices.map(({ slice }) => slice.firstOwnedLine)).toEqual([1, 3, 4, 5]);
  expect(slices.map(({ slice }) => slice.firstLine)).toEqual([1, 2, 4, 5]);
  expect(slices.reduce((total, { bytes }) => total + bytes, 0)).toBe(body.length);
  expect(slices[2]!.slice.byteEnd - slices[2]!.slice.byteStart).toBeGreaterThan(12);
});

import { expect, it, vi } from "vitest";
import { createSearchDelivery, createSearchEvidence } from "../src/search-delivery.js";

it("counts only a later host read of the cited match and never exports its coordinates", () => {
  const observe = vi.fn();
  const tracker = createSearchEvidence(observe);
  tracker.mark("z.ts", 1, 10);
  tracker.matched("./z.ts:2:legacy");
  tracker.matched("./a.ts:1:test\n:4:code\n… truncated");
  tracker.matched("./b.ts:1:test\n:4:code");
  tracker.matched("… not a coordinate");
  tracker.mark("a.ts", 4, 5);
  tracker.mark("b.ts", 4, 5);
  tracker.mark("b.ts", 1, 1, true);
  tracker.mark("a.ts", 4, 4, true);
  tracker.finish();
  tracker.finish();
  expect(observe.mock.calls).toEqual([["unused"], ["cited"], ["read"]]);
});

it("excludes legacy events from new denominators and keeps failed retries visible", () => {
  const d = createSearchDelivery();
  d.query("matched", 7, 500, 125, 3, 2, 1);
  d.query("error", 2, 100, 25, 1, 0, 0);
  d.query("empty", 1, 20, 5, 1, 0, 0);
  d.evidence("read", 3);
  d.evidence("cited", 2);
  d.evidence("unused", 1);
  d.bypass("p4", 5);
  expect(d.stats()).toMatchObject({ measured: 10, firstKnown: 9, firstMatched: 4, retries: 5, recovered: 3,
    bytes: 620, tokens: 155, rowLimits: 2, byteLimits: 1, tracked: 6, reads: 5, cited: 2, bypass: { p4: 5 } });
});

it("separates recovered regex errors from empty queries and reports both attempts", () => {
  const d = createSearchDelivery();
  d.query("matched", 2, 180, 45, 1, 0, 0);
  d.query("error", 1, 0, 0, 1, 0, 0);
  d.diagnostic("literal", "error", "regex", "literal", "matched", undefined);
  d.diagnostic("symbol", "empty", undefined, "literal", "error", "io");
  expect(d.stats()).toMatchObject({ firstKnown: 2, firstMatched: 1, retries: 2, recovered: 1,
    reasons: { regex: 1, io: 1 }, retriesByOutcome: { "error → matched": 1, "empty → error": 1 } });
});

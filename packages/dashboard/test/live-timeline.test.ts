import type { TimelineEventHeader, TimelineSummary } from "@aicr/plugin-sdk/contracts/live";
import { describe, expect, it } from "vitest";

import { createLiveIndex, eventLabel, foldable, nodeActivity, nodeElapsed, stateOf } from "../src/live-timeline.js";

function row(seq: number, type: string, summary: TimelineSummary = {}, nodeId = "reviewer", attemptId = "a"): TimelineEventHeader {
  return { runId: "run", executionId: "exec", attemptId, eventId: "evt" + seq, nodeId, seq, at: seq * 20, type, summary };
}

describe("Live and replay share the contiguous event projection", () => {
  it("times each node through its own terminal event, independent of retries and later background work", () => {
    const activity = nodeActivity([
      row(1, "node.started"), row(2, "model.retry_scheduled"), row(3, "node.started", {}, "reviewer", "b"),
      { ...row(4, "node.accepted"), nodeState: "succeeded" },
      row(5, "specialists.selected"), row(6, "model.request", {}, "reviewer", "shadow-1"),
      row(7, "node.started", {}, "other"), row(8, "node.restored", {}, "cached"),
      row(9, "node.accepted", {}, "old-compose"), row(10, "model.request", {}, "legacy"),
      row(11, "node.accepted", {}, "legacy"), row(12, "model.request", {}, "shadow", "shadow-2"),
    ]);
    expect(nodeElapsed(activity.get("reviewer"), 999)).toBe("60 ms");
    expect(nodeElapsed(activity.get("other"), 3_661_140)).toBe("1:01:01");
    expect(nodeElapsed(activity.get("other"), undefined)).toBe("—");
    expect(nodeElapsed(activity.get("cached"), 999)).toBe("—");
    expect(nodeElapsed(activity.get("old-compose"), 999)).toBe("—");
    expect(nodeElapsed(activity.get("legacy"), undefined)).toBe("≈20 ms");
    expect(nodeElapsed(activity.get("shadow"), 999)).toBe("—");
    expect(nodeElapsed(undefined, 999)).toBe("—");
  });

  it("pairs concurrent tools by execution, node and attempt and links only confirmed tool inputs", () => {
    const index = createLiveIndex();
    const call = { tool: "aicr.search_code", callKey: "id1" };
    const start = row(1, "tool.call", { ...call, target: "render · src" });
    const other = row(2, "tool.call", call, "secondary");
    const missing = row(3, "tool.call", { ...call, callKey: "id2" });
    const retry = row(4, "tool.call", call, "reviewer", "b");
    const end = row(5, "tool.completed", { ...call, failed: false, matches: 4, bytes: 200 });
    const failed = row(6, "tool.completed", { ...call, failed: true }, "secondary");
    const sent = row(7, "model.request", { includedCalls: ["id1"] });
    [start, other, missing, retry, end, failed, sent].forEach(index.add);
    expect(index.get(end)).toMatchObject({ start, nextInput: sent });
    expect(index.get(other)?.nextInput).toBeUndefined();
    expect(stateOf(start, index.get(start), false)).toBe("completed");
    expect(stateOf(other, index.get(other), true)).toBe("failed");
    expect(stateOf(missing, index.get(missing), false)).toBe("running");
    expect(stateOf(retry, index.get(retry), true)).toBe("missing");
    expect(eventLabel(end, index.get(end), (k) => k)).toEqual({
      title: call.tool, text: "render · src · live.matches 4 · 200 B · 80 ms",
    });
    index.add(row(8, "node.accepted", {}));
    index.add({ ...row(9, "node.restored"), nodeState: "reused" });
    expect(stateOf(missing, index.get(missing), false)).toBe("missing");
  });

  it("uses the final dispatched model and compares receipts within one purpose only", () => {
    const index = createLiveIndex();
    const first = row(1, "model.request", { phase: "review", estimate: 900 });
    const request = row(6, "model.request", { phase: "review", estimate: 1300 });
    const failed = row(7, "model.dispatched", { window: 1200 });
    const fallback = row(9, "model.dispatched", { window: 4000 });
    const response = row(10, "model.response", { input: 1400, cacheRead: 700, output: 100 });
    [first, row(2, "model.response", { input: 1000 }), row(3, "model.request", { phase: "summary" }),
      row(4, "model.response", { input: 40 }), row(5, "model.request", { phase: "review" }, "another"),
      request, failed, row(8, "model.retry_scheduled"), fallback, response].forEach(index.add);
    expect(index.get(response)).toMatchObject({ start: request, dispatch: fallback, previous: { start: first } });
    expect(stateOf(failed, index.get(failed), true)).toBe("retrying");
    expect(eventLabel(request, index.get(request), (k) => k).text).toContain("Δ +400");
    expect(foldable(response)).toBe(false);
    expect(foldable(row(11, "session.checkpoint_saved"))).toBe(true);
    expect(stateOf(row(12, "tool.completed"), undefined, true)).toBe("missing");
  });
});

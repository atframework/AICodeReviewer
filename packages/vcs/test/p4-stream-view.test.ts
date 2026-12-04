import { describe, expect, it } from "vitest";

import { compileP4StreamView, intersectP4Pattern, p4ChangeViewRow, p4SpecLines } from "../src/p4-stream-view.js";

const client = "aicr-fixed-fixture";
const stream = "//streams/Main";

describe("fixed P4 stream view", () => {
  it("applies ordered exclusions, remapping, overlay precedence, and ditto paths", () => {
    const view = compileP4StreamView({ client, name: stream, insensitive: true, limits: [], mappings: [
      `${stream}/... //${client}/...`,
      `-${stream}/secret/... //${client}/secret/...`,
      `"${stream}/old path/..." "//${client}/new path/..."`,
      `+//streams/Overlay/... //${client}/layers/...`,
      `&${stream}/tool.txt //${client}/copy/tool.txt`,
    ] });
    expect(view.pathsFor(`${stream}/secret/file`)).toEqual([]);
    expect(view.pathsFor(`${stream}/old path/file.txt`)).toEqual(["new path/file.txt"]);
    expect(view.candidates("old path/file.txt")).toEqual([]);
    expect(view.candidates("layers/item.txt")).toEqual(["//streams/Overlay/item.txt", `${stream}/layers/item.txt`]);
    expect(view.pathsFor("//streams/main/TOOL.txt")).toEqual(["TOOL.txt", "copy/tool.txt"]);
  });

  it("keeps fixed import limits and applies the automatic label view", () => {
    const view = compileP4StreamView({ client, name: stream, insensitive: false, mappings: [
      `//streams/Lib/... //${client}/lib/...`,
    ], limits: [{ pattern: "//streams/Lib/...", change: "10", labelView: [
      "//streams/Lib/...", "-//streams/Lib/private/...",
    ] }] });
    expect(view.changeLimit("//streams/Lib/dep", 12)).toBe(10);
    expect(view.changeLimit("//streams/Lib/dep", 4)).toBe(4);
    expect(view.changeLimit("//streams/Lib/private/dep", 12)).toBeUndefined();
    expect(p4ChangeViewRow('"//streams/Lib/space name/...@stable"')).toEqual({
      pattern: "//streams/Lib/space name/...", limit: "stable",
    });
    expect(intersectP4Pattern("//streams/.../path", "//streams/Main")).toBe("//streams/Main/...");
    expect(intersectP4Pattern("//streams/Sibling/...", "//streams/Main")).toBeUndefined();
  });

  it("rejects incomplete records, ambiguous quoting and a different client name", () => {
    expect(p4SpecLines({ View1: "second", View0: "first" }, "View")).toEqual(["first", "second"]);
    expect(() => p4SpecLines({ View1: "missing first" }, "View")).toThrow(/represented safely/u);
    for (const map of [
      `"${stream}/..." "//${client}/..." trailing`,
      `"${stream}/..."//${client}/...`,
      `${stream}/... //unexpected/...`,
    ]) {
      expect(() => compileP4StreamView({ client, name: stream, insensitive: false, limits: [], mappings: [map] })).toThrow(/represented safely/u);
    }
  });
});

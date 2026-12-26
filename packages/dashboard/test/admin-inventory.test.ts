import { describe, expect, it } from "vitest";
import type { AdminContributionView, AdminMountedRouteView } from "@aicr/plugin-sdk/browser";

import { inventoryPage } from "../src/admin-inventory.js";

const plugin = (index: number): AdminContributionView => ({
  pluginId: "vendor.same", instanceId: "i" + index, installationId: "install" + index,
  version: index % 3 + ".0", workspaceUid: "a", kind: "hosted", status: "mounted", actions: [], cards: [], fields: [],
  provides: ["trigger:callback", "x".repeat(1_000) + "last"],
});
const route = (index: number): AdminMountedRouteView => ({
  workspaceId: "a", method: index % 3 ? "POST" : "GET", scope: "workspace", path: "/r/" + index,
  instanceId: "i" + (index % 1000), contributionId: "callback",
});
const state = { workspace: "a", principal: "member", generation: null };

describe("authorized inventory pagination", () => {
  it.each([0, 1, 20, 21, 32, 1000])("returns stable pages across %i hosted instances", (size) => {
    const plugins = Array.from({ length: size }, (_, i) => plugin(i));
    const input = { ...state, kind: "plugins" as const, routes: [], plugins };
    let cursor = "";
    const keys = new Set<string>();
    let previous = false;
    do {
      const page = inventoryPage({ ...input, query: new URLSearchParams({ cursor }) });
      if (!("total" in page)) throw Error("expected_page");
      expect(page.total).toBe(size);
      expect(page.start).toBe(keys.size);
      expect(Boolean(page.previous)).toBe(previous);
      expect(page.plugins!.length).toBeLessThanOrEqual(20);
      for (const item of page.plugins!) {
        keys.add(item.key);
        expect(item.summary.length).toBeLessThanOrEqual(200);
      }
      cursor = page.next ?? "";
      previous = true;
      plugins.reverse();
    } while (cursor);
    expect(keys.size).toBe(size);
  });

  it("rejects a stale, changed-scope or changed-query cursor and loads details on demand", () => {
    const input = { ...state, kind: "plugins" as const, routes: [], plugins: Array.from({ length: 21 }, (_, i) => plugin(i)) };
    const first = inventoryPage({ ...input, query: new URLSearchParams("q=vendor") });
    if (!("total" in first)) throw Error("expected_page");
    expect(JSON.stringify(first)).not.toContain("last");
    const query = new URLSearchParams({ q: "vendor", cursor: first.next! });
    expect(() => inventoryPage({ ...input, query, principal: "other" })).toThrow();
    expect(() => inventoryPage({ ...input, query, workspace: "b" })).toThrow();
    expect(() => inventoryPage({ ...input, query, generation: "new" })).toThrow();
    expect(() => inventoryPage({ ...input, query, plugins: input.plugins.slice(1) })).toThrow();
    expect(() => inventoryPage({ ...input, query: new URLSearchParams({ cursor: first.next! }) })).toThrow();
    expect(() => inventoryPage({ ...input, query: new URLSearchParams("limit=50000") })).toThrow();
    const detail = new URLSearchParams({ detail: first.plugins![0]!.key });
    expect(JSON.stringify(inventoryPage({ ...input, query: detail }))).toContain("last");
    expect(() => inventoryPage({ ...input, query: detail, plugins: [] })).toThrow();
  });

  it("paginates 10,000 routes and links the correct workspace instance", () => {
    const input = { ...state, kind: "routes" as const,
      routes: Array.from({ length: 10_000 }, (_, i) => route(i)),
      plugins: Array.from({ length: 1_000 }, (_, i) => plugin(i)) };
    const first = inventoryPage({ ...input, query: new URLSearchParams("limit=100") });
    if (!("total" in first)) throw Error("expected_page");
    expect(first.total).toBe(10_000);
    expect(first.routes).toHaveLength(100);
    const owner = first.routes![0]!.owner!;
    const related = inventoryPage({ ...input, query: new URLSearchParams({ owner }) });
    if (!("total" in related)) throw Error("expected_page");
    expect(related.total).toBe(10);
    expect(related.routes!.every((r) => r.instanceId === first.routes![0]!.instanceId)).toBe(true);
    expect(inventoryPage({ ...input, kind: "plugins", query: new URLSearchParams({ owner }) }))
      .toMatchObject({ total: 1, plugins: [{ routes: 10 }] });
    expect(inventoryPage({ ...input, query: new URLSearchParams("type=POST&q=/r/9998") })).toMatchObject({ total: 1 });
  });
});

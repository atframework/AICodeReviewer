import { afterEach, describe, expect, it, vi } from "vitest";
import { createBuiltinSearchBroker } from "../src/builtin-search.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("built-in search credential boundary", () => {
  it("treats an explicitly empty built-in provider set as no search tool", () => {
    const fetcher = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetcher);
    expect(createBuiltinSearchBroker({ enabled: true, providers: [], credentials: {
      brave: { value: "brave-key" }, tavily: { value: "tavily-key" },
    } }, new AbortController().signal)).toBeUndefined();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("redacts both raw and JSON-escaped credential echoes from upstream content", async () => {
    const key = "quote\"\\fixture";
    vi.stubGlobal("fetch", vi.fn(async () => new Response(`raw=${key}; json=${JSON.stringify({ key })}`)));
    const broker = createBuiltinSearchBroker({ enabled: true, providers: ["brave"], credentials: {
      brave: { value: key },
    } }, new AbortController().signal);
    const reply = await broker!.request({ provider: "brave", query: "q=public-release" });
    expect(reply.body).not.toContain(key);
    expect(reply.body).not.toContain(JSON.stringify(key).slice(1, -1));
    expect(reply.body).not.toMatch(/quote|fixture/u);
    expect(reply.body).toContain("[redacted]");
  });
});

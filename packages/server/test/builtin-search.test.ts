import { once } from "node:events";
import { createServer } from "node:http";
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

  it("keeps different SearXNG destinations and authorization pinned per review", async () => {
    const calls: { url: string; auth: string | null }[] = [];
    const basic = Buffer.from("reviewer:workspace-private-fixture").toString("base64");
    vi.stubGlobal("fetch", vi.fn<typeof fetch>(async (input, init) => {
      calls.push({ url: String(input), auth: new Headers(init?.headers).get("authorization") });
      expect(init?.redirect).toBe("error");
      return Response.json({ results: [], echo: `upstream ${basic} workspace-private-fixture global-private-fixture` });
    }));
    const signal = new AbortController().signal;
    const global = createBuiltinSearchBroker({ enabled: true, providers: ["searxng"],
      searxng: { endpoint: "https://global.invalid/searx" }, credentials: { searxng_token: { value: "global-private-fixture" } } }, signal);
    const workspace = createBuiltinSearchBroker({ enabled: true, providers: ["searxng"],
      searxng: { endpoint: "https://workspace.invalid/search" }, credentials: {
        searxng_basic_username: { value: "reviewer" }, searxng_basic_password: { value: "workspace-private-fixture" },
      } }, signal);
    const frame = { provider: "searxng", query: "q=package&format=csv", url: "https://override.invalid" };
    await expect(workspace!.request({ ...frame, query: "q=package&engines=untrusted" })).rejects.toThrow("Invalid web search parameters");
    const reply = await Promise.all([global!.request(frame), workspace!.request(frame)]);
    expect(calls).toEqual([
      { url: "https://global.invalid/searx/search?q=package&format=json", auth: "Bearer global-private-fixture" },
      { url: "https://workspace.invalid/search?q=package&format=json", auth: `Basic ${basic}` },
    ]);
    expect(reply[0]?.body).not.toContain("global-private-fixture");
    expect(reply[1]?.body).not.toContain("workspace-private-fixture");
    expect(reply[1]?.body).not.toContain(basic);
  });

  it("does not fall back to anonymous SearXNG when its configured credential is unavailable", () => {
    const signal = new AbortController().signal;
    const config = { enabled: true, providers: ["searxng"], searxng: { endpoint: "https://search.invalid" } };
    expect(createBuiltinSearchBroker(config, signal)?.providers).toEqual(["searxng"]);
    expect(createBuiltinSearchBroker({ ...config, searxng: { endpoint: "http://search.invalid" } }, signal)).toBeUndefined();
    expect(createBuiltinSearchBroker({ ...config, credentials: { searxng_basic_username: { value: "reviewer" } } }, signal)).toBeUndefined();
  });

  it("never follows a redirect from the configured SearXNG endpoint", async () => {
    const paths: (string | undefined)[] = [];
    const endpoint = createServer((req, res) => {
      paths.push(req.url);
      res.writeHead(302, { location: "/unexpected" });
      res.end();
    });
    endpoint.listen(0, "127.0.0.1");
    await once(endpoint, "listening");
    try {
      const address = endpoint.address();
      if (!address || typeof address === "string") throw new Error("Missing fixture listener.");
      const broker = createBuiltinSearchBroker({ enabled: true, providers: ["searxng"],
        searxng: { endpoint: `http://127.0.0.1:${address.port}` }, credentials: { searxng_token: { value: "redirect-fixture" } } },
      new AbortController().signal);
      await expect(broker!.request({ provider: "searxng", query: "q=release" })).rejects.toThrow();
      expect(paths).toEqual(["/search?q=release&format=json"]);
    } finally {
      endpoint.closeAllConnections();
      await new Promise<void>(resolve => endpoint.close(() => resolve()));
    }
  });
});

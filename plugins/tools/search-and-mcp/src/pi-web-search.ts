import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createSdkError, ErrorCode, SDK_VERSION } from "@aicr/plugin-sdk";

import type { ControlledWebSearchConfig } from "./index.js";

const load = createRequire(import.meta.url);
const WEB_SEARCH = "web_search";
const PROVIDER = "searxng";
const FRAME_SIZE = 128 * 1024;
const TIMEOUT_MS = 20_000;

export function createPiWebSearchBackend(input: { readonly baseUrl: string; readonly workRoot: string }): ControlledWebSearchConfig {
  const endpoint = new URL(input.baseUrl);
  const isLocal = ["127.0.0.1", "[::1]"].includes(endpoint.hostname);
  if ((endpoint.protocol !== "https:" && !(endpoint.protocol === "http:" && isLocal)) ||
    endpoint.username || endpoint.password || endpoint.hash || endpoint.search) {
    throw createSdkError(ErrorCode.Denied, "errors.web_search_destination_invalid");
  }
  const root = resolve(input.workRoot);
  return {
    allowedProviders: [PROVIDER],
    async executeProviderQuery(provider, query, limit, signal) {
      if (provider !== PROVIDER) throw createSdkError(ErrorCode.Denied, "errors.web_search_provider_not_allowed");
      signal.throwIfAborted();
      await mkdir(root, { recursive: true, mode: 0o700 });
      const directory = await mkdtemp(join(root, "search-"));
      const client = new Client({ name: "AICodeReviewer", version: SDK_VERSION }, { capabilities: {} });
      try {
        // Override the package's user-level settings. Only the fixed
        // search provider and structured snippets cross this tool boundary.
        await writeFile(join(directory, "web-search.json"), JSON.stringify({
          retrievalOnly: true, searxngBaseUrl: endpoint.toString(),
        }), { mode: 0o600 });
        const transport = new StdioClientTransport({
          command: process.execPath,
          args: ["--max-old-space-size=160", join(dirname(load.resolve("pi-web-access/package.json")), "dist", "mcp-cli.js")],
          env: { PI_CODING_AGENT_DIR: directory, SEARXNG_BASE_URL: endpoint.toString() },
          cwd: directory, stderr: "ignore", maxBufferSize: FRAME_SIZE,
        });
        const bounded = AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]);
        await client.connect(transport, { signal: bounded, timeout: TIMEOUT_MS });
        const result = await client.callTool({ name: WEB_SEARCH, arguments: {
          query, provider: PROVIDER, numResults: limit, includeContent: false,
        } }, undefined, { signal: bounded, timeout: TIMEOUT_MS });
        bounded.throwIfAborted();
        const parts = Array.isArray(result.content) ? result.content : [];
        const text = parts.flatMap((part) => part?.type === "text" && typeof part.text === "string" ? [part.text] : []).join("\n");
        if (result.isError || !text.trim() || /^Error:/u.test(text)) {
          throw createSdkError(ErrorCode.TransportError, "errors.web_search_invalid_reply");
        }
        // The stdio contract exposes formatted text. The host treats every
        // snippet and link in that text as untrusted evidence.
        return text.split("\n---\nFull search results are stored", 1)[0]!;
      } finally {
        await client.close();
        await rm(directory, { recursive: true, force: true, maxRetries: 2 });
      }
    },
  };
}

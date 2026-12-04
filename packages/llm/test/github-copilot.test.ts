import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { createChatClientFromModelSpec, resolveCopilotModel, type ModelSpec } from "../src/index.js";

const protocols = [
  { modelId: "gemini-3.8-flash", api: "openai-completions", route: "/chat/completions" },
  { modelId: "gpt-5.4-nano", api: "openai-responses", route: "/responses" },
  { modelId: "claude-fable-5", api: "anthropic-messages", route: "/v1/messages" },
] as const;

function transcript(api: typeof protocols[number]["api"], model: string) {
  if (api === "openai-completions") return [{ object: "chat.completion.chunk", id: "fixture", model,
    choices: [{ index: 0, delta: { role: "assistant", content: "Result" }, finish_reason: null }] },
  { object: "chat.completion.chunk", id: "fixture", model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    usage: { prompt_tokens: 14, completion_tokens: 6, total_tokens: 20, prompt_tokens_details: { cached_tokens: 4 } } }];
  if (api === "openai-responses") {
    const initial = { id: "msg_fixture", type: "message", role: "assistant", status: "in_progress", content: [] };
    const item = { ...initial, status: "completed", content: [{ type: "output_text", text: "Result", annotations: [] }] };
    return [{ type: "response.created", response: { id: "fixture", status: "in_progress", model, output: [] } },
      { type: "response.output_item.added", output_index: 0, item: initial },
      { type: "response.output_text.delta", item_id: "msg_fixture", output_index: 0, content_index: 0, delta: "Result" },
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response: { id: "fixture", status: "completed", model, output: [item],
        usage: { input_tokens: 14, output_tokens: 6, total_tokens: 20, input_tokens_details: { cached_tokens: 4 } } } }];
  }
  return [{ type: "message_start", message: { id: "fixture", type: "message", model, role: "assistant", content: [], stop_reason: null,
    usage: { input_tokens: 10, cache_read_input_tokens: 4, output_tokens: 0 } } },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Result" } },
  { type: "content_block_stop", index: 0 }, { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 6 } },
  { type: "message_stop" }];
}

describe("Copilot chat transports", () => {
  it.each(protocols)("uses the pinned catalog's $api transport and extracts usage", async ({ modelId, api, route }) => {
    const access: { authorization?: string; path: string; body: unknown }[] = [];
    const server = createServer(async (req, res) => {
      let input = "";
      for await (const piece of req) input += piece;
      access.push({ ...(req.headers.authorization ? { authorization: req.headers.authorization } : {}),
        path: new URL(req.url ?? "/", "http://fixture.invalid").pathname, body: JSON.parse(input) as unknown });
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const event of transcript(api, modelId)) {
        res.write(`${"type" in event ? `event: ${event.type}\n` : ""}data: ${JSON.stringify(event)}\n\n`);
      }
      res.end("data: [DONE]\n\n");
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const model: ModelSpec = { providerId: "test-copilot", providerKind: "copilot", modelId,
        baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, apiKey: "fixture-copilot-token" };
      expect((await resolveCopilotModel(model)).api).toBe(api);
      const response = await createChatClientFromModelSpec(model).complete({ model, maxTokens: 128,
        messages: [{ role: "system", content: "Review" }, { role: "user", content: "Sample" }], useModelRequestOverrides: false });
      expect(response).toMatchObject({ providerId: "test-copilot", modelId, content: "Result", usage: {
        promptTokens: 14, completionTokens: 6, totalTokens: 20, cachedPromptTokens: 4,
      } });
      expect(access).toMatchObject([{ authorization: "Bearer fixture-copilot-token", path: route, body: { model: modelId, stream: true } }]);
    } finally {
      server.closeAllConnections();
      await new Promise<void>(resolve => { server.close(() => { resolve(); }); });
    }
  });

  it("refreshes an explicit Pi host credential file once across concurrent requests", async () => {
    const api = "openai-completions";
    const modelId = "gemini-3.8-flash";
    const keys: string[] = [];
    const authParent = resolve("build/tmp/copilot-auth-fixtures");
    await mkdir(authParent, { recursive: true });
    const directory = await mkdtemp(join(authParent, "oauth-"));
    const authFile = join(directory, "auth.json");
    await writeFile(authFile, JSON.stringify({ "github-copilot": { type: "oauth", access: "expired-access",
      refresh: "fixture-account-refresh", expires: 1 } }), { mode: 0o600 });
    const upstream = createServer(async (req, res) => {
      for await (const _segment of req) { /* consume the complete model request */ }
      keys.push(req.headers.authorization ?? "");
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const event of transcript(api, modelId)) res.write(`data: ${JSON.stringify(event)}\n\n`);
      res.end("data: [DONE]\n\n");
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const localBase = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
    let exchanges = 0;
    const network = globalThis.fetch;
    vi.stubGlobal("fetch", async (target: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const request = new Request(target, init);
      const url = new URL(request.url);
      if (url.pathname === "/copilot_internal/v2/token" && url.hostname === "api.github.com") {
        expect(request.headers.get("authorization")).toBe("Bearer fixture-account-refresh");
        exchanges++;
        return Response.json({ token: "refreshed-fixture-copilot-token", expires_at: Math.floor(Date.now() / 1000) + 7200 });
      }
      if (url.pathname === "/models" && url.hostname.endsWith(".githubcopilot.com")) {
        return Response.json({ data: [{ id: modelId, capabilities: { type: "chat" }, model_picker_enabled: true }] });
      }
      expect(url.origin).toBe(localBase);
      return network(request);
    });
    try {
      const model: ModelSpec = { providerId: "copilot-oauth", providerKind: "copilot", modelId, baseUrl: localBase, copilotAuthFile: authFile };
      const run = () => createChatClientFromModelSpec(model).complete({ model, messages: [{ role: "user", content: "Sample" }] });
      const result = await Promise.all([run(), run()]);
      expect(result.map(value => value.content)).toEqual(["Result", "Result"]);
      expect(exchanges).toBe(1);
      expect(keys).toEqual(["Bearer refreshed-fixture-copilot-token", "Bearer refreshed-fixture-copilot-token"]);
      expect(JSON.parse(await readFile(authFile, "utf8"))).toMatchObject({ "github-copilot": { access: "refreshed-fixture-copilot-token" } });
    } finally {
      vi.unstubAllGlobals();
      upstream.closeAllConnections();
      await new Promise<void>(resolveClose => { upstream.close(() => { resolveClose(); }); });
      await rm(directory, { recursive: true, force: true });
    }
  });
});

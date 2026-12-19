import { realpath, stat } from "node:fs/promises";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { normalizeContext, type Api, type Model, type ProviderResponse, type SimpleStreamOptions, type StreamFunction,
  type TranscriptContext, type Usage } from "@earendil-works/pi-ai";

import { dispatchDirectModelRequest, LlmProviderError, normalizeFinishReason, type ChatCompletionClient, type ChatCompletionInput, type ChatCompletionUsage, type ModelSpec } from "./index.js";

export type CopilotApi = "openai-completions" | "openai-responses" | "anthropic-messages";
const paths: Record<CopilotApi, string> = { "openai-completions": "/chat/completions", "openai-responses": "/responses",
  "anthropic-messages": "/v1/messages?beta=true" };
const credentialRuntimes = new Map<string, Promise<ModelRuntime>>();

function isCopilotApi(value: string): value is CopilotApi {
  return Object.hasOwn(paths, value);
}

export async function resolveCopilotModel(model: ModelSpec): Promise<Model<CopilotApi>> {
  const { GITHUB_COPILOT_MODELS } = await import("@earendil-works/pi-ai/providers/github-copilot.models");
  const item = (GITHUB_COPILOT_MODELS as Record<string, Model<Api> | undefined>)[model.modelId];
  if (!item || !isCopilotApi(item.api)) throw new LlmProviderError("The pinned Pi catalog has no chat transport for this Copilot model.");
  const baseUrl = endpointFor(model, model.baseUrl ?? item.baseUrl);
  return { ...item, api: item.api, baseUrl, contextWindow: model.contextWindow ?? item.contextWindow,
    maxTokens: model.maxOutputTokens ?? item.maxTokens };
}

function endpointFor(model: ModelSpec, value: string): string {
  const endpoint = new URL(value);
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(endpoint.hostname);
  if ((endpoint.protocol !== "https:" && !(endpoint.protocol === "http:" && loopback && (model.apiKey || model.apiKeyEnv || model.copilotAuthFile))) ||
    endpoint.username || endpoint.password || endpoint.search || endpoint.hash) throw new TypeError("Invalid GitHub Copilot endpoint.");
  return endpoint.href.replace(/\/+$/u, "");
}

function bearer(token: string | undefined): string {
  if (!token || /\s/u.test(token)) throw new LlmProviderError("The configured GitHub Copilot token is unavailable.");
  return token;
}

async function credentialRuntime(file: string): Promise<ModelRuntime> {
  const path = await realpath(file);
  const metadata = await stat(path);
  if (!metadata.isFile() || metadata.size > 1024 * 1024) throw new Error("Invalid Copilot credential file.");
  const existing = credentialRuntimes.get(path);
  if (existing) return existing;
  const loaded = import("@earendil-works/pi-coding-agent").then(({ ModelRuntime: Runtime }) => Runtime.create({
    authPath: path, modelsPath: null, refreshOnCreate: false,
  })).catch(error => { credentialRuntimes.delete(path); throw error; });
  credentialRuntimes.set(path, loaded);
  return loaded;
}

async function resolveAuthorization(model: ModelSpec, selected: Model<CopilotApi>, signal?: AbortSignal) {
  if (model.apiKey || model.apiKeyEnv || !model.copilotAuthFile) {
    return { token: bearer(model.apiKey ?? process.env[model.apiKeyEnv ?? "COPILOT_GITHUB_TOKEN"]), baseUrl: selected.baseUrl };
  }
  try {
    const runtime = await credentialRuntime(model.copilotAuthFile);
    const acquired = await runtime.getAuth(selected, signal ? { signal } : {});
    return { token: bearer(acquired?.auth.apiKey), baseUrl: endpointFor(model, model.baseUrl ?? acquired?.auth.baseUrl ?? selected.baseUrl),
      headers: acquired?.auth.headers };
  } catch {
    signal?.throwIfAborted();
    throw new LlmProviderError("The host could not load or refresh GitHub Copilot credentials.");
  }
}

export function copilotUsage(usage: Usage): ChatCompletionUsage | undefined {
  const promptTokens = usage.input + usage.cacheRead + usage.cacheWrite;
  const totalTokens = Math.max(usage.totalTokens, promptTokens + usage.output);
  return totalTokens ? { promptTokens, completionTokens: usage.output, totalTokens,
    ...(usage.cacheRead ? { cachedPromptTokens: usage.cacheRead } : {}),
    ...(usage.cacheWrite ? { cacheCreationTokens: usage.cacheWrite } : {}) } : undefined;
}

function transcript(input: ChatCompletionInput, model: Model<CopilotApi>): TranscriptContext {
  const timestamp = Date.now();
  return normalizeContext({ messages: input.messages.map(message => {
    if (message.role === "assistant") return { role: "assistant", api: model.api, model: model.id, provider: model.provider,
      content: [{ type: "text", text: message.content }], stopReason: "stop", timestamp,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
    return { role: message.role === "system" ? "system" : "user", content: message.content, timestamp };
  }) });
}

async function apiFor(api: CopilotApi) {
  switch (api) {
    case "openai-completions": return (await import("@earendil-works/pi-ai/api/openai-completions")).streamSimple;
    case "openai-responses": return (await import("@earendil-works/pi-ai/api/openai-responses")).streamSimple;
    case "anthropic-messages": return (await import("@earendil-works/pi-ai/api/anthropic-messages")).streamSimple;
  }
}

function makeCopilotRequestHeaders(model: ModelSpec, pinned: Model<CopilotApi>, hints: unknown,
  auth: Awaited<ReturnType<typeof resolveAuthorization>>): Headers {
  const headers = new Headers(pinned.headers);
  for (const [name, value] of Object.entries(auth.headers ?? {})) {
    if (value === null) headers.delete(name);
    else headers.set(name, value);
  }
  for (const [name, value] of Object.entries(model.extraHeaders ?? {})) {
    if (["authorization", "x-api-key", "host", "content-length", "proxy-authorization"].includes(name.toLowerCase())) {
      throw new TypeError("Copilot headers cannot override credentials or the target.");
    }
    headers.set(name, value);
  }
  const hint = typeof hints === "object" && hints !== null ? hints as { initiator?: unknown; vision?: unknown } : {};
  headers.set("authorization", `Bearer ${auth.token}`);
  headers.set("content-type", "application/json");
  headers.set("openai-intent", "conversation-edits");
  headers.set("x-initiator", hint.initiator === "agent" ? "agent" : "user");
  if (hint.vision === true) headers.set("copilot-vision-request", "true");
  return headers;
}

export async function forwardBuiltinCopilotRequest(model: ModelSpec, resolved: Model<CopilotApi>, serialized: string,
  maxTokens: number, hints: unknown, signal: AbortSignal, dispatch: typeof fetch): Promise<Response> {
  const value = JSON.parse(serialized) as Record<string, unknown> | null;
  if (!value || typeof value !== "object" || value.model !== model.modelId || value.stream !== true ||
    !Array.isArray(resolved.api === "openai-responses" ? value.input : value.messages)) throw new TypeError("Invalid built-in Copilot request.");
  const body: Record<string, unknown> = { ...value, ...model.extraParams, ...model.extraBody, model: model.modelId, stream: true,
    ...(resolved.api === "openai-responses" ? { input: value.input } : { messages: value.messages }), tools: value.tools };
  const limitField = resolved.api === "openai-responses" ? "max_output_tokens"
    : resolved.api === "openai-completions" && value.max_completion_tokens !== undefined ? "max_completion_tokens" : "max_tokens";
  const requested = value[limitField] ?? maxTokens;
  if (typeof requested !== "number" || !Number.isSafeInteger(requested) || requested < 1) throw new TypeError("Invalid Copilot output token limit.");
  for (const field of ["max_tokens", "max_completion_tokens", "max_output_tokens"]) delete body[field];
  body[limitField] = Math.min(requested, maxTokens);
  const deadline = model.timeoutMs ? AbortSignal.any([signal, AbortSignal.timeout(model.timeoutMs)]) : signal;
  const auth = await resolveAuthorization(model, resolved, deadline);
  const target = new URL(`${auth.baseUrl}${paths[resolved.api]}`);
  return dispatch(target, { method: "POST", headers: makeCopilotRequestHeaders(model, resolved, hints, auth),
    body: JSON.stringify(body), signal: deadline, redirect: "error" });
}

export function createCopilotChatClient(): ChatCompletionClient {
  return {
    async complete(input) {
      const pinned = await resolveCopilotModel(input.model);
      const invoke = await apiFor(pinned.api) as StreamFunction<CopilotApi, SimpleStreamOptions>;
      const signal = input.model.timeoutMs ? AbortSignal.any([...(input.signal ? [input.signal] : []), AbortSignal.timeout(input.model.timeoutMs)]) : input.signal;
      signal?.throwIfAborted();
      const auth = await resolveAuthorization(input.model, pinned, signal);
      const model = { ...pinned, baseUrl: auth.baseUrl };
      const last = input.messages.at(-1);
      const headers = Object.fromEntries(makeCopilotRequestHeaders(input.model, model,
        { initiator: last && last.role !== "user" ? "agent" : "user" }, auth));
      let http: ProviderResponse | undefined;
      const result = await invoke(model, transcript(input, model), {
        apiKey: auth.token, headers,
        fetch: (url, request) => dispatchDirectModelRequest(input, () => fetch(url, { ...request, redirect: "error" })),
        ...(signal ? { signal } : {}), ...(input.maxTokens === undefined ? {} : { maxTokens: input.maxTokens }),
        ...(input.temperature === undefined ? {} : { temperature: input.temperature }),
        onResponse: response => { http = response; },
      }).result();
      signal?.throwIfAborted();
      if (result.stopReason === "error" || result.stopReason === "aborted") {
        const status = http?.status;
        const retryAfter = http?.headers["retry-after"];
        throw new LlmProviderError(status ? `GitHub Copilot returned ${status}.` : "GitHub Copilot transport failed.", {
          ...(status === undefined ? {} : { status }), ...(retryAfter ? { retryAfter } : {}),
        });
      }
      const reasoning = result.content.flatMap(block => block.type === "thinking" && !block.redacted ? [block.thinking] : []).join("");
      const usage = copilotUsage(result.usage);
      const finishReason = normalizeFinishReason(result.stopReason);
      return { providerId: input.model.providerId, modelId: input.model.modelId,
        content: result.content.flatMap(block => block.type === "text" ? [block.text] : []).join(""),
        ...(reasoning ? { reasoningContent: reasoning } : {}), ...(finishReason ? { finishReason } : {}),
        ...(usage ? { usage } : {}), raw: result };
    },
  };
}

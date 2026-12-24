import { randomUUID } from "node:crypto";

import { createOpenAiCompatibleProvider } from "@aicr/plugin-model-openai-compatible";
import {
  createSdkError,
  definePlugin,
  ErrorCode,
  Port,
  RetryClass,
  type ContributionId,
  type Failure,
} from "@aicr/plugin-sdk";
import type {
  CacheUsage,
  ChainCandidate,
  ChainPolicy,
  ModelCaps,
  ModelCatalog,
  ModelDescriptor,
  ModelFrame,
  ModelProvider,
  ModelReply,
} from "@aicr/plugin-sdk/contracts/model";
import { computeRetryDelayMs, parseRetryAfterMs } from "@aicr/runtime";

export type ProviderKind =
  | "openai_compatible"
  | "ollama"
  | "azure_openai"
  | "anthropic"
  | "google_ai_studio"
  | "vertex_ai"
  | "bedrock"
  | "copilot";

export interface ProviderEndpointConfig {
  readonly kind: ProviderKind;
  readonly baseUrl?: string;
  readonly apiKey?: string;
  readonly apiVersion?: string;
  readonly anthropicVersion?: string;
  readonly anthropicBeta?: readonly string[];
  readonly awsRegion?: string;
  readonly vertexProject?: string;
  readonly vertexLocation?: string;
  readonly getAccessToken?: () => Promise<string>;
  readonly defaultHeaders?: Readonly<Record<string, string>>;
  readonly inputPerMTokMicros?: number;
  readonly outputPerMTokMicros?: number;
  readonly cacheReadPerMTokMicros?: number;
  readonly cacheWritePerMTokMicros?: number;
  readonly fetchImpl?: typeof fetch;
}

function classifyProviderHttpError(status: number | undefined, body: string, retryAfterHeader?: string | null, nowMs = Date.now()): Failure {
  const lower = body.toLowerCase();
  if (status === 401 || status === 403) {
    return { code: ErrorCode.Denied, messageKey: "errors.model_auth_denied", retryClass: RetryClass.Permanent, args: { status: status ?? 0 } };
  }
  if (status === 402 || lower.includes("insufficient_quota") || lower.includes("credit balance") || lower.includes("quota exceeded")) {
    return { code: ErrorCode.QuotaExceeded, messageKey: "errors.model_quota_exhausted", retryClass: RetryClass.Quota, args: { status: status ?? 0 } };
  }
  if (status === 400 && (lower.includes("context") || lower.includes("too many tokens") || lower.includes("prompt is too long"))) {
    return { code: ErrorCode.ContextOverflow, messageKey: "errors.model_context_overflow", retryClass: RetryClass.Permanent, args: {} };
  }
  if (status === 429) {
    const retryAfterMs = parseRetryAfterMs(retryAfterHeader, nowMs);
    return {
      code: ErrorCode.RateLimited,
      messageKey: "errors.model_rate_limited",
      retryClass: RetryClass.Transient,
      args: {},
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    };
  }
  if (status === undefined || status === 408 || status >= 500) {
    return { code: ErrorCode.TransportError, messageKey: "errors.model_upstream_unavailable", retryClass: RetryClass.Transient, args: { status: status ?? 0 } };
  }
  return { code: ErrorCode.InvalidContract, messageKey: "errors.model_bad_request", retryClass: RetryClass.Permanent, args: { status } };
}

function computeCostMicros(
  usage: { readonly inputTokens?: number; readonly outputTokens?: number; readonly cacheReadTokens?: number; readonly cacheWriteTokens?: number },
  pricing: { readonly inputPerMTokMicros?: number; readonly outputPerMTokMicros?: number; readonly cacheReadPerMTokMicros?: number; readonly cacheWritePerMTokMicros?: number },
): number | undefined {
  if (
    usage.inputTokens === undefined ||
    usage.outputTokens === undefined ||
    pricing.inputPerMTokMicros === undefined ||
    pricing.outputPerMTokMicros === undefined
  ) {
    return undefined;
  }
  const read = Math.min(usage.inputTokens, usage.cacheReadTokens ?? 0);
  const write = Math.min(Math.max(0, usage.inputTokens - read), usage.cacheWriteTokens ?? 0);
  const ordinary = Math.max(0, usage.inputTokens - read - write);
  const readRate = pricing.cacheReadPerMTokMicros ?? pricing.inputPerMTokMicros;
  const writeRate = pricing.cacheWritePerMTokMicros ?? pricing.inputPerMTokMicros;
  return Math.round(
    (ordinary * pricing.inputPerMTokMicros +
      read * readRate +
      write * writeRate +
      usage.outputTokens * pricing.outputPerMTokMicros) /
      1_000_000,
  );
}

async function* replyToFrames(reply: ModelReply): AsyncIterable<ModelFrame> {
  let seq = 1;
  yield { requestId: reply.requestId, seq: seq++, kind: "started" };
  if (reply.reasoning) yield { requestId: reply.requestId, seq: seq++, kind: "reasoning_delta", content: reply.reasoning };
  if (reply.content) yield { requestId: reply.requestId, seq: seq++, kind: "text_delta", content: reply.content };
  for (const tc of reply.toolCalls) {
    yield { requestId: reply.requestId, seq: seq++, kind: "tool_call", toolCallId: tc.id, toolName: tc.name, toolArgs: tc.args };
  }
  if (reply.usage) yield { requestId: reply.requestId, seq: seq++, kind: "usage", usage: reply.usage };
  yield { requestId: reply.requestId, seq, kind: "completed", finishReason: reply.finishReason };
}

/**
 * Anthropic Messages API provider (fixes pre-refactor gap: adds cache_read + cache_creation
 * into inputTokens AND always synthesizes totalTokens = inputTokens + outputTokens!).
 */
export function createAnthropicProvider(config: ProviderEndpointConfig): ModelProvider {
  const fetchImpl = config.fetchImpl ?? globalThis.fetch;
  const endpoint = `${(config.baseUrl ?? "https://api.anthropic.com").replace(/\/+$/u, "")}/v1/messages`;

  function normalizeAnthropicUsage(raw: Record<string, unknown> | undefined): CacheUsage {
    if (!raw) return { usageMissing: true };
    const baseInput = typeof raw["input_tokens"] === "number" ? raw["input_tokens"] : undefined;
    const outputTokens = typeof raw["output_tokens"] === "number" ? raw["output_tokens"] : undefined;
    const cacheReadTokens = typeof raw["cache_read_input_tokens"] === "number" ? raw["cache_read_input_tokens"] : undefined;
    const cacheWriteTokens = typeof raw["cache_creation_input_tokens"] === "number" ? raw["cache_creation_input_tokens"] : undefined;
    // Per context-cache.md: Anthropic reports cache read/write separately from input_tokens, so total input = base + read + write!
    const inputTokens =
      baseInput !== undefined ? baseInput + (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0) : undefined;
    const totalTokens =
      inputTokens !== undefined && outputTokens !== undefined ? inputTokens + outputTokens : undefined;
    const costMicros = computeCostMicros(
      {
        ...(inputTokens !== undefined ? { inputTokens } : {}),
        ...(outputTokens !== undefined ? { outputTokens } : {}),
        ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
        ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
      },
      config,
    );
    return {
      ...(inputTokens !== undefined ? { inputTokens } : {}),
      ...(outputTokens !== undefined ? { outputTokens } : {}),
      ...(totalTokens !== undefined ? { totalTokens } : {}),
      ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
      ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
      ...(costMicros !== undefined ? { costMicros, currency: "USD" } : {}),
    };
  }

  const provider: ModelProvider = {
    async capabilities(): Promise<ModelCaps> {
      return {
        streaming: true,
        tools: true,
        structuredOutput: true,
        vision: true,
        cache: { supportsPromptCache: true, supportsCacheWrite: true, minPrefixTokens: 1024 },
      };
    },
    async validate(req) {
      return !req.modelRef ? ["modelRef required"] : [];
    },
    async complete(request, call): Promise<ModelReply> {
      const systemTexts = request.messages.filter((m) => m.role === "system").map((m) => m.content);
      const nonSystem = request.messages
        .filter((m) => m.role !== "system")
        .map((m) => ({
          role: m.role === "tool" ? "user" : m.role,
          content:
            m.role === "tool"
              ? [{ type: "tool_result", tool_use_id: m.toolCallId ?? "", content: m.content }]
              : m.content,
        }));
      const useCacheControl = Boolean(request.cacheHint?.stablePrefixSegments);
      const body: Record<string, unknown> = {
        model: request.modelRef,
        max_tokens: request.limits.maxTokens ?? 4096,
        messages: nonSystem,
        ...(systemTexts.length > 0
          ? {
              system: systemTexts.map((t, idx) => ({
                type: "text",
                text: t,
                ...(useCacheControl && idx === systemTexts.length - 1 ? { cache_control: { type: "ephemeral" } } : {}),
              })),
            }
          : {}),
        ...(request.tools && request.tools.length > 0
          ? {
              tools: request.tools.map((t) => ({
                name: t.name,
                description: t.description,
                input_schema: t.inputSchema,
              })),
            }
          : {}),
      };
      const headers: Record<string, string> = {
        "content-type": "application/json",
        "anthropic-version": config.anthropicVersion ?? "2023-06-01",
        ...(config.apiKey ? { "x-api-key": config.apiKey } : {}),
        ...(config.anthropicBeta && config.anthropicBeta.length > 0 ? { "anthropic-beta": config.anthropicBeta.join(",") } : {}),
        ...(config.defaultHeaders ?? {}),
      };
      const resp = await fetchImpl(endpoint, { method: "POST", headers, body: JSON.stringify(body), signal: call.signal });
      if (!resp.ok) {
        const errText = await resp.text().catch(() => "");
        const f = classifyProviderHttpError(resp.status, errText, resp.headers.get("retry-after"));
        throw createSdkError(f.code, f.messageKey, { args: f.args, ...(f.retryAfterMs !== undefined ? { retryAfterMs: f.retryAfterMs } : {}) });
      }
      const json = (await resp.json()) as {
        readonly id?: string;
        readonly stop_reason?: string;
        readonly content?: readonly { readonly type?: string; readonly text?: string; readonly id?: string; readonly name?: string; readonly input?: unknown }[];
        readonly usage?: Record<string, unknown>;
      };
      const texts: string[] = [];
      const toolCalls: { readonly id: string; readonly name: string; readonly args: unknown }[] = [];
      for (const blk of json.content ?? []) {
        if (blk.type === "text" && typeof blk.text === "string") texts.push(blk.text);
        if (blk.type === "tool_use" && blk.name) {
          toolCalls.push({ id: blk.id ?? `tu-${toolCalls.length}`, name: blk.name, args: blk.input ?? {} });
        }
      }
      const finishReason: ModelReply["finishReason"] =
        json.stop_reason === "tool_use" ? "tool_calls" : json.stop_reason === "max_tokens" ? "length" : "stop";
      return {
        requestId: json.id ?? `ant-${randomUUID()}`,
        content: texts.join(""),
        toolCalls,
        finishReason,
        usage: normalizeAnthropicUsage(json.usage),
      };
    },
    async *stream(request, call) {
      yield* replyToFrames(await provider.complete(request, call));
    },
    async classifyError(input) {
      return classifyProviderHttpError(input.status, input.body ?? "");
    },
    async normalizeUsage(input) {
      return normalizeAnthropicUsage(input.raw as Record<string, unknown> | undefined);
    },
  };
  return provider;
}

/**
 * Google AI Studio & Vertex AI Gemini provider (unified Gemini generateContent protocol
 * with x-goog-api-key for AI Studio and Bearer OAuth accessToken for Vertex AI).
 */
export function createGeminiProvider(config: ProviderEndpointConfig): ModelProvider {
  const fetchImpl = config.fetchImpl ?? globalThis.fetch;
  const isVertex = config.kind === "vertex_ai";

  function normalizeGeminiUsage(raw: Record<string, unknown> | undefined): CacheUsage {
    if (!raw) return { usageMissing: true };
    const inputTokens = typeof raw["promptTokenCount"] === "number" ? raw["promptTokenCount"] : undefined;
    const outputTokens = typeof raw["candidatesTokenCount"] === "number" ? raw["candidatesTokenCount"] : undefined;
    const reasoningTokens = typeof raw["thoughtsTokenCount"] === "number" ? raw["thoughtsTokenCount"] : undefined;
    const cacheReadTokens = typeof raw["cachedContentTokenCount"] === "number" ? raw["cachedContentTokenCount"] : undefined;
    const totalTokens =
      typeof raw["totalTokenCount"] === "number"
        ? raw["totalTokenCount"]
        : inputTokens !== undefined && outputTokens !== undefined
          ? inputTokens + outputTokens
          : undefined;
    const costMicros = computeCostMicros(
      {
        ...(inputTokens !== undefined ? { inputTokens } : {}),
        ...(outputTokens !== undefined ? { outputTokens } : {}),
        ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
      },
      config,
    );
    return {
      ...(inputTokens !== undefined ? { inputTokens } : {}),
      ...(outputTokens !== undefined ? { outputTokens } : {}),
      ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
      ...(totalTokens !== undefined ? { totalTokens } : {}),
      ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
      ...(costMicros !== undefined ? { costMicros, currency: "USD" } : {}),
    };
  }

  const provider: ModelProvider = {
    async capabilities(): Promise<ModelCaps> {
      return {
        streaming: true,
        tools: true,
        structuredOutput: true,
        vision: true,
        cache: { supportsPromptCache: true, supportsCacheWrite: false, minPrefixTokens: 2048 },
      };
    },
    async validate(req) {
      return !req.modelRef ? ["modelRef required"] : [];
    },
    async complete(request, call): Promise<ModelReply> {
      const modelName = request.modelRef.replace(/^models\//u, "");
      const url = isVertex
        ? `${(config.baseUrl ?? `https://${config.vertexLocation ?? "us-central1"}-aiplatform.googleapis.com`).replace(/\/+$/u, "")}/v1/projects/${encodeURIComponent(config.vertexProject ?? "default")}/locations/${encodeURIComponent(config.vertexLocation ?? "us-central1")}/publishers/google/models/${encodeURIComponent(modelName)}:generateContent`
        : `${(config.baseUrl ?? "https://generativelanguage.googleapis.com/v1beta").replace(/\/+$/u, "")}/models/${encodeURIComponent(modelName)}:generateContent`;

      const systemText = request.messages.filter((m) => m.role === "system").map((m) => m.content).join("\n\n");
      const contents = request.messages
        .filter((m) => m.role !== "system")
        .map((m) => ({
          role: m.role === "assistant" ? "model" : "user",
          parts: [{ text: m.content }],
        }));
      const headers: Record<string, string> = {
        "content-type": "application/json",
        ...(config.defaultHeaders ?? {}),
      };
      if (isVertex) {
        const token = (await config.getAccessToken?.()) ?? config.apiKey;
        if (token) headers["authorization"] = `Bearer ${token}`;
      } else if (config.apiKey) {
        headers["x-goog-api-key"] = config.apiKey;
      }

      const resp = await fetchImpl(url, {
        method: "POST",
        headers,
        body: JSON.stringify({
          ...(systemText ? { systemInstruction: { parts: [{ text: systemText }] } } : {}),
          contents,
          ...(request.limits.maxTokens ? { generationConfig: { maxOutputTokens: request.limits.maxTokens } } : {}),
        }),
        signal: call.signal,
      });
      if (!resp.ok) {
        const errText = await resp.text().catch(() => "");
        const f = classifyProviderHttpError(resp.status, errText, resp.headers.get("retry-after"));
        throw createSdkError(f.code, f.messageKey, { args: f.args, ...(f.retryAfterMs !== undefined ? { retryAfterMs: f.retryAfterMs } : {}) });
      }
      const json = (await resp.json()) as {
        readonly candidates?: readonly {
          readonly finishReason?: string;
          readonly content?: { readonly parts?: readonly { readonly text?: string; readonly functionCall?: { readonly name: string; readonly args?: unknown } }[] };
        }[];
        readonly usageMetadata?: Record<string, unknown>;
      };
      const parts = json.candidates?.[0]?.content?.parts ?? [];
      const text = parts.filter((p) => typeof p.text === "string").map((p) => p.text!).join("");
      const toolCalls = parts
        .filter((p) => p.functionCall)
        .map((p, idx) => ({ id: `gfc-${idx}`, name: p.functionCall!.name, args: p.functionCall!.args ?? {} }));
      return {
        requestId: `gem-${randomUUID()}`,
        content: text,
        toolCalls,
        finishReason: toolCalls.length > 0 ? "tool_calls" : "stop",
        usage: normalizeGeminiUsage(json.usageMetadata),
      };
    },
    async *stream(request, call) {
      yield* replyToFrames(await provider.complete(request, call));
    },
    async classifyError(input) {
      return classifyProviderHttpError(input.status, input.body ?? "");
    },
    async normalizeUsage(input) {
      return normalizeGeminiUsage(input.raw as Record<string, unknown> | undefined);
    },
  };
  return provider;
}

/**
 * AWS Bedrock Converse HTTP adapter (supports Converse JSON endpoint + cacheRead/Write normalization).
 */
export function createBedrockProvider(config: ProviderEndpointConfig): ModelProvider {
  const fetchImpl = config.fetchImpl ?? globalThis.fetch;
  const region = config.awsRegion ?? "us-east-1";

  function normalizeBedrockUsage(raw: Record<string, unknown> | undefined): CacheUsage {
    if (!raw) return { usageMissing: true };
    const inputTokens = typeof raw["inputTokens"] === "number" ? raw["inputTokens"] : undefined;
    const outputTokens = typeof raw["outputTokens"] === "number" ? raw["outputTokens"] : undefined;
    const cacheReadTokens = typeof raw["cacheReadInputTokens"] === "number" ? raw["cacheReadInputTokens"] : undefined;
    const cacheWriteTokens = typeof raw["cacheWriteInputTokens"] === "number" ? raw["cacheWriteInputTokens"] : undefined;
    const totalTokens =
      typeof raw["totalTokens"] === "number"
        ? raw["totalTokens"]
        : inputTokens !== undefined && outputTokens !== undefined
          ? inputTokens + outputTokens
          : undefined;
    const costMicros = computeCostMicros(
      {
        ...(inputTokens !== undefined ? { inputTokens } : {}),
        ...(outputTokens !== undefined ? { outputTokens } : {}),
        ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
        ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
      },
      config,
    );
    return {
      ...(inputTokens !== undefined ? { inputTokens } : {}),
      ...(outputTokens !== undefined ? { outputTokens } : {}),
      ...(totalTokens !== undefined ? { totalTokens } : {}),
      ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
      ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
      ...(costMicros !== undefined ? { costMicros, currency: "USD" } : {}),
    };
  }

  const provider: ModelProvider = {
    async capabilities(): Promise<ModelCaps> {
      return {
        streaming: true,
        tools: true,
        structuredOutput: true,
        vision: true,
        cache: { supportsPromptCache: true, supportsCacheWrite: true, minPrefixTokens: 1024 },
      };
    },
    async validate(req) {
      return !req.modelRef ? ["modelRef required"] : [];
    },
    async complete(request, call): Promise<ModelReply> {
      const base = (config.baseUrl ?? `https://bedrock-runtime.${region}.amazonaws.com`).replace(/\/+$/u, "");
      const url = `${base}/model/${encodeURIComponent(request.modelRef)}/converse`;
      const system = request.messages.filter((m) => m.role === "system").map((m) => ({ text: m.content }));
      const messages = request.messages
        .filter((m) => m.role !== "system")
        .map((m) => ({ role: m.role === "assistant" ? "assistant" : "user", content: [{ text: m.content }] }));
      const resp = await fetchImpl(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {}),
          ...(config.defaultHeaders ?? {}),
        },
        body: JSON.stringify({
          ...(system.length > 0 ? { system } : {}),
          messages,
          ...(request.limits.maxTokens ? { inferenceConfig: { maxTokens: request.limits.maxTokens } } : {}),
        }),
        signal: call.signal,
      });
      if (!resp.ok) {
        const errText = await resp.text().catch(() => "");
        const f = classifyProviderHttpError(resp.status, errText, resp.headers.get("retry-after"));
        throw createSdkError(f.code, f.messageKey, { args: f.args, ...(f.retryAfterMs !== undefined ? { retryAfterMs: f.retryAfterMs } : {}) });
      }
      const json = (await resp.json()) as {
        readonly stopReason?: string;
        readonly output?: { readonly message?: { readonly content?: readonly { readonly text?: string; readonly toolUse?: { readonly toolUseId: string; readonly name: string; readonly input?: unknown } }[] } };
        readonly usage?: Record<string, unknown>;
      };
      const blocks = json.output?.message?.content ?? [];
      const text = blocks.filter((b) => typeof b.text === "string").map((b) => b.text!).join("");
      const toolCalls = blocks
        .filter((b) => b.toolUse)
        .map((b) => ({ id: b.toolUse!.toolUseId, name: b.toolUse!.name, args: b.toolUse!.input ?? {} }));
      return {
        requestId: `bdr-${randomUUID()}`,
        content: text,
        toolCalls,
        finishReason: json.stopReason === "tool_use" ? "tool_calls" : "stop",
        usage: normalizeBedrockUsage(json.usage),
      };
    },
    async *stream(request, call) {
      yield* replyToFrames(await provider.complete(request, call));
    },
    async classifyError(input) {
      return classifyProviderHttpError(input.status, input.body ?? "");
    },
    async normalizeUsage(input) {
      return normalizeBedrockUsage(input.raw as Record<string, unknown> | undefined);
    },
  };
  return provider;
}

/**
 * Factory creating any of the 8 existing AICR model providers through the unified SDK ModelProvider port.
 */
export function createModelProviderForKind(config: ProviderEndpointConfig): ModelProvider {
  switch (config.kind) {
    case "openai_compatible":
      return createOpenAiCompatibleProvider({
        baseUrl: config.baseUrl ?? "https://api.openai.com",
        ...(config.apiKey ? { apiKey: config.apiKey } : {}),
        ...(config.defaultHeaders ? { defaultHeaders: config.defaultHeaders } : {}),
        ...(config.inputPerMTokMicros !== undefined ? { inputPerMTokMicros: config.inputPerMTokMicros } : {}),
        ...(config.outputPerMTokMicros !== undefined ? { outputPerMTokMicros: config.outputPerMTokMicros } : {}),
        ...(config.cacheReadPerMTokMicros !== undefined ? { cacheReadPerMTokMicros: config.cacheReadPerMTokMicros } : {}),
        ...(config.fetchImpl ? { fetchImpl: config.fetchImpl } : {}),
      });
    case "ollama":
      return createOpenAiCompatibleProvider({
        baseUrl: config.baseUrl ?? "http://127.0.0.1:11434",
        inputPerMTokMicros: config.inputPerMTokMicros ?? 0,
        outputPerMTokMicros: config.outputPerMTokMicros ?? 0,
        ...(config.defaultHeaders ? { defaultHeaders: config.defaultHeaders } : {}),
        ...(config.fetchImpl ? { fetchImpl: config.fetchImpl } : {}),
      });
    case "azure_openai": {
      const fetchImpl = config.fetchImpl ?? globalThis.fetch;
      const apiVersion = config.apiVersion ?? "2024-06-01";
      const azureFetch: typeof fetch = (url, init) => {
        const parsed = new URL(String(url));
        parsed.searchParams.set("api-version", apiVersion);
        const headers = new Headers(init?.headers);
        headers.delete("authorization");
        if (config.apiKey) headers.set("api-key", config.apiKey);
        return fetchImpl(parsed.toString(), { ...init, headers });
      };
      return createOpenAiCompatibleProvider({
        baseUrl: config.baseUrl ?? "https://example.openai.azure.com/openai/deployments/default",
        ...(config.defaultHeaders ? { defaultHeaders: config.defaultHeaders } : {}),
        ...(config.inputPerMTokMicros !== undefined ? { inputPerMTokMicros: config.inputPerMTokMicros } : {}),
        ...(config.outputPerMTokMicros !== undefined ? { outputPerMTokMicros: config.outputPerMTokMicros } : {}),
        fetchImpl: azureFetch,
      });
    }
    case "copilot": {
      const fetchImpl = config.fetchImpl ?? globalThis.fetch;
      const copilotFetch: typeof fetch = async (url, init) => {
        const token = (await config.getAccessToken?.()) ?? config.apiKey;
        const headers = new Headers(init?.headers);
        if (token) headers.set("authorization", `Bearer ${token}`);
        headers.set("copilot-integration-id", "vscode-chat");
        headers.set("editor-version", "aicr/1.0");
        headers.set("x-initiator", "agent");
        return fetchImpl(url, { ...init, headers });
      };
      const inner = createOpenAiCompatibleProvider({
        baseUrl: config.baseUrl ?? "https://api.githubcopilot.com",
        ...(config.defaultHeaders ? { defaultHeaders: config.defaultHeaders } : {}),
        ...(config.inputPerMTokMicros !== undefined ? { inputPerMTokMicros: config.inputPerMTokMicros } : {}),
        ...(config.outputPerMTokMicros !== undefined ? { outputPerMTokMicros: config.outputPerMTokMicros } : {}),
        fetchImpl: copilotFetch,
      });
      return {
        ...inner,
        async normalizeUsage(input): Promise<CacheUsage> {
          // Per context-cache.md: Copilot Pi usage sums input + cacheRead + cacheWrite
          const raw = input.raw as { readonly input?: number; readonly output?: number; readonly cacheRead?: number; readonly cacheWrite?: number } | undefined;
          if (raw && typeof raw.input === "number") {
            const inputTokens = raw.input + (raw.cacheRead ?? 0) + (raw.cacheWrite ?? 0);
            const outputTokens = raw.output ?? 0;
            return {
              inputTokens,
              outputTokens,
              totalTokens: inputTokens + outputTokens,
              ...(raw.cacheRead !== undefined ? { cacheReadTokens: raw.cacheRead } : {}),
              ...(raw.cacheWrite !== undefined ? { cacheWriteTokens: raw.cacheWrite } : {}),
            };
          }
          return inner.normalizeUsage(input, {} as never);
        },
      };
    }
    case "anthropic":
      return createAnthropicProvider(config);
    case "google_ai_studio":
    case "vertex_ai":
      return createGeminiProvider(config);
    case "bedrock":
      return createBedrockProvider(config);
  }
}

// ---------------------------------------------------------------------------
// Built-in Model Catalog & Chain Fallback Policy
// ---------------------------------------------------------------------------

export const DEFAULT_MODEL_DESCRIPTORS: readonly ModelDescriptor[] = [
  {
    provider: "openai_compatible",
    modelId: "gpt-4o-mini",
    protocol: "openai-completions",
    contextWindow: 128_000,
    maxOutputTokens: 16_384,
    supportsTools: true,
    supportsReasoning: false,
    supportsStructuredOutput: true,
    inputModalities: ["text", "image"],
    cacheCaps: { supportsPromptCache: true, supportsCacheWrite: false, minPrefixTokens: 1024 },
    priceVersion: "2026-04",
    inputPerMTokMicros: 150_000,
    outputPerMTokMicros: 600_000,
    cacheReadPerMTokMicros: 75_000,
  },
  {
    provider: "anthropic",
    modelId: "claude-sonnet-4-5",
    protocol: "anthropic-messages",
    contextWindow: 200_000,
    maxOutputTokens: 16_384,
    supportsTools: true,
    supportsReasoning: true,
    supportsStructuredOutput: true,
    inputModalities: ["text", "image"],
    cacheCaps: { supportsPromptCache: true, supportsCacheWrite: true, minPrefixTokens: 1024 },
    priceVersion: "2026-04",
    inputPerMTokMicros: 3_000_000,
    outputPerMTokMicros: 15_000_000,
    cacheReadPerMTokMicros: 300_000,
    cacheWritePerMTokMicros: 3_750_000,
  },
  {
    provider: "google_ai_studio",
    modelId: "gemini-2.5-pro",
    protocol: "google-generative-ai",
    contextWindow: 1_048_576,
    maxOutputTokens: 65_536,
    supportsTools: true,
    supportsReasoning: true,
    supportsStructuredOutput: true,
    inputModalities: ["text", "image"],
    cacheCaps: { supportsPromptCache: true, supportsCacheWrite: false, minPrefixTokens: 2048 },
    priceVersion: "2026-04",
    inputPerMTokMicros: 1_250_000,
    outputPerMTokMicros: 10_000_000,
    cacheReadPerMTokMicros: 312_500,
  },
  {
    provider: "ollama",
    modelId: "qwen2.5-coder:32b",
    protocol: "openai-completions",
    contextWindow: 32_768,
    maxOutputTokens: 8_192,
    supportsTools: true,
    supportsReasoning: false,
    supportsStructuredOutput: true,
    inputModalities: ["text"],
    cacheCaps: { supportsPromptCache: false },
    priceVersion: "2026-04",
    inputPerMTokMicros: 0,
    outputPerMTokMicros: 0,
  },
];

export function createModelCatalog(entries: readonly ModelDescriptor[] = DEFAULT_MODEL_DESCRIPTORS): ModelCatalog {
  const byKey = new Map<string, ModelDescriptor>();
  for (const d of entries) {
    byKey.set(`${d.provider}/${d.modelId}`, d);
    byKey.set(d.modelId, d);
  }
  return {
    async list(input) {
      const providerFilter = typeof input.filter?.["provider"] === "string" ? input.filter["provider"] : undefined;
      const items = entries.filter((e) => !providerFilter || e.provider === providerFilter);
      return { items, snapshot: `catalog:${entries.length}`, truncated: false };
    },
    async resolve(modelRef) {
      const found = byKey.get(modelRef);
      if (!found) {
        throw createSdkError(ErrorCode.NotFound, "errors.model_not_in_catalog", { args: { modelRef } });
      }
      return found;
    },
    async refresh(snapshot) {
      return { revision: snapshot || `rev-${entries.length}` };
    },
  };
}

export interface ChainPolicyConfig {
  readonly chains: Readonly<Record<string, readonly ChainCandidate[]>>;
  readonly catalog: ModelCatalog;
  readonly maxSameCandidateRetries?: number;
  readonly baseRetryDelayMs?: number;
  readonly maxRetryDelayMs?: number;
  readonly random?: () => number;
}

export function createChainPolicy(config: ChainPolicyConfig): ChainPolicy {
  const maxRetries = config.maxSameCandidateRetries ?? 2;
  const baseMs = config.baseRetryDelayMs ?? 500;
  const capMs = config.maxRetryDelayMs ?? 15_000;

  return {
    async expand(input) {
      return config.chains[input.chain] ?? [];
    },

    async filter(input, call) {
      const eligible: ChainCandidate[] = [];
      const excluded: { readonly candidate: ChainCandidate; readonly reasonCode: string }[] = [];
      const minContext = typeof input.requirements["minContextWindow"] === "number" ? input.requirements["minContextWindow"] : 0;
      const requireTools = Boolean(input.requirements["requireTools"]);
      const forbidRemoteCache = Boolean(input.requirements["forbidRemoteCache"]);

      for (const cand of input.candidates) {
        let desc: ModelDescriptor | undefined;
        try {
          desc = await config.catalog.resolve(`${cand.provider}/${cand.modelRef}`, call);
        } catch {
          try {
            desc = await config.catalog.resolve(cand.modelRef, call);
          } catch {
            desc = undefined;
          }
        }
        if (desc && minContext > 0 && desc.contextWindow < minContext) {
          excluded.push({ candidate: cand, reasonCode: "context_window_too_small" });
          continue;
        }
        if (desc && requireTools && !desc.supportsTools) {
          excluded.push({ candidate: cand, reasonCode: "tools_unsupported" });
          continue;
        }
        if (desc && forbidRemoteCache && desc.cacheCaps.supportsPromptCache && desc.provider !== "ollama") {
          excluded.push({ candidate: cand, reasonCode: "remote_cache_compliance_forbidden" });
          continue;
        }
        eligible.push(cand);
      }
      return { eligible, excluded };
    },

    async rank(input) {
      return [...input.eligible].sort((a, b) => a.priority - b.priority || a.modelRef.localeCompare(b.modelRef));
    },

    async next(input) {
      const lastRef = input.history[input.history.length - 1]?.modelRef;
      const allCands = Object.values(config.chains).flat();
      const currentCand = allCands.find((c) => c.modelRef === lastRef);

      // Cancelled or auth denied -> never waste retries on same candidate
      if (input.error.code === ErrorCode.Cancelled) {
        return { action: "stop", reasonCode: "cancelled" };
      }

      const sameCount = input.history.filter((h) => h.modelRef === lastRef).length;
      const isTransient =
        input.error.retryClass === RetryClass.Transient ||
        input.error.code === ErrorCode.RateLimited ||
        input.error.code === ErrorCode.TransportError;

      // Transient error (429/5xx): wait & retry same candidate while within maxRetries
      if (isTransient && currentCand && sameCount <= maxRetries) {
        const delayMs = computeRetryDelayMs({
          retryOrdinal: sameCount,
          baseMs,
          capMs,
          ...(input.error.retryAfterMs !== undefined ? { retryAfterMs: input.error.retryAfterMs } : {}),
          ...(config.random ? { random: config.random } : {}),
        });
        return { action: "wait", delayMs, candidate: currentCand, reasonCode: `retry_${input.error.code}` };
      }

      // Quota exhausted (402), ContextOverflow, Auth Denied, or exhausted retries -> switch immediately to untried candidate!
      const triedRefs = new Set(input.history.map((h) => h.modelRef));
      const nextCand = allCands.find((c) => !triedRefs.has(c.modelRef));
      if (nextCand) {
        return { action: "switch", candidate: nextCand, reasonCode: `fallback_from_${input.error.code}` };
      }
      return { action: "stop", reasonCode: `chain_exhausted_${input.error.code}` };
    },

    async settle(input) {
      if (input.usage.usageMissing || input.usage.inputTokens === undefined || input.usage.outputTokens === undefined) {
        return { costMicros: 0, currency: input.usage.currency ?? "USD", pricingStatus: "unknown" };
      }
      if (input.usage.costMicros !== undefined) {
        return { costMicros: input.usage.costMicros, currency: input.usage.currency ?? "USD", pricingStatus: "exact" };
      }
      return { costMicros: 0, currency: input.usage.currency ?? "USD", pricingStatus: "partial" };
    },
  };
}

export {
  loadBundledModelCatalog,
  parseModelsDevApiJson,
  resolveCatalogEntry,
  type BundledModelCatalogEntry,
  type CatalogModelStatus,
} from "./model-catalog.js";

export default definePlugin<{ readonly providers?: readonly ProviderEndpointConfig[] }>({
  async activate(ctx) {
    ctx.provide(Port.ModelCatalog, "builtin" as ContributionId, createModelCatalog());
    for (const p of ctx.config.providers ?? []) {
      const id = p.kind.replaceAll("_", "-") as ContributionId;
      ctx.provide(Port.ModelProvider, id, createModelProviderForKind(p));
    }
  },
});

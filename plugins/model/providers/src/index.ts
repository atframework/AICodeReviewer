import { createHash, createHmac, randomUUID } from "node:crypto";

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
  ModelMessage,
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
  readonly awsAccessKeyId?: string;
  readonly awsSecretAccessKey?: string;
  readonly awsSessionToken?: string;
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

async function* parseSseStream(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
): AsyncIterable<{ readonly event?: string; readonly data: string }> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let currentEvent: string | undefined;
  let dataLines: string[] = [];
  try {
    while (true) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx = buffer.indexOf("\n");
      while (idx >= 0) {
        const line = buffer.slice(0, idx).replace(/\r$/u, "");
        buffer = buffer.slice(idx + 1);
        if (line === "") {
          if (dataLines.length > 0) {
            yield { ...(currentEvent ? { event: currentEvent } : {}), data: dataLines.join("\n") };
            dataLines = [];
          }
          currentEvent = undefined;
        } else if (line.startsWith("event:")) {
          currentEvent = line.slice(6).trim();
        } else if (line.startsWith("data:")) {
          dataLines.push(line.slice(5).trimStart());
        }
        idx = buffer.indexOf("\n");
      }
    }
    if (dataLines.length > 0) {
      yield { ...(currentEvent ? { event: currentEvent } : {}), data: dataLines.join("\n") };
    }
  } finally {
    reader.releaseLock();
  }
}

function signAwsSigV4(input: {
  readonly method: string;
  readonly url: string;
  readonly region: string;
  readonly service: string;
  readonly body: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly sessionToken?: string;
  readonly nowDate?: Date;
}): Record<string, string> {
  const parsed = new URL(input.url);
  const now = input.nowDate ?? new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/gu, "");
  const dateStamp = amzDate.slice(0, 8);
  const payloadHash = createHash("sha256").update(input.body, "utf8").digest("hex");
  const canonicalHeadersList: [string, string][] = [
    ["content-type", "application/json"],
    ["host", parsed.host],
    ["x-amz-content-sha256", payloadHash],
    ["x-amz-date", amzDate],
    ...(input.sessionToken ? [["x-amz-security-token", input.sessionToken] as [string, string]] : []),
  ];
  canonicalHeadersList.sort((a, b) => a[0].localeCompare(b[0]));
  const canonicalHeaders = canonicalHeadersList.map(([k, v]) => `${k}:${v}\n`).join("");
  const signedHeaders = canonicalHeadersList.map(([k]) => k).join(";");
  const canonicalUri = parsed.pathname
    .split("/")
    .map((seg) => encodeURIComponent(decodeURIComponent(seg)))
    .join("/");
  const canonicalQuery = [...parsed.searchParams.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join("&");
  const canonicalRequest = [
    input.method.toUpperCase(),
    canonicalUri || "/",
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");
  const credentialScope = `${dateStamp}/${input.region}/${input.service}/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    createHash("sha256").update(canonicalRequest, "utf8").digest("hex"),
  ].join("\n");
  const hmac = (key: string | Buffer, data: string) => createHmac("sha256", key).update(data, "utf8").digest();
  const kDate = hmac(`AWS4${input.secretAccessKey}`, dateStamp);
  const kRegion = hmac(kDate, input.region);
  const kService = hmac(kRegion, input.service);
  const kSigning = hmac(kService, "aws4_request");
  const signature = createHmac("sha256", kSigning).update(stringToSign, "utf8").digest("hex");
  return {
    "content-type": "application/json",
    "x-amz-date": amzDate,
    "x-amz-content-sha256": payloadHash,
    ...(input.sessionToken ? { "x-amz-security-token": input.sessionToken } : {}),
    authorization: `AWS4-HMAC-SHA256 Credential=${input.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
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

function anthropicMessages(messages: readonly ModelMessage[]) {
  type ContentBlock =
    | { readonly type: "text"; readonly text: string }
    | { readonly type: "tool_use"; readonly id: string; readonly name: string; readonly input: unknown }
    | { readonly type: "tool_result"; readonly tool_use_id: string; readonly content: string };
  const result: { role: "user" | "assistant"; content: ContentBlock[] }[] = [];
  for (const message of messages) {
    if (message.role === "system") continue;
    const role = message.role === "assistant" ? "assistant" : "user";
    const blocks: ContentBlock[] = message.role === "tool"
      ? [{ type: "tool_result", tool_use_id: message.toolCallId ?? "", content: message.content }]
      : [
        ...(message.content ? [{ type: "text" as const, text: message.content }] : []),
        ...(message.toolCalls ?? []).map(({ id, name, args }) => ({ type: "tool_use" as const, id, name, input: args })),
      ];
    if (!blocks.length) continue;
    const previous = result.at(-1);
    // Consecutive tool results belong to the user turn following tool_use.
    if (previous?.role === role) previous.content.push(...blocks);
    else result.push({ role, content: blocks });
  }
  return result;
}

/**
 * Anthropic Messages API provider (fixes pre-refactor gap: adds cache_read + cache_creation
 * into inputTokens AND always synthesizes totalTokens = inputTokens + outputTokens!).
 */
export function createAnthropicProvider(config: ProviderEndpointConfig): ModelProvider {
  const fetchImpl = config.fetchImpl ?? globalThis.fetch;
  const trimmedBase = (config.baseUrl ?? "https://api.anthropic.com").replace(/\/+$/u, "");
  const endpoint = /\/messages$/u.test(trimmedBase)
    ? trimmedBase
    : /\/v\d+$/u.test(trimmedBase)
      ? `${trimmedBase}/messages`
      : `${trimmedBase}/v1/messages`;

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
      const useCacheControl = Boolean(request.cacheHint?.stablePrefixSegments);
      const body: Record<string, unknown> = {
        model: request.modelRef,
        max_tokens: request.limits.maxTokens ?? 4096,
        messages: anthropicMessages(request.messages),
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
      const resp = await fetchImpl(endpoint, { method: "POST", headers, body: JSON.stringify(body), signal: call.signal }).catch((cause: unknown) => {
        call.signal.throwIfAborted();
        throw createSdkError(ErrorCode.TransportError, "errors.model_upstream_unavailable", { retryClass: RetryClass.Transient, cause });
      });
      if (!resp.ok) {
        const errText = await resp.text().catch(() => "");
        const f = classifyProviderHttpError(resp.status, errText, resp.headers.get("retry-after"));
        throw createSdkError(f.code, f.messageKey, { args: f.args, retryClass: f.retryClass,
          ...(f.retryAfterMs !== undefined ? { retryAfterMs: f.retryAfterMs } : {}) });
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
      const systemTexts = request.messages.filter((m) => m.role === "system").map((m) => m.content);
      const useCacheControl = Boolean(request.cacheHint?.stablePrefixSegments);
      const body: Record<string, unknown> = {
        model: request.modelRef,
        max_tokens: request.limits.maxTokens ?? 4096,
        stream: true,
        messages: anthropicMessages(request.messages),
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
        accept: "text/event-stream, application/json",
        "anthropic-version": config.anthropicVersion ?? "2023-06-01",
        ...(config.apiKey ? { "x-api-key": config.apiKey } : {}),
        ...(config.anthropicBeta && config.anthropicBeta.length > 0 ? { "anthropic-beta": config.anthropicBeta.join(",") } : {}),
        ...(config.defaultHeaders ?? {}),
      };
      const resp = await fetchImpl(endpoint, { method: "POST", headers, body: JSON.stringify(body), signal: call.signal }).catch((cause: unknown) => {
        call.signal.throwIfAborted();
        throw createSdkError(ErrorCode.TransportError, "errors.model_upstream_unavailable", { retryClass: RetryClass.Transient, cause });
      });
      if (!resp.ok) {
        const errText = await resp.text().catch(() => "");
        const f = classifyProviderHttpError(resp.status, errText, resp.headers.get("retry-after"));
        throw createSdkError(f.code, f.messageKey, {
          args: f.args,
          retryClass: f.retryClass,
          ...(f.retryAfterMs !== undefined ? { retryAfterMs: f.retryAfterMs } : {}),
        });
      }
      const contentType = resp.headers.get("content-type") ?? "";
      if (!contentType.includes("text/event-stream") || !resp.body) {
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
        yield* replyToFrames({
          requestId: json.id ?? `ant-${randomUUID()}`,
          content: texts.join(""),
          toolCalls,
          finishReason,
          usage: normalizeAnthropicUsage(json.usage),
        });
        return;
      }

      let requestId = `ant-${randomUUID()}`;
      let seq = 1;
      let started = false;
      let stopReason: string | undefined;
      const usageAcc: Record<string, unknown> = {};
      const activeTools = new Map<number, { id: string; name: string; argsText: string }>();

      for await (const sse of parseSseStream(resp.body, call.signal)) {
        if (!sse.data || sse.data === "[DONE]") continue;
        let evt: Record<string, unknown>;
        try {
          evt = JSON.parse(sse.data) as Record<string, unknown>;
        } catch {
          continue;
        }
        const type = typeof evt["type"] === "string" ? evt["type"] : sse.event;
        if (type === "message_start") {
          const msg = evt["message"] as { readonly id?: string; readonly usage?: Record<string, unknown> } | undefined;
          if (msg?.id) requestId = msg.id;
          if (msg?.usage) Object.assign(usageAcc, msg.usage);
          if (!started) {
            started = true;
            yield { requestId, seq: seq++, kind: "started" };
          }
        } else if (type === "content_block_start") {
          const index = typeof evt["index"] === "number" ? evt["index"] : 0;
          const cb = evt["content_block"] as { readonly type?: string; readonly id?: string; readonly name?: string } | undefined;
          if (cb?.type === "tool_use" && cb.name) {
            activeTools.set(index, { id: cb.id ?? `tu-${index}`, name: cb.name, argsText: "" });
          }
        } else if (type === "content_block_delta") {
          if (!started) {
            started = true;
            yield { requestId, seq: seq++, kind: "started" };
          }
          const index = typeof evt["index"] === "number" ? evt["index"] : 0;
          const delta = evt["delta"] as { readonly type?: string; readonly text?: string; readonly thinking?: string; readonly partial_json?: string } | undefined;
          if (delta?.type === "text_delta" && delta.text) {
            yield { requestId, seq: seq++, kind: "text_delta", content: delta.text };
          } else if (delta?.type === "thinking_delta" && delta.thinking) {
            yield { requestId, seq: seq++, kind: "reasoning_delta", content: delta.thinking };
          } else if (delta?.type === "input_json_delta" && delta.partial_json) {
            const tc = activeTools.get(index);
            if (tc) tc.argsText += delta.partial_json;
          }
        } else if (type === "content_block_stop") {
          const index = typeof evt["index"] === "number" ? evt["index"] : 0;
          const tc = activeTools.get(index);
          if (tc) {
            activeTools.delete(index);
            let parsedArgs: unknown;
            try {
              parsedArgs = tc.argsText ? JSON.parse(tc.argsText) : {};
            } catch {
              parsedArgs = { _raw: tc.argsText };
            }
            yield { requestId, seq: seq++, kind: "tool_call", toolCallId: tc.id, toolName: tc.name, toolArgs: parsedArgs };
          }
        } else if (type === "message_delta") {
          const delta = evt["delta"] as { readonly stop_reason?: string } | undefined;
          if (delta?.stop_reason) stopReason = delta.stop_reason;
          const u = evt["usage"] as Record<string, unknown> | undefined;
          if (u) Object.assign(usageAcc, u);
        }
      }
      if (!started) yield { requestId, seq: seq++, kind: "started" };
      if (Object.keys(usageAcc).length > 0) {
        yield { requestId, seq: seq++, kind: "usage", usage: normalizeAnthropicUsage(usageAcc) };
      }
      const finishReason: ModelReply["finishReason"] =
        stopReason === "tool_use" ? "tool_calls" : stopReason === "max_tokens" ? "length" : "stop";
      yield { requestId, seq, kind: "completed", finishReason };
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

  function buildGeminiPayload(request: Parameters<ModelProvider["complete"]>[0]): Record<string, unknown> {
    const systemText = request.messages.filter((m) => m.role === "system").map((m) => m.content).join("\n\n");
    const toolNameByCallId = new Map<string, string>();
    const contents: { role: "user" | "model"; parts: Record<string, unknown>[] }[] = [];
    for (const m of request.messages) {
      if (m.role === "system") continue;
      const role = m.role === "assistant" ? "model" : "user";
      const parts: Record<string, unknown>[] = [];
      if (m.role === "tool") {
        const fnName = (m.toolCallId && toolNameByCallId.get(m.toolCallId)) ?? "tool";
        let responseObj: unknown;
        try {
          responseObj = JSON.parse(m.content);
        } catch {
          responseObj = { result: m.content };
        }
        parts.push({
          functionResponse: {
            name: fnName,
            response: typeof responseObj === "object" && responseObj !== null && !Array.isArray(responseObj)
              ? responseObj
              : { result: responseObj },
          },
        });
      } else {
        if (m.content) parts.push({ text: m.content });
        for (const tc of m.toolCalls ?? []) {
          toolNameByCallId.set(tc.id, tc.name);
          parts.push({ functionCall: { name: tc.name, args: tc.args ?? {} } });
        }
      }
      if (!parts.length) continue;
      const prev = contents.at(-1);
      if (prev?.role === role) prev.parts.push(...parts);
      else contents.push({ role, parts });
    }
    return {
      ...(systemText ? { systemInstruction: { parts: [{ text: systemText }] } } : {}),
      contents,
      ...(request.tools && request.tools.length > 0
        ? {
            tools: [
              {
                functionDeclarations: request.tools.map((t) => ({
                  name: t.name,
                  description: t.description,
                  parameters: t.inputSchema,
                })),
              },
            ],
          }
        : {}),
      ...(request.limits.maxTokens ? { generationConfig: { maxOutputTokens: request.limits.maxTokens } } : {}),
    };
  }

  function buildGeminiUrl(modelRef: string, streaming: boolean): string {
    const modelName = modelRef.replace(/^models\//u, "");
    const action = streaming ? "streamGenerateContent?alt=sse" : "generateContent";
    return isVertex
      ? `${(config.baseUrl ?? `https://${config.vertexLocation ?? "us-central1"}-aiplatform.googleapis.com`).replace(/\/+$/u, "")}/v1/projects/${encodeURIComponent(config.vertexProject ?? "default")}/locations/${encodeURIComponent(config.vertexLocation ?? "us-central1")}/publishers/google/models/${encodeURIComponent(modelName)}:${action}`
      : `${(config.baseUrl ?? "https://generativelanguage.googleapis.com/v1beta").replace(/\/+$/u, "")}/models/${encodeURIComponent(modelName)}:${action}`;
  }

  async function buildGeminiHeaders(): Promise<Record<string, string>> {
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
    return headers;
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
      const url = buildGeminiUrl(request.modelRef, false);
      const headers = await buildGeminiHeaders();
      const resp = await fetchImpl(url, {
        method: "POST",
        headers,
        body: JSON.stringify(buildGeminiPayload(request)),
        signal: call.signal,
      }).catch((cause: unknown) => {
        call.signal.throwIfAborted();
        throw createSdkError(ErrorCode.TransportError, "errors.model_upstream_unavailable", { retryClass: RetryClass.Transient, cause });
      });
      if (!resp.ok) {
        const errText = await resp.text().catch(() => "");
        const f = classifyProviderHttpError(resp.status, errText, resp.headers.get("retry-after"));
        throw createSdkError(f.code, f.messageKey, {
          args: f.args,
          retryClass: f.retryClass,
          ...(f.retryAfterMs !== undefined ? { retryAfterMs: f.retryAfterMs } : {}),
        });
      }
      const json = (await resp.json()) as {
        readonly candidates?: readonly {
          readonly finishReason?: string;
          readonly content?: { readonly parts?: readonly { readonly text?: string; readonly thought?: boolean; readonly functionCall?: { readonly name: string; readonly args?: unknown } }[] };
        }[];
        readonly usageMetadata?: Record<string, unknown>;
      };
      const parts = json.candidates?.[0]?.content?.parts ?? [];
      const text = parts.filter((p) => typeof p.text === "string" && !p.thought).map((p) => p.text!).join("");
      const reasoning = parts.filter((p) => typeof p.text === "string" && p.thought).map((p) => p.text!).join("");
      const toolCalls = parts
        .filter((p) => p.functionCall)
        .map((p, idx) => ({ id: `gfc-${idx}`, name: p.functionCall!.name, args: p.functionCall!.args ?? {} }));
      const rawFinish = json.candidates?.[0]?.finishReason;
      const finishReason: ModelReply["finishReason"] =
        toolCalls.length > 0 ? "tool_calls" : rawFinish === "MAX_TOKENS" ? "length" : "stop";
      return {
        requestId: `gem-${randomUUID()}`,
        content: text,
        ...(reasoning ? { reasoning } : {}),
        toolCalls,
        finishReason,
        usage: normalizeGeminiUsage(json.usageMetadata),
      };
    },
    async *stream(request, call) {
      const url = buildGeminiUrl(request.modelRef, true);
      const headers = { ...(await buildGeminiHeaders()), accept: "text/event-stream, application/json" };
      const resp = await fetchImpl(url, {
        method: "POST",
        headers,
        body: JSON.stringify(buildGeminiPayload(request)),
        signal: call.signal,
      }).catch((cause: unknown) => {
        call.signal.throwIfAborted();
        throw createSdkError(ErrorCode.TransportError, "errors.model_upstream_unavailable", { retryClass: RetryClass.Transient, cause });
      });
      if (!resp.ok) {
        const errText = await resp.text().catch(() => "");
        const f = classifyProviderHttpError(resp.status, errText, resp.headers.get("retry-after"));
        throw createSdkError(f.code, f.messageKey, {
          args: f.args,
          retryClass: f.retryClass,
          ...(f.retryAfterMs !== undefined ? { retryAfterMs: f.retryAfterMs } : {}),
        });
      }
      const contentType = resp.headers.get("content-type") ?? "";
      if (!contentType.includes("text/event-stream") || !resp.body) {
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
        yield* replyToFrames({
          requestId: `gem-${randomUUID()}`,
          content: text,
          toolCalls,
          finishReason: toolCalls.length > 0 ? "tool_calls" : "stop",
          usage: normalizeGeminiUsage(json.usageMetadata),
        });
        return;
      }

      const requestId = `gem-${randomUUID()}`;
      let seq = 1;
      let toolCount = 0;
      let lastUsage: Record<string, unknown> | undefined;
      let rawFinish: string | undefined;
      yield { requestId, seq: seq++, kind: "started" };
      for await (const sse of parseSseStream(resp.body, call.signal)) {
        if (!sse.data || sse.data === "[DONE]") continue;
        let chunk: {
          readonly candidates?: readonly {
            readonly finishReason?: string;
            readonly content?: { readonly parts?: readonly { readonly text?: string; readonly thought?: boolean; readonly functionCall?: { readonly name: string; readonly args?: unknown } }[] };
          }[];
          readonly usageMetadata?: Record<string, unknown>;
        };
        try {
          chunk = JSON.parse(sse.data) as typeof chunk;
        } catch {
          continue;
        }
        if (chunk.usageMetadata) lastUsage = chunk.usageMetadata;
        const cand = chunk.candidates?.[0];
        if (cand?.finishReason) rawFinish = cand.finishReason;
        for (const p of cand?.content?.parts ?? []) {
          if (typeof p.text === "string" && p.text) {
            yield { requestId, seq: seq++, kind: p.thought ? "reasoning_delta" : "text_delta", content: p.text };
          }
          if (p.functionCall) {
            yield {
              requestId,
              seq: seq++,
              kind: "tool_call",
              toolCallId: `gfc-${toolCount++}`,
              toolName: p.functionCall.name,
              toolArgs: p.functionCall.args ?? {},
            };
          }
        }
      }
      if (lastUsage) yield { requestId, seq: seq++, kind: "usage", usage: normalizeGeminiUsage(lastUsage) };
      const finishReason: ModelReply["finishReason"] =
        toolCount > 0 ? "tool_calls" : rawFinish === "MAX_TOKENS" ? "length" : "stop";
      yield { requestId, seq, kind: "completed", finishReason };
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
      const useCachePoint = Boolean(request.cacheHint?.stablePrefixSegments);
      const systemTexts = request.messages.filter((m) => m.role === "system").map((m) => m.content);
      const system: Record<string, unknown>[] = systemTexts.map((text) => ({ text }));
      if (useCachePoint && system.length > 0) system.push({ cachePoint: { type: "default" } });

      const messages: { role: "user" | "assistant"; content: Record<string, unknown>[] }[] = [];
      for (const m of request.messages) {
        if (m.role === "system") continue;
        const role = m.role === "assistant" ? "assistant" : "user";
        const content: Record<string, unknown>[] = [];
        if (m.role === "tool") {
          content.push({
            toolResult: {
              toolUseId: m.toolCallId ?? "",
              content: [{ text: m.content }],
            },
          });
        } else {
          if (m.content) content.push({ text: m.content });
          for (const tc of m.toolCalls ?? []) {
            content.push({
              toolUse: {
                toolUseId: tc.id,
                name: tc.name,
                input: tc.args ?? {},
              },
            });
          }
        }
        if (!content.length) continue;
        const prev = messages.at(-1);
        if (prev?.role === role) prev.content.push(...content);
        else messages.push({ role, content });
      }

      const payloadObj: Record<string, unknown> = {
        ...(system.length > 0 ? { system } : {}),
        messages,
        ...(request.tools && request.tools.length > 0
          ? {
              toolConfig: {
                tools: request.tools.map((t) => ({
                  toolSpec: {
                    name: t.name,
                    description: t.description,
                    inputSchema: { json: t.inputSchema },
                  },
                })),
              },
            }
          : {}),
        ...(request.limits.maxTokens ? { inferenceConfig: { maxTokens: request.limits.maxTokens } } : {}),
      };
      const serializedBody = JSON.stringify(payloadObj);
      const authHeaders = config.awsAccessKeyId && config.awsSecretAccessKey
        ? signAwsSigV4({
            method: "POST",
            url,
            region,
            service: "bedrock",
            body: serializedBody,
            accessKeyId: config.awsAccessKeyId,
            secretAccessKey: config.awsSecretAccessKey,
            ...(config.awsSessionToken ? { sessionToken: config.awsSessionToken } : {}),
          })
        : {
            "content-type": "application/json",
            ...(config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {}),
          };

      const resp = await fetchImpl(url, {
        method: "POST",
        headers: {
          ...authHeaders,
          ...(config.defaultHeaders ?? {}),
        },
        body: serializedBody,
        signal: call.signal,
      }).catch((cause: unknown) => {
        call.signal.throwIfAborted();
        throw createSdkError(ErrorCode.TransportError, "errors.model_upstream_unavailable", { retryClass: RetryClass.Transient, cause });
      });
      if (!resp.ok) {
        const errText = await resp.text().catch(() => "");
        const f = classifyProviderHttpError(resp.status, errText, resp.headers.get("retry-after"));
        throw createSdkError(f.code, f.messageKey, {
          args: f.args,
          retryClass: f.retryClass,
          ...(f.retryAfterMs !== undefined ? { retryAfterMs: f.retryAfterMs } : {}),
        });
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
        finishReason: json.stopReason === "tool_use" ? "tool_calls" : json.stopReason === "max_tokens" ? "length" : "stop",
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
        ...(config.apiKey ? { apiKey: config.apiKey } : {}),
        inputPerMTokMicros: config.inputPerMTokMicros ?? 0,
        outputPerMTokMicros: config.outputPerMTokMicros ?? 0,
        ...(config.cacheReadPerMTokMicros !== undefined ? { cacheReadPerMTokMicros: config.cacheReadPerMTokMicros } : {}),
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

export default definePlugin<{
  readonly providers?: readonly ProviderEndpointConfig[];
  readonly chains?: ChainPolicyConfig["chains"];
}>({
  async activate(ctx) {
    const catalog = createModelCatalog();
    ctx.provide(Port.ModelCatalog, "builtin" as ContributionId, catalog);
    for (const p of ctx.config.providers ?? []) {
      const id = p.kind.replaceAll("_", "-") as ContributionId;
      ctx.provide(Port.ModelProvider, id, createModelProviderForKind(p));
    }
    if (ctx.config.chains) {
      ctx.provide(Port.ChainPolicy, "default" as ContributionId, createChainPolicy({ chains: ctx.config.chains, catalog }));
    }
  },
});

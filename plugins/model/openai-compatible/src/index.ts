import { randomUUID } from "node:crypto";

import {
  createSdkError,
  definePlugin,
  ErrorCode,
  Port,
  RetryClass,
  type ContributionId,
  type Failure,
} from "@aicr/plugin-sdk";
import { parseRetryAfterMs } from "@aicr/plugin-sdk/contracts/model";
import type {
  CacheUsage,
  ModelCaps,
  ModelFrame,
  ModelProvider,
  ModelReply,
  ModelRequest,
} from "@aicr/plugin-sdk/contracts/model";

export interface OpenAiCompatibleConfig {
  readonly baseUrl: string;
  readonly apiKey?: string;
  readonly defaultHeaders?: Readonly<Record<string, string>>;
  readonly inputPerMTokMicros?: number;
  readonly outputPerMTokMicros?: number;
  readonly cacheReadPerMTokMicros?: number;
  readonly fetchImpl?: typeof fetch;
}

interface RawOpenAiUsage {
  readonly prompt_tokens?: number;
  readonly completion_tokens?: number;
  readonly total_tokens?: number;
  readonly prompt_tokens_details?: { readonly cached_tokens?: number };
  readonly completion_tokens_details?: { readonly reasoning_tokens?: number };
}

interface RawChatCompletionResponse {
  readonly id?: string;
  readonly choices?: readonly {
    readonly finish_reason?: string;
    readonly message?: {
      readonly content?: string | null;
      readonly reasoning_content?: string | null;
      readonly tool_calls?: readonly {
        readonly id?: string;
        readonly function?: { readonly name?: string; readonly arguments?: string };
      }[];
    };
  }[];
  readonly usage?: RawOpenAiUsage;
}

function classifyHttpFailure(status: number | undefined, body: string | undefined, retryAfterMs?: number): Failure {
  const lower = (body ?? "").toLowerCase();
  if (status === 401 || status === 403) {
    return { code: ErrorCode.Denied, messageKey: "errors.model_auth_denied", retryClass: RetryClass.Permanent, args: { status: status ?? 0 } };
  }
  if (status === 402 || lower.includes("insufficient_quota") || lower.includes("quota exceeded")) {
    return { code: ErrorCode.QuotaExceeded, messageKey: "errors.model_quota_exhausted", retryClass: RetryClass.Quota, args: { status: status ?? 0 },
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) };
  }
  if (status === 400 && (lower.includes("context_length") || lower.includes("maximum context") || lower.includes("too many tokens"))) {
    return { code: ErrorCode.ContextOverflow, messageKey: "errors.model_context_overflow", retryClass: RetryClass.Permanent, args: {} };
  }
  if (status === 429) {
    return {
      code: ErrorCode.RateLimited,
      messageKey: "errors.model_rate_limited",
      retryClass: RetryClass.Transient,
      args: {},
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    };
  }
  if (status === undefined || status === 408 || status >= 500) {
    return { code: ErrorCode.TransportError, messageKey: "errors.model_upstream_unavailable", retryClass: RetryClass.Transient, args: { status: status ?? 0 },
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) };
  }
  return { code: ErrorCode.InvalidContract, messageKey: "errors.model_bad_request", retryClass: RetryClass.Permanent, args: { status } };
}

export function resolveChatCompletionsEndpoint(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/u, "");
  if (/\/chat\/completions$/u.test(trimmed)) return trimmed;
  // Respect explicit API version suffixes such as OpenAI `/v1` or Zhipu `/paas/v4`
  // instead of producing invalid `/v4/v1/chat/completions` paths.
  if (/\/v\d+(?:alpha\d*|beta\d*)?$/u.test(trimmed)) return `${trimmed}/chat/completions`;
  return `${trimmed}/v1/chat/completions`;
}

export function createOpenAiCompatibleProvider(config: OpenAiCompatibleConfig): ModelProvider {
  const fetchImpl = config.fetchImpl ?? globalThis.fetch;
  const endpoint = resolveChatCompletionsEndpoint(config.baseUrl);

  function computeUsage(raw?: RawOpenAiUsage): CacheUsage {
    if (!raw) {
      return { usageMissing: true };
    }
    const inputTokens = raw.prompt_tokens;
    const outputTokens = raw.completion_tokens;
    const cacheReadTokens = raw.prompt_tokens_details?.cached_tokens;
    const reasoningTokens = raw.completion_tokens_details?.reasoning_tokens;
    // OpenAI prompt_tokens already includes cached_tokens; NEVER double-add!
    const totalTokens =
      raw.total_tokens ?? (inputTokens !== undefined && outputTokens !== undefined ? inputTokens + outputTokens : undefined);

    let costMicros: number | undefined;
    if (
      inputTokens !== undefined &&
      outputTokens !== undefined &&
      config.inputPerMTokMicros !== undefined &&
      config.outputPerMTokMicros !== undefined
    ) {
      const cached = Math.min(inputTokens, cacheReadTokens ?? 0);
      const ordinary = Math.max(0, inputTokens - cached);
      const cacheRate = config.cacheReadPerMTokMicros ?? config.inputPerMTokMicros;
      costMicros = Math.round(
        (ordinary * config.inputPerMTokMicros +
          cached * cacheRate +
          outputTokens * config.outputPerMTokMicros) /
          1_000_000,
      );
    }

    return {
      ...(inputTokens !== undefined ? { inputTokens } : {}),
      ...(outputTokens !== undefined ? { outputTokens } : {}),
      ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
      ...(totalTokens !== undefined ? { totalTokens } : {}),
      ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
      ...(costMicros !== undefined ? { costMicros, currency: "USD" } : {}),
    };
  }

  function buildRequestBody(request: ModelRequest, stream: boolean): Record<string, unknown> {
    const messages = request.messages.map((m) => {
      if (m.role === "tool") {
        return { role: "tool", content: m.content, tool_call_id: m.toolCallId ?? "" };
      }
      if (m.role === "assistant" && m.toolCalls && m.toolCalls.length > 0) {
        return {
          role: "assistant",
          content: m.content || null,
          tool_calls: m.toolCalls.map((tc) => ({
            id: tc.id,
            type: "function",
            function: { name: tc.name, arguments: JSON.stringify(tc.args ?? {}) },
          })),
        };
      }
      return { role: m.role, content: m.content };
    });

    const body: Record<string, unknown> = {
      model: request.modelRef,
      messages,
      stream,
    };
    if (request.tools && request.tools.length > 0) {
      body["tools"] = request.tools.map((t) => ({
        type: "function",
        function: { name: t.name, description: t.description, parameters: t.inputSchema },
      }));
    }
    if (request.limits.maxTokens !== undefined) {
      body["max_tokens"] = request.limits.maxTokens;
    }
    if (stream) {
      body["stream_options"] = { include_usage: true };
    }
    return body;
  }

  const provider: ModelProvider = {
    async capabilities(): Promise<ModelCaps> {
      return {
        streaming: true,
        tools: true,
        structuredOutput: true,
        vision: false,
        cache: { supportsPromptCache: true, supportsCacheWrite: false, minPrefixTokens: 1024 },
      };
    },

    async validate(request): Promise<readonly string[]> {
      const issues: string[] = [];
      if (!request.modelRef) issues.push("modelRef is required");
      if (request.messages.length === 0) issues.push("messages must not be empty");
      return issues;
    },

    async complete(request, call): Promise<ModelReply> {
      if (call.signal.aborted) {
        throw createSdkError(ErrorCode.Cancelled, "errors.model_request_cancelled");
      }
      const requestId = `req-${randomUUID()}`;
      const headers: Record<string, string> = {
        "content-type": "application/json",
        "x-aicr-operation-id": call.operationId,
        "x-aicr-call-id": call.callId,
        ...(config.defaultHeaders ?? {}),
      };
      if (config.apiKey) {
        headers["authorization"] = `Bearer ${config.apiKey}`;
      }

      let resp: Response;
      try {
        resp = await fetchImpl(endpoint, {
          method: "POST",
          headers,
          body: JSON.stringify(buildRequestBody(request, false)),
          signal: call.signal,
        });
      } catch (err) {
        if (call.signal.aborted) {
          throw createSdkError(ErrorCode.Cancelled, "errors.model_request_cancelled", { cause: err });
        }
        throw createSdkError(ErrorCode.TransportError, "errors.model_network_error", { cause: err });
      }

      if (!resp.ok) {
        const text = await resp.text().catch(() => "");
        const date = Date.parse(resp.headers.get("date") ?? "");
        const failure = classifyHttpFailure(resp.status, text,
          parseRetryAfterMs(resp.headers.get("retry-after"), Number.isFinite(date) ? date : Date.now()));
        throw createSdkError(failure.code, failure.messageKey, {
          retryClass: failure.retryClass,
          ...(failure.args ? { args: failure.args } : {}),
          ...(failure.retryAfterMs !== undefined ? { retryAfterMs: failure.retryAfterMs } : {}),
        });
      }

      const json = (await resp.json()) as RawChatCompletionResponse;
      const choice = json.choices?.[0];
      const msg = choice?.message;
      const toolCalls = (msg?.tool_calls ?? []).map((tc, idx) => {
        let parsedArgs: unknown;
        try {
          parsedArgs = tc.function?.arguments ? JSON.parse(tc.function.arguments) : {};
        } catch {
          parsedArgs = { _raw: tc.function?.arguments ?? "" };
        }
        return {
          id: tc.id ?? `call-${idx}`,
          name: tc.function?.name ?? "",
          args: parsedArgs,
        };
      });

      const rawFinish = choice?.finish_reason;
      const finishReason: ModelReply["finishReason"] =
        rawFinish === "stop" || rawFinish === "length" || rawFinish === "tool_calls" || rawFinish === "content_filter"
          ? rawFinish
          : toolCalls.length > 0
            ? "tool_calls"
            : "stop";

      return {
        requestId: json.id ?? requestId,
        content: msg?.content ?? "",
        ...(msg?.reasoning_content ? { reasoning: msg.reasoning_content } : {}),
        toolCalls,
        finishReason,
        usage: computeUsage(json.usage),
      };
    },

    async *stream(request, call): AsyncIterable<ModelFrame> {
      if (call.signal.aborted) {
        throw createSdkError(ErrorCode.Cancelled, "errors.model_request_cancelled");
      }
      const requestId = `req-${randomUUID()}`;
      const headers: Record<string, string> = {
        "content-type": "application/json",
        accept: "text/event-stream, application/json",
        "x-aicr-operation-id": call.operationId,
        "x-aicr-call-id": call.callId,
        ...(config.defaultHeaders ?? {}),
      };
      if (config.apiKey) headers["authorization"] = `Bearer ${config.apiKey}`;
      let resp: Response;
      try {
        resp = await fetchImpl(endpoint, {
          method: "POST",
          headers,
          body: JSON.stringify(buildRequestBody(request, true)),
          signal: call.signal,
        });
      } catch (err) {
        if (call.signal.aborted) {
          throw createSdkError(ErrorCode.Cancelled, "errors.model_request_cancelled", { cause: err });
        }
        throw createSdkError(ErrorCode.TransportError, "errors.model_network_error", { cause: err });
      }
      if (!resp.ok) {
        const text = await resp.text().catch(() => "");
        const date = Date.parse(resp.headers.get("date") ?? "");
        const failure = classifyHttpFailure(resp.status, text,
          parseRetryAfterMs(resp.headers.get("retry-after"), Number.isFinite(date) ? date : Date.now()));
        throw createSdkError(failure.code, failure.messageKey, {
          retryClass: failure.retryClass,
          ...(failure.args ? { args: failure.args } : {}),
          ...(failure.retryAfterMs !== undefined ? { retryAfterMs: failure.retryAfterMs } : {}),
        });
      }
      const ct = resp.headers.get("content-type") ?? "";
      if (!ct.includes("text/event-stream") || !resp.body) {
        const json = (await resp.json()) as RawChatCompletionResponse;
        const choice = json.choices?.[0];
        const msg = choice?.message;
        const rid = json.id ?? requestId;
        let seq = 1;
        yield { requestId: rid, seq: seq++, kind: "started" };
        if (msg?.reasoning_content) yield { requestId: rid, seq: seq++, kind: "reasoning_delta", content: msg.reasoning_content };
        if (msg?.content) yield { requestId: rid, seq: seq++, kind: "text_delta", content: msg.content };
        for (const [idx, tc] of (msg?.tool_calls ?? []).entries()) {
          let args: unknown;
          try { args = tc.function?.arguments ? JSON.parse(tc.function.arguments) : {}; } catch { args = { _raw: tc.function?.arguments ?? "" }; }
          yield { requestId: rid, seq: seq++, kind: "tool_call", toolCallId: tc.id ?? `call-${idx}`, toolName: tc.function?.name ?? "", toolArgs: args };
        }
        yield { requestId: rid, seq: seq++, kind: "usage", usage: computeUsage(json.usage) };
        const rf = choice?.finish_reason;
        const finishReason: ModelReply["finishReason"] =
          rf === "stop" || rf === "length" || rf === "tool_calls" || rf === "content_filter"
            ? rf : (msg?.tool_calls?.length ?? 0) > 0 ? "tool_calls" : "stop";
        yield { requestId: rid, seq, kind: "completed", finishReason };
        return;
      }

      // Real SSE streaming parser (OpenAI Chat Completions stream protocol)
      let seq = 1;
      let rid = requestId;
      let started = false;
      let finishReason: ModelReply["finishReason"] = "stop";
      let usage: RawOpenAiUsage | undefined;
      const toolAcc = new Map<number, { id: string; name: string; args: string }>();
      const reader = resp.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split(/\r?\n/u);
          buffer = lines.pop() ?? "";
          for (const line of lines) {
            if (!line.startsWith("data:")) continue;
            const data = line.slice(5).trim();
            if (!data || data === "[DONE]") continue;
            let chunk: {
              readonly id?: string;
              readonly choices?: readonly {
                readonly finish_reason?: string | null;
                readonly delta?: {
                  readonly content?: string | null;
                  readonly reasoning_content?: string | null;
                  readonly tool_calls?: readonly { readonly index?: number; readonly id?: string; readonly function?: { readonly name?: string; readonly arguments?: string } }[];
                };
              }[];
              readonly usage?: RawOpenAiUsage;
            };
            try { chunk = JSON.parse(data) as typeof chunk; } catch { continue; }
            if (chunk.id) rid = chunk.id;
            if (!started) {
              started = true;
              yield { requestId: rid, seq: seq++, kind: "started" };
            }
            if (chunk.usage) usage = chunk.usage;
            const c0 = chunk.choices?.[0];
            if (c0?.delta?.reasoning_content) yield { requestId: rid, seq: seq++, kind: "reasoning_delta", content: c0.delta.reasoning_content };
            if (c0?.delta?.content) yield { requestId: rid, seq: seq++, kind: "text_delta", content: c0.delta.content };
            for (const tc of c0?.delta?.tool_calls ?? []) {
              const idx = tc.index ?? 0;
              const prev = toolAcc.get(idx) ?? { id: tc.id ?? `call-${idx}`, name: "", args: "" };
              if (tc.id) prev.id = tc.id;
              if (tc.function?.name) prev.name += tc.function.name;
              if (tc.function?.arguments) prev.args += tc.function.arguments;
              toolAcc.set(idx, prev);
            }
            const rf = c0?.finish_reason;
            if (rf === "stop" || rf === "length" || rf === "tool_calls" || rf === "content_filter") finishReason = rf;
          }
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
      if (!started) yield { requestId: rid, seq: seq++, kind: "started" };
      for (const [, tc] of [...toolAcc.entries()].sort(([a], [b]) => a - b)) {
        let parsed: unknown;
        try { parsed = tc.args ? JSON.parse(tc.args) : {}; } catch { parsed = { _raw: tc.args }; }
        yield { requestId: rid, seq: seq++, kind: "tool_call", toolCallId: tc.id, toolName: tc.name, toolArgs: parsed };
      }
      if (usage) yield { requestId: rid, seq: seq++, kind: "usage", usage: computeUsage(usage) };
      yield { requestId: rid, seq, kind: "completed", finishReason: toolAcc.size > 0 && finishReason === "stop" ? "tool_calls" : finishReason };
    },

    async classifyError(input): Promise<Failure> {
      return classifyHttpFailure(input.status, input.body);
    },

    async normalizeUsage(input): Promise<CacheUsage> {
      return computeUsage(input.raw as RawOpenAiUsage | undefined);
    },
  };

  return provider;
}

export default definePlugin<OpenAiCompatibleConfig>({
  async activate(ctx) {
    const provider = createOpenAiCompatibleProvider(ctx.config);
    ctx.provide(Port.ModelProvider, "openai-compatible" as ContributionId, provider);
  },
});

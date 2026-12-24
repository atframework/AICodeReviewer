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

function classifyHttpFailure(status: number | undefined, body: string | undefined, retryAfterHeader?: string | null): Failure {
  const lower = (body ?? "").toLowerCase();
  if (status === 401 || status === 403) {
    return { code: ErrorCode.Denied, messageKey: "errors.model_auth_denied", retryClass: RetryClass.Permanent, args: { status: status ?? 0 } };
  }
  if (status === 402 || lower.includes("insufficient_quota") || lower.includes("quota exceeded")) {
    return { code: ErrorCode.QuotaExceeded, messageKey: "errors.model_quota_exhausted", retryClass: RetryClass.Quota, args: { status: status ?? 0 } };
  }
  if (status === 400 && (lower.includes("context_length") || lower.includes("maximum context") || lower.includes("too many tokens"))) {
    return { code: ErrorCode.ContextOverflow, messageKey: "errors.model_context_overflow", retryClass: RetryClass.Permanent, args: {} };
  }
  if (status === 429) {
    const secs = retryAfterHeader ? Number.parseInt(retryAfterHeader, 10) : NaN;
    return {
      code: ErrorCode.RateLimited,
      messageKey: "errors.model_rate_limited",
      retryClass: RetryClass.Transient,
      args: {},
      ...(Number.isFinite(secs) && secs > 0 ? { retryAfterMs: secs * 1000 } : {}),
    };
  }
  if (status === undefined || status === 408 || status >= 500) {
    return { code: ErrorCode.TransportError, messageKey: "errors.model_upstream_unavailable", retryClass: RetryClass.Transient, args: { status: status ?? 0 } };
  }
  return { code: ErrorCode.InvalidContract, messageKey: "errors.model_bad_request", retryClass: RetryClass.Permanent, args: { status } };
}

export function createOpenAiCompatibleProvider(config: OpenAiCompatibleConfig): ModelProvider {
  const fetchImpl = config.fetchImpl ?? globalThis.fetch;
  const endpoint = `${config.baseUrl.replace(/\/+$/u, "")}/v1/chat/completions`;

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
        const failure = classifyHttpFailure(resp.status, text, resp.headers.get("retry-after"));
        throw createSdkError(failure.code, failure.messageKey, {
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
      const reply = await provider.complete(request, call);
      let seq = 1;
      yield { requestId: reply.requestId, seq: seq++, kind: "started" };
      if (reply.reasoning) {
        yield { requestId: reply.requestId, seq: seq++, kind: "reasoning_delta", content: reply.reasoning };
      }
      if (reply.content) {
        yield { requestId: reply.requestId, seq: seq++, kind: "text_delta", content: reply.content };
      }
      for (const tc of reply.toolCalls) {
        yield {
          requestId: reply.requestId,
          seq: seq++,
          kind: "tool_call",
          toolCallId: tc.id,
          toolName: tc.name,
          toolArgs: tc.args,
        };
      }
      if (reply.usage) {
        yield { requestId: reply.requestId, seq: seq++, kind: "usage", usage: reply.usage };
      }
      yield { requestId: reply.requestId, seq, kind: "completed", finishReason: reply.finishReason };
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

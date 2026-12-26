import { createSdkError, ErrorCode, RetryClass, type Failure } from "@aicr/plugin-sdk";
import { parseRetryAfterMs, type ModelMessage, type ModelRequest } from "@aicr/plugin-sdk/contracts/model";

export interface ModelTransportLimits {
  readonly maxOutputTokens?: number;
  readonly supportedReasoningEfforts?: readonly string[];
}

export function validateModelOptions(request: ModelRequest, limits: ModelTransportLimits, requireMax = false): string[] {
  const issues: string[] = [];
  const effort = request.providerOptions?.["reasoning_effort"];
  if (effort !== undefined && (typeof effort !== "string" || !effort.trim() || !limits.supportedReasoningEfforts?.includes(effort))) {
    issues.push("unsupported providerOptions.reasoning_effort");
  }
  const max = request.limits.maxTokens ?? limits.maxOutputTokens;
  if ((max === undefined && requireMax) || (max !== undefined && (!Number.isSafeInteger(max) || max <= 0))) {
    issues.push("positive limits.maxTokens required");
  }
  return issues;
}

/** Serialize only the declared controls. Unknown provider options never enter the wire body. */
export function modelOptions(request: ModelRequest, limits: ModelTransportLimits, requireMax = false) {
  const issues = validateModelOptions(request, limits, requireMax);
  if (issues.length) throw createSdkError(ErrorCode.InvalidContract, "errors.model_bad_request", { args: { reason: issues.join(", ") } });
  const max = request.limits.maxTokens ?? limits.maxOutputTokens;
  return {
    max: max === undefined ? undefined : Math.min(max, limits.maxOutputTokens ?? max),
    effort: request.providerOptions?.["reasoning_effort"] as string | undefined,
  };
}

/**
 * Preserve ordinary tool IDs across compatible gateways (T110). If either
 * side needs private reasoning state, only transfer confirmed observations.
 */
export function transferableMessages(request: ModelRequest): readonly ModelMessage[] {
  const transferred = new Map<string, string>();
  const messages: ModelMessage[] = [];
  for (const message of request.messages) {
    const target = request.bindingRef ?? request.modelRef;
    if (message.role === "assistant" && ((message.toolBindingRef && message.toolBindingRef !== target &&
        (request.providerOptions?.["reasoning_effort"] !== undefined || message.toolContextForBinding)) ||
        (message.toolContextForBinding && !message.toolContextForBinding(target)))) {
      for (const { id, name } of message.toolCalls ?? []) transferred.set(id, name);
      if (message.content) messages.push({ role: "assistant", content: message.content });
    } else if (message.role === "tool" && message.toolCallId && transferred.has(message.toolCallId)) {
      messages.push({ role: "user", content: JSON.stringify({
        previousTool: transferred.get(message.toolCallId), previousToolCallId: message.toolCallId, untrustedResult: message.content,
      }) });
      transferred.delete(message.toolCallId);
    } else {
      messages.push(message);
    }
  }
  return messages;
}

function resetDelay(value: unknown, now: number): number | undefined {
  if (typeof value !== "string" && typeof value !== "number") return;
  const text = String(value);
  // Only absolute Unix seconds/milliseconds or timestamps with a timezone.
  const at = /^\d{10}$/u.test(text) ? Number(text) * 1000 :
    /^\d{13}$/u.test(text) ? Number(text) :
      /^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/iu.test(text) ? Date.parse(text) : NaN;
  return Number.isSafeInteger(at) && at > now ? at - now : undefined;
}

export function classifyModelFailure(status?: number, body = "", headers?: Headers, code?: string): Failure {
  const args = { status: status ?? 0 };
  if (status === 401 || status === 403) {
    return { code: ErrorCode.Denied, messageKey: "errors.model_auth_denied", retryClass: RetryClass.Permanent, args };
  }
  let detail = body;
  let upstreamCode = code;
  let reset: unknown;
  try {
    const data = JSON.parse(body);
    const error = data?.error ?? data;
    if (typeof error === "object" && error) {
      detail = [error.code, error.type, error.message].filter((v) => typeof v === "string" || typeof v === "number").join(" ");
      if (typeof error.code === "string" || typeof error.code === "number") upstreamCode = String(error.code);
      reset = error.reset_at ?? data.reset_at ?? error.next_flush_time;
    }
  } catch { /* Non-JSON gateways may return a plain error message. */ }
  // Stable gateway codes are authoritative when translated messages vary.
  // https://docs.z.ai/api-reference/api-code
  const limitCode = status === 429 ? upstreamCode ?? "" : "";
  if (/^(?:1311|1313|1315)$/u.test(limitCode)) {
    return { code: ErrorCode.Denied, messageKey: "errors.model_auth_denied", retryClass: RetryClass.Permanent, args };
  }
  const lower = [code, detail].join(" ").toLowerCase().replace(/[_-]/gu, " ");
  const date = Date.parse(headers?.get("date") ?? "");
  const now = Number.isFinite(date) ? date : Date.now();
  const delay = Math.max(
    parseRetryAfterMs(headers?.get("retry-after"), now) ?? -1,
    resetDelay(reset, now) ?? -1,
    resetDelay(detail.match(/\bresets? at\s+(\d{10,13}|\d{4}-\d\d-\d\dT[\d:.]+(?:Z|[+-]\d\d:\d\d))/iu)?.[1], now) ?? -1,
    resetDelay(headers?.get("x-ratelimit-reset"), now) ?? -1,
    resetDelay(headers?.get("x-quota-reset"), now) ?? -1,
  );
  const wait = delay >= 0 ? { retryAfterMs: delay } : {};
  if (status === 402 || /^(?:1113|130[89]|131[046-9]|132[01])$/u.test(limitCode) ||
      /insufficient (?:quota|balance)|quota (?:exceeded|exhausted)|credit balance|(?:usage|spend(?:ing)?|billing hard) limit|balance has run out|余额不足|额度已用尽|套餐已耗尽/u.test(lower)) {
    return { code: ErrorCode.QuotaExceeded, messageKey: "errors.model_quota_exhausted", retryClass: RetryClass.Quota,
      args: { ...args, reasonCode: "quota_exhausted" }, ...wait };
  }
  if (status === 400 && (upstreamCode === "1261" || /context length|maximum context|context window|too many tokens|prompt (?:is )?too long/u.test(lower))) {
    return { code: ErrorCode.ContextOverflow, messageKey: "errors.model_context_overflow", retryClass: RetryClass.Permanent, args };
  }
  if (status === 429) {
    const reasonCode = /concurren(?:cy|t)|parallel request|并发/u.test(lower) ? "concurrency_limit" :
      limitCode === "1305" || lower.includes("engine is currently overloaded") ? "unclassified_429" :
      limitCode === "1302" || /rate limit|too many requests|requests per|tokens per|请求频率|频率过高/u.test(lower) ? "rate_limit" : "unclassified_429";
    return { code: ErrorCode.RateLimited, messageKey: "errors.model_rate_limited", retryClass: RetryClass.Transient,
      args: { ...args, reasonCode }, ...wait };
  }
  // A bad ID or an access denial is not evidence of a transient model outage.
  if (/model (?:is )?(?:temporarily )?(?:unavailable|overloaded)|model not ready|模型暂不可用/u.test(lower)) {
    return { code: ErrorCode.TransportError, messageKey: "errors.model_upstream_unavailable", retryClass: RetryClass.Transient,
      args: { ...args, reasonCode: "model_unavailable" }, ...wait };
  }
  if (status === undefined || status === 408 || status >= 500) {
    return { code: ErrorCode.TransportError, messageKey: "errors.model_upstream_unavailable", retryClass: RetryClass.Transient, args, ...wait };
  }
  return { code: ErrorCode.InvalidContract, messageKey: "errors.model_bad_request", retryClass: RetryClass.Permanent, args };
}

export async function checkModelResponse(response: Response): Promise<void> {
  if (response.ok) return;
  const failure = classifyModelFailure(response.status, await response.text().catch(() => ""), response.headers);
  throw createSdkError(failure.code, failure.messageKey, {
    args: failure.args, retryClass: failure.retryClass,
    ...(failure.retryAfterMs !== undefined ? { retryAfterMs: failure.retryAfterMs } : {}),
  });
}

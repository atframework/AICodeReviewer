import { LlmProviderError, type ChatCompletionFinishReason, type ChatCompletionResult } from "@aicr/llm";

export const INVALID_OUTPUT_DETAILS = [
  "truncated",
  "reasoning_only",
  "empty_content",
  "oversized_output",
  "invalid_json",
  "duplicate_key",
  "schema_mismatch",
  "invalid_reference",
] as const;

export type InvalidOutputDetail = (typeof INVALID_OUTPUT_DETAILS)[number];

export const MAX_STRUCTURED_JSON_OUTPUT_BYTES = 16_384;

export type OutputParseStage = "size" | "duplicate" | "json" | "schema" | "reference";

export function classifyStructuredOutputFailure(
  reply: Pick<ChatCompletionResult, "content" | "reasoningContent" | "finishReason">,
  stage: OutputParseStage,
  maxBytes = MAX_STRUCTURED_JSON_OUTPUT_BYTES,
): InvalidOutputDetail {
  if (reply.finishReason === "length") return "truncated";
  if (!reply.content.trim()) {
    return reply.reasoningContent?.trim() ? "reasoning_only" : "empty_content";
  }
  if (stage === "size" || Buffer.byteLength(reply.content) > maxBytes) return "oversized_output";
  if (stage === "duplicate") return "duplicate_key";
  if (stage === "json") return "invalid_json";
  if (stage === "schema") return "schema_mismatch";
  return "invalid_reference";
}

export function providerHttpStatus(error: unknown): number | undefined {
  return error instanceof LlmProviderError ? error.status : undefined;
}

export function logStructuredOutputFailure(event: {
  readonly component: string;
  readonly outcome: string;
  readonly detail?: InvalidOutputDetail;
  readonly role?: string;
  readonly providerId?: string;
  readonly modelId?: string;
  readonly finishReason?: ChatCompletionFinishReason;
  readonly httpStatus?: number;
  readonly reply?: Pick<ChatCompletionResult, "content" | "reasoningContent" | "usage">;
}): void {
  const usage = event.reply?.usage;
  console.warn(JSON.stringify({
    level: "warn",
    msg: `${event.component} model output failed`,
    component: event.component,
    outcome: event.outcome,
    ...(event.role ? { role: event.role } : {}),
    ...(event.detail ? { detail: event.detail } : {}),
    ...(event.providerId ? { providerId: event.providerId } : {}),
    ...(event.modelId ? { modelId: event.modelId } : {}),
    ...(event.finishReason ? { finishReason: event.finishReason } : {}),
    ...(event.httpStatus !== undefined ? { httpStatus: event.httpStatus } : {}),
    ...(event.reply ? {
      contentBytes: Buffer.byteLength(event.reply.content),
      reasoningBytes: event.reply.reasoningContent ? Buffer.byteLength(event.reply.reasoningContent) : 0,
    } : {}),
    ...(usage?.promptTokens !== undefined ? { promptTokens: usage.promptTokens } : {}),
    ...(usage?.completionTokens !== undefined ? { completionTokens: usage.completionTokens } : {}),
    ...(usage?.totalTokens !== undefined ? { totalTokens: usage.totalTokens } : {}),
  }));
}

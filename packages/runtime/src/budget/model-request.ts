import { createSdkError, ErrorCode } from "@aicr/plugin-sdk";
import type { ContextExecutionConfig } from "@aicr/plugin-sdk/context";
import type { ModelRequest } from "@aicr/plugin-sdk/contracts/model";

import type { ModelCandidate } from "../config/model-chains.js";

export interface ModelLimits {
  readonly contextWindow?: number;
  readonly maxOutputTokens?: number;
  readonly maxInputTokens?: number;
  readonly requiresOutputLimit?: boolean;
  readonly capabilityVersion?: string;
  readonly inputPerMTokMicros: number;
  readonly outputPerMTokMicros: number;
  readonly provider?: string;
  readonly model?: string;
  readonly supportsTools?: boolean;
  readonly supportsJsonObject?: boolean;
}

export function measureModelInput(request: ModelRequest) {
  const opaque = request.messages.reduce((sum, message) => sum + (message.toolContextTokens ?? 0), 0);
  const bytes = Buffer.byteLength(JSON.stringify([request.messages, request.tools, request.outputSchema]));
  return { estimate: Math.ceil(bytes / 3) + 32 + opaque, ceiling: bytes + 1_024 + opaque };
}

/** Recalculate for each physical request, including tool history and hidden
 * continuation frames. Output reserve belongs only to the compaction planner. */
export function prepareModelRequest(
  request: ModelRequest, candidate: ModelCandidate, context: ContextExecutionConfig,
  model?: ModelLimits, availableMicros = request.limits.costMicros ?? Infinity,
): ModelRequest {
  const { estimate, ceiling } = measureModelInput(request);
  const window = Math.min(context.model_window_tokens ?? Infinity, model?.contextWindow ?? Infinity);
  const inputLimit = Math.min(context.max_input_tokens ?? Infinity, model?.maxInputTokens ?? Infinity);
  if (estimate > inputLimit) throw createSdkError(ErrorCode.ContextOverflow, "errors.model_input_exhausted");
  const remaining = window - estimate - context.reserve.safety_tokens;
  if (remaining <= 0) throw createSdkError(ErrorCode.ContextOverflow, "errors.model_context_exhausted");
  if (model?.supportsTools === false && request.tools?.length) throw createSdkError(ErrorCode.InvalidContract, "errors.model_tools_unsupported");
  let outputAllowance = Infinity;
  if (Number.isFinite(availableMicros)) {
    if (!model) throw createSdkError(ErrorCode.QuotaExceeded, "errors.model_price_unknown");
    const remainingPrice = availableMicros * 1_000_000 - model.inputPerMTokMicros * ceiling;
    if (remainingPrice < 0) throw createSdkError(ErrorCode.QuotaExceeded, "errors.model_output_budget");
    if (model.outputPerMTokMicros > 0) outputAllowance = Math.floor(remainingPrice / model.outputPerMTokMicros);
  }
  const maxTokens = Math.min(remaining, request.limits.maxTokens ?? Infinity, model?.maxOutputTokens ?? Infinity,
    candidate.max_output_tokens ?? Infinity, outputAllowance);
  if (maxTokens < 1) throw createSdkError(ErrorCode.QuotaExceeded, "errors.model_output_budget");
  const bounded = Number.isSafeInteger(maxTokens);
  if (!bounded && (model?.requiresOutputLimit || maxTokens !== Infinity)) {
    throw createSdkError(ErrorCode.InvalidContract, "errors.model_output_capability_missing");
  }
  const { providerOptions: _options, ...base } = request;
  return {
    ...base, modelRef: candidate.binding, limits: bounded ? { ...request.limits, maxTokens } : request.limits,
    ...(candidate.reasoning_effort ? { providerOptions: { reasoning_effort: candidate.reasoning_effort } } : {}),
  };
}

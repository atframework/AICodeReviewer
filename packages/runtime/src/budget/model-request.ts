import { createSdkError, ErrorCode } from "@aicr/plugin-sdk";
import type { ContextExecutionConfig } from "@aicr/plugin-sdk/context";
import type { ModelRequest } from "@aicr/plugin-sdk/contracts/model";

import type { ModelCandidate } from "../config/model-chains.js";

export interface ModelLimits {
  readonly contextWindow?: number;
  readonly maxOutputTokens?: number;
  readonly inputPerMTokMicros: number;
  readonly outputPerMTokMicros: number;
  readonly provider?: string;
  readonly model?: string;
  readonly supportsTools?: boolean;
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
  const window = Math.min(context.model_window_tokens, model?.contextWindow ?? Infinity);
  const remaining = window - estimate - context.reserve.safety_tokens;
  if (remaining <= 0) throw createSdkError(ErrorCode.ContextOverflow, "errors.model_context_exhausted");
  if (model?.supportsTools === false && request.tools?.length) throw createSdkError(ErrorCode.InvalidContract, "errors.model_tools_unsupported");
  const outputAllowance = model && Number.isFinite(availableMicros)
    ? Math.floor((availableMicros * 1_000_000 - model.inputPerMTokMicros * ceiling) / (model.outputPerMTokMicros || 1))
    : Infinity;
  const maxTokens = Math.min(remaining, request.limits.maxTokens ?? Infinity, model?.maxOutputTokens ?? Infinity,
    candidate.max_output_tokens ?? Infinity, outputAllowance);
  if (maxTokens < 1) throw createSdkError(ErrorCode.QuotaExceeded, "errors.model_output_budget");
  const { providerOptions: _options, ...base } = request;
  return {
    ...base, modelRef: candidate.binding, limits: { ...request.limits, maxTokens },
    ...(candidate.reasoning_effort ? { providerOptions: { reasoning_effort: candidate.reasoning_effort } } : {}),
  };
}

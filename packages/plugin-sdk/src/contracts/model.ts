import type { Failure } from "../errors/index.js";
import type { Call, Limit, Page, Receipt } from "../schemas/index.js";

/** RFC 9110 Retry-After allows a delay in seconds or an HTTP date. */
export function parseRetryAfterMs(value: string | null | undefined, nowMs: number): number | undefined {
  if (!value?.trim()) return undefined;
  const trimmed = value.trim();
  if (/^\d+$/u.test(trimmed)) {
    const ms = Number(trimmed) * 1000;
    return Number.isSafeInteger(ms) ? ms : undefined;
  }
  if (!/[A-Za-z]/u.test(trimmed)) return undefined;
  const date = Date.parse(trimmed);
  return Number.isFinite(date) ? Math.max(0, date - nowMs) : undefined;
}

export interface CacheCaps {
  readonly supportsPromptCache: boolean;
  readonly supportsCacheWrite?: boolean;
  readonly minPrefixTokens?: number;
}

export interface CacheUsage {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly reasoningTokens?: number;
  readonly totalTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
  readonly usageMissing?: boolean;
  readonly costMicros?: number;
  readonly currency?: string;
}

export interface ModelDescriptor {
  readonly provider: string;
  readonly modelId: string;
  readonly protocol: string;
  readonly contextWindow: number;
  readonly maxOutputTokens: number;
  readonly supportsTools: boolean;
  readonly supportsReasoning: boolean;
  readonly supportedReasoningEfforts?: readonly string[];
  readonly supportsStructuredOutput: boolean;
  readonly inputModalities: readonly string[];
  readonly cacheCaps: CacheCaps;
  readonly priceVersion: string;
  readonly inputPerMTokMicros?: number;
  readonly outputPerMTokMicros?: number;
  readonly cacheReadPerMTokMicros?: number;
  readonly cacheWritePerMTokMicros?: number;
  readonly validUntil?: number;
}

export interface ModelCaps {
  readonly streaming: boolean;
  readonly tools: boolean;
  readonly structuredOutput: boolean;
  readonly supportedReasoningEfforts?: readonly string[];
  readonly vision: boolean;
  readonly cache: CacheCaps;
}

/** Opaque protocol material. Keep it out of the visible transcript and metrics. */
export type ToolContinuation =
  | { readonly reasoningContent: string }
  | { readonly thinkingBlocks: readonly (
    | { readonly type: "thinking"; readonly thinking: string; readonly signature: string }
    | { readonly type: "redacted_thinking"; readonly data: string }
  )[] };

export interface ModelMessage {
  readonly role: "system" | "user" | "assistant" | "tool";
  readonly content: string;
  readonly toolCallId?: string;
  readonly toolBindingRef?: string;
  /** In-memory only. Unrelated bindings receive no protocol material. */
  readonly toolContextForBinding?: (bindingRef: string) => ToolContinuation | undefined;
  readonly toolContextTokens?: number;
  readonly toolCalls?: readonly { readonly id: string; readonly name: string; readonly args: unknown }[];
}

export interface ModelAttribution {
  readonly logicalCallId: string;
  readonly requestedChain: string;
  readonly fallbackDepth: number;
  readonly fallbackFrom?: string | undefined;
  readonly runId?: string | undefined;
  readonly role: string;
  readonly dimension: string;
  readonly sampleId: string;
  readonly complexity?: string | undefined;
  readonly candidateId?: string | undefined;
  readonly weight?: number | undefined;
}

export interface ModelRequest {
  /** Internal accounting only. Protocol adapters must never serialize this property. */
  readonly attribution?: ModelAttribution;
  readonly purpose: string;
  /** A verified partial result advanced. This call may append text only. */
  readonly outputContinuation?: true;
  /** The host keeps this alias when translating modelRef to a wire model ID. */
  readonly bindingRef?: string;
  readonly modelRef: string;
  readonly messages: readonly ModelMessage[];
  readonly tools?: readonly { readonly name: string; readonly description: string; readonly inputSchema: Record<string, unknown> }[];
  readonly limits: Limit;
  readonly outputSchema?: Record<string, unknown>;
  readonly cacheHint?: { readonly stablePrefixSegments?: number };
  readonly providerOptions?: Readonly<Record<string, unknown>>;
}

export interface ModelFrame {
  readonly executedModel?: string;
  readonly requestId: string;
  readonly seq: number;
  readonly kind: "started" | "text_delta" | "reasoning_delta" | "tool_call" | "usage" | "completed" | "interrupted" | "failed";
  readonly content?: string;
  readonly contentRef?: string;
  readonly toolCallId?: string;
  readonly toolName?: string;
  readonly toolArgs?: unknown;
  readonly usage?: CacheUsage;
  readonly finishReason?: string;
  readonly error?: Failure;
}

export interface ModelReply {
  /** Upstream model ID, separate from the routed binding alias. */
  readonly executedModel?: string;
  /** Extract only while constructing the private session checkpoint. */
  readonly toolContinuation?: () => ToolContinuation;
  readonly requestId: string;
  readonly modelRef?: string;
  readonly content: string;
  readonly reasoning?: string;
  readonly toolCalls: readonly { readonly id: string; readonly name: string; readonly args: unknown }[];
  readonly finishReason: "stop" | "length" | "tool_calls" | "content_filter" | "interrupted" | "other";
  readonly usageRef?: string;
  readonly usage?: CacheUsage;
}

export interface ModelCatalog {
  list(input: { readonly filter?: Readonly<Record<string, unknown>>; readonly cursor?: string }, call: Call): Promise<Page<ModelDescriptor>>;
  resolve(modelRef: string, call: Call): Promise<ModelDescriptor>;
  refresh(snapshot: string, call: Call): Promise<{ readonly revision: string }>;
}

/** Host-side validation for a tool-free, structured completion. A provider
 * may ignore this hint, so the consumer still validates the final result. */
export interface ModelReplyPolicy {
  readonly validate: (reply: ModelReply) => void;
  readonly correction: string;
  readonly minimumReply: string;
}

export interface ModelProvider {
  readonly requiresOutputLimit?: boolean;
  capabilities(model: string, call: Call): Promise<ModelCaps>;
  validate(request: ModelRequest, call: Call): Promise<readonly string[]>;
  stream(request: ModelRequest, call: Call): AsyncIterable<ModelFrame>;
  complete(request: ModelRequest, call: Call, policy?: ModelReplyPolicy): Promise<ModelReply>;
  classifyError(input: { readonly status?: number; readonly code?: string; readonly phase: string; readonly body?: string }, call: Call): Promise<Failure>;
  normalizeUsage(input: { readonly rawRef: string; readonly raw?: unknown; readonly protocolVersion: string }, call: Call): Promise<CacheUsage>;
}

export interface CredentialHandle {
  readonly handleId: string;
  readonly binding: string;
  readonly purpose: string;
  readonly audience: string;
  readonly version: string;
  readonly expiresAt: number;
}

export interface CredentialSource {
  acquire(input: { readonly binding: string; readonly purpose: string; readonly audience: string }, call: Call): Promise<CredentialHandle>;
  refresh(input: { readonly handle: CredentialHandle; readonly version: string }, call: Call): Promise<CredentialHandle>;
  revoke(handle: CredentialHandle, call: Call): Promise<Receipt>;
}

export interface ChainCandidate {
  readonly modelRef: string;
  readonly binding: string;
  readonly provider: string;
  readonly accountKey: string;
  readonly priority: number;
}

export interface ChainPolicy {
  expand(input: { readonly chain: string; readonly stage: string }, call: Call): Promise<readonly ChainCandidate[]>;
  filter(
    input: { readonly candidates: readonly ChainCandidate[]; readonly requirements: Readonly<Record<string, unknown>> },
    call: Call,
  ): Promise<{
    readonly eligible: readonly ChainCandidate[];
    readonly excluded: readonly { readonly candidate: ChainCandidate; readonly reasonCode: string }[];
  }>;
  rank(input: { readonly eligible: readonly ChainCandidate[]; readonly stats?: Readonly<Record<string, unknown>> }, call: Call): Promise<readonly ChainCandidate[]>;
  next(
    input: { readonly history: readonly { readonly modelRef: string; readonly error: Failure }[]; readonly error: Failure; readonly remaining: Limit },
    call: Call,
  ): Promise<
    | { readonly action: "wait"; readonly delayMs: number; readonly candidate: ChainCandidate; readonly reasonCode: string }
    | { readonly action: "switch"; readonly candidate: ChainCandidate; readonly reasonCode: string }
    | { readonly action: "stop"; readonly reasonCode: string }
  >;
  settle(
    input: { readonly attemptId: string; readonly usage: CacheUsage },
    call: Call,
  ): Promise<{ readonly costMicros: number; readonly currency: string; readonly pricingStatus: "exact" | "partial" | "unknown" }>;
}

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createVertexGeminiChatClient, requestVertexGemini } from "./vertex-gemini.js";
import { createBedrockChatClient, normalizeBedrockUsage } from "./bedrock.js";
import { createCopilotChatClient } from "./github-copilot.js";
export { forwardBuiltinCopilotRequest, resolveCopilotModel } from "./github-copilot.js";
export { decodeBedrockFrame, encodeBedrockFrame, forwardBuiltinBedrockRequest, type ConverseStreamOutput } from "./bedrock.js";
export { vertexModelId } from "./vertex-gemini.js";

export const llmPackageName = "@aicr/llm";

export function getModelCatalogBundledSnapshotPath(): string {
	return join(dirname(fileURLToPath(import.meta.url)), "../assets/model-catalog/models-dev.json");
}

export * from "./provider-presets.js";

export type ModelProviderKind =
	| "openai_compatible"
	| "azure_openai"
	| "anthropic"
	| "vertex_ai"
	| "bedrock"
	| "google_ai_studio"
	| "ollama"
	| "copilot";

export type CatalogSource = "override" | "config" | "remote" | "bundled" | "cache";

export type ModelStatus =
	| "stable"
	| "preview"
	| "experimental"
	| "alpha"
	| "beta"
	| "deprecated"
	| "shutdown";

export type ReasoningEffort = "minimal" | "low" | "medium" | "high" | "max";

export interface ModelSpec {
	readonly providerKind: ModelProviderKind;
	readonly providerId: string;
	readonly modelId: string;
	readonly baseUrl?: string;
	readonly apiKeyEnv?: string;
	/** Literal API key; wins over apiKeyEnv when both resolve (config enforces exclusivity). */
	readonly apiKey?: string;
	readonly organization?: string;
	readonly extraHeaders?: Readonly<Record<string, string>>;
	readonly extraBody?: Readonly<Record<string, unknown>>;
	readonly extraParams?: Readonly<Record<string, unknown>>;
	readonly httpProxy?: string;
	readonly timeoutMs?: number;
	readonly maxRetries?: number;
	readonly apiVersion?: string;
	readonly vertexProject?: string;
	readonly vertexLocation?: string;
	readonly googleApplicationCredentialsEnv?: string;
	readonly googleApplicationCredentials?: string;
	readonly awsRegion?: string;
	readonly awsAccessKeyEnv?: string;
	readonly awsSecretKeyEnv?: string;
	readonly awsSessionTokenEnv?: string;
	readonly awsAccessKey?: string;
	readonly awsSecretKey?: string;
	readonly awsSessionToken?: string;
	readonly awsProfile?: string;
	readonly copilotAuthFile?: string;
	readonly anthropicVersion?: string;
	readonly anthropicBeta?: readonly string[];
	readonly cacheControl?: "ephemeral" | "off";
	readonly thinkingLevel?: "off" | "minimal" | "low" | "medium" | "high" | "max";
	readonly thinkingBudgetTokens?: number;
	readonly reasoningEffort?: ReasoningEffort;
	readonly thinking?: { readonly enabled: boolean; readonly budgetTokens?: number };
	readonly responseFormat?: { readonly kind: "json_schema" | "json_object" | "text"; readonly schema?: unknown };
	readonly toolChoice?: "auto" | "none" | "required" | { readonly name: string };
	readonly parallelToolCalls?: boolean;
	readonly seed?: number;
	readonly logitBias?: Readonly<Record<string, number>>;
	readonly dropParams?: readonly string[];
	readonly allowedOpenaiParams?: readonly string[];
	readonly contextWindow?: number;
	readonly supportsToolCall?: boolean;
	readonly supportsVision?: boolean;
	readonly supportsCachePrompt?: boolean;
	readonly maxInputTokens?: number;
	readonly maxOutputTokens?: number;
	readonly costInputPerMTok?: number;
	readonly costOutputPerMTok?: number;
	readonly costCacheReadPerMTok?: number;
	readonly costCacheWritePerMTok?: number;
	readonly costReasoningPerMTok?: number;
	readonly costInputAudioPerMTok?: number;
	readonly costOutputAudioPerMTok?: number;
	readonly supportsReasoning?: boolean;
	// Descriptive list of every reasoning-effort tier the catalog advertises
	// (e.g. "none", "minimal", "low", "medium", "high", "xhigh", "max", "default").
	// Kept as plain strings so mainstream tiers like GPT-5.x `xhigh` or DeepSeek
	// `max` are not dropped; `defaultReasoningEffort` stays the narrow request value.
	readonly supportedReasoningEfforts?: readonly string[];
	readonly defaultReasoningEffort?: ReasoningEffort;
	readonly thinkingModes?: readonly string[];
	readonly supportsInterleavedReasoning?: boolean;
	readonly interleavedReasoningField?: string;
	readonly supportsStructuredOutput?: boolean;
	readonly supportsTemperature?: boolean;
	readonly supportsStreaming?: boolean;
	readonly supportsLogprobs?: boolean;
	readonly supportsAttachment?: boolean;
	readonly supportsSearch?: boolean;
	readonly supportsComputerUse?: boolean;
	readonly nativeToolCapabilities?: readonly string[];
	readonly supportedRequestParameters?: readonly string[];
	readonly unsupportedRequestParameters?: readonly string[];
	readonly inputModalities?: readonly string[];
	readonly outputModalities?: readonly string[];
	readonly catalogSource?: CatalogSource;
	readonly catalogId?: string;
	readonly displayName?: string;
	readonly family?: string;
	readonly knowledgeCutoff?: string;
	readonly trainingCutoff?: string;
	readonly releaseDate?: string;
	readonly lastUpdated?: string;
	readonly modelStatus?: ModelStatus;
	readonly openWeights?: boolean;
	readonly license?: string;
	readonly modelLinks?: Readonly<Record<string, string>>;
	readonly providerDisplayName?: string;
	readonly providerNpmPackage?: string;
	readonly providerEnvVars?: readonly string[];
	readonly providerApiBaseUrl?: string;
	readonly providerDocsUrl?: string;
	readonly providerModelAliases?: readonly string[];
	readonly providerModelIds?: readonly string[];
	readonly preferredEndpoint?: string;
	readonly latencyClass?: string;
	readonly priorityTierSupported?: boolean;
	readonly rateLimitTier?: string;
	readonly concurrencyLimit?: number;
	readonly throughputHintTokensPerSecond?: number;
}

export type ChatMessageRole = "system" | "user" | "assistant" | "tool";

export interface ChatMessage {
	readonly role: ChatMessageRole;
	readonly content: string;
	readonly name?: string;
}

export interface ChatCompletionInput {
	readonly model: ModelSpec;
	readonly messages: readonly ChatMessage[];
	readonly maxTokens?: number;
	readonly temperature?: number;
	readonly signal?: AbortSignal;
	/** A bounded host task owns the request shape across all gateway fallback models. */
	readonly useModelRequestOverrides?: false;
	/** Request JSON mode only on providers configured for structured output. Never inherit a task-specific schema. */
	readonly preferJsonObject?: boolean;
	/** Authorized, single-model work with a physical budget including the initial attempt. */
	readonly pinnedMaxAttempts?: number;
	readonly beginModelRequest?: (model: ModelSpec) => Promise<(receipt: DirectModelRequestReceipt) => Promise<void>>;
	readonly dispatchModelRequest?: <T>(send: () => Promise<T>) => Promise<T>;
}

export type ChatCompletionFinishReason = "stop" | "length" | "content_filter" | "tool_calls" | "other";

export function normalizeFinishReason(raw: unknown): ChatCompletionFinishReason | undefined {
	if (typeof raw !== "string") {
		return undefined;
	}

	const normalized = raw.trim().toLowerCase();
	if (!normalized) {
		return undefined;
	}

	switch (normalized) {
		case "stop":
		case "end_turn":
		case "stop_sequence":
		case "pause_turn":
			return "stop";
		case "length":
		case "max_tokens":
		case "model_context_window_exceeded":
			return "length";
		case "content_filter":
		case "content_filtered":
		case "guardrail_intervened":
		case "refusal":
		case "safety":
		case "recitation":
		case "blocklist":
		case "prohibited_content":
		case "spii":
			return "content_filter";
		case "tool_calls":
		case "tool_use":
		case "tooluse":
		case "function_call":
			return "tool_calls";
		default:
			return "other";
	}
}

export interface DirectModelRequestReceipt {
	readonly timing?: { dispatchMs: number; elapsedMs: number; headersMs?: number; firstByteMs?: number };
	readonly state: "not_sent" | "completed" | "rejected" | "interrupted";
	readonly status?: number;
	readonly finishReason?: ChatCompletionFinishReason;
	readonly usage?: ChatCompletionUsage;
	readonly estimatedCostUsd?: number;
	readonly pricing?: "catalog" | "catalog_partial" | "fallback";
}

export function dispatchDirectModelRequest<T>(input: ChatCompletionInput, send: () => Promise<T>): Promise<T> {
	return input.dispatchModelRequest ? input.dispatchModelRequest(send) : send();
}

export interface ChatCompletionUsage {
	readonly promptTokens?: number;
	readonly completionTokens?: number;
	readonly reasoningTokens?: number;
	readonly totalTokens?: number;
	readonly cachedPromptTokens?: number;
	readonly cacheCreationTokens?: number;
}

export interface ChatCompletionResult {
	readonly providerId: string;
	readonly modelId: string;
	readonly content: string;
	readonly reasoningContent?: string;
	readonly finishReason?: ChatCompletionFinishReason;
	readonly usage?: ChatCompletionUsage;
	readonly raw: unknown;
}

export interface ResponseLike {
	readonly ok: boolean;
	readonly status: number;
	readonly statusText: string;
	readonly headers: { get(name: string): string | null };
	json(): Promise<unknown>;
	text(): Promise<string>;
}

export type FetchLike = (
	input: string,
	init?: {
		readonly method?: string;
		readonly headers?: Readonly<Record<string, string>>;
		readonly body?: string;
		readonly signal?: AbortSignal;
	},
) => Promise<ResponseLike>;

export interface OpenAICompatibleClientOptions {
	readonly fetch?: FetchLike;
	readonly apiKeyResolver?: (envName: string) => string | undefined;
}

export interface ChatCompletionClient {
	complete(input: ChatCompletionInput): Promise<ChatCompletionResult>;
}

export class LlmProviderError extends Error {
	readonly status?: number;
	readonly retryAfter?: string;
	readonly responseBody?: string;

	constructor(
		message: string,
		options: { readonly status?: number; readonly retryAfter?: string; readonly responseBody?: string } = {},
	) {
		super(message);
		this.name = "LlmProviderError";
		if (options.status !== undefined) {
			this.status = options.status;
		}
		if (options.retryAfter !== undefined) {
			this.retryAfter = options.retryAfter;
		}
		if (options.responseBody !== undefined) {
			this.responseBody = options.responseBody;
		}
	}
}

function defaultFetch(): FetchLike {
	const candidate = globalThis.fetch;
	if (!candidate) {
		throw new TypeError("No global fetch implementation is available.");
	}

	return candidate as unknown as FetchLike;
}

function normalizeBaseUrl(model: ModelSpec): string {
	if (model.baseUrl) {
		return model.baseUrl.replace(/\/+$/u, "");
	}

	if (model.providerKind === "openai_compatible") {
		return "https://api.openai.com/v1";
	}

	if (model.providerKind === "ollama") {
		return "http://127.0.0.1:11434/v1";
	}

	throw new TypeError(`Provider kind ${model.providerKind} is not OpenAI-compatible.`);
}

function buildHeaders(
	model: ModelSpec,
	apiKeyResolver: (envName: string) => string | undefined,
): Record<string, string> {
	const headers: Record<string, string> = {
		"content-type": "application/json",
		...(model.extraHeaders ?? {}),
	};

	if (model.organization) {
		headers["openai-organization"] = model.organization;
	}

	if (model.apiKey) {
		headers.authorization = `Bearer ${model.apiKey}`;
	} else if (model.apiKeyEnv) {
		const apiKey = apiKeyResolver(model.apiKeyEnv);
		if (!apiKey) {
			throw new LlmProviderError(`Missing API key environment variable: ${model.apiKeyEnv}`);
		}
		headers.authorization = `Bearer ${apiKey}`;
	}

	return headers;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function firstStringField(value: Record<string, unknown>, keys: readonly string[]): string | undefined {
	for (const key of keys) {
		const candidate = value[key];
		if (typeof candidate === "string") {
			return candidate;
		}
	}

	return undefined;
}

function collectReasoningValue(value: unknown): string[] {
	if (typeof value === "string" && value.length > 0) {
		return [value];
	}

	if (Array.isArray(value)) {
		return value.flatMap((entry) => collectReasoningValue(entry));
	}

	if (!isRecord(value)) {
		return [];
	}

	const text = firstStringField(value, [
		"text",
		"content",
		"reasoning",
		"reasoning_content",
		"reasoningContent",
		"thinking",
		"thought",
	]);

	return text ? [text] : [];
}

function isReasoningContentPart(part: Record<string, unknown>): boolean {
	const type = typeof part.type === "string" ? part.type.toLowerCase() : "";
	return part.thought === true || part.is_thought === true || /reason|think|thought/u.test(type);
}

function extractTextFromContentPart(part: unknown): string | undefined {
	if (typeof part === "string") {
		return part;
	}

	if (!isRecord(part)) {
		return undefined;
	}

	return firstStringField(part, ["text", "content", "output_text", "reasoning", "thinking"]);
}

function extractContentParts(content: unknown): { readonly content: string; readonly reasoningContent?: string } {
	if (typeof content === "string") {
		return { content };
	}

	if (content === null || content === undefined) {
		return { content: "" };
	}

	if (Array.isArray(content)) {
		const finalText: string[] = [];
		const reasoningText: string[] = [];
		for (const part of content) {
			const text = extractTextFromContentPart(part);
			if (text === undefined) {
				continue;
			}

			if (isRecord(part) && isReasoningContentPart(part)) {
				reasoningText.push(text);
			} else {
				finalText.push(text);
			}
		}

		return {
			content: finalText.join(""),
			...(reasoningText.length > 0 ? { reasoningContent: reasoningText.join("\n") } : {}),
		};
	}

	throw new LlmProviderError("OpenAI-compatible response message content is not text.");
}

function extractToolCallsAsJson(toolCalls: unknown): string | undefined {
	if (!Array.isArray(toolCalls) || toolCalls.length === 0) {
		return undefined;
	}

	const translated = toolCalls.flatMap((entry) => {
		if (!isRecord(entry) || !isRecord(entry.function)) {
			return [];
		}

		const name = typeof entry.function.name === "string" ? entry.function.name : undefined;
		if (!name) {
			return [];
		}

		let input: unknown = {};
		if (typeof entry.function.arguments === "string" && entry.function.arguments.trim()) {
			try {
				input = JSON.parse(entry.function.arguments) as unknown;
			} catch {
				input = { arguments: entry.function.arguments };
			}
		}

		return [{ name, input }];
	});

	return translated.length > 0 ? JSON.stringify({ toolCalls: translated }) : undefined;
}

function extractContent(raw: unknown): { readonly content: string; readonly reasoningContent?: string } {
	if (!raw || typeof raw !== "object" || !("choices" in raw) || !Array.isArray(raw.choices)) {
		throw new LlmProviderError("OpenAI-compatible response did not include choices[].");
	}

	const firstChoice = raw.choices[0] as unknown;
	if (!firstChoice || typeof firstChoice !== "object" || !("message" in firstChoice)) {
		throw new LlmProviderError("OpenAI-compatible response did not include choices[0].message.");
	}

	const message = firstChoice.message as unknown;
	if (!isRecord(message)) {
		throw new LlmProviderError("OpenAI-compatible response did not include choices[0].message.");
	}

	if (!("content" in message) && !("tool_calls" in message)) {
		throw new LlmProviderError("OpenAI-compatible response did not include message content.");
	}

	const extracted = extractContentParts(message.content);
	const toolCallContent = extracted.content ? undefined : extractToolCallsAsJson(message.tool_calls);
	const reasoningText = [
		...collectReasoningValue(message.reasoning_content),
		...collectReasoningValue(message.reasoningContent),
		...collectReasoningValue(message.reasoning),
		...collectReasoningValue(message.thinking),
		...collectReasoningValue(message.thought),
		...collectReasoningValue(message.reasoning_details),
		...collectReasoningValue(message.reasoningDetails),
		...(extracted.reasoningContent ? [extracted.reasoningContent] : []),
	];

	return {
		content: toolCallContent ?? extracted.content,
		...(reasoningText.length > 0 ? { reasoningContent: reasoningText.join("\n") } : {}),
	};
}

function buildResponseFormat(format: ModelSpec["responseFormat"]): Record<string, unknown> | undefined {
	if (!format) {
		return undefined;
	}

	if (format.kind === "text") {
		return { type: "text" };
	}

	if (format.kind === "json_object") {
		return { type: "json_object" };
	}

	const schema = format.schema;
	if (isRecord(schema) && typeof schema.name === "string" && schema.schema !== undefined) {
		return { type: "json_schema", json_schema: schema };
	}

	return {
		type: "json_schema",
		json_schema: {
			name: "aicr_review_result",
			strict: true,
			schema: schema ?? {},
		},
	};
}

function thinkingLevelToReasoningEffort(level: ModelSpec["thinkingLevel"]): ModelSpec["reasoningEffort"] | undefined {
	switch (level) {
		case "minimal":
			return "minimal";
		case "low":
			return "low";
		case "medium":
			return "medium";
	case "high":
		return "high";
	case "max":
		return "max";
		case "off":
		case undefined:
			return undefined;
	}
}

function normalizeToolChoice(toolChoice: ModelSpec["toolChoice"]): unknown {
	if (!toolChoice) {
		return undefined;
	}

	if (typeof toolChoice === "string") {
		return toolChoice;
	}

	return { type: "function", function: { name: toolChoice.name } };
}

function applyOpenAIParamFilters(body: Record<string, unknown>, model: ModelSpec): Record<string, unknown> {
	const filtered = { ...body };
	for (const param of model.dropParams ?? []) {
		delete filtered[param];
	}

	if (model.allowedOpenaiParams && model.allowedOpenaiParams.length > 0) {
		const alwaysAllowed = new Set(["model", "messages", "stream"]);
		const allowed = new Set([...model.allowedOpenaiParams, ...alwaysAllowed]);
		for (const key of Object.keys(filtered)) {
			if (!allowed.has(key)) {
				delete filtered[key];
			}
		}
	}

	return filtered;
}

function buildOpenAICompatibleBody(input: ChatCompletionInput): Record<string, unknown> {
	const responseFormat = buildResponseFormat(input.model.responseFormat);
	const reasoningEffort = input.model.reasoningEffort ?? input.model.defaultReasoningEffort ?? thinkingLevelToReasoningEffort(input.model.thinkingLevel);
	const toolChoice = normalizeToolChoice(input.model.toolChoice);
	const thinking = input.model.thinking;
	const body: Record<string, unknown> = {
		model: input.model.modelId,
		messages: input.messages.map((message) => ({
			role: message.role,
			content: message.content,
			...(message.name ? { name: message.name } : {}),
		})),
		stream: false,
		...(input.temperature !== undefined ? { temperature: input.temperature } : {}),
		...(input.maxTokens !== undefined ? { max_tokens: input.maxTokens } : {}),
		...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
		...(input.model.thinkingBudgetTokens !== undefined
			? { thinking_budget_tokens: input.model.thinkingBudgetTokens }
			: {}),
		...(thinking
			? {
				thinking: {
					enabled: thinking.enabled,
					...(thinking.budgetTokens !== undefined ? { budget_tokens: thinking.budgetTokens } : {}),
				},
			}
			: {}),
		...(responseFormat ? { response_format: responseFormat } : {}),
		...(toolChoice !== undefined ? { tool_choice: toolChoice } : {}),
		...(input.model.parallelToolCalls !== undefined ? { parallel_tool_calls: input.model.parallelToolCalls } : {}),
		...(input.model.seed !== undefined ? { seed: input.model.seed } : {}),
		...(input.model.logitBias ? { logit_bias: input.model.logitBias } : {}),
		...(input.model.extraParams ?? {}),
		...(input.model.extraBody ?? {}),
	};

	return applyOpenAIParamFilters(body, input.model);
}

/** Forward a Pi-serialized tool conversation through the pinned AICR model. */
export async function forwardBuiltinChatRequest(
	model: ModelSpec, serialized: string, signal: AbortSignal, dispatch: typeof fetch = fetch,
): Promise<Response> {
	const body: unknown = JSON.parse(serialized);
	if (model.providerKind === "vertex_ai") {
		if (!isRecord(body)) throw new TypeError("Invalid built-in agent Vertex request.");
		return requestVertexGemini(model, { ...body, ...model.extraBody, contents: body.contents, tools: body.tools }, true, signal, dispatch);
	}
	const google = model.providerKind === "google_ai_studio";
	if (!isRecord(body) || (google ? !Array.isArray(body.contents) :
		body.model !== model.modelId || body.stream !== true || !Array.isArray(body.messages))) {
		throw new TypeError("Invalid built-in agent model request.");
	}
	const anthropic = model.providerKind === "anthropic";
	const baseUrl = new URL(google ? model.baseUrl ?? "https://generativelanguage.googleapis.com/v1beta"
		: anthropic ? model.baseUrl ?? "https://api.anthropic.com" : normalizeBaseUrl(model));
	if (!["http:", "https:"].includes(baseUrl.protocol) || baseUrl.username || baseUrl.password || baseUrl.search || baseUrl.hash) {
		throw new TypeError("Invalid built-in agent model endpoint.");
	}
	const configured = google || anthropic ? model.extraBody : buildOpenAICompatibleBody({ model, messages: [] });
	const payload = google || anthropic ? { ...body, ...configured } : applyOpenAIParamFilters({ ...body, ...configured }, model);
	if (google) payload.contents = body.contents;
	else {
		payload.model = model.modelId;
		payload.messages = body.messages;
		payload.stream = true;
	}
	payload.tools = body.tools;
	const timeout = model.timeoutMs === undefined ? signal : AbortSignal.any([signal, AbortSignal.timeout(model.timeoutMs)]);
	const googleModel = model.modelId.replace(/^models\//u, "");
	const path = google ? `/models/${encodeURIComponent(googleModel)}:streamGenerateContent`
		: anthropic ? "/v1/messages" : "/chat/completions";
	const url = new URL(`${baseUrl.toString().replace(/\/+$/u, "")}${path}`);
	if (anthropic) url.searchParams.set("beta", "true");
	if (google) url.searchParams.set("alt", "sse");
	const resolveKey = (name: string) => process.env[name];
	const headers = google ? buildGoogleAiStudioHeaders(model, resolveKey)
		: anthropic ? buildAnthropicHeaders(model, resolveKey) : buildHeaders(model, resolveKey);
	if (model.providerKind === "azure_openai") {
		url.searchParams.set("api-version", model.apiVersion ?? "2024-06-01");
		const key = model.apiKey ?? (model.apiKeyEnv ? resolveKey(model.apiKeyEnv) : undefined);
		if (key) { delete headers.authorization; headers["api-key"] = key; }
	}
	return dispatch(url, {
		method: "POST", headers,
		body: JSON.stringify(payload), redirect: "error", signal: timeout,
	});
}

function extractUsage(raw: unknown): ChatCompletionUsage | undefined {
	if (!raw || typeof raw !== "object" || !("usage" in raw)) {
		return undefined;
	}

	const usage = raw.usage as Record<string, unknown> | undefined;
	if (!usage) {
		return undefined;
	}

	const promptDetails = isRecord(usage.prompt_tokens_details) ? usage.prompt_tokens_details : undefined;
	const cachedFromDetails = promptDetails && typeof promptDetails.cached_tokens === "number"
		? promptDetails.cached_tokens
		: undefined;
	const cachedFromHit = typeof usage.prompt_cache_hit_tokens === "number" ? usage.prompt_cache_hit_tokens : undefined;
	const cachedTokens = cachedFromHit ?? cachedFromDetails;

	return {
		...(typeof usage.prompt_tokens === "number" ? { promptTokens: usage.prompt_tokens } : {}),
		...(isRecord(usage.completion_tokens_details) && typeof usage.completion_tokens_details.reasoning_tokens === "number"
			? { reasoningTokens: usage.completion_tokens_details.reasoning_tokens } : {}),
		...(typeof usage.completion_tokens === "number" ? { completionTokens: usage.completion_tokens } : {}),
		...(typeof usage.total_tokens === "number" ? { totalTokens: usage.total_tokens } : {}),
		...(cachedTokens !== undefined ? { cachedPromptTokens: cachedTokens } : {}),
	};
}

/** Read billable counters and observe protocol terminal markers in one upstream SSE response. */
export function createBuiltinModelUsageReader(kind: ModelProviderKind) {
	const decoder = new TextDecoder();
	let line = "";
	let data: string[] = [];
	let usage: ChatCompletionUsage | undefined;
	let anthropicUsage: Record<string, unknown> = {};
	let terminalObserved = false;
	const consume = () => {
		const encoded = data.join("\n");
		data = [];
		if (!encoded) return;
		if (encoded === "[DONE]") { terminalObserved = true; return; }
		let event: unknown;
		try { event = JSON.parse(encoded); }
		catch { return; }
		if (!isRecord(event)) return;
		terminalObserved ||= event.type === "message_stop" || event.type === "response.completed" ||
			event.type === "response.failed" || event.type === "response.incomplete" || isRecord(event.messageStop) ||
			(Array.isArray(event.choices) && event.choices.some(choice => isRecord(choice) && typeof choice.finish_reason === "string")) ||
			(Array.isArray(event.candidates) && event.candidates.some(candidate => isRecord(candidate) && typeof candidate.finishReason === "string"));
		if (kind === "anthropic" || (kind === "copilot" && (event.type === "message_start" || event.type === "message_delta"))) {
			const counters = event.type === "message_start" && isRecord(event.message) ? event.message.usage : event.usage;
			if (isRecord(counters)) anthropicUsage = { ...anthropicUsage, ...counters };
		} else if (kind === "google_ai_studio" || kind === "vertex_ai") {
			usage = extractGoogleUsage(event) ?? usage;
		} else if (kind === "bedrock" && isRecord(event.metadata) && isRecord(event.metadata.usage)) {
			usage = normalizeBedrockUsage(event.metadata.usage as unknown as Parameters<typeof normalizeBedrockUsage>[0]) ?? usage;
		} else if (kind === "copilot" && isRecord(event.response) && isRecord(event.response.usage)) {
			const { input_tokens, output_tokens, total_tokens, input_tokens_details } = event.response.usage;
			usage = { ...(typeof input_tokens === "number" ? { promptTokens: input_tokens } : {}),
				...(typeof output_tokens === "number" ? { completionTokens: output_tokens } : {}),
				...(typeof total_tokens === "number" ? { totalTokens: total_tokens } : {}),
				...(isRecord(input_tokens_details) && typeof input_tokens_details.cached_tokens === "number"
					? { cachedPromptTokens: input_tokens_details.cached_tokens } : {}) };
		} else {
			usage = extractUsage(event) ?? usage;
		}
	};
	const push = (text: string) => {
		const lines = (line + text).split("\n");
		line = lines.pop() ?? "";
		for (const segment of lines) {
			const normalized = segment.endsWith("\r") ? segment.slice(0, -1) : segment;
			if (normalized === "") consume();
			else if (normalized.startsWith("data:")) data.push(normalized.slice(5).replace(/^ /u, ""));
		}
	};
	return {
		push(chunk: Uint8Array) { push(decoder.decode(chunk, { stream: true })); },
		get terminalObserved() { return terminalObserved; },
		finish(): ChatCompletionUsage | undefined {
			push(decoder.decode() + "\n\n");
			if (kind !== "anthropic" && (kind !== "copilot" || Object.keys(anthropicUsage).length === 0)) return usage;
			const found = extractAnthropicUsage({ usage: anthropicUsage });
			if (!found || Object.keys(found).length === 0) return undefined;
			return { ...found, ...(found.totalTokens === undefined && found.promptTokens !== undefined && found.completionTokens !== undefined
				? { totalTokens: found.promptTokens + found.completionTokens } : {}) };
		},
	};
}

export {
	createResilientChatClient,
	DailyBudgetTracker,
	estimateCost,
	extractModelPricing,
	isContextOverflowError,
	isLlmQuotaExhaustedError,
	LlmBudgetExceededError,
	LlmFallbackExhaustedError,
	type LlmGatewayBudgetConfig,
	type LlmGatewayFallbackEntry,
	type LlmGatewayOptions,
	type LlmGatewayPerProviderOverride,
	type LlmGatewayProviderConfig,
	type LlmGatewayRetryConfig,
	type LlmGatewayCallResult,
	type LlmGatewayChatClient,
	type ModelPricing,
} from "./gateway.js";

export {
	buildCompactedDiff,
	compressDiff,
	estimatePromptTokenCount,
	generatePerFileSummaries,
	MAX_DIFF_SUMMARY_REQUESTS,
	scoreAndSelectHunks,
	shouldTriggerCompression,
	type CompressionConfig,
	type CompressionInput,
	type CompressionResult,
	type CompressDiffOptions,
	type ScoredHunk,
} from "./compression.js";

import { buildAnthropicHeaders, createAnthropicChatClient, extractAnthropicUsage } from "./anthropic.js";
export { createAnthropicChatClient } from "./anthropic.js";
export type { AnthropicClientOptions } from "./anthropic.js";
import { buildGoogleAiStudioHeaders, createGoogleAiStudioChatClient, extractGoogleUsage } from "./google-ai-studio.js";
export { createGoogleAiStudioChatClient } from "./google-ai-studio.js";
export type { GoogleAiStudioClientOptions } from "./google-ai-studio.js";

export {
	mapCatalogEntryToModelSpecFields,
	parseModelsDevApiJson,
	resolveCatalogEntry,
} from "./model-catalog.js";
export type {
	CatalogMatchStrategy,
	CatalogResolutionHints,
	CatalogResolutionResult,
	ModelCatalogEntry,
} from "./model-catalog.js";

export function createOpenAICompatibleChatClient(
	options: OpenAICompatibleClientOptions = {},
): ChatCompletionClient {
	const fetchImpl = options.fetch ?? defaultFetch();
	const apiKeyResolver = options.apiKeyResolver ?? ((envName: string) => process.env[envName]);

	return {
		async complete(input: ChatCompletionInput): Promise<ChatCompletionResult> {
			const baseUrl = normalizeBaseUrl(input.model);
			const body = buildOpenAICompatibleBody(input);
			const request = {
				method: "POST",
				headers: buildHeaders(input.model, apiKeyResolver),
				body: JSON.stringify(body),
				...(input.signal ? { signal: input.signal } : {}),
			};
			const response = await dispatchDirectModelRequest(input, () => fetchImpl(`${baseUrl}/chat/completions`, request));

			if (!response.ok) {
				const responseBody = await response.text();
				const retryAfter = response.headers.get("retry-after");
				throw new LlmProviderError(`OpenAI-compatible provider returned ${response.status}.`, {
					status: response.status,
					...(retryAfter ? { retryAfter } : {}),
					responseBody,
				});
			}

			const raw = await response.json();
			const usage = extractUsage(raw);
			const extracted = extractContent(raw);
			const finishReason =
				isRecord(raw) && Array.isArray(raw.choices) && isRecord(raw.choices[0])
					? normalizeFinishReason(raw.choices[0].finish_reason)
					: undefined;
			return {
				providerId: input.model.providerId,
				modelId: input.model.modelId,
				content: extracted.content,
				...(extracted.reasoningContent ? { reasoningContent: extracted.reasoningContent } : {}),
				...(finishReason ? { finishReason } : {}),
				...(usage ? { usage } : {}),
				raw,
			};
		},
	};
}

export function createChatClientFromModelSpec(model: ModelSpec): ChatCompletionClient {
	switch (model.providerKind) {
		case "openai_compatible":
		case "ollama":
			return createOpenAICompatibleChatClient();
		case "azure_openai": {
			const apiVersion = model.apiVersion ?? "2024-06-01";
			const azureOpts: OpenAICompatibleClientOptions = {
				fetch: async (input, init) => {
					const url = new URL(input);
					url.searchParams.set("api-version", apiVersion);
					const resolvedUrl = url.toString();
					const candidate = globalThis.fetch;
					if (!candidate) {
						throw new TypeError("No global fetch implementation is available.");
					}
					const apiKey = model.apiKey ?? (model.apiKeyEnv ? process.env[model.apiKeyEnv] : undefined);
					const headers: Record<string, string> = {
						...(init?.headers ?? {}),
						"content-type": "application/json",
						...(apiKey ? { "api-key": apiKey } : {}),
					};
				return candidate(resolvedUrl, { ...init, headers }) as unknown as Awaited<ReturnType<FetchLike>>;
			},
		};
		if (model.apiKeyEnv) {
			(azureOpts as Record<string, unknown>).apiKeyResolver = (envName: string) => process.env[envName];
		}
		return createOpenAICompatibleChatClient(azureOpts);
		}
		case "anthropic":
			return createAnthropicChatClient();
		case "google_ai_studio":
			return createGoogleAiStudioChatClient();
		case "vertex_ai":
			return createVertexGeminiChatClient();
		case "bedrock":
			return createBedrockChatClient();
		case "copilot":
			return createCopilotChatClient();
	}
}

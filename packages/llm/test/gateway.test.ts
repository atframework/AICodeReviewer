import { describe, expect, it, vi } from "vitest";

import {
	createResilientChatClient,
	isLlmQuotaExhaustedError,
	LlmFallbackExhaustedError,
	LlmProviderError,
	type ChatCompletionClient,
	type ChatCompletionInput,
	type ChatCompletionResult,
	type LlmGatewayOptions,
	type ModelSpec,
} from "../src/index.js";

describe("isLlmQuotaExhaustedError", () => {
	it.each([
		[
			"OpenAI insufficient_quota",
			new LlmProviderError("Request failed", {
				status: 429,
				responseBody: JSON.stringify({ error: { code: "insufficient_quota" } }),
			}),
		],
		[
			"Anthropic enforced spend limit",
			new LlmProviderError("Your organization has reached its monthly spend limit", {
				status: 400,
				responseBody: JSON.stringify({ error: { type: "enforced_spend_limit_reached" } }),
			}),
		],
		[
			"Anthropic custom spend limit message",
			new LlmProviderError("Your organization has reached the specified API usage limits", { status: 400 }),
		],
		[
			"Google daily quota",
			new LlmProviderError("Resource exhausted", {
				status: 429,
				responseBody: JSON.stringify({ error: { status: "RESOURCE_EXHAUSTED", reason: "quota_exceeded" } }),
			}),
		],
		[
			"AWS Bedrock service quota",
			new LlmProviderError("Service quota for your account has been exceeded", {
				status: 400,
				responseBody: JSON.stringify({ __type: "ServiceQuotaExceededException" }),
			}),
		],
		[
			"DeepSeek balance",
			new LlmProviderError("Insufficient Balance", { status: 402 }),
		],
		[
			"Alibaba monthly allocation",
			new LlmProviderError("Allocated quota exceeded: Month allocated quota exceeded", { status: 429 }),
		],
		[
			"OpenCode v2 durable provider.quota session error",
			new Error("Agent opencode exited with code 1: Request rejected [provider.quota]"),
		],
		[
			"OpenCode v2 workspace budget limit session error",
			new Error("Agent opencode exited with code 1: Model use is paused [provider.budget-limit]"),
		],
		[
			"OpenCode v2 Go usage limit session error",
			new Error("Agent opencode exited with code 1: Limit reached [provider.go-limit]"),
		],
		[
			"Zhipu coding-plan limit from production",
			new Error(
				"Agent stream error: 429 您已达到每周/每月使用上限，您的限额将在 2026-09-04 11:18:14 重置。 (type=1310)",
			),
		],
	])("recognizes %s", (_name, error) => {
		expect(isLlmQuotaExhaustedError(error)).toBe(true);
	});

	it.each([
		["generic HTTP 429", new LlmProviderError("rate limit exceeded", { status: 429 })],
		["Google capacity exhaustion", new Error("429 RESOURCE_EXHAUSTED: model capacity is temporarily unavailable")],
		["Azure token rate", new Error("Requests to the ChatCompletions operation have exceeded token rate limit")],
		["Zhipu concurrency limit", new Error("429 请求数超过了限制 (type=1302)")],
		["OpenCode v2 transient rate limit", new Error("Agent opencode exited with code 1: Too many requests [provider.rate-limit]")],
		["context overflow", new Error("maximum context length exceeded")],
	])("does not classify %s as exhausted account quota", (_name, error) => {
		expect(isLlmQuotaExhaustedError(error)).toBe(false);
	});
});

const baseModel: ModelSpec = {
	providerKind: "openai_compatible",
	providerId: "openai-prod",
	modelId: "gpt-test",
	baseUrl: "https://llm.example/v1/",
};

function makeClient(result: ChatCompletionResult): ChatCompletionClient {
	return {
		async complete(): Promise<ChatCompletionResult> {
			return result;
		},
	};
}

function makeFailingClient(error: unknown): ChatCompletionClient {
	return {
		async complete(): Promise<never> {
			throw error;
		},
	};
}

function makeToggleClient(results: (ChatCompletionResult | Error)[]): ChatCompletionClient {
	let callIndex = 0;
	return {
		async complete(): Promise<ChatCompletionResult> {
			const result = results[callIndex];
			callIndex++;
			if (result instanceof Error) {
				throw result;
			}

			return result;
		},
	};
}

function makeOptions(partial: Partial<LlmGatewayOptions> & Pick<LlmGatewayOptions, "clientFactory">): LlmGatewayOptions {
	return {
		providers: [
			{ id: "openai-prod", kind: "openai_compatible" },
			{ id: "anthropic-prod", kind: "openai_compatible" },
		],
		fallbackChain: [{ provider: "anthropic-prod", model: "claude-test", role: "heavy" }],
		...partial,
	};
}

describe("createResilientChatClient", () => {
	it("cancels retry backoff without another provider or fallback call", async () => {
		vi.useFakeTimers();
		try {
			const controller = new AbortController();
			const complete = vi.fn(async () => { throw new LlmProviderError("retry", { status: 503 }); });
			const factory = vi.fn(() => ({ complete }));
			const gateway = createResilientChatClient(makeOptions({ clientFactory: factory,
				retry: { maxAttempts: 4, backoff: { kind: "constant", baseMs: 60_000, jitter: false } } }));
			const pending = gateway.complete({ model: baseModel, messages: [], signal: controller.signal });
			const rejected = expect(pending).rejects.toThrow("cancel identity");
			await vi.advanceTimersByTimeAsync(1);
			controller.abort(new Error("cancel identity"));
			await rejected;
			expect(complete).toHaveBeenCalledTimes(1); expect(factory).toHaveBeenCalledTimes(1);
			expect(vi.getTimerCount()).toBe(0);
		} finally { vi.useRealTimers(); }
	});
	it("checks cancellation after the shared rate limiter and before creating an HTTP request", async () => {
		const controller = new AbortController(); const complete = vi.fn();
		const gateway = createResilientChatClient(makeOptions({ clientFactory: () => ({ complete }),
			beforeRequest: async () => { controller.abort(new Error("cancel while queued")); } }));
		await expect(gateway.complete({ model: baseModel, messages: [], signal: controller.signal })).rejects.toThrow("cancel while queued");
		expect(complete).not.toHaveBeenCalled();
	});
	it("returns the result from the primary client on success", async () => {
		const expected: ChatCompletionResult = {
			providerId: "openai-prod",
			modelId: "gpt-test",
			content: "ok",
			usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
			raw: {},
		};

		const gateway = createResilientChatClient(
			makeOptions({
				clientFactory: () => makeClient(expected),
			}),
		);

		const result = await gateway.complete({ model: baseModel, messages: [] });
		expect(result.content).toBe("ok");
		expect(result.fallbackCount).toBe(0);
		expect(result.retryCount).toBe(0);
	});

	it("falls back to the next model in the chain on fallback-eligible errors", async () => {
		const admitted: string[] = [];
		const primaryError = new LlmProviderError("primary failed", { status: 500 });
		const fallbackResult: ChatCompletionResult = {
			providerId: "anthropic-prod",
			modelId: "claude-test",
			content: "fallback ok",
			usage: { promptTokens: 5, completionTokens: 2, totalTokens: 7 },
			raw: {},
		};

		const gateway = createResilientChatClient(
			makeOptions({
				beforeRequest: async model => { admitted.push(model.providerId); },
				clientFactory: (model) => {
					if (model.providerId === "openai-prod") {
						return makeFailingClient(primaryError);
					}

					return makeClient(fallbackResult);
				},
			}),
		);

		const result = await gateway.complete({ model: baseModel, messages: [] });
		expect(result.content).toBe("fallback ok");
		expect(result.providerId).toBe("anthropic-prod");
		expect(result.fallbackCount).toBe(1);
		expect(admitted[0]).toBe("openai-prod");
		expect(admitted.at(-1)).toBe("anthropic-prod");
		expect(admitted).toHaveLength(result.retryCount + result.fallbackCount + 1);
	});

	it("throws non-retryable provider errors without falling back", async () => {
		const clientError = new LlmProviderError("bad request", { status: 400 });
		const onFallback = vi.fn();
		const fallbackFactory = vi.fn(() =>
			makeClient({ providerId: "anthropic-prod", modelId: "claude-test", content: "fallback", raw: {} }),
		);

		const gateway = createResilientChatClient(
			makeOptions({
				clientFactory: (model) => {
					if (model.providerId === "openai-prod") {
						return makeFailingClient(clientError);
					}

					return fallbackFactory();
				},
				onFallback,
			}),
		);

		await expect(gateway.complete({ model: baseModel, messages: [] })).rejects.toBe(clientError);
		expect(onFallback).not.toHaveBeenCalled();
		expect(fallbackFactory).not.toHaveBeenCalled();
	});

	it("falls back on context overflow errors even when the provider returns 400", async () => {
		const contextOverflowError = new LlmProviderError("context length exceeded", {
			status: 400,
			responseBody: "maximum context length exceeded",
		});
		const fallbackResult: ChatCompletionResult = {
			providerId: "anthropic-prod",
			modelId: "claude-test",
			content: "fallback ok",
			raw: {},
		};

		const gateway = createResilientChatClient(
			makeOptions({
				clientFactory: (model) => {
					if (model.providerId === "openai-prod") {
						return makeFailingClient(contextOverflowError);
					}

					return makeClient(fallbackResult);
				},
			}),
		);

		const result = await gateway.complete({ model: baseModel, messages: [] });

		expect(result.content).toBe("fallback ok");
		expect(result.fallbackCount).toBe(1);
	});

	it("retries on 429 errors before falling back", async () => {
		vi.useFakeTimers();
		try {
			const rateLimitError = new LlmProviderError("rate limited", { status: 429, retryAfter: "1" });
			const successResult: ChatCompletionResult = {
				providerId: "openai-prod",
				modelId: "gpt-test",
				content: "ok after retry",
				usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
				raw: {},
			};

			const sharedClient = makeToggleClient([rateLimitError, successResult]);
			const gateway = createResilientChatClient(
				makeOptions({
					clientFactory: () => sharedClient,
					retry: { maxAttempts: 3, backoff: { kind: "constant", baseMs: 10, jitter: false } },
				}),
			);

			let settled = false;
			const pending = gateway.complete({ model: baseModel, messages: [] }).then((result) => { settled = true; return result; });
			// The single retry waits exactly one 10ms constant backoff tick —
			// advancing less keeps it pending, hitting the tick resolves it.
			await vi.advanceTimersByTimeAsync(9);
			expect(settled).toBe(false);
			await vi.advanceTimersByTimeAsync(1);
			const result = await pending;

			expect(result.content).toBe("ok after retry");
			expect(result.retryCount).toBe(1);
			expect(result.fallbackCount).toBe(0);
			expect(vi.getTimerCount()).toBe(0);
		} finally { vi.useRealTimers(); }
	});

	it("moves directly to the next model when account quota is exhausted", async () => {
		const quotaError = new LlmProviderError("Insufficient Balance", { status: 402 });
		const fallbackResult: ChatCompletionResult = {
			providerId: "anthropic-prod",
			modelId: "claude-test",
			content: "fallback ok",
			raw: {},
		};
		let primaryCalls = 0;

		const gateway = createResilientChatClient(
			makeOptions({
				clientFactory: (currentModel) => {
					if (currentModel.providerId === "openai-prod") {
						return {
							async complete(): Promise<ChatCompletionResult> {
								primaryCalls++;
								throw quotaError;
							},
						};
					}

					return makeClient(fallbackResult);
				},
				retry: { maxAttempts: 3, backoff: { kind: "constant", baseMs: 1, jitter: false } },
			}),
		);

		const result = await gateway.complete({ model: baseModel, messages: [] });

		expect(result.content).toBe("fallback ok");
		expect(result.retryCount).toBe(0);
		expect(result.fallbackCount).toBe(1);
		expect(primaryCalls).toBe(1);
	});

	it("falls back after retry attempts are exhausted", async () => {
		const rateLimitError = new LlmProviderError("rate limited", { status: 429 });
		const fallbackResult: ChatCompletionResult = {
			providerId: "anthropic-prod",
			modelId: "claude-test",
			content: "fallback ok",
			usage: { promptTokens: 5, completionTokens: 2, totalTokens: 7 },
			raw: {},
		};

		const gateway = createResilientChatClient(
			makeOptions({
				clientFactory: (model) => {
					if (model.providerId === "openai-prod") {
						return makeFailingClient(rateLimitError);
					}

					return makeClient(fallbackResult);
				},
				retry: { maxAttempts: 2, backoff: { kind: "constant", baseMs: 1, jitter: false } },
			}),
		);

		const result = await gateway.complete({ model: baseModel, messages: [] });
		expect(result.content).toBe("fallback ok");
		expect(result.fallbackCount).toBe(1);
		expect(result.retryCount).toBe(1);
	});

	it("retries raw connection failures and succeeds without fallback", async () => {
		const okResult: ChatCompletionResult = {
			providerId: "openai-prod",
			modelId: "gpt-test",
			content: "ok after reconnect",
			usage: { promptTokens: 5, completionTokens: 2, totalTokens: 7 },
			raw: {},
		};
		const sharedClient = makeToggleClient([new TypeError("fetch failed"), okResult]);

		const gateway = createResilientChatClient(
			makeOptions({
				clientFactory: () => sharedClient,
				retry: { maxAttempts: 3, backoff: { kind: "constant", baseMs: 1, jitter: false } },
			}),
		);

		const result = await gateway.complete({ model: baseModel, messages: [] });
		expect(result.content).toBe("ok after reconnect");
		expect(result.retryCount).toBe(1);
		expect(result.fallbackCount).toBe(0);
	});

	it("falls back when the primary keeps failing with connection errors", async () => {
		const connectionError = new TypeError("fetch failed", {
			cause: Object.assign(new Error("connect timeout"), { code: "UND_ERR_CONNECT_TIMEOUT" }),
		});

		const gateway = createResilientChatClient(
			makeOptions({
				clientFactory: (model) => {
					if (model.providerId === "openai-prod") {
						return makeFailingClient(connectionError);
					}

					return makeClient({ providerId: "anthropic-prod", modelId: "claude-test", content: "fallback ok", raw: {} });
				},
				retry: { maxAttempts: 2, backoff: { kind: "constant", baseMs: 1, jitter: false } },
			}),
		);

		const result = await gateway.complete({ model: baseModel, messages: [] });
		expect(result.content).toBe("fallback ok");
		expect(result.fallbackCount).toBe(1);
		expect(result.retryCount).toBe(1);
	});

	it("treats maxAttempts as total provider calls and does not sleep after the final attempt", async () => {
		vi.useFakeTimers();
		try {
			const rateLimitError = new LlmProviderError("rate limited", { status: 429 });
			let primaryCalls = 0;

			const gateway = createResilientChatClient(
				makeOptions({
					clientFactory: (model) => {
						if (model.providerId === "openai-prod") {
							return {
								async complete(): Promise<never> {
									primaryCalls++;
									throw rateLimitError;
								},
							};
						}

						return makeClient({ providerId: "anthropic-prod", modelId: "claude-test", content: "fallback ok", raw: {} });
					},
					retry: { maxAttempts: 1, backoff: { kind: "constant", baseMs: 1000, jitter: false } },
				}),
			);

			const pending = gateway.complete({ model: baseModel, messages: [] });
			// Let the single allowed attempt run and fail; with maxAttempts
			// exhausted the failure must go straight to the fallback chain
			// instead of scheduling a 1000ms backoff timer.
			await vi.advanceTimersByTimeAsync(0);
			expect(vi.getTimerCount()).toBe(0);
			const result = await pending;

			expect(result.content).toBe("fallback ok");
			expect(primaryCalls).toBe(1);
			expect(result.retryCount).toBe(0);
		} finally { vi.useRealTimers(); }
	});

	it("throws LlmFallbackExhaustedError when all options fail", async () => {
		const primaryError = new LlmProviderError("primary failed", { status: 500 });
		const fallbackError = new LlmProviderError("fallback failed", { status: 500 });

		const gateway = createResilientChatClient(
			makeOptions({
				clientFactory: (model) => {
					if (model.providerId === "openai-prod") {
						return makeFailingClient(primaryError);
					}

					return makeFailingClient(fallbackError);
				},
				retry: { maxAttempts: 1, backoff: { kind: "constant", baseMs: 1, jitter: false } },
			}),
		);

		await expect(gateway.complete({ model: baseModel, messages: [] })).rejects.toMatchObject({
			name: LlmFallbackExhaustedError.name,
			message: expect.stringContaining("fallback failed"),
			lastError: fallbackError,
		});
	});

	it("calls onFallback callback when switching models", async () => {
		const primaryError = new LlmProviderError("primary failed", { status: 500 });
		const fallbackResult: ChatCompletionResult = {
			providerId: "anthropic-prod",
			modelId: "claude-test",
			content: "fallback ok",
			usage: { promptTokens: 5, completionTokens: 2, totalTokens: 7 },
			raw: {},
		};

		const onFallback = vi.fn();
		const gateway = createResilientChatClient(
			makeOptions({
				clientFactory: (model) => {
					if (model.providerId === "openai-prod") {
						return makeFailingClient(primaryError);
					}

					return makeClient(fallbackResult);
				},
				onFallback,
			}),
		);

		await gateway.complete({ model: baseModel, messages: [] });
		expect(onFallback).toHaveBeenCalledOnce();
		expect(onFallback).toHaveBeenCalledWith(
			expect.stringContaining("primary failed"),
			expect.objectContaining({ providerId: "openai-prod", modelId: "gpt-test" }),
			expect.objectContaining({ providerId: "anthropic-prod", modelId: "claude-test" }),
		);
	});

	it("respects per-provider overrides for retry limits", async () => {
		const rateLimitError = new LlmProviderError("rate limited", { status: 429 });
		const fallbackResult: ChatCompletionResult = {
			providerId: "anthropic-prod",
			modelId: "claude-test",
			content: "fallback ok",
			usage: { promptTokens: 5, completionTokens: 2, totalTokens: 7 },
			raw: {},
		};

		const gateway = createResilientChatClient(
			makeOptions({
				clientFactory: (model) => {
					if (model.providerId === "openai-prod") {
						return makeFailingClient(rateLimitError);
					}

					return makeClient(fallbackResult);
				},
				retry: { maxAttempts: 5, backoff: { kind: "constant", baseMs: 1, jitter: false } },
				perProviderOverrides: {
					"openai-prod": { maxAttempts: 1 },
				},
			}),
		);

		const result = await gateway.complete({ model: baseModel, messages: [] });
		expect(result.content).toBe("fallback ok");
		expect(result.retryCount).toBe(0);
	});

	it("returns budgetExceeded flag when perRunUsd is exceeded", async () => {
		const expensiveResult: ChatCompletionResult = {
			providerId: "openai-prod",
			modelId: "gpt-test",
			content: "expensive",
			usage: { promptTokens: 1_000_000, completionTokens: 500_000, totalTokens: 1_500_000 },
			raw: {},
		};

		const onFallback = vi.fn();
		const clientFactory = vi.fn(() => makeClient(expensiveResult));
		const gateway = createResilientChatClient(
			makeOptions({
				clientFactory,
				budget: { perRunUsd: 0.001 },
				onFallback,
			}),
		);

		const result = await gateway.complete({ model: baseModel, messages: [] });
		expect(result.budgetExceeded).toBe("per_run");
		expect(result.content).toBe("expensive");
		expect(clientFactory).toHaveBeenCalledOnce();
		expect(onFallback).not.toHaveBeenCalled();
	});

	it("tracks estimated cost in the result", async () => {
		const result: ChatCompletionResult = {
			providerId: "openai-prod",
			modelId: "gpt-test",
			content: "ok",
			usage: { promptTokens: 1000, completionTokens: 500, totalTokens: 1500 },
			raw: {},
		};

		const gateway = createResilientChatClient(
			makeOptions({
				clientFactory: () => makeClient(result),
			}),
		);

		const output = await gateway.complete({ model: baseModel, messages: [] });
		// 1500 tokens at $0.002 per 1K = $0.003
		expect(output.estimatedCostUsd).toBeCloseTo(0.003, 4);
	});

	it("uses per-model pricing from ModelSpec when available", async () => {
		const result: ChatCompletionResult = {
			providerId: "openai-prod",
			modelId: "gpt-test",
			content: "ok",
			usage: { promptTokens: 2_000_000, completionTokens: 1_000_000 },
			raw: {},
		};

		const gateway = createResilientChatClient(
			makeOptions({
				clientFactory: () => makeClient(result),
			}),
		);

		const pricedModel: ModelSpec = {
			...baseModel,
			costInputPerMTok: 2.5,
			costOutputPerMTok: 10,
		};
		const output = await gateway.complete({ model: pricedModel, messages: [] });
		// 2M input * $2.5/M + 1M output * $10/M = $5 + $10 = $15
		expect(output.estimatedCostUsd).toBeCloseTo(15, 4);
	});

	it("uses modelPricing map for fallback models", async () => {
		const primaryError = new LlmProviderError("fail", { status: 500 });
		const fallbackResult: ChatCompletionResult = {
			providerId: "anthropic-prod",
			modelId: "claude-test",
			content: "ok",
			usage: { promptTokens: 1_000_000, completionTokens: 500_000 },
			raw: {},
		};

		const gateway = createResilientChatClient(
			makeOptions({
				clientFactory: (model: ModelSpec) =>
					model.providerId === "openai-prod" ? makeFailingClient(primaryError) : makeClient(fallbackResult),
				modelPricing: {
					"anthropic-prod/claude-test": { costInputPerMTok: 3, costOutputPerMTok: 15 },
				},
			}),
		);

		const output = await gateway.complete({ model: baseModel, messages: [] });
		// 1M input * $3/M + 500K output * $15/M = $3 + $7.5 = $10.5
		expect(output.fallbackCount).toBe(1);
		expect(output.estimatedCostUsd).toBeCloseTo(10.5, 4);
	});

	it("lets fallback provider pricing override modelPricing map", async () => {
		const primaryError = new LlmProviderError("fail", { status: 500 });
		const fallbackResult: ChatCompletionResult = {
			providerId: "anthropic-prod",
			modelId: "claude-test",
			content: "ok",
			usage: { promptTokens: 1_000_000, completionTokens: 500_000 },
			raw: {},
		};

		const gateway = createResilientChatClient(
			makeOptions({
				providers: [
					{ id: "openai-prod", kind: "openai_compatible" },
					{ id: "anthropic-prod", kind: "openai_compatible", costInputPerMTok: 4, costOutputPerMTok: 20 },
				],
				clientFactory: (model: ModelSpec) =>
					model.providerId === "openai-prod" ? makeFailingClient(primaryError) : makeClient(fallbackResult),
				modelPricing: {
					"anthropic-prod/claude-test": { costInputPerMTok: 3, costOutputPerMTok: 15 },
				},
			}),
		);

		const output = await gateway.complete({ model: baseModel, messages: [] });
		// Explicit provider pricing wins: 1M * $4/M + 500K * $20/M = $14.
		expect(output.fallbackCount).toBe(1);
		expect(output.estimatedCostUsd).toBeCloseTo(14, 4);
	});

	it("lets fallback provider cache pricing override modelPricing map", async () => {
		const primaryError = new LlmProviderError("fail", { status: 500 });
		const fallbackResult: ChatCompletionResult = {
			providerId: "anthropic-prod",
			modelId: "claude-test",
			content: "ok",
			usage: { promptTokens: 2_000_000, completionTokens: 0, cachedPromptTokens: 1_000_000 },
			raw: {},
		};

		const gateway = createResilientChatClient(
			makeOptions({
				providers: [
					{ id: "openai-prod", kind: "openai_compatible" },
					{
						id: "anthropic-prod",
						kind: "openai_compatible",
						costInputPerMTok: 4,
						costOutputPerMTok: 20,
						costCacheReadPerMTok: 0.4,
					},
				],
				clientFactory: (model: ModelSpec) =>
					model.providerId === "openai-prod" ? makeFailingClient(primaryError) : makeClient(fallbackResult),
				modelPricing: {
					"anthropic-prod/claude-test": {
						costInputPerMTok: 3,
						costOutputPerMTok: 15,
						costCacheReadPerMTok: 1.3,
					},
				},
			}),
		);

		const output = await gateway.complete({ model: baseModel, messages: [] });
		// Explicit provider cache pricing wins: 1M uncached * $4/M + 1M cached * $0.4/M = $4.4.
		expect(output.fallbackCount).toBe(1);
		expect(output.estimatedCostUsd).toBeCloseTo(4.4, 4);
	});

	it("bills cached prompt tokens at the cache read rate", async () => {
		const result: ChatCompletionResult = {
			providerId: "openai-prod",
			modelId: "gpt-test",
			content: "ok",
			usage: { promptTokens: 2_000_000, completionTokens: 1_000_000, cachedPromptTokens: 1_500_000 },
			raw: {},
		};

		const gateway = createResilientChatClient(
			makeOptions({
				clientFactory: () => makeClient(result),
			}),
		);

		const pricedModel: ModelSpec = {
			...baseModel,
			costInputPerMTok: 3,
			costOutputPerMTok: 15,
			costCacheReadPerMTok: 0.3,
		};
		const output = await gateway.complete({ model: pricedModel, messages: [] });
		// 500K non-cached * $3/M + 1.5M cached * $0.3/M + 1M output * $15/M = 1.5 + 0.45 + 15 = 16.95
		expect(output.estimatedCostUsd).toBeCloseTo(16.95, 4);
	});

	it("bills cache creation tokens at the cache write rate", async () => {
		const result: ChatCompletionResult = {
			providerId: "anthropic-prod",
			modelId: "claude-test",
			content: "ok",
			usage: { promptTokens: 1_500_000, completionTokens: 100_000, cacheCreationTokens: 1_000_000 },
			raw: {},
		};

		const gateway = createResilientChatClient(
			makeOptions({
				clientFactory: () => makeClient(result),
			}),
		);

		const pricedModel: ModelSpec = {
			...baseModel,
			providerId: "anthropic-prod",
			modelId: "claude-test",
			costInputPerMTok: 3,
			costOutputPerMTok: 15,
			costCacheWritePerMTok: 3.75,
		};
		const output = await gateway.complete({ model: pricedModel, messages: [] });
		// 500K input * $3/M + 1M cache-write * $3.75/M + 100K output * $15/M = 1.5 + 3.75 + 1.5 = 6.75
		expect(output.estimatedCostUsd).toBeCloseTo(6.75, 4);
	});

	it("falls back to input rate when cache rates are unavailable", async () => {
		const result: ChatCompletionResult = {
			providerId: "openai-prod",
			modelId: "gpt-test",
			content: "ok",
			usage: { promptTokens: 2_000_000, completionTokens: 0, cachedPromptTokens: 1_500_000 },
			raw: {},
		};

		const gateway = createResilientChatClient(
			makeOptions({
				clientFactory: () => makeClient(result),
			}),
		);

		const pricedModel: ModelSpec = {
			...baseModel,
			costInputPerMTok: 3,
			costOutputPerMTok: 15,
		};
		const output = await gateway.complete({ model: pricedModel, messages: [] });
		// No cache rate: cached tokens billed at input rate. 500K * $3/M + 1.5M * $3/M = 1.5 + 4.5 = 6.0
		expect(output.estimatedCostUsd).toBeCloseTo(6.0, 4);
	});

	it("clamps negative or non-finite usage fields to protect budget accounting", async () => {
		const result: ChatCompletionResult = {
			providerId: "openai-prod",
			modelId: "gpt-test",
			content: "ok",
			usage: {
				promptTokens: 2_000_000,
				completionTokens: 1_000_000,
				cachedPromptTokens: -500_000,
				cacheCreationTokens: Number.NaN,
			},
			raw: {},
		};

		const gateway = createResilientChatClient(
			makeOptions({
				clientFactory: () => makeClient(result),
			}),
		);

		const pricedModel: ModelSpec = {
			...baseModel,
			costInputPerMTok: 3,
			costOutputPerMTok: 15,
		};
		const output = await gateway.complete({ model: pricedModel, messages: [] });
		// Negative cached and NaN cacheCreation must clamp to 0: 2M * $3/M + 1M * $15/M = 6 + 15 = 21
		expect(Number.isFinite(output.estimatedCostUsd)).toBe(true);
		expect(output.estimatedCostUsd).toBeCloseTo(21, 4);
	});

	it("uses exponential backoff by default", async () => {
		vi.useFakeTimers();
		try {
			const rateLimitError = new LlmProviderError("rate limited", { status: 429 });
			const successResult: ChatCompletionResult = {
				providerId: "openai-prod",
				modelId: "gpt-test",
				content: "ok",
				usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
				raw: {},
			};

			const sharedClient = makeToggleClient([rateLimitError, rateLimitError, successResult]);
			const gateway = createResilientChatClient(
				makeOptions({
					clientFactory: () => sharedClient,
					retry: {
						maxAttempts: 5,
						backoff: { kind: "exponential", baseMs: 10, maxMs: 100, jitter: false },
					},
				}),
			);

			let settled = false;
			const pending = gateway.complete({ model: baseModel, messages: [] }).then((result) => { settled = true; return result; });
			// First retry: baseMs * 2^0 = 10ms. Second retry: baseMs * 2^1 = 20ms.
			// The result must resolve only once both backoff ticks (30ms) elapsed.
			await vi.advanceTimersByTimeAsync(29);
			expect(settled).toBe(false);
			await vi.advanceTimersByTimeAsync(1);
			const output = await pending;

			expect(output.content).toBe("ok");
			expect(output.retryCount).toBe(2);
			expect(vi.getTimerCount()).toBe(0);
		} finally { vi.useRealTimers(); }
	});

	it("respects giveUpAfterSeconds and falls back early", async () => {
		vi.useFakeTimers();
		try {
			const rateLimitError = new LlmProviderError("rate limited", { status: 429 });
			const fallbackResult: ChatCompletionResult = {
				providerId: "anthropic-prod",
				modelId: "claude-test",
				content: "fallback ok",
				usage: { promptTokens: 5, completionTokens: 2, totalTokens: 7 },
				raw: {},
			};

			const gateway = createResilientChatClient(
				makeOptions({
					clientFactory: (model) => {
						if (model.providerId === "openai-prod") {
							// This will take longer than giveUpAfterSeconds
							return {
								async complete(): Promise<never> {
									await new Promise((resolve) => setTimeout(resolve, 200));
									throw rateLimitError;
								},
							};
						}

						return makeClient(fallbackResult);
					},
					retry: { maxAttempts: 10, giveUpAfterSeconds: 0.1, backoff: { kind: "constant", baseMs: 1, jitter: false } },
				}),
			);

			let settled = false;
			const pending = gateway.complete({ model: baseModel, messages: [] }).then((result) => { settled = true; return result; });
			// The failing attempt rejects after its 200ms virtual call; at that
			// point the 0.1s give-up window is already exceeded, so no retry
			// backoff tick stands between the failure and the fallback.
			await vi.advanceTimersByTimeAsync(200);
			expect(settled).toBe(true);
			const result = await pending;

			expect(result.content).toBe("fallback ok");
			expect(result.fallbackCount).toBe(1);
			expect(result.retryCount).toBe(0);
			expect(vi.getTimerCount()).toBe(0);
		} finally { vi.useRealTimers(); }
	});

	it("passes through the input model to the client factory", async () => {
		const capturedInputs: ChatCompletionInput[] = [];
		const gateway = createResilientChatClient(
			makeOptions({
				clientFactory: () => ({
					async complete(input: ChatCompletionInput): Promise<ChatCompletionResult> {
						capturedInputs.push(input);
						return {
							providerId: input.model.providerId,
							modelId: input.model.modelId,
							content: "ok",
							raw: {},
						};
					},
				}),
			}),
		);

		await gateway.complete({
			model: baseModel,
			messages: [{ role: "user", content: "hello" }],
			temperature: 0.5,
		});

		expect(capturedInputs).toHaveLength(1);
		expect(capturedInputs[0]?.model.providerId).toBe("openai-prod");
		expect(capturedInputs[0]?.messages).toEqual([{ role: "user", content: "hello" }]);
		expect(capturedInputs[0]?.temperature).toBe(0.5);
	});

	it("does not retry or fall back on 4xx errors other than 429", async () => {
		const clientError = new LlmProviderError("bad request", { status: 400 });
		const onFallback = vi.fn();

		const gateway = createResilientChatClient(
			makeOptions({
				clientFactory: (model) => {
					if (model.providerId === "openai-prod") {
						return makeFailingClient(clientError);
					}

					throw new Error("fallback should not be created");
				},
				retry: { maxAttempts: 5, backoff: { kind: "constant", baseMs: 1, jitter: false } },
				onFallback,
			}),
		);

		await expect(gateway.complete({ model: baseModel, messages: [] })).rejects.toBe(clientError);
		expect(onFallback).not.toHaveBeenCalled();
	});
});

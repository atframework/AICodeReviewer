import { describe, expect, it } from "vitest";

import { createOpenAICompatibleChatClient, createResilientChatClient, type DirectModelRequestReceipt, type ModelSpec } from "../src/index.js";

const model: ModelSpec = { providerId: "fixture", providerKind: "openai_compatible", modelId: "fixed-model",
  baseUrl: "https://fixture.invalid/v1", costInputPerMTok: 1, costOutputPerMTok: 2 };

describe("direct model request accounting", () => {
  it("settles each retry and preserves provider-reported usage on the successful request", async () => {
    const receipts: DirectModelRequestReceipt[] = [];
    let requests = 0;
    const direct = createOpenAICompatibleChatClient({ fetch: async () => {
      requests++;
      if (requests === 1) return new Response('{"error":{"message":"Fixture throttle"}}', { status: 429 });
      return Response.json({ choices: [{ message: { content: "ok" }, finish_reason: "length" }],
        usage: { prompt_tokens: 14, completion_tokens: 6, total_tokens: 20 } });
    } });
    const gateway = createResilientChatClient({ clientFactory: () => direct,
      providers: [{ id: model.providerId, kind: model.providerKind }], retry: { maxAttempts: 2, backoff: { baseMs: 1, jitter: false } } });
    const result = await gateway.complete({ model, messages: [{ role: "user", content: "Sample" }],
      beginModelRequest: async actual => {
        expect(actual.modelId).toBe(model.modelId);
        return async receipt => { receipts.push(receipt); };
      } });
    expect(result.content).toBe("ok");
    expect(result.finishReason).toBe("length");
    expect(result.retryCount).toBe(1);
    expect(requests).toBe(2);
    expect(receipts).toMatchObject([{ state: "rejected", status: 429 }, { state: "completed", status: 200, finishReason: "length",
      usage: { promptTokens: 14, completionTokens: 6, totalTokens: 20 }, pricing: "catalog" }]);
    expect(receipts[1]?.estimatedCostUsd).toBeCloseTo(0.000026, 12);
  });

  it("does not send a request cancelled during receipt reservation", async () => {
    const signal = new AbortController();
    const receipts: DirectModelRequestReceipt[] = [];
    let requests = 0;
    const direct = createOpenAICompatibleChatClient({ fetch: async () => { requests++; return Response.json({}); } });
    const gateway = createResilientChatClient({ clientFactory: () => direct, providers: [{ id: model.providerId, kind: model.providerKind }] });
    await expect(gateway.complete({ model, signal: signal.signal, messages: [{ role: "user", content: "Sample" }],
      beginModelRequest: async () => {
        signal.abort();
        return async receipt => { receipts.push(receipt); };
      } })).rejects.toMatchObject({ name: "AbortError" });
    expect(requests).toBe(0);
    expect(receipts).toEqual([{ state: "not_sent" }]);
  });
});

import { GoogleAuth } from "google-auth-library";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createBuiltinModelUsageReader, createChatClientFromModelSpec, forwardBuiltinChatRequest, type ModelSpec } from "../src/index.js";

const model: ModelSpec = { providerKind: "vertex_ai", providerId: "vertex", modelId: "models/gemini-fixture",
  vertexProject: "fixture-project", vertexLocation: "global" };
const usageMetadata = { promptTokenCount: 13, candidatesTokenCount: 5, thoughtsTokenCount: 2,
  totalTokenCount: 20, cachedContentTokenCount: 3 };
const usage = { promptTokens: 13, completionTokens: 7, totalTokens: 20, cachedPromptTokens: 3 };

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Vertex Gemini host transport", () => {
  it("reuses direct Google encoding and preserves tool state and usage across the broker boundary", async () => {
    const authenticate = vi.spyOn(GoogleAuth.prototype, "getAccessToken").mockResolvedValue("fixture-token");
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ candidates: [{ content: {
      parts: [{ text: "classification" }],
    } }], usageMetadata }));
    vi.stubGlobal("fetch", fetcher);
    const direct = createChatClientFromModelSpec(model);
    expect(await direct.complete({ model, messages: [{ role: "user", content: "Classify." }], maxTokens: 256 }))
      .toMatchObject({ content: "classification", usage });
    const directRequest = fetcher.mock.calls[0]!;
    expect(String(directRequest[0])).toBe("https://aiplatform.googleapis.com/v1/projects/fixture-project/locations/global/publishers/google/models/gemini-fixture:generateContent");
    expect(JSON.parse(String(directRequest[1]?.body))).toMatchObject({ generationConfig: { maxOutputTokens: 256 } });

    const contents = [{ role: "model", parts: [{ functionCall: { name: "aicr_get_review_context", args: {} }, thoughtSignature: "tool-signature" }] }];
    const tools = [{ functionDeclarations: [{ name: "aicr_get_review_context" }] }];
    const request = vi.fn<typeof fetch>().mockResolvedValue(new Response(`data: ${JSON.stringify({ usageMetadata })}\n\n`));
    const regional = { ...model, vertexLocation: "us-central1", extraBody: { contents: [], tools: [], systemInstruction: { parts: [{ text: "test" }] } } };
    const response = await forwardBuiltinChatRequest(regional, JSON.stringify({ contents, tools }), new AbortController().signal, request);
    const sent = request.mock.calls[0]!;
    expect(String(sent[0])).toBe("https://us-central1-aiplatform.googleapis.com/v1/projects/fixture-project/locations/us-central1/publishers/google/models/gemini-fixture:streamGenerateContent?alt=sse");
    const payload = JSON.parse(String(sent[1]?.body)) as Record<string, unknown>;
    expect(payload).toMatchObject({ contents, tools, systemInstruction: { parts: [{ text: "test" }] } });
    expect(new Headers(sent[1]?.headers).get("authorization")).toBe("Bearer fixture-token");
    expect(sent[1]?.redirect).toBe("error");
    const reader = createBuiltinModelUsageReader("vertex_ai");
    reader.push(new Uint8Array(await response.arrayBuffer()));
    expect(reader.finish()).toEqual(usage);
    expect(authenticate).toHaveBeenCalledTimes(2);
  });

  it("refuses a changed credential destination or an authorization override before resolving ADC", async () => {
    const authenticate = vi.spyOn(GoogleAuth.prototype, "getAccessToken");
    const dispatch = vi.fn<typeof fetch>();
    const run = (selected: ModelSpec) => forwardBuiltinChatRequest(selected, '{"contents":[]}', new AbortController().signal, dispatch);
    await expect(run({ ...model, baseUrl: "https://untrusted.invalid" })).rejects.toThrow("require the Google API endpoint");
    await expect(run({ ...model, extraHeaders: { Authorization: "extra-fixture" } })).rejects.toThrow("cannot override authentication");
    expect(authenticate).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
  });
});

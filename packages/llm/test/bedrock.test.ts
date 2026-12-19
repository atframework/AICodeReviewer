import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { createServer as createHttpServer } from "node:http";
import { crc32 } from "node:zlib";

import { describe, expect, it } from "vitest";

import { createBuiltinModelUsageReader, createChatClientFromModelSpec, forwardBuiltinBedrockRequest, type ModelSpec } from "../src/index.js";

const model: ModelSpec = { providerKind: "bedrock", providerId: "aws", modelId: "us.amazon.nova-lite-v1:0",
  awsRegion: "us-east-1", awsAccessKey: "AKIDFIXTUREONLY", awsSecretKey: "local-fixture-secret", awsSessionToken: "fixture-session" };

function eventStreamFrame(type: string, payload: object): Buffer {
  const headers = Buffer.concat([[":message-type", "event"], [":event-type", type], [":content-type", "application/json"]].map(([key, value]) => {
    const name = Buffer.from(key!);
    const text = Buffer.from(value!);
    const size = Buffer.alloc(2);
    size.writeUInt16BE(text.length);
    return Buffer.concat([Buffer.from([name.length]), name, Buffer.from([7]), size, text]);
  }));
  const body = Buffer.from(JSON.stringify(payload));
  const prelude = Buffer.alloc(12);
  prelude.writeUInt32BE(16 + headers.length + body.length);
  prelude.writeUInt32BE(headers.length, 4);
  prelude.writeUInt32BE(crc32(prelude.subarray(0, 8)), 8);
  const message = Buffer.concat([prelude, headers, body]);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(message));
  return Buffer.concat([message, checksum]);
}

describe("Bedrock direct chat client", () => {
  it("signs Converse requests and preserves bounded options, reasoning and cache billing", async () => {
    const captures: { authentication: string | undefined; session: string | undefined; path: string | undefined; input: unknown }[] = [];
    const server = createHttpServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      captures.push({ authentication: req.headers.authorization, session: req.headers["x-amz-security-token"] as string,
        path: req.url, input: JSON.parse(body) as unknown });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ output: { message: { role: "assistant", content: [
        { reasoningContent: { reasoningText: { text: "verification", signature: "fixture" } } }, { text: "review result" },
      ] } }, stopReason: "end_turn", usage: { inputTokens: 25, outputTokens: 8, totalTokens: 33,
        cacheReadInputTokens: 14, cacheWriteInputTokens: 3 }, metrics: { latencyMs: 1 } }));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const target = { ...model, baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        extraBody: { inferenceConfig: { maxTokens: 999 }, additionalModelRequestFields: { internal: true } } };
      const result = await createChatClientFromModelSpec(target).complete({ model: target,
        messages: [{ role: "system", content: "Review" }, { role: "user", content: "First" }, { role: "user", content: "Second" }],
        maxTokens: 256, temperature: 0, useModelRequestOverrides: false });
      expect(captures).toMatchObject([{ authentication: expect.stringMatching(/^AWS4-HMAC-SHA256 Credential=AKIDFIXTUREONLY\//u),
        session: "fixture-session", path: "/model/us.amazon.nova-lite-v1%3A0/converse", input: {
          system: [{ text: "Review" }], messages: [{ role: "user", content: [{ text: "First" }, { text: "Second" }] }],
          inferenceConfig: { maxTokens: 256, temperature: 0 },
        } }]);
      expect(captures[0]?.input).not.toHaveProperty("additionalModelRequestFields");
      expect(result).toMatchObject({ content: "review result", reasoningContent: "verification", finishReason: "stop", usage: {
        promptTokens: 42, completionTokens: 8, cachedPromptTokens: 14, cacheCreationTokens: 3, totalTokens: 50,
      } });
    } finally {
      server.closeAllConnections();
      await new Promise<void>(resolve => { server.close(() => { resolve(); }); });
    }
  });

  it("rejects incomplete credential sets before sending and reflects a real throttling status once", async () => {
    let requests = 0;
    const server = createHttpServer((_req, res) => {
      requests++;
      res.writeHead(429, { "content-type": "application/json", "x-amzn-errortype": "ThrottlingException", "retry-after": "3" });
      res.end('{"message":"Throttled"}');
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const incomplete: ModelSpec = { providerKind: "bedrock", providerId: "aws", modelId: model.modelId,
        awsRegion: "us-east-1", awsAccessKey: "FIXTURE", baseUrl };
      await expect(createChatClientFromModelSpec(incomplete).complete({ model: incomplete, messages: [{ role: "user", content: "Sample" }] }))
        .rejects.toThrow("credential set for Bedrock is incomplete");
      const valid = { ...model, baseUrl };
      await expect(createChatClientFromModelSpec(valid).complete({ model: valid, messages: [{ role: "user", content: "Sample" }] }))
        .rejects.toMatchObject({ status: 429, retryAfter: "3" });
      expect(requests).toBe(1);
    } finally {
      server.closeAllConnections();
      await new Promise<void>(resolve => { server.close(() => { resolve(); }); });
    }
  });

  it("pins model and output limits, meters EventStream metadata, and rejects a truncated response", async () => {
    const captured: unknown[] = [];
    const server = createHttpServer(async (req, res) => {
      let text = "";
      for await (const chunk of req) text += chunk;
      captured.push(JSON.parse(text) as unknown);
      res.writeHead(200, { "content-type": "application/vnd.amazon.eventstream" });
      if (captured.length === 1) res.write(eventStreamFrame("messageStop", { stopReason: "end_turn" }));
      res.end(eventStreamFrame("metadata", { usage: { inputTokens: 25, outputTokens: 8,
        totalTokens: 33, cacheReadInputTokens: 14, cacheWriteInputTokens: 3 } }));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const pinned = { ...model, baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
      const send = (modelId: string) => forwardBuiltinBedrockRequest(pinned, JSON.stringify({ modelId,
        messages: [{ role: "user", content: [{ text: "Sample" }] }], inferenceConfig: { maxTokens: 999 } }),
      128, new AbortController().signal, (_signal, invoke) => invoke());
      await expect(send("unexpected-model")).rejects.toThrow("Invalid built-in agent Bedrock request");
      const response = await send(pinned.modelId);
      const billing = createBuiltinModelUsageReader("bedrock");
      billing.push(new Uint8Array(await response.arrayBuffer()));
      expect(billing.finish()).toMatchObject({ promptTokens: 42, completionTokens: 8, totalTokens: 50 });
      expect(captured).toMatchObject([{ inferenceConfig: { maxTokens: 128 } }]);
      await expect((await send(pinned.modelId)).text()).rejects.toThrow("closed an incomplete stream");
    } finally {
      server.closeAllConnections();
      await new Promise<void>(resolve => { server.close(() => { resolve(); }); });
    }
  });

  it("uses an explicit Bedrock API key via the SDK bearer scheme", async () => {
    const authorization: (string | undefined)[] = [];
    const server = createHttpServer((req, res) => {
      authorization.push(req.headers.authorization);
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"output":{"message":{"role":"assistant","content":[{"text":"fixture"}]}},"stopReason":"end_turn"}');
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const key: ModelSpec = { providerKind: "bedrock", providerId: "aws", modelId: model.modelId, awsRegion: "us-east-1",
        baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, apiKey: "test-bedrock-bearer" };
      const response = await createChatClientFromModelSpec(key).complete({ model: key, messages: [{ role: "user", content: "Sample" }] });
      expect(response.content).toBe("fixture");
      expect(authorization).toEqual(["Bearer test-bedrock-bearer"]);
    } finally {
      server.closeAllConnections();
      await new Promise<void>(resolve => { server.close(() => { resolve(); }); });
    }
  });
});

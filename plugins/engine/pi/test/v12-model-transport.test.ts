import { describe, expect, it } from "vitest";

import { createModelProviderForKind, type ProviderKind } from "@aicr/plugin-model-providers";
import { ErrorCode } from "@aicr/plugin-sdk";
import type { AgentEvent, Checkpoint, Session, SessionSpec } from "@aicr/plugin-sdk/agent";
import { DEFAULT_CONTEXT_EXECUTION_CONFIG } from "@aicr/plugin-sdk/context";
import type { ModelRequest } from "@aicr/plugin-sdk/contracts/model";
import type { ToolDescriptor, ToolProvider } from "@aicr/plugin-sdk/contracts/tool";
import { createTestCall } from "@aicr/plugin-sdk/testing";

import { createPiAgentEngine, type PiEngineConfig } from "../src/index.js";

const request: ModelRequest = {
  purpose: "test", modelRef: "candidate", limits: { currency: "USD", maxTokens: 24_000 },
  providerOptions: { reasoning_effort: "declared", untrusted: "never-on-wire" },
  messages: [{ role: "user", content: "Review" }],
};

const spec: SessionSpec = {
  runId: "run", nodeId: "node", role: "reviewer", generation: "generation",
  modelBinding: "candidate", resourceSnapshotId: "snapshot", resourceManifestDigest: "digest",
  skillCatalogDigest: "skills", toolCatalogDigest: "tools", limits: { currency: "USD" },
};

function turn(session: Session, resume = false) {
  return { session, turn: {
    runId: spec.runId, nodeId: spec.nodeId, attemptId: session.attemptId, leaf: session.leaf,
    inputRefs: resume ? [] : ["Review"], turn: resume ? 2 : 1, pendingToolIds: [], lastReceiptIds: [],
    remaining: { currency: "USD" }, snapshot: "snapshot",
  } };
}

const tool: ToolDescriptor = {
  name: "read_fixture", version: "1.0.0", description: "Read fixture", inputSchema: { type: "object", properties: {} },
  effects: "read", capabilities: [], maxResultBytes: 100, idempotent: true,
};

function tools(onInvoke: () => void): ToolProvider {
  return {
    async list() { return { items: [tool], snapshot: "tools", truncated: false }; },
    async resolve() {
      return {
        async describe() { return tool; },
        async *invoke() {
          onInvoke();
          yield { kind: "result", toolCallId: "tc", summary: "observed-result", contentRef: "fixture", seq: 1 } as const;
        },
        async cancel() { throw new Error("unexpected cancellation"); },
      };
    },
    async dispose() {},
  };
}

describe("v1.2 model wire contract", () => {
  it.each([
    ["openai_compatible", { reasoning_effort: "declared", max_tokens: 20_000 }],
    ["anthropic", { output_config: { effort: "declared" }, max_tokens: 20_000 }],
    ["google_ai_studio", { generationConfig: { thinkingConfig: { thinkingLevel: "declared" }, maxOutputTokens: 20_000 } }],
  ] as const)("checks and sends the candidate's own options on both paths (%s)", async (kind, expected) => {
    const messages: object[] = [];
    const provider = createModelProviderForKind({
      kind, baseUrl: "https://example.invalid", supportedReasoningEfforts: ["declared"], maxOutputTokens: 20_000,
      fetchImpl: async (_, init) => {
        messages.push(JSON.parse(String(init?.body)));
        return Response.json({ model: "executed", modelVersion: "executed" });
      },
    });
    const call = createTestCall();
    expect((await provider.complete(request, call)).executedModel).toBe("executed");
    expect((await Array.fromAsync(provider.stream(request, call))).at(-1)?.executedModel).toBe("executed");
    expect(messages).toHaveLength(2);
    for (const message of messages) {
      expect(message).toMatchObject(expected);
      expect(JSON.stringify(message)).not.toContain("never-on-wire");
    }
    const invalid = { ...request, providerOptions: { reasoning_effort: "not-a-capability" } };
    expect(await provider.validate(invalid, call)).not.toHaveLength(0);
    await expect(provider.complete(invalid, call)).rejects.toMatchObject({ code: ErrorCode.InvalidContract });
    await expect(Array.fromAsync(provider.stream(invalid, call))).rejects.toMatchObject({ code: ErrorCode.InvalidContract });
    expect(messages).toHaveLength(2);
    await provider.complete({ ...request, providerOptions: {} }, call);
    expect(JSON.stringify(messages[2])).not.toMatch(/effort|thinkingLevel/u);
  });

  it("does not send the endpoint sentinel or execute an unfinished tool", async () => {
    const bodies: unknown[] = [];
    const provider = createModelProviderForKind({
      kind: "openai_compatible", baseUrl: "https://example.invalid",
      fetchImpl: async (_, init) => {
        bodies.push(JSON.parse(String(init?.body)));
        const chunk = JSON.stringify({ model: "actual", choices: [{ delta: {
          tool_calls: [{ index: 0, id: "tc", function: { name: tool.name, arguments: "{}" } }],
        } }] });
        return new Response("data: " + chunk + "\n\n", { headers: { "content-type": "text/event-stream" } });
      },
    });
    const frames = await Array.fromAsync(provider.stream({ ...request, modelRef: "@endpoint", providerOptions: {} }, createTestCall()));
    expect(bodies[0]).not.toHaveProperty("model");
    expect(frames.some((frame) => frame.kind === "tool_call")).toBe(false);
    expect(frames.at(-1)).toMatchObject({ finishReason: "interrupted", executedModel: "actual" });
  });

  it("counts reasoning once with separate or inclusive token receipts", async () => {
    const provider = createModelProviderForKind({ kind: "google_ai_studio",
      inputPerMTokMicros: 1_000_000, outputPerMTokMicros: 2_000_000 });
    for (const candidatesTokenCount of [20, 25]) {
      const raw = { promptTokenCount: 100, candidatesTokenCount, thoughtsTokenCount: 5, totalTokenCount: 125 };
      expect(await provider.normalizeUsage({ raw, rawRef: "fixture", protocolVersion: "fixture" }, createTestCall()))
        .toMatchObject({ outputTokens: 25, reasoningTokens: 5, costMicros: 150 });
    }
  });

  it("requires an explicit calculable output limit on Messages", async () => {
    const provider = createModelProviderForKind({ kind: "anthropic", fetchImpl: async () => { throw Error("unexpected send"); } });
    const invalid = { ...request, providerOptions: {}, limits: { currency: "USD" } };
    await expect(provider.complete(invalid, createTestCall())).rejects.toMatchObject({ code: ErrorCode.InvalidContract });
  });

  it.each([
    ["openai_compatible", 429, "You've reached your 5-hour usage limit", "quota_exhausted"],
    ["azure_openai", 429, "You've reached your weekly (7-day) usage limit", "quota_exhausted"],
    ["anthropic", 429, "You've reached your monthly usage limit for this billing cycle", "quota_exhausted"],
    ["google_ai_studio", 429, "Your credit balance is insufficient", "quota_exhausted"],
    ["ollama", 429, "You've reached your concurrent request limit", "concurrency_limit"],
    ["copilot", 429, "We're receiving too many requests", "rate_limit"],
    ["anthropic", 429, "The engine is currently overloaded", "unclassified_429"],
    ["openai_compatible", 503, "model_unavailable", "model_unavailable"],
  ] as const)("keeps reason and retry lower bound from %s %d %s", async (kind: ProviderKind, status, message, reasonCode) => {
    const provider = createModelProviderForKind({
      kind, baseUrl: "https://example.invalid",
      fetchImpl: async () => Response.json({ error: { message, reset_at: "2026-11-01T08:00:15Z" } },
        { status, headers: { date: "Sun, 01 Nov 2026 08:00:00 GMT", "retry-after": "5" } }),
    });
    const req = { ...request, providerOptions: {} };
    const error = { args: { status, reasonCode }, retryAfterMs: 15_000 };
    await expect(provider.complete(req, createTestCall())).rejects.toMatchObject(error);
    await expect(Array.fromAsync(provider.stream(req, createTestCall()))).rejects.toMatchObject(error);
  });

  it("distinguishes denied subscription scope, exhausted allowance and unclassified overload", async () => {
    const provider = createModelProviderForKind({ kind: "openai_compatible", baseUrl: "https://example.invalid" });
    const classify = (code: string) => provider.classifyError({ code, status: 429, phase: "send" }, createTestCall());
    expect(await classify("1311")).toMatchObject({ code: ErrorCode.Denied });
    expect(await classify("1317")).toMatchObject({ args: { reasonCode: "quota_exhausted" } });
    expect(await classify("1305")).toMatchObject({ args: { reasonCode: "unclassified_429" } });
    expect(await classify("1302")).toMatchObject({ args: { reasonCode: "rate_limit" } });
  });

  it.each([true, false])("restores tool context only for the same binding (%s)", async (sameBinding) => {
    const call = createTestCall();
    const requests: { messages: Record<string, unknown>[] }[] = [];
    const events: AgentEvent[] = [];
    let executions = 0;
    let saved: Checkpoint | undefined;
    const store = new Map<string, string>();
    const provider = createModelProviderForKind({
      kind: "openai_compatible", baseUrl: "https://example.invalid",
      fetchImpl: async (_, init) => {
        requests.push(JSON.parse(String(init?.body)));
        return Response.json({ id: "id-" + requests.length, choices: [requests.length === 1 ? {
          message: { reasoning_content: "private fixture\n二", tool_calls: [{ id: "tc", function: { name: tool.name, arguments: "{}" } }] },
          finish_reason: "tool_calls",
        } : { message: { content: "Done" }, finish_reason: "stop" }] });
      },
    });
    const options: PiEngineConfig = {
      autoCompact: false, toolProvider: tools(() => { executions++; }),
      modelProvider: { async complete(req, ctx) {
        const bindingRef = requests.length === 0 || sameBinding ? spec.modelBinding : "foreign";
        const reply = await provider.complete({ ...req, modelRef: "same-wire-id", bindingRef }, ctx);
        return { ...reply, modelRef: bindingRef };
      } },
      checkpointStore: {
        async savePrivateArtifact(_, key, content) { store.set(key, content); },
        async readPrivateArtifact(_, key) { return store.get(key); },
      },
      async recordEvent(event) { events.push(event); },
    };
    const first = createPiAgentEngine({ ...options, async recordBoundary(checkpoint) { saved = checkpoint; throw Error("takeover"); } });
    const session = await first.open(spec, call);
    await expect(Array.fromAsync(first.run(turn(session), call))).rejects.toThrow("takeover");
    expect(requests).toHaveLength(1);
    await first.close(session, call);
    const second = createPiAgentEngine(options);
    const restored = await second.resume(saved!, call);
    await Array.fromAsync(second.run(turn(restored, true), call));
    expect(executions).toBe(1);
    expect(requests).toHaveLength(2);
    expect(JSON.stringify(events)).not.toContain("private fixture");
    expect(JSON.stringify(saved)).not.toContain("private fixture");
    const secondMessage = requests[1]!.messages;
    expect(JSON.stringify(secondMessage)).toContain("observed-result");
    if (sameBinding) {
      expect(secondMessage.find((m) => m["role"] === "assistant")).toMatchObject({ reasoning_content: "private fixture\n二" });
    } else {
      expect(JSON.stringify(secondMessage)).not.toContain("private fixture");
      expect(secondMessage.some((m) => m["tool_calls"] || m["tool_call_id"])).toBe(false);
    }
    await second.close(restored, call);
  });

  it("recomputes dynamic output, de-duplicates the overlap and accounts for each continuation", async () => {
    const call = createTestCall();
    const requests: ModelRequest[] = [];
    const engine = createPiAgentEngine({ contextWindow: 400_000, modelProvider: { async complete(req) {
      requests.push(req);
      return requests.length === 1
        ? { requestId: "1", content: "First — next paragraph", finishReason: "length", toolCalls: [] }
        : { requestId: "2", content: "next paragraph — last", finishReason: "stop", toolCalls: [] };
    } } });
    const session = await engine.open(spec, call);
    const events = await Array.fromAsync(engine.run(turn(session), call));
    expect(requests[0]!.limits.maxTokens).toBeGreaterThan(DEFAULT_CONTEXT_EXECUTION_CONFIG.reserve.output_tokens);
    expect(requests[1]!.limits.maxTokens).toBeLessThan(requests[0]!.limits.maxTokens!);
    expect(requests[1]!.tools).toBeUndefined();
    expect(events.filter((e) => e.type === "model.completed").at(-1)?.payload).toMatchObject({
      content: "First — next paragraph — last", outputContinuation: true,
    });
    expect((await engine.checkpoint(session, call)).confirmedCallIds).toEqual(["1", "2"]);
    await engine.close(session, call);
  });

  it.each(["tool", "no-progress", "max-calls", "deadline", "bounded", "budget"])("rejects incomplete output safely (%s)", async (mode) => {
    const call = createTestCall();
    let sends = 0;
    let invocations = 0;
    const engine = createPiAgentEngine({
      toolProvider: tools(() => { invocations++; }),
      modelProvider: { async complete() {
        sends++;
        return { requestId: String(sends), usage: { costMicros: 10 }, content: mode === "bounded" ? String(sends) : "partial", finishReason: "length",
          toolCalls: mode === "tool" ? [{ id: "tc", name: tool.name, args: {} }] : [] };
      } },
    });
    const session = await engine.open({ ...spec, limits: {
      currency: "USD", ...(mode === "max-calls" ? { maxCalls: 1 } : {}),
      ...(mode === "deadline" ? { deadlineMs: 1 } : {}),
      ...(mode === "budget" ? { costMicros: 10 } : {}),
    } }, call);
    await expect(Array.fromAsync(engine.run(turn(session), call))).rejects.toThrow();
    expect(invocations).toBe(0);
    expect(sends).toBe(mode === "no-progress" ? 2 : mode === "bounded" ? 3 : 1);
    await engine.close(session, call);
  });
});

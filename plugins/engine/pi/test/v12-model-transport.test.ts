import { describe, expect, it } from "vitest";

import { prepareBillionContextCandidate, supportsBillionContextIsolation } from "@aicr/plugin-context-billion-context";
import { createModelProviderForKind, type ProviderKind } from "@aicr/plugin-model-providers";
import { createSdkError, ErrorCode } from "@aicr/plugin-sdk";
import type { AgentEvent, Checkpoint, Session, SessionSpec } from "@aicr/plugin-sdk/agent";
import { CONTEXT_SUMMARY_PURPOSE, DEFAULT_CONTEXT_EXECUTION_CONFIG } from "@aicr/plugin-sdk/context";
import type { ModelRequest, ToolContinuation } from "@aicr/plugin-sdk/contracts/model";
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

function tools(onInvoke: () => void, maxResultBytes = tool.maxResultBytes): ToolProvider {
  return {
    async list() { return { items: [{ ...tool, maxResultBytes }], snapshot: "tools", truncated: false }; },
    async resolve() {
      return {
        async describe() { return tool; },
        async *invoke() {
          onInvoke();
          yield { kind: "result", toolCallId: "tc", summary: "observed-result", contentRef: "fixture", isError: false } as const;
        },
        async cancel() { throw new Error("unexpected cancellation"); },
      };
    },
    async dispose(id, call) {
      return { id, operationId: call.operationId, state: "confirmed", at: 0, digest: "fixture" };
    },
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

  it.each(["usage", "missing_usage", "rejected"] as const)("counts private tool frames without exposing them (%s)", async (mode) => {
    const call = createTestCall();
    const usage = mode !== "missing_usage";
    const marker = "private-frame-";
    const body = marker + "r".repeat(12_800);
    const continuation: ToolContinuation = usage ? { reasoningContent: body } :
      { thinkingBlocks: [{ type: "thinking", thinking: body, signature: "signed" }] };
    let turns = 0, invocations = 0;
    const summaries: number[] = [];
    const engine = createPiAgentEngine({
      contextWindow: 262_144, triggerTokens: 150_000, dispatcherCalculatesOutput: true,
      toolProvider: tools(() => { invocations++; }, 4_096), readToolResult: () => "x".repeat(1_550),
      modelProvider: { async complete(req) {
        expect(JSON.stringify(req)).not.toContain(marker);
        if (req.purpose === CONTEXT_SUMMARY_PURPOSE) {
          expect(req.tools).toEqual([]);
          expect(req.messages.some((m) => m.toolContextForBinding)).toBe(false);
          summaries.push(turns);
          const content = mode === "rejected" && summaries.length === 1 ? " " : "s".repeat(12_000);
          return { requestId: "summary-" + summaries.length, content, toolCalls: [], finishReason: "stop" };
        }
        const frames = req.messages.filter((m) => m.toolCalls?.length);
        if (turns) {
          expect(frames.at(-1)?.toolCalls?.[0]?.id).toBe("tc-" + turns);
          expect(frames.at(-1)?.toolContextForBinding?.(spec.modelBinding)).toEqual(continuation);
          expect(frames.at(-1)?.toolContextForBinding?.("other")).toBeUndefined();
        }
        expect(req.messages.filter((m) => m.role === "tool").map((m) => m.toolCallId))
          .toEqual(frames.flatMap((m) => m.toolCalls!.map((c) => c.id)));
        const requestId = String(++turns);
        if (turns > 120) return { requestId, content: "Done", toolCalls: [], finishReason: "stop" };
        const hidden = req.messages.reduce((sum, m) => sum + (m.toolContextTokens ?? 0), 0);
        return { requestId, content: "", toolCalls: [{ id: "tc-" + turns, name: tool.name, args: {} }],
          finishReason: "tool_calls", toolContinuation: () => continuation,
          ...(usage ? { usage: { totalTokens: hidden + Math.ceil(Buffer.byteLength(JSON.stringify(req.messages)) / 4) + 4_300 } } : {}) };
      } },
    });
    const session = await engine.open(spec, call);
    try {
      const events = await Array.fromAsync(engine.run(turn(session), call));
      expect([turns, invocations]).toEqual([121, 120]);
      expect(JSON.stringify(events)).not.toContain(marker);
      const rejected = mode === "rejected" ? 1 : 0;
      expect(events.filter((e) => e.type === "context.compaction_rejected")).toHaveLength(rejected);
      expect(summaries.length).toBeGreaterThan(rejected);
      expect(summaries.length).toBeLessThan(8);
      if (rejected) expect(summaries[1]! - summaries[0]!).toBeGreaterThan(1);
      const commits = events.filter((e) => e.type === "context.compaction_committed");
      expect(commits).toHaveLength(summaries.length - rejected);
      for (const event of commits) {
        const { tokensBefore, tokensAfter } = event.payload as { tokensBefore: number; tokensAfter: number };
        expect(tokensBefore).toBeGreaterThanOrEqual(150_000);
        expect(tokensAfter).toBeLessThan(112_500);
      }
    } finally { await engine.close(session, call); }
  });

  it.skipIf(!supportsBillionContextIsolation())("commits successive parallel tool cuts through the actual ACP worker", async () => {
    const call = createTestCall();
    let turns = 0, invocations = 0, summaries = 0;
    const privateFrame = { reasoningContent: "private marker " + "r".repeat(12_800) };
    const engine = createPiAgentEngine({
      contextWindow: 262_144, triggerTokens: 150_000,
      async prepareContextCandidate(input, signal) {
        expect(JSON.stringify(input)).not.toContain("private marker");
        return prepareBillionContextCandidate(input, signal);
      },
      toolProvider: tools(() => { invocations++; }, 4_096), readToolResult: () => "x".repeat(1_500),
      modelProvider: { async complete(req) {
        if (req.purpose === CONTEXT_SUMMARY_PURPOSE) {
          expect(req.tools).toEqual([]);
          expect(req.messages.some((message) => message.toolContextForBinding)).toBe(false);
          return { requestId: "summary-" + ++summaries, content: "Reviewed the pinned files and checked all available references. ".repeat(80),
            toolCalls: [], finishReason: "stop" };
        }
        expect(req.messages.filter((m) => m.role === "tool").map((m) => m.toolCallId))
          .toEqual(req.messages.flatMap((m) => m.toolCalls?.map((c) => c.id) ?? []));
        const requestId = String(++turns);
        if (turns > 48) return { requestId, content: "Done", toolCalls: [], finishReason: "stop" };
        return { requestId, content: "", finishReason: "tool_calls", toolContinuation: () => privateFrame,
          toolCalls: [1, 2, 3].map((n) => ({ id: `${turns}#${n}`, name: tool.name, args: {} })) };
      } },
    });
    const session = await engine.open(spec, call);
    try {
      const events = await Array.fromAsync(engine.run(turn(session), call));
      expect([turns, invocations]).toEqual([49, 144]);
      expect(JSON.stringify(events)).not.toContain("private marker");
      expect(summaries).toBeGreaterThanOrEqual(2);
      expect(events.filter((e) => e.type === "context.compaction_rejected")).toHaveLength(0);
      expect(events.filter((e) => e.type === "context.compaction_committed")).toHaveLength(summaries);
    } finally { await engine.close(session, call); }
  }, 30_000);

  it.skipIf(!supportsBillionContextIsolation()).each([
    { privateFrames: false, contextWindow: 262_144, toolTurns: 75, expectedSummaries: 1 },
    { privateFrames: true, contextWindow: 262_144, toolTurns: 75, expectedSummaries: 1 },
    // The retained tail alone exceeds the 51,900-token projection limit, even with an empty summary.
    { privateFrames: false, contextWindow: 57_020, toolTurns: 35, expectedSummaries: 0 },
  ])(
    "keeps enough eligible history before a long ACP recall tail (private frames $privateFrames, window $contextWindow)",
    async ({ privateFrames, contextWindow, toolTurns, expectedSummaries }) => {
      const call = createTestCall();
      let turns = 0, invocations = 0, summaries = 0;
      const engine = createPiAgentEngine({
        contextWindow, triggerTokens: 150_000,
        async prepareContextCandidate(input, signal) {
          expect(JSON.stringify(input)).not.toContain("private recall marker");
          const sidecar = await prepareBillionContextCandidate(input, signal);
          expect(sidecar.blocks[0]!.directMessageIds).toEqual(input.cutIds);
          return sidecar;
        },
        toolProvider: {
          ...tools(() => { invocations++; }),
          async list() {
            const items = [tool.name, "search_context", "decompress"].map((name) => ({ ...tool, name, maxResultBytes: 8_192 }));
            return { items, snapshot: "tools", truncated: false };
          },
        },
        readToolResult: () => "Pinned source context. ".repeat(180),
        modelProvider: { async complete(req) {
          if (req.purpose === CONTEXT_SUMMARY_PURPOSE) {
            expect(req.messages.some((message) => message.toolContextForBinding)).toBe(false);
            expect(JSON.stringify(req.messages)).not.toContain("private recall marker");
            return { requestId: "summary-" + ++summaries, content: "Checked the pinned source and all earlier references.",
              toolCalls: [], finishReason: "stop" };
          }
          const requestId = String(++turns);
          if (turns > toolTurns) return { requestId, content: "Done", toolCalls: [], finishReason: "stop" };
          const name = turns <= toolTurns - 25 ? tool.name : turns % 2 ? "decompress" : "search_context";
          return { requestId, content: "", finishReason: "tool_calls", toolCalls: [{ id: "tc-" + turns, name, args: {} }],
            ...(privateFrames ? { toolContinuation: () => ({ reasoningContent: "private recall marker ".repeat(8) }) } : {}),
            usage: { totalTokens: turns === toolTurns ? Math.min(160_000, contextWindow - 5_120) : 20_000 } };
        } },
      });
      const session = await engine.open(spec, call);
      try {
        const events = await Array.fromAsync(engine.run(turn(session), call));
        expect(JSON.stringify(events)).not.toContain("private recall marker");
        expect([turns, invocations, summaries]).toEqual([toolTurns + 1, toolTurns, expectedSummaries]);
        expect(events.filter((e) => e.type === "context.compaction_committed")).toHaveLength(expectedSummaries);
        const rejected = events.filter((e) => e.type === "context.compaction_rejected");
        if (expectedSummaries) expect(rejected).toHaveLength(0);
        else expect(rejected[0]?.payload).toMatchObject({ code: "errors.pi_compaction_unsafe_projection" });
      } finally { await engine.close(session, call); }
    }, 30_000);

  it.each(["preflight", "empty", "tools", "final", "revoked", "repeat", "overflow"] as const)(
    "backs off rejected cuts despite high usage receipts without private frames (%s)", async (mode) => {
      const call = createTestCall();
      let turns = 0, invocations = 0;
      const probes: number[] = [];
      const summaries: number[] = [];
      const rejections: unknown[] = [];
      const engine = createPiAgentEngine({
        contextWindow: 320_000, triggerTokens: 150_000,
        async recordEvent(event) {
          if (event.type === "context.compaction_rejected") rejections.push(event.payload);
        },
        async prepareContextCandidate({ summary }) {
          if (mode === "revoked") throw createSdkError(ErrorCode.Denied, "errors.fixture_revoked");
          if (!summary.endsWith("draft")) probes.push(turns);
          if (mode === "preflight" || mode === "overflow" || summary.endsWith("draft")) {
            throw createSdkError(ErrorCode.Conflict, "errors.fixture_rejected");
          }
        },
        toolProvider: tools(() => { invocations++; }, 4_096), readToolResult: () => "x".repeat(3_300),
        modelProvider: { async complete(req) {
          if (req.purpose === CONTEXT_SUMMARY_PURPOSE) {
            summaries.push(turns);
            return { requestId: "summary-" + summaries.length, content: mode === "empty" ? "" : "draft",
              toolCalls: mode === "tools" ? [{ id: "forbidden", name: tool.name, args: {} }] : [], finishReason: "stop" };
          }
          const requestId = String(++turns);
          if (turns === 33 && (mode === "repeat" || mode === "overflow")) {
            throw createSdkError(ErrorCode.ContextOverflow, "errors.fixture_overflow");
          }
          if (turns > 93) return { requestId, content: "Done", toolCalls: [], finishReason: "stop" };
          return { requestId, content: "", finishReason: "tool_calls", usage: { totalTokens: turns < 32 || mode === "overflow" ? 1_000 : 195_000 },
            toolCalls: [{ id: `tc-${turns}`, name: tool.name, args: {} }] };
        } },
      });
      const session = await engine.open(spec, call);
      try {
        const run = Array.fromAsync(engine.run(turn(session), call));
        if (mode === "revoked") {
          await expect(run).rejects.toMatchObject({ code: ErrorCode.Denied });
          expect([turns, invocations, summaries.length]).toEqual([32, 32, 0]);
          return;
        }
        if (mode === "repeat" || mode === "overflow") {
          await expect(run).rejects.toMatchObject({ messageKey: "errors.fixture_overflow" });
          expect([turns, invocations]).toEqual([33, 32]);
          expect(summaries).toEqual(mode === "repeat" ? [32] : []);
          expect(rejections.at(-1)).toMatchObject({ reason: "overflow",
            code: mode === "repeat" ? "errors.pi_compaction_repeated_cut" : "errors.fixture_rejected" });
          return;
        }
        const events = await run;
        expect([turns, invocations]).toEqual([94, 93]);
        expect(probes[0]).toBe(32);
        expect(probes.length).toBeGreaterThan(1);
        expect(probes.length).toBeLessThan(6);
        expect(summaries).toEqual(mode === "preflight" ? [] : probes);
        const code = mode === "empty" ? "errors.compaction_empty_summary" :
          mode === "tools" ? "errors.pi_compaction_summary_tools" : "errors.fixture_rejected";
        expect(rejections).toEqual(probes.map(() => expect.objectContaining({ code })));
        expect(events.filter((e) => e.type === "context.compaction_failed")).toHaveLength(probes.length);
        expect(events.some((e) => e.type === "context.compaction_committed")).toBe(false);
      } finally { await engine.close(session, call); }
    });

  it("keeps the last settled tool boundary when Pi tries threshold compaction after a retry yield", async () => {
    const call = createTestCall();
    const store = new Map<string, string>();
    const yielded = new Error("retry scheduled");
    let latest: Checkpoint | undefined;
    let prior: Checkpoint | undefined;
    let reads = 0;
    let sends = 0;
    let summaries = 0;
    const options: PiEngineConfig = {
      contextWindow: 64_000, triggerTokens: 4_000, toolProvider: tools(() => { reads++; }, 8_000),
      readToolResult: () => "r".repeat(2_900),
      checkpointStore: {
        async savePrivateArtifact(_, key, content) { store.set(key, content); },
        async readPrivateArtifact(_, key) { return store.get(key); },
      },
      async recordBoundary(checkpoint) { latest = checkpoint; },
      modelProvider: { async complete(req) {
        if (req.purpose === CONTEXT_SUMMARY_PURPOSE) {
          summaries++;
          return { requestId: "empty-" + summaries, content: "", toolCalls: [], finishReason: "stop" };
        }
        sends++;
        if (sends <= 6) return { requestId: "req-" + sends, content: "", finishReason: "tool_calls",
          toolCalls: [{ id: "tc-" + sends, name: tool.name, args: {} }] };
        if (sends === 7) {
          prior = latest;
          throw yielded;
        }
        expect(req.messages.at(-1)).toMatchObject({ role: "tool", toolCallId: "tc-6" });
        return { requestId: "final", content: "Done", toolCalls: [], finishReason: "stop" };
      } },
    };
    const first = createPiAgentEngine(options);
    const session = await first.open(spec, call);
    try {
      await expect(Array.fromAsync(first.run(turn(session), call))).rejects.toBe(yielded);
      expect(summaries).toBeGreaterThan(0);
      expect(prior).toBeDefined();
      expect(latest).toEqual(prior);
    } finally { await first.close(session, call); }
    const second = createPiAgentEngine(options);
    const restored = await second.resume(latest!, call);
    try {
      await Array.fromAsync(second.run(turn(restored, true), call));
      expect([sends, reads]).toEqual([8, 6]);
      const saved = await second.checkpoint(restored, call);
      expect(saved.confirmedCallIds).toContain("final");
    } finally { await second.close(restored, call); }
  });

  it.each([
    ["error", "resume"], ["aborted", "resume"], ["error", "direct"], ["aborted", "steer"], ["error", "followUp"],
  ] as const)("blocks an old assistant %s checkpoint before processing %s", async (reason, input) => {
    const call = createTestCall();
    let sends = 0;
    const failure = new Error("host interruption");
    const engine = createPiAgentEngine({ autoCompact: false, modelProvider: { async complete() {
      sends++;
      if (reason === "aborted") await engine.abort(session, call);
      throw failure;
    } } });
    const session = await engine.open(spec, call);
    await expect(Array.fromAsync(engine.run(turn(session), call))).rejects.toBe(failure);
    if (input === "steer" || input === "followUp") {
      await engine[input]({ executionId: session.sessionId, operationId: "pending", expectedLeaf: "",
        bodyRef: "More context", expiresAt: Date.now() + 60_000 }, call);
    }
    const saved = await engine.checkpoint(session, call);
    await engine.close(session, call);
    const restored = await engine.resume(saved, call);
    try {
      await expect(Array.fromAsync(engine.run(turn(restored, input !== "direct"), call))).rejects.toMatchObject({
        code: ErrorCode.Conflict, messageKey: "errors.pi_incomplete_response",
      });
      expect((await engine.checkpoint(restored, call)).pendingInputIds).toEqual(saved.pendingInputIds);
      expect(sends).toBe(1);
    } finally { await engine.close(restored, call); }
  });

  it("reserves space for the new private frame before allocating its tool result", async () => {
    const call = createTestCall();
    const engine = createPiAgentEngine({
      contextWindow: 12_000, autoCompact: false, toolProvider: tools(() => {}, 12_000), readToolResult: () => "x".repeat(11_000),
      modelProvider: { async complete(req) {
        if (!req.messages.some((m) => m.role === "tool")) {
          return { requestId: "read", content: "", toolCalls: [{ id: "tc", name: tool.name, args: {} }],
            finishReason: "tool_calls", toolContinuation: () => ({ reasoningContent: "r".repeat(12_000) }) };
        }
        expect(req.messages.at(-1)?.content).toContain("tool_result_too_large");
        return { requestId: "done", content: "Done", toolCalls: [], finishReason: "stop" };
      } },
    });
    const session = await engine.open(spec, call);
    try {
      const events = await Array.fromAsync(engine.run(turn(session), call));
      expect(events.filter((e) => e.type === "tool.result_presented")).toHaveLength(1);
      expect(events.some((e) => e.type.startsWith("context.compaction"))).toBe(false);
    } finally { await engine.close(session, call); }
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

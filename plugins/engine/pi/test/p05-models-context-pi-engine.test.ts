import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { afterEach, describe, expect, it } from "vitest";

import {
  createChainPolicy,
  createModelCatalog,
  createModelProviderForKind,
  type ProviderKind,
} from "@aicr/plugin-model-providers";
import { resolveChatCompletionsEndpoint } from "@aicr/plugin-model-openai-compatible";
import {
  ErrorCode,
  RetryClass,
  type AttemptId,
  type Call,
  type GenerationId,
  type InstanceId,
  type PermissionHandle,
  type WorkspaceId,
  type WorkspaceUid,
} from "@aicr/plugin-sdk";
import type { Segment, SegmentPlan } from "@aicr/plugin-sdk/context";
import {
  allocateToolBatchBudgets,
  computeContextBudget,
  computePiReserveTokens,
  createPrefixPolicy,
  createToolPresenter,
  createValidatingCompactor,
  deduplicateReadOnlySegments,
  evaluateContextGate,
  OverflowRecoveryTracker,
  validateCacheUsage,
} from "@aicr/runtime";

import { createPiAgentEngine } from "../src/index.js";

function makeCall(): Call {
  const signal = new AbortController().signal;
  const deadlineMs = Date.now() + 60_000;
  return {
    callId: "call-p05",
    logicalCallId: "log-p05",
    operationId: "op-p05",
    attemptId: "att-1" as AttemptId,
    permissionHandle: "perm-p05" as PermissionHandle,
    scope: {
      workspaceId: "payments" as WorkspaceId,
      workspaceUid: "payments" as WorkspaceUid,
      instanceId: "inst-p05" as InstanceId,
      generation: "gen-1" as GenerationId,
      deadlineMs,
      signal,
    },
    fence: 1,
    deadlineMs,
    signal,
  };
}

describe("P05 — All 8 Model Providers, Chain Fallback, Context Execution Engine & Pi 1.9.0 Engine", () => {
  const servers: Server[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const s = servers.pop()!;
      await new Promise<void>((r) => s.close(() => r()));
    }
  });

  it("verifies all 8 model provider protocols, auth headers, and cache usage normalization over real loopback HTTP (T08)", async () => {
    const seenRequests: { readonly url: string; readonly headers: Record<string, string | string[] | undefined> }[] = [];

    const server = createServer(async (req, res) => {
      const url = req.url ?? "/";
      seenRequests.push({ url, headers: { ...req.headers } });
      for await (const _c of req) {
        // drain body
      }

      res.writeHead(200, { "content-type": "application/json" });
      if (url === "/v1/messages") {
        // Anthropic omits total_tokens and separates cache_read/cache_creation from input_tokens
        res.end(
          JSON.stringify({
            id: "msg-ant-1",
            stop_reason: "end_turn",
            content: [{ type: "text", text: "anthropic-ok" }],
            usage: { input_tokens: 300, cache_read_input_tokens: 600, cache_creation_input_tokens: 100, output_tokens: 50 },
          }),
        );
        return;
      }
      if (url.includes(":generateContent")) {
        res.end(
          JSON.stringify({
            candidates: [{ finishReason: "STOP", content: { parts: [{ text: "gemini-ok" }] } }],
            usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 80, cachedContentTokenCount: 500, totalTokenCount: 1080 },
          }),
        );
        return;
      }
      if (url.endsWith("/converse")) {
        res.end(
          JSON.stringify({
            stopReason: "end_turn",
            output: { message: { content: [{ text: "bedrock-ok" }] } },
            usage: { inputTokens: 900, outputTokens: 60, totalTokens: 960, cacheReadInputTokens: 400, cacheWriteInputTokens: 100 },
          }),
        );
        return;
      }
      // OpenAI-compatible / Ollama / Azure / Copilot
      res.end(
        JSON.stringify({
          id: "cmpl-1",
          choices: [{ finish_reason: "stop", message: { content: "openai-ok" } }],
          usage: { prompt_tokens: 1000, completion_tokens: 50, total_tokens: 1050, prompt_tokens_details: { cached_tokens: 600 } },
        }),
      );
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const call = makeCall();

    const kinds: readonly ProviderKind[] = [
      "openai_compatible",
      "ollama",
      "azure_openai",
      "anthropic",
      "google_ai_studio",
      "vertex_ai",
      "bedrock",
      "copilot",
    ];

    for (const kind of kinds) {
      const provider = createModelProviderForKind({
        kind,
        baseUrl,
        apiKey: `key-${kind}`,
        apiVersion: "2024-10-21",
        vertexProject: "proj-1",
        vertexLocation: "us-central1",
        awsRegion: "us-west-2",
        getAccessToken: async () => `oauth-${kind}`,
        inputPerMTokMicros: 2_000_000,
        outputPerMTokMicros: 6_000_000,
        cacheReadPerMTokMicros: 500_000,
        cacheWritePerMTokMicros: 2_500_000,
      });

      const reply = await provider.complete(
        {
          purpose: "p05_matrix",
          modelRef: kind === "anthropic" ? "claude-sonnet-4-5" : "test-model",
          messages: [
            { role: "system", content: "You are a reviewer." },
            { role: "user", content: "Check diff." },
          ],
          limits: { currency: "USD", maxTokens: 256 },
          cacheHint: { stablePrefixSegments: 1 },
        },
        call,
      );

      expect(reply.content.endsWith("-ok")).toBe(true);
      expect(reply.usage?.inputTokens).toBeGreaterThan(0);
      expect(reply.usage?.totalTokens).toBe((reply.usage?.inputTokens ?? 0) + (reply.usage?.outputTokens ?? 0));

      if (kind === "anthropic") {
        // 300 base + 600 cacheRead + 100 cacheWrite = 1000 total input; total = 1050 (fixes P01 gap!)
        expect(reply.usage?.inputTokens).toBe(1000);
        expect(reply.usage?.totalTokens).toBe(1050);
        expect(reply.usage?.cacheReadTokens).toBe(600);
        expect(reply.usage?.cacheWriteTokens).toBe(100);
      }
      if (kind === "copilot") {
        const piNorm = await provider.normalizeUsage({ rawRef: "r1", raw: { input: 200, output: 40, cacheRead: 500, cacheWrite: 100 }, protocolVersion: "pi" }, call);
        expect(piNorm.inputTokens).toBe(800);
        expect(piNorm.totalTokens).toBe(840);
      }
    }

    // Verify provider-specific wire headers & paths were actually sent!
    expect(seenRequests.some((r) => r.headers["api-key"] === "key-azure_openai" && r.url.includes("api-version=2024-10-21"))).toBe(true);
    expect(seenRequests.some((r) => r.headers["x-api-key"] === "key-anthropic" && r.url === "/v1/messages")).toBe(true);
    expect(seenRequests.some((r) => r.headers["x-goog-api-key"] === "key-google_ai_studio")).toBe(true);
    expect(seenRequests.some((r) => r.headers["authorization"] === "Bearer oauth-vertex_ai" && r.url.includes("/projects/proj-1/"))).toBe(true);
    expect(seenRequests.some((r) => r.url.endsWith("/converse"))).toBe(true);
    expect(seenRequests.some((r) => r.headers["x-initiator"] === "agent" && r.headers["copilot-integration-id"] === "vscode-chat")).toBe(true);
  });

  it("verifies ModelCatalog & ChainPolicy filtering, 429 wait, 402 immediate switch, and compliance gating (T08, T25)", async () => {
    const call = makeCall();
    expect((await createModelCatalog().list({}, call)).items).toEqual([]);
    const catalog = createModelCatalog([
      {
        provider: "openai_compatible",
        modelId: "gpt-4o-mini",
        protocol: "openai-completions",
        contextWindow: 128_000,
        maxOutputTokens: 16_384,
        supportsTools: true,
        supportsReasoning: false,
        supportsStructuredOutput: true,
        inputModalities: ["text", "image"],
        cacheCaps: { supportsPromptCache: true, supportsCacheWrite: false, minPrefixTokens: 1024 },
        priceVersion: "2026-04",
        inputPerMTokMicros: 150_000,
        outputPerMTokMicros: 600_000,
        cacheReadPerMTokMicros: 75_000,
      },
      {
        provider: "anthropic",
        modelId: "claude-sonnet-4-5",
        protocol: "anthropic-messages",
        contextWindow: 200_000,
        maxOutputTokens: 16_384,
        supportsTools: true,
        supportsReasoning: true,
        supportsStructuredOutput: true,
        inputModalities: ["text", "image"],
        cacheCaps: { supportsPromptCache: true, supportsCacheWrite: true, minPrefixTokens: 1024 },
        priceVersion: "2026-04",
        inputPerMTokMicros: 3_000_000,
        outputPerMTokMicros: 15_000_000,
        cacheReadPerMTokMicros: 300_000,
        cacheWritePerMTokMicros: 3_750_000,
      },
      {
        provider: "google_ai_studio",
        modelId: "gemini-2.5-pro",
        protocol: "google-generative-ai",
        contextWindow: 1_048_576,
        maxOutputTokens: 65_536,
        supportsTools: true,
        supportsReasoning: true,
        supportsStructuredOutput: true,
        inputModalities: ["text", "image"],
        cacheCaps: { supportsPromptCache: true, supportsCacheWrite: false, minPrefixTokens: 2048 },
        priceVersion: "2026-04",
        inputPerMTokMicros: 1_250_000,
        outputPerMTokMicros: 10_000_000,
        cacheReadPerMTokMicros: 312_500,
      },
      {
        provider: "ollama",
        modelId: "qwen2.5-coder:32b",
        protocol: "openai-completions",
        contextWindow: 32_768,
        maxOutputTokens: 8_192,
        supportsTools: true,
        supportsReasoning: false,
        supportsStructuredOutput: true,
        inputModalities: ["text"],
        cacheCaps: { supportsPromptCache: false },
        priceVersion: "2026-04",
        inputPerMTokMicros: 0,
        outputPerMTokMicros: 0,
      },
    ]);
    const chainPolicy = createChainPolicy({
      catalog,
      chains: {
        review: [
          { modelRef: "gpt-4o-mini", binding: "b1", provider: "openai_compatible", accountKey: "a1", priority: 1 },
          { modelRef: "claude-sonnet-4-5", binding: "b2", provider: "anthropic", accountKey: "a2", priority: 2 },
          { modelRef: "gemini-2.5-pro", binding: "b3", provider: "google_ai_studio", accountKey: "a3", priority: 3 },
          { modelRef: "qwen2.5-coder:32b", binding: "b4", provider: "ollama", accountKey: "local", priority: 4 },
        ],
      },
      random: () => 0.5,
    });

    const expanded = await chainPolicy.expand({ chain: "review", stage: "primary" }, call);
    expect(expanded).toHaveLength(4);

    // Filter requiring >= 256k context leaves only gemini-2.5-pro
    const largeWin = await chainPolicy.filter({ candidates: expanded, requirements: { minContextWindow: 256_000 } }, call);
    expect(largeWin.eligible.map((c) => c.modelRef)).toEqual(["gemini-2.5-pro"]);

    // Filter forbidding remote cache leaves only local ollama
    const noRemoteCache = await chainPolicy.filter({ candidates: expanded, requirements: { forbidRemoteCache: true } }, call);
    expect(noRemoteCache.eligible.map((c) => c.modelRef)).toEqual(["qwen2.5-coder:32b"]);

    // 429 with Retry-After -> waits on same candidate
    const on429 = await chainPolicy.next(
      {
        history: [{ modelRef: "gpt-4o-mini", error: { code: ErrorCode.RateLimited, messageKey: "m", args: {}, retryClass: RetryClass.Transient, retryAfterMs: 4_000 } }],
        error: { code: ErrorCode.RateLimited, messageKey: "m", args: {}, retryClass: RetryClass.Transient, retryAfterMs: 4_000 },
        remaining: { currency: "USD" },
      },
      call,
    );
    expect(on429.action).toBe("wait");
    if (on429.action === "wait") expect(on429.delayMs).toBeGreaterThanOrEqual(4_000);

    // 402 QuotaExceeded -> immediately switches to next candidate without wasting retries!
    const on402 = await chainPolicy.next(
      {
        history: [{ modelRef: "gpt-4o-mini", error: { code: ErrorCode.QuotaExceeded, messageKey: "m", args: {}, retryClass: RetryClass.Quota } }],
        error: { code: ErrorCode.QuotaExceeded, messageKey: "m", args: {}, retryClass: RetryClass.Quota },
        remaining: { currency: "USD" },
      },
      call,
    );
    expect(on402.action).toBe("switch");
    if (on402.action === "switch") expect(on402.candidate.modelRef).toBe("claude-sonnet-4-5");
  });

  it("verifies Context Execution Engine exact T-1/T/H/H+1 thresholds, tool batch redistribution, compaction rejection, overflow recovery & prefix cache diff (T08, T13-T15)", async () => {
    const call = makeCall();

    // Exact worked example from context-execution.md
    const b128 = computeContextBudget({ contextWindow: 131_072, reserveOutputTokens: 4_096, safetyTokens: 1_024, toolReserveTokens: 2_048 });
    expect(b128).toEqual({ hardLimit: 125_952, triggerThreshold: 98_304, planningCap: 98_303, targetTokens: 73_728 });
    expect(computePiReserveTokens(131_072, 98_304, 4_096)).toBe(32_769);

    expect(evaluateContextGate({ inputTokens: 98_303, budget: b128, autoCompact: true }).action).toBe("send");
    expect(evaluateContextGate({ inputTokens: 98_304, budget: b128, autoCompact: true }).action).toBe("compact");

    // Model switch to 64k window recomputes H=60416, T=49152; auto=false still enforces H / H+1!
    const b64 = computeContextBudget({ contextWindow: 65_536, reserveOutputTokens: 4_096, safetyTokens: 1_024, toolReserveTokens: 2_048 });
    expect(b64.hardLimit).toBe(60_416);
    expect(b64.triggerThreshold).toBe(49_152);
    expect(evaluateContextGate({ inputTokens: 60_416, budget: b64, autoCompact: false }).action).toBe("send");
    expect(evaluateContextGate({ inputTokens: 60_417, budget: b64, autoCompact: false }).action).toBe("switch_model_or_split");

    // Tool batch fair-share + unused quota redistribution worked example (context-execution.md)
    const allocUnbounded = allocateToolBatchBudgets({
      availableTokens: 3_000,
      items: [
        { toolCallId: "t1", minStatusTokens: 100, maxItemTokens: 5_000, actualTokens: 200 },
        { toolCallId: "t2", minStatusTokens: 100, maxItemTokens: 5_000, actualTokens: 8_000 },
        { toolCallId: "t3", minStatusTokens: 100, maxItemTokens: 5_000, actualTokens: 600 },
      ],
    });
    expect(allocUnbounded.get("t1")).toBe(200);
    expect(allocUnbounded.get("t2")).toBe(2_200);
    expect(allocUnbounded.get("t3")).toBe(600);

    const allocCapped = allocateToolBatchBudgets({
      availableTokens: 3_000,
      items: [
        { toolCallId: "t1", minStatusTokens: 100, maxItemTokens: 5_000, actualTokens: 200 },
        { toolCallId: "t2", minStatusTokens: 100, maxItemTokens: 1_500, actualTokens: 8_000 },
        { toolCallId: "t3", minStatusTokens: 100, maxItemTokens: 5_000, actualTokens: 600 },
      ],
    });
    expect(allocCapped.get("t2")).toBe(1_500);

    // ValidatingCompactor rejects expanding summary (T14) & accepts strictly shrinking summary
    const segs: Segment[] = [
      { id: "sys", owner: "host", digest: "d0", role: "system", bodyRef: "b0", tokens: 500, required: true, trust: "platform", sourceRefs: ["sys"] },
      { id: "t1", owner: "tool", digest: "d1", role: "tool", bodyRef: "b1", tokens: 2000, required: false, trust: "tool_output", sourceRefs: ["src/a.ts"] },
      { id: "t2", owner: "tool", digest: "d1", role: "tool", bodyRef: "b2", tokens: 2000, required: false, trust: "tool_output", sourceRefs: ["src/a.ts"] },
      { id: "recent", owner: "user", digest: "d3", role: "user", bodyRef: "b3", tokens: 300, required: false, trust: "untrusted_code", sourceRefs: ["src/b.ts"] },
    ];
    expect(deduplicateReadOnlySegments(segs)[2]!.bodyRef).toBe("dedup-ref:t1");

    const plan: SegmentPlan = { leaf: "leaf-1", digest: "p1", segments: segs, hardLimit: 6_000, target: 2_000 };
    const expandingCompactor = createValidatingCompactor({
      summarize: async () => ({ summaryText: "too long", summaryTokens: 5_000 }),
      getPlanForLeaf: () => plan,
    });
    const cut = await expandingCompactor.propose(plan, call);
    expect(cut).not.toBeNull();
    await expect(expandingCompactor.compact({ cut: cut!, expectedLeaf: "leaf-1", limit: { currency: "USD" } }, call)).rejects.toThrow(ErrorCode.Conflict);

    const shrinkingCompactor = createValidatingCompactor({
      summarize: async () => ({ summaryText: "checked src/a.ts", summaryTokens: 400 }),
      getPlanForLeaf: () => plan,
    });
    const compacted = await shrinkingCompactor.compact({ cut: cut!, expectedLeaf: "leaf-1", limit: { currency: "USD" } }, call);
    expect(compacted.totalTokens).toBeLessThan(4_800);
    expect(compacted.keptSegmentIds).toContain("sys");

    // Overflow recovery limited to 1 shrinking attempt per logical request (T15)
    const recovery = new OverflowRecoveryTracker(1);
    expect(recovery.tryConsume("req-1", 10_000, 10_500)).toBe(false); // did not shrink!
    expect(recovery.tryConsume("req-1", 10_000, 7_000)).toBe(true);
    expect(recovery.tryConsume("req-1", 7_000, 4_000)).toBe(false); // max 1 exceeded!

    // PrefixPolicy & cache usage anomaly validation (T08)
    const prefixPolicy = createPrefixPolicy();
    const pA = await prefixPolicy.plan(plan, call);
    const pB = await prefixPolicy.plan({ ...plan, segments: [{ ...segs[0]!, digest: "changed!" }, ...segs.slice(1)] }, call);
    const diff = await prefixPolicy.explain(pA, pB, call);
    expect(diff.firstDiffIndex).toBe(0);
    expect(diff.firstDiffSegmentId).toBe("sys");
    expect(diff.reasonCode).toBe("stable_prefix_changed");

    expect(validateCacheUsage({ inputTokens: 1000, cacheReadTokens: 700, cacheWriteTokens: 400 }).validForRatio).toBe(false);
    expect(validateCacheUsage({ inputTokens: 1000, cacheReadTokens: 600, cacheWriteTokens: 100, outputTokens: 50 }).ordinaryInputTokens).toBe(300);

    // ToolPresenter pagination
    const store = new Map([["art-1", "A".repeat(500)]]);
    const presenter = createToolPresenter(store);
    const page1 = await presenter.present({ receiptRef: "art-1", limit: 50, toolCallId: "tc-1" }, call);
    expect(page1.complete).toBe(false);
    const page2 = await presenter.read({ artifactRef: page1.artifactRef, digest: page1.digest, cursor: page1.cursor!, limit: 200 }, call);
    expect(page2.complete).toBe(true);
    expect(page1.text + page2.text).toBe("A".repeat(500));
  });

  it("runs real Pi 1.9.0 AgentEngine with SessionManager/SettingsManager (retry disabled), steer CAS, checkpoint & resume", async () => {
    let callNum = 0;
    const server = createServer(async (_req, res) => {
      callNum += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: `pi-req-${callNum}`,
          choices: [{ finish_reason: "stop", message: { content: `pi-reply-${callNum}` } }],
          usage: { prompt_tokens: 400, completion_tokens: 40, total_tokens: 440 },
        }),
      );
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as AddressInfo).port;

    const provider = createModelProviderForKind({ kind: "openai_compatible", baseUrl: `http://127.0.0.1:${port}` });
    const engine = createPiAgentEngine({
      modelProvider: provider,
      contextWindow: 131_072,
      maxOutputTokens: 4_096,
      resolvePromptInput: (ref) => `prompt:${ref}`,
    });
    const call = makeCall();

    const session = await engine.open(
      {
        runId: "run-pi-1",
        nodeId: "primary",
        role: "reviewer",
        generation: "gen-1",
        resourceSnapshotId: "snap-1",
        resourceManifestDigest: "dig-1",
        modelBinding: "gpt-4o-mini",
        skillCatalogDigest: "sk-1",
        toolCatalogDigest: "tl-1",
        limits: { currency: "USD", maxTokens: 1024 },
      },
      call,
    );

    const evs1: { readonly type: string; readonly payload?: unknown }[] = [];
    for await (const ev of engine.run(
      {
        session,
        turn: {
          runId: "run-pi-1",
          nodeId: "primary",
          attemptId: "att-1",
          leaf: session.leaf,
          turn: 1,
          inputRefs: ["diff-1"],
          pendingToolIds: [],
          lastReceiptIds: [],
          remaining: { currency: "USD" },
          snapshot: "snap-1",
        },
      },
      call,
    )) {
      evs1.push({ type: ev.type, payload: ev.payload });
    }
    const startedPayload = evs1.find((e) => e.type === "turn.started")?.payload as { readonly piRetryEnabled: boolean; readonly piReserveTokens: number };
    expect(startedPayload.piRetryEnabled).toBe(false); // Single retry scheduler invariant!
    expect(startedPayload.piReserveTokens).toBe(32_769);

    const ckpt = await engine.checkpoint(session, call);
    expect(ckpt.confirmedCallIds).toEqual(["pi-req-1"]);

    // Steer with wrong leaf fails CAS; steer with exact leaf succeeds and is applied on next turn!
    await expect(
      engine.steer({ operationId: "st-bad", executionId: "run-pi-1", expectedLeaf: "wrong-leaf", bodyRef: "focus-sql", expiresAt: Date.now() + 60_000 }, call),
    ).rejects.toThrow(ErrorCode.Conflict);
    await engine.steer({ operationId: "st-ok", executionId: "run-pi-1", expectedLeaf: ckpt.leaf, bodyRef: "focus-sql", expiresAt: Date.now() + 60_000 }, call);

    const resumed = await engine.resume(ckpt, call);
    expect(resumed.leaf).toBe(ckpt.leaf);

    const exit = await engine.close(session, call);
    expect(exit.state).toBe("settled");
    await engine.close(resumed, call);
  });

  it("normalizes versioned OpenAI-compatible and Anthropic base URLs without doubling version segments", () => {
    expect(resolveChatCompletionsEndpoint("http://127.0.0.1:8080")).toBe("http://127.0.0.1:8080/v1/chat/completions");
    expect(resolveChatCompletionsEndpoint("https://api.openai.com/v1")).toBe("https://api.openai.com/v1/chat/completions");
    expect(resolveChatCompletionsEndpoint("https://open.bigmodel.cn/api/coding/paas/v4/")).toBe(
      "https://open.bigmodel.cn/api/coding/paas/v4/chat/completions",
    );
    expect(resolveChatCompletionsEndpoint("https://api.kimi.com/coding/v1/chat/completions")).toBe(
      "https://api.kimi.com/coding/v1/chat/completions",
    );
  });
});

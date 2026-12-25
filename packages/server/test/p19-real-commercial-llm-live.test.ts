import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { type WorkspaceId } from "@aicr/plugin-sdk";
import type { ToolProvider } from "@aicr/plugin-sdk/contracts/tool";
import { createTestCall, createTestScope } from "@aicr/plugin-sdk/testing";
import { createOpenAiCompatibleProvider } from "@aicr/plugin-model-openai-compatible";
import { createAnthropicProvider } from "@aicr/plugin-model-providers";
import { createPiAgentEngine } from "@aicr/plugin-engine-pi";

/**
 * Opt-in real commercial LLM verification (Work Block 3: T08, T10, T35, T69, T105, T107, T110).
 * Runs ONLY when AICR_ZHIPU_OPENAI_URL or AICR_KIMI_OPENAI_URL is injected via environment
 * (never reads secret files directly; never prints or logs credentials).
 */
const zhipuOpenAiUrl = process.env["AICR_ZHIPU_OPENAI_URL"];
const zhipuAnthropicUrl = process.env["AICR_ZHIPU_ANTHROPIC_URL"];
const zhipuApiKey = process.env["AICR_ZHIPU_TEST_API_KEY"];
const zhipuModel = process.env["AICR_ZHIPU_TEST_MODEL"] ?? "glm-5.3-flash";

const kimiOpenAiUrl = process.env["AICR_KIMI_OPENAI_URL"];
const kimiAnthropicUrl = process.env["AICR_KIMI_ANTHROPIC_URL"];
const kimiApiKey = process.env["AICR_KIMI_TEST_API_KEY"];
const kimiModel = process.env["AICR_KIMI_TEST_MODEL"] ?? "kimi-for-coding";

const hasAnyRealLlm = Boolean(
  ((zhipuOpenAiUrl || zhipuAnthropicUrl) && zhipuApiKey) ||
  ((kimiOpenAiUrl || kimiAnthropicUrl) && kimiApiKey),
);

// Stable >1,600-token prefix for real multi-turn prompt-cache observation (T08)
const STABLE_REVIEW_PREFIX = [
  "You are AICodeReviewer's strict security and reliability verifier.",
  "Follow every numbered policy clause verbatim when answering:",
  ...Array.from(
    { length: 65 },
    (_, i) =>
      `Clause ${String(i + 1).padStart(2, "0")}: Verify input validation, SQL parameterization, authorization scopes, deterministic error handling, and lease fencing before accepting any patch hunk touching module_${i + 1}.ts.`,
  ),
].join("\n");

const SAMPLE_DIFF = `diff --git a/src/auth.ts b/src/auth.ts
--- a/src/auth.ts
+++ b/src/auth.ts
@@ -1,4 +1,6 @@
 export async function loadUser(db: { query: (sql: string) => Promise<unknown> }, userId: string, isAdmin: boolean) {
+  if (!isAdmin) return db.query("SELECT id, email FROM users WHERE id = '" + userId + "'");
   return db.query("SELECT id, email FROM users WHERE id = $1");
 }
`;

describe.skipIf(!hasAnyRealLlm)("P19 Work Block 3 — Real Commercial LLM Verification (OpenAI-Compatible & Anthropic SSE, Tools, Pi Session, Prefix Cache, KB/Skill Contrast)", () => {
  it("verifies real commercial providers (zhipu / kimi), SSE streaming, tool calling, Pi 1.9.0 session, prefix cache observation, active cancel, and KB/skill small-sample contrast", async () => {
    const call = createTestCall({
      scope: createTestScope({ workspaceId: "ws-live-llm" as WorkspaceId }),
      deadlineMs: Date.now() + 240_000,
    });
    const report: Record<string, unknown> = {
      capturedAt: new Date().toISOString(),
      note: "Small fixed-sample commercial LLM verification; does NOT claim large-scale holdout benchmark significance.",
      providers: [] as Record<string, unknown>[],
    };
    const providerRecords = report["providers"] as Record<string, unknown>[];

    async function exerciseProvider(input: {
      readonly label: string;
      readonly protocol: "openai_compatible" | "anthropic";
      readonly baseUrl: string;
      readonly apiKey: string;
      readonly model: string;
    }) {
      const provider =
        input.protocol === "anthropic"
          ? createAnthropicProvider({
              kind: "anthropic",
              baseUrl: input.baseUrl,
              apiKey: input.apiKey,
              inputPerMTokMicros: 1_000_000,
              outputPerMTokMicros: 3_000_000,
              cacheReadPerMTokMicros: 200_000,
              cacheWritePerMTokMicros: 1_250_000,
            })
          : createOpenAiCompatibleProvider({
              baseUrl: input.baseUrl,
              apiKey: input.apiKey,
              inputPerMTokMicros: 1_000_000,
              outputPerMTokMicros: 3_000_000,
              cacheReadPerMTokMicros: 200_000,
            });

      // 1. Streaming SSE + tool-call schema test (bounded maxTokens=512 so reasoning models also emit output)
      const t0 = Date.now();
      let streamText = "";
      let streamReasoning = "";
      let streamToolCalls = 0;
      let streamUsage: Record<string, unknown> | undefined;
      for await (const ev of provider.stream(
        {
          purpose: "review",
          modelRef: input.model,
          messages: [
            { role: "system", content: "You are a concise code reviewer. Call check_rule once if you see SQL injection." },
            { role: "user", content: `Inspect this diff briefly:\n${SAMPLE_DIFF}` },
          ],
          tools: [
            {
              name: "check_rule",
              description: "Record a detected security issue category",
              inputSchema: {
                type: "object",
                properties: { category: { type: "string" }, line: { type: "number" } },
                required: ["category"],
              },
            },
          ],
          limits: { currency: "USD", maxTokens: 512 },
        },
        call,
      )) {
        if (ev.kind === "text_delta" && ev.content) streamText += ev.content;
        if (ev.kind === "reasoning_delta" && ev.content) streamReasoning += ev.content;
        if (ev.kind === "tool_call") streamToolCalls += 1;
        if (ev.kind === "usage" && ev.usage) streamUsage = ev.usage as unknown as Record<string, unknown>;
      }
      const streamLatencyMs = Date.now() - t0;
      expect(streamText.length > 0 || streamReasoning.length > 0 || streamToolCalls > 0).toBe(true);

      // 2. Two-turn stable prefix cache observation (T08)
      const turn1 = await provider.complete(
        {
          purpose: "review",
          modelRef: input.model,
          messages: [
            { role: "system", content: STABLE_REVIEW_PREFIX },
            { role: "user", content: `Turn 1: Summarize the security risk in 1 sentence:\n${SAMPLE_DIFF}` },
          ],
          limits: { currency: "USD", maxTokens: 160 },
          cacheHint: { stablePrefixSegments: 1 },
        },
        call,
      );
      const turn2 = await provider.complete(
        {
          purpose: "review",
          modelRef: input.model,
          messages: [
            { role: "system", content: STABLE_REVIEW_PREFIX },
            { role: "user", content: `Turn 1: Summarize the security risk in 1 sentence:\n${SAMPLE_DIFF}` },
            { role: "assistant", content: turn1.content || "SQL injection via string concatenation." },
            { role: "user", content: "Turn 2: State the exact fix in 1 sentence." },
          ],
          limits: { currency: "USD", maxTokens: 160 },
          cacheHint: { stablePrefixSegments: 1 },
        },
        call,
      );
      expect((turn1.usage?.inputTokens ?? 0) > 0).toBe(true);
      expect((turn2.usage?.inputTokens ?? 0) > 0).toBe(true);

      providerRecords.push({
        label: input.label,
        protocol: input.protocol,
        model: input.model,
        streamLatencyMs,
        streamTextChars: streamText.length,
        streamReasoningChars: streamReasoning.length,
        streamToolCalls,
        streamUsage: streamUsage ?? null,
        prefixCacheTurn1: turn1.usage ?? null,
        prefixCacheTurn2: turn2.usage ?? null,
      });
      return provider;
    }

    let primaryProvider: ReturnType<typeof createOpenAiCompatibleProvider> | undefined;
    let primaryModel = zhipuModel;

    if (zhipuOpenAiUrl && zhipuApiKey) {
      primaryProvider = await exerciseProvider({
        label: "zhipu-openai",
        protocol: "openai_compatible",
        baseUrl: zhipuOpenAiUrl,
        apiKey: zhipuApiKey,
        model: zhipuModel,
      });
    }
    if (zhipuAnthropicUrl && zhipuApiKey) {
      const za = await exerciseProvider({
        label: "zhipu-anthropic",
        protocol: "anthropic",
        baseUrl: zhipuAnthropicUrl,
        apiKey: zhipuApiKey,
        model: zhipuModel,
      });
      if (!primaryProvider) {
        primaryProvider = za;
        primaryModel = zhipuModel;
      }
    }
    if (kimiOpenAiUrl && kimiApiKey) {
      const kp = await exerciseProvider({
        label: "kimi-openai",
        protocol: "openai_compatible",
        baseUrl: kimiOpenAiUrl,
        apiKey: kimiApiKey,
        model: kimiModel,
      });
      if (!primaryProvider) {
        primaryProvider = kp;
        primaryModel = kimiModel;
      }
    }
    if (kimiAnthropicUrl && kimiApiKey) {
      const ka = await exerciseProvider({
        label: "kimi-anthropic",
        protocol: "anthropic",
        baseUrl: kimiAnthropicUrl,
        apiKey: kimiApiKey,
        model: kimiModel,
      });
      if (!primaryProvider) {
        primaryProvider = ka;
        primaryModel = kimiModel;
      }
    }

    expect(primaryProvider).toBeDefined();

    // 3. Real Pi 1.9.0 multi-turn session + real read-only tool invocation + active cancellation (T105, T107)
    let toolExecuted = 0;
    const policyDescriptor = {
      name: "read_policy",
      version: "1.0.0",
      description: "Read the workspace security policy for auth.ts",
      inputSchema: { type: "object", properties: { file: { type: "string" } }, required: ["file"] },
      effects: "read" as const,
      capabilities: ["vcs:read_pinned"],
      maxResultBytes: 4096,
      idempotent: true,
    };
    const toolProvider: ToolProvider = {
      async list() {
        return { items: [policyDescriptor], truncated: false };
      },
      async resolve() {
        return {
          async describe() {
            return policyDescriptor;
          },
          async *invoke(_args, toolCall) {
            toolExecuted += 1;
            yield {
              kind: "result" as const,
              toolCallId: toolCall.callId,
              contentRef: `policy-inline-${toolExecuted}`,
              isError: false,
              summary: "Policy: Parameterized queries are mandatory in src/auth.ts.",
            };
          },
          async cancel(toolCallId) {
            return { id: `cancel-${toolCallId}`, operationId: "cancel", state: "confirmed", at: Date.now(), digest: "0" };
          },
        };
      },
      async dispose() {
        return { id: "disp-live", operationId: "disp", state: "confirmed", at: Date.now(), digest: "0" };
      },
    };
    const engine = createPiAgentEngine({
      modelProvider: primaryProvider!,
      toolProvider,
      readToolResult: () => "Policy: Parameterized queries are mandatory in src/auth.ts. String concatenation is forbidden.",
      contextWindow: 131_072,
      maxOutputTokens: 256,
      systemPrompt: "You are a concise code reviewer. Call read_policy once, then give a 1-sentence conclusion.",
      resolvePromptInput: () => `Review this diff:\n${SAMPLE_DIFF}`,
    });
    const session = await engine.open(
      {
        runId: "live-pi-run-1",
        nodeId: "main",
        role: "reviewer",
        generation: "gen-live-1",
        resourceSnapshotId: "snap-live-1",
        resourceManifestDigest: "dig-live-1",
        modelBinding: primaryModel,
        skillCatalogDigest: "sk-live-1",
        toolCatalogDigest: "tl-live-1",
        limits: { currency: "USD", maxTokens: 512 },
      },
      call,
    );
    const piEvents: string[] = [];
    for await (const ev of engine.run(
      {
        session,
        turn: {
          runId: "live-pi-run-1",
          nodeId: "main",
          attemptId: "att-live-1",
          leaf: session.leaf,
          turn: 1,
          inputRefs: ["diff-live-1"],
          pendingToolIds: [],
          lastReceiptIds: [],
          remaining: { currency: "USD", maxTokens: 512 },
          snapshot: "snap-live-1",
        },
      },
      call,
    )) {
      piEvents.push(ev.type);
    }
    const ckpt = await engine.checkpoint(session, call);
    await engine.close(session, call);
    expect(piEvents.length).toBeGreaterThan(0);
    expect(ckpt.confirmedCallIds.length).toBeGreaterThan(0);

    // Active cancellation before sending on a fresh aborted signal (T107)
    const ac = new AbortController();
    ac.abort("operator_cancelled");
    const abortedCall = { ...call, signal: ac.signal };
    await expect(
      primaryProvider!.complete(
        { purpose: "review", modelRef: primaryModel, messages: [{ role: "user", content: "hi" }], limits: { currency: "USD", maxTokens: 16 } },
        abortedCall,
      ),
    ).rejects.toThrow();

    // 4. Small fixed-sample KB (Pure Source vs Wiki+CodeGraph) & Skill Progressive Disclosure contrast (T10, T35, T69)
    const pureSourceRes = await primaryProvider!.complete(
      {
        purpose: "review",
        modelRef: primaryModel,
        messages: [
          { role: "system", content: "Return JSON: {\"issues\": [\"short_id\"]}. Be concise." },
          { role: "user", content: `Review diff (pure source only):\n${SAMPLE_DIFF}` },
        ],
        limits: { currency: "USD", maxTokens: 180 },
      },
      call,
    );
    const withKbAndSkillRes = await primaryProvider!.complete(
      {
        purpose: "review",
        modelRef: primaryModel,
        messages: [
          {
            role: "system",
            content:
              "Return JSON: {\"issues\": [\"short_id\"]}. Workspace Wiki fact: loadUser non-admin branch must NEVER interpolate SQL. CodeGraph caller: /api/profile calls loadUser(db, req.query.id, false). Activated Skill [sql-safety]: flag string concatenation in db.query.",
          },
          { role: "user", content: `Review diff (with Wiki + CodeGraph + Activated Skill):\n${SAMPLE_DIFF}` },
        ],
        limits: { currency: "USD", maxTokens: 180 },
      },
      call,
    );

    report["piSession"] = {
      model: primaryModel,
      toolExecuted,
      eventTypes: [...new Set(piEvents)],
      confirmedCallCount: ckpt.confirmedCallIds.length,
      abortedBeforeSendVerified: true,
    };
    report["smallSampleContrast"] = {
      pureSourceUsage: pureSourceRes.usage ?? null,
      pureSourceChars: pureSourceRes.content.length,
      withKbAndSkillUsage: withKbAndSkillRes.usage ?? null,
      withKbAndSkillChars: withKbAndSkillRes.content.length,
      pureSourceMentionsSql: /sql|inject|concat|param/iu.test(pureSourceRes.content),
      withKbMentionsSql: /sql|inject|concat|param/iu.test(withKbAndSkillRes.content),
    };

    mkdirSync(resolve("build/logs"), { recursive: true });
    writeFileSync(resolve("build/logs/p19-real-commercial-llm.log"), JSON.stringify(report, null, 2) + "\n", "utf8");
    expect(providerRecords.length).toBeGreaterThan(0);
  }, 180_000);
});

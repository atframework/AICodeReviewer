import { afterEach, describe, expect, it, vi } from "vitest";

import { isLlmQuotaExhaustedError, LlmProviderError, type ModelSpec } from "@aicr/llm";
import type { SandboxBackend } from "@aicr/sandbox";
import type { ReviewModelRequestJournal } from "@aicr/store";
import { runBuiltinAgentProcess } from "../src/builtin-agent-process.js";

const model: ModelSpec = {
  providerKind: "openai_compatible",
  providerId: "fixture",
  modelId: "gpt-test",
  baseUrl: "http://127.0.0.1:1/v1",
  contextWindow: 32_768,
  maxOutputTokens: 512,
};

/** Minimal worker that settles one model response. */
function oneRequestWorker(compacting = false): SandboxBackend {
  return {
    kind: "native",
    async spawn(options) {
      const input = options.stdinStream;
      if (!input) throw new Error("Missing worker input.");
      for await (const chunk of input) {
        for (const line of String(chunk).split("\n").filter(Boolean)) {
          const frame = JSON.parse(line) as { type?: string };
          if (frame.type === "start") {
            if (compacting) options.onStdout?.('{"type":"event","event":{"type":"compaction_start"}}\n');
            options.onStdout?.(`${JSON.stringify({ type: "model-request", id: 1,
              body: JSON.stringify({ model: model.modelId, messages: [], stream: true }) })}\n`);
          } else if (frame.type === "model-end") {
            options.onStdout?.(`${JSON.stringify({ type: "settled", content: "Done.",
              checkpoint: { file: "2026-12-05_abcd.jsonl", leafId: "1234abcd" } })}\n`);
            return { exitCode: 0, stdout: "", stderr: "", timedOut: false, durationMs: 1 };
          } else if (frame.type === "reply-error" || frame.type === "model-error") {
            options.onStdout?.(`${JSON.stringify({ type: "failed", message: "Built-in Pi SDK run failed before successful settlement." })}\n`);
            return { exitCode: 1, stdout: "", stderr: "", timedOut: false, durationMs: 1 };
          }
        }
      }
      return { exitCode: 1, stdout: "", stderr: "", timedOut: false, durationMs: 1 };
    },
    async materializeFs(layout) {
      return { agentDir: layout.agentDir, tmpDir: layout.tmpDir, mountSpecs: [] };
    },
    async teardown() {},
  };
}

function runWithModel(overrides: Partial<ModelSpec> = {}, modelRequestJournal?: ReviewModelRequestJournal, compacting = false) {
  const selected = { ...model, ...overrides };
  return runBuiltinAgentProcess({
    sandbox: oneRequestWorker(compacting), model: selected, task: "Review.", tools: [], modelRequestJournal,
    spawn: { command: ["node", "unused"], cwd: process.cwd(), timeoutMs: 5_000 },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("built-in host model failures", () => {
  it("records model requests during worker compaction as session compaction", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 200 })));
    const settle = vi.fn(async () => {});
    const begin = vi.fn(async () => settle);
    await expect(runWithModel({}, { begin }, true)).resolves.toMatchObject({ content: "Done.", requestCount: 1 });
    expect(begin).toHaveBeenCalledWith(1, "session_compaction", model);
    expect(settle).toHaveBeenCalledWith({ state: "completed", status: 200 });
  });

  it("retains the concrete missing-credential error instead of the worker's generic settlement error", async () => {
    const name = "AICR_BUILTIN_MISSING_TEST_KEY";
    const previous = process.env[name];
    delete process.env[name];
    const fetcher = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetcher);
    try {
      const error = await runWithModel({ apiKeyEnv: name }).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(LlmProviderError);
      expect((error as Error).message).toContain(name);
      expect(fetcher).not.toHaveBeenCalled();
    } finally {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    }
  });

  it("retains a bounded provider body and Retry-After for durable-quota fallback", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: { code: "insufficient_quota" } }, {
      status: 429, headers: { "retry-after": "17" },
    })));
    const error = await runWithModel().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(LlmProviderError);
    expect(error).toMatchObject({ status: 429, retryAfter: "17", responseBody: expect.stringContaining("insufficient_quota") });
    expect(isLlmQuotaExhaustedError(error)).toBe(true);
  });

  it.each([
    { maxOutputTokens: 512, wireMiB: 5, accepted: false },
    { maxOutputTokens: 131_072, wireMiB: 5, accepted: true },
    { maxOutputTokens: 131_072, wireMiB: 65, accepted: false },
  ])("limits response framing for $maxOutputTokens output tokens and $wireMiB MiB on the wire", async ({ maxOutputTokens, wireMiB, accepted }) => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    const body = new ReadableStream<Uint8Array>({ start(controller) {
      controller.enqueue(new Uint8Array(wireMiB * 1024 * 1024));
      controller.close();
    } });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(body, { status: 200 })));

    const settle = vi.fn(async () => {});
    const result = runWithModel({ maxOutputTokens }, { begin: async () => settle });
    if (accepted) {
      await expect(result).resolves.toMatchObject({ content: "Done.", requestCount: 1 });
      expect(warning).not.toHaveBeenCalled();
      expect(settle).toHaveBeenCalledWith({ state: "completed", status: 200 });
    } else {
      await expect(result).rejects.toThrow("Built-in Pi SDK run failed");
      expect(warning).toHaveBeenCalledWith(expect.stringContaining('"reason":"response_limit"'));
      expect(settle).toHaveBeenCalledWith(expect.objectContaining({ state: "interrupted", interruptionReason: "response_limit" }));
    }
  });
});

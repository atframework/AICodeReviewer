import { afterEach, describe, expect, it, vi } from "vitest";

import { isLlmQuotaExhaustedError, LlmProviderError, type ModelSpec } from "@aicr/llm";
import type { SandboxBackend } from "@aicr/sandbox";
import type { ReviewModelRequestJournal } from "@aicr/store";
import { reviewProgressHints, runBuiltinAgentProcess } from "../src/builtin-agent-process.js";

const model: ModelSpec = {
  providerKind: "openai_compatible",
  providerId: "fixture",
  modelId: "gpt-test",
  baseUrl: "http://127.0.0.1:1/v1",
  contextWindow: 32_768,
  maxOutputTokens: 512,
};

it("reserves time for finalization and never counts parallel reads or bounded telemetry as stalled turns", () => {
  const hint = reviewProgressHints(60_000, 100);
  for (let turn = 1; turn <= 70; turn++) expect(hint(turn, turn, 100 + turn * 500)).toBeUndefined();
  for (let i = 0; i < 5; i++) expect(hint(70, 70, 35_200)).toBeUndefined();
  for (let i = 1; i <= 5; i++) expect(hint(70 + i, undefined, 35_300)).toBeUndefined();
  expect(hint(76, undefined, 56_000)).toContain("Time is short");
  expect(hint(77, undefined, 56_001)).toBeUndefined();
  const stalled = reviewProgressHints(60_000, 0);
  for (const i of [1, 2, 3, 4, 5]) expect(stalled(i, i < 3 ? 1 : 2, i * 100)).toBeUndefined();
  expect(stalled(6, 2, 600)).toContain("no new evidence");
  expect(stalled(7, 2, 700)).toBeUndefined();
  expect(stalled(8, 3, 46_000)).toContain("Time is short");
});

/** Minimal worker that settles one model response. */
function oneRequestWorker(compacting = false, retry = false, onModelHead?: () => void): SandboxBackend {
  return {
    kind: "native",
    async spawn(options) {
      const input = options.stdinStream;
      const request = (id: number) => options.onStdout?.(`${JSON.stringify({ type: "model-request", id,
        body: JSON.stringify({ model: model.modelId, messages: [], stream: true }) })}\n`);
      let retried = false;
      if (!input) throw new Error("Missing worker input.");
      for await (const chunk of input) {
        for (const line of String(chunk).split("\n").filter(Boolean)) {
          const frame = JSON.parse(line) as { type?: string };
          if (frame.type === "start") {
            if (compacting) options.onStdout?.('{"type":"event","event":{"type":"compaction_start"}}\n');
            request(1);
          } else if (frame.type === "model-head" && onModelHead) {
            onModelHead();
            return { exitCode: 1, stdout: "", stderr: "", timedOut: false, durationMs: 1 };
          } else if (frame.type === "model-end") {
            options.onStdout?.(`${JSON.stringify({ type: "settled", content: "Done.",
              checkpoint: { file: "2026-12-05_abcd.jsonl", leafId: "1234abcd" } })}\n`);
            return { exitCode: 0, stdout: "", stderr: "", timedOut: false, durationMs: 1 };
          } else if (frame.type === "model-error" && retry && !retried) {
            retried = true;
            request(2);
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
    const settle = vi.fn(async () => {});
    const error = await runWithModel({}, { begin: async () => settle }).catch((caught: unknown) => caught);
    expect(settle).toHaveBeenCalledWith({ state: "rejected", status: 429, retryAfterSeconds: 17 });
    expect(error).toBeInstanceOf(LlmProviderError);
    expect(error).toMatchObject({ status: 429, retryAfter: "17", responseBody: expect.stringContaining("insufficient_quota") });
    expect(isLlmQuotaExhaustedError(error)).toBe(true);
  });

  it("records an upstream read failure and the terminal event of its linked retry", async () => {
    const failure = new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode("data: {}\n\n")); },
      pull(controller) { controller.error(new Error("fixture read error")); },
    });
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(failure, { headers: { "content-type": "text/event-stream" } }))
      .mockResolvedValueOnce(new Response("data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } }));
    vi.stubGlobal("fetch", fetcher);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const settle = vi.fn(async () => {});
    await expect(runBuiltinAgentProcess({
      sandbox: oneRequestWorker(false, true), model, task: "Review.", tools: [], modelRequestJournal: { begin: async () => settle },
      spawn: { command: ["node", "unused"], cwd: process.cwd(), timeoutMs: 5_000 },
    })).resolves.toMatchObject({ requestCount: 2 });
    expect(settle.mock.calls).toEqual([
      [{ state: "interrupted", status: 200, interruptionReason: "upstream_read", terminalEvent: "missing",
        stream: { headersMs: expect.any(Number), firstByteMs: expect.any(Number), lastByteMs: expect.any(Number),
          bytes: 10, elapsedMs: expect.any(Number), remainingMs: expect.any(Number) } }],
      [{ state: "completed", status: 200, retryOfTurn: 1, terminalEvent: "observed" }],
    ]);
  });

  it.each(["host_cancel", "worker_exit"] as const)("records %s if a request is interrupted by the host or worker", async reason => {
    const stop = new AbortController();
    const fetcher = vi.fn<typeof fetch>(async (_input, init) => new Response(new ReadableStream({
      start(controller) {
        init?.signal?.addEventListener("abort", () => controller.error(new Error("fixture cancellation")), { once: true });
      },
    }), { headers: { "content-type": "text/event-stream" } }));
    vi.stubGlobal("fetch", fetcher);
    const settle = vi.fn(async () => {});
    const run = runBuiltinAgentProcess({
      sandbox: oneRequestWorker(false, false, () => { if (reason === "host_cancel") stop.abort(); }),
      model, task: "Review.", tools: [], modelRequestJournal: { begin: async () => settle },
      spawn: { command: ["node", "unused"], cwd: process.cwd(), timeoutMs: 5_000, signal: stop.signal },
    });
    await expect(run).rejects.toThrow(reason === "worker_exit" ? /worker did not settle/u : /aborted/u);
    expect(settle).toHaveBeenCalledWith({ state: "interrupted", status: 200, interruptionReason: reason, terminalEvent: "missing",
      stream: expect.objectContaining({ bytes: 0, headersMs: expect.any(Number) }) });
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
      expect(settle).toHaveBeenCalledWith({ state: "completed", status: 200, terminalEvent: "missing" });
    } else {
      await expect(result).rejects.toThrow("Built-in Pi SDK run failed");
      expect(warning).toHaveBeenCalledWith(expect.stringContaining('"reason":"response_limit"'));
      expect(settle).toHaveBeenCalledWith(expect.objectContaining({ state: "interrupted", interruptionReason: "response_limit" }));
    }
  });
});

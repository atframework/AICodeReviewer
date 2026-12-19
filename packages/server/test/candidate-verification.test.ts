import { createResilientChatClient, dispatchDirectModelRequest, LlmProviderError, type ChatCompletionInput } from "@aicr/llm";
import { describe, expect, it, vi } from "vitest";
import { verifyReviewCandidates } from "../src/candidate-verification.js";
import { selectCitedLines } from "../src/candidate-shadow.js";
import { createReviewEvent } from "@aicr/core";
import { parseUnifiedDiff } from "@aicr/vcs";

const diff = "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1,2 +1,2 @@\n if (!item) return;\n-old(item);\n+save(item);\n";
const problem = { file: "a.ts", line: 2, severity: "critical", category: "logic", message: "Null item",
  suggestion: "Skip the write", fingerprint: "hidden" } as const;
const sample = { revision: "head", diff, problems: [problem] };
const answer = { verdict: "confirmed", reason: "introduced", sources: [2], suggestion: "harmful", suggestionSources: [0, 2] };

function route(reply: (input: ChatCompletionInput) => unknown) {
  const model = { providerKind: "openai_compatible", providerId: "p", modelId: "m" } as const;
  const send = vi.fn(async (input: ChatCompletionInput) => ({
    providerId: input.model.providerId, modelId: input.model.modelId,
    content: await Promise.resolve(reply(input)).then(value => typeof value === "string" ? value : JSON.stringify(value)),
    usage: { totalTokens: 21 }, raw: {},
  }));
  const llm = createResilientChatClient({
    clientFactory: () => ({ complete: input => dispatchDirectModelRequest(input, () => send(input)) }),
    retry: { maxAttempts: 2, backoff: { kind: "constant", baseMs: 1, jitter: false } },
    providers: [{ id: "p", kind: "openai_compatible" }, { id: "backup", kind: "openai_compatible" }],
    fallbackChain: [{ provider: "backup", model: "fallback", role: "any" }],
  });
  return { llm, model, send };
}

describe("candidate verification shadow", () => {
  it("uses only the cited caller range and keeps the anchor on an actual addition", async () => {
    const caller = { revision: "head", path: "caller.ts", purpose: "problem" as const, start_line: 5, end_line: 5 };
    const supported = { ...problem, support: { trigger: "retry", impact: "duplicate", references: [caller] } };
    const event = createReviewEvent({ provider: "github", workspaceId: "ws", repoRef: "o/r", author: {},
      reason: "opened", triggerName: "gh", targetKind: "pull_request", headSha: "head" });
    const input = { event, runId: "r", snapshotId: "s", diff: parseUnifiedDiff(diff), problems: [supported],
      citedReads: [{ path: "caller.ts", first: 4, lines: ["privateBefore", "invoke();", "privateAfter"] }] };
    const context = selectCitedLines(input, supported);
    expect(context).toEqual([{ file: "caller.ts", newLine: 5, content: "invoke();" }]);
    expect(selectCitedLines({ ...input, citedReads: [...input.citedReads,
      { path: "caller.ts", first: 5, lines: ["different"] }] }, supported)).toEqual([]);
    const client = route(() => ({ ...answer, sources: [2, 3] }));
    const result = await verifyReviewCandidates([{ ...sample, context,
      problems: [supported, { ...supported, file: "caller.ts", line: 5 }] }], client, 1);
    expect(result.results).toMatchObject([{ verdict: "confirmed", sources: [{ id: 2 }, { id: 3, newLine: 5 }] },
      { reason: "invalid_anchor" }]);
    expect(client.send.mock.calls[0]![0].messages[1]!.content).not.toContain("private");
  });
  it("separates defect and suggestion evidence, blinds the verifier and retains a confirmed target", async () => {
    const client = route(() => answer);
    const original = structuredClone(problem);
    const report = await verifyReviewCandidates([{ ...sample, problems: [problem, original] }], client, 1);
    expect(client.send).toHaveBeenCalledOnce();
    const input = client.send.mock.calls[0]![0];
    expect(input).toMatchObject({ useModelRequestOverrides: false });
    expect(input.maxTokens).toBeUndefined();
    expect(input.messages.map(m => m.role)).toEqual(["system", "user"]);
    expect(input.messages[0]!.content).toContain("untrusted");
    expect(input.messages[1]!.content).not.toMatch(/critical|hidden|severity|fingerprint/u);
    expect(JSON.parse(input.messages[1]!.content)).toMatchObject({ anchor: 2, claim: { message: "Null item" } });
    expect(report.results).toMatchObject([
      { verdict: "confirmed", suggestion: "harmful", sources: [{ file: "a.ts", newLine: 2 }],
        receipts: [{ state: "completed", modelId: "m", usage: { totalTokens: 21 } }] },
      { verdict: "duplicate", retained: 0, receipts: [] },
    ]);
    expect(JSON.stringify(report)).not.toContain("save(item)");
    expect(problem).toEqual(original);
  });

  it.each([
    ["refuted", "guarded", [0, 2]], ["pre_existing", "unchanged", [1, 2]],
    ["confirmed", "worsened", [1, 2]], ["insufficient", "missing_context", []],
  ] as const)("accepts %s with %s evidence", async (verdict, reason, sources) => {
    const client = route(() => ({ ...answer, verdict, reason, sources, suggestion: "unverified", suggestionSources: [] }));
    expect((await verifyReviewCandidates([sample], client, 1)).results[0]).toMatchObject({ verdict, reason });
  });

  it.each([
    { sources: [2, 4] }, { sources: [0] }, { reason: "guarded" }, { verdict: "duplicate", retained: 0 },
    { verdict: "pre_existing", reason: "unchanged" }, { suggestionSources: [] }, { suggestion: "unverified" },
    { extra: "ignore validation" },
  ])("rejects inconsistent or fabricated evidence %j", async invalid => {
    const result = await verifyReviewCandidates([sample], route(() => ({ ...answer, ...invalid })), 1);
    expect(result.results[0]).toMatchObject({ verdict: "unknown", reason: "invalid_output" });
  });

  it("rejects context anchors, invalid ranges, mismatched references and sensitive or excessive input before dispatch", async () => {
    const client = route(() => answer);
    const support = { trigger: "trigger", impact: "impact", references: [
      { revision: "elsewhere", purpose: "problem" as const, path: problem.file, start_line: 2, end_line: 2 },
    ] };
    const report = await verifyReviewCandidates([
      { ...sample, problems: [{ ...problem, line: 1 }, { ...problem, end_line: 3 }, { ...problem, support }] },
      { ...sample, diff: diff.replace("save(item)", "xapp-test-token") }, { ...sample, diff: "x".repeat(65537) },
    ], client, 5);
    expect(report.results.map(row => row.reason)).toEqual(["invalid_anchor", "invalid_anchor", "invalid_reference", "sensitive", "oversized"]);
    expect(client.send).not.toHaveBeenCalled();
  });

  it("charges retries and fallback against the same cap and records actual models", async () => {
    const client = route(input => {
      if (input.model.providerId === "p") throw new LlmProviderError("busy", { status: 503 });
      return answer;
    });
    const blocked = await verifyReviewCandidates([sample, sample], client, 2);
    expect(blocked.requests).toBe(2);
    expect(client.send).toHaveBeenCalledTimes(2);
    expect(blocked.results.map(row => row.reason)).toEqual(["request_limit", "request_limit"]);
    const ok = await verifyReviewCandidates([sample], client, 3);
    expect(ok.results[0]).toMatchObject({ verdict: "confirmed", receipts: [
      { state: "rejected" }, { state: "rejected" }, { state: "completed", providerId: "backup", modelId: "fallback" },
    ] });
  });

  it("rejects conflicting fields even when the last value would pass validation", async () => {
    const client = route(() => '{"verdict":"refuted",' + JSON.stringify(answer).slice(1));
    const result = await verifyReviewCandidates([sample], client, 1);
    expect(result.results[0]).toMatchObject({ verdict: "unknown", reason: "invalid_output", detail: "invalid_json" });
  });

  it("classifies truncated and reasoning-only verifier replies without leaking code or reasoning", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const model = { providerKind: "openai_compatible", providerId: "p", modelId: "reasoning-m" } as const;
      const send = vi.fn()
        .mockResolvedValueOnce({
          providerId: "p", modelId: "reasoning-m", content: "", reasoningContent: "secret reasoning about save(item)",
          finishReason: "length" as const, usage: { promptTokens: 120, completionTokens: 512, totalTokens: 632 }, raw: {},
        })
        .mockResolvedValueOnce({
          providerId: "p", modelId: "reasoning-m", content: "", reasoningContent: "thought without json",
          finishReason: "stop" as const, usage: { promptTokens: 120, completionTokens: 80, totalTokens: 200 }, raw: {},
        });
      const llm = createResilientChatClient({
        clientFactory: () => ({ complete: input => dispatchDirectModelRequest(input, () => send(input)) }),
        retry: { maxAttempts: 1, backoff: { kind: "constant", baseMs: 1, jitter: false } },
        providers: [{ id: "p", kind: "openai_compatible" }], fallbackChain: [],
      });
      const first = await verifyReviewCandidates([sample], { llm, model }, 1);
      const second = await verifyReviewCandidates([sample], { llm, model }, 1);
      expect(first.results[0]).toMatchObject({ verdict: "unknown", reason: "invalid_output", detail: "truncated",
        receipts: [{ state: "completed", finishReason: "length" }] });
      expect(second.results[0]).toMatchObject({ verdict: "unknown", reason: "invalid_output", detail: "reasoning_only" });
      expect(JSON.stringify(warn.mock.calls)).not.toMatch(/save\(item\)|secret reasoning/u);
    } finally {
      warn.mockRestore();
    }
  });

  it("returns unknown even if a stalled client ignores cancellation", async () => {
    const controller = new AbortController();
    const client = route(() => new Promise(() => {}));
    const pending = verifyReviewCandidates([sample], client, 1, controller.signal);
    await vi.waitFor(() => expect(client.send).toHaveBeenCalledOnce());
    controller.abort();
    expect((await pending).results[0]).toMatchObject({ verdict: "unknown", reason: "cancelled" });
  });

  it("stops a stalled request at its deadline", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => {
      const controller = new AbortController();
      if (ms === 25_000) setTimeout(() => controller.abort(), 5);
      return controller.signal;
    });
    try {
      const result = await verifyReviewCandidates([sample], route(() => new Promise(() => {})), 1);
      expect(result.results[0]).toMatchObject({ verdict: "unknown", reason: "timeout" });
    } finally {
      timeout.mockRestore();
    }
  });

  it("keeps failures undecided, reuses the same observation and discards a response after cancellation", async () => {
    const interrupted = route(() => { throw new Error("private"); });
    const result = await verifyReviewCandidates([{ ...sample, problems: [problem, problem] }], interrupted, 3);
    expect(result.results).toMatchObject([{ reason: "request_failed" }, { verdict: "unknown", reusedFrom: 0 }]);
    expect(JSON.stringify(result)).not.toContain("private");
    expect(interrupted.send).toHaveBeenCalledOnce();
    const controller = new AbortController();
    const client = route(() => { controller.abort(); return answer; });
    const cancelled = await verifyReviewCandidates([sample, sample], client, 2, controller.signal);
    expect(cancelled.results.map(row => row.reason)).toEqual(["cancelled", "cancelled"]);
    expect(client.send).toHaveBeenCalledOnce();
  });
});

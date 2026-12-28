import { describe, expect, it } from "vitest";

import { timelineSummary } from "../src/timeline/event-summary.js";

describe("bounded timeline summaries", () => {
  const summarize = (type: string, data: unknown) => timelineSummary(type, JSON.stringify(data));

  it("keeps file ranges and result counts, omits argument and result bodies", () => {
    const call = { name: "aicr.search_code", toolCallId: "tool-id" };
    const start = summarize("tool.call", { ...call, args: { query: "processNext", pathPrefix: "src/", apiKey: "sensitive" } });
    const end = summarize("tool.completed", { ...call, failed: false, bytes: 114, result: JSON.stringify({
      hits: [{ preview: "sensitive" }, { preview: "secret" }], truncated: true,
    }) });
    expect(start).toEqual({ tool: call.name, callKey: expect.any(String), target: "processNext · src/" });
    expect(end).toEqual({ tool: call.name, callKey: start?.callKey, failed: false, bytes: 114, truncated: true, matches: 2 });
    expect(summarize("tool.call", { name: "bash", args: { command: "git show --password=secret" } })).toEqual({ tool: "bash", target: "git show" });
    expect(summarize("tool.call", { ...call, args: { query: "token=secret" } })?.target).toBeUndefined();
    expect(summarize("tool.completed", { name: "bash", failed: false, result: { exitCode: 2, stderr: "secret" } }))
      .toEqual({ tool: "bash", failed: true, exitCode: 2 });
    expect(summarize("skills.selection_request", { role: "not public" })).toBeUndefined();
    expect(timelineSummary("tool.completed", "legacy event text")).toBeUndefined();
  });

  it("derives estimates separately from receipts and links only trailing tool messages", () => {
    const request = summarize("model.request", { modelRef: "fast", inputTokens: 245, toolTokens: 11, hardLimit: 1000, messages: [
      { role: "system", content: "guard\n[Authorized Skill: aa]\nprivate-guidance" },
      { role: "user", content: "review\n[Project Knowledge]\nprivate-knowledge" },
      { role: "assistant", content: "", toolCalls: [{ id: "id1", name: "aicr.fetch_more_context" }] },
      { role: "tool", toolCallId: "id1", content: "123456" },
    ] });
    expect(request).toMatchObject({ model: "fast", estimate: 245, inputLimit: 1000, parts: {
      files: 2, tools: 11, history: 2, skills: expect.any(Number), knowledge: expect.any(Number), system: 2,
    }, includedCalls: [summarize("tool.completed", { toolCallId: "id1" })?.callKey] });
    expect(JSON.stringify(request)).not.toContain("private");
    expect(summarize("model.dispatched", { contextWindow: 4096 })).toEqual({ window: 4096 });
    expect(summarize("model.response", { content: "private", usage: { inputTokens: 42, usageMissing: true } })).toBeUndefined();
    expect(summarize("context.compaction_committed", { tokensBefore: 5000, tokensAfter: 700, summaryPreview: "private" }))
      .toEqual({ before: 5000, after: 700 });
  });
});

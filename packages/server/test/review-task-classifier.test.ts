import { fileURLToPath } from "node:url";

import { loadSystemPromptTemplate, type ReviewRoutingConfig } from "@aicr/core";
import {
  createOpenAICompatibleChatClient, createResilientChatClient, LlmBudgetExceededError,
  type LlmGatewayChatClient, type ModelSpec,
} from "@aicr/llm";
import { closeStoreDb, createReviewModelRequestStore, createReviewRouteDecisionStore, createStoreDb } from "@aicr/store";
import { parseUnifiedDiff } from "@aicr/vcs";
import { describe, expect, it, vi } from "vitest";

import { buildReviewClassificationInput, classifyReviewTask } from "../src/review-task-classifier.js";
import { createReviewRouteSelector } from "../src/review-route-selection.js";

const model: ModelSpec = { providerKind: "openai_compatible", providerId: "router", modelId: "classifier" };
const docsOnly = '{"tier":"simple","signals":["docs_only"]}';

function change(path: string, from: string, to: string): string {
  return `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-${from}\n+${to}\n`;
}

function clientReturning(content: string, budgetExceeded?: "per_run") {
  const complete = vi.fn<LlmGatewayChatClient["complete"]>().mockResolvedValue({
    providerId: "fallback", modelId: "bounded-classifier", content,
    usage: { promptTokens: 81, completionTokens: 12, totalTokens: 93 },
    estimatedCostUsd: 0.001, retryCount: 0, fallbackCount: 1,
    raw: { internal: "transcript" },
    ...(budgetExceeded ? { budgetExceeded } : {}),
  });
  return { complete };
}

const docsInput = buildReviewClassificationInput(["README.md"], parseUnifiedDiff(change("README.md", "old", "new")))!;

describe("review task classifier", () => {
  it("increases complete coverage while keeping late risky evidence guarded", async () => {
    const paths = Array.from({ length: 24 }, (_, i) => "docs/reference/cli-page-" + i + ".md");
    for (const unsafe of [false, true]) {
      const diff = parseUnifiedDiff(paths.map((path, i) => change(path, "previous text ".repeat(4),
        unsafe && i === 23 ? "DROP TABLE users" : "updated text ".repeat(4))).join(""));
      const small = buildReviewClassificationInput(paths, diff, 3200)!;
      const large = buildReviewClassificationInput(paths, diff)!;
      expect(small.incomplete).toBe(true);
      expect(large.incomplete).toBe(false);
      expect(Buffer.byteLength(large.content)).toBeLessThanOrEqual(6400);
      const client = clientReturning(docsOnly);
      const result = await classifyReviewTask({ input: large, model, systemPrompt: "classify", client, forceComplex: false });
      expect(result.tier).toBe(unsafe ? "complex" : "simple");
      expect(client.complete).toHaveBeenCalledTimes(unsafe ? 0 : 1);
    }
  });
  it("keeps an unsupported P4 replay out of the sample while retaining inline complex evaluation", async () => {
    const db = createStoreDb(":memory:");
    try {
      const store = createReviewRouteDecisionStore(db, "routing-tests");
      const select = createReviewRouteSelector({
        routing: { enabled: true, classifier_model_chain: "classifier", simple_model_chain: "light" },
        defaultChain: "heavy", configurationIdentity: "fixed-config", systemPrompt: "classifier",
        classifier: { llm: clientReturning(docsOnly), model }, store,
      });
      for (const forceComplex of [false, true]) {
        const result = await select({ runId: String(forceComplex), workspaceId: "fixture", sourceIdentity: ["p4", "17"],
          replayable: false, changedPaths: ["README.md"], diff: parseUnifiedDiff(change("README.md", "old", "new")),
          forceComplex, persistDecision: true });
        expect(Boolean(result?.inlineAssessment)).toBe(forceComplex);
        const row = db.sqlite.prepare("SELECT decision_json FROM review_route_decisions WHERE run_id=?").get(String(forceComplex)) as { decision_json: string };
        expect(JSON.parse(row.decision_json).evaluation).toMatchObject({ eligible: forceComplex,
          ...(!forceComplex ? { coverageGap: "unsupported_replay" } : {}), primary: { selected: forceComplex } });
      }
    } finally { await closeStoreDb(db); }
  });
  it("bounds UTF-8 evidence and samples independent files before dropping a long line", () => {
    const paths = ["long.md", "peer.md"];
    const diff = parseUnifiedDiff(change(paths[0]!, "early evidence", "长".repeat(2_000)) + change(paths[1]!, "peer before", "peer after"));
    const input = buildReviewClassificationInput(paths, diff, 3200)!;
    expect(Buffer.byteLength(input.content)).toBeLessThanOrEqual(3_200);
    expect(input).toMatchObject({ incomplete: true, digest: /^[a-f0-9]{64}$/u });
    expect(input.incompleteReasons).toContain("line_limit");
    expect(input.content).not.toContain("incompleteReasons");
    expect(input.content).toContain("peer after");
    expect(input.content).not.toContain("长");
    expect(buildReviewClassificationInput(paths, diff, 3200)?.digest).toBe(input.digest);
  });

  it("enforces the cumulative byte limit with short multibyte and JSON-escaped lines", () => {
    const paths = Array.from({ length: 12 }, (_, index) => `docs/file-${index}.md`);
    const diff = parseUnifiedDiff(paths.map((path, index) =>
      change(path, `旧-${index}-` + "长\"\\".repeat(25), `新-${index}-` + "长\"\\".repeat(25))).join(""));
    const input = buildReviewClassificationInput(paths, diff, 3200)!;
    expect(Buffer.byteLength(input.content)).toBeLessThanOrEqual(3_200);
    expect(input.incomplete).toBe(true);
    expect(input.incompleteReasons).toContain("input_budget");
    expect(input.content).toContain("docs/file-0.md");
    expect(input.content).toContain("docs/file-11.md");
  });

  it("skips empty changes and marks partial hunks, binary changes and missing files incomplete", () => {
    expect(buildReviewClassificationInput([], undefined)).toBeUndefined();
    expect(buildReviewClassificationInput(["README.md"], undefined)?.incompleteReasons).toEqual(["diff_unavailable"]);
    const partial = parseUnifiedDiff(change("README.md", "old", "new").replace("@@ -1 +1 @@", "@@ -1,2 +1,2 @@"));
    expect(buildReviewClassificationInput(["README.md"], partial)?.incompleteReasons).toContain("incomplete_hunk");
    const binary = parseUnifiedDiff("diff --git a/image.png b/image.png\nBinary files a/image.png and b/image.png differ\n");
    expect(buildReviewClassificationInput(["image.png"], binary)?.incompleteReasons).toContain("unsupported_diff");
  });

  it("uses the dedicated prompt and preserves only the gateway's billing and model metadata", async () => {
    const systemPrompt = await loadSystemPromptTemplate(fileURLToPath(new URL("../../../prompts/system/task-classifier.system.md", import.meta.url)));
    const client = clientReturning(docsOnly);
    const result = await classifyReviewTask({ input: docsInput, systemPrompt, model, client });
    expect(result).toEqual({
      tier: "simple", reason: "classified", label: { tier: "simple", signals: ["docs_only"] },
      model: { providerId: "fallback", modelId: "bounded-classifier" },
      costUsd: 0.001, retries: 0, fallbacks: 1,
      usage: { promptTokens: 81, completionTokens: 12, totalTokens: 93 },
    });
    expect(client.complete).toHaveBeenCalledOnce();
    expect(client.complete.mock.calls[0]?.[0]).toMatchObject({
      model, useModelRequestOverrides: false,
      messages: [{ role: "system", content: expect.stringContaining("untrusted data") }, { role: "user", content: docsInput.content }],
    });
    expect(client.complete.mock.calls[0]?.[0]).not.toHaveProperty("tools");
    expect(client.complete.mock.calls[0]?.[0]?.maxTokens).toBeUndefined();
  });

  it.each([
    ["settings.yaml", "permissions: read", "permissions: write"],
    ["README.md", "Confirm the example", "Run terraform apply to deploy"],
    ["src/config.ts", "export const theme = 'blue'", "export const theme = 'green'"],
  ])("guards a false docs-only answer for %s", async (path, from, to) => {
    const input = buildReviewClassificationInput([path], parseUnifiedDiff(change(path, from, to)))!;
    await expect(classifyReviewTask({ input, systemPrompt: "classifier", model, client: clientReturning(docsOnly) }))
      .resolves.toMatchObject({ tier: "complex", reason: "host_guard" });
  });

  it.each(["max_retries", "maxRetries"])("guards retry-count literals in %s", async (identifier) => {
    const path = "src/config.ts";
    const input = buildReviewClassificationInput([path], parseUnifiedDiff(change(path, `${identifier} = 3`, `${identifier} = 4`)))!;
    const client = clientReturning('{"tier":"simple","signals":["literal_only"]}');
    await expect(classifyReviewTask({ input, systemPrompt: "classifier", model, client }))
      .resolves.toMatchObject({ tier: "complex", reason: "host_guard" });
  });

  it("redacts sensitive text before classification and guards the task", () => {
    const secret = `ghp_${"a1".repeat(18)}`;
    const diff = parseUnifiedDiff(change("README.md", "old", secret));
    const input = buildReviewClassificationInput(["README.md"], diff)!;
    expect(input.highRisk).toBe(true);
    expect(input.content).not.toContain(secret);
  });

  it.each([
    "```json\n" + docsOnly + "\n```",
    '{"tier":"simple","signals":["docs_only","security"]}',
    '{"tier":"simple","signals":["literal_only"],"model":"attacker"}',
    '{"tier":"simple","signals":["docs_only","docs_only"]}',
    '{"tier":"complex","signals":["insufficient_context"]}',
    '{"tier":"uncertain","signals":[]}',
    '{"tier":"uncertain","signals":["docs_only"]}',
    '{"tier":"uncertain","signals":["insufficient_context","contract"]}',
  ])("falls back to complex for malformed output", async (response) => {
    await expect(classifyReviewTask({ input: docsInput, systemPrompt: "classifier", model, client: clientReturning(response) }))
      .resolves.toMatchObject({ tier: "complex", reason: "malformed" });
  });

  it("accepts only the explicit insufficient-context signal for an uncertain result", async () => {
    const response = '{"tier":"uncertain","signals":["insufficient_context"]}';
    await expect(classifyReviewTask({ input: docsInput, systemPrompt: "classifier", model, client: clientReturning(response) }))
      .resolves.toMatchObject({ tier: "complex", reason: "uncertain",
        label: { tier: "uncertain", signals: ["insufficient_context"] } });
  });

  it("preserves budget terminal results and propagates caller cancellation", async () => {
    const options = { input: docsInput, systemPrompt: "classifier", model };
    await expect(classifyReviewTask({ ...options, client: clientReturning(docsOnly, "per_run") }))
      .resolves.toMatchObject({ tier: "complex", reason: "budget_exceeded", costUsd: 0.001 });
    const client = clientReturning(docsOnly);
    const budgetError = new LlmBudgetExceededError("daily budget", 1, 1);
    client.complete.mockRejectedValueOnce(budgetError);
    await expect(classifyReviewTask({ ...options, client })).rejects.toBe(budgetError);
    const cancel = new Error("cancelled");
    await expect(classifyReviewTask({ ...options, client, signal: AbortSignal.abort(cancel) })).rejects.toBe(cancel);
    expect(client.complete).toHaveBeenCalledOnce();
  });

  it.each([
    { name: "forced complex", path: "README.md", forceComplex: true, completeDiff: true, reason: "host_guard" },
    { name: "high risk", path: "src/permissions.ts", forceComplex: false, completeDiff: true, reason: "host_guard" },
    { name: "incomplete", path: "README.md", forceComplex: false, completeDiff: false, reason: "incomplete" },
  ])("persists $name as complex with no classifier request and recovers it", async ({ path, forceComplex, completeDiff, reason }) => {
    const db = createStoreDb(":memory:");
    const namespace = "routing-tests";
    const decisions = createReviewRouteDecisionStore(db, namespace);
    const ledger = createReviewModelRequestStore(db, namespace);
    const client = clientReturning(docsOnly);
    const select = (strategyName = "Evidence triage") => createReviewRouteSelector({
      routing: { enabled: true, strategy_name: strategyName, classifier_model_chain: "classifier", simple_model_chain: "light",
        evaluation: { enabled: true, complex_simple_replay_rate: 1 } }, defaultChain: "heavy",
      configurationIdentity: "fixed-config", systemPrompt: "classifier", classifier: { llm: client, model },
      store: decisions, classifierJournal: scope => ledger.journal(scope),
    });
    const input = { runId: "review", workspaceId: "fixture", sourceIdentity: ["base", "head"], changedPaths: [path],
      diff: completeDiff ? parseUnifiedDiff(change(path, "old value", "new value")) : undefined, forceComplex, persistDecision: true };
    try {
      const route = await select()(input);
      expect(route).toMatchObject({ chain: "heavy", strategyName: "Evidence triage", recovered: false, classification: { tier: "complex", reason },
        inlineAssessment: { record: expect.any(Function) } });
      expect(route?.classification).toEqual({ tier: "complex", reason,
        ...(reason === "incomplete" ? { incompleteReasons: ["diff_unavailable"] } : {}) });
      await expect(select("Renamed triage")(input)).resolves.toMatchObject({ recovered: true, strategyName: "Evidence triage" });
      expect(client.complete).not.toHaveBeenCalled();
      expect(await ledger.readRun(input)).toEqual([]);
      const row = db.sqlite.prepare("SELECT decision_json FROM review_route_decisions").get() as { decision_json: string };
      expect(JSON.parse(row.decision_json)).toMatchObject({ strategyName: "Evidence triage", classification: { tier: "complex", reason }, evaluation: {
        classifierTier: null, primary: { selected: true }, complexReplay: { selected: true },
      } });
    } finally {
      await closeStoreDb(db);
    }
  });

  const samplingCases: readonly {
    name: string;
    tier: "simple" | "complex";
    settings?: ReviewRoutingConfig["evaluation"];
    probability: number | null;
    selected?: boolean;
  }[] = [
    { name: "defaults to full sampling", tier: "simple", probability: 1, selected: true },
    { name: "defaults to full sampling", tier: "complex", probability: 1, selected: true },
    { name: "allows a zero sample rate", tier: "simple", settings: { sample_rate: 0 }, probability: 0, selected: false },
    { name: "allows a zero sample rate", tier: "complex", settings: { sample_rate: 0 }, probability: 0, selected: false },
    { name: "honors the simple-tier override", tier: "simple", settings: { sample_rate: 1, simple_shadow_rate: 0 }, probability: 0, selected: false },
    { name: "honors an explicit opt-out", tier: "complex", settings: { enabled: false }, probability: null },
  ];
  it.each(samplingCases)("$tier evaluation $name", async ({ tier, settings, probability, selected }) => {
    const db = createStoreDb(":memory:");
    const store = createReviewRouteDecisionStore(db, "routing-tests");
    const select = createReviewRouteSelector({
      routing: { enabled: true, classifier_model_chain: "classifier", simple_model_chain: "light",
        ...(settings === undefined ? {} : { evaluation: settings }) },
      defaultChain: "heavy", configurationIdentity: "fixed-config", systemPrompt: "classifier",
      classifier: { llm: clientReturning(docsOnly), model }, store,
    });
    const path = "README.md";
    try {
      const result = await select({ runId: "review", workspaceId: "fixture", sourceIdentity: ["base", "head"],
        changedPaths: [path], diff: parseUnifiedDiff(change(path, "old", "new")),
        forceComplex: tier === "complex", persistDecision: true });
      expect(result?.classification.tier).toBe(tier);
      expect(result?.inlineAssessment !== undefined).toBe(tier === "complex" && selected === true);
      const row = db.sqlite.prepare("SELECT decision_json FROM review_route_decisions").get() as { decision_json: string };
      const decision = JSON.parse(row.decision_json);
      if (probability === null) expect(decision).not.toHaveProperty("evaluation");
      else expect(decision.evaluation.primary).toEqual({ probability, selected });
    } finally {
      await closeStoreDb(db);
    }
  });

  it.each(["admission", "gateway"] as const)("retries a persisted %s budget failure under the same configuration", async failure => {
    const database = createStoreDb(":memory:");
    const store = createReviewRouteDecisionStore(database, "routing-tests");
    const client = clientReturning(docsOnly);
    if (failure === "admission") client.complete.mockRejectedValueOnce(new LlmBudgetExceededError("daily budget", 1, 1));
    else client.complete.mockImplementationOnce(clientReturning(docsOnly, "per_run").complete);
    const select = () => createReviewRouteSelector({ routing: { enabled: true, classifier_model_chain: "classifier", simple_model_chain: "light" },
      defaultChain: "heavy", configurationIdentity: "fixed-config", systemPrompt: "classifier", classifier: { llm: client, model }, store });
    const input = { runId: "review", workspaceId: "test", sourceIdentity: ["base", "head"], changedPaths: ["README.md"],
      diff: parseUnifiedDiff(change("README.md", "old", "new")), forceComplex: false, persistDecision: true };
    try {
      await expect(select()(input)).rejects.toBeInstanceOf(LlmBudgetExceededError);
      await expect(select()(input)).resolves.toMatchObject({ chain: "light", recovered: false });
      await expect(select()(input)).resolves.toMatchObject({ chain: "light", recovered: true });
      expect(client.complete).toHaveBeenCalledTimes(2);
    } finally {
      await closeStoreDb(database);
    }
  });

  it("enforces the deadline and caller cancellation when a client ignores abort", async () => {
    vi.useFakeTimers();
    try {
      const client = { complete: vi.fn(() => Promise.withResolvers<never>().promise) };
      const options = { input: docsInput, systemPrompt: "classifier", model, client };
      const pending = classifyReviewTask({ ...options, timeoutMs: 1_000 });
      const completed = expect(pending).resolves.toEqual({ tier: "complex", reason: "timeout" });
      await vi.advanceTimersByTimeAsync(1_000);
      await completed;
      const controller = new AbortController();
      const cancel = new Error("cancel without client cooperation");
      const cancelled = classifyReviewTask({ ...options, signal: controller.signal });
      controller.abort(cancel);
      await expect(cancelled).rejects.toBe(cancel);
      expect(client.complete).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); }
  });

  it("times out and falls back to complex on a provider failure", async () => {
    const client = clientReturning(docsOnly);
    const options = { input: docsInput, systemPrompt: "classifier", model, client };
    client.complete.mockImplementationOnce(({ signal }) => new Promise((_, reject) => {
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    }));
    await expect(classifyReviewTask({ ...options, timeoutMs: 5 })).resolves.toEqual({ tier: "complex", reason: "timeout" });
    client.complete.mockRejectedValueOnce(new Error("provider offline"));
    await expect(classifyReviewTask(options)).resolves.toEqual({ tier: "complex", reason: "classifier_unavailable" });
  });

  it("keeps provider and model request overrides out of both gateway attempts", async () => {
    const requests: Record<string, unknown>[] = [];
    const extraBody = { model: "wrong-model", tools: [{ type: "web_search" }], max_tokens: 999_999 };
    const requestShape = {
      extraParams: { seed: 999 },
      responseFormat: { kind: "json_schema", schema: { type: "string" } },
      reasoningEffort: "high",
      defaultReasoningEffort: "high",
      thinking: { enabled: true, budgetTokens: 2_048 },
      thinkingBudgetTokens: 2_048,
      thinkingLevel: "high",
      toolChoice: "required",
      parallelToolCalls: true,
      seed: 42,
      logitBias: { "42": 1 },
      dropParams: ["max_tokens"],
      allowedOpenaiParams: ["model", "messages"],
    } as const satisfies Partial<ModelSpec>;
    const client = createResilientChatClient({
      clientFactory: () => createOpenAICompatibleChatClient({
        async fetch(_url, init) {
          requests.push(JSON.parse(init?.body ?? "null") as Record<string, unknown>);
          return requests.length === 1
            ? new Response("throttled", { status: 429 })
            : Response.json({ choices: [{ message: { content: docsOnly } }] });
        },
      }),
      providers: [{ id: model.providerId, kind: model.providerKind, extraBody, ...requestShape }],
      fallbackChain: [{ provider: model.providerId, model: "fallback" }],
    });
    const result = await classifyReviewTask({ input: docsInput, systemPrompt: "classifier", model: {
      ...model, extraBody, ...requestShape,
    }, client });
    expect(result).toMatchObject({ tier: "simple", fallbacks: 1 });
    expect(requests).toHaveLength(2);
    expect(requests[0]).toMatchObject({ model: model.modelId });
    expect(requests[1]).toMatchObject({ model: "fallback" });
    for (const request of requests) expect(request).not.toHaveProperty("max_tokens");
    for (const request of requests) {
      for (const field of ["tools", "tool_choice", "parallel_tool_calls", "response_format", "reasoning_effort",
        "thinking", "thinking_budget_tokens", "seed", "logit_bias"]) expect(request).not.toHaveProperty(field);
    }
  });
});

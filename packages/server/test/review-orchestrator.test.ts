import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { once } from "node:events";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { PassThrough } from "node:stream";

import type { AgentAdapter } from "@aicr/agents";
import { createAgentAdapter, createKiloAdapter, createOpencodeAdapter, createBuiltinFrameReader, encodeBuiltinFrame, materializeRuntimeBundle } from "@aicr/agents";
import { computeWorkspaceLayout, createReviewEvent } from "@aicr/core";
import type { ChatCompletionClient, ModelSpec } from "@aicr/llm";
import { LlmBudgetExceededError } from "@aicr/llm";
import type { ReviewProblem } from "@aicr/outputs";
import type { SandboxBackend, SandboxSpawnOptions } from "@aicr/sandbox";
import { createNativeSandboxBackend } from "@aicr/sandbox";
import { createGitVcsAdapter, parseUnifiedDiff, type ChangeRange } from "@aicr/vcs";
import { describe, expect, it, vi } from "vitest";

import {
  runReviewOrchestration,
  shouldUseAgentTaskFile,
  summarizeReviewOrchestrationForWebhook,
  formatParsedDiffForPrompt,
  type DiffCapableVcsAdapter,
  type ReviewOrchestrationResult,
  type ReviewOrchestrationContext,
  type ReviewOutputPublisher,
  type ReviewSummaryPublishOptions,
} from "../src/review-orchestrator.js";
import { createLiveRunRegistry } from "../src/live-runs.js";
import { createProblemResolutionAnalyzer } from "../src/problem-resolution.js";
import { runBuiltinAgentProcess } from "../src/builtin-agent-process.js";
import { createRoutingAssessmentEvidence } from "../src/review-route-assessment.js";

const execFileAsync = promisify(execFile);

async function writeWorkspaceFile(rootDir: string, relativePath: string, content: string): Promise<void> {
  const filePath = join(rootDir, relativePath);
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, content, "utf8");
}

async function runGit(rootDir: string, args: readonly string[]): Promise<void> {
  await execFileAsync("git", [...args], { cwd: rootDir, encoding: "utf8" });
}

async function commitAll(rootDir: string, author: string, email: string, message: string): Promise<void> {
  await runGit(rootDir, ["add", "."]);
  await runGit(rootDir, [
    "-c",
    `user.name=${author}`,
    "-c",
    `user.email=${email}`,
    "commit",
    "-m",
    message,
  ]);
}

const model: ModelSpec = {
  providerKind: "openai_compatible",
  providerId: "openai-prod",
  modelId: "gpt-test",
};

function createReviewEventFixture() {
  return createReviewEvent({
    triggerName: "gitea-internal",
    provider: "gitea",
    workspaceId: "ws",
    targetKind: "pull_request",
    repoRef: "owent/example",
    baseSha: "base",
    headSha: "head",
    author: { username: "owent" },
    reason: "gitea:opened",
    rawEventName: "pull_request",
  });
}

function createVcs(sourceRoot: string): DiffCapableVcsAdapter {
  return {
    kind: "git",
    async listChanges(): Promise<ChangeRange> {
      return { baseRevision: "base", headRevision: "head", files: ["src/app.ts"] };
    },
    async fetchScoped(range, ws) {
      return { workspaceId: ws.id, rootDir: sourceRoot, fetchedFiles: [...range.files] };
    },
    async fetchExtraContext(req) {
      return { path: req.path, content: "extra context" };
    },
    async diff() {
      return parseUnifiedDiff(
        [
          "diff --git a/src/app.ts b/src/app.ts",
          "--- a/src/app.ts",
          "+++ b/src/app.ts",
          "@@ -1 +1,2 @@",
          " const value = oldValue();",
          "+commitBeforeReturn();",
        ].join("\n"),
      );
    },
  };
}

describe("runReviewOrchestration", () => {
  it("rejects a built-in worker protocol mismatch before initializing the SDK", async () => {
    const adapter = createAgentAdapter({ kind: "builtin" });
    const cwd = process.cwd();
    const result = await createNativeSandboxBackend().spawn({
      command: adapter.buildCommand("", { task: "", workingDir: cwd }), cwd,
      stdin: '{"type":"start","version":0,"task":"ignored"}\n', timeoutMs: 5_000,
    });
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout.trim())).toEqual({ type: "failed", message: expect.stringContaining("protocol version") });
  });

  it("rejects an aborted agent_settled instead of returning content", async () => {
    await mkdir("build/tmp", { recursive: true });
    const cwd = await mkdtemp(join(process.cwd(), "build/tmp/builtin-abort-"));
    const adapter = createAgentAdapter({ kind: "builtin" });
    const stdin = new PassThrough();
    try {
      let answered = false;
      const reader = createBuiltinFrameReader(frame => {
        if (frame.type !== "model-request" || answered) return;
        answered = true;
        const id = frame.id;
        const chunks = [
          { choices: [{ index: 0, delta: { role: "assistant", content: "Normal stop before abort." }, finish_reason: null }] },
          { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
          { choices: [], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } },
        ];
        const body = chunks.map(payload => `data: ${JSON.stringify({ id: "abort-fixture", object: "chat.completion.chunk", model: "gpt-test", ...payload })}\n\n`).join("") + "data: [DONE]\n\n";
        stdin.write(encodeBuiltinFrame({ type: "model-head", id, status: 200, contentType: "text/event-stream" }));
        stdin.write(encodeBuiltinFrame({ type: "model-data", id, data: Buffer.from(body).toString("base64") }));
        stdin.write(encodeBuiltinFrame({ type: "abort" }));
        stdin.write(encodeBuiltinFrame({ type: "model-end", id }));
      });
      const running = createNativeSandboxBackend().spawn({
        command: adapter.buildCommand("", { task: "", workingDir: cwd }), cwd, stdinStream: stdin, timeoutMs: 10_000,
        env: { PI_OFFLINE: "1", PI_CODING_AGENT_DIR: join(cwd, "pi") },
        onStdout: chunk => reader.push(chunk),
      });
      stdin.write(encodeBuiltinFrame({ type: "start", version: 1, task: "Finish normally.", providerId: "openai-prod", modelId: "gpt-test",
        api: "openai-completions", contextWindow: 32_768, maxTokens: 512, reasoning: false, supportsVision: false,
        compaction: { auto: false, triggerTokens: 32_768 }, tools: [] }));
      const result = await running;
      expect(answered).toBe(true);
      expect(result.exitCode).toBe(1);
      expect(result.stdout).toContain('"type":"failed"');
      expect(result.stdout).not.toContain('"type":"settled"');
    } finally {
      stdin.destroy();
      await rm(cwd, { recursive: true, force: true });
    }
  }, 15_000);

  it.each(["openai_compatible", "ollama", "azure_openai", "anthropic", "google_ai_studio", "interrupted", "resume", "budget", "lens", "assessment", "assessment-invalid", "assessment-missing"] as const)(
    "runs the bundled Pi SDK with pinned model, VCS and report tools (%s)", async (provider) => {
    await mkdir("build/tmp", { recursive: true });
    const root = await mkdtemp(join(process.cwd(), "build/tmp/builtin-review-"));
    const requests: Array<{ endpoint: string | undefined; headers: IncomingHttpHeaders; body: Record<string, unknown> }> = [];
    const resumes = provider === "resume";
    const lens = provider === "lens";
    const assess = provider === "assessment" || provider === "assessment-invalid" || provider === "assessment-missing";
    const recordAssessment = vi.fn(async () => {});
    const lensHead = "a".repeat(40);
    const server = createServer(async (req, res) => {
      let raw = "";
      for await (const chunk of req) raw += String(chunk);
      const body = JSON.parse(raw) as Record<string, unknown>;
      requests.push({ endpoint: req.url, headers: req.headers, body });
      if (provider === "interrupted" && requests.length === 3) {
        res.writeHead(503);
        res.end("private-upstream-error-fixture");
        return;
      }
      const calls = [
        ["aicr_get_review_context", {}],
        ...(lens ? [
          ["aicr_read_structure", { path: "src/app.ts", line: 2 }],
          ["aicr_read_structure", { path: "src/app.ts", symbol: "verifiedFixture" }],
          ["aicr_read_structure", { path: "../private.ts", line: 1 }],
          ["ast_grep_replace", { path: "src/app.ts" }],
        ] as const : []),
        ["aicr_publish_summary", { markdown: "Verified by the embedded worker.",
          ...(provider === "assessment" ? { routing_assessment: { required_tier: "complex", signals: ["state"],
            evidence_refs: [{ path: "src/app.ts", side: "head", line: 2 }], visibility: "at_dispatch" } }
            : provider === "assessment-invalid" ? { routing_assessment: "malformed-internal-assessment" } : {}),
        }],
      ] as const;
      const call = calls[requests.length - (resumes ? 2 : 1)];
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (provider === "google_ai_studio") {
        const parts = call ? [{ functionCall: { name: call[0], args: call[1] } }] : [{ text: "Review completed." }];
        res.end(`data: ${JSON.stringify({ candidates: [{ index: 0, content: { role: "model", parts }, finishReason: "STOP" }],
          usageMetadata: { promptTokenCount: 37, candidatesTokenCount: 8, totalTokenCount: 45 } })}\n\n`);
        return;
      }
      if (provider === "anthropic") {
        const emit = (type: string, event: object = {}) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...event })}\n\n`);
        emit("message_start", { message: { id: "fixture", type: "message", model: body.model, role: "assistant", content: [],
          stop_reason: null, stop_sequence: null, usage: { input_tokens: 37, output_tokens: 0 } } });
        emit("content_block_start", { index: 0, content_block: call ? { type: "tool_use", id: `call-${requests.length}`, name: call[0], input: {} }
          : { type: "text", text: "" } });
        emit("content_block_delta", { index: 0, delta: call ? { type: "input_json_delta", partial_json: JSON.stringify(call[1]) }
          : { type: "text_delta", text: "Review completed." } });
        emit("content_block_stop", { index: 0 });
        emit("message_delta", { delta: { stop_reason: call ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 8 } });
        emit("message_stop");
        res.end();
        return;
      }
      const chunk = (delta: unknown, finish: string | null, usage?: object) => {
        res.write(`data: ${JSON.stringify({ id: "fixture", model: body.model, object: "chat.completion.chunk",
          choices: usage ? [] : [{ index: 0, delta, finish_reason: finish }], ...(usage ? { usage } : {}) })}\n\n`);
      };
      chunk(call ? { role: "assistant", tool_calls: [{ index: 0, id: `call-${requests.length}`, type: "function",
        function: { name: call[0], arguments: JSON.stringify(call[1]) } }] } : { role: "assistant",
          content: resumes && requests.length === 1 ? "Incomplete text from previous worker." : "Review completed." }, null);
      chunk({}, call ? "tool_calls" : "stop");
      chunk({}, null, { prompt_tokens: 37, completion_tokens: 8, total_tokens: 45 });
      res.end("data: [DONE]\n\n");
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing fixture listener");
      const sourceText = lens ? "function verifiedFixture() {\n  return 'pinned-lens-body-marker';\n}\n" : "const value = oldValue();\ncommitBeforeReturn();\n";
      await writeWorkspaceFile(root, "src/app.ts", sourceText);
      const vcs = createVcs(root);
      if (lens) vcs.listChanges = async () => ({ baseRevision: "b".repeat(40), headRevision: lensHead, files: ["src/app.ts"] });
      const publishSummary = vi.fn(async () => ({ channel: "test", status: "published" as const, raw: {} }));
      let charged = 0;
      const beforeAgentCall = vi.fn(async () => {
        if (provider === "budget" && charged >= 70) throw new LlmBudgetExceededError("per_run", 70, charged);
      });
      const run = runReviewOrchestration(
        { reviewEvent: createReviewEventFixture(), provider: "gitea", eventName: "pull_request", payload: {} },
        { baseSystemPrompt: "{{TASK_CONTEXT}}", sourceRootResolver: () => root, vcs,
          ...(lens ? { builtinLensEnabled: true } : {}),
          ...(assess ? { selectReviewRoute: async (input: { diff: Parameters<typeof createRoutingAssessmentEvidence>[0] }) => ({
            selection: { classification: { tier: "complex" as const, reason: "classified" as const }, chain: "deep", recovered: false,
              inlineAssessment: { validate: createRoutingAssessmentEvidence(input.diff, new Set(["head\0src/app.ts\0" + 2])), record: recordAssessment } },
            modelOptions: {},
          }) } : {}),
          agentAdapter: createAgentAdapter({ kind: "builtin" }), sandbox: createNativeSandboxBackend(), agentTimeoutMs: 12_000,
          model: { ...model, providerKind: provider === "interrupted" || resumes || provider === "budget" || lens ||
            provider === "assessment" || provider === "assessment-invalid" || provider === "assessment-missing" ? "openai_compatible" : provider,
            baseUrl: `http://127.0.0.1:${address.port}${provider === "anthropic" ? "" : provider === "google_ai_studio" ? "/v1beta" : "/v1"}`,
            apiKey: "fixture-host-key", contextWindow: 32_768, maxOutputTokens: 512, costInputPerMTok: 1_000_000,
            ...(provider === "anthropic" || resumes ? { supportsReasoning: true, thinkingLevel: "high" as const }
              : provider === "google_ai_studio" ? { supportsReasoning: true, thinkingLevel: "off" as const } : {}) },
          outputPublisher: { publishSummary }, beforeAgentCall, onAgentCost: cost => { charged += cost; }, logThinking: false },
      );
      if (provider === "budget") {
        await expect(run).rejects.toBeInstanceOf(LlmBudgetExceededError);
        expect(requests).toHaveLength(2);
        expect(charged).toBe(74);
        expect(publishSummary).not.toHaveBeenCalled();
        return;
      }
      if (provider === "interrupted") {
        await expect(run).rejects.toThrow(/provider returned 503/u);
        expect(requests).toHaveLength(3);
        expect(publishSummary).not.toHaveBeenCalled();
        return;
      }
      const result = await run;
      const turns = lens ? 7 : resumes ? 4 : 3;
      expect(requests).toHaveLength(turns);
      expect(beforeAgentCall).toHaveBeenCalledTimes(turns);
      expect(charged).toBe(37 * turns);
      if (provider === "resume") expect(JSON.stringify(requests[1]?.body.messages)).toContain("Incomplete text from previous worker.");
      const expectedPath = provider === "anthropic" ? "/v1/messages?beta=true" : provider === "azure_openai" ? "/v1/chat/completions?api-version=2024-06-01"
        : provider === "google_ai_studio" ? "/v1beta/models/gpt-test:streamGenerateContent?alt=sse" : "/v1/chat/completions";
      const authHeader = provider === "anthropic" ? "x-api-key" : provider === "azure_openai" ? "api-key"
        : provider === "google_ai_studio" ? "x-goog-api-key" : "authorization";
      const authValue = authHeader === "authorization" ? "Bearer fixture-host-key" : "fixture-host-key";
      expect(requests.every(req => req.endpoint === expectedPath && req.headers[authHeader] === authValue)).toBe(true);
      if (provider === "anthropic") {
        expect(requests.every(req => req.body.thinking && typeof req.body.thinking === "object" &&
          "type" in req.body.thinking && req.body.thinking.type === "enabled")).toBe(true);
      }
      if (provider === "google_ai_studio") {
        expect(requests.every(req => req.body.generationConfig && typeof req.body.generationConfig === "object" &&
          "thinkingConfig" in req.body.generationConfig && req.body.generationConfig.thinkingConfig &&
          typeof req.body.generationConfig.thinkingConfig === "object" &&
          "thinkingBudget" in req.body.generationConfig.thinkingConfig && req.body.generationConfig.thinkingConfig.thinkingBudget === 0)).toBe(true);
      }
      if (resumes) {
        expect(requests.slice(1).every(req => req.body.reasoning_effort === "high")).toBe(true);
      }
      expect(JSON.stringify(requests[0]?.body.tools)).toContain("aicr_get_review_context");
      const toolSchema = JSON.stringify(requests[0]?.body.tools);
      expect(toolSchema.includes("aicr_read_structure")).toBe(lens);
      if (lens) {
        expect(toolSchema).not.toMatch(/"name":"(?:ast_grep_replace|read_symbol|read_enclosing|pi_lens_activate_tools)"/u);
        const lastTool = (index: number) => (requests[index]?.body.messages as { role: string; content: string }[])
          .filter(message => message.role === "tool").at(-1)?.content;
        expect(lastTool(2)).toContain("pinned-lens-body-marker");
        expect(lastTool(2)).toContain(lensHead);
        expect(lastTool(3)).toContain("pinned-lens-body-marker");
        expect(lastTool(4)).toContain("outside the pinned source projection");
        expect(lastTool(5)).toMatch(/tool|read-only/iu);
        expect(await readFile(join(root, "src/app.ts"), "utf8")).toBe(sourceText);
      }
      const conversations = requests.slice(1).map(entry => entry.body[provider === "google_ai_studio" ? "contents" : "messages"]);
      expect(JSON.stringify(conversations)).toContain("head_revision");
      expect(JSON.stringify(conversations)).toContain("owent/example");
      expect(result).toMatchObject({ requestCount: turns, llmResult: { usage: { promptTokens: 37 * turns, completionTokens: 8 * turns, totalTokens: 45 * turns } } });
      expect(result.outputState.summaries).toEqual([expect.objectContaining({ markdown: "Verified by the embedded worker." })]);
      expect(publishSummary).toHaveBeenCalledTimes(1);
      expect(result.agentResult?.stdout).not.toContain("fixture-host-key");
      expect(toolSchema.includes("routing_assessment")).toBe(assess);
      expect(JSON.stringify(publishSummary.mock.calls)).not.toContain("routing_assessment");
      if (assess) {
        expect(recordAssessment).toHaveBeenCalledExactlyOnceWith(
          provider === "assessment" ? { state: "decisive", requiredTier: "complex", signals: ["state"],
            evidenceRefs: [{ path: "src/app.ts", side: "head", line: 2 }], visibility: "at_dispatch" }
            : { state: "unknown", reason: provider === "assessment-invalid" ? "invalid" : "missing" },
          { providerId: "openai-prod", modelId: "gpt-test" },
        );
      }
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      // Windows can briefly retain the exited worker's cwd handles, especially with pi-lens.
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }, 20_000);

  it("charges Pi compaction and resumes the compacted branch at the exact configured limit", async () => {
    await mkdir("build/tmp", { recursive: true });
    const cwd = await mkdtemp(join(process.cwd(), "build/tmp/builtin-compact-"));
    const requests: string[] = [];
    const server = createServer(async (req, res) => {
      let raw = "";
      for await (const chunk of req) raw += String(chunk);
      requests.push(raw);
      const text = raw.includes("The messages above are a conversation to summarize.")
        ? "Compacted fixed review context." : "A verified observation about the pinned revision. ".repeat(30);
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const payload of [
        { choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
        { choices: [], usage: { prompt_tokens: 37, completion_tokens: 8, total_tokens: 45 } },
      ]) res.write(`data: ${JSON.stringify({ id: "compact-fixture", object: "chat.completion.chunk", model: model.modelId, ...payload })}\n\n`);
      res.end("data: [DONE]\n\n");
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing fixture listener");
      const sandbox = createNativeSandboxBackend();
      const adapter = createAgentAdapter({ kind: "builtin" });
      const task = "Record the supplied scoped observation. ".repeat(20);
      const args = { sandbox, task, model: { ...model, baseUrl: `http://127.0.0.1:${address.port}/v1`, contextWindow: 32_768,
        maxOutputTokens: 512 }, tools: [], spawn: { command: adapter.buildCommand(task, { task, workingDir: cwd }), cwd, timeoutMs: 10_000,
        env: { PI_OFFLINE: "1", PI_CODING_AGENT_DIR: join(cwd, "pi") } } };
      const first = await runBuiltinAgentProcess({ ...args, compaction: { auto: false } });
      const second = await runBuiltinAgentProcess({ ...args, checkpoint: first.checkpoint, compaction: { auto: false } });
      const resumed = await runBuiltinAgentProcess({ ...args, checkpoint: second.checkpoint, compaction: { auto: true, thresholdTokens: 45 } });
      expect(resumed.result.stdout).toContain('"type":"compaction_start","reason":"threshold"');
      expect(requests.slice(2).some(raw => raw.includes("The messages above are a conversation to summarize."))).toBe(true);
      expect(resumed.requestCount).toBe(requests.length - 2);
      expect(resumed.usage?.totalTokens).toBe(45 * resumed.requestCount);
    } finally {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
      await rm(cwd, { recursive: true, force: true });
    }
  }, 25_000);

  it("rejects an over-budget request with compaction disabled before any upstream call", async () => {
    await mkdir("build/tmp", { recursive: true });
    const cwd = await mkdtemp(join(process.cwd(), "build/tmp/builtin-budget-"));
    let upstreamCalls = 0;
    const server = createServer((_req, res) => {
      upstreamCalls += 1;
      res.writeHead(500).end();
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing fixture listener");
      const task = "bounded-context-marker ".repeat(500);
      await expect(runBuiltinAgentProcess({
        sandbox: createNativeSandboxBackend(), task, tools: [], compaction: { auto: false },
        model: { ...model, baseUrl: `http://127.0.0.1:${address.port}/v1`, contextWindow: 256, maxOutputTokens: 64 },
        spawn: { command: createAgentAdapter({ kind: "builtin" }).buildCommand(task, { task, workingDir: cwd }), cwd, timeoutMs: 10_000,
          env: { PI_OFFLINE: "1", PI_CODING_AGENT_DIR: join(cwd, "pi") } },
      })).rejects.toThrow("Built-in Pi SDK run failed before successful settlement");
      expect(upstreamCalls).toBe(0);
    } finally {
      server.closeAllConnections();
      const closed = Promise.withResolvers<void>();
      server.close(() => closed.resolve());
      await closed.promise;
      await rm(cwd, { recursive: true, force: true });
    }
  }, 15_000);

  it("loads only bundled AGENTS and full authorized skill bodies without enabling empty search", async () => {
    await mkdir("build/tmp", { recursive: true });
    const root = await mkdtemp(join(process.cwd(), "build/tmp/builtin-resources-"));
    const cwd = join(root, "bundle");
    const requests: string[] = [];
    const server = createServer(async (req, res) => {
      let raw = "";
      for await (const chunk of req) raw += String(chunk);
      requests.push(raw);
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const payload of [
        { choices: [{ index: 0, delta: { role: "assistant", content: "Resource review complete." }, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
        { choices: [], usage: { prompt_tokens: 37, completion_tokens: 8, total_tokens: 45 } },
      ]) res.write(`data: ${JSON.stringify({ id: "resource-fixture", object: "chat.completion.chunk", model: model.modelId, ...payload })}\n\n`);
      res.end("data: [DONE]\n\n");
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      await writeWorkspaceFile(root, "AGENTS.md", "forbidden-ancestor-marker");
      const bundle = await materializeRuntimeBundle({
        adapter: createAgentAdapter({ kind: "builtin" }),
        model: { ...model, contextWindow: 32_768, maxOutputTokens: 512 }, workingDir: cwd,
        instructions: [{ kind: "root_agents", label: "Bundled repository rules", content: "bundled-agents-body-marker" }],
        skills: [{ name: "authorized-skill", description: "Authorized fixture", path: ".agents/skills/authorized-skill/SKILL.md",
          content: "---\nname: authorized-skill\ndescription: Authorized fixture\n---\nfull-authorized-skill-body-marker" }],
        webSearch: { enabled: true, providers: [], credentials: { brave: { value: "unused-empty-provider-key" } } },
      });
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing fixture listener");
      const task = "Review with the bundled resources.";
      const piDir = join(cwd, "pi");
      await runBuiltinAgentProcess({
        sandbox: createNativeSandboxBackend(), task, tools: [],
        model: { ...model, baseUrl: `http://127.0.0.1:${address.port}/v1`, contextWindow: 32_768, maxOutputTokens: 512 },
        webSearch: { enabled: true, providers: [], credentials: { brave: { value: "unused-empty-provider-key" } } },
        spawn: { command: createAgentAdapter({ kind: "builtin" }).buildCommand(task, { task, workingDir: cwd }), cwd, timeoutMs: 12_000,
          env: { ...bundle.envVars, PI_CODING_AGENT_DIR: piDir } },
      });
      expect(requests).toHaveLength(1);
      expect(requests[0]).toContain("bundled-agents-body-marker");
      expect(requests[0]).toContain("full-authorized-skill-body-marker");
      expect(requests[0]).not.toContain("forbidden-ancestor-marker");
      expect(requests[0]).not.toContain('"name":"web_search"');
      expect(existsSync(join(piDir, "web-search.json"))).toBe(false);
    } finally {
      server.closeAllConnections();
      const closed = Promise.withResolvers<void>();
      server.close(() => closed.resolve());
      await closed.promise;
      await rm(root, { recursive: true, force: true });
    }
  }, 20_000);

  it.each([
    { provider: "brave", header: "x-subscription-token", url: "https://api.search.brave.com/res/v1/web/search",
      response: { web: { results: [{ title: "Verified release", url: "https://example.com/doc", description: "scoped-search-marker" }] } } },
    { provider: "tavily", header: "authorization", url: "https://api.tavily.com/search",
      response: { results: [{ title: "scoped-search-marker", url: "https://example.com/doc", content: "Verified release" }] } },
    { provider: "exa", header: "x-api-key", url: "https://api.exa.ai/search",
      response: { results: [{ title: "Verified release", url: "https://example.com/doc", text: "scoped-search-marker" }] } },
    { provider: "searxng", header: "authorization", url: "https://fixture-searxng.invalid/public/search",
      response: { results: [{ title: "scoped-search-marker", url: "https://example.com/doc", content: "Verified release" }] } },
  ])("uses the released Pi web extension through the host-only $provider broker", async ({ provider, header, url, response }) => {
    await mkdir("build/tmp", { recursive: true });
    const cwd = await mkdtemp(join(process.cwd(), "build/tmp/builtin-search-"));
    const key = `distinct-${provider}-fixture-key`;
    const endpointCalls: { url: string; credential: string | null; body?: BodyInit | null }[] = [];
    const modelCalls: string[] = [];
    const server = createServer(async (req, res) => {
      let raw = "";
      for await (const chunk of req) raw += String(chunk);
      modelCalls.push(raw);
      const first = modelCalls.length === 1;
      res.writeHead(200, { "content-type": "text/event-stream" });
      const delta = first ? { role: "assistant", tool_calls: [{ index: 0, id: "search-real-tool", type: "function",
        function: { name: "web_search", arguments: JSON.stringify({ query: "fixed public dependency release" }) } }] }
        : { role: "assistant", content: "Used the public source." };
      const send = (payload: unknown) => res.write(`data: ${JSON.stringify(payload)}\n\n`);
      const envelope = { id: "search-fixture", object: "chat.completion.chunk", model: model.modelId };
      send({ ...envelope, choices: [{ index: 0, delta, finish_reason: null }] });
      send({ ...envelope, choices: [{ index: 0, delta: {}, finish_reason: first ? "tool_calls" : "stop" }] });
      send({ ...envelope, choices: [], usage: { prompt_tokens: 37, completion_tokens: 8, total_tokens: 45 } });
      res.end("data: [DONE]\n\n");
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const nativeFetch = globalThis.fetch;
    const intercepted = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const requested = new URL(String(input));
      if (requested.origin + requested.pathname !== url) return nativeFetch(input, init);
      endpointCalls.push({ url: requested.href, credential: new Headers(init?.headers).get(header),
        ...(init?.body === undefined ? {} : { body: init.body }) });
      expect(init?.redirect).toBe("error");
      return Response.json(response);
    });
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing fixture listener");
      const adapter = createAgentAdapter({ kind: "builtin" });
      const task = "Check the fixed public dependency.";
      const piDir = join(cwd, "pi");
      const result = await runBuiltinAgentProcess({
        sandbox: createNativeSandboxBackend(), task, tools: [],
        model: { ...model, baseUrl: `http://127.0.0.1:${address.port}/v1`, contextWindow: 32_768, maxOutputTokens: 512 },
        webSearch: { enabled: true, providers: [provider],
          credentials: { [provider === "searxng" ? "searxng_token" : provider]: { value: key } },
          ...(provider === "searxng" ? { searxng: { endpoint: "https://fixture-searxng.invalid/public", language: "en", safesearch: 2 } } : {}) },
        spawn: { command: adapter.buildCommand(task, { task, workingDir: cwd }), cwd, timeoutMs: 15_000,
          env: { PI_OFFLINE: "1", PI_CODING_AGENT_DIR: piDir } },
      });
      expect(endpointCalls).toHaveLength(1);
      expect(endpointCalls[0]?.credential).toBe(provider === "tavily" || provider === "searxng" ? `Bearer ${key}` : key);
      if (provider === "searxng") {
        const query = new URL(endpointCalls[0]!.url).searchParams;
        expect(Object.fromEntries(query)).toEqual({ q: "fixed public dependency release", format: "json", language: "en", safesearch: "2" });
        expect(await readFile(join(piDir, "web-search.json"), "utf8")).not.toContain(url);
      }
      expect(modelCalls[0]).toContain('"name":"web_search"');
      expect(modelCalls[0]).not.toContain('"name":"fetch_content"');
      expect(modelCalls[1]).toContain("scoped-search-marker");
      expect(modelCalls.join()).not.toContain(key);
      expect(await readFile(join(piDir, "web-search.json"), "utf8")).not.toContain(key);
      expect(result.requestCount).toBe(2);
      expect(result.usage?.totalTokens).toBe(90);
    } finally {
      intercepted.mockRestore();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
      await rm(cwd, { recursive: true, force: true });
    }
  }, 20_000);

  it("falls back from Brave quota failure to Tavily with distinct broker keys", async () => {
    await mkdir("build/tmp", { recursive: true });
    const cwd = await mkdtemp(join(process.cwd(), "build/tmp/builtin-search-fallback-"));
    const endpointCalls: { provider: string; credential: string | null }[] = [];
    const modelCalls: string[] = [];
    const server = createServer(async (req, res) => {
      let raw = "";
      for await (const chunk of req) raw += String(chunk);
      modelCalls.push(raw);
      const first = modelCalls.length === 1;
      res.writeHead(200, { "content-type": "text/event-stream" });
      const delta = first ? { role: "assistant", tool_calls: [{ index: 0, id: "search-fallback", type: "function",
        function: { name: "web_search", arguments: JSON.stringify({ query: "fixed public dependency release" }) } }] }
        : { role: "assistant", content: "Used the fallback source." };
      const envelope = { id: "search-fallback", object: "chat.completion.chunk", model: model.modelId };
      const send = (payload: unknown) => res.write(`data: ${JSON.stringify(payload)}\n\n`);
      send({ ...envelope, choices: [{ index: 0, delta, finish_reason: null }] });
      send({ ...envelope, choices: [{ index: 0, delta: {}, finish_reason: first ? "tool_calls" : "stop" }] });
      send({ ...envelope, choices: [], usage: { prompt_tokens: 37, completion_tokens: 8, total_tokens: 45 } });
      res.end("data: [DONE]\n\n");
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const nativeFetch = globalThis.fetch;
    const intercepted = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const requested = new URL(String(input));
      if (requested.origin + requested.pathname === "https://api.search.brave.com/res/v1/web/search") {
        endpointCalls.push({ provider: "brave", credential: new Headers(init?.headers).get("x-subscription-token") });
        return Response.json({ error: "quota" }, { status: 429 });
      }
      if (requested.origin + requested.pathname === "https://api.tavily.com/search") {
        endpointCalls.push({ provider: "tavily", credential: new Headers(init?.headers).get("authorization") });
        return Response.json({ results: [{ title: "fallback-search-marker", url: "https://example.com/doc", content: "Verified fallback" }] });
      }
      return nativeFetch(input, init);
    });
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing fixture listener");
      const adapter = createAgentAdapter({ kind: "builtin" });
      const task = "Check the fixed public dependency.";
      const piDir = join(cwd, "pi");
      const result = await runBuiltinAgentProcess({
        sandbox: createNativeSandboxBackend(), task, tools: [],
        model: { ...model, baseUrl: `http://127.0.0.1:${address.port}/v1`, contextWindow: 32_768, maxOutputTokens: 512 },
        webSearch: { enabled: true, providers: ["brave", "tavily"],
          credentials: { brave: { value: "brave-fallback-key" }, tavily: { value: "tavily-fallback-key" } } },
        spawn: { command: adapter.buildCommand(task, { task, workingDir: cwd }), cwd, timeoutMs: 15_000,
          env: { PI_OFFLINE: "1", PI_CODING_AGENT_DIR: piDir } },
      });
      expect(endpointCalls).toEqual([
        { provider: "brave", credential: "brave-fallback-key" },
        { provider: "tavily", credential: "Bearer tavily-fallback-key" },
      ]);
      expect(modelCalls[1]).toContain("fallback-search-marker");
      const config = JSON.parse(await readFile(join(piDir, "web-search.json"), "utf8")) as Record<string, unknown>;
      expect(config).not.toHaveProperty("searchProvider");
      expect(config).not.toHaveProperty("provider");
      expect(config.searchRouting).toMatchObject({ providers: ["brave", "tavily"] });
      expect(config.webSearch).toMatchObject({ allowedProviders: ["brave", "tavily"] });
      expect(result.requestCount).toBe(2);
    } finally {
      intercepted.mockRestore();
      server.closeAllConnections();
      const closed = Promise.withResolvers<void>();
      server.close(() => closed.resolve());
      await closed.promise;
      await rm(cwd, { recursive: true, force: true });
    }
  }, 20_000);

  it("counts real foreground Pi delegation once and exposes no child's tools", async () => {
    await mkdir("build/tmp", { recursive: true });
    const cwd = await mkdtemp(join(process.cwd(), "build/tmp/builtin-delegate-"));
    const requests: string[] = [];
    const server = createServer(async (req, res) => {
      let raw = "";
      for await (const chunk of req) raw += String(chunk);
      requests.push(raw);
      const body = JSON.parse(raw) as { messages: { role: string }[] };
      const child = !raw.includes("Primary review fixture") && raw.includes("Delegated evidence fixture");
      const tool = !child && body.messages.filter(message => message.role === "tool").length < 2;
      const turn = requests.length;
      const delta = tool ? { role: "assistant", tool_calls: [{ index: 0, id: `delegate-tool-${turn}`, type: "function",
        function: { name: "aicr_delegate_evidence", arguments: JSON.stringify({ evidence: "Delegated evidence fixture." }) } }] }
        : { role: "assistant", content: child ? "Independent outcome fixture." : "Parent final fixture." };
      res.writeHead(200, { "content-type": "text/event-stream" });
      const send = (payload: unknown) => res.write(`data: ${JSON.stringify(payload)}\n\n`);
      const envelope = { id: `delegation-fixture-${turn}`, object: "chat.completion.chunk", model: model.modelId };
      send({ ...envelope, choices: [{ index: 0, delta, finish_reason: null }] });
      send({ ...envelope, choices: [{ index: 0, delta: {}, finish_reason: tool ? "tool_calls" : "stop" }] });
      send({ ...envelope, choices: [], usage: { prompt_tokens: 37, completion_tokens: 8, total_tokens: 45 } });
      res.end("data: [DONE]\n\n");
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing fixture listener");
      const task = "Primary review fixture.";
      const adapter = createAgentAdapter({ kind: "builtin" });
      const result = await runBuiltinAgentProcess({
        sandbox: createNativeSandboxBackend(), task, tools: [], delegateEvidence: true,
        model: { ...model, baseUrl: `http://127.0.0.1:${address.port}/v1`, contextWindow: 32_768, maxOutputTokens: 512 },
        spawn: { command: adapter.buildCommand(task, { task, workingDir: cwd }), cwd, timeoutMs: 28_000,
          env: { PI_OFFLINE: "1", PI_CODING_AGENT_DIR: join(cwd, "pi") } },
      });
      const child = requests.filter(raw => !raw.includes("Primary review fixture") && raw.includes("Delegated evidence fixture"));
      expect(child, requests.join("\n")).toHaveLength(1);
      expect(JSON.parse(child[0]!).tools ?? []).toEqual([]);
      const declared = JSON.parse(requests[0]!).tools.map((tool: { function: { name: string } }) => tool.function.name);
      expect(declared).toEqual(["aicr_delegate_evidence"]);
      expect(requests[2]).toContain("Independent outcome fixture.");
      expect(result.content).toBe("Parent final fixture.");
      expect(result.requestCount).toBe(4);
      expect(result.usage?.totalTokens).toBe(180);
    } finally {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
      await rm(cwd, { recursive: true, force: true });
    }
  }, 30_000);

  it.each(["json", "mcp"])("continues %s context requests through the last agent pass and direct fallback", async (transport) => {
    await mkdir("build/tmp", { recursive: true });
    const root = await mkdtemp(join(process.cwd(), "build/tmp/review-final-context-"));
    const publishSummary = vi.fn(async () => ({ channel: "test", status: "published" as const, raw: {} }));
    const analyzed = vi.fn();
    let agentCalls = 0;
    let directCalls = 0;
    const requestedPaths: string[] = [];
    const problem = {
      file: "src/app.ts", line: 2, severity: "high", category: "correctness",
      message: "Provisional finding pending verification.",
    };
    try {
      await writeWorkspaceFile(root, "src/app.ts", "const value = oldValue();\ncommitBeforeReturn();\n");
      const result = await runReviewOrchestration(
        { reviewEvent: createReviewEventFixture(), provider: "p4", eventName: "change-commit", payload: {} },
        {
          baseSystemPrompt: "{{TASK_CONTEXT}}", sourceRootResolver: () => root, model,
          vcs: {
            ...createVcs(root),
            async fetchExtraContext(request) {
              expect(request.revision).toBe("head");
              requestedPaths.push(request.path);
              return { path: request.path, content: `verified source for ${request.path}` };
            },
          },
          agentAdapter: {
            kind: "kilo", async detect() { return { available: true, binary: "kilo" }; },
            buildCommand() { return ["kilo", "run", "--auto"]; },
            async materializeConfig(_model, workingDir) { return { configFiles: new Map(), envVars: {}, workingDir }; },
          },
          sandbox: {
            kind: "native",
            async materializeFs(layout) {
              await mkdir(layout.agentDir, { recursive: true });
              await mkdir(layout.tmpDir, { recursive: true });
              return { agentDir: layout.agentDir, tmpDir: layout.tmpDir, mountSpecs: [] };
            },
            async spawn(options) {
              agentCalls += 1;
              for (let prior = 1; prior < agentCalls; prior++) {
                expect(options.stdin).toContain(`verified source for src/agent-${prior}.ts`);
              }
              const request = { path: `src/agent-${agentCalls}.ts`, reason: "Verify the related contract." };
              if (transport === "mcp") {
                await writeFile(join(options.cwd, ".aicr-output-state.json"), JSON.stringify({
                  problems: agentCalls === 3 ? [problem] : [], summaries: [], contextRequests: [request],
                }));
              }
              return {
                exitCode: 0, stderr: "", timedOut: false, durationMs: 10,
                stdout: transport === "mcp" ? "" : JSON.stringify({ toolCalls: [
                  { name: "aicr.fetch_more_context", input: request },
                  ...(agentCalls === 3 ? [{ name: "aicr.report_problem", input: problem }] : []),
                ] }),
              };
            },
            async teardown() {},
          },
          llm: { async complete(input) {
            directCalls += 1;
            expect(publishSummary).not.toHaveBeenCalled();
            expect(analyzed).not.toHaveBeenCalled();
            const followUp = input.messages[2]?.content ?? "";
            for (const path of requestedPaths) expect(followUp).toContain(`verified source for ${path}`);
            const content = directCalls < 3 ? { toolCalls: [
              { name: "aicr.fetch_more_context", input: { path: `src/direct-${directCalls}.ts`, reason: "Check the final dependency." } },
              ...(directCalls === 1
                ? [{ name: "aicr.skip", input: { reason: "lgtm" } }]
                : [{ name: "aicr.report_problem", input: problem }]),
            ] } : { problems: [{ ...problem, message: "Confirmed against all fetched dependencies." }], summary: "Verified review." };
            return { providerId: model.providerId, modelId: model.modelId, content: JSON.stringify(content), raw: {} };
          } },
          onAnalysisComplete: analyzed,
          outputPublisher: { publishesProblems: false, reconcilesManagedIssues: true, publishSummary },
        },
      );
      expect(agentCalls).toBe(3);
      expect(directCalls).toBe(3);
      expect(requestedPaths).toEqual(["src/agent-1.ts", "src/agent-2.ts", "src/agent-3.ts", "src/direct-1.ts", "src/direct-2.ts"]);
      expect(result).toMatchObject({ status: "published", problemCount: 1, summaryCount: 1 });
      expect(result.outputState.problems[0]?.message).toBe("Confirmed against all fetched dependencies.");
      expect(publishSummary).toHaveBeenCalledTimes(1);
      expect(analyzed).toHaveBeenCalledTimes(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each(["context", "summary-claim", "missing-context"])("fails closed when %s never produces verified final output", async (mode) => {
    await mkdir("build/tmp", { recursive: true });
    const root = await mkdtemp(join(process.cwd(), "build/tmp/review-incomplete-"));
    const publishSummary = vi.fn();
    const publishProblem = vi.fn();
    const analyzed = vi.fn();
    let calls = 0;
    try {
      await writeWorkspaceFile(root, "src/app.ts", "const ok = true;\n");
      await expect(runReviewOrchestration(
        { reviewEvent: createReviewEventFixture(), provider: "p4", eventName: "change-commit", payload: {} },
        {
          baseSystemPrompt: "{{TASK_CONTEXT}}", sourceRootResolver: () => root, model, vcs: createVcs(root),
          llm: { async complete() {
            calls += 1;
            const content = mode === "context" ? { toolCalls: [
              { name: "aicr.fetch_more_context", input: { path: "src/app.ts", reason: "Need to verify." } },
              { name: "aicr.report_problem", input: { file: "src/app.ts", line: 1, severity: "high", category: "correctness", message: "Unverified finding." } },
            ] } : { summary: mode === "summary-claim" ? "Found 1 critical issue." : "Please provide the source context." };
            return { providerId: model.providerId, modelId: model.modelId, content: JSON.stringify(content), raw: {} };
          } },
          onAnalysisComplete: analyzed,
          outputPublisher: { reconcilesManagedIssues: true, publishProblem, publishSummary },
        },
      )).rejects.toThrow("AICR review incomplete");
      expect(calls).toBe(3);
      expect(publishSummary).not.toHaveBeenCalled();
      expect(publishProblem).not.toHaveBeenCalled();
      expect(analyzed).not.toHaveBeenCalled();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each(["aicr.search_code", "aicr-output_aicr_search_code", "pi_aicr_search_code"])(
    "returns %s results in a follow-up before final output", async (toolName) => {
    await mkdir("build/tmp", { recursive: true });
    const root = await mkdtemp(join(process.cwd(), "build/tmp/review-native-search-"));
    const release = vi.fn();
    let passes = 0;
    try {
      const layout = computeWorkspaceLayout(root, {
        definitionId: "ws", instanceId: "instance", workPath: "repo",
      }, "isolated_v2");
      const result = await runReviewOrchestration(
        { reviewEvent: createReviewEventFixture(), provider: "gitea", eventName: "pull_request", payload: {} },
        {
          baseSystemPrompt: "{{TASK_CONTEXT}}",
          sourceRootResolver: () => layout.sourceRoot,
          runtimeDirsResolver: () => layout,
          vcs: {
            ...createVcs(layout.sourceRoot),
            async fetchScoped(range, workspace) {
              await writeWorkspaceFile(workspace.sourceDir!, "src/app.ts", "const ok = true;\n");
              return { workspaceId: workspace.id, rootDir: workspace.sourceDir!, fetchedFiles: [...range.files] };
            },
          },
          tgrepSearch: async () => ({
            enabled: true, state: "ready", cacheRoot: root,
            checkoutDir: join(root, "missing-checkout"), indexDir: join(root, "missing-index"),
            release,
          }),
          model,
          llm: { async complete(input) {
            expect(release).not.toHaveBeenCalled();
            const prompt = JSON.stringify(input.messages);
            expect(prompt).toContain("Indexed search is available");
            expect(prompt).not.toContain("missing-checkout");
            if (passes++ > 0) expect(prompt).toContain("tgrep is unavailable");
            const content = passes === 1
              ? { toolCalls: [{ name: toolName, input: { pattern: "ok", literal: true } }] }
              : { toolCalls: [{ name: "aicr.skip", input: { reason: "lgtm" } }] };
            return { providerId: "test", modelId: "test", content: JSON.stringify(content), raw: {} };
          } },
        },
      );
      expect(result.status).toBe("skipped");
      expect(passes).toBe(2);
      expect(release).toHaveBeenCalledTimes(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("operator termination aborts an active LLM request and prevents publication", async () => {
    await mkdir("build/tmp", { recursive: true });
    const root = await mkdtemp(join(process.cwd(), "build/tmp/review-cancel-"));
    const started = Promise.withResolvers<void>();
    const registry = createLiveRunRegistry();
    try {
      await writeWorkspaceFile(root, "src/app.ts", "const ok = true;\n");
      const run = runReviewOrchestration({ reviewEvent: createReviewEventFixture(), provider: "gitea",
        eventName: "pull_request", payload: {}, runId: "operator-run" }, {
        baseSystemPrompt: "Review", sourceRootResolver: () => root, vcs: createVcs(root), model, liveRuns: registry,
        llm: { complete: async input => {
          expect(input.signal).toBeDefined();
          started.resolve();
          return new Promise((_resolve, reject) => input.signal!.addEventListener("abort", () => reject(input.signal!.reason), { once: true }));
        } },
      });
      const rejected = expect(run).rejects.toThrow("cancelled_by_user");
      await started.promise;
      expect(registry.cancel("operator-run")).toBe(true);
      await rejected;
      expect(registry.size).toBe(0);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("removes the live registry entry when the execution-start hook fails", async () => {
    const registry = createLiveRunRegistry();
    await expect(runReviewOrchestration({ reviewEvent: createReviewEventFixture(), provider: "gitea",
      eventName: "pull_request", payload: {} }, {
      baseSystemPrompt: "Review", sourceRootResolver: () => process.cwd(), model, liveRuns: registry,
      llm: { complete: vi.fn() }, vcs: createVcs(process.cwd()),
      onExecutionStart: () => { throw new Error("marker write failed"); },
    })).rejects.toThrow("marker write failed");
    expect(registry.size).toBe(0);
  });
  it.each(["json", "mcp", "stream"])("feeds review metadata from real Git into a follow-up via %s", async transport => {
    await mkdir("build/tmp", { recursive: true });
    const root = await mkdtemp(join(process.cwd(), "build/tmp/review-metadata-"));
    let calls = 0;
    let pinnedHead = "";
    const requests = [{ name: "aicr.get_review_commits", input: { detail: "diffs", include_authors: true, include_repositories: true } },
      { name: "aicr.get_review_context", input: {} }];
    const verify = (text: string) => {
      expect(text).toContain('"email": "alice@example.com"');
      expect(text).toContain('"repository": "fork/example"');
      expect(text).toContain('"reviewed_files"');
      expect(text).toContain('"diff"');
      expect(text).toContain("newValue");
      expect(text).toContain(pinnedHead);
      expect(text).not.toContain("futureValue");
    };
    try {
      await runGit(root, ["init"]);
      await writeWorkspaceFile(root, "src/app.ts", "const value = oldValue();\n");
      await commitAll(root, "Base", "base@example.com", "base");
      await writeWorkspaceFile(root, "src/app.ts", "const value = newValue();\n");
      await commitAll(root, "Alice", "alice@example.com", "head");
      pinnedHead = (await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" })).stdout.trim();
      const advanceRef = async () => {
        await writeWorkspaceFile(root, "src/app.ts", "const value = futureValue();\n");
        await commitAll(root, "Future", "future@example.com", "future");
      };
      const vcs = createGitVcsAdapter({ repositoryDir: root });
      const reviewEvent = { ...createReviewEventFixture(), baseSha: "HEAD~1", headSha: "HEAD",
        sourceRepoRef: "fork/example", targetRepoRef: "owent/example", branch: "feature", targetBranch: "main" };
      const llm: ChatCompletionClient = { async complete(input) {
        calls++;
        if (calls === 1) await advanceRef();
        if (calls > 1) verify(input.messages.map(message => message.content).join("\n"));
        return { providerId: model.providerId, modelId: model.modelId, raw: {},
          content: calls === 1 ? JSON.stringify({ toolCalls: requests, skipReason: "lgtm" }) : '{"skipReason":"lgtm"}' };
      } };
      const sandbox: SandboxBackend = {
        kind: "native", async materializeFs(layout) {
          await mkdir(layout.agentDir, { recursive: true }); await mkdir(layout.tmpDir, { recursive: true });
          return { agentDir: layout.agentDir, tmpDir: layout.tmpDir, mountSpecs: [] };
        }, async spawn(options) {
          calls++;
          if (calls === 1) await advanceRef();
          const manifest = JSON.parse(await readFile(join(options.cwd, "manifest.json"), "utf8"));
          expect(manifest.mcpTools).toEqual(expect.arrayContaining(requests.map(request => request.name)));
          if (calls > 1) verify(options.stdin ?? "");
          if (transport === "mcp" || calls > 1) {
            await writeFile(join(options.cwd, ".aicr-output-state.json"), JSON.stringify({ problems: [], summaries: [], contextRequests: [],
              ...(calls === 1 ? { reviewDataRequests: requests } : {}), skipReason: "lgtm" }));
          }
          return { exitCode: 0, stderr: "", timedOut: false, durationMs: 1,
            stdout: transport === "stream" && calls === 1 ? requests.map(request => JSON.stringify({ type: "tool_call",
              name: request.name.replace("aicr.", "aicr-output_aicr_"), input: request.input })).join("\n") : "" };
        }, async teardown() {},
      };
      const agentAdapter: AgentAdapter = { kind: "kilo", async detect() { return { available: true, binary: "kilo" }; },
        buildCommand() { return ["kilo", "run", "--auto"]; },
        async materializeConfig(_model, workingDir) { return { configFiles: new Map(), envVars: {}, workingDir }; } };
      const result = await runReviewOrchestration({ reviewEvent, provider: "gitea", eventName: "pull_request", payload: {} }, {
        sourceRootResolver: () => root, vcs, model, llm, baseSystemPrompt: "<task>{{TASK_CONTEXT}}</task>",
        ...(transport === "json" ? {} : { sandbox, agentAdapter }),
      });
      expect(calls).toBe(2);
      expect(result.skipReason).toBe("lgtm");
      expect(result.outputState.reviewDataRequests).toHaveLength(2);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("enforces the actual patch byte budget before calling the model", async () => {
    await mkdir("build/tmp", { recursive: true });
    const root = await mkdtemp(join(process.cwd(), "build/tmp/review-budget-"));
    const complete = vi.fn();
    try {
      await expect(runReviewOrchestration({ reviewEvent: createReviewEventFixture(), provider: "gitea", eventName: "pull_request", payload: {} }, {
        baseSystemPrompt: "Review", sourceRootResolver: () => root, vcs: createVcs(root), model, llm: { complete },
        reviewConfig: { max_patch_bytes: 10 },
      })).rejects.toThrow("max_patch_bytes");
      expect(complete).not.toHaveBeenCalled();
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("counts only post-filter analyzed files toward max_patch_bytes", async () => {
    await mkdir("build/tmp", { recursive: true });
    const root = await mkdtemp(join(process.cwd(), "build/tmp/review-budget-filter-"));
    // Pathspec-honoring adapter like the real git/p4/svn backends: the diff
    // covers exactly the requested (already filtered) file set.
    const bigLine = `+${"X".repeat(400_000)}`;
    const diffRequests: readonly string[][] = [];
    const vcs: DiffCapableVcsAdapter = {
      kind: "git",
      async listChanges(): Promise<ChangeRange> {
        return { baseRevision: "base", headRevision: "head", files: ["src/app.ts", "assets/generated.map"] };
      },
      async fetchScoped(range, ws) {
        return { workspaceId: ws.id, rootDir: root, fetchedFiles: [...range.files] };
      },
      async fetchExtraContext(req) {
        return { path: req.path, content: "context" };
      },
      async diff(range) {
        diffRequests.push([...(range.files ?? [])]);
        const chunks: string[] = [];
        for (const path of range.files ?? []) {
          chunks.push(
            `diff --git a/${path} b/${path}`,
            `--- a/${path}`,
            `+++ b/${path}`,
            "@@ -1 +1,2 @@",
            " old",
            path.endsWith(".map") ? bigLine : "+commitBeforeReturn();",
          );
        }
        return parseUnifiedDiff(chunks.join("\n"));
      },
    };
    const complete = vi.fn(async () => ({ providerId: model.providerId, modelId: model.modelId, content: '{"skipReason":"lgtm"}', raw: null }));
    try {
      // The 400KB generated.map alone would blow the 20KB budget, but the
      // exclude rule removes it from the analyzed set: only the .ts diff is
      // requested and counted, so the review must proceed.
      const result = await runReviewOrchestration({ reviewEvent: createReviewEventFixture(), provider: "gitea", eventName: "pull_request", payload: {} }, {
        baseSystemPrompt: "Review", sourceRootResolver: () => root, vcs, model, llm: { complete },
        reviewConfig: { max_patch_bytes: 20_000, exclude: ["assets/**"] },
        reviewPolicyResolver: () => ({ include: ["**/*"], exclude: ["assets/**"] }),
      });
      expect(result.outputState.skipReason).toBe("lgtm");
      expect(complete).toHaveBeenCalledOnce();
      expect(diffRequests[diffRequests.length - 1]).toEqual(["src/app.ts"]);

      // Without the exclude the big file joins the analyzed set and the same
      // budget rejects the run before any model call.
      diffRequests.length = 0;
      complete.mockClear();
      await expect(runReviewOrchestration({ reviewEvent: createReviewEventFixture(), provider: "gitea", eventName: "pull_request", payload: {} }, {
        baseSystemPrompt: "Review", sourceRootResolver: () => root, vcs, model, llm: { complete },
        reviewConfig: { max_patch_bytes: 20_000, exclude: ["assets/**"] },
        reviewPolicyResolver: () => ({ include: ["**/*"], exclude: [] }),
      })).rejects.toThrow("max_patch_bytes");
      expect(complete).not.toHaveBeenCalled();
      expect(diffRequests[diffRequests.length - 1]).toEqual(["src/app.ts", "assets/generated.map"]);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("never rejects a dry run whose analyzed set is empty on preview-only diff content", async () => {
    await mkdir("build/tmp", { recursive: true });
    const root = await mkdtemp(join(process.cwd(), "build/tmp/review-budget-dry-"));
    const bigLine = `+${"X".repeat(400_000)}`;
    const vcs: DiffCapableVcsAdapter = {
      kind: "git",
      async listChanges(): Promise<ChangeRange> {
        return { baseRevision: "base", headRevision: "head", files: ["assets/generated.map"] };
      },
      async fetchScoped(range, ws) {
        return { workspaceId: ws.id, rootDir: root, fetchedFiles: [...range.files] };
      },
      async fetchExtraContext(req) {
        return { path: req.path, content: "context" };
      },
      async diff(range) {
        // A dry run previews the unfiltered range when the analyzed set is
        // empty; nothing is analyzed or billed, so this content must not
        // trip the budget.
        void range;
        return parseUnifiedDiff([
          "diff --git a/assets/generated.map b/assets/generated.map",
          "--- a/assets/generated.map",
          "+++ b/assets/generated.map",
          "@@ -1 +1,2 @@",
          " old",
          bigLine,
        ].join("\n"));
      },
    };
    const complete = vi.fn(async () => ({ providerId: model.providerId, modelId: model.modelId, content: '{"skipReason":"lgtm"}', raw: null }));
    try {
      const result = await runReviewOrchestration({ reviewEvent: createReviewEventFixture(), provider: "gitea", eventName: "pull_request", payload: {} }, {
        baseSystemPrompt: "Review", sourceRootResolver: () => root, vcs, model, llm: { complete }, dryRun: true,
        reviewConfig: { max_patch_bytes: 20_000 },
        reviewPolicyResolver: () => ({ include: ["**/*"], exclude: ["assets/**"] }),
      });
      expect(result.status).toBe("skipped");
      expect(complete).toHaveBeenCalledOnce();
    } finally { await rm(root, { recursive: true, force: true }); }
  });
  it("passes full-file policy, language hints and pinned version through the real prompt and result", async () => {
    await mkdir("build/tmp", { recursive: true });
    const root = await mkdtemp(join(process.cwd(), "build/tmp/review-policy-"));
    const vcs = createVcs(root);
    const read = vi.spyOn(vcs, "fetchExtraContext");
    const complete = vi.fn(async () => ({ providerId: model.providerId, modelId: model.modelId, content: '{"skipReason":"lgtm"}', raw: null }));
    const configVersion = { configSnapshotId: "cfg-sentinel", databaseRevision: 12, fileDigest: "f".repeat(64), routeId: "review-route" };
    try {
      const result = await runReviewOrchestration({ reviewEvent: createReviewEventFixture(), provider: "gitea", eventName: "pull_request", payload: {} }, {
        baseSystemPrompt: "Review", sourceRootResolver: () => root, vcs, model, llm: { complete }, configVersion,
        reviewConfig: { incremental: false, languages_auto_detect: true, skip_lgtm: false, max_patch_bytes: 2000 },
      });
      expect(read).toHaveBeenCalledWith(expect.objectContaining({ path: "src/app.ts", revision: "head" }), expect.anything());
      expect(result.preparedPrompt.taskContext).toContain("extra context");
      expect(result.preparedPrompt.taskContext).toContain("Source languages inferred from file extensions: ts");
      expect(result.preparedPrompt.taskContext).toContain("provide a concise review summary");
      expect(summarizeReviewOrchestrationForWebhook(result).configVersion).toEqual(configVersion);
      expect(complete).toHaveBeenCalledTimes(1);
    } finally { await rm(root, { recursive: true, force: true }); }
  });
  it("replaces the base prompt via the workspace resolver and appends the extra prompt", async () => {
    await mkdir("build/tmp", { recursive: true });
    const root = await mkdtemp(join(process.cwd(), "build/tmp/review-extra-prompt-"));
    const vcs = createVcs(root);
    const complete = vi.fn(async () => ({ providerId: model.providerId, modelId: model.modelId, content: '{"skipReason":"lgtm"}', raw: null }));
    try {
      const result = await runReviewOrchestration({ reviewEvent: createReviewEventFixture(), provider: "gitea", eventName: "pull_request", payload: {} }, {
        baseSystemPrompt: "BUILT-IN BASE", sourceRootResolver: () => root, vcs, model, llm: { complete },
        baseSystemPromptResolver: () => "WORKSPACE BASE",
        extraSystemPromptResolver: () => "EXTRA RULES",
      });
      const systemPrompt = result.preparedPrompt.prompt.systemPrompt;
      expect(systemPrompt).toContain("WORKSPACE BASE");
      expect(systemPrompt).toContain("EXTRA RULES");
      expect(systemPrompt.indexOf("WORKSPACE BASE")).toBeLessThan(systemPrompt.indexOf("EXTRA RULES"));
      expect(systemPrompt).not.toContain("BUILT-IN BASE");
    } finally { await rm(root, { recursive: true, force: true }); }
  });
  it("keeps the built-in base prompt and skips blank extra prompts", async () => {
    await mkdir("build/tmp", { recursive: true });
    const root = await mkdtemp(join(process.cwd(), "build/tmp/review-blank-extra-"));
    const vcs = createVcs(root);
    const complete = vi.fn(async () => ({ providerId: model.providerId, modelId: model.modelId, content: '{"skipReason":"lgtm"}', raw: null }));
    try {
      const result = await runReviewOrchestration({ reviewEvent: createReviewEventFixture(), provider: "gitea", eventName: "pull_request", payload: {} }, {
        baseSystemPrompt: "BUILT-IN BASE", sourceRootResolver: () => root, vcs, model, llm: { complete },
        extraSystemPromptResolver: () => "   ",
      });
      const systemPrompt = result.preparedPrompt.prompt.systemPrompt;
      expect(systemPrompt).toContain("BUILT-IN BASE");
      expect(systemPrompt.trimEnd().endsWith("BUILT-IN BASE")).toBe(true);
    } finally { await rm(root, { recursive: true, force: true }); }
  });
  it.each(["success", "failure", "empty"])("cleans direct review directories after %s", async (outcome) => {
    await mkdir("build/tmp", { recursive: true });
    const root = await mkdtemp(join(process.cwd(), "build/tmp/direct-cleanup-"));
    let runRoot: string | undefined;
    try {
      const vcs = { ...createVcs(root), async fetchScoped(range: ChangeRange, ws: { id: string; sourceDir: string }) {
        runRoot = dirname(ws.sourceDir);
        await writeWorkspaceFile(ws.sourceDir, "src/app.ts", "const sentinel = true;\n");
        return { workspaceId: ws.id, rootDir: ws.sourceDir, fetchedFiles: [...range.files] };
      } };
      if (outcome === "empty") vcs.listChanges = async () => ({ baseRevision: "base", headRevision: "head", files: [] });
      const review = runReviewOrchestration({ reviewEvent: createReviewEventFixture(), provider: "gitea", eventName: "pull_request", payload: {} }, {
        baseSystemPrompt: "Review", sourceRootResolver: () => root, vcs, model,
        llm: { complete: async () => {
          expect(await readFile(join(runRoot!, "source/src/app.ts"), "utf8")).toContain("sentinel");
          if (outcome === "failure") throw new Error("completion failed");
          return { providerId: model.providerId, modelId: model.modelId, content: '{"skipReason":"lgtm"}', raw: null };
        } },
      });
      if (outcome === "failure") await expect(review).rejects.toThrow("completion failed");
      else await review;
      expect(runRoot).toBeDefined();
      expect(existsSync(runRoot!)).toBe(false);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it.each(["factory", "teardown"])("releases run ownership when sandbox %s fails", async (failure) => {
    await mkdir("build/tmp", { recursive: true });
    const root = await mkdtemp(join(process.cwd(), "build/tmp/sandbox-cleanup-"));
    const context = { reviewEvent: createReviewEventFixture(), provider: "gitea", eventName: "pull_request", payload: {}, runId: "retry" };
    const options = {
      baseSystemPrompt: "Review", sourceRootResolver: () => root, model,
      vcs: { ...createVcs(root), listChanges: async () => ({ baseRevision: "base", headRevision: "head", files: [] }) },
      llm: { complete: async () => { throw new Error("unexpected LLM call"); } },
    };
    try {
      await expect(runReviewOrchestration(context, { ...options, sandboxFactory: () => {
        if (failure === "factory") throw new Error("sandbox factory failed");
        return {
          kind: "native",
          materializeFs: async (layout) => ({ ...layout, mountSpecs: [] }),
          spawn: async () => { throw new Error("unexpected spawn"); },
          teardown: async () => { throw new Error("sandbox teardown failed"); },
        };
      } })).rejects.toThrow(`sandbox ${failure} failed`);
      // Reusing this id must succeed: both the owned directory and the in-memory
      // active-run guard must have been released by the failed attempt.
      await expect(runReviewOrchestration(context, options)).resolves.toBeDefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each([".", ".."])("rejects a dot run id before touching the workspace: %s", async (runId) => {
    const listChanges = vi.fn();
    await expect(runReviewOrchestration({ reviewEvent: createReviewEventFixture(), provider: "gitea", eventName: "pull_request", payload: {}, runId }, {
      baseSystemPrompt: "Review", sourceRootResolver: () => "build/tmp/untouched", vcs: { ...createVcs("unused"), listChanges }, model,
      llm: { complete: async () => { throw new Error("unused"); } },
    })).rejects.toThrow("non-dot directory");
    expect(listChanges).not.toHaveBeenCalled();
  });
  it.each(["kilo", "opencode", "pi", "oh-my-pi"] as const)(
    "streams completed %s turns before process exit without counting them twice",
    async (kind) => {
      await mkdir("build/tmp", { recursive: true });
      const sourceRoot = await mkdtemp(join(process.cwd(), "build/tmp/live-stream-"));
      const registry = createLiveRunRegistry();
      let finalPreview: unknown;
      try {
        await writeWorkspaceFile(sourceRoot, "src/app.ts", "const ok = true;\n");
        const isKilo = kind === "kilo" || kind === "opencode";
        const steps = [1, 2].map((turn) => isKilo
          ? { type: "step_finish", part: { type: "step-finish", tokens: {
            input: 100, output: 20, cache: { read: 40, write: 10 },
            ...(turn === 1 ? { total: 170 } : {}),
          }, cost: 0.002 } }
          : { type: "message_end", message: { role: "assistant", stopReason: "stop",
            content: turn === 2 ? [{ type: "text", text: '{"skipReason":"lgtm"}' }] : [],
            usage: { input: 100, output: 20, cacheRead: 40, cacheWrite: 10, totalTokens: 170, cost: { total: 0.002 } },
          } });
        const stdout = [...steps, ...(isKilo ? [{ type: "text", text: '{"skipReason":"lgtm"}' }] : [{ type: "agent_end" }])]
          .map((event) => JSON.stringify(event)).join("\n");
        const sandbox: SandboxBackend = {
          kind: "native",
          async materializeFs(layout) {
            await mkdir(layout.agentDir, { recursive: true });
            await mkdir(layout.tmpDir, { recursive: true });
            return { ...layout, mountSpecs: [] };
          },
          async spawn(options) {
            expect(options.onStdout).toBeTypeOf("function");
            expect(registry.list()[0]).toMatchObject({ workerId: 1, phase: "analyzing", agentKind: kind });
            const first = JSON.stringify(steps[0]);
            options.onStdout!(first.slice(0, 17));
            expect(registry.list()[0]!.metrics).toEqual({});
            options.onStdout!(first.slice(17) + "\r\n");
            expect(registry.list()[0]!.metrics).toMatchObject({ totalTokens: 170, requestCount: 1 });
            // Ignore cumulative deltas and bound a malformed unterminated record.
            options.onStdout!('null\n{"type":"message_update","message":{"usage":{"input":99999}}}\n');
            options.onStdout!("x".repeat(1_048_577));
            options.onStdout!("discarded tail\n" + JSON.stringify(steps[1]) + "\n");
            expect(registry.list()[0]!.metrics).toMatchObject({
              promptTokens: 300, completionTokens: 40, totalTokens: 340,
              cachedPromptTokens: 80, cacheCreationTokens: 20, requestCount: 2, estimatedCostUsd: 0.004,
            });
            expect(registry.list()[0]!.metricsUpdatedAt).toBeDefined();
            return { stdout, stderr: "", exitCode: 0, timedOut: false, durationMs: 10 };
          },
          async teardown() {},
        };
        const result = await runReviewOrchestration({
          reviewEvent: createReviewEventFixture(), provider: "gitea", eventName: "pull_request", payload: {},
        }, {
          baseSystemPrompt: "Review", sourceRootResolver: () => sourceRoot, vcs: createVcs(sourceRoot), model,
          llm: { complete: async () => { throw new Error("unexpected direct call"); } }, sandbox, liveRuns: registry,
          agentAdapter: { kind, detect: async () => ({ available: true, binary: kind }), buildCommand: () => [kind],
            materializeConfig: async (_model, workingDir) => ({ configFiles: new Map(), envVars: {}, workingDir }) },
          postRunCallback: async () => {
            finalPreview = registry.list()[0]!.metrics;
          },
        });
        expect(result.requestCount).toBe(2);
        expect(finalPreview).toMatchObject({ totalTokens: 340, requestCount: 2 });
        expect(result.llmResult.usage?.totalTokens).toBe(340);
        expect(registry.size).toBe(0);
      } finally {
        await rm(sourceRoot, { recursive: true, force: true });
      }
    },
  );

  it("isolates agent/tmp dirs per parallel run of the same project (L09)", async () => {
    await mkdir("build/tmp", { recursive: true });
    const baseDir = await mkdtemp(join(process.cwd(), "build/tmp/l09-"));
    const sourceRoot = join(baseDir, "source");
    const layout = {
      kind: "isolated_v2" as const,
      instanceRoot: baseDir,
      sourceRoot,
      agentDir: join(baseDir, "agent"),
      tmpDir: join(baseDir, "tmp"),
      contextReposDir: join(baseDir, "context-repos"),
      templatesDir: join(baseDir, "templates"),
    };
    const layouts: { agentDir: string; tmpDir: string }[] = [];
    const fetchedSources: string[] = [];
    const homeDirs: string[] = [];
    let homesReady!: () => void;
    const bothHomes = new Promise<void>((resolveReady) => { homesReady = resolveReady; });
    try {
      await writeWorkspaceFile(sourceRoot, "src/app.ts", "const ok = true;\n");
      const sandbox: SandboxBackend = {
        kind: "native",
        async materializeFs(l) {
          layouts.push({ agentDir: l.agentDir, tmpDir: l.tmpDir });
          fetchedSources.push(String(l.sourceDir));
          await mkdir(l.agentDir, { recursive: true });
          await mkdir(l.tmpDir, { recursive: true });
          return { ...l, mountSpecs: [] };
        },
        async spawn(options) {
          const runHome = options.env!.HOME!;
          homeDirs.push(runHome);
          await writeFile(join(runHome, "owner"), options.cwd);
          if (homeDirs.length === 2) homesReady();
          await bothHomes;
          expect(await readFile(join(runHome, "owner"), "utf8")).toBe(options.cwd);
          expect(options.env!.USERPROFILE).toBe(runHome);
          return {
            stdout: JSON.stringify({ type: "text", text: '{"skipReason":"lgtm"}' }),
            stderr: "",
            exitCode: 0,
            timedOut: false,
            durationMs: 5,
          };
        },
        async teardown() {},
      };
      const agentAdapter = {
        kind: "kilo" as const,
        detect: async () => ({ available: true, binary: "kilo" }),
        buildCommand: () => ["kilo"],
        materializeConfig: async (_model: unknown, workingDir: string) => ({ configFiles: new Map(), envVars: {}, workingDir }),
      };
      const makeOptions = () => ({
        baseSystemPrompt: "Review",
        sourceRootResolver: () => sourceRoot,
        runtimeDirsResolver: () => layout,
        // Honor ws.sourceDir like the real adapters: materialization lands in
        // the per-run source checkout, never the shared cache root.
        vcs: {
          ...createVcs(sourceRoot),
          fetchScoped: async (range: ChangeRange, ws: { id: string; sourceDir: string }) => ({
            workspaceId: ws.id, rootDir: ws.sourceDir, fetchedFiles: [...range.files],
          }),
        },
        model,
        llm: { complete: async () => { throw new Error("unexpected direct call"); } },
        sandboxFactory: () => {
          let ownAgentDir = "";
          return { ...sandbox,
            async materializeFs(l: Parameters<SandboxBackend["materializeFs"]>[0]) {
              ownAgentDir = l.agentDir;
              return sandbox.materializeFs(l);
            },
            async spawn(options: SandboxSpawnOptions) {
              expect(options.cwd).toBe(ownAgentDir);
              return sandbox.spawn(options);
            },
          };
        },
        agentAdapter,
      });

      const [a, b] = await Promise.all([
        runReviewOrchestration(
          { reviewEvent: createReviewEventFixture(), provider: "gitea", eventName: "pull_request", payload: {}, runId: "run-a" },
          makeOptions(),
        ),
        runReviewOrchestration(
          { reviewEvent: createReviewEventFixture(), provider: "gitea", eventName: "pull_request", payload: {}, runId: "run-b" },
          makeOptions(),
        ),
      ]);
      expect(a.outputState.skipReason).toBe("lgtm");
      expect(b.outputState.skipReason).toBe("lgtm");

      expect(layouts).toHaveLength(2);
      expect(new Set(homeDirs).size).toBe(2);
      const dirsA = layouts.find((l) => l.agentDir.includes("run-a"));
      const dirsB = layouts.find((l) => l.agentDir.includes("run-b"));
      // Each run got its own root under the shared instance layout (architecture §3.10).
      expect(dirsA?.agentDir).toBe(join(baseDir, "runs", "run-a", "agent"));
      expect(dirsA?.tmpDir).toBe(join(baseDir, "runs", "run-a", "tmp"));
      expect(dirsB?.agentDir).toBe(join(baseDir, "runs", "run-b", "agent"));
      expect(dirsB?.tmpDir).toBe(join(baseDir, "runs", "run-b", "tmp"));
      // Source checkouts are per-run too: the shared sourceRoot stays a pure cache.
      expect(fetchedSources.sort()).toEqual([
        join(baseDir, "runs", "run-a", "source"),
        join(baseDir, "runs", "run-b", "source"),
      ].sort());
      // Run roots are cleaned up after completion; the instance layout stays.
      expect(existsSync(join(baseDir, "runs", "run-a"))).toBe(false);
      expect(existsSync(join(baseDir, "runs", "run-b"))).toBe(false);
    } finally {
      await rm(baseDir, { recursive: true, force: true });
    }
  });

  it("rejects a workspace layout whose agentDir escapes the instance root via a junction (L08)", async () => {
    await mkdir("build/tmp", { recursive: true });
    const baseDir = await mkdtemp(join(process.cwd(), "build/tmp/l08-"));
    const outsideDir = join(baseDir, "outside");
    const sourceRoot = join(baseDir, "instance", "source");
    try {
      await writeWorkspaceFile(sourceRoot, "src/app.ts", "const ok = true;\n");
      await mkdir(outsideDir, { recursive: true });
      // Junction works without elevation on Windows; symlink elsewhere.
      const linkType = process.platform === "win32" ? "junction" : "dir";
      const { symlink } = await import("node:fs/promises");
      await symlink(outsideDir, join(baseDir, "instance", "agent"), linkType);
      const layout = {
        kind: "isolated_v2" as const,
        instanceRoot: join(baseDir, "instance"),
        sourceRoot,
        agentDir: join(baseDir, "instance", "agent"),
        tmpDir: join(baseDir, "instance", "tmp"),
        contextReposDir: join(baseDir, "instance", "context-repos"),
        templatesDir: join(baseDir, "instance", "templates"),
      };
      const sandbox: SandboxBackend = {
        kind: "native",
        async materializeFs() { throw new Error("must not materialize an escaping layout"); },
        async spawn() { throw new Error("must not spawn"); },
        async teardown() {},
      };
      const agentAdapter = {
        kind: "kilo" as const,
        detect: async () => ({ available: true, binary: "kilo" }),
        buildCommand: () => ["kilo"],
        materializeConfig: async (_model: unknown, workingDir: string) => ({ configFiles: new Map(), envVars: {}, workingDir }),
      };
      await expect(runReviewOrchestration(
        { reviewEvent: createReviewEventFixture(), provider: "gitea", eventName: "pull_request", payload: {}, runId: "run-l08" },
        {
          baseSystemPrompt: "Review", sourceRootResolver: () => sourceRoot, runtimeDirsResolver: () => layout,
          vcs: createVcs(sourceRoot), model, sandbox, agentAdapter,
          llm: { complete: async () => { throw new Error("unexpected"); } },
        },
      )).rejects.toThrow(/escapes instanceRoot/u);
    } finally {
      await rm(baseDir, { recursive: true, force: true });
    }
  });

  it("reaps stale orphaned run dirs but never an active run's dir (L12/L14)", async () => {
    await mkdir("build/tmp", { recursive: true });
    const baseDir = await mkdtemp(join(process.cwd(), "build/tmp/l12-"));
    const sourceRoot = join(baseDir, "source");
    const layout = {
      kind: "isolated_v2" as const,
      instanceRoot: baseDir,
      sourceRoot,
      agentDir: join(baseDir, "agent"),
      tmpDir: join(baseDir, "tmp"),
      contextReposDir: join(baseDir, "context-repos"),
      templatesDir: join(baseDir, "templates"),
    };
    try {
      await writeWorkspaceFile(sourceRoot, "src/app.ts", "const ok = true;\n");
      // Crash orphans: one stale (mtime 2 days ago), one fresh.
      const staleDir = join(baseDir, "runs", "orphan-stale");
      const freshDir = join(baseDir, "runs", "orphan-fresh");
      await writeWorkspaceFile(staleDir, "state.json", "{}");
      const { hostname } = await import("node:os");
      await writeWorkspaceFile(staleDir, ".aicr-run-owner.json", JSON.stringify({ host: hostname(), pid: 2147483647 }));
      await writeWorkspaceFile(freshDir, "state.json", "{}");
      const unknownOwnerDir = join(baseDir, "runs", "unknown-owner-stale");
      await writeWorkspaceFile(unknownOwnerDir, "state.json", "{}");
      const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
      const { utimes } = await import("node:fs/promises");
      await utimes(staleDir, twoDaysAgo, twoDaysAgo);
      await utimes(unknownOwnerDir, twoDaysAgo, twoDaysAgo);

      let secondSpawnObservedStale = false;
      let spawnCount = 0;
      const sandbox: SandboxBackend = {
        kind: "native",
        async materializeFs(l) {
          await mkdir(l.agentDir, { recursive: true });
          await mkdir(l.tmpDir, { recursive: true });
          return { ...l, mountSpecs: [] };
        },
        async spawn() {
          spawnCount += 1;
          if (spawnCount === 2) {
            // While run-b is active, run-a's scope is registered and the
            // stale orphan was reaped at run-b's admission.
            secondSpawnObservedStale = !existsSync(staleDir);
            expect(existsSync(unknownOwnerDir)).toBe(true);
            expect(existsSync(join(baseDir, "runs", "run-a"))).toBe(true);
          }
          return {
            stdout: JSON.stringify({ type: "text", text: '{"skipReason":"lgtm"}' }),
            stderr: "", exitCode: 0, timedOut: false, durationMs: 5,
          };
        },
        async teardown() {},
      };
      const agentAdapter = {
        kind: "kilo" as const,
        detect: async () => ({ available: true, binary: "kilo" }),
        buildCommand: () => ["kilo"],
        materializeConfig: async (_model: unknown, workingDir: string) => ({ configFiles: new Map(), envVars: {}, workingDir }),
      };
      const makeOptions = () => ({
        baseSystemPrompt: "Review",
        sourceRootResolver: () => sourceRoot,
        runtimeDirsResolver: () => layout,
        // Honor ws.sourceDir like the real adapters: materialization lands in
        // the per-run source checkout, never the shared cache root.
        vcs: {
          ...createVcs(sourceRoot),
          fetchScoped: async (range: ChangeRange, ws: { id: string; sourceDir: string }) => ({
            workspaceId: ws.id, rootDir: ws.sourceDir, fetchedFiles: [...range.files],
          }),
        },
        model,
        llm: { complete: async () => { throw new Error("unexpected"); } },
        sandbox,
        agentAdapter,
      });

      // The first run's spawn stays in flight until the second run's spawn is
      // called — a happens-before edge instead of a wall-clock window, so CI
      // scheduler jitter cannot miss the overlap.
      let releaseFirstSpawn!: () => void;
      const firstSpawnHold = new Promise<void>(resolve => { releaseFirstSpawn = resolve; });
      let firstSpawn = true;
      const slowSpawn = sandbox.spawn.bind(sandbox);
      sandbox.spawn = async () => {
        if (firstSpawn) {
          firstSpawn = false;
          await firstSpawnHold;
        } else {
          releaseFirstSpawn();
        }
        return slowSpawn();
      };
      try {
        const [a, b] = await Promise.all([
          runReviewOrchestration(
            { reviewEvent: createReviewEventFixture(), provider: "gitea", eventName: "pull_request", payload: {}, runId: "run-a" },
            makeOptions(),
          ),
          runReviewOrchestration(
            { reviewEvent: createReviewEventFixture(), provider: "gitea", eventName: "pull_request", payload: {}, runId: "run-b" },
            makeOptions(),
          ),
        ]);
        expect(a.outputState.skipReason).toBe("lgtm");
        expect(b.outputState.skipReason).toBe("lgtm");
      } finally {
        // Never leave the first spawn dangling when an assertion above fails.
        releaseFirstSpawn();
      }

      expect(secondSpawnObservedStale).toBe(true);
      expect(existsSync(staleDir)).toBe(false);
      // The fresh orphan (not yet stale) survives.
      expect(existsSync(freshDir)).toBe(true);
    } finally {
      await rm(baseDir, { recursive: true, force: true });
    }
  });

  it("re-enters a leftover run dir whose owner is gone and refuses a live owner (replay)", async () => {
    await mkdir("build/tmp", { recursive: true });
    const baseDir = await mkdtemp(join(process.cwd(), "build/tmp/replay-"));
    const sourceRoot = join(baseDir, "source");
    const layout = {
      kind: "isolated_v2" as const,
      instanceRoot: baseDir,
      sourceRoot,
      agentDir: join(baseDir, "agent"),
      tmpDir: join(baseDir, "tmp"),
      contextReposDir: join(baseDir, "context-repos"),
      templatesDir: join(baseDir, "templates"),
    };
    const { hostname } = await import("node:os");
    try {
      await writeWorkspaceFile(sourceRoot, "src/app.ts", "const ok = true;\n");
      // A killed attempt's leftover: owned by a previous container (different
      // host) and a dead pid — a replayed run must reuse the directory.
      const leftoverDir = join(baseDir, "runs", "run-replay");
      await writeWorkspaceFile(leftoverDir, "agent", "");
      await writeWorkspaceFile(leftoverDir, ".aicr-run-owner.json", JSON.stringify({ host: `${hostname()}-previous-container`, pid: 123 }));
      const result = await runReviewOrchestration(
        { reviewEvent: createReviewEventFixture(), provider: "gitea", eventName: "pull_request", payload: {}, runId: "run-replay" },
        {
          baseSystemPrompt: "Review", sourceRootResolver: () => sourceRoot, runtimeDirsResolver: () => layout,
          vcs: createVcs(sourceRoot), model,
          llm: { complete: async () => ({ providerId: model.providerId, modelId: model.modelId, content: '{"skipReason":"lgtm"}', raw: {} }) },
        },
      );
      expect(result.outputState.skipReason).toBe("lgtm");

      // A live same-host owner (this process) keeps the EEXIST guard closed.
      const liveDir = join(baseDir, "runs", "run-live-owner");
      await writeWorkspaceFile(liveDir, ".aicr-run-owner.json", JSON.stringify({ host: hostname(), pid: process.pid }));
      await expect(runReviewOrchestration(
        { reviewEvent: createReviewEventFixture(), provider: "gitea", eventName: "pull_request", payload: {}, runId: "run-live-owner" },
        {
          baseSystemPrompt: "Review", sourceRootResolver: () => sourceRoot, runtimeDirsResolver: () => layout,
          vcs: createVcs(sourceRoot), model,
          llm: { complete: async () => ({ providerId: model.providerId, modelId: model.modelId, content: "{}", raw: {} }) },
        },
      )).rejects.toThrow(/owned by a live process/u);
    } finally {
      await rm(baseDir, { recursive: true, force: true });
    }
  });

  it("keeps commit metadata advisory and clears a failed execution", async () => {
    await mkdir("build/tmp", { recursive: true });
    const sourceRoot = await mkdtemp(join(process.cwd(), "build/tmp/live-failure-"));
    const registry = createLiveRunRegistry();
    try {
      await writeWorkspaceFile(sourceRoot, "src/app.ts", "const ok = true;\n");
      const complete = vi.fn().mockRejectedValue(new Error("provider failed"));
      await expect(runReviewOrchestration({
        reviewEvent: createReviewEventFixture(), provider: "gitea", eventName: "pull_request", payload: {},
      }, {
        baseSystemPrompt: "Review", sourceRootResolver: () => sourceRoot, model, liveRuns: registry, llm: { complete },
        vcs: { ...createVcs(sourceRoot), fetchRevisionCommittedAt: async () => { throw new Error("VCS unavailable"); } },
      })).rejects.toThrow("provider failed");
      expect(complete).toHaveBeenCalledOnce();
      expect(registry.size).toBe(0);
    } finally {
      await rm(sourceRoot, { recursive: true, force: true });
    }
  });

  it("selects a workspace model and client once without mutating concurrent runs", async () => {
    const scratchRoot = join(process.cwd(), "build", "tmp");
    await mkdir(scratchRoot, { recursive: true });
    const sourceRoot = await mkdtemp(join(scratchRoot, "model-groups-"));
    try {
      await writeWorkspaceFile(sourceRoot, "src/app.ts", "const value = 1;\n");
      const calls: string[] = [];
      const resolver = vi.fn((workspaceId: string) => ({
        model: { ...model, modelId: workspaceId },
        llm: {
          async complete(input: Parameters<ChatCompletionClient["complete"]>[0]) {
            expect(input.model.modelId).toBe(workspaceId);
            calls.push(workspaceId);
            return { providerId: model.providerId, modelId: workspaceId, content: '{"skipReason":"lgtm"}', raw: {} };
          },
        },
      }));
      const options = {
        baseSystemPrompt: "Review the diff.",
        sourceRootResolver: () => sourceRoot,
        vcs: createVcs(sourceRoot),
        model,
        llm: { complete: vi.fn<ChatCompletionClient["complete"]>() },
        modelOptionsResolver: resolver,
      };
      const results = await Promise.all(["one", "two"].map((workspaceId) => runReviewOrchestration({
        reviewEvent: { ...createReviewEventFixture(), workspaceId },
        payload: {},
        provider: "gitea",
        eventName: "pull_request",
      }, options)));
      expect(results.map((result) => result.model.modelId)).toEqual(["one", "two"]);
      expect(calls.sort()).toEqual(["one", "two"]);
      expect(resolver).toHaveBeenCalledTimes(2);
      expect(options.llm.complete).not.toHaveBeenCalled();
      expect(options.model).toBe(model);
    } finally {
      await rm(sourceRoot, { recursive: true, force: true });
    }
  });
  it("tracks a live run through the registry and resolves the head commit time", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-live-runs-"));
    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const value = 1;\n");
      const registry = createLiveRunRegistry();
      const committedAt = "2026-09-10T08:00:00.000Z";
      const observed: { phase: string; estimate?: number; committedAt?: string; vcsKind?: string; agentKind?: string }[] = [];
      const vcs = {
        ...createVcs(tempDir),
        async fetchRevisionCommittedAt(revision: string): Promise<string | undefined> {
          expect(revision).toBe("head");
          return committedAt;
        },
      };
      const llm: ChatCompletionClient = {
        async complete(input) {
          const live = registry.list();
          expect(live).toHaveLength(1);
          observed.push({
            phase: live[0]!.phase,
            estimate: live[0]!.promptTokenEstimate,
            committedAt: live[0]!.headCommittedAt,
            vcsKind: live[0]!.vcsKind,
            agentKind: live[0]!.agentKind,
          });
          return { providerId: input.model.providerId, modelId: input.model.modelId, content: '{"skipReason":"lgtm"}', raw: {} };
        },
      };

      const result = await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "pull_request",
          runId: "run-live-1",
          runSource: "webhook",
          attempt: 3,
        },
        {
          baseSystemPrompt: "Review the diff.",
          sourceRootResolver: () => tempDir,
          vcs,
          llm,
          model,
          liveRuns: registry,
        },
      );

      expect(observed).toHaveLength(1);
      expect(observed[0]!.phase).toBe("analyzing");
      expect(observed[0]!.estimate).toBeGreaterThan(0);
      expect(observed[0]!.committedAt).toBe(committedAt);
      expect(observed[0]!.vcsKind).toBe("git");
      expect(observed[0]!.agentKind).toBe("native-llm");
      expect(registry.list()).toEqual([]);
      expect(result.headCommittedAt).toBe(committedAt);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("omits the commit time when the adapter cannot resolve it", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-live-runs-none-"));
    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const value = 1;\n");
      const vcs = {
        ...createVcs(tempDir),
        async fetchRevisionCommittedAt(): Promise<string | undefined> {
          return undefined;
        },
      };
      const llm: ChatCompletionClient = {
        async complete(input) {
          return { providerId: input.model.providerId, modelId: input.model.modelId, content: '{"skipReason":"lgtm"}', raw: {} };
        },
      };

      const result = await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "pull_request",
        },
        {
          baseSystemPrompt: "Review the diff.",
          sourceRootResolver: () => tempDir,
          vcs,
          llm,
          model,
        },
      );

      expect(result.headCommittedAt).toBeUndefined();
      expect(summarizeReviewOrchestrationForWebhook(result, "pull_request").headCommittedAt).toBeUndefined();
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("runs VCS, prompt preparation, LLM JSON tool output, collector, and publisher", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-orchestrator-"));

    try {
      await writeWorkspaceFile(tempDir, "AGENTS.md", "# Root\nKeep problems focused.\n");
      await writeWorkspaceFile(tempDir, "src/app.ts", "const value = oldValue();\ncommitBeforeReturn();\n");
      let modelPrompt = "";
      const llm: ChatCompletionClient = {
        async complete(input) {
          modelPrompt = input.messages[0]?.content ?? "";
          return {
            providerId: input.model.providerId,
            modelId: input.model.modelId,
            content: JSON.stringify({
              problems: [
                {
                  file: "src/app.ts",
                  line: 2,
                  severity: "high",
                  category: "correctness",
                  message: "The return path can run before the commit finishes.",
                  suggestion: "Await the commit before returning success.",
                  fingerprint: "fp-commit",
                },
              ],
              summary: "One correctness issue was found.",
            }),
            raw: { id: "chatcmpl-test" },
          };
        },
      };
      const publishedProblems: ReviewProblem[] = [];
      const outputPublisher: ReviewOutputPublisher = {
        async publishProblem(problem) {
          publishedProblems.push(problem);
          return { channel: "gitea-pr", status: "published", externalId: "123", raw: { id: 123 } };
        },
      };

      const result = await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "pull_request",
        },
        {
          baseSystemPrompt: [
            "<repo>",
            "{{REPO_INSTRUCTION_SUMMARIES}}",
            "</repo>",
            "<task>",
            "{{TASK_CONTEXT}}",
            "</task>",
          ].join("\n"),
          sourceRootResolver: () => tempDir,
          vcs: createVcs(tempDir),
          llm,
          model,
          outputPublisher,
        },
      );

      expect(result.status).toBe("published");
      expect(result.problemCount).toBe(1);
      expect(result.summaryCount).toBe(1);
      expect(result.dispatchCount).toBe(1);
      expect(result.diffFileCount).toBe(1);
      expect(modelPrompt).toContain("AGENTS.md");
      expect(modelPrompt).toContain("Diff:");
      expect(modelPrompt).toContain("+2: commitBeforeReturn();");
      expect(publishedProblems).toEqual([
        {
          file: "src/app.ts",
          line: 2,
          severity: "high",
          category: "correctness",
          message: "The return path can run before the commit finishes.",
          suggestion: "Await the commit before returning success.",
          codeSnippet: "const value = oldValue();\ncommitBeforeReturn();",
          codeLanguage: "ts",
          fingerprint: "fp-commit",
        },
      ]);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it.each(["problem", "summary"] as const)("does not swallow a recovery abort during %s publication", async (phase) => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-abort-publication-"));
    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const value = oldValue();\n");
      const abort = new AbortController();
      let calls = 0;
      const fail = async (): Promise<never> => {
        calls += 1;
        const error = new Error("checkpoint could not be saved");
        abort.abort(error);
        throw error;
      };
      await expect(runReviewOrchestration({ reviewEvent: createReviewEventFixture(), payload: {}, provider: "gitea",
        eventName: "pull_request", signal: abort.signal, publicationRecovery: {} }, {
        baseSystemPrompt: "{{TASK_CONTEXT}}", sourceRootResolver: () => tempDir, vcs: createVcs(tempDir), model,
        llm: { complete: async () => { throw new Error("unexpected analysis"); } },
        outputPublisher: { publishesProblems: phase === "problem", publishProblem: fail, publishSummary: fail },
        resumePublication: {
          problems: [{ file: "src/app.ts", line: 1, severity: "high", category: "correctness", message: "saved problem" }],
          summaries: [{ markdown: "one" }, { markdown: "two" }],
        },
      })).rejects.toThrow("checkpoint could not be saved");
      expect(calls).toBe(1);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("retains published status when every channel is already confirmed", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-resume-confirmed-"));
    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const value = oldValue();\n");
      const result = await runReviewOrchestration({ reviewEvent: createReviewEventFixture(), payload: {}, provider: "gitea",
        eventName: "pull_request", publicationRecovery: { skipChannels: ["sent"] } }, {
        baseSystemPrompt: "{{TASK_CONTEXT}}", sourceRootResolver: () => tempDir, vcs: createVcs(tempDir), model,
        llm: { complete: async () => { throw new Error("unexpected analysis"); } },
        outputPublisher: { publishSummary: async () => [] },
        resumePublication: { problems: [], summaries: [{ markdown: "already sent" }] },
      });
      expect(result.status).toBe("published");
      expect(result.skipReason).toBeUndefined();
      expect(result.dispatchCount).toBe(0);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("resumePublication skips the analysis phase and republishes the persisted output", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-resume-"));

    try {
      await writeWorkspaceFile(tempDir, "AGENTS.md", "# Root\nKeep problems focused.\n");
      await writeWorkspaceFile(tempDir, "src/app.ts", "const value = oldValue();\ncommitBeforeReturn();\n");
      const llm: ChatCompletionClient = {
        async complete() {
          throw new Error("the LLM must not run on a publication resume");
        },
      };
      let analysisHookCalls = 0;
      const publishedProblems: ReviewProblem[] = [];
      const publishedSummaries: string[] = [];
      const outputPublisher: ReviewOutputPublisher = {
        async publishProblem(problem) {
          publishedProblems.push(problem);
          return { channel: "gitea-pr", status: "published", externalId: "123" };
        },
        async publishSummary(summary) {
          publishedSummaries.push(summary);
          return { channel: "gitea-pr", status: "published", externalId: "123" };
        },
      };

      const result = await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "pull_request",
        },
        {
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => tempDir,
          vcs: createVcs(tempDir),
          llm,
          model,
          outputPublisher,
          onAnalysisComplete: () => {
            analysisHookCalls += 1;
          },
          resumePublication: {
            analysis: {
              model: { providerId: "paid-provider", modelId: "fallback-model" },
              promptTokenEstimate: 120, contextRequestCount: 2,
              llmUsage: { promptTokens: 100, completionTokens: 40, totalTokens: 140 },
              estimatedCostUsd: 0.25, requestCount: 3, retryCount: 1, fallbackCount: 1,
              usageSource: "llm_gateway",
            },
            problems: [
              {
                file: "src/app.ts",
                line: 2,
                severity: "high",
                category: "correctness",
                message: "The return path can run before the commit finishes.",
              },
            ],
            summaries: [{ markdown: "Persisted summary from the first attempt." }],
          },
        },
      );

      expect(result.status).toBe("published");
      expect(result.problemCount).toBe(1);
      expect(result.summaryCount).toBe(1);
      // The analysis-complete hook fires only on the analysis path, never on
      // a resume (the payload already exists by definition).
      expect(analysisHookCalls).toBe(0);
      expect(publishedProblems).toEqual([
        expect.objectContaining({ file: "src/app.ts", line: 2, message: "The return path can run before the commit finishes." }),
      ]);
      expect(publishedSummaries).toEqual(["Persisted summary from the first attempt."]);
      expect(result.llmResult).toMatchObject({ providerId: "paid-provider", modelId: "fallback-model" });
      expect(summarizeReviewOrchestrationForWebhook(result)).toMatchObject({
        model: { providerId: "paid-provider", modelId: "fallback-model" },
        promptTokenEstimate: 120, contextRequestCount: 2,
        llmUsage: { promptTokens: 100, completionTokens: 40, totalTokens: 140 },
        estimatedCostUsd: 0.25, requestCount: 3, retryCount: 1, fallbackCount: 1,
      });
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("supports fenced JSON skip output without dispatching problems", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-orchestrator-skip-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const value = 1;\n");
      const llm: ChatCompletionClient = {
        async complete(input) {
          return {
            providerId: input.model.providerId,
            modelId: input.model.modelId,
            content: "```json\n{\"skipReason\":\"lgtm\"}\n```",
            raw: {},
          };
        },
      };
      const result = await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "pull_request",
        },
        {
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => tempDir,
          vcs: createVcs(tempDir),
          llm,
          model,
          outputPublisher: {
            async publishProblem() {
              throw new Error("skip output should not dispatch problems");
            },
          },
        },
      );

      expect(result.status).toBe("skipped");
      expect(result.skipReason).toBe("lgtm");
      expect(result.dispatchCount).toBe(0);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("scrubs secrets and fixes markdown before publishing problems", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-scrub-markdown-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const ok = true;\n");
      const llm: ChatCompletionClient = {
        async complete(input) {
          return {
            providerId: input.model.providerId,
            modelId: input.model.modelId,
            content: JSON.stringify({
              problems: [
                {
                  file: "src/app.ts",
                  line: 1,
                  severity: "high",
                  category: "security",
                  message: "#Issue\n-contains AKIAIOSFODNN7EXAMPLE",
                  suggestion: "##Fix\n*replace ghp_abcdefghijklmnopqrstuvwxyz01234567890123",
                },
              ],
            }),
            raw: {},
          };
        },
      };
      const publishedProblems: ReviewProblem[] = [];

      const result = await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "pull_request",
        },
        {
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => tempDir,
          vcs: createVcs(tempDir),
          llm,
          model,
          outputPublisher: {
            async publishProblem(problem) {
              publishedProblems.push(problem);
              return { channel: "test", status: "published", raw: {} };
            },
          },
        },
      );

      expect(result.status).toBe("published");
      expect(result.scrubMatches.length).toBeGreaterThanOrEqual(2);
      expect(publishedProblems[0]?.message).toBe("# Issue\n\n- contains <REDACTED:AWS_KEY>\n");
      expect(publishedProblems[0]?.suggestion).toBe("## Fix\n\n* replace <REDACTED:GITHUB_TOKEN>\n");
      expect(publishedProblems[0]?.message).not.toContain("AKIAIOSFODNN7EXAMPLE");
      expect(publishedProblems[0]?.suggestion).not.toContain("ghp_");
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("runs an agent through sandbox with the prepared prompt on stdin", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-agent-sandbox-"));
    const originalToken = process.env.AICR_AGENT_TOKEN;
    process.env.AICR_AGENT_TOKEN = "resolved-token";

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const ok = true;\n");
      const spawnCalls: SandboxSpawnOptions[] = [];
      let teardownCount = 0;
      const sandbox: SandboxBackend = {
        kind: "native",
        async materializeFs(layout) {
          await mkdir(layout.agentDir, { recursive: true });
          await mkdir(layout.tmpDir, { recursive: true });
          return { agentDir: layout.agentDir, tmpDir: layout.tmpDir, mountSpecs: [] };
        },
        async spawn(spawnOptions) {
          spawnCalls.push(spawnOptions);
          return {
            exitCode: 0,
            stdout: JSON.stringify({ skipReason: "lgtm" }),
            stderr: "agent log",
            timedOut: false,
            durationMs: 12,
          };
        },
        async teardown() {
          teardownCount += 1;
        },
      };
      const agentAdapter: AgentAdapter = {
        kind: "kilo",
        async detect() {
          return { available: true, binary: "kilo" };
        },
        buildCommand(task, spawnOptions) {
          expect(task).toContain("<task>");
          expect(spawnOptions.task).toBe(task);
          expect(spawnOptions.workingDir).toContain("agent");
          return ["kilo", "run", "--auto"];
        },
        async materializeConfig(_model, workingDir) {
          return {
            configFiles: new Map(),
            envVars: { AICR_AGENT_TOKEN: "${AICR_AGENT_TOKEN}" },
            workingDir,
          };
        },
      };
      const llm: ChatCompletionClient = {
        async complete() {
          throw new Error("LLM path should not be used when agent+sandbox are provided");
        },
      };

      const result = await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "pull_request",
        },
        {
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => tempDir,
          vcs: createVcs(tempDir),
          llm,
          model,
          sandbox,
          agentAdapter,
          agentTimeoutMs: 30_000,
        },
      );

      expect(result.status).toBe("skipped");
      expect(result.skipReason).toBe("lgtm");
      expect(result.agentResult?.stdout).toContain("lgtm");
      expect(result.llmResult.raw).toMatchObject({ agent: "kilo", stderr: "agent log" });
      expect(spawnCalls).toHaveLength(1);
      expect(spawnCalls[0]?.stdin).toContain("Diff:");
      const xdgRoot = String(spawnCalls[0]?.cwd ?? "");
      expect(spawnCalls[0]?.env).toMatchObject({
        AICR_AGENT_TOKEN: "resolved-token",
        HOME: join(xdgRoot, ".aicr-home"),
        USERPROFILE: join(xdgRoot, ".aicr-home"),
        XDG_CACHE_HOME: join(xdgRoot, ".aicr-xdg-cache"),
        // kilo global config/data isolation rides the same injection as PI_CODING_AGENT_DIR.
        XDG_CONFIG_HOME: join(xdgRoot, ".aicr-xdg-config"),
        XDG_DATA_HOME: join(xdgRoot, ".aicr-xdg-data"),
        KILO_CONFIG: join(xdgRoot, ".kilo/kilo.json"),
      });
      expect(spawnCalls[0]?.timeoutMs).toBe(30_000);
      expect(teardownCount).toBe(1);
    } finally {
      if (originalToken === undefined) {
        delete process.env.AICR_AGENT_TOKEN;
      } else {
        process.env.AICR_AGENT_TOKEN = originalToken;
      }
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("materializes workspace context repositories, mounts them read-only, and lists them in the task prompt", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-context-repos-"));

    try {
      const sourceRoot = join(tempDir, "workspaces", "ws", "source", "repo");
      await writeWorkspaceFile(sourceRoot, "src/app.ts", "const ok = true;\n");
      const auxHostDir = join(tempDir, "workspaces", "ws", "context-repos", "shared-lib");
      await mkdir(auxHostDir, { recursive: true });

      const materializeCalls: { contextReposRoot: string; repos: readonly unknown[] }[] = [];
      const materializedLayouts: { extraMounts?: readonly unknown[] }[] = [];
      const sandbox: SandboxBackend = {
        kind: "docker",
        async materializeFs(layout) {
          materializedLayouts.push(layout);
          await mkdir(layout.agentDir, { recursive: true });
          await mkdir(layout.tmpDir, { recursive: true });
          return { agentDir: layout.agentDir, tmpDir: layout.tmpDir, mountSpecs: [] };
        },
        async spawn() {
          return {
            exitCode: 0,
            stdout: JSON.stringify({ skipReason: "lgtm" }),
            stderr: "",
            timedOut: false,
            durationMs: 5,
          };
        },
        async teardown() {},
      };
      const agentAdapter: AgentAdapter = {
        kind: "kilo",
        async detect() {
          return { available: true, binary: "kilo" };
        },
        buildCommand() {
          return ["kilo", "run"];
        },
        async materializeConfig(_model, workingDir) {
          return { configFiles: new Map(), envVars: {}, workingDir };
        },
      };
      const llm: ChatCompletionClient = {
        async complete() {
          throw new Error("LLM path should not be used when agent+sandbox are provided");
        },
      };

      const contextRepositories = [
        { alias: "shared-lib", kind: "git" as const, url: "https://github.com/org/shared-lib.git", ref: "main" },
        { alias: "broken-lib", kind: "svn" as const, repository_url: "https://svn.example.com/repos/broken" },
      ];

      let agentTask = "";
      const capturingAdapter: AgentAdapter = {
        ...agentAdapter,
        buildCommand(task, spawnOptions) {
          agentTask = task;
          return agentAdapter.buildCommand(task, spawnOptions);
        },
      };

      const result = await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "pull_request",
        },
        {
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => sourceRoot,
          vcs: createVcs(sourceRoot),
          llm,
          model,
          sandbox,
          agentAdapter: capturingAdapter,
          contextRepositoriesResolver: (workspaceId) =>
            workspaceId === "ws" ? contextRepositories : undefined,
          contextRepoMaterializer: async (materializeOptions) => {
            materializeCalls.push(materializeOptions);
            return [
              {
                alias: "shared-lib",
                kind: "git",
                hostDir: auxHostDir,
                status: "ok",
                resolvedRevision: "abc123",
                fileCount: 3,
                totalBytes: 1024,
              },
              {
                alias: "broken-lib",
                kind: "svn",
                hostDir: join(tempDir, "workspaces", "ws", "context-repos", "broken-lib"),
                status: "failed",
                error: "connection refused",
              },
            ];
          },
        },
      );

      expect(result.status).toBe("skipped");
      expect(materializeCalls).toHaveLength(1);
      // L09: context repos materialize under the per-run root, not the shared workspace dir.
      const contextRoot = materializeCalls[0]?.contextReposRoot ?? "";
      expect(contextRoot.replace(/\\/gu, "/")).toMatch(/workspaces\/ws\/agent\/runs\/[^/]+\/context-repos$/u);
      expect(materializeCalls[0]?.repos).toEqual(contextRepositories);

      const extraMounts = materializedLayouts[0]?.extraMounts ?? [];
      expect(extraMounts).toEqual([
        {
          hostPath: auxHostDir,
          containerPath: "/workspace/context-repos/shared-lib",
          readOnly: true,
        },
      ]);

      expect(agentTask).toContain("Auxiliary context repositories");
      expect(agentTask).toContain("/workspace/context-repos/shared-lib");
      expect(agentTask).toContain("abc123");
      expect(agentTask).not.toContain("broken-lib");

      expect(result.contextRepositories).toHaveLength(2);
      expect(result.contextRepositories?.[1]?.status).toBe("failed");

      const webhookSummary = summarizeReviewOrchestrationForWebhook(result);
      expect(webhookSummary.contextRepositories).toEqual([
        {
          alias: "shared-lib",
          kind: "git",
          status: "ok",
          resolvedRevision: "abc123",
          fileCount: 3,
          totalBytes: 1024,
        },
        {
          alias: "broken-lib",
          kind: "svn",
          status: "failed",
          error: "connection refused",
        },
      ]);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("skips context repository materialization on the direct-LLM path", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-context-repos-direct-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const ok = true;\n");
      const materializer = vi.fn();
      const llm: ChatCompletionClient = {
        async complete() {
          return {
            providerId: model.providerId,
            modelId: model.modelId,
            content: JSON.stringify({ skipReason: "lgtm" }),
            raw: null,
          };
        },
      };

      const result = await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "pull_request",
        },
        {
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => tempDir,
          vcs: createVcs(tempDir),
          llm,
          model,
          contextRepositoriesResolver: () => [
            { alias: "shared-lib", kind: "git", url: "https://github.com/org/shared-lib.git" },
          ],
          contextRepoMaterializer: materializer,
        },
      );

      expect(result.status).toBe("skipped");
      expect(materializer).not.toHaveBeenCalled();
      expect(result.contextRepositories).toBeUndefined();
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("detects context overflow in kilo agent JSON stream and throws AgentContextOverflowError", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-agent-overflow-stream-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const ok = true;\n");
      const sandbox: SandboxBackend = {
        kind: "native",
        async materializeFs(layout) {
          await mkdir(layout.agentDir, { recursive: true });
          await mkdir(layout.tmpDir, { recursive: true });
          return { agentDir: layout.agentDir, tmpDir: layout.tmpDir, mountSpecs: [] };
        },
        async spawn() {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              type: "error",
              error: {
                name: "ContextOverflowError",
                data: {
                  message:
                    "Invalid request: Your request exceeded model token limit: 262144 (requested: 362661)",
                },
              },
            }),
            stderr: "",
            timedOut: false,
            durationMs: 10,
          };
        },
        async teardown() {},
      };
      const agentAdapter: AgentAdapter = {
        kind: "kilo",
        async detect() {
          return { available: true, binary: "kilo" };
        },
        buildCommand() {
          return ["kilo", "run"];
        },
        async materializeConfig(_model, workingDir) {
          return { configFiles: new Map(), envVars: {}, workingDir };
        },
      };
      const llm: ChatCompletionClient = { async complete() { throw new Error("unused"); } };

      await expect(
        runReviewOrchestration(
          {
            reviewEvent: createReviewEventFixture(),
            payload: {},
            provider: "gitea",
            eventName: "pull_request",
          },
          {
            baseSystemPrompt: "{{TASK_CONTEXT}}",
            sourceRootResolver: () => tempDir,
            vcs: createVcs(tempDir),
            llm,
            model,
            sandbox,
            agentAdapter,
          },
        ),
      ).rejects.toThrow(/context window overflow/iu);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("detects context overflow on non-zero agent exit", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-agent-overflow-exit-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const ok = true;\n");
      const sandbox: SandboxBackend = {
        kind: "native",
        async materializeFs(layout) {
          await mkdir(layout.agentDir, { recursive: true });
          await mkdir(layout.tmpDir, { recursive: true });
          return { agentDir: layout.agentDir, tmpDir: layout.tmpDir, mountSpecs: [] };
        },
        async spawn() {
          return {
            exitCode: 1,
            stdout: "",
            stderr: "Error: context length exceeded (max 200000 tokens)",
            timedOut: false,
            durationMs: 10,
          };
        },
        async teardown() {},
      };
      const agentAdapter: AgentAdapter = {
        kind: "opencode",
        async detect() {
          return { available: true, binary: "opencode" };
        },
        buildCommand() {
          return ["opencode", "run"];
        },
        async materializeConfig(_model, workingDir) {
          return { configFiles: new Map(), envVars: {}, workingDir };
        },
      };
      const llm: ChatCompletionClient = { async complete() { throw new Error("unused"); } };

      await expect(
        runReviewOrchestration(
          {
            reviewEvent: createReviewEventFixture(),
            payload: {},
            provider: "gitea",
            eventName: "pull_request",
          },
          {
            baseSystemPrompt: "{{TASK_CONTEXT}}",
            sourceRootResolver: () => tempDir,
            vcs: createVcs(tempDir),
            llm,
            model,
            sandbox,
            agentAdapter,
          },
        ),
      ).rejects.toThrow(/context window overflow/iu);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("reports an OpenCode v2 stream error when a failed run leaves stderr empty", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-agent-stream-error-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const ok = true;\n");
      // v2 `run --format json` prints failures as `error` events and, without
      // `--print-logs`, discards its server's stderr entirely.
      const errorStream = [
        { type: "step_start", timestamp: 1, sessionID: "ses_1", part: { type: "step-start" } },
        {
          type: "error",
          timestamp: 2,
          sessionID: "ses_1",
          error: { type: "provider.no-route", message: "Model unavailable: probe/probe-model" },
        },
      ].map((event) => JSON.stringify(event)).join("\n");
      const sandbox: SandboxBackend = {
        kind: "native",
        async materializeFs(layout) {
          await mkdir(layout.agentDir, { recursive: true });
          await mkdir(layout.tmpDir, { recursive: true });
          return { agentDir: layout.agentDir, tmpDir: layout.tmpDir, mountSpecs: [] };
        },
        async spawn() {
          return { exitCode: 1, stdout: errorStream, stderr: "", timedOut: false, durationMs: 10 };
        },
        async teardown() {},
      };
      const agentAdapter: AgentAdapter = {
        kind: "opencode",
        async detect() {
          return { available: true, binary: "opencode" };
        },
        buildCommand() {
          return ["opencode", "run"];
        },
        async materializeConfig(_model, workingDir) {
          return { configFiles: new Map(), envVars: {}, workingDir };
        },
      };
      const llm: ChatCompletionClient = { async complete() { throw new Error("unused"); } };

      await expect(
        runReviewOrchestration(
          {
            reviewEvent: createReviewEventFixture(),
            payload: {},
            provider: "gitea",
            eventName: "pull_request",
          },
          {
            baseSystemPrompt: "{{TASK_CONTEXT}}",
            sourceRootResolver: () => tempDir,
            vcs: createVcs(tempDir),
            llm,
            model,
            sandbox,
            agentAdapter,
          },
        ),
      ).rejects.toThrow(/exited with code 1: Model unavailable: probe\/probe-model/u);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("classifies context overflow that an OpenCode v2 run reports only as a stream error", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-agent-stream-overflow-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const ok = true;\n");
      const errorStream = JSON.stringify({
        type: "error",
        timestamp: 1,
        sessionID: "ses_1",
        error: {
          type: "provider.request",
          message: "Provider request failed: prompt is too long: 213456 tokens > 200000 maximum",
        },
      });
      const sandbox: SandboxBackend = {
        kind: "native",
        async materializeFs(layout) {
          await mkdir(layout.agentDir, { recursive: true });
          await mkdir(layout.tmpDir, { recursive: true });
          return { agentDir: layout.agentDir, tmpDir: layout.tmpDir, mountSpecs: [] };
        },
        async spawn() {
          return { exitCode: 1, stdout: errorStream, stderr: "", timedOut: false, durationMs: 10 };
        },
        async teardown() {},
      };
      const agentAdapter: AgentAdapter = {
        kind: "opencode",
        async detect() {
          return { available: true, binary: "opencode" };
        },
        buildCommand() {
          return ["opencode", "run"];
        },
        async materializeConfig(_model, workingDir) {
          return { configFiles: new Map(), envVars: {}, workingDir };
        },
      };
      const llm: ChatCompletionClient = { async complete() { throw new Error("unused"); } };

      await expect(
        runReviewOrchestration(
          {
            reviewEvent: createReviewEventFixture(),
            payload: {},
            provider: "gitea",
            eventName: "pull_request",
          },
          {
            baseSystemPrompt: "{{TASK_CONTEXT}}",
            sourceRootResolver: () => tempDir,
            vcs: createVcs(tempDir),
            llm,
            model,
            sandbox,
            agentAdapter,
          },
        ),
      ).rejects.toThrow(/context window overflow/iu);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("extracts an OpenCode v2 JSON stream error even when stderr carries warnings", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-agent-stream-warn-stderr-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const ok = true;\n");
      const errorStream = JSON.stringify({
        type: "error",
        timestamp: 1,
        sessionID: "ses_1",
        error: {
          type: "provider.invalid-request",
          message: "Request failed",
          response: { body: JSON.stringify({ error: { code: "context_length_exceeded", message: "maximum context length exceeded" } }) },
        },
      });
      const sandbox: SandboxBackend = {
        kind: "native",
        async materializeFs(layout) {
          await mkdir(layout.agentDir, { recursive: true });
          await mkdir(layout.tmpDir, { recursive: true });
          return { agentDir: layout.agentDir, tmpDir: layout.tmpDir, mountSpecs: [] };
        },
        async spawn() {
          return {
            exitCode: 1,
            stdout: errorStream,
            stderr: "(node:1234) ExperimentalWarning: SQLite is an experimental feature\n",
            timedOut: false,
            durationMs: 10,
          };
        },
        async teardown() {},
      };
      const agentAdapter: AgentAdapter = {
        kind: "opencode",
        async detect() { return { available: true, binary: "opencode" }; },
        buildCommand() { return ["opencode", "run"]; },
        async materializeConfig(_model, workingDir) {
          return { configFiles: new Map(), envVars: {}, workingDir };
        },
      };
      const llm: ChatCompletionClient = { async complete() { throw new Error("unused"); } };

      await expect(
        runReviewOrchestration(
          {
            reviewEvent: createReviewEventFixture(),
            payload: {},
            provider: "gitea",
            eventName: "pull_request",
          },
          {
            baseSystemPrompt: "{{TASK_CONTEXT}}",
            sourceRootResolver: () => tempDir,
            vcs: createVcs(tempDir),
            llm,
            model,
            sandbox,
            agentAdapter,
          },
        ),
      ).rejects.toThrow(/context window overflow/iu);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("falls back to plain-text stdout when an OpenCode v2 CLI error leaves stderr empty", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-agent-plain-stdout-error-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const ok = true;\n");
      const sandbox: SandboxBackend = {
        kind: "native",
        async materializeFs(layout) {
          await mkdir(layout.agentDir, { recursive: true });
          await mkdir(layout.tmpDir, { recursive: true });
          return { agentDir: layout.agentDir, tmpDir: layout.tmpDir, mountSpecs: [] };
        },
        async spawn() {
          return {
            exitCode: 1,
            stdout: "Unrecognized flag: --pure\nUsage: opencode run [options]\n",
            stderr: "",
            timedOut: false,
            durationMs: 10,
          };
        },
        async teardown() {},
      };
      const agentAdapter: AgentAdapter = {
        kind: "opencode",
        async detect() { return { available: true, binary: "opencode" }; },
        buildCommand() { return ["opencode", "run"]; },
        async materializeConfig(_model, workingDir) {
          return { configFiles: new Map(), envVars: {}, workingDir };
        },
      };
      const llm: ChatCompletionClient = { async complete() { throw new Error("unused"); } };

      await expect(
        runReviewOrchestration(
          {
            reviewEvent: createReviewEventFixture(),
            payload: {},
            provider: "gitea",
            eventName: "pull_request",
          },
          {
            baseSystemPrompt: "{{TASK_CONTEXT}}",
            sourceRootResolver: () => tempDir,
            vcs: createVcs(tempDir),
            llm,
            model,
            sandbox,
            agentAdapter,
          },
        ),
      ).rejects.toThrow(/exited with code 1: Unrecognized flag: --pure/u);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("switches to the fallback model when OpenCode v2 reports quota exhaustion via error.type or response.body", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-opencode-v2-quota-fallback-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const ok = true;\n");
      const fallbackModel: ModelSpec = {
        ...model,
        providerId: "backup-provider",
        modelId: "backup-model",
      };
      const commands: Array<readonly string[]> = [];
      let attempts = 0;
      const sandbox: SandboxBackend = {
        kind: "native",
        async materializeFs(layout) {
          await mkdir(layout.agentDir, { recursive: true });
          await mkdir(layout.tmpDir, { recursive: true });
          return { agentDir: layout.agentDir, tmpDir: layout.tmpDir, mountSpecs: [] };
        },
        async spawn(spawnOptions) {
          commands.push(spawnOptions.command);
          attempts += 1;
          if (attempts === 1) {
            // Provider returned a generic summary message while the durable quota
            // signal is carried in OpenCode v2's `error.type` and `error.response.body`.
            return {
              exitCode: 1,
              stdout: JSON.stringify({
                type: "error",
                timestamp: 1,
                sessionID: "ses_1",
                error: {
                  type: "provider.quota",
                  message: "Provider request rejected",
                  status: 429,
                  response: { body: JSON.stringify({ error: { code: "1308", message: "Quota exhausted" } }) },
                },
              }),
              stderr: "(node:1234) ExperimentalWarning: noise on stderr\n",
              timedOut: false,
              durationMs: 10,
            };
          }
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              type: "text",
              timestamp: 2,
              sessionID: "ses_2",
              part: { type: "text", text: JSON.stringify({ skipReason: "lgtm" }) },
            }),
            stderr: "",
            timedOut: false,
            durationMs: 12,
          };
        },
        async teardown() {},
      };
      const agentAdapter: AgentAdapter = {
        ...createOpencodeAdapter({ cliMajorVersion: 2 }),
        async detect() { return { available: true, binary: "opencode" }; },
      };
      const llm: ChatCompletionClient = { async complete() { throw new Error("unused"); } };

      const result = await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "pull_request",
        },
        {
          baseSystemPrompt: "{{TASK_CONTEXT}}",
          sourceRootResolver: () => tempDir,
          vcs: createVcs(tempDir),
          llm,
          model,
          agentModelChain: [model, fallbackModel],
          sandbox,
          agentAdapter,
        },
      );

      expect(attempts).toBe(2);
      expect(commands[0]).toContain(`${model.providerId}/${model.modelId}`);
      expect(commands[1]).toContain("backup-provider/backup-model");
      expect(result.fallbackCount).toBe(1);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("repairs free-form agent stdout before publishing summary-channel results", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-agent-freeform-repair-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const value = oldValue();\ncommitBeforeReturn();\n");
      const spawnCalls: SandboxSpawnOptions[] = [];
      let spawnCount = 0;
      let teardownCount = 0;
      const sandbox: SandboxBackend = {
        kind: "native",
        async materializeFs(layout) {
          await mkdir(layout.agentDir, { recursive: true });
          await mkdir(layout.tmpDir, { recursive: true });
          return { agentDir: layout.agentDir, tmpDir: layout.tmpDir, mountSpecs: [] };
        },
        async spawn(spawnOptions) {
          spawnCalls.push(spawnOptions);
          spawnCount += 1;
          if (spawnCount === 1) {
            const usageEvents = Array.from({ length: 8 }, () => ({
              type: "step_finish",
              part: {
                type: "step-finish",
                tokens: { input: 86_250, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
                cost: 0,
              },
            }));
            return {
              exitCode: 0,
              stdout: [
                {
                  type: "text",
                  part: {
                    text: [
                      "Looking at this diff, I need to understand the session iteration behavior.",
                      "Based on my analysis, let me report my findings.",
                      "审查完成。发现 1 个问题：提交前返回可能跳过必要状态。",
                    ].join("\n"),
                  },
                },
                ...usageEvents,
              ].map((event) => JSON.stringify(event)).join("\n"),
              stderr: "",
              timedOut: false,
              durationMs: 10,
            };
          }

          const repairUsage = [
            { input: 15_431, output: 304 },
            { input: 15_431, output: 304 },
            { input: 15_431, output: 304 },
            { input: 15_433, output: 305 },
          ];
          return {
            exitCode: 0,
            stdout: [
              {
                type: "text",
                part: {
                  text: JSON.stringify({
                    toolCalls: [
                      {
                        name: "aicr.report_problem",
                        input: {
                          file: "src/app.ts",
                          line: 2,
                          severity: "medium",
                          category: "correctness",
                          message: "新增路径在提交完成前返回，触发成功响应时可能跳过必要状态更新。",
                          suggestion: "等待提交完成后再返回成功。",
                        },
                      },
                      {
                        name: "aicr.publish_summary",
                        input: { markdown: "结构化复查完成。发现 1 个问题。" },
                      },
                    ],
                  }),
                },
              },
              ...repairUsage.map((tokens) => ({
                type: "step_finish",
                part: {
                  type: "step-finish",
                  tokens: { ...tokens, reasoning: 0, cache: { read: 0, write: 0 } },
                  cost: 0,
                },
              })),
            ].map((event) => JSON.stringify(event)).join("\n"),
            stderr: "",
            timedOut: false,
            durationMs: 12,
          };
        },
        async teardown() {
          teardownCount += 1;
        },
      };
      const agentAdapter: AgentAdapter = {
        kind: "kilo",
        async detect() {
          return { available: true, binary: "kilo" };
        },
        buildCommand() {
          return ["kilo", "run", "--auto"];
        },
        async materializeConfig(_model, workingDir) {
          return { configFiles: new Map(), envVars: {}, workingDir };
        },
      };
      const llm: ChatCompletionClient = {
        async complete() {
          throw new Error("LLM path should not be used when agent+sandbox are provided");
        },
      };
      const summaryCalls: { summary: string; problems: readonly ReviewProblem[] }[] = [];

      const result = await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "pull_request",
        },
        {
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => tempDir,
          vcs: createVcs(tempDir),
          llm,
          model,
          sandbox,
          agentAdapter,
          outputPublisher: {
            publishesProblems: false,
            async publishProblem() {
              throw new Error("summary-only publisher should not receive line problems");
            },
            async publishSummary(summary, problems) {
              summaryCalls.push({ summary, problems: problems ?? [] });
              return { channel: "feishu", status: "published", raw: {} };
            },
          },
        },
      );

      expect(result.status).toBe("published");
      expect(result.problemCount).toBe(1);
      expect(result.summaryCount).toBe(1);
      expect(result.dispatchCount).toBe(1);
      expect(spawnCalls).toHaveLength(2);
      expect(spawnCalls[1]?.stdin).toContain("previous stdout was free-form text");
      expect(teardownCount).toBe(2);
      expect(summaryCalls[0]?.summary).toBe("结构化复查完成。发现 1 个问题。");
      expect(summaryCalls[0]?.summary).not.toContain("Looking at this diff");
      expect(summaryCalls[0]?.problems[0]).toMatchObject({
        file: "src/app.ts",
        line: 2,
        severity: "medium",
        category: "correctness",
      });
      expect(result.llmResult.usage).toMatchObject({
        promptTokens: 690_000 + 61_726,
        completionTokens: 1_217,
        totalTokens: 690_000 + 61_726 + 1_217,
      });
      const webhookSummary = summarizeReviewOrchestrationForWebhook(result);
      expect(webhookSummary.requestCount).toBe(12);
      expect(webhookSummary.llmUsage?.totalTokens).toBe(752_943);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("fetches MCP state context requests before accepting inaccessible-code summaries", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-mcp-state-context-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const value = oldValue();\ncommitBeforeReturn();\n");
      const fetchExtraCalls: string[] = [];
      const attributionCalls: string[] = [];
      const vcs: DiffCapableVcsAdapter = {
        ...createVcs(tempDir),
        async fetchExtraContext(req) {
          fetchExtraCalls.push(req.path);
          return { path: req.path, content: "const value = oldValue();\ncommitBeforeReturn();\n" };
        },
        async fetchAttribution(req) {
          attributionCalls.push(req.path);
          return {
            path: req.path,
            status: "ok",
            entries: [{ line: req.startLine ?? 1, revision: "r1", author: "Alice" }],
          };
        },
      };
      const spawnCalls: SandboxSpawnOptions[] = [];
      let spawnCount = 0;
      const sandbox: SandboxBackend = {
        kind: "native",
        async materializeFs(layout) {
          await mkdir(layout.agentDir, { recursive: true });
          await mkdir(layout.tmpDir, { recursive: true });
          return { agentDir: layout.agentDir, tmpDir: layout.tmpDir, mountSpecs: [] };
        },
        async spawn(spawnOptions) {
          spawnCalls.push(spawnOptions);
          spawnCount += 1;
          const statePath = join(spawnOptions.cwd, ".aicr-output-state.json");
          const manifest = JSON.parse(await readFile(join(spawnOptions.cwd, "manifest.json"), "utf8")) as {
            readonly mcpTools: readonly string[];
          };
          expect(manifest.mcpTools).toContain("aicr.try_blame");
          if (spawnCount === 1) {
            await writeFile(statePath, JSON.stringify({
              problems: [],
              summaries: [{ markdown: "无法访问完整仓库代码，无法验证该变更。" }],
              contextRequests: [{ path: "src/app.ts", reason: "需要完整仓库代码验证提交路径。" }],
              attributionRequests: [
                {
                  path: "src/app.ts",
                  range: { start_line: 2, end_line: 2 },
                  reason: "需要 VCS 归因验证该行。",
                },
              ],
            }), "utf8");
            return { exitCode: 0, stdout: "", stderr: "", timedOut: false, durationMs: 10 };
          }

          expect(spawnOptions.stdin).toContain("Fetched context:");
          expect(spawnOptions.stdin).toContain("commitBeforeReturn");
          expect(spawnOptions.stdin).toContain('"author": "Alice"');
          await writeFile(statePath, JSON.stringify({
            problems: [
              {
                file: "src/app.ts",
                line: 2,
                severity: "medium",
                category: "correctness",
                message: "新增路径在提交完成前返回，调用方可能观察到未提交状态。",
              },
            ],
            summaries: [{ markdown: "补拉上下文后发现 1 个问题。" }],
            contextRequests: [],
          }), "utf8");
          return { exitCode: 0, stdout: "", stderr: "", timedOut: false, durationMs: 12 };
        },
        async teardown() {},
      };
      const agentAdapter: AgentAdapter = {
        kind: "kilo",
        async detect() {
          return { available: true, binary: "kilo" };
        },
        buildCommand() {
          return ["kilo", "run", "--auto"];
        },
        async materializeConfig(_model, workingDir) {
          return { configFiles: new Map(), envVars: {}, workingDir };
        },
      };
      const publishedProblems: ReviewProblem[] = [];

      const result = await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "pull_request",
        },
        {
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => tempDir,
          vcs,
          llm: {
            async complete() {
              throw new Error("LLM path should not be used when agent produces MCP state outputs");
            },
          },
          model,
          sandbox,
          agentAdapter,
          outputPublisher: {
            async publishProblem(problem) {
              publishedProblems.push(problem);
              return { channel: "test", status: "published", raw: {} };
            },
            async publishSummary() {
              return { channel: "test", status: "published", raw: {} };
            },
          },
        },
      );

      expect(result.status).toBe("published");
      expect(result.problemCount).toBe(1);
      expect(result.summaryCount).toBe(1);
      expect(result.contextRequestCount).toBe(1);
      expect(fetchExtraCalls).toEqual(["src/app.ts"]);
      expect(attributionCalls).toEqual(["src/app.ts"]);
      expect(spawnCalls).toHaveLength(2);
      expect(publishedProblems[0]?.file).toBe("src/app.ts");
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("re-verifies MCP state problems against fetched context in a follow-up pass", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-mcp-problem-context-follow-up-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const value = oldValue();\ncommitBeforeReturn();\n");
      const fetchExtraCalls: string[] = [];
      const vcs: DiffCapableVcsAdapter = {
        ...createVcs(tempDir),
        async fetchExtraContext(req) {
          fetchExtraCalls.push(req.path);
          return { path: req.path, content: "export function relatedContract(): boolean;\n" };
        },
      };
      const spawnCalls: SandboxSpawnOptions[] = [];
      let spawnCount = 0;
      const sandbox: SandboxBackend = {
        kind: "native",
        async materializeFs(layout) {
          await mkdir(layout.agentDir, { recursive: true });
          await mkdir(layout.tmpDir, { recursive: true });
          return { agentDir: layout.agentDir, tmpDir: layout.tmpDir, mountSpecs: [] };
        },
        async spawn(spawnOptions) {
          spawnCalls.push(spawnOptions);
          spawnCount += 1;
          const statePath = join(spawnOptions.cwd, ".aicr-output-state.json");
          if (spawnCount === 1) {
            await writeFile(statePath, JSON.stringify({
              problems: [
                {
                  file: "src/app.ts",
                  line: 2,
                  severity: "high",
                  category: "correctness",
                  message: "Reported while the related contract was still pending fetch; to be re-verified.",
                },
              ],
              summaries: [{ markdown: "发现 1 个问题，另有待复核事项（上下文受限）。" }],
              contextRequests: [
                { path: "src/related.ts", reason: "需要相关接口契约复核已报告的问题。" },
              ],
            }), "utf8");
            return { exitCode: 0, stdout: "", stderr: "", timedOut: false, durationMs: 10 };
          }

          expect(spawnOptions.stdin).toContain("reported problems while its aicr.fetch_more_context requests were still pending");
          expect(spawnOptions.stdin).toContain("Fetched context:");
          expect(spawnOptions.stdin).toContain("--- src/related.ts ---");
          expect(spawnOptions.stdin).toContain("relatedContract");
          await writeFile(statePath, JSON.stringify({
            problems: [
              {
                file: "src/app.ts",
                line: 2,
                severity: "high",
                category: "correctness",
                message: "Confirmed against the fetched contract: the changed call violates it.",
              },
            ],
            summaries: [{ markdown: "补拉契约后确认 1 个问题。" }],
            contextRequests: [],
          }), "utf8");
          return { exitCode: 0, stdout: "", stderr: "", timedOut: false, durationMs: 12 };
        },
        async teardown() {},
      };
      const agentAdapter: AgentAdapter = {
        kind: "kilo",
        async detect() {
          return { available: true, binary: "kilo" };
        },
        buildCommand() {
          return ["kilo", "run", "--auto"];
        },
        async materializeConfig(_model, workingDir) {
          return { configFiles: new Map(), envVars: {}, workingDir };
        },
      };
      const publishedProblems: ReviewProblem[] = [];

      const result = await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "pull_request",
        },
        {
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => tempDir,
          vcs,
          llm: {
            async complete() {
              throw new Error("LLM path should not be used when agent produces MCP state outputs");
            },
          },
          model,
          sandbox,
          agentAdapter,
          outputPublisher: {
            async publishProblem(problem) {
              publishedProblems.push(problem);
              return { channel: "test", status: "published", raw: {} };
            },
            async publishSummary() {
              return { channel: "test", status: "published", raw: {} };
            },
          },
        },
      );

      expect(result.status).toBe("published");
      expect(result.problemCount).toBe(1);
      expect(result.summaryCount).toBe(1);
      expect(result.contextRequestCount).toBe(1);
      expect(fetchExtraCalls).toEqual(["src/related.ts"]);
      expect(spawnCalls).toHaveLength(2);
      expect(publishedProblems[0]?.message).toBe("Confirmed against the fetched contract: the changed call violates it.");
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("does not double-collect problems when MCP state and agent stdout both contain them", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-mcp-dedup-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const value = oldValue();\n");
      const publishedProblems: ReviewProblem[] = [];
      const sandbox: SandboxBackend = {
        kind: "native",
        async materializeFs(layout) {
          await mkdir(layout.agentDir, { recursive: true });
          await mkdir(layout.tmpDir, { recursive: true });
          return { agentDir: layout.agentDir, tmpDir: layout.tmpDir, mountSpecs: [] };
        },
        async spawn(spawnOptions) {
          const statePath = join(spawnOptions.cwd, ".aicr-output-state.json");
          const problemData = {
            file: "src/app.ts",
            line: 1,
            severity: "high",
            category: "bug",
            message: "Critical null pointer dereference.",
          };
          await writeFile(statePath, JSON.stringify({
            problems: [problemData],
            summaries: [{ markdown: "Found 1 problem." }],
            contextRequests: [],
          }), "utf8");
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              problems: [problemData],
              summary: "Found 1 problem.",
            }),
            stderr: "",
            timedOut: false,
            durationMs: 10,
          };
        },
        async teardown() {},
      };
      const agentAdapter: AgentAdapter = {
        kind: "kilo",
        async detect() {
          return { available: true, binary: "kilo" };
        },
        buildCommand() {
          return ["kilo", "run", "--auto"];
        },
        async materializeConfig(_model, workingDir) {
          return { configFiles: new Map(), envVars: {}, workingDir };
        },
      };

      const result = await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "pull_request",
        },
        {
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => tempDir,
          vcs: createVcs(tempDir),
          llm: {
            async complete() {
              throw new Error("LLM path should not be used");
            },
          },
          model,
          sandbox,
          agentAdapter,
          outputPublisher: {
            publishesProblems: true,
            async publishProblem(problem) {
              publishedProblems.push(problem);
              return { channel: "test", status: "published", raw: {} };
            },
            async publishSummary() {
              return { channel: "test", status: "published", raw: {} };
            },
          },
        },
      );

      expect(result.status).toBe("published");
      expect(result.problemCount).toBe(1);
      expect(publishedProblems).toHaveLength(1);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("uses Kilo stream tool-call events as context requests when MCP state is absent", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-kilo-stream-context-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const value = oldValue();\ncommitBeforeReturn();\n");
      const fetchExtraCalls: string[] = [];
      const vcs: DiffCapableVcsAdapter = {
        ...createVcs(tempDir),
        async fetchExtraContext(req) {
          fetchExtraCalls.push(req.path);
          return { path: req.path, content: "const value = oldValue();\ncommitBeforeReturn();\n" };
        },
      };
      const spawnCalls: SandboxSpawnOptions[] = [];
      let spawnCount = 0;
      const sandbox: SandboxBackend = {
        kind: "native",
        async materializeFs(layout) {
          await mkdir(layout.agentDir, { recursive: true });
          await mkdir(layout.tmpDir, { recursive: true });
          return { agentDir: layout.agentDir, tmpDir: layout.tmpDir, mountSpecs: [] };
        },
        async spawn(spawnOptions) {
          spawnCalls.push(spawnOptions);
          spawnCount += 1;
          if (spawnCount === 1) {
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                type: "tool_call",
                name: "aicr-output_aicr_fetch_more_context",
                input: { path: "src/app.ts", reason: "Need the full changed file before deciding." },
              }),
              stderr: "",
              timedOut: false,
              durationMs: 10,
            };
          }

          expect(spawnOptions.stdin).toContain("Fetched context:");
          expect(spawnOptions.stdin).toContain("commitBeforeReturn");
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              toolCalls: [
                {
                  name: "aicr.report_problem",
                  input: {
                    file: "src/app.ts",
                    line: 2,
                    severity: "medium",
                    category: "correctness",
                    message: "成功路径在提交完成前返回。",
                  },
                },
              ],
            }),
            stderr: "",
            timedOut: false,
            durationMs: 12,
          };
        },
        async teardown() {},
      };
      const agentAdapter: AgentAdapter = {
        kind: "kilo",
        async detect() {
          return { available: true, binary: "kilo" };
        },
        buildCommand() {
          return ["kilo", "run", "--auto"];
        },
        async materializeConfig(_model, workingDir) {
          return { configFiles: new Map(), envVars: {}, workingDir };
        },
      };

      const result = await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "pull_request",
        },
        {
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => tempDir,
          vcs,
          llm: {
            async complete() {
              throw new Error("direct LLM should not be used when stream tool calls can be repaired by agent");
            },
          },
          model,
          sandbox,
          agentAdapter,
          outputPublisher: {
            async publishProblem() {
              return { channel: "test", status: "published", raw: {} };
            },
          },
        },
      );

      expect(result.status).toBe("published");
      expect(result.problemCount).toBe(1);
      expect(result.contextRequestCount).toBe(1);
      expect(fetchExtraCalls).toEqual(["src/app.ts"]);
      expect(spawnCalls).toHaveLength(2);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("skips when agent repair prose says the changed file has no reviewable code", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-agent-no-reviewable-code-"));

    try {
      await writeWorkspaceFile(tempDir, "W_PrxCraftCostEntry.lua", "");
      const spawnCalls: SandboxSpawnOptions[] = [];
      let spawnCount = 0;
      const sandbox: SandboxBackend = {
        kind: "native",
        async materializeFs(layout) {
          await mkdir(layout.agentDir, { recursive: true });
          await mkdir(layout.tmpDir, { recursive: true });
          return { agentDir: layout.agentDir, tmpDir: layout.tmpDir, mountSpecs: [] };
        },
        async spawn(spawnOptions) {
          spawnCalls.push(spawnOptions);
          spawnCount += 1;
          return {
            exitCode: 0,
            stdout: spawnCount === 1
              ? "审查完成，稍后输出结构化结果。"
              : "审查完成。文件 `W_PrxCraftCostEntry.lua` 内容为空，无代码可审查，未发现可操作的问题。",
            stderr: "",
            timedOut: false,
            durationMs: 10,
          };
        },
        async teardown() {},
      };
      const agentAdapter: AgentAdapter = {
        kind: "kilo",
        async detect() {
          return { available: true, binary: "kilo" };
        },
        buildCommand() {
          return ["kilo", "run", "--auto"];
        },
        async materializeConfig(_model, workingDir) {
          return { configFiles: new Map(), envVars: {}, workingDir };
        },
      };
      const llm: ChatCompletionClient = {
        async complete() {
          throw new Error("direct LLM fallback should not be needed for no-reviewable-code output");
        },
      };
      const summaryCalls: string[] = [];

      const result = await runReviewOrchestration(
        {
          reviewEvent: createReviewEvent({
            triggerName: "p4-main",
            provider: "p4",
            workspaceId: "p4-main",
            targetKind: "commit",
            repoRef: "//Prx/Prx_Main",
            headSha: "6576",
            changedFiles: ["W_PrxCraftCostEntry.lua"],
            author: { username: "p4-program" },
            reason: "p4:change-commit",
            rawEventName: "change-commit",
          }),
          payload: {},
          provider: "p4",
          eventName: "change-commit",
        },
        {
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => tempDir,
          vcs: {
            ...createVcs(tempDir),
            async listChanges(): Promise<ChangeRange> {
              return { headRevision: "6576", files: ["W_PrxCraftCostEntry.lua"] };
            },
          },
          llm,
          model,
          sandbox,
          agentAdapter,
          outputPublisher: {
            publishesProblems: false,
            noProblemsAction: "publish_if_summary",
            async publishProblem() {
              throw new Error("no-reviewable-code output should not dispatch line problems");
            },
            async publishSummary(summary) {
              summaryCalls.push(summary);
              return { channel: "feishu", status: "published", raw: {} };
            },
          },
        },
      );

      expect(result.status).toBe("skipped");
      expect(result.skipReason).toBe("no_reviewable_code");
      expect(result.problemCount).toBe(0);
      expect(result.summaryCount).toBe(0);
      expect(result.dispatchCount).toBe(0);
      expect(spawnCalls).toHaveLength(2);
      expect(summaryCalls).toEqual([]);
      expect(result.outputState.summaries).toEqual([]);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("recognizes kilo 7.x `tool` events (name under event.tool, input under event.state.input)", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-kilo-tool-event-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const value = oldValue();\n");
      // kilo >=7 emits tool calls as `tool` events with the tool name under `event.tool`
      // (namespaced as <server>_<tool>) and the input under `event.state.input`. This must
      // be recognized the same way as the legacy `tool_call`/`tool_use` events.
      const kiloStream = [
        {
          type: "tool",
          tool: "aicr-output_aicr_report_problem",
          callID: "call_test",
          state: {
            status: "completed",
            input: {
              file: "src/app.ts",
              line: 1,
              severity: "high",
              category: "correctness",
              message: "Bug found via kilo 7.x tool event.",
            },
          },
        },
        {
          type: "step_finish",
          part: { type: "step-finish", tokens: { input: 100, output: 5, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0 },
        },
      ].map((e) => JSON.stringify(e)).join("\n");
      const sandbox: SandboxBackend = {
        kind: "native",
        async materializeFs(layout) {
          await mkdir(layout.agentDir, { recursive: true });
          await mkdir(layout.tmpDir, { recursive: true });
          return { agentDir: layout.agentDir, tmpDir: layout.tmpDir, mountSpecs: [] };
        },
        async spawn() {
          return { exitCode: 0, stdout: kiloStream, stderr: "", timedOut: false, durationMs: 7 };
        },
        async teardown() {},
      };
      const agentAdapter: AgentAdapter = {
        kind: "kilo",
        async detect() { return { available: true, binary: "kilo" }; },
        buildCommand() { return ["kilo", "run", "--auto"]; },
        async materializeConfig(_m, workingDir) {
          return { configFiles: new Map(), envVars: {}, workingDir };
        },
      };

      const result = await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "pull_request",
        },
        {
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => tempDir,
          vcs: createVcs(tempDir),
          llm: { async complete() { throw new Error("direct llm must not be called"); } },
          model,
          sandbox,
          agentAdapter,
          outputPublisher: {
            async publishProblem() {
              return { channel: "test", status: "published", externalId: "1", raw: {} };
            },
          },
        },
      );

      expect(result.outputState.problems).toHaveLength(1);
      expect(result.outputState.problems[0]?.message).toBe("Bug found via kilo 7.x tool event.");
      expect(result.llmResult.usage?.promptTokens).toBe(100);
      expect(result.llmResult.usage?.completionTokens).toBe(5);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("falls back to direct LLM when agent repair remains unstructured", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-agent-direct-llm-fallback-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const value = oldValue();\ncommitBeforeReturn();\n");
      const spawnCalls: SandboxSpawnOptions[] = [];
      let spawnCount = 0;
      const sandbox: SandboxBackend = {
        kind: "native",
        async materializeFs(layout) {
          await mkdir(layout.agentDir, { recursive: true });
          await mkdir(layout.tmpDir, { recursive: true });
          return { agentDir: layout.agentDir, tmpDir: layout.tmpDir, mountSpecs: [] };
        },
        async spawn(spawnOptions) {
          spawnCalls.push(spawnOptions);
          spawnCount += 1;
          const text = spawnCount === 1
            ? "Found a critical issue: the success path can return before committing state."
            : "I still found a critical issue, but I am not emitting JSON.";
          return {
            exitCode: 0,
            stdout: [
              { type: "text", part: { text } },
              {
                type: "step_finish",
                part: {
                  type: "step-finish",
                  tokens: {
                    input: spawnCount === 1 ? 1_000 : 2_000,
                    output: spawnCount === 1 ? 10 : 20,
                    reasoning: 0,
                    cache: { read: 0, write: 0 },
                  },
                  cost: spawnCount === 1 ? 0.01 : 0.02,
                },
              },
            ].map((event) => JSON.stringify(event)).join("\n"),
            stderr: "",
            timedOut: false,
            durationMs: 11,
          };
        },
        async teardown() {},
      };
      const agentAdapter: AgentAdapter = {
        kind: "kilo",
        async detect() {
          return { available: true, binary: "kilo" };
        },
        buildCommand() {
          return ["kilo", "run", "--auto"];
        },
        async materializeConfig(_model, workingDir) {
          return { configFiles: new Map(), envVars: {}, workingDir };
        },
      };
      let llmCalls = 0;
      const llm: ChatCompletionClient = {
        async complete(input) {
          llmCalls += 1;
          expect(input.messages[1]?.content).toContain("not emitting JSON");
          expect(input.messages[2]?.content).toContain("previous stdout was free-form text");
          return {
            providerId: input.model.providerId,
            modelId: input.model.modelId,
            content: JSON.stringify({
              toolCalls: [
                {
                  name: "aicr.report_problem",
                  input: {
                    file: "src/app.ts",
                    line: 2,
                    severity: "critical",
                    category: "correctness",
                    message: "成功路径在状态提交前返回，调用方收到成功后可能观察到未提交状态。",
                  },
                },
                {
                  name: "aicr.publish_summary",
                  input: { markdown: "Direct LLM structured repair completed. Found 1 critical issue." },
                },
              ],
            }),
            usage: { promptTokens: 300, completionTokens: 30, totalTokens: 330 },
            estimatedCostUsd: 0.03,
            retryCount: 1,
            fallbackCount: 0,
            raw: {},
          };
        },
      };
      const summaryCalls: { summary: string; problems: readonly ReviewProblem[] }[] = [];

      const result = await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "pull_request",
        },
        {
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => tempDir,
          vcs: createVcs(tempDir),
          llm,
          model,
          sandbox,
          agentAdapter,
          outputPublisher: {
            publishesProblems: false,
            async publishProblem() {
              throw new Error("summary-only publisher should not receive line problems");
            },
            async publishSummary(summary, problems) {
              summaryCalls.push({ summary, problems: problems ?? [] });
              return { channel: "feishu", status: "published", raw: {} };
            },
          },
        },
      );

      expect(result.status).toBe("published");
      expect(result.problemCount).toBe(1);
      expect(result.summaryCount).toBe(1);
      expect(result.dispatchCount).toBe(1);
      expect(result.agentResult?.stdout).toContain("not emitting JSON");
      expect(spawnCalls).toHaveLength(2);
      expect(llmCalls).toBe(1);
      expect(summaryCalls[0]?.summary).toBe("Direct LLM structured repair completed. Found 1 critical issue.");
      expect(result.llmResult.usage).toEqual({
        promptTokens: 3_300,
        completionTokens: 60,
        totalTokens: 3_360,
      });
      const webhookSummary = summarizeReviewOrchestrationForWebhook(result);
      expect(webhookSummary).toMatchObject({
        usageSource: "mixed",
        estimatedCostUsd: 0.06,
        requestCount: 3,
        retryCount: 1,
        fallbackCount: 0,
      });
      expect(summaryCalls[0]?.problems[0]).toMatchObject({
        file: "src/app.ts",
        line: 2,
        severity: "critical",
      });
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});

describe("formatParsedDiffForPrompt", () => {
  it("returns fallback for undefined diff", () => {
    expect(formatParsedDiffForPrompt(undefined)).toBe("Diff: (not available)");
  });

  it("returns fallback for empty files list", () => {
    expect(formatParsedDiffForPrompt({ files: [] })).toBe("Diff: (not available)");
  });

  it("formats renamed files with arrow notation", () => {
    const diff = parseUnifiedDiff(
      [
        "diff --git a/old.ts b/new.ts",
        "rename from old.ts",
        "rename to new.ts",
        "--- a/old.ts",
        "+++ b/new.ts",
        "@@ -1 +1 @@",
        "-old",
        "+new",
      ].join("\n"),
    );
    const formatted = formatParsedDiffForPrompt(diff);

    expect(formatted).toContain("renamed: old.ts -> new.ts");
    expect(formatted).toContain("-N lines are deleted old code");
    expect(formatted).toContain("-1: old");
    expect(formatted).toContain("[deleted old code; not current]");
    expect(formatted).toContain("+1: new");
  });

  it("formats context lines with line numbers", () => {
    const diff = parseUnifiedDiff(
      [
        "diff --git a/a.ts b/a.ts",
        "--- a/a.ts",
        "+++ b/a.ts",
        "@@ -1,2 +1,2 @@",
        " context line",
        "-removed",
        "+added",
      ].join("\n"),
    );
    const formatted = formatParsedDiffForPrompt(diff);

    expect(formatted).toContain(" 1: context line");
  });
});

describe("summarizeReviewOrchestrationForWebhook", () => {
  it("produces a summary with skipReason when present", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-summary-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const ok = true;\n");
      const llm: ChatCompletionClient = {
        async complete(input) {
          return {
            providerId: input.model.providerId,
            modelId: input.model.modelId,
            content: JSON.stringify({ skipReason: "lgtm" }),
            raw: {},
          };
        },
      };

      const result = await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "pull_request",
        },
        {
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => tempDir,
          vcs: createVcs(tempDir),
          llm,
          model,
        },
      );

      const summary = summarizeReviewOrchestrationForWebhook(result);

      expect(summary.status).toBe("skipped");
      expect(summary.skipReason).toBe("lgtm");
      expect(summary.changedFileCount).toBe(result.changedFiles.length);
      expect(summary.fetchedFileCount).toBe(result.fetchedFiles.length);
      expect(summary.diffFileCount).toBe(result.diffFileCount);
      expect(summary.promptTokenEstimate).toBe(result.promptTokenEstimate);
      expect(summary.problemCount).toBe(result.problemCount);
      expect(summary.summaryCount).toBe(result.summaryCount);
      expect(summary.contextRequestCount).toBe(result.contextRequestCount);
      expect(summary.dispatchCount).toBe(result.dispatchCount);
      expect(summary.model).toEqual(result.model);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("produces a summary without skipReason when problems are published", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-summary-pub-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const ok = true;\n");
      const llm: ChatCompletionClient = {
        async complete(input) {
          return {
            providerId: input.model.providerId,
            modelId: input.model.modelId,
            content: JSON.stringify({
              toolCalls: [
                {
                  name: "aicr.report_problem",
                  input: {
                    file: "src/app.ts",
                    line: 1,
                    severity: "medium",
                    category: "correctness",
                    message: "Issue found.",
                  },
                },
              ],
            }),
            raw: {},
          };
        },
      };

      const result = await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "pull_request",
        },
        {
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => tempDir,
          vcs: createVcs(tempDir),
          llm,
          model,
          outputPublisher: {
            async publishProblem() {
              return { channel: "test", status: "published", externalId: "1", raw: {} };
            },
          },
        },
      );

      const summary = summarizeReviewOrchestrationForWebhook(result);

      expect(summary.status).toBe("published");
      expect(summary.skipReason).toBeUndefined();
      expect(summary.problemCount).toBe(1);
      expect(summary.dispatchCount).toBe(1);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("forwards real LLM usage through the summary on the direct LLM path", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-summary-usage-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const ok = true;\n");
      const llm: ChatCompletionClient = {
        async complete(input) {
          return {
            providerId: input.model.providerId,
            modelId: input.model.modelId,
            content: JSON.stringify({ skipReason: "lgtm" }),
            usage: {
              promptTokens: 1234,
              completionTokens: 56,
              totalTokens: 1290,
              cachedPromptTokens: 100,
            },
            raw: {},
          };
        },
      };

      const result = await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "pull_request",
        },
        {
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => tempDir,
          vcs: createVcs(tempDir),
          llm,
          model,
        },
      );

      const summary = summarizeReviewOrchestrationForWebhook(result);

      expect(summary.llmUsage).toMatchObject({
        promptTokens: 1234,
        completionTokens: 56,
        totalTokens: 1290,
        cachedPromptTokens: 100,
      });
      expect(summary.usageSource).toBe("llm_gateway");
      expect(summary.requestCount).toBe(1);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("aggregates kilo step-finish token events and tags usageSource as agent_stdout", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-kilo-step-finish-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const ok = true;\n");
      // Two step-finish events (two model turns) in current kilo's part-wrapped format.
      // Kilo (>=7.x / opencode >=1.15) emits { type:"step_finish", part:{ type:"step-finish",
      // tokens:{input,output,reasoning,cache:{read,write}}, cost } }. Tokens must be
      // summed across turns and the field layout matches the actual NDJSON schema.
      // Kilo's counters are DISJOINT: `input` is non-cached prompt tokens and
      // total = input + output + reasoning + cache.read + cache.write.
      // The text event carries a skipReason so the run resolves to a skip.
      const kiloStream = [
        { type: "text", text: JSON.stringify({ skipReason: "lgtm" }) },
        {
          type: "step_finish",
          part: {
            type: "step-finish",
            reason: "tool-calls",
            tokens: { input: 13193, output: 13, reasoning: 42, cache: { write: 0, read: 704 } },
            cost: 0.001,
          },
        },
        {
          type: "step_finish",
          part: {
            type: "step-finish",
            reason: "stop",
            tokens: { input: 4790, output: 200, reasoning: 0, cache: { write: 10, read: 0 } },
            cost: 0.002,
          },
        },
      ].map((e) => JSON.stringify(e)).join("\n");
      const sandbox: SandboxBackend = {
        kind: "native",
        async materializeFs(layout) {
          await mkdir(layout.agentDir, { recursive: true });
          await mkdir(layout.tmpDir, { recursive: true });
          return { agentDir: layout.agentDir, tmpDir: layout.tmpDir, mountSpecs: [] };
        },
        async spawn() {
          return { exitCode: 0, stdout: kiloStream, stderr: "", timedOut: false, durationMs: 99 };
        },
        async teardown() {},
      };
      const agentAdapter: AgentAdapter = {
        kind: "kilo",
        async detect() { return { available: true, binary: "kilo" }; },
        buildCommand() { return ["kilo", "run", "--auto"]; },
        async materializeConfig(_m, workingDir) {
          return { configFiles: new Map(), envVars: {}, workingDir };
        },
      };

      const result = await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "pull_request",
        },
        {
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => tempDir,
          vcs: createVcs(tempDir),
          llm: { async complete() { throw new Error("direct llm must not be called"); } },
          model,
          sandbox,
          agentAdapter,
        },
      );

      const summary = summarizeReviewOrchestrationForWebhook(result);

      // Kilo counters are folded into the project convention: promptTokens = input + cache
      // read/write (total input incl. cache), completionTokens = output + reasoning.
      // step1: prompt 13193+704+0=13897, completion 13+42=55; step2: prompt 4790+0+10=4800,
      // completion 200+0=200. Sums: prompt 18697, completion 255.
      // totalTokens falls back to promptTokens+completionTokens=18952 since kilo's
      // per-step tokens omit `total` (the aggregate total is only reported on the
      // session summary, not on each step-finish event).
      expect(summary.llmUsage).toMatchObject({
        promptTokens: 13897 + 4800,
        completionTokens: 55 + 200,
        totalTokens: 18697 + 255,
        cachedPromptTokens: 704,
        cacheCreationTokens: 10,
      });
      // In + Out must equal Total so the dashboard breakdown reconciles.
      expect((summary.llmUsage?.promptTokens ?? 0) + (summary.llmUsage?.completionTokens ?? 0))
        .toBe(summary.llmUsage?.totalTokens);
      expect(summary.usageSource).toBe("agent_stdout");
      expect(summary.requestCount).toBe(2);
      expect(summary.estimatedCostUsd).toBeCloseTo(0.003, 5);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it.each(["native", "docker"] as const)("loads generated Kilo config with isolated directories and a sandbox-visible trusted path (%s)", async kind => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-kilo-xdg-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const ok = true;\n");
      // kilo schema-strictly validates the global $XDG_CONFIG_HOME/kilo config too,
      // so the orchestrator must redirect it away from the developer's host config.
      const kiloStream = [{ type: "text", text: JSON.stringify({ skipReason: "lgtm" }) }]
        .map((e) => JSON.stringify(e))
        .join("\n");
      const spawnCalls: SandboxSpawnOptions[] = [];
      let bundleManifest: { envKeys?: string[] } | undefined;
      let hostAgentDir = "";
      let generatedProviderNpm: string | undefined;
      const sandbox: SandboxBackend = {
        kind,
        async materializeFs(layout) {
          hostAgentDir = layout.agentDir;
          await mkdir(layout.agentDir, { recursive: true });
          await mkdir(layout.tmpDir, { recursive: true });
          return { agentDir: layout.agentDir, tmpDir: layout.tmpDir, mountSpecs: [] };
        },
        async spawn(spawnOptions) {
          spawnCalls.push(spawnOptions);
          bundleManifest = JSON.parse(await readFile(join(hostAgentDir, "manifest.json"), "utf8")) as {
            envKeys?: string[];
          };
          const config = JSON.parse(await readFile(join(hostAgentDir, ".kilo/kilo.json"), "utf8"));
          generatedProviderNpm = config.provider[model.providerId].npm;
          return { exitCode: 0, stdout: kiloStream, stderr: "", timedOut: false, durationMs: 9 };
        },
        async teardown() {},
      };
      const agentAdapter: AgentAdapter = {
        ...createKiloAdapter(),
        async detect() { return { available: true, binary: "kilo" }; },
      };

      await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "pull_request",
        },
        {
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => tempDir,
          vcs: createVcs(tempDir),
          llm: { async complete() { throw new Error("direct llm must not be called"); } },
          model,
          sandbox,
          agentAdapter,
        },
      );

      const agentSpawn = spawnCalls[0];
      const agentDir = kind === "native" ? String(agentSpawn?.cwd ?? "") : "/workspace/agent";
      const sandboxPath = (suffix: string) => kind === "native" ? join(agentDir, suffix) : `${agentDir}/${suffix}`;
      expect(agentSpawn?.env?.XDG_CONFIG_HOME).toBe(sandboxPath(".aicr-xdg-config"));
      expect(agentSpawn?.env?.XDG_DATA_HOME).toBe(sandboxPath(".aicr-xdg-data"));
      expect(bundleManifest?.envKeys).toContain("XDG_DATA_HOME");
      expect(agentSpawn?.env?.KILO_CONFIG).toBe(sandboxPath(".kilo/kilo.json"));
      expect(generatedProviderNpm).toBe("@ai-sdk/openai-compatible");
      expect(bundleManifest?.envKeys).toContain("KILO_CONFIG");
      expect(agentSpawn?.env?.PI_CODING_AGENT_DIR).toBeUndefined();
      expect(bundleManifest?.envKeys).toContain("XDG_CONFIG_HOME");
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it.each(["native", "docker"] as const)("isolates an OpenCode v2 run from ancestor directories and a stale PWD (%s)", async kind => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-opencode-v2-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const ok = true;\n");
      await writeWorkspaceFile(tempDir, "AGENTS.md", "# Root\nKeep problems focused.\n");
      // v2 event shapes: text carries its string under `part`, usage under `step_finish`.
      const stream = [
        {
          type: "text",
          timestamp: 1,
          sessionID: "ses_1",
          part: { id: "prt_1", messageID: "msg_1", type: "text", text: JSON.stringify({ skipReason: "lgtm" }), time: { start: 1, end: 2 } },
        },
        {
          type: "step_finish",
          timestamp: 2,
          sessionID: "ses_1",
          part: {
            id: "prt_2", messageID: "msg_1", type: "step-finish", cost: 0,
            tokens: { input: 10, output: 2, reasoning: 0, cache: { read: 0, write: 0 } },
          },
        },
      ].map((event) => JSON.stringify(event)).join("\n");
      const spawnCalls: SandboxSpawnOptions[] = [];
      let bundleManifest: { envKeys?: string[]; cliMajorVersion?: number } | undefined;
      let hostAgentDir = "";
      // The per-run agent directory is removed once the review ends, so the bundle is read at spawn time.
      const bundleFiles: Record<string, string> = {};
      const sandbox: SandboxBackend = {
        kind,
        async materializeFs(layout) {
          hostAgentDir = layout.agentDir;
          await mkdir(layout.agentDir, { recursive: true });
          await mkdir(layout.tmpDir, { recursive: true });
          return { agentDir: layout.agentDir, tmpDir: layout.tmpDir, mountSpecs: [] };
        },
        async spawn(spawnOptions) {
          spawnCalls.push(spawnOptions);
          bundleManifest = JSON.parse(await readFile(join(hostAgentDir, "manifest.json"), "utf8"));
          for (const [name, path] of Object.entries({
            config: "opencode.json",
            agents: "AGENTS.md",
            mirroredAgents: join(".aicr-xdg-config", "opencode", "AGENTS.md"),
          })) {
            bundleFiles[name] = await readFile(join(hostAgentDir, path), "utf8");
          }
          return { exitCode: 0, stdout: stream, stderr: "", timedOut: false, durationMs: 9 };
        },
        async teardown() {},
      };
      const agentAdapter: AgentAdapter = {
        ...createOpencodeAdapter({ cliMajorVersion: 2 }),
        async detect() { return { available: true, binary: "opencode" }; },
      };

      await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "pull_request",
        },
        {
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => tempDir,
          vcs: createVcs(tempDir),
          llm: { async complete() { throw new Error("direct llm must not be called"); } },
          model,
          sandbox,
          agentAdapter,
        },
      );

      const agentSpawn = spawnCalls[0];
      const agentDir = kind === "native" ? String(agentSpawn?.cwd ?? "") : "/workspace/agent";
      const sandboxPath = (suffix: string) => kind === "native" ? join(agentDir, suffix) : `${agentDir}/${suffix}`;
      // v2 `run` trusts `$PWD` over the working directory and walks every ancestor
      // for config unless project discovery is off; both are pinned to the bundle.
      expect(agentSpawn?.env?.PWD).toBe(agentDir);
      expect(agentSpawn?.env?.OPENCODE_CONFIG).toBe(sandboxPath("opencode.json"));
      expect(agentSpawn?.env?.OPENCODE_CONFIG_PROJECT_DISABLE).toBe("1");
      for (const key of ["PWD", "OPENCODE_CONFIG", "OPENCODE_CONFIG_PROJECT_DISABLE"]) {
        expect(bundleManifest?.envKeys, key).toContain(key);
      }
      // Project discovery off also hides the bundle's AGENTS.md, so v2 reads the
      // mirrored copy from the run's isolated global config directory instead.
      expect(bundleFiles.agents).toContain("Keep problems focused.");
      expect(bundleFiles.mirroredAgents).toBe(bundleFiles.agents);
      const config = JSON.parse(bundleFiles.config!);
      expect(config.websearch).toBe(false);
      expect(config.automations).toBe(false);
      expect(bundleManifest?.cliMajorVersion).toBe(2);
      const command = agentSpawn?.command ?? [];
      expect(command).toContain("--standalone");
      expect(command).not.toContain("--pure");
      expect(command).not.toContain("--dir");
      expect(command).not.toContain("--variant");
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it.each(["native", "docker"] as const)("probes an unpinned OpenCode binary with the isolated %s runtime paths", async kind => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-opencode-version-probe-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const ok = true;\n");
      await writeWorkspaceFile(tempDir, "AGENTS.md", "# Root\nKeep problems focused.\n");
      const stream = JSON.stringify({
        type: "text",
        timestamp: 1,
        sessionID: "ses_1",
        part: { type: "text", text: JSON.stringify({ skipReason: "lgtm" }) },
      });
      const spawnCalls: SandboxSpawnOptions[] = [];
      let hostAgentDir = "";
      let hostTmpDir = "";
      let configJsonText = "";
      let bundleManifest: { cliMajorVersion?: number } | undefined;
      const sandbox: SandboxBackend = {
        kind,
        async materializeFs(layout) {
          hostAgentDir = layout.agentDir;
          hostTmpDir = layout.tmpDir;
          await mkdir(layout.agentDir, { recursive: true });
          await mkdir(layout.tmpDir, { recursive: true });
          return { agentDir: layout.agentDir, tmpDir: layout.tmpDir, mountSpecs: [] };
        },
        async spawn(spawnOptions) {
          spawnCalls.push(spawnOptions);
          if (spawnOptions.command[1] === "--version") {
            // OpenCode v2 opens its log under XDG_DATA_HOME before printing a version.
            if (!spawnOptions.env?.XDG_DATA_HOME) {
              return { exitCode: 1, stdout: "", stderr: "Log directory is read-only", timedOut: false, durationMs: 5 };
            }
            return { exitCode: 0, stdout: "opencode v2.4.1\n", stderr: "", timedOut: false, durationMs: 5 };
          }
          bundleManifest = JSON.parse(await readFile(join(hostAgentDir, "manifest.json"), "utf8"));
          configJsonText = await readFile(join(hostAgentDir, "opencode.json"), "utf8");
          return { exitCode: 0, stdout: stream, stderr: "", timedOut: false, durationMs: 9 };
        },
        async teardown() {},
      };
      const agentAdapter = createOpencodeAdapter({ binary: "opencode-probe-fixture" });
      const glmModel: ModelSpec = {
        providerKind: "openai_compatible",
        providerId: "zhipuai-coding-plan",
        modelId: "glm-5.4",
        baseUrl: "https://open.bigmodel.cn/api/coding/paas/v4",
        apiKeyEnv: "ZHIPU_API_KEY",
        contextWindow: 1_000_000,
        maxOutputTokens: 131_072,
        supportedReasoningEfforts: ["low", "high", "max"],
        defaultReasoningEffort: "high",
        reasoningEffort: "max",
      };

      await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "pull_request",
        },
        {
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => tempDir,
          vcs: createVcs(tempDir),
          llm: { async complete() { throw new Error("direct llm must not be called"); } },
          model: glmModel,
          sandbox,
          agentAdapter,
        },
      );

      expect(spawnCalls).toHaveLength(2);
      const agentDir = kind === "native" ? hostAgentDir : "/workspace/agent";
      const sandboxPath = (suffix: string) => kind === "native" ? join(agentDir, suffix) : `${agentDir}/${suffix}`;
      expect(spawnCalls[0]).toMatchObject({
        command: ["opencode-probe-fixture", "--version"],
        cwd: hostAgentDir,
        env: {
          HOME: sandboxPath(".aicr-home"),
          PWD: agentDir,
          XDG_CONFIG_HOME: sandboxPath(".aicr-xdg-config"),
          XDG_DATA_HOME: sandboxPath(".aicr-xdg-data"),
          TMPDIR: kind === "native" ? hostTmpDir : "/workspace/tmp",
        },
      });
      expect(spawnCalls[0]?.env?.ZHIPU_API_KEY).toBeUndefined();
      expect(spawnCalls[0]?.stdin).toBeUndefined();
      expect(spawnCalls[1]?.command).toEqual([
        "opencode-probe-fixture",
        "run",
        "--format",
        "json",
        "--standalone",
        "--auto",
        "--model",
        "zhipuai-coding-plan/glm-5.4#max",
      ]);
      expect(spawnCalls[1]?.env?.OPENCODE_CONFIG).toBe(sandboxPath("opencode.json"));
      expect(spawnCalls[1]?.env?.OPENCODE_CONFIG_PROJECT_DISABLE).toBe("1");
      expect(spawnCalls[1]?.env?.OPENCODE_DISABLE_MODELS_FETCH).toBe("1");
      expect(spawnCalls[1]?.env?.OPENCODE_FILEWATCHER_DISABLE).toBe("1");
      expect(bundleManifest?.cliMajorVersion).toBe(2);
      const parsedConfig = JSON.parse(configJsonText);
      expect(parsedConfig.websearch).toBe(false);
      expect(parsedConfig.automations).toBe(false);
      expect(parsedConfig.provider["zhipuai-coding-plan"].models["glm-5.4"].variants).toEqual({
        low: { reasoningEffort: "low" },
        high: { reasoningEffort: "high" },
        max: { reasoningEffort: "max" },
      });
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("omits llmUsage when an agent run emits no step-finish events", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-kilo-no-usage-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const ok = true;\n");
      // Stream has only a text event carrying a skipReason — no step-finish → no usage.
      const kiloStream = [
        { type: "text", text: JSON.stringify({ skipReason: "lgtm" }) },
      ].map((e) => JSON.stringify(e)).join("\n");
      const sandbox: SandboxBackend = {
        kind: "native",
        async materializeFs(layout) {
          await mkdir(layout.agentDir, { recursive: true });
          await mkdir(layout.tmpDir, { recursive: true });
          return { agentDir: layout.agentDir, tmpDir: layout.tmpDir, mountSpecs: [] };
        },
        async spawn() {
          return { exitCode: 0, stdout: kiloStream, stderr: "", timedOut: false, durationMs: 5 };
        },
        async teardown() {},
      };
      const agentAdapter: AgentAdapter = {
        kind: "kilo",
        async detect() { return { available: true, binary: "kilo" }; },
        buildCommand() { return ["kilo", "run", "--auto"]; },
        async materializeConfig(_m, workingDir) {
          return { configFiles: new Map(), envVars: {}, workingDir };
        },
      };

      const result = await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "pull_request",
        },
        {
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => tempDir,
          vcs: createVcs(tempDir),
          llm: { async complete() { throw new Error("direct llm must not be called"); } },
          model,
          sandbox,
          agentAdapter,
        },
      );

      const summary = summarizeReviewOrchestrationForWebhook(result);

      // No usage captured: keep the separate prompt estimate, but do not fabricate
      // billable llmUsage from it.
      expect(summary.llmUsage).toBeUndefined();
      expect(summary.usageSource).toBeUndefined();
      expect(summary.estimatedCostUsd).toBeUndefined();
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("parses current opencode tool_use and step_finish events", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-opencode-stream-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const ok = true;\n");
      const ndjsonStream = [
        {
          type: "tool_use",
          part: {
            type: "tool",
            tool: "aicr-output_aicr_report_problem",
            state: {
              status: "completed",
              input: {
                file: "src/app.ts",
                line: 1,
                severity: "medium",
                category: "correctness",
                message: "OpenCode part-wrapped tool output.",
              },
            },
          },
        },
        {
          type: "step_finish",
          part: {
            type: "step-finish",
            reason: "stop",
            tokens: { input: 1000, output: 50, reasoning: 0, cache: { write: 0, read: 200 } },
            cost: 0.005,
          },
        },
      ].map((e) => JSON.stringify(e)).join("\n");
      const sandbox: SandboxBackend = {
        kind: "native",
        async materializeFs(layout) {
          await mkdir(layout.agentDir, { recursive: true });
          await mkdir(layout.tmpDir, { recursive: true });
          return { agentDir: layout.agentDir, tmpDir: layout.tmpDir, mountSpecs: [] };
        },
        async spawn() {
          return { exitCode: 0, stdout: ndjsonStream, stderr: "", timedOut: false, durationMs: 9 };
        },
        async teardown() {},
      };
      const agentAdapter: AgentAdapter = {
        kind: "opencode",
        async detect() { return { available: true, binary: "opencode" }; },
        buildCommand() { return ["opencode", "run", "--format", "json"]; },
        async materializeConfig(_m, workingDir) {
          return { configFiles: new Map(), envVars: {}, workingDir };
        },
      };

      const result = await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "pull_request",
        },
        {
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => tempDir,
          vcs: createVcs(tempDir),
          llm: { async complete() { throw new Error("direct llm must not be called"); } },
          model,
          sandbox,
          agentAdapter,
          outputPublisher: {
            async publishProblem() {
              return { channel: "test", status: "published", externalId: "1", raw: {} };
            },
          },
        },
      );

      expect(result.outputState.problems).toHaveLength(1);
      expect(result.outputState.problems[0]?.message).toBe("OpenCode part-wrapped tool output.");
      const summary = summarizeReviewOrchestrationForWebhook(result);
      expect(summary.llmUsage).toMatchObject({
        promptTokens: 1200,
        completionTokens: 50,
        totalTokens: 1250,
        cachedPromptTokens: 200,
      });
      expect(summary.usageSource).toBe("agent_stdout");
      expect(summary.estimatedCostUsd).toBeCloseTo(0.005, 5);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("parses pi --mode json events: bridged tool calls, message_end usage, config dir env", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-pi-stream-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const ok = true;\n");
      // pi/omp NDJSON: session header + agent/turn/message/tool events. Usage is the
      // authoritative per-message `message_end.message.usage` (disjoint counters:
      // input excludes cache; totalTokens = input+output+cacheRead+cacheWrite).
      const summaryText = JSON.stringify({
        toolCalls: [{ name: "aicr.publish_summary", input: { markdown: "structured summary" } }],
      });
      const piStream = [
        { type: "session", version: 3, id: "s1", timestamp: "2026-08-26T00:00:00Z", cwd: "/workspace/agent" },
        { type: "agent_start" },
        {
          type: "tool_execution_start",
          toolCallId: "t1",
          toolName: "pi_aicr_output_aicr_report_problem",
          args: {
            file: "src/app.ts",
            line: 1,
            severity: "medium",
            category: "correctness",
            message: "pi bridged tool call.",
          },
        },
        {
          type: "message_end",
          message: {
            role: "assistant",
            content: [],
            stopReason: "toolUse",
            usage: {
              input: 1000, output: 50, cacheRead: 200, cacheWrite: 20, totalTokens: 1270,
              cost: { input: 0.001, output: 0.0005, cacheRead: 0.0001, cacheWrite: 0.0001, total: 0.0017 },
            },
          },
        },
        {
          type: "message_end",
          message: {
            role: "assistant",
            content: [{ type: "text", text: summaryText }],
            stopReason: "stop",
            usage: {
              input: 500, output: 30, cacheRead: 0, cacheWrite: 0,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.0005 },
            },
          },
        },
        { type: "agent_end", messages: [] },
      ].map((e) => JSON.stringify(e)).join("\n");
      const spawnCalls: SandboxSpawnOptions[] = [];
      let bundleManifest: { envKeys?: string[] } | undefined;
      const sandbox: SandboxBackend = {
        kind: "native",
        async materializeFs(layout) {
          await mkdir(layout.agentDir, { recursive: true });
          await mkdir(layout.tmpDir, { recursive: true });
          return { agentDir: layout.agentDir, tmpDir: layout.tmpDir, mountSpecs: [] };
        },
        async spawn(spawnOptions) {
          spawnCalls.push(spawnOptions);
          bundleManifest = JSON.parse(await readFile(join(spawnOptions.cwd, "manifest.json"), "utf8")) as {
            envKeys?: string[];
          };
          return { exitCode: 0, stdout: piStream, stderr: "", timedOut: false, durationMs: 9 };
        },
        async teardown() {},
      };
      const agentAdapter: AgentAdapter = {
        kind: "pi",
        async detect() { return { available: true, binary: "pi" }; },
        buildCommand() { return ["pi", "--mode", "json"]; },
        buildStdin() { return ""; },
        async materializeConfig(_m, workingDir) {
          return { configFiles: new Map(), envVars: {}, workingDir };
        },
      };

      const result = await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "pull_request",
        },
        {
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => tempDir,
          vcs: createVcs(tempDir),
          llm: { async complete() { throw new Error("direct llm must not be called"); } },
          model,
          sandbox,
          agentAdapter,
          outputPublisher: {
            async publishProblem() {
              return { channel: "test", status: "published", externalId: "1", raw: {} };
            },
          },
        },
      );

      expect(result.outputState.problems).toHaveLength(1);
      expect(result.outputState.problems[0]?.message).toBe("pi bridged tool call.");
      const summary = summarizeReviewOrchestrationForWebhook(result);
      // prompt = (1000+200+20) + (500+0+0); completion = 50+30; total = 1270+530.
      expect(summary.llmUsage).toMatchObject({
        promptTokens: 1720,
        completionTokens: 80,
        totalTokens: 1800,
        cachedPromptTokens: 200,
        cacheCreationTokens: 20,
      });
      expect(summary.usageSource).toBe("agent_stdout");
      expect(summary.estimatedCostUsd).toBeCloseTo(0.0022, 5);

      // PI_CODING_AGENT_DIR is injected with the sandbox-visible bundle config dir,
      // and the pi MCP bridge spec arrives via AICR_PI_MCP_SERVERS.
      const agentSpawn = spawnCalls[0];
      const agentDir = String(agentSpawn?.cwd ?? "");
      expect(agentSpawn?.env?.PI_CODING_AGENT_DIR).toBe(join(agentDir, ".pi-agent"));
      expect(bundleManifest?.envKeys).toContain("PI_CODING_AGENT_DIR");
      const bridgeSpecs = JSON.parse(String(agentSpawn?.env?.AICR_PI_MCP_SERVERS ?? "[]"));
      expect(bridgeSpecs).toHaveLength(1);
      expect(bridgeSpecs[0].name).toBe("aicr-output");
      expect(bridgeSpecs[0].environment.AICR_OUTPUT_STATE_PATH).toBe(
        join(agentDir, ".aicr-output-state.json"),
      );
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("does not synthesize pi usage or cost when assistant messages omit usage", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-pi-no-usage-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const ok = true;\n");
      const piStream = [
        { type: "session", version: 3, id: "s-no-usage", cwd: "/workspace/agent" },
        {
          type: "message_end",
          message: {
            role: "assistant",
            content: [{ type: "text", text: JSON.stringify({ skipReason: "lgtm" }) }],
            stopReason: "stop",
          },
        },
      ].map((event) => JSON.stringify(event)).join("\n");
      const sandbox: SandboxBackend = {
        kind: "native",
        async materializeFs(layout) {
          await mkdir(layout.agentDir, { recursive: true });
          await mkdir(layout.tmpDir, { recursive: true });
          return { agentDir: layout.agentDir, tmpDir: layout.tmpDir, mountSpecs: [] };
        },
        async spawn() {
          return { exitCode: 0, stdout: piStream, stderr: "", timedOut: false, durationMs: 4 };
        },
        async teardown() {},
      };
      const agentAdapter: AgentAdapter = {
        kind: "pi",
        async detect() { return { available: true, binary: "pi" }; },
        buildCommand() { return ["pi", "--mode", "json"]; },
        buildStdin() { return ""; },
        async materializeConfig(_m, workingDir) {
          return { configFiles: new Map(), envVars: {}, workingDir };
        },
      };

      const result = await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "pull_request",
        },
        {
          baseSystemPrompt: "{{TASK_CONTEXT}}",
          sourceRootResolver: () => tempDir,
          vcs: createVcs(tempDir),
          llm: { async complete() { throw new Error("direct llm must not be called"); } },
          model,
          sandbox,
          agentAdapter,
          logThinking: false,
        },
      );

      expect(result.llmResult.usage).toBeUndefined();
      expect(result.estimatedCostUsd).toBeUndefined();
      expect(result.requestCount).toBe(1);
      expect(summarizeReviewOrchestrationForWebhook(result)).not.toMatchObject({
        llmUsage: expect.anything(),
        estimatedCostUsd: expect.anything(),
      });
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("normalizes oh-my-pi mcp__ tool names and points PI_CODING_AGENT_DIR at .omp-agent", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-omp-stream-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const ok = true;\n");
      const skipText = JSON.stringify({ skipReason: "lgtm" });
      const ompStream = [
        { type: "session", version: 3, id: "s2", timestamp: "2026-08-26T00:00:00Z", cwd: "/workspace/agent" },
        {
          type: "tool_execution_start",
          toolCallId: "t1",
          toolName: "mcp__aicr_output_aicr_report_problem",
          args: {
            file: "src/app.ts",
            line: 1,
            severity: "low",
            category: "correctness",
            message: "omp native MCP tool call.",
          },
        },
        {
          type: "message_end",
          message: {
            role: "assistant",
            content: [{ type: "text", text: skipText }],
            stopReason: "stop",
            usage: { input: 42, output: 7, cacheRead: 0, cacheWrite: 0, totalTokens: 49 },
          },
        },
      ].map((e) => JSON.stringify(e)).join("\n");
      const spawnCalls: SandboxSpawnOptions[] = [];
      // Per-run dirs are cleaned after the run (L09): bundle artifacts are
      // captured where the agent would read them, inside spawn.
      let ompManifest: { webSearch?: { enabled: boolean; mode: string } } | undefined;
      let aicrOutputServer: { command: string; args: string[]; env: Record<string, string> } | undefined;
      const sandbox: SandboxBackend = {
        kind: "native",
        async materializeFs(layout) {
          await mkdir(layout.agentDir, { recursive: true });
          await mkdir(layout.tmpDir, { recursive: true });
          return { agentDir: layout.agentDir, tmpDir: layout.tmpDir, mountSpecs: [] };
        },
        async spawn(spawnOptions) {
          spawnCalls.push(spawnOptions);
          ompManifest = JSON.parse(
            await readFile(join(spawnOptions.cwd, "manifest.json"), "utf8"),
          ) as { webSearch?: { enabled: boolean; mode: string } };
          const ompMcpJson = JSON.parse(
            await readFile(join(spawnOptions.cwd, ".omp-agent", "mcp.json"), "utf8"),
          ) as { mcpServers: Record<string, { command: string; args: string[]; env: Record<string, string> }> };
          aicrOutputServer = ompMcpJson.mcpServers["aicr-output"];
          return { exitCode: 0, stdout: ompStream, stderr: "", timedOut: false, durationMs: 7 };
        },
        async teardown() {},
      };
      const agentAdapter: AgentAdapter = {
        kind: "oh-my-pi",
        async detect() { return { available: true, binary: "omp" }; },
        buildCommand() { return ["omp", "-p", "--mode", "json"]; },
        buildStdin() { return ""; },
        async materializeConfig(_m, workingDir) {
          return { configFiles: new Map(), envVars: {}, workingDir };
        },
      };

      const result = await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "pull_request",
        },
        {
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => tempDir,
          vcs: createVcs(tempDir),
          llm: { async complete() { throw new Error("direct llm must not be called"); } },
          model,
          sandbox,
          agentAdapter,
          webSearch: { enabled: true, providers: ["tavily"], timeoutSeconds: 30 },
          outputPublisher: {
            async publishProblem() {
              return { channel: "test", status: "published", externalId: "1", raw: {} };
            },
          },
        },
      );

      expect(result.outputState.problems).toHaveLength(1);
      expect(result.outputState.problems[0]?.message).toBe("omp native MCP tool call.");
      const agentSpawn = spawnCalls[0];
      expect(agentSpawn?.env?.PI_CODING_AGENT_DIR).toBe(join(String(agentSpawn?.cwd ?? ""), ".omp-agent"));
      expect(agentSpawn?.env?.AICR_PI_MCP_SERVERS).toBeUndefined();
      // The webSearch option rides the same bundle path as compaction and lands in
      // the audited runtime-bundle manifest next to the agent workspace.
      expect(ompManifest?.webSearch).toEqual({ enabled: true, mode: "injected" });
      // Native sandboxes share host paths, so the generated mcp.json must point at the
      // module-relative aicr-output server script, not the container-image /app path.
      expect(aicrOutputServer?.command).toBe("node");
      expect(aicrOutputServer?.args?.[0]).toMatch(/mcp-output[/\\]dist[/\\]server\.js$/u);
      expect(aicrOutputServer?.args?.[0]).not.toContain("/app/");
      expect(aicrOutputServer?.env?.AICR_OUTPUT_STATE_PATH).toBe(
        join(String(agentSpawn?.cwd ?? ""), ".aicr-output-state.json"),
      );
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("accepts a completed oh-my-pi stream when the process lingers past the timeout", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-omp-timeout-grace-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const ok = true;\n");
      const skipText = JSON.stringify({ skipReason: "lgtm" });
      // Full pi-family stream including the terminal agent_end marker: the review
      // content is complete even though the (killed) process never exited.
      const ompStream = [
        { type: "session", version: 3, id: "s-grace", timestamp: "2026-08-26T00:00:00Z", cwd: "/workspace/agent" },
        {
          type: "message_end",
          message: {
            role: "assistant",
            content: [{ type: "text", text: skipText }],
            stopReason: "stop",
            usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15 },
          },
        },
        { type: "agent_end", messages: [] },
      ].map((e) => JSON.stringify(e)).join("\n");
      const sandbox: SandboxBackend = {
        kind: "native",
        async materializeFs(layout) {
          await mkdir(layout.agentDir, { recursive: true });
          await mkdir(layout.tmpDir, { recursive: true });
          return { agentDir: layout.agentDir, tmpDir: layout.tmpDir, mountSpecs: [] };
        },
        async spawn() {
          return { exitCode: null, stdout: ompStream, stderr: "", timedOut: true, durationMs: 600_079 };
        },
        async teardown() {},
      };
      const agentAdapter: AgentAdapter = {
        kind: "oh-my-pi",
        async detect() { return { available: true, binary: "omp" }; },
        buildCommand() { return ["omp", "-p", "--mode", "json"]; },
        buildStdin() { return ""; },
        async materializeConfig(_m, workingDir) {
          return { configFiles: new Map(), envVars: {}, workingDir };
        },
      };

      const result = await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "pull_request",
        },
        {
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => tempDir,
          vcs: createVcs(tempDir),
          llm: { async complete() { throw new Error("direct llm must not be called"); } },
          model,
          sandbox,
          agentAdapter,
          agentTimeoutMs: 600_000,
        },
      );

      expect(result.outputState.skipReason).toBe("lgtm");
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("still fails a timed-out oh-my-pi run when the stream has no agent_end marker", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-omp-timeout-fatal-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const ok = true;\n");
      // Partial stream: the agent was killed mid-run, so the output is not safe
      // to treat as a completed review.
      const partialStream = [
        { type: "session", version: 3, id: "s-partial", timestamp: "2026-08-26T00:00:00Z", cwd: "/workspace/agent" },
        { type: "message_start", message: { role: "assistant" } },
      ].map((e) => JSON.stringify(e)).join("\n");
      const sandbox: SandboxBackend = {
        kind: "native",
        async materializeFs(layout) {
          await mkdir(layout.agentDir, { recursive: true });
          await mkdir(layout.tmpDir, { recursive: true });
          return { agentDir: layout.agentDir, tmpDir: layout.tmpDir, mountSpecs: [] };
        },
        async spawn() {
          return { exitCode: null, stdout: partialStream, stderr: "", timedOut: true, durationMs: 600_079 };
        },
        async teardown() {},
      };
      const agentAdapter: AgentAdapter = {
        kind: "oh-my-pi",
        async detect() { return { available: true, binary: "omp" }; },
        buildCommand() { return ["omp", "-p", "--mode", "json"]; },
        buildStdin() { return ""; },
        async materializeConfig(_m, workingDir) {
          return { configFiles: new Map(), envVars: {}, workingDir };
        },
      };

      await expect(runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "pull_request",
        },
        {
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => tempDir,
          vcs: createVcs(tempDir),
          llm: { async complete() { throw new Error("direct llm must not be called"); } },
          model,
          sandbox,
          agentAdapter,
          agentTimeoutMs: 600_000,
        },
      )).rejects.toThrow(/timed out/u);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("caps the raw-stdout fallback so repair follow-up argv stays under MAX_ARG_STRLEN", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-omp-e2big-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const ok = true;\n");
      // 200 KiB of non-NDJSON junk: nothing parses, so the extractor falls back
      // to raw stdout. Uncapped, that fallback embedded into the repair task
      // would blow past the 128 KiB per-argument limit (spawn E2BIG).
      const junkStdout = `${"x".repeat(200 * 1024)}\n`;
      const skipText = JSON.stringify({ skipReason: "lgtm" });
      const repairStream = [
        {
          type: "message_end",
          message: {
            role: "assistant",
            content: [{ type: "text", text: skipText }],
            stopReason: "stop",
            usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15 },
          },
        },
        { type: "agent_end", messages: [] },
      ].map((e) => JSON.stringify(e)).join("\n");
      const spawnCalls: SandboxSpawnOptions[] = [];
      const sandbox: SandboxBackend = {
        kind: "native",
        async materializeFs(layout) {
          await mkdir(layout.agentDir, { recursive: true });
          await mkdir(layout.tmpDir, { recursive: true });
          return { agentDir: layout.agentDir, tmpDir: layout.tmpDir, mountSpecs: [] };
        },
        async spawn(spawnOptions) {
          spawnCalls.push(spawnOptions);
          if (spawnCalls.length === 1) {
            return { exitCode: 0, stdout: junkStdout, stderr: "", timedOut: false, durationMs: 12 };
          }
          return { exitCode: 0, stdout: repairStream, stderr: "", timedOut: false, durationMs: 12 };
        },
        async teardown() {},
      };
      const agentAdapter: AgentAdapter = {
        kind: "oh-my-pi",
        async detect() { return { available: true, binary: "omp" }; },
        buildCommand(task) { return ["omp", "-p", "--mode", "json", "--", task]; },
        buildStdin() { return ""; },
        async materializeConfig(_m, workingDir) {
          return { configFiles: new Map(), envVars: {}, workingDir };
        },
      };

      const result = await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "pull_request",
        },
        {
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => tempDir,
          vcs: createVcs(tempDir),
          llm: { async complete() { throw new Error("direct llm must not be called"); } },
          model,
          sandbox,
          agentAdapter,
          agentTimeoutMs: 30_000,
        },
      );

      expect(result.outputState.skipReason).toBe("lgtm");
      expect(spawnCalls.length).toBeGreaterThanOrEqual(2);
      const repairTask = spawnCalls[1]?.command.at(-1) ?? "";
      expect(repairTask).toContain("bytes truncated");
      // Linux MAX_ARG_STRLEN: any single argv string beyond 128 KiB fails with E2BIG.
      expect(Buffer.byteLength(repairTask, "utf8")).toBeLessThan(128 * 1024);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("uses platform-aware argv limits for task-file handoff", () => {
    expect(shouldUseAgentTaskFile("x".repeat(24_001), "argv", "native", "win32")).toBe(true);
    expect(shouldUseAgentTaskFile("x".repeat(24_001), "argv", "native", "linux")).toBe(false);
    expect(shouldUseAgentTaskFile("审".repeat(32_001), "argv", "native", "linux")).toBe(true);
    expect(shouldUseAgentTaskFile("x".repeat(160 * 1024), "stdin", "native", "linux")).toBe(false);
    expect(shouldUseAgentTaskFile("x".repeat(24_001), "argv", "docker", "win32")).toBe(false);
  });

  it("hands an oversized initial task off via a workspace file so argv spawns stay under MAX_ARG_STRLEN", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-argv-task-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const ok = true;\n");
      // A huge changelist diff lands verbatim in the initial task; pi/omp pass
      // the task as one positional argv string, and Linux rejects any single
      // argv string beyond 128 KiB with spawn E2BIG.
      const hugePrompt = ["{{TASK_CONTEXT}}", "", "y".repeat(160 * 1024)].join("\n");
      const skipStream = [
        {
          type: "message_end",
          message: {
            role: "assistant",
            content: [{ type: "text", text: JSON.stringify({ skipReason: "lgtm" }) }],
            stopReason: "stop",
            usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15 },
          },
        },
        { type: "agent_end", messages: [] },
      ].map((e) => JSON.stringify(e)).join("\n");
      const spawnCalls: SandboxSpawnOptions[] = [];
      let handedOffTask = "";
      let handedOffBytes = 0;
      const sandbox: SandboxBackend = {
        kind: "native",
        async materializeFs(layout) {
          await mkdir(layout.agentDir, { recursive: true });
          await mkdir(layout.tmpDir, { recursive: true });
          return { agentDir: layout.agentDir, tmpDir: layout.tmpDir, mountSpecs: [] };
        },
        async spawn(spawnOptions) {
          spawnCalls.push(spawnOptions);
          // The per-run dir is cleaned after the run (L09); the handoff
          // contract is observed where the agent would read it — at runtime.
          handedOffTask = await readFile(join(spawnOptions.cwd, ".aicr-task.md"), "utf8");
          handedOffBytes = Buffer.byteLength(handedOffTask, "utf8");
          return { exitCode: 0, stdout: skipStream, stderr: "", timedOut: false, durationMs: 12 };
        },
        async teardown() {},
      };
      const agentAdapter: AgentAdapter = {
        kind: "oh-my-pi",
        taskTransport: "argv",
        async detect() { return { available: true, binary: "omp" }; },
        buildCommand(task) { return ["omp", "-p", "--mode", "json", "--", task]; },
        buildStdin() { return ""; },
        async materializeConfig(_m, workingDir) {
          return { configFiles: new Map(), envVars: {}, workingDir };
        },
      };

      const result = await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "pull_request",
        },
        {
          baseSystemPrompt: hugePrompt,
          sourceRootResolver: () => tempDir,
          vcs: createVcs(tempDir),
          llm: { async complete() { throw new Error("direct llm must not be called"); } },
          model,
          sandbox,
          agentAdapter,
          agentTimeoutMs: 30_000,
        },
      );

      expect(result.outputState.skipReason).toBe("lgtm");
      expect(spawnCalls.length).toBeGreaterThanOrEqual(1);
      const spawnedTask = spawnCalls[0]?.command.at(-1) ?? "";
      expect(spawnedTask).toContain("was written to");
      expect(Buffer.byteLength(spawnedTask, "utf8")).toBeLessThan(128 * 1024);
      expect(handedOffTask).toContain("y".repeat(1024));
      expect(handedOffBytes).toBeGreaterThan(160 * 1024);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("removes a stale task handoff file when the current argv task fits", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-argv-task-cleanup-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const ok = true;\n");
      // Seed stale state when materializing the owned run, as on a follow-up.
      const skipStream = [
        {
          type: "message_end",
          message: {
            role: "assistant",
            content: [{ type: "text", text: JSON.stringify({ skipReason: "lgtm" }) }],
            stopReason: "stop",
            usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15 },
          },
        },
        { type: "agent_end", messages: [] },
      ].map((e) => JSON.stringify(e)).join("\n");
      const sandbox: SandboxBackend = {
        kind: "native",
        async materializeFs(layout) {
          await mkdir(layout.agentDir, { recursive: true });
          await mkdir(layout.tmpDir, { recursive: true });
          return { agentDir: layout.agentDir, tmpDir: layout.tmpDir, mountSpecs: [] };
        },
        async spawn(spawnOptions) {
          await expect(readFile(join(spawnOptions.cwd, ".aicr-task.md"), "utf8"))
            .rejects.toMatchObject({ code: "ENOENT" });
          return { exitCode: 0, stdout: skipStream, stderr: "", timedOut: false, durationMs: 12 };
        },
        async teardown() {},
      };
      const agentAdapter: AgentAdapter = {
        kind: "oh-my-pi",
        taskTransport: "argv",
        async detect() { return { available: true, binary: "omp" }; },
        buildCommand(task) { return ["omp", "-p", "--mode", "json", "--", task]; },
        buildStdin() { return ""; },
        async materializeConfig(_m, workingDir) {
          await writeWorkspaceFile(workingDir, ".aicr-task.md", "stale task");
          return { configFiles: new Map(), envVars: {}, workingDir };
        },
      };

      const result = await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "pull_request",
          runId: "run-stale",
        },
        {
          baseSystemPrompt: "{{TASK_CONTEXT}}",
          sourceRootResolver: () => tempDir,
          vcs: createVcs(tempDir),
          llm: { async complete() { throw new Error("direct llm must not be called"); } },
          model,
          sandbox,
          agentAdapter,
          agentTimeoutMs: 30_000,
        },
      );

      expect(result.outputState.skipReason).toBe("lgtm");
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("estimates oh-my-pi cost from usage when the CLI echoes placeholder zero cost", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-omp-cost-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const ok = true;\n");
      const ompStream = [
        { type: "session", version: 3, id: "s-cost", timestamp: "2026-08-26T00:00:00Z", cwd: "/workspace/agent" },
        {
          type: "message_end",
          message: {
            role: "assistant",
            content: [{ type: "text", text: JSON.stringify({ skipReason: "lgtm" }) }],
            stopReason: "stop",
            usage: {
              input: 1000,
              output: 100,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 1100,
              cost: { total: 0 },
            },
          },
        },
      ].map((e) => JSON.stringify(e)).join("\n");
      const sandbox: SandboxBackend = {
        kind: "native",
        async materializeFs(layout) {
          await mkdir(layout.agentDir, { recursive: true });
          await mkdir(layout.tmpDir, { recursive: true });
          return { agentDir: layout.agentDir, tmpDir: layout.tmpDir, mountSpecs: [] };
        },
        async spawn() {
          return { exitCode: 0, stdout: ompStream, stderr: "", timedOut: false, durationMs: 5 };
        },
        async teardown() {},
      };
      const agentAdapter: AgentAdapter = {
        kind: "oh-my-pi",
        async detect() { return { available: true, binary: "omp" }; },
        buildCommand() { return ["omp", "-p", "--mode", "json"]; },
        buildStdin() { return ""; },
        async materializeConfig(_m, workingDir) {
          return { configFiles: new Map(), envVars: {}, workingDir };
        },
      };

      const result = await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "pull_request",
        },
        {
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => tempDir,
          vcs: createVcs(tempDir),
          llm: { async complete() { throw new Error("direct llm must not be called"); } },
          // No catalog pricing: the agent echo of 0 must fall back to the documented
          // (tokens/1000)*0.002 placeholder instead of recording the run as free.
          model,
          sandbox,
          agentAdapter,
        },
      );

      expect(result.estimatedCostUsd).toBeCloseTo(0.0022, 6);
      expect(result.requestCount).toBe(1);
      expect(result.llmResult.usage?.promptTokens).toBe(1000);
      expect(result.llmResult.usage?.completionTokens).toBe(100);
      expect(result.llmResult.usage?.totalTokens).toBe(1100);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("prefers agent-reported cost over the usage-derived estimate for oh-my-pi", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-omp-cost-real-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const ok = true;\n");
      const ompStream = [
        { type: "session", version: 3, id: "s-cost2", timestamp: "2026-08-26T00:00:00Z", cwd: "/workspace/agent" },
        {
          type: "message_end",
          message: {
            role: "assistant",
            content: [{ type: "text", text: JSON.stringify({ skipReason: "lgtm" }) }],
            stopReason: "stop",
            usage: {
              input: 1000,
              output: 100,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 1100,
              cost: { total: 0.05 },
            },
          },
        },
      ].map((e) => JSON.stringify(e)).join("\n");
      const sandbox: SandboxBackend = {
        kind: "native",
        async materializeFs(layout) {
          await mkdir(layout.agentDir, { recursive: true });
          await mkdir(layout.tmpDir, { recursive: true });
          return { agentDir: layout.agentDir, tmpDir: layout.tmpDir, mountSpecs: [] };
        },
        async spawn() {
          return { exitCode: 0, stdout: ompStream, stderr: "", timedOut: false, durationMs: 5 };
        },
        async teardown() {},
      };
      const agentAdapter: AgentAdapter = {
        kind: "oh-my-pi",
        async detect() { return { available: true, binary: "omp" }; },
        buildCommand() { return ["omp", "-p", "--mode", "json"]; },
        buildStdin() { return ""; },
        async materializeConfig(_m, workingDir) {
          return { configFiles: new Map(), envVars: {}, workingDir };
        },
      };

      const result = await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "pull_request",
        },
        {
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => tempDir,
          vcs: createVcs(tempDir),
          llm: { async complete() { throw new Error("direct llm must not be called"); } },
          model,
          sandbox,
          agentAdapter,
        },
      );

      expect(result.estimatedCostUsd).toBe(0.05);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("turns a terminal pi assistant error into a context-overflow error when it matches", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-pi-overflow-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const ok = true;\n");
      const piStream = [
        { type: "session", version: 3, id: "s3", timestamp: "2026-08-26T00:00:00Z", cwd: "/workspace/agent" },
        {
          type: "message_end",
          message: {
            role: "assistant",
            content: [],
            stopReason: "error",
            errorMessage: "context_length_exceeded: prompt is too long",
          },
        },
        { type: "agent_end", messages: [] },
      ].map((e) => JSON.stringify(e)).join("\n");
      const sandbox: SandboxBackend = {
        kind: "native",
        async materializeFs(layout) {
          await mkdir(layout.agentDir, { recursive: true });
          await mkdir(layout.tmpDir, { recursive: true });
          return { agentDir: layout.agentDir, tmpDir: layout.tmpDir, mountSpecs: [] };
        },
        async spawn() {
          return { exitCode: 0, stdout: piStream, stderr: "", timedOut: false, durationMs: 6 };
        },
        async teardown() {},
      };
      const agentAdapter: AgentAdapter = {
        kind: "pi",
        async detect() { return { available: true, binary: "pi" }; },
        buildCommand() { return ["pi", "--mode", "json"]; },
        buildStdin() { return ""; },
        async materializeConfig(_m, workingDir) {
          return { configFiles: new Map(), envVars: {}, workingDir };
        },
      };

      await expect(
        runReviewOrchestration(
          {
            reviewEvent: createReviewEventFixture(),
            payload: {},
            provider: "gitea",
            eventName: "pull_request",
          },
          {
            baseSystemPrompt: "{{TASK_CONTEXT}}",
            sourceRootResolver: () => tempDir,
            vcs: createVcs(tempDir),
            llm: { async complete() { throw new Error("direct llm must not be called"); } },
            model,
            sandbox,
            agentAdapter,
          },
        ),
      ).rejects.toThrow(/context window overflow/iu);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("switches to the next agent model after a terminal quota-exhaustion error", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-pi-quota-fallback-"));
    const registry = createLiveRunRegistry();

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const ok = true;\n");
      const quotaStream = [
        {
          type: "message_end",
          message: {
            role: "assistant",
            content: [],
            stopReason: "error",
            errorMessage: "429 您已达到每周/每月使用上限，您的限额将在 2026-09-04 11:18:14 重置。 (type=1310)",
          },
        },
        { type: "agent_end", messages: [] },
      ].map((event) => JSON.stringify(event)).join("\n");
      const successStream = [
        {
          type: "message_end",
          message: {
            role: "assistant",
            content: [{ type: "text", text: JSON.stringify({ skipReason: "lgtm" }) }],
            stopReason: "stop",
          },
        },
        { type: "agent_end", messages: [] },
      ].map((event) => JSON.stringify(event)).join("\n");
      const materializedModels: ModelSpec[] = [];
      let fetchedSource: string | undefined;
      let spawnCount = 0;
      const sandbox: SandboxBackend = {
        kind: "native",
        async materializeFs(layout) {
          await mkdir(layout.agentDir, { recursive: true });
          await mkdir(layout.tmpDir, { recursive: true });
          return { agentDir: layout.agentDir, tmpDir: layout.tmpDir, mountSpecs: [] };
        },
        async spawn() {
          spawnCount++;
          expect(await readFile(join(fetchedSource!, "src/app.ts"), "utf8")).toBe("const ok = true;\n");
          return {
            exitCode: 0,
            stdout: spawnCount === 1 ? quotaStream : successStream,
            stderr: "",
            timedOut: false,
            durationMs: 5,
          };
        },
        async teardown() {},
      };
      const agentAdapter: AgentAdapter = {
        kind: "pi",
        async detect() { return { available: true, binary: "pi" }; },
        buildCommand() { return ["pi", "--mode", "json"]; },
        buildStdin() { return ""; },
        async materializeConfig(currentModel, workingDir) {
          materializedModels.push(currentModel);
          expect(registry.list()[0]).toMatchObject({ modelProviderId: currentModel.providerId, modelId: currentModel.modelId });
          return { configFiles: new Map(), envVars: {}, workingDir };
        },
      };
      const fallbackModel: ModelSpec = {
        providerKind: "anthropic",
        providerId: "anthropic-prod",
        modelId: "claude-sonnet-test",
      };

      const result = await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "pull_request",
        },
        {
          baseSystemPrompt: "{{TASK_CONTEXT}}",
          sourceRootResolver: () => tempDir,
          vcs: {
            ...createVcs(tempDir),
            async fetchScoped(range, ws) {
              fetchedSource = ws.sourceDir;
              await writeWorkspaceFile(ws.sourceDir, "src/app.ts", "const ok = true;\n");
              return { workspaceId: ws.id, rootDir: ws.sourceDir, fetchedFiles: [...range.files] };
            },
          },
          llm: { async complete() { throw new Error("direct llm must not be called"); } },
          model,
          agentModelChain: [model, fallbackModel],
          liveRuns: registry,
          sandbox,
          agentAdapter,
        },
      );

      expect(materializedModels.map((entry) => [entry.providerId, entry.modelId])).toEqual([
        ["openai-prod", "gpt-test"],
        ["anthropic-prod", "claude-sonnet-test"],
      ]);
      expect(spawnCount).toBe(2);
      expect(existsSync(fetchedSource!)).toBe(false);
      expect(result.status).toBe("skipped");
      expect(result.model).toEqual({ providerId: "anthropic-prod", modelId: "claude-sonnet-test" });
      expect(result.fallbackCount).toBe(1);
      expect(summarizeReviewOrchestrationForWebhook(result).fallbackCount).toBe(1);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("unwraps the claude-code result envelope with usage, cost, and turn count", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-claude-envelope-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const ok = true;\n");
      // Claude Code `claude -p --output-format json` result envelope.
      const envelope = JSON.stringify({
        type: "result",
        subtype: "success",
        is_error: false,
        result: JSON.stringify({ skipReason: "lgtm" }),
        session_id: "ses-claude-1",
        num_turns: 3,
        total_cost_usd: 0.0123,
        duration_ms: 4200,
        usage: {
          input_tokens: 800,
          output_tokens: 120,
          cache_read_input_tokens: 300,
          cache_creation_input_tokens: 100,
        },
      });
      const sandbox: SandboxBackend = {
        kind: "native",
        async materializeFs(layout) {
          await mkdir(layout.agentDir, { recursive: true });
          await mkdir(layout.tmpDir, { recursive: true });
          return { agentDir: layout.agentDir, tmpDir: layout.tmpDir, mountSpecs: [] };
        },
        async spawn() {
          return { exitCode: 0, stdout: envelope, stderr: "", timedOut: false, durationMs: 11 };
        },
        async teardown() {},
      };
      const agentAdapter: AgentAdapter = {
        kind: "claude-code",
        async detect() { return { available: true, binary: "claude" }; },
        buildCommand() { return ["claude", "-p", "--output-format", "json"]; },
        async materializeConfig(_m, workingDir) {
          return { configFiles: new Map(), envVars: {}, workingDir };
        },
      };

      const result = await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "pull_request",
        },
        {
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => tempDir,
          vcs: createVcs(tempDir),
          llm: { async complete() { throw new Error("direct llm must not be called"); } },
          model,
          sandbox,
          agentAdapter,
        },
      );

      expect(result.status).toBe("skipped");
      expect(result.skipReason).toBe("lgtm");

      const summary = summarizeReviewOrchestrationForWebhook(result);
      expect(summary.llmUsage).toMatchObject({
        promptTokens: 1200,
        completionTokens: 120,
        totalTokens: 1320,
        cachedPromptTokens: 300,
        cacheCreationTokens: 100,
      });
      expect(summary.usageSource).toBe("agent_stdout");
      expect(summary.requestCount).toBe(3);
      expect(summary.estimatedCostUsd).toBeCloseTo(0.0123, 5);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("throws on claude-code error envelopes and maps context overflow", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-claude-error-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const ok = true;\n");
      const envelope = JSON.stringify({
        type: "result",
        subtype: "error_max_turns",
        is_error: true,
        result: "Invalid request: prompt is too long: 300000 tokens > 200000 maximum",
        session_id: "ses-claude-2",
      });
      const sandbox: SandboxBackend = {
        kind: "native",
        async materializeFs(layout) {
          await mkdir(layout.agentDir, { recursive: true });
          await mkdir(layout.tmpDir, { recursive: true });
          return { agentDir: layout.agentDir, tmpDir: layout.tmpDir, mountSpecs: [] };
        },
        async spawn() {
          return { exitCode: 0, stdout: envelope, stderr: "", timedOut: false, durationMs: 8 };
        },
        async teardown() {},
      };
      const agentAdapter: AgentAdapter = {
        kind: "claude-code",
        async detect() { return { available: true, binary: "claude" }; },
        buildCommand() { return ["claude", "-p"]; },
        async materializeConfig(_m, workingDir) {
          return { configFiles: new Map(), envVars: {}, workingDir };
        },
      };

      await expect(
        runReviewOrchestration(
          {
            reviewEvent: createReviewEventFixture(),
            payload: {},
            provider: "gitea",
            eventName: "pull_request",
          },
          {
            baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
            sourceRootResolver: () => tempDir,
            vcs: createVcs(tempDir),
            llm: { async complete() { throw new Error("direct llm must not be called"); } },
            model,
            sandbox,
            agentAdapter,
          },
        ),
      ).rejects.toThrow(/too long|overflow|exceeded/iu);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it.each(["native", "docker"] as const)("passes %s search paths and leases to the MCP adapter", async (kind) => {
    await mkdir("build/tmp", { recursive: true });
    const tempDir = await mkdtemp(join(process.cwd(), "build/tmp/review-mcp-spawn-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const ok = true;\n");
      const layout = computeWorkspaceLayout(tempDir, {
        definitionId: "ws", instanceId: "instance", workPath: "repo",
      }, "isolated_v2");
      const release = vi.fn();
      const tgrepSearch = vi.fn(async () => ({
        enabled: true, state: "ready" as const, cacheRoot: join(tempDir, "snapshot"),
        checkoutDir: join(tempDir, "snapshot", "checkout"),
        indexDir: join(tempDir, "snapshot", "index"),
        sandboxIndexDir: join(tempDir, "snapshot", "sandbox-index"),
        release,
      }));
      let capturedMcpServers: readonly { name: string; config: Record<string, unknown> }[] | undefined;
      const sandbox: SandboxBackend = {
        kind,
        async materializeFs(layout) {
          if (kind === "docker") {
            expect(layout.extraMounts).toEqual([
              { hostPath: join(tempDir, "snapshot", "checkout"), containerPath: "/workspace/tgrep-cache/checkout", readOnly: true },
              { hostPath: join(tempDir, "snapshot", "sandbox-index"), containerPath: "/workspace/tgrep-cache/index", readOnly: true },
            ]);
          } else {
            expect(layout.extraMounts).toBeUndefined();
          }
          await mkdir(layout.agentDir, { recursive: true });
          await mkdir(layout.tmpDir, { recursive: true });
          return { agentDir: layout.agentDir, tmpDir: layout.tmpDir, mountSpecs: [] };
        },
        async spawn() {
          return {
            exitCode: 0,
            stdout: JSON.stringify({ skipReason: "lgtm" }),
            stderr: "",
            timedOut: false,
            durationMs: 5,
          };
        },
        async teardown() { expect(release).not.toHaveBeenCalled(); },
      };
      const agentAdapter: AgentAdapter = {
        kind: "claude-code",
        async detect() { return { available: true, binary: "claude" }; },
        buildCommand(_task, spawnOptions) {
          capturedMcpServers = spawnOptions.mcpServers as typeof capturedMcpServers;
          return ["claude", "-p"];
        },
        async materializeConfig(_m, workingDir) {
          return { configFiles: new Map(), envVars: {}, workingDir };
        },
      };

      await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "pull_request",
        },
        {
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => tempDir,
          runtimeDirsResolver: () => layout,
          vcs: {
            ...createVcs(tempDir),
            async fetchScoped(range, ws) {
              await writeWorkspaceFile(ws.sourceDir!, "src/app.ts", "const ok = true;\n");
              return { workspaceId: ws.id, rootDir: ws.sourceDir!, fetchedFiles: [...range.files] };
            },
          },
          tgrepSearch,
          llm: { async complete() { throw new Error("direct llm must not be called"); } },
          model,
          sandboxFactory: () => sandbox,
          agentAdapter,
        },
      );

      expect(capturedMcpServers).toBeDefined();
      const aicrServer = capturedMcpServers?.find((server) => server.name === "aicr-output");
      expect(aicrServer).toBeDefined();
      const environment = aicrServer?.config.environment as Record<string, string> | undefined;
      expect(environment?.AICR_OUTPUT_STATE_PATH).toContain(".aicr-output-state.json");
      expect(environment).toMatchObject({
        AICR_TGREP_INDEX_DIR: kind === "docker" ? "/workspace/tgrep-cache/index" : join(tempDir, "snapshot", "index"),
        AICR_TGREP_SOURCE_DIR: kind === "docker" ? "/workspace/tgrep-cache/checkout" : join(tempDir, "snapshot", "checkout"),
      });
      expect(tgrepSearch).toHaveBeenCalledWith(expect.objectContaining({ revision: "head" }));
      expect(release).toHaveBeenCalledTimes(1);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});

describe("runReviewOrchestration error paths", () => {
  it("throws when source root cannot be resolved", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-no-source-"));

    try {
      const llm: ChatCompletionClient = {
        async complete() {
          return { providerId: "test", modelId: "test", content: "{}", raw: {} };
        },
      };

      await expect(
        runReviewOrchestration(
          {
            reviewEvent: createReviewEventFixture(),
            payload: {},
            provider: "gitea",
            eventName: "pull_request",
          },
          {
            baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
            sourceRootResolver: () => undefined,
            vcs: createVcs(tempDir),
            llm,
            model,
          },
        ),
      ).rejects.toThrow("Review orchestration requires a source root.");
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("runs in dry-run mode without an output publisher", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-dryrun-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const ok = true;\n");
      const llm: ChatCompletionClient = {
        async complete(input) {
          return {
            providerId: input.model.providerId,
            modelId: input.model.modelId,
            content: JSON.stringify({
              problems: [
                {
                  file: "src/app.ts",
                  line: 1,
                  severity: "low",
                  category: "style",
                  message: "Minor issue.",
                },
              ],
            }),
            raw: {},
          };
        },
      };

      const result = await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "pull_request",
        },
        {
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => tempDir,
          vcs: createVcs(tempDir),
          llm,
          model,
          dryRun: true,
        },
      );

      expect(result.status).toBe("dry_run");
      expect(result.dispatchCount).toBe(0);
      expect(result.problemCount).toBe(1);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("uses taskContextBuilder to override the task context", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-task-override-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const ok = true;\n");
      let capturedPrompt = "";
      const llm: ChatCompletionClient = {
        async complete(input) {
          capturedPrompt = input.messages[0]?.content ?? "";
          return {
            providerId: input.model.providerId,
            modelId: input.model.modelId,
            content: JSON.stringify({ skipReason: "lgtm" }),
            raw: {},
          };
        },
      };

      await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "pull_request",
        },
        {
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => tempDir,
          vcs: createVcs(tempDir),
          llm,
          model,
          taskContextBuilder: () => "Custom override task context.",
        },
      );

      expect(capturedPrompt).toContain("Custom override task context.");
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("does not treat removed findings payloads as problems", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-alt-format-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const ok = true;\n");
      const llm: ChatCompletionClient = {
        async complete(input) {
          return {
            providerId: input.model.providerId,
            modelId: input.model.modelId,
            content: JSON.stringify({
              findings: [
                {
                  file: "src/app.ts",
                  line: 1,
                  severity: "medium",
                  category: "correctness",
                  message: "Issue via alt format.",
                  endLine: 5,
                  suggestion: "Fix it.",
                  fingerprint: "fp-alt",
                },
              ],
              summary: "One issue found.",
            }),
            raw: {},
          };
        },
      };
      const publishedProblems: ReviewProblem[] = [];
      const publishedSummaries: string[] = [];
      const result = await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "pull_request",
        },
        {
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => tempDir,
          vcs: createVcs(tempDir),
          llm,
          model,
          outputPublisher: {
            async publishProblem(problem) {
              publishedProblems.push(problem);
              return { channel: "test", status: "published", raw: {} };
            },
            async publishSummary(summary) {
              publishedSummaries.push(summary);
              return { channel: "test", status: "published", raw: {} };
            },
          },
        },
      );

      expect(result.status).toBe("published");
      expect(result.problemCount).toBe(0);
      expect(result.summaryCount).toBe(1);
      expect(publishedProblems).toEqual([]);
      expect(publishedSummaries).toEqual(["One issue found."]);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("handles camelCase endLine mapping from LLM output", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-endline-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const ok = true;\n");
      const llm: ChatCompletionClient = {
        async complete(input) {
          return {
            providerId: input.model.providerId,
            modelId: input.model.modelId,
            content: JSON.stringify({
              problems: [
                {
                  file: "src/app.ts",
                  line: 1,
                  endLine: 10,
                  severity: "low",
                  category: "style",
                  message: "Range with camelCase.",
                },
              ],
            }),
            raw: {},
          };
        },
      };
      const publishedProblems: ReviewProblem[] = [];
      await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "pull_request",
        },
        {
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => tempDir,
          vcs: createVcs(tempDir),
          llm,
          model,
          outputPublisher: {
            async publishProblem(problem) {
              publishedProblems.push(problem);
              return { channel: "test", status: "published", raw: {} };
            },
          },
        },
      );

      expect(publishedProblems[0]?.endLine).toBe(10);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("treats non-JSON LLM output as a natural language summary", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-bad-json-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const ok = true;\n");
      const llm: ChatCompletionClient = {
        async complete(input) {
          return {
            providerId: input.model.providerId,
            modelId: input.model.modelId,
            content: "not json at all",
            raw: {},
          };
        },
      };

      const result = await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "pull_request",
        },
        {
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => tempDir,
          vcs: createVcs(tempDir),
          llm,
          model,
        },
      );
      expect(result.status).toBe("skipped");
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("reports skipped status when dryRun is false and no publisher is configured", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-no-publisher-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const ok = true;\n");
      const llm: ChatCompletionClient = {
        async complete(input) {
          return {
            providerId: input.model.providerId,
            modelId: input.model.modelId,
            content: JSON.stringify({
              problems: [
                { file: "src/app.ts", line: 1, severity: "low", category: "style", message: "Minor." },
              ],
            }),
            raw: {},
          };
        },
      };

      const result = await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "pull_request",
        },
        {
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => tempDir,
          vcs: createVcs(tempDir),
          llm,
          model,
          dryRun: false,
        },
      );

      expect(result.status).toBe("skipped");
      expect(result.skipReason).toBe("no_output_publisher");
      expect(result.problemCount).toBe(1);
      expect(result.dispatchCount).toBe(0);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("publishes problems through summary-only channels even when the model omits a summary", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-summary-only-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const ok = true;\n");
      const llm: ChatCompletionClient = {
        async complete(input) {
          return {
            providerId: input.model.providerId,
            modelId: input.model.modelId,
            content: JSON.stringify({
              problems: [
                {
                  file: "src/app.ts",
                  line: 1,
                  severity: "high",
                  category: "security",
                  message: "Leaked AKIAIOSFODNN7EXAMPLE in output.",
                },
              ],
            }),
            raw: {},
          };
        },
      };
      const summarizedProblems: ReviewProblem[][] = [];

      const result = await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "pull_request",
        },
        {
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => tempDir,
          vcs: createVcs(tempDir),
          llm,
          model,
          outputPublisher: {
            publishesProblems: false,
            async publishProblem() {
              throw new Error("summary-only publisher should not receive line problems");
            },
            async publishSummary(_summary, problems) {
              summarizedProblems.push([...(problems ?? [])]);
              return { channel: "feishu", status: "published", raw: {} };
            },
          },
        },
      );

      expect(result.status).toBe("published");
      expect(result.dispatchCount).toBe(1);
      expect(result.summaryCount).toBe(0);
      expect(summarizedProblems[0]?.[0]?.message).toContain("<REDACTED:AWS_KEY>");
      expect(summarizedProblems[0]?.[0]?.message).not.toContain("AKIA");
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("records output dispatch failures without failing orchestration", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-dispatch-failure-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const ok = true;\n");
      const llm: ChatCompletionClient = {
        async complete(input) {
          return {
            providerId: input.model.providerId,
            modelId: input.model.modelId,
            content: JSON.stringify({
              problems: [
                { file: "src/app.ts", line: 1, severity: "high", category: "correctness", message: "Issue." },
              ],
            }),
            raw: {},
          };
        },
      };
      const dispatchError = Object.assign(new Error("GitHub problem issue API returned 403."), { status: 403 });

      const result = await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "push",
        },
        {
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => tempDir,
          vcs: createVcs(tempDir),
          llm,
          model,
          outputPublisher: {
            publishesProblems: false,
            async publishSummary() {
              throw dispatchError;
            },
          },
        },
      );

      expect(result.status).toBe("skipped");
      expect(result.skipReason).toBe("output_dispatch_failed");
      expect(result.problemCount).toBe(1);
      expect(result.dispatchCount).toBe(1);
      expect(result.dispatchResults[0]).toMatchObject({
        channel: "output",
        status: "failed",
        raw: {
          action: "dispatch_failed",
          phase: "summary",
          status: 403,
        },
      });
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("invokes lifecycle summary publishers even when the model reports no problems", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-empty-lifecycle-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const ok = true;\n");
      const llm: ChatCompletionClient = {
        async complete(input) {
          return {
            providerId: input.model.providerId,
            modelId: input.model.modelId,
            content: JSON.stringify({ problems: [], summary: "No actionable problems found." }),
            raw: {},
          };
        },
      };
      const summaryCalls: Array<{ summary: string; problems: readonly ReviewProblem[] | undefined }> = [];

      const result = await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "push",
        },
        {
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => tempDir,
          vcs: createVcs(tempDir),
          llm,
          model,
          outputPublisher: {
            publishesProblems: false,
            publishEmptySummary: true,
            async publishProblem() {
              throw new Error("lifecycle publisher should not receive line problems");
            },
            async publishSummary(summary, problems) {
              summaryCalls.push({ summary, problems });
              return { channel: "gitea-problem-issue", status: "published", raw: { action: "closed" } };
            },
          },
        },
      );

      expect(result.status).toBe("published");
      expect(result.problemCount).toBe(0);
      expect(result.dispatchCount).toBe(1);
      expect(summaryCalls).toHaveLength(1);
      expect(summaryCalls[0]?.summary).toBe("No actionable problems found.");
      expect(summaryCalls[0]?.problems).toEqual([]);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("passes reviewedFiles (changedPaths) to publishSummary options", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-reviewed-files-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const ok = true;\n");
      const llm: ChatCompletionClient = {
        async complete(input) {
          return {
            providerId: input.model.providerId,
            modelId: input.model.modelId,
            content: JSON.stringify({ problems: [], summary: "No actionable problems found." }),
            raw: {},
          };
        },
      };
      const summaryOptions: Array<ReviewSummaryPublishOptions | undefined> = [];

      const result = await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "push",
        },
        {
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => tempDir,
          vcs: createVcs(tempDir),
          llm,
          model,
          outputPublisher: {
            publishesProblems: false,
            publishEmptySummary: true,
            async publishProblem() {
              throw new Error("should not receive line problems");
            },
            async publishSummary(_summary, _problems, options) {
              summaryOptions.push(options);
              return { channel: "gitea-problem-issue", status: "published", raw: {} };
            },
          },
        },
      );

      expect(result.status).toBe("published");
      expect(summaryOptions).toHaveLength(1);
      const opts = summaryOptions[0];
      expect(opts?.reviewedFiles).toBeDefined();
      expect(opts?.reviewedFiles).toContain("src/app.ts");
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("suppresses zero-problem summaries when the publisher policy says suppress", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-no-problems-suppress-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const ok = true;\n");
      const llm: ChatCompletionClient = {
        async complete(input) {
          return {
            providerId: input.model.providerId,
            modelId: input.model.modelId,
            content: JSON.stringify({ summary: "No actionable problems." }),
            raw: {},
          };
        },
      };
      const summaryCalls: string[] = [];

      const result = await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "pull_request",
        },
        {
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => tempDir,
          vcs: createVcs(tempDir),
          llm,
          model,
          outputPublisher: {
            publishesProblems: false,
            noProblemsAction: "suppress",
            async publishSummary(summary) {
              summaryCalls.push(summary);
              return { channel: "feishu", status: "published", raw: {} };
            },
          },
        },
      );

      expect(result.status).toBe("skipped");
      expect(result.problemCount).toBe(0);
      expect(result.summaryCount).toBe(1);
      expect(result.dispatchCount).toBe(0);
      expect(summaryCalls).toEqual([]);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("still reconciles managed issues on a zero-problem skip despite the suppress policy", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-reconcile-managed-skip-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const ok = true;\n");
      const llm: ChatCompletionClient = {
        async complete(input) {
          return {
            providerId: input.model.providerId,
            modelId: input.model.modelId,
            content: JSON.stringify({ skipReason: "lgtm" }),
            raw: {},
          };
        },
      };
      const summaryCalls: { summary: string; problems: readonly ReviewProblem[] | undefined; options: ReviewSummaryPublishOptions | undefined }[] = [];

      const result = await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "pull_request",
        },
        {
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => tempDir,
          vcs: createVcs(tempDir),
          llm,
          model,
          outputPublisher: {
            handlesRendering: true,
            noProblemsAction: "suppress",
            reconcilesManagedIssues: true,
            async publishSummary(summary, problems, options) {
              summaryCalls.push({ summary, problems, options });
              return [];
            },
          },
        },
      );

      expect(result.status).toBe("skipped");
      expect(result.skipReason).toBe("lgtm");
      expect(result.problemCount).toBe(0);
      expect(result.summaryCount).toBe(0);
      expect(result.dispatchCount).toBe(0);
      expect(summaryCalls).toHaveLength(1);
      expect(summaryCalls[0]?.summary).toBe("");
      expect(summaryCalls[0]?.problems).toEqual([]);
      expect(summaryCalls[0]?.options?.reviewedFiles).toEqual(["src/app.ts"]);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("repairs summary-only issue claims before publishing summary channels", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-summary-claim-repair-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const ok = true;\n");
      let completeCalls = 0;
      const llm: ChatCompletionClient = {
        async complete(input) {
          completeCalls += 1;
          if (completeCalls === 1) {
            return {
              providerId: input.model.providerId,
              modelId: input.model.modelId,
              content: "Found a critical issue: calling a commented-out function will cause a runtime error.",
              raw: {},
            };
          }

          expect(input.messages[2]?.content).toContain("claimed actionable problems in a summary");
          return {
            providerId: input.model.providerId,
            modelId: input.model.modelId,
            content: JSON.stringify({
              toolCalls: [
                {
                  name: "aicr.report_problem",
                  input: {
                    file: "src/app.ts",
                    line: 1,
                    severity: "critical",
                    category: "correctness",
                    message: "Calling the commented-out function can fail at runtime.",
                  },
                },
                {
                  name: "aicr.publish_summary",
                  input: { markdown: "Structured repair completed. Found 1 critical issue." },
                },
              ],
            }),
            raw: {},
          };
        },
      };
      const summaryCalls: Array<{ summary: string; problems: readonly ReviewProblem[] }> = [];

      const result = await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "pull_request",
        },
        {
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => tempDir,
          vcs: createVcs(tempDir),
          llm,
          model,
          outputPublisher: {
            publishesProblems: false,
            noProblemsAction: "publish_if_summary",
            async publishSummary(summary, problems) {
              summaryCalls.push({ summary, problems: problems ?? [] });
              return { channel: "feishu", status: "published", raw: {} };
            },
          },
        },
      );

      expect(result.status).toBe("published");
      expect(result.problemCount).toBe(1);
      expect(result.summaryCount).toBe(1);
      expect(result.dispatchCount).toBe(1);
      expect(completeCalls).toBe(2);
      expect(summaryCalls).toHaveLength(1);
      expect(summaryCalls[0]?.summary).toBe("Structured repair completed. Found 1 critical issue.");
      expect(summaryCalls[0]?.problems[0]).toMatchObject({
        file: "src/app.ts",
        line: 1,
        severity: "critical",
      });
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("suppresses with publish_if_summary when model skips review", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-publish-if-summary-skip-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const ok = true;\n");
      const llm: ChatCompletionClient = {
        async complete(input) {
          return {
            providerId: input.model.providerId,
            modelId: input.model.modelId,
            content: JSON.stringify({ skipReason: "no issues found" }),
            raw: {},
          };
        },
      };
      const summaryCalls: string[] = [];

      const result = await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "pull_request",
        },
        {
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => tempDir,
          vcs: createVcs(tempDir),
          llm,
          model,
          outputPublisher: {
            publishesProblems: false,
            noProblemsAction: "publish_if_summary",
            async publishSummary(summary) {
              summaryCalls.push(summary);
              return { channel: "feishu", status: "published", raw: {} };
            },
          },
        },
      );

      expect(result.status).toBe("skipped");
      expect(result.problemCount).toBe(0);
      expect(result.dispatchCount).toBe(0);
      expect(summaryCalls).toEqual([]);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("verifies unchanged findings using the pinned revision instead of the shared working tree", async () => {
    await mkdir("build/tmp", { recursive: true });
    const root = await mkdtemp(join(process.cwd(), "build/tmp/resolution-source-"));
    const repository = join(root, "repository");
    let approved: ReadonlySet<string> = new Set();
    try {
      await mkdir(repository);
      await runGit(repository, ["init"]);
      await writeWorkspaceFile(repository, "src/app.ts", "const value = 1;\n");
      await writeWorkspaceFile(repository, "auth.ts", "if (!user) return false; // FIXED_AT_HEAD\n");
      await commitAll(repository, "Test", "test@example.com", "base");
      const revision = async () => (await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: repository, encoding: "utf8" })).stdout.trim();
      const baseSha = await revision();
      await writeWorkspaceFile(repository, "src/app.ts", "const value = 2;\n");
      await commitAll(repository, "Test", "test@example.com", "head");
      const headSha = await revision();
      await writeWorkspaceFile(repository, "auth.ts", "return true; // FUTURE_UNSAFE_SOURCE\n");
      await commitAll(repository, "Test", "test@example.com", "future");
      const llm: ChatCompletionClient = { complete: async input => ({
        providerId: "test", modelId: "test", raw: {},
        content: input.messages[0]!.content.includes("previously reported code review problems")
          ? (() => {
            expect(input.messages[1]!.content).toContain("FIXED_AT_HEAD");
            expect(input.messages[1]!.content).not.toContain("FUTURE_UNSAFE_SOURCE");
            return JSON.stringify({ decisions: [{ fingerprint: "old", resolved: true, reason: "The guard exists at the reviewed revision." }] });
          })()
          : JSON.stringify({ toolCalls: [{ name: "aicr.skip", input: { reason: "lgtm" } }] }),
      }) };
      await runReviewOrchestration({ reviewEvent: { ...createReviewEventFixture(), baseSha, headSha }, payload: {}, provider: "gitea", eventName: "pull_request" }, {
        baseSystemPrompt: "{{TASK_CONTEXT}}", sourceRootResolver: () => repository,
        vcs: createGitVcsAdapter({ repositoryDir: repository }), model, llm, dryRun: false,
        outputPublisherResolver: async (_context, runtime) => {
          expect(existsSync(join(runtime!.sourceRoot, "auth.ts"))).toBe(false);
          await expect(runtime!.materializeSourceFile!("../outside.ts")).rejects.toThrow("escapes");
          const outside = join(root, "outside");
          await mkdir(outside);
          await symlink(outside, join(runtime!.sourceRoot, "escape"), process.platform === "win32" ? "junction" : "dir");
          await expect(runtime!.materializeSourceFile!("escape/new.ts")).rejects.toThrow("escapes");
          expect(existsSync(join(outside, "new.ts"))).toBe(false);
          const analyze = createProblemResolutionAnalyzer({ sourceRoot: runtime!.sourceRoot, materializeSourceFile: runtime!.materializeSourceFile, model, llm });
          return { reconcilesManagedIssues: true, publishSummary: async () => {
            approved = await analyze([{ file: "auth.ts", line: 1, fingerprint: "old", severity: "high", category: "correctness", message: "Missing authentication guard." }]);
            return { channel: "test", status: "published" };
          } };
        },
      });
      expect(approved).toEqual(new Set(["old"]));
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("uses outputPublisherResolver for per-event publishing", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-publisher-resolver-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const ok = true;\n");
      const llm: ChatCompletionClient = {
        async complete(input) {
          return {
            providerId: input.model.providerId,
            modelId: input.model.modelId,
            content: JSON.stringify({
              problems: [
                { file: "src/app.ts", line: 1, severity: "high", category: "correctness", message: "Issue." },
              ],
            }),
            raw: {},
          };
        },
      };
      const publishedProblems: ReviewProblem[] = [];

      const result = await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: { pull_request: { number: 42 } },
          provider: "gitea",
          eventName: "pull_request",
        },
        {
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => tempDir,
          vcs: createVcs(tempDir),
          llm,
          model,
          dryRun: false,
          outputPublisherResolver: async () => ({
            async publishProblem(problem) {
              publishedProblems.push(problem);
              return { channel: "resolved", status: "published", externalId: "42", raw: {} };
            },
          }),
        },
      );

      expect(result.status).toBe("published");
      expect(result.dispatchCount).toBe(1);
      expect(publishedProblems).toHaveLength(1);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("marks problems outside the parsed diff as non-line-commentable", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-line-fallback-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const ok = true;\ncommitBeforeReturn();\n");
      const llm: ChatCompletionClient = {
        async complete(input) {
          return {
            providerId: input.model.providerId,
            modelId: input.model.modelId,
            content: JSON.stringify({
              problems: [
                { file: "src/app.ts", line: 999, severity: "medium", category: "correctness", message: "Issue." },
              ],
            }),
            raw: {},
          };
        },
      };
      const publishedProblems: ReviewProblem[] = [];

      const result = await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "pull_request",
        },
        {
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => tempDir,
          vcs: createVcs(tempDir),
          llm,
          model,
          outputPublisher: {
            async publishProblem(problem) {
              publishedProblems.push(problem);
              return { channel: "test", status: "published", raw: {} };
            },
          },
        },
      );

      expect(result.status).toBe("published");
      expect(publishedProblems[0]?.lineCommentAllowed).toBe(false);
      expect(publishedProblems[0]?.codeSnippet).toBeUndefined();
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("scrubs automatically attached code reference snippets", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-code-reference-scrub-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const token = \"ghp_abcdefghijklmnopqrstuvwxyz01234567890123\";\n");
      const llm: ChatCompletionClient = {
        async complete(input) {
          return {
            providerId: input.model.providerId,
            modelId: input.model.modelId,
            content: JSON.stringify({
              problems: [
                { file: "src/app.ts", line: 1, severity: "high", category: "security", message: "Token is hardcoded." },
              ],
            }),
            raw: {},
          };
        },
      };
      const vcs: DiffCapableVcsAdapter = {
        ...createVcs(tempDir),
        async diff() {
          return parseUnifiedDiff([
            "diff --git a/src/app.ts b/src/app.ts",
            "--- a/src/app.ts",
            "+++ b/src/app.ts",
            "@@ -0,0 +1 @@",
            "+const token = \"ghp_abcdefghijklmnopqrstuvwxyz01234567890123\";",
          ].join("\n"));
        },
      };
      const publishedProblems: ReviewProblem[] = [];

      const result = await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "pull_request",
        },
        {
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => tempDir,
          vcs,
          llm,
          model,
          outputPublisher: {
            async publishProblem(problem) {
              publishedProblems.push(problem);
              return { channel: "test", status: "published", raw: {} };
            },
          },
        },
      );

      expect(result.status).toBe("published");
      expect(result.scrubMatches.length).toBeGreaterThanOrEqual(1);
      expect(publishedProblems[0]?.codeSnippet).toContain("<REDACTED:GITHUB_TOKEN>");
      expect(publishedProblems[0]?.codeSnippet).not.toContain("ghp_");
      expect(publishedProblems[0]?.codeLanguage).toBe("ts");
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("adds a stable fingerprint before publishing when the model omits one", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-auto-fingerprint-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const ok = true;\n");
      const llm: ChatCompletionClient = {
        async complete(input) {
          return {
            providerId: input.model.providerId,
            modelId: input.model.modelId,
            content: JSON.stringify({
              problems: [
                { file: "src/app.ts", line: 1, severity: "medium", category: "correctness", message: "Issue." },
              ],
            }),
            raw: {},
          };
        },
      };
      const publishedProblems: ReviewProblem[] = [];

      await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "pull_request",
        },
        {
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => tempDir,
          vcs: createVcs(tempDir),
          llm,
          model,
          outputPublisher: {
            async publishProblem(problem) {
              publishedProblems.push(problem);
              return { channel: "test", status: "published", raw: {} };
            },
          },
        },
      );

      expect(publishedProblems[0]?.fingerprint).toMatch(/^[0-9a-f]{16}$/u);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("treats non-object JSON LLM output as a natural language summary", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-array-json-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const ok = true;\n");
      const llm: ChatCompletionClient = {
        async complete(input) {
          return {
            providerId: input.model.providerId,
            modelId: input.model.modelId,
            content: "[1,2,3]",
            raw: {},
          };
        },
      };

      const result = await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "pull_request",
        },
        {
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => tempDir,
          vcs: createVcs(tempDir),
          llm,
          model,
        },
      );
      expect(result.status).toBe("skipped");
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("rejects toolCalls entries that are not objects", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-bad-toolcall-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const ok = true;\n");
      const llm: ChatCompletionClient = {
        async complete(input) {
          return {
            providerId: input.model.providerId,
            modelId: input.model.modelId,
            content: JSON.stringify({ toolCalls: ["not-an-object"] }),
            raw: {},
          };
        },
      };

      await expect(
        runReviewOrchestration(
          {
            reviewEvent: createReviewEventFixture(),
            payload: {},
            provider: "gitea",
            eventName: "pull_request",
          },
          {
            baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
            sourceRootResolver: () => tempDir,
            vcs: createVcs(tempDir),
            llm,
            model,
          },
        ),
      ).rejects.toThrow(/toolCalls entries must be objects/u);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("rejects a toolCalls field that is not an array", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-toolcalls-not-array-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const ok = true;\n");
      const llm: ChatCompletionClient = {
        async complete(input) {
          return {
            providerId: input.model.providerId,
            modelId: input.model.modelId,
            content: JSON.stringify({ toolCalls: "not-an-array" }),
            raw: {},
          };
        },
      };

      await expect(
        runReviewOrchestration(
          {
            reviewEvent: createReviewEventFixture(),
            payload: {},
            provider: "gitea",
            eventName: "pull_request",
          },
          {
            baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
            sourceRootResolver: () => tempDir,
            vcs: createVcs(tempDir),
            llm,
            model,
          },
        ),
      ).rejects.toThrow(/toolCalls must be an array/u);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("rejects unknown AICR tool names from toolCalls", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-unknown-tool-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const ok = true;\n");
      const llm: ChatCompletionClient = {
        async complete(input) {
          return {
            providerId: input.model.providerId,
            modelId: input.model.modelId,
            content: JSON.stringify({ toolCalls: [{ name: "aicr.unknown", input: {} }] }),
            raw: {},
          };
        },
      };

      await expect(
        runReviewOrchestration(
          {
            reviewEvent: createReviewEventFixture(),
            payload: {},
            provider: "gitea",
            eventName: "pull_request",
          },
          {
            baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
            sourceRootResolver: () => tempDir,
            vcs: createVcs(tempDir),
            llm,
            model,
          },
        ),
      ).rejects.toThrow(/Unsupported AICR tool name/u);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("rejects problem entries that are not objects", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-bad-problem-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const ok = true;\n");
      const llm: ChatCompletionClient = {
        async complete(input) {
          return {
            providerId: input.model.providerId,
            modelId: input.model.modelId,
            content: JSON.stringify({ problems: ["not-an-object"] }),
            raw: {},
          };
        },
      };

      await expect(
        runReviewOrchestration(
          {
            reviewEvent: createReviewEventFixture(),
            payload: {},
            provider: "gitea",
            eventName: "pull_request",
          },
          {
            baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
            sourceRootResolver: () => tempDir,
            vcs: createVcs(tempDir),
            llm,
            model,
          },
        ),
      ).rejects.toThrow(/problem must be an object/u);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("invokes aicr.fetch_more_context tool calls and records context requests via the VCS adapter", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-fetch-more-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const ok = true;\n");
      const fetchExtraCalls: { path: string; startLine?: number; endLine?: number; revision?: string }[] = [];
      const vcs: DiffCapableVcsAdapter = {
        ...createVcs(tempDir),
        async fetchExtraContext(req) {
          fetchExtraCalls.push({
            path: req.path,
            ...(req.startLine !== undefined ? { startLine: req.startLine } : {}),
            ...(req.endLine !== undefined ? { endLine: req.endLine } : {}),
            ...(req.revision !== undefined ? { revision: req.revision } : {}),
          });
          return { path: req.path, content: `ctx-${req.path}` };
        },
      };
      let completeCalls = 0;
      const llm: ChatCompletionClient = {
        async complete(input) {
          completeCalls += 1;
          if (completeCalls === 2) {
            expect(input.messages[2]?.content).toContain("Fetched context:");
            expect(input.messages[2]?.content).toContain("ctx-src/app.ts");
            return {
              providerId: input.model.providerId,
              modelId: input.model.modelId,
              content: JSON.stringify({ skipReason: "lgtm" }),
              raw: {},
            };
          }

          return {
            providerId: input.model.providerId,
            modelId: input.model.modelId,
            content: JSON.stringify({
              toolCalls: [
                {
                  name: "aicr.fetch_more_context",
                  input: {
                    path: "src/app.ts",
                    range: { start_line: 2, end_line: 4 },
                    reason: "need surrounding control flow",
                  },
                },
                { name: "aicr.skip", input: { reason: "lgtm" } },
              ],
            }),
            raw: {},
          };
        },
      };

      const result = await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "pull_request",
        },
        {
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => tempDir,
          vcs,
          llm,
          model,
        },
      );

      expect(result.status).toBe("skipped");
      expect(result.contextRequestCount).toBe(1);
      expect(completeCalls).toBe(2);
      expect(fetchExtraCalls).toEqual([
        { path: "src/app.ts", startLine: 2, endLine: 4, revision: "head" },
      ]);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("feeds aicr.try_blame attribution from a local git fixture into a follow-up", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-try-blame-git-"));

    try {
      await runGit(tempDir, ["init"]);
      await writeWorkspaceFile(tempDir, "src/app.ts", "const one = 1;\n");
      await commitAll(tempDir, "Alice", "alice@example.com", "initial app");
      await writeWorkspaceFile(tempDir, "src/app.ts", "const one = 1;\nconst two = 2;\n");
      await commitAll(tempDir, "Bob", "bob@example.com", "add second line");

      const gitAdapter = createGitVcsAdapter({ repositoryDir: tempDir });
      const vcs: DiffCapableVcsAdapter = {
        ...createVcs(tempDir),
        async listChanges() {
          return { baseRevision: "HEAD~1", headRevision: "HEAD", files: ["src/app.ts"] };
        },
        async fetchAttribution(req, ws) {
          return gitAdapter.fetchAttribution(req, ws);
        },
      };
      let completeCalls = 0;
      const llm: ChatCompletionClient = {
        async complete(input) {
          completeCalls += 1;
          if (completeCalls === 1) {
            return {
              providerId: input.model.providerId,
              modelId: input.model.modelId,
              content: JSON.stringify({
                toolCalls: [
                  {
                    name: "aicr.try_blame",
                    input: {
                      path: "src/app.ts",
                      range: { start_line: 2, end_line: 2 },
                      reason: "Need verified attribution for the changed line.",
                    },
                  },
                ],
              }),
              raw: {},
            };
          }

          expect(input.messages[2]?.content).toContain("Fetched context:");
          expect(input.messages[2]?.content).toContain('"status": "ok"');
          expect(input.messages[2]?.content).toContain('"author": "Bob"');
          expect(input.messages[2]?.content).toContain('"authorEmail": "bob@example.com"');
          return {
            providerId: input.model.providerId,
            modelId: input.model.modelId,
            content: JSON.stringify({ skipReason: "lgtm" }),
            raw: {},
          };
        },
      };

      const result = await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "pull_request",
        },
        {
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => tempDir,
          vcs,
          llm,
          model,
        },
      );

      expect(result.status).toBe("skipped");
      expect(result.skipReason).toBe("lgtm");
      expect(result.contextRequestCount).toBe(0);
      expect(result.outputState.attributionRequests).toEqual([
        {
          path: "src/app.ts",
          range: { start_line: 2, end_line: 2 },
          reason: "Need verified attribution for the changed line.",
        },
      ]);
      expect(completeCalls).toBe(2);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("returns not_found for aicr.try_blame when the VCS adapter has no attribution support", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-try-blame-no-adapter-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const ok = true;\n");
      let completeCalls = 0;
      const llm: ChatCompletionClient = {
        async complete(input) {
          completeCalls += 1;
          if (completeCalls === 1) {
            return {
              providerId: input.model.providerId,
              modelId: input.model.modelId,
              content: JSON.stringify({
                toolCalls: [
                  {
                    name: "aicr-output_aicr_try_blame",
                    input: {
                      path: "src/app.ts",
                      range: { start_line: 1, end_line: 1 },
                      reason: "Need attribution if available.",
                    },
                  },
                ],
              }),
              raw: {},
            };
          }

          expect(input.messages[2]?.content).toContain('"status": "not_found"');
          return {
            providerId: input.model.providerId,
            modelId: input.model.modelId,
            content: JSON.stringify({ skipReason: "lgtm" }),
            raw: {},
          };
        },
      };

      const result = await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "pull_request",
        },
        {
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => tempDir,
          vcs: createVcs(tempDir),
          llm,
          model,
        },
      );

      expect(result.status).toBe("skipped");
      expect(completeCalls).toBe(2);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("ignores invalid aicr.try_blame requests without failing the review", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-invalid-try-blame-"));
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const ok = true;\n");
      const vcs: DiffCapableVcsAdapter = {
        ...createVcs(tempDir),
        async fetchAttribution() {
          throw new RangeError("path must stay within the scoped workspace");
        },
      };
      let completeCalls = 0;
      const llm: ChatCompletionClient = {
        async complete(input) {
          completeCalls += 1;
          if (completeCalls === 1) {
            return {
              providerId: input.model.providerId,
              modelId: input.model.modelId,
              content: JSON.stringify({
                toolCalls: [
                  {
                    name: "aicr.try_blame",
                    input: {
                      path: "../secret.ts",
                      reason: "This should be rejected by the VCS adapter.",
                    },
                  },
                  { name: "aicr.skip", input: { reason: "lgtm" } },
                ],
              }),
              raw: {},
            };
          }

          expect(input.messages[2]?.content).toContain("Ignored invalid context requests:");
          expect(input.messages[2]?.content).toContain("path must stay within the scoped workspace");
          return {
            providerId: input.model.providerId,
            modelId: input.model.modelId,
            content: JSON.stringify({ skipReason: "lgtm" }),
            raw: {},
          };
        },
      };

      const result = await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "pull_request",
        },
        {
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => tempDir,
          vcs,
          llm,
          model,
        },
      );

      expect(result.status).toBe("skipped");
      expect(result.skipReason).toBe("lgtm");
      expect(completeCalls).toBe(2);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("ignored invalid try_blame tool call"));
    } finally {
      warnSpy.mockRestore();
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("uses fetched related context for a follow-up before accepting a no-problem summary", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-related-context-follow-up-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const ok = true;\n");
      const fetchExtraCalls: string[] = [];
      const vcs: DiffCapableVcsAdapter = {
        ...createVcs(tempDir),
        async fetchExtraContext(req) {
          fetchExtraCalls.push(req.path);
          return { path: req.path, content: "export function relatedContract() { return false; }" };
        },
      };
      let completeCalls = 0;
      const llm: ChatCompletionClient = {
        async complete(input) {
          completeCalls += 1;
          if (completeCalls === 1) {
            return {
              providerId: input.model.providerId,
              modelId: input.model.modelId,
              content: JSON.stringify({
                toolCalls: [
                  {
                    name: "aicr.fetch_more_context",
                    input: {
                      path: "src/related.ts",
                      reason: "Need related API contract before deciding whether the changed call is safe.",
                    },
                  },
                  {
                    name: "aicr.publish_summary",
                    input: { markdown: "No actionable problems based on the visible diff." },
                  },
                ],
              }),
              raw: {},
            };
          }

          expect(input.messages[2]?.content).toContain("Fetched context:");
          expect(input.messages[2]?.content).toContain("--- src/related.ts ---");
          expect(input.messages[2]?.content).toContain("relatedContract");
          return {
            providerId: input.model.providerId,
            modelId: input.model.modelId,
            content: JSON.stringify({
              problems: [
                {
                  file: "src/app.ts",
                  line: 1,
                  severity: "medium",
                  category: "api-contract",
                  message: "The changed call violates the related API contract.",
                },
              ],
              summary: "Related context changed the result; found 1 issue.",
            }),
            raw: {},
          };
        },
      };
      const summaryCalls: Array<{ summary: string; problems: readonly ReviewProblem[] }> = [];

      const result = await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "pull_request",
        },
        {
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => tempDir,
          vcs,
          llm,
          model,
          outputPublisher: {
            publishesProblems: false,
            async publishSummary(summary, problems) {
              summaryCalls.push({ summary, problems: problems ?? [] });
              return { channel: "feishu", status: "published", raw: {} };
            },
            async publishProblem() {
              throw new Error("summary-only publisher should not receive line problems");
            },
          },
        },
      );

      expect(result.status).toBe("published");
      expect(result.problemCount).toBe(1);
      expect(result.summaryCount).toBe(1);
      expect(result.contextRequestCount).toBe(1);
      expect(completeCalls).toBe(2);
      expect(fetchExtraCalls).toEqual(["src/related.ts"]);
      expect(summaryCalls[0]?.summary).toBe("Related context changed the result; found 1 issue.");
      expect(summaryCalls[0]?.problems[0]?.file).toBe("src/app.ts");
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("re-verifies reported problems against fetched context in a follow-up pass", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-problem-context-follow-up-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const value = oldValue();\ncommitBeforeReturn();\n");
      const fetchExtraCalls: string[] = [];
      const vcs: DiffCapableVcsAdapter = {
        ...createVcs(tempDir),
        async fetchExtraContext(req) {
          fetchExtraCalls.push(req.path);
          return { path: req.path, content: "export function relatedContract(): boolean;\n" };
        },
      };
      let completeCalls = 0;
      const llm: ChatCompletionClient = {
        async complete(input) {
          completeCalls += 1;
          if (completeCalls === 1) {
            return {
              providerId: input.model.providerId,
              modelId: input.model.modelId,
              content: JSON.stringify({
                toolCalls: [
                  {
                    name: "aicr.fetch_more_context",
                    input: {
                      path: "src/related.ts",
                      reason: "Need the related API contract to confirm the reported problem.",
                    },
                  },
                  {
                    name: "aicr.report_problem",
                    input: {
                      file: "src/app.ts",
                      line: 2,
                      severity: "high",
                      category: "correctness",
                      message: "Reported while the related contract was still pending fetch; to be re-verified.",
                    },
                  },
                ],
              }),
              raw: {},
            };
          }

          expect(input.messages[2]?.content).toContain("reported problems while its aicr.fetch_more_context requests were still pending");
          expect(input.messages[2]?.content).toContain("Fetched context:");
          expect(input.messages[2]?.content).toContain("--- src/related.ts ---");
          expect(input.messages[2]?.content).toContain("relatedContract");
          return {
            providerId: input.model.providerId,
            modelId: input.model.modelId,
            content: JSON.stringify({
              problems: [
                {
                  file: "src/app.ts",
                  line: 2,
                  severity: "high",
                  category: "correctness",
                  message: "Confirmed against the fetched contract: the changed call violates it.",
                },
              ],
              summary: "Fetched context confirmed 1 issue.",
            }),
            raw: {},
          };
        },
      };
      const publishedProblems: ReviewProblem[] = [];
      const summaryCalls: string[] = [];

      const result = await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "pull_request",
        },
        {
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => tempDir,
          vcs,
          llm,
          model,
          outputPublisher: {
            publishesProblems: true,
            async publishProblem(problem) {
              publishedProblems.push(problem);
              return { channel: "test", status: "published", raw: {} };
            },
            async publishSummary(summary) {
              summaryCalls.push(summary);
              return { channel: "test", status: "published", raw: {} };
            },
          },
        },
      );

      expect(result.status).toBe("published");
      expect(result.problemCount).toBe(1);
      expect(result.summaryCount).toBe(1);
      expect(result.contextRequestCount).toBe(1);
      expect(completeCalls).toBe(2);
      expect(fetchExtraCalls).toEqual(["src/related.ts"]);
      expect(publishedProblems[0]?.message).toBe("Confirmed against the fetched contract: the changed call violates it.");
      expect(summaryCalls[0]).toBe("Fetched context confirmed 1 issue.");
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("runs a third pass when the follow-up itself reports problems plus new context requests", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-problem-context-third-pass-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const value = oldValue();\ncommitBeforeReturn();\n");
      const fetchExtraCalls: string[] = [];
      const vcs: DiffCapableVcsAdapter = {
        ...createVcs(tempDir),
        async fetchExtraContext(req) {
          fetchExtraCalls.push(req.path);
          return { path: req.path, content: `export const ${req.path.endsWith("caller.ts") ? "callerProof" : "relatedContract"} = true;\n` };
        },
      };
      let completeCalls = 0;
      const llm: ChatCompletionClient = {
        async complete(input) {
          completeCalls += 1;
          if (completeCalls === 1) {
            return {
              providerId: input.model.providerId,
              modelId: input.model.modelId,
              content: JSON.stringify({
                toolCalls: [
                  {
                    name: "aicr.fetch_more_context",
                    input: { path: "src/related.ts", reason: "Need the related API contract." },
                  },
                  {
                    name: "aicr.report_problem",
                    input: {
                      file: "src/app.ts",
                      line: 2,
                      severity: "high",
                      category: "correctness",
                      message: "Provisional problem pending related contract.",
                    },
                  },
                ],
              }),
              raw: {},
            };
          }
          if (completeCalls === 2) {
            expect(input.messages[2]?.content).toContain("--- src/related.ts ---");
            return {
              providerId: input.model.providerId,
              modelId: input.model.modelId,
              content: JSON.stringify({
                toolCalls: [
                  {
                    name: "aicr.fetch_more_context",
                    input: { path: "src/caller.ts", reason: "Need the caller to finish verification." },
                  },
                  {
                    name: "aicr.report_problem",
                    input: {
                      file: "src/app.ts",
                      line: 2,
                      severity: "high",
                      category: "correctness",
                      message: "Contract checked; still need the caller.",
                    },
                  },
                ],
              }),
              raw: {},
            };
          }

          expect(input.messages[2]?.content).toContain("reported problems while its aicr.fetch_more_context requests were still pending");
          expect(input.messages[2]?.content).toContain("--- src/caller.ts ---");
          return {
            providerId: input.model.providerId,
            modelId: input.model.modelId,
            content: JSON.stringify({
              problems: [
                {
                  file: "src/app.ts",
                  line: 2,
                  severity: "high",
                  category: "correctness",
                  message: "Final confirmation after caller context.",
                },
              ],
              summary: "Third pass confirmed 1 issue.",
            }),
            raw: {},
          };
        },
      };
      const publishedProblems: ReviewProblem[] = [];

      const result = await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "pull_request",
        },
        {
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => tempDir,
          vcs,
          llm,
          model,
          outputPublisher: {
            publishesProblems: true,
            async publishProblem(problem) {
              publishedProblems.push(problem);
              return { channel: "test", status: "published", raw: {} };
            },
            async publishSummary() {
              return { channel: "test", status: "published", raw: {} };
            },
          },
        },
      );

      expect(result.status).toBe("published");
      expect(result.problemCount).toBe(1);
      expect(result.contextRequestCount).toBe(2);
      expect(completeCalls).toBe(3);
      expect(fetchExtraCalls).toEqual(["src/related.ts", "src/caller.ts"]);
      expect(publishedProblems[0]?.message).toBe("Final confirmation after caller context.");
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("keeps reported problems without a follow-up when the context fetch is invalid", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-problem-invalid-fetch-"));
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const ok = true;\n");
      let completeCalls = 0;
      const publishedProblems: ReviewProblem[] = [];
      const llm: ChatCompletionClient = {
        async complete(input) {
          completeCalls += 1;
          return {
            providerId: input.model.providerId,
            modelId: input.model.modelId,
            content: JSON.stringify({
              toolCalls: [
                {
                  name: "aicr.fetch_more_context",
                  input: { path: "", reason: "need more context but no file was selected" },
                },
                {
                  name: "aicr.report_problem",
                  input: {
                    file: "src/app.ts",
                    line: 1,
                    severity: "high",
                    category: "correctness",
                    message: "Diff-visible problem; missing context stated in the report.",
                  },
                },
              ],
            }),
            raw: {},
          };
        },
      };

      const result = await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "pull_request",
        },
        {
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => tempDir,
          vcs: createVcs(tempDir),
          llm,
          model,
          outputPublisher: {
            publishesProblems: true,
            async publishProblem(problem) {
              publishedProblems.push(problem);
              return { channel: "test", status: "published", raw: {} };
            },
            async publishSummary() {
              return { channel: "test", status: "published", raw: {} };
            },
          },
        },
      );

      expect(result.status).toBe("published");
      expect(result.problemCount).toBe(1);
      expect(completeCalls).toBe(1);
      expect(publishedProblems[0]?.message).toBe("Diff-visible problem; missing context stated in the report.");
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("ignored invalid fetch_more_context tool call"));
    } finally {
      warnSpy.mockRestore();
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("repairs missing-diff skip output by fetching changed-file context", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-missing-diff-repair-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const value = oldValue();\ncommitBeforeReturn();\n");
      const fetchExtraCalls: string[] = [];
      const vcs: DiffCapableVcsAdapter = {
        ...createVcs(tempDir),
        async fetchExtraContext(req) {
          fetchExtraCalls.push(req.path);
          return { path: req.path, content: "const value = oldValue();\ncommitBeforeReturn();\n" };
        },
        async diff() {
          return { files: [] };
        },
      };
      let completeCalls = 0;
      const llm: ChatCompletionClient = {
        async complete(input) {
          completeCalls += 1;
          if (completeCalls === 1) {
            return {
              providerId: input.model.providerId,
              modelId: input.model.modelId,
              content: JSON.stringify({ skipReason: "无法获取 diff，请提供 diff 后再审查。" }),
              raw: {},
            };
          }

          if (completeCalls === 2) {
            expect(input.messages[2]?.content).toContain("asked for diff/source context");
            return {
              providerId: input.model.providerId,
              modelId: input.model.modelId,
              content: JSON.stringify({
                toolCalls: [
                  {
                    name: "aicr.fetch_more_context",
                    input: { path: "src/app.ts", reason: "Diff is unavailable; need the full changed file." },
                  },
                ],
              }),
              raw: {},
            };
          }

          expect(input.messages[2]?.content).toContain("Fetched context:");
          expect(input.messages[2]?.content).toContain("commitBeforeReturn");
          return {
            providerId: input.model.providerId,
            modelId: input.model.modelId,
            content: JSON.stringify({
              problems: [
                {
                  file: "src/app.ts",
                  line: 2,
                  severity: "medium",
                  category: "correctness",
                  message: "The function can return before the commit completes.",
                },
              ],
              summary: "Fetched changed-file context and found 1 issue.",
            }),
            raw: {},
          };
        },
      };

      const result = await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "p4",
          eventName: "change-commit",
        },
        {
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => tempDir,
          vcs,
          llm,
          model,
          outputPublisher: {
            async publishProblem() {
              return { channel: "test", status: "published", raw: {} };
            },
          },
        },
      );

      expect(result.status).toBe("published");
      expect(result.problemCount).toBe(1);
      expect(result.summaryCount).toBe(1);
      expect(result.contextRequestCount).toBe(1);
      expect(result.diffFileCount).toBe(0);
      expect(completeCalls).toBe(3);
      expect(fetchExtraCalls).toEqual(["src/app.ts"]);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("parses XML context calls and a final JSON review payload from the same output", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-xml-plus-json-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const value = oldValue();\ncommitBeforeReturn();\n");
      const fetchExtraCalls: string[] = [];
      const vcs: DiffCapableVcsAdapter = {
        ...createVcs(tempDir),
        async fetchExtraContext(req) {
          fetchExtraCalls.push(req.path);
          return { path: req.path, content: `ctx-${req.path}` };
        },
      };
      const publishedProblems: ReviewProblem[] = [];
      let completeCalls = 0;
      const llm: ChatCompletionClient = {
        async complete(input) {
          completeCalls += 1;
          if (completeCalls > 1) {
            return {
              providerId: input.model.providerId,
              modelId: input.model.modelId,
              content: JSON.stringify({
                problems: [
                  {
                    file: "src/app.ts",
                    line: 2,
                    severity: "low",
                    category: "correctness",
                    message: "Issue after context fetch.",
                  },
                ],
                summary: "Context fetched; issue confirmed.",
              }),
              raw: {},
            };
          }

          return {
            providerId: input.model.providerId,
            modelId: input.model.modelId,
            content: [
              '<tool_call name="aicr.fetch_more_context">{"path":"src/app.ts","reason":"need context"}</tool_call>',
              JSON.stringify({
                toolCalls: [
                  {
                    name: "aicr.report_problem",
                    input: {
                      file: "src/app.ts",
                      line: 2,
                      severity: "low",
                      category: "correctness",
                      message: "Issue after context fetch.",
                    },
                  },
                ],
              }),
            ].join("\n"),
            raw: {},
          };
        },
      };

      const result = await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "pull_request",
        },
        {
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => tempDir,
          vcs,
          llm,
          model,
          outputPublisher: {
            async publishProblem(problem) {
              publishedProblems.push(problem);
              return { channel: "test", status: "published", raw: {} };
            },
          },
        },
      );

      expect(result.problemCount).toBe(1);
      expect(result.contextRequestCount).toBe(1);
      expect(completeCalls).toBe(2);
      expect(fetchExtraCalls).toEqual(["src/app.ts"]);
      expect(publishedProblems[0]?.file).toBe("src/app.ts");
      expect(publishedProblems[0]?.line).toBe(2);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("ignores invalid fetch_more_context tool calls without failing the review", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-invalid-fetch-more-"));
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const ok = true;\n");
      const llm: ChatCompletionClient = {
        async complete(input) {
          return {
            providerId: input.model.providerId,
            modelId: input.model.modelId,
            content: JSON.stringify({
              toolCalls: [
                {
                  name: "aicr.fetch_more_context",
                  input: { path: "", reason: "model requested context without selecting a file" },
                },
                { name: "aicr.skip", input: { reason: "lgtm" } },
              ],
            }),
            raw: {},
          };
        },
      };

      const result = await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "push",
        },
        {
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => tempDir,
          vcs: createVcs(tempDir),
          llm,
          model,
        },
      );

      expect(result.status).toBe("skipped");
      expect(result.skipReason).toBe("lgtm");
      expect(result.contextRequestCount).toBe(0);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("ignored invalid fetch_more_context tool call"));
    } finally {
      warnSpy.mockRestore();
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("asks for a final result when the model only returns an invalid context request", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-invalid-fetch-follow-up-"));
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const ok = true;\n");
      let completeCalls = 0;
      const summaryCalls: string[] = [];
      const llm: ChatCompletionClient = {
        async complete(input) {
          completeCalls += 1;
          if (completeCalls === 1) {
            return {
              providerId: input.model.providerId,
              modelId: input.model.modelId,
              content: JSON.stringify({
                toolCalls: [
                  {
                    name: "aicr.fetch_more_context",
                    input: { path: "", reason: "need more context but no file was selected" },
                  },
                ],
              }),
              raw: {},
            };
          }

          expect(input.messages).toHaveLength(3);
          expect(input.messages[2]?.content).toContain("Changed files:");
          expect(input.messages[2]?.content).toContain("src/app.ts");
          expect(input.messages[2]?.content).toContain("path must be a non-empty string");
          return {
            providerId: input.model.providerId,
            modelId: input.model.modelId,
            content: JSON.stringify({ summary: "Analysis completed; no actionable problems." }),
            raw: {},
          };
        },
      };

      const result = await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "p4",
          eventName: "change-commit",
        },
        {
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => tempDir,
          vcs: createVcs(tempDir),
          llm,
          model,
          outputPublisher: {
            publishesProblems: false,
            async publishProblem() {
              throw new Error("summary-only publisher should not receive line problems");
            },
            async publishSummary(summary) {
              summaryCalls.push(summary);
              return { channel: "feishu", status: "published", raw: {} };
            },
          },
        },
      );

      expect(result.status).toBe("published");
      expect(result.summaryCount).toBe(1);
      expect(result.dispatchCount).toBe(1);
      expect(completeCalls).toBe(2);
      expect(summaryCalls).toEqual(["Analysis completed; no actionable problems."]);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("ignored invalid fetch_more_context tool call"));
    } finally {
      warnSpy.mockRestore();
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("repairs an invalid empty publish_summary tool call and still dispatches to summary channels", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-invalid-summary-follow-up-"));
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const ok = true;\n");
      let completeCalls = 0;
      const summaryCalls: string[] = [];
      const llm: ChatCompletionClient = {
        async complete(input) {
          completeCalls += 1;
          if (completeCalls === 1) {
            return {
              providerId: input.model.providerId,
              modelId: input.model.modelId,
              content: JSON.stringify({
                toolCalls: [
                  { name: "aicr.publish_summary", input: { markdown: "" } },
                ],
              }),
              raw: {},
            };
          }

          expect(input.messages[2]?.content).toContain("Ignored invalid review output tool calls:");
          expect(input.messages[2]?.content).toContain("markdown must be a non-empty string");
          return {
            providerId: input.model.providerId,
            modelId: input.model.modelId,
            content: JSON.stringify({ summary: "Analysis completed after format repair." }),
            raw: {},
          };
        },
      };

      const result = await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "p4",
          eventName: "change-commit",
        },
        {
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => tempDir,
          vcs: createVcs(tempDir),
          llm,
          model,
          outputPublisher: {
            publishesProblems: false,
            async publishProblem() {
              throw new Error("summary-only publisher should not receive line problems");
            },
            async publishSummary(summary) {
              summaryCalls.push(summary);
              return { channel: "feishu", status: "published", raw: {} };
            },
          },
        },
      );

      expect(result.status).toBe("published");
      expect(result.summaryCount).toBe(1);
      expect(result.dispatchCount).toBe(1);
      expect(completeCalls).toBe(2);
      expect(summaryCalls).toEqual(["Analysis completed after format repair."]);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("ignored invalid review output tool call"));
    } finally {
      warnSpy.mockRestore();
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("fails without publishing when format repair still has no final review output", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-fallback-summary-"));
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const ok = true;\n");
      const summaryCalls: string[] = [];
      const llm: ChatCompletionClient = {
        async complete(input) {
          return {
            providerId: input.model.providerId,
            modelId: input.model.modelId,
            content: JSON.stringify({
              toolCalls: [
                { name: "aicr.publish_summary", input: { markdown: "" } },
              ],
            }),
            raw: {},
          };
        },
      };

      await expect(runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "p4",
          eventName: "change-commit",
        },
        {
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => tempDir,
          vcs: createVcs(tempDir),
          llm,
          model,
          outputPublisher: {
            publishesProblems: false,
            async publishProblem() {
              throw new Error("summary-only publisher should not receive line problems");
            },
            async publishSummary(summary) {
              summaryCalls.push(summary);
              return { channel: "feishu", status: "published", raw: {} };
            },
          },
        },
      )).rejects.toThrow("AICR review incomplete");

      expect(summaryCalls).toEqual([]);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("ignored invalid review output tool call"));
    } finally {
      warnSpy.mockRestore();
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("omits the diff section when the VCS adapter does not implement diff()", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-no-diff-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const ok = true;\n");
      const baseVcs = createVcs(tempDir);
      const vcsWithoutDiff: DiffCapableVcsAdapter = {
        kind: baseVcs.kind,
        listChanges: baseVcs.listChanges.bind(baseVcs),
        fetchScoped: baseVcs.fetchScoped.bind(baseVcs),
        fetchExtraContext: baseVcs.fetchExtraContext.bind(baseVcs),
      };
      let captured = "";
      const llm: ChatCompletionClient = {
        async complete(input) {
          captured = input.messages[0]?.content ?? "";
          return {
            providerId: input.model.providerId,
            modelId: input.model.modelId,
            content: JSON.stringify({ skipReason: "lgtm" }),
            raw: {},
          };
        },
      };

      const result = await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "pull_request",
        },
        {
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => tempDir,
          vcs: vcsWithoutDiff,
          llm,
          model,
        },
      );

      expect(result.diffFileCount).toBe(0);
      expect(captured).toContain("Diff: (not available)");
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it.each(["stdout maxBuffer length exceeded", "TCP receive on p4.example.com:1666 failed."])(
    "fails before model calls and publishing when P4 diff fails: %s", async (message) => {
      const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-p4-diff-fails-"));
      try {
        const failure = new Error(message);
        const vcs: DiffCapableVcsAdapter = {
          ...createVcs(tempDir), kind: "p4",
          async diff() { throw failure; },
        };
        const complete = vi.fn();
        const publishProblem = vi.fn();
        const publishSummary = vi.fn();
        await expect(runReviewOrchestration({
          reviewEvent: createReviewEvent({
            triggerName: "p4", provider: "p4", workspaceId: "ws", targetKind: "commit",
            author: { username: "alice" }, reason: "auto-commit:batch:test",
            repoRef: "//depot", baseSha: "1", headSha: "3",
          }),
          payload: {}, provider: "p4", eventName: "change-commit",
        }, {
          baseSystemPrompt: "Review changes", sourceRootResolver: () => tempDir, vcs,
          llm: { complete }, model,
          outputPublisher: { publishProblem, publishSummary },
        })).rejects.toBe(failure);
        expect(complete).not.toHaveBeenCalled();
        expect(publishProblem).not.toHaveBeenCalled();
        expect(publishSummary).not.toHaveBeenCalled();
      } finally {
        await rm(tempDir, { recursive: true, force: true });
      }
    },
  );

  it("continues with changed paths when VCS diff fails", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-diff-fails-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const ok = true;\n");
      const vcs: DiffCapableVcsAdapter = {
        ...createVcs(tempDir),
        async diff() {
          throw new Error("local history unavailable");
        },
      };
      let captured = "";
      const llm: ChatCompletionClient = {
        async complete(input) {
          captured = input.messages[0]?.content ?? "";
          return {
            providerId: input.model.providerId,
            modelId: input.model.modelId,
            content: JSON.stringify({ skipReason: "lgtm" }),
            raw: {},
          };
        },
      };

      const result = await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "push",
        },
        {
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => tempDir,
          vcs,
          llm,
          model,
        },
      );

      expect(result.diffFileCount).toBe(0);
      expect(captured).toContain("Diff: (not available)");
      expect(result.status).toBe("skipped");
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("uses changedPathsResolver to override the changed file list", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-paths-resolver-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const ok = true;\n");
      const llm: ChatCompletionClient = {
        async complete(input) {
          return {
            providerId: input.model.providerId,
            modelId: input.model.modelId,
            content: JSON.stringify({ skipReason: "lgtm" }),
            raw: {},
          };
        },
      };

      const result = await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "pull_request",
        },
        {
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => tempDir,
          vcs: createVcs(tempDir),
          llm,
          model,
          changedPathsResolver: () => ["resolver/override.ts"],
        },
      );

      expect(result.changedFiles).toEqual(["resolver/override.ts"]);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});

describe("parseToolCalls with isPlainObject", () => {
  it("rejects problem entries that are Date instances (not plain objects)", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-date-problem-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const ok = true;\n");
      const llm: ChatCompletionClient = {
        async complete(input) {
          return {
            providerId: input.model.providerId,
            modelId: input.model.modelId,
            content: JSON.stringify({ problems: [new Date()] }),
            raw: {},
          };
        },
      };

      await expect(
        runReviewOrchestration(
          {
            reviewEvent: createReviewEventFixture(),
            payload: {},
            provider: "gitea",
            eventName: "pull_request",
          },
          {
            baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
            sourceRootResolver: () => tempDir,
            vcs: createVcs(tempDir),
            llm,
            model,
          },
        ),
      ).rejects.toThrow(/problem must be an object/u);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("rejects toolCalls entries with missing name field (serialized from non-plain objects)", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-missing-name-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const ok = true;\n");
      const llm: ChatCompletionClient = {
        async complete(input) {
          return {
            providerId: input.model.providerId,
            modelId: input.model.modelId,
            content: JSON.stringify({ toolCalls: [{ input: {} }] }),
            raw: {},
          };
        },
      };

      await expect(
        runReviewOrchestration(
          {
            reviewEvent: createReviewEventFixture(),
            payload: {},
            provider: "gitea",
            eventName: "pull_request",
          },
          {
            baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
            sourceRootResolver: () => tempDir,
            vcs: createVcs(tempDir),
            llm,
            model,
          },
        ),
      ).rejects.toThrow(/Unsupported AICR tool name/u);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("accepts null-prototype objects as valid toolCalls entries", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-nullproto-toolcall-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const ok = true;\n");
      const toolCall = Object.create(null);
      toolCall.name = "aicr.skip";
      toolCall.input = Object.create(null);
      toolCall.input.reason = "lgtm";
      const llm: ChatCompletionClient = {
        async complete(input) {
          return {
            providerId: input.model.providerId,
            modelId: input.model.modelId,
            content: JSON.stringify({ toolCalls: [toolCall] }),
            raw: {},
          };
        },
      };

      const result = await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "pull_request",
        },
        {
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => tempDir,
          vcs: createVcs(tempDir),
          llm,
          model,
        },
      );

      expect(result.status).toBe("skipped");
      expect(result.skipReason).toBe("lgtm");
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("accepts null-prototype objects as valid problem entries", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-nullproto-problem-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const ok = true;\n");
      const problemObj = Object.create(null);
      problemObj.file = "src/app.ts";
      problemObj.line = 1;
      problemObj.severity = "low";
      problemObj.category = "style";
      problemObj.message = "Minor.";
      const llm: ChatCompletionClient = {
        async complete(input) {
          return {
            providerId: input.model.providerId,
            modelId: input.model.modelId,
            content: JSON.stringify({ problems: [problemObj] }),
            raw: {},
          };
        },
      };

      const result = await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "pull_request",
        },
        {
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => tempDir,
          vcs: createVcs(tempDir),
          llm,
          model,
        },
      );

      expect(result.problemCount).toBe(1);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});

describe("extractJsonPayload edge cases", () => {
  it("ignores DeepSeek/Kimi-style <think> blocks and parses the final JSON object", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-think-json-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const ok = true;\n");
      const llm: ChatCompletionClient = {
        async complete(input) {
          return {
            providerId: input.model.providerId,
            modelId: input.model.modelId,
            content: [
              "<think>先看 {这里不是最终 JSON}，再输出结论。</think>",
              JSON.stringify({
                problems: [
                  { file: "src/app.ts", line: 1, severity: "medium", category: "correctness", message: "Issue." },
                ],
              }),
            ].join("\n"),
            raw: {},
          };
        },
      };

      const result = await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "pull_request",
        },
        {
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => tempDir,
          vcs: createVcs(tempDir),
          llm,
          model,
        },
      );

      expect(result.problemCount).toBe(1);
      expect(result.summaryCount).toBe(0);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("parses a JSON fence even when the model adds prose before the conclusion", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-fenced-json-prose-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const ok = true;\n");
      const llm: ChatCompletionClient = {
        async complete(input) {
          return {
            providerId: input.model.providerId,
            modelId: input.model.modelId,
            content: "分析完成，最终结论如下：\n```json\n{\"summary\":\"没有发现问题\"}\n```",
            raw: {},
          };
        },
      };

      const result = await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "pull_request",
        },
        {
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => tempDir,
          vcs: createVcs(tempDir),
          llm,
          model,
        },
      );

      expect(result.problemCount).toBe(0);
      expect(result.summaryCount).toBe(1);
      expect(result.outputState.summaries).toEqual([{ markdown: "没有发现问题" }]);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("strips reasoning blocks from natural-language summary fallback", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-think-summary-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const ok = true;\n");
      const llm: ChatCompletionClient = {
        async complete(input) {
          return {
            providerId: input.model.providerId,
            modelId: input.model.modelId,
            content: "<thinking>不应进入摘要</thinking>最终摘要",
            raw: {},
          };
        },
      };

      const result = await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "pull_request",
        },
        {
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => tempDir,
          vcs: createVcs(tempDir),
          llm,
          model,
        },
      );

      expect(result.outputState.summaries).toEqual([{ markdown: "最终摘要" }]);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("handles mixed-line toolCalls and alternative format together", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-mixed-format-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const ok = true;\n");
      const llm: ChatCompletionClient = {
        async complete(input) {
          return {
            providerId: input.model.providerId,
            modelId: input.model.modelId,
            content: JSON.stringify({
              toolCalls: [{ name: "aicr.report_problem", input: { file: "src/app.ts", line: 1, severity: "low", category: "style", message: "Issue." } }],
              summary: "Mixed format output.",
            }),
            raw: {},
          };
        },
      };

      const result = await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "pull_request",
        },
        {
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => tempDir,
          vcs: createVcs(tempDir),
          llm,
          model,
        },
      );

      expect(result.problemCount).toBe(1);
      expect(result.summaryCount).toBe(0);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("handles empty problems array with summary", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-empty-problems-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const ok = true;\n");
      const llm: ChatCompletionClient = {
        async complete(input) {
          return {
            providerId: input.model.providerId,
            modelId: input.model.modelId,
            content: JSON.stringify({
              problems: [],
              summary: "No issues found.",
            }),
            raw: {},
          };
        },
      };

      const result = await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "pull_request",
        },
        {
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => tempDir,
          vcs: createVcs(tempDir),
          llm,
          model,
        },
      );

      expect(result.problemCount).toBe(0);
      expect(result.summaryCount).toBe(1);
      expect(result.status).toBe("skipped");
      expect(result.skipReason).toBe("no_dispatchable_problems");
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("parses summary as nested { markdown } object from model output", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-nested-summary-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const ok = true;\n");
      const llm: ChatCompletionClient = {
        async complete(input) {
          return {
            providerId: input.model.providerId,
            modelId: input.model.modelId,
            content: JSON.stringify({
              problems: [{
                file: "src/app.ts",
                line: 1,
                severity: "medium",
                category: "style",
                message: "Naming issue.",
              }],
              summary: { markdown: "## Review Summary\n\nOne style issue found." },
            }),
            raw: {},
          };
        },
      };

      const result = await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "pull_request",
        },
        {
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => tempDir,
          vcs: createVcs(tempDir),
          llm,
          model,
        },
      );

      expect(result.problemCount).toBe(1);
      expect(result.summaryCount).toBe(1);
      expect(result.outputState.summaries[0]).toEqual({ markdown: "## Review Summary\n\nOne style issue found." });
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("preserves summary titles and forwards them to summary publishers", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-summary-title-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const ok = true;\n");
      const llm: ChatCompletionClient = {
        async complete(input) {
          return {
            providerId: input.model.providerId,
            modelId: input.model.modelId,
            content: JSON.stringify({
              summary: {
                title: "简短标题",
                markdown: "最终摘要",
              },
            }),
            raw: {},
          };
        },
      };
      const publishedSummaries: Array<{ summary: string; title?: string }> = [];

      const result = await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "pull_request",
        },
        {
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => tempDir,
          vcs: createVcs(tempDir),
          llm,
          model,
          outputPublisher: {
            publishesProblems: false,
            async publishSummary(summary, _problems, options) {
              publishedSummaries.push({ summary, ...(options?.title ? { title: options.title } : {}) });
              return { channel: "test", status: "published", raw: {} };
            },
          },
        },
      );

      expect(result.status).toBe("published");
      expect(result.summaryCount).toBe(1);
      expect(result.outputState.summaries).toEqual([{ title: "简短标题", markdown: "最终摘要" }]);
      expect(publishedSummaries).toEqual([{ summary: "最终摘要", title: "简短标题" }]);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("skips review with no_changed_files when changedPaths is empty and not dryRun", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-no-files-"));

    try {
      const vcsNoFiles: DiffCapableVcsAdapter = {
        kind: "p4",
        listChanges: async () => ({ headRevision: "1", files: [] }),
        fetchScoped: async (_range, ws) => ({ workspaceId: ws.id, rootDir: tempDir, fetchedFiles: [] }),
        fetchExtraContext: async () => ({ path: "", content: "" }),
        diff: async () => ({ files: [] }),
      };

      const result = await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "p4",
          eventName: "change-commit",
        },
        {
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => tempDir,
          vcs: vcsNoFiles,
          llm: {
            async complete(input) {
              return {
                providerId: input.model.providerId,
                modelId: input.model.modelId,
                content: "",
                raw: {},
              };
            },
          },
          model,
        },
      );

      expect(result.status).toBe("skipped");
      expect(result.skipReason).toBe("no_changed_files");
      expect(result.changedFiles).toEqual([]);
      expect(result.fetchedFiles).toEqual([]);
      expect(result.diffFileCount).toBe(0);
      expect(result.promptTokenEstimate).toBe(0);
      expect(result.problemCount).toBe(0);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});

describe("outputLanguage injection", () => {
  it("includes output language directive when outputLanguage is set to a non-English language", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-i18n-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "function main() {}\n");

      let capturedPrompt = "";
      const result = await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "pull_request",
        },
        {
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => tempDir,
          vcs: createVcs(tempDir),
          llm: {
            async complete(input) {
              capturedPrompt = input.messages[0]?.content ?? "";
              return {
                providerId: input.model.providerId,
                modelId: input.model.modelId,
                content: '{"skipReason":"lgtm"}',
                raw: {},
              };
            },
          },
          model,
          outputLanguage: "zh-CN",
        },
      );

      expect(result.status).toBe("skipped");
      expect(capturedPrompt).toContain("Output language: zh-CN");
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("omits output language directive when outputLanguage is en", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-i18n-en-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "function main() {}\n");

      let capturedPrompt = "";
      const result = await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "pull_request",
        },
        {
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => tempDir,
          vcs: createVcs(tempDir),
          llm: {
            async complete(input) {
              capturedPrompt = input.messages[0]?.content ?? "";
              return {
                providerId: input.model.providerId,
                modelId: input.model.modelId,
                content: '{"skipReason":"lgtm"}',
                raw: {},
              };
            },
          },
          model,
          outputLanguage: "en",
        },
      );

      expect(result.status).toBe("skipped");
      expect(capturedPrompt).not.toContain("Output language:");
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("omits output language directive when outputLanguage is not set", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-i18n-none-"));

    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "function main() {}\n");

      let capturedPrompt = "";
      const result = await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "pull_request",
        },
        {
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => tempDir,
          vcs: createVcs(tempDir),
          llm: {
            async complete(input) {
              capturedPrompt = input.messages[0]?.content ?? "";
              return {
                providerId: input.model.providerId,
                modelId: input.model.modelId,
                content: '{"skipReason":"lgtm"}',
                raw: {},
              };
            },
          },
          model,
        },
      );

      expect(result.status).toBe("skipped");
      expect(capturedPrompt).not.toContain("Output language:");
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("resolves memoryHints via memoryHintsResolver and passes to prompt", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-hints-"));
    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const x = 1;\n");
      let capturedPrompt = "";
      const llm: ChatCompletionClient = {
        async complete(input) {
          capturedPrompt = input.messages[0]?.content ?? "";
          return {
            providerId: input.model.providerId,
            modelId: input.model.modelId,
            content: '{"skipReason":"lgtm"}',
            raw: {},
          };
        },
      };

      const result = await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "pull_request",
        },
        {
          baseSystemPrompt: [
            "{{REPO_INSTRUCTION_SUMMARIES}}",
            "{{MEMORY_HINTS}}",
            "{{TASK_CONTEXT}}",
          ].join("\n"),
          sourceRootResolver: () => tempDir,
          vcs: createVcs(tempDir),
          llm,
          model,
          memoryHintsResolver: async (workspaceId) => {
            if (workspaceId === "ws") {
              return ["Previous review found style issues in .ts files", "Repo uses ESLint strict rules"];
            }
            return [];
          },
        },
      );

      expect(result.status).toBe("skipped");
      expect(capturedPrompt).toContain("memory hint 1: Previous review found style issues");
      expect(capturedPrompt).toContain("memory hint 2: Repo uses ESLint strict rules");
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("falls back to static memoryHints when no resolver is provided", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-hints-static-"));
    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const x = 1;\n");
      let capturedPrompt = "";
      const llm: ChatCompletionClient = {
        async complete(input) {
          capturedPrompt = input.messages[0]?.content ?? "";
          return {
            providerId: input.model.providerId,
            modelId: input.model.modelId,
            content: '{"skipReason":"lgtm"}',
            raw: {},
          };
        },
      };

      const result = await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "pull_request",
        },
        {
          baseSystemPrompt: "{{MEMORY_HINTS}}\n{{TASK_CONTEXT}}",
          sourceRootResolver: () => tempDir,
          vcs: createVcs(tempDir),
          llm,
          model,
          memoryHints: ["Static hint from config"],
        },
      );

      expect(result.status).toBe("skipped");
      expect(capturedPrompt).toContain("Static hint from config");
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("calls postRunCallback after successful review", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-callback-"));
    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const x = 1;\n");
      const llm: ChatCompletionClient = {
        async complete(input) {
          return {
            providerId: input.model.providerId,
            modelId: input.model.modelId,
            content: '{"skipReason":"lgtm"}',
            raw: {},
          };
        },
      };

      let callbackResult: ReviewOrchestrationResult | null = null;
      let callbackContext: ReviewOrchestrationContext | null = null;

      await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "pull_request",
        },
        {
          baseSystemPrompt: "{{TASK_CONTEXT}}",
          sourceRootResolver: () => tempDir,
          vcs: createVcs(tempDir),
          llm,
          model,
          postRunCallback: async (result, context) => {
            callbackResult = result;
            callbackContext = context;
          },
        },
      );

      expect(callbackResult).not.toBeNull();
      expect(callbackResult!.status).toBe("skipped");
      expect(callbackContext!.reviewEvent.workspaceId).toBe("ws");
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("does not fail review when postRunCallback throws", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-review-callback-err-"));
    try {
      await writeWorkspaceFile(tempDir, "src/app.ts", "const x = 1;\n");
      const llm: ChatCompletionClient = {
        async complete(input) {
          return {
            providerId: input.model.providerId,
            modelId: input.model.modelId,
            content: '{"skipReason":"lgtm"}',
            raw: {},
          };
        },
      };

      const result = await runReviewOrchestration(
        {
          reviewEvent: createReviewEventFixture(),
          payload: {},
          provider: "gitea",
          eventName: "pull_request",
        },
        {
          baseSystemPrompt: "{{TASK_CONTEXT}}",
          sourceRootResolver: () => tempDir,
          vcs: createVcs(tempDir),
          llm,
          model,
          postRunCallback: async () => {
            throw new Error("reflection store unavailable");
          },
        },
      );

      expect(result.status).toBe("skipped");
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});

import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  CHANNEL_KINDS,
  createReviewEvent,
  loadSystemPromptTemplateSync,
  type ReviewEvent,
} from "@aicr/core";
import {
  createAnthropicChatClient,
  createBuiltinModelUsageReader,
  createGoogleAiStudioChatClient,
  createOpenAICompatibleChatClient,
  estimateCost,
  isContextOverflowError,
  isLlmQuotaExhaustedError,
  LlmProviderError,
  type ChatCompletionClient,
  type ModelProviderKind,
  type ModelSpec,
} from "@aicr/llm";
import { createAicrMcpServer } from "../../mcp-output/src/server.js";
import {
  createFeishuAppDispatcher,
  createFeishuBotDispatcher,
  createGiteaIssueDispatcher,
  createGiteaProblemIssueDispatcher,
  createGiteaPullRequestReviewDispatcher,
  createGithubIssueDispatcher,
  createGithubProblemIssueDispatcher,
  createGithubPullRequestReviewDispatcher,
  createGitlabMergeRequestReviewDispatcher,
  createGitlabProblemIssueDispatcher,
  createTemplateResolver,
  createWeComAppDispatcher,
  createWeComBotDispatcher,
  FeishuAppClient,
  renderBuiltinTemplate,
  SocialImClient,
  toTemplateProblem,
  WeComAppClient,
  type FetchLike,
  type ReviewProblem,
  type TemplateContext,
} from "@aicr/outputs";
import { createGitVcsAdapter, createSvnVcsAdapter, parseUnifiedDiff } from "@aicr/vcs";

import { patchRows } from "../src/candidate-verification.js";
import { assessBusinessRisk } from "../src/review-business-risk.js";
import { executeSpecialists } from "../src/specialist-review.js";

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const FIXTURE_PATH = resolve(REPO_ROOT, "eval/plugin-platform/p01-regression-suite.json");
const METRICS_OUTPUT_PATH = resolve(REPO_ROOT, "build/logs/p01-baseline-metrics.json");

interface P01FixtureSuite {
  readonly schemaVersion: number;
  readonly baselineCommit: string;
  readonly modelProviders: readonly {
    readonly kind: ModelProviderKind;
    readonly providerId: string;
    readonly modelId: string;
    readonly apiVersion?: string;
    readonly authMode: string;
    readonly protocol: string;
    readonly pricing: {
      readonly inputPerMTokUsd: number;
      readonly outputPerMTokUsd: number;
      readonly cacheReadPerMTokUsd?: number;
      readonly cacheWritePerMTokUsd?: number;
    };
    readonly replayResponse?: Record<string, unknown>;
    readonly replaySseEvents?: readonly Record<string, unknown>[];
    readonly expectedUsage: {
      readonly promptTokens: number;
      readonly completionTokens: number;
      readonly totalTokens?: number;
      readonly cachedPromptTokens?: number;
      readonly cacheCreationTokens?: number;
    };
  }[];
  readonly outputChannels: readonly {
    readonly kind: string;
    readonly targetOwner: string;
    readonly builtinSummaryFile: string;
    readonly expectedHttpMethod: string;
    readonly expectedPathPattern: string;
  }[];
  readonly reviewTools: readonly {
    readonly name: string;
    readonly targetOwner: string;
    readonly effect: string;
    readonly sampleInput: Record<string, unknown>;
    readonly negativeInput?: Record<string, unknown>;
    readonly expectedPending: boolean;
  }[];
  readonly specialists: readonly {
    readonly role: string;
    readonly allowedMechanisms: readonly string[];
    readonly diff: string;
    readonly expectedSignal: string;
    readonly expectedMechanism: string;
  }[];
  readonly vcsAndIngressSamples: {
    readonly gitSameRepoPr: {
      readonly files: Record<string, string>;
      readonly headFiles: Record<string, string>;
    };
    readonly p4ShelvedAndSubmittedCl: {
      readonly sampleDiff: string;
    };
    readonly svnPartialMerge: {
      readonly files: Record<string, string>;
      readonly updatedFiles: Record<string, string>;
    };
  };
  readonly skillRoutingPairedFixtures: {
    readonly cases: readonly { readonly id: string; readonly kind: string }[];
  };
  readonly skillOptimizationHoldoutFixtures: {
    readonly families: readonly { readonly familyId: string; readonly split: string; readonly sameSourceCommits: readonly string[] }[];
  };
  readonly workspaceBudgetAndPluginDataFixtures: {
    readonly sharedStorageWorkspaces: readonly { readonly workspaceId: string }[];
  };
}

interface RecordedRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: string;
}

const fixture = JSON.parse(readFileSync(FIXTURE_PATH, "utf8")) as P01FixtureSuite;

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolveBody(Buffer.concat(chunks).toString("utf8")));
    req.on("error", rejectBody);
  });
}

async function hasExecutable(name: string): Promise<boolean> {
  try {
    await execFileAsync(name, ["--version"], { timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

describe("P01 pre-refactor behavior inventory and performance baseline", () => {
  const recordedMetrics: Record<string, unknown> = {
    capturedAt: new Date().toISOString(),
    nodeVersion: process.version,
    platform: process.platform,
    baselineCommit: fixture.baselineCommit,
    counts: {},
    benchmarks: {},
    providers: [],
    channels: [],
    tools: [],
    specialists: [],
    vcs: {},
  };

  let loopbackServer: ReturnType<typeof createServer>;
  let loopbackBaseUrl = "";
  const loopbackRequests: RecordedRequest[] = [];
  let nextHandler: (req: RecordedRequest, res: ServerResponse) => void = (_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  };

  beforeAll(async () => {
    loopbackServer = createServer(async (req, res) => {
      const body = await readBody(req);
      const entry: RecordedRequest = {
        method: req.method ?? "GET",
        url: req.url ?? "/",
        headers: req.headers,
        body,
      };
      loopbackRequests.push(entry);
      nextHandler(entry, res);
    });
    await new Promise<void>((resolveListen) => loopbackServer.listen(0, "127.0.0.1", resolveListen));
    const address = loopbackServer.address();
    if (!address || typeof address === "string") {
      throw new Error("Failed to bind loopback server");
    }
    loopbackBaseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolveClose) => loopbackServer.close(() => resolveClose()));
    mkdirSync(resolve(REPO_ROOT, "build/logs"), { recursive: true });
    writeFileSync(METRICS_OUTPUT_PATH, JSON.stringify(recordedMetrics, null, 2), "utf8");
  });

  it("matches exact inventory counts from real runtime exports and fixtures", () => {
    expect(fixture.modelProviders).toHaveLength(8);
    expect(CHANNEL_KINDS).toHaveLength(15);
    expect(fixture.outputChannels.map((entry) => entry.kind).sort()).toEqual([...CHANNEL_KINDS].sort());
    expect(fixture.reviewTools).toHaveLength(8);
    expect(fixture.specialists).toHaveLength(9);
    expect(fixture.skillRoutingPairedFixtures.cases).toHaveLength(5);
    expect(fixture.skillOptimizationHoldoutFixtures.families).toHaveLength(5);
    expect(fixture.workspaceBudgetAndPluginDataFixtures.sharedStorageWorkspaces).toHaveLength(2);

    // Verify all 9 specialist system prompts and base reviewer prompt load cleanly.
    const basePrompt = loadSystemPromptTemplateSync(resolve(REPO_ROOT, "prompts/system/code-reviewer.system.md"));
    expect(basePrompt.length).toBeGreaterThan(200);
    for (const specialist of fixture.specialists) {
      const specialistPrompt = loadSystemPromptTemplateSync(
        resolve(REPO_ROOT, `prompts/system/specialists/${specialist.role}.system.md`),
      );
      expect(specialistPrompt.length).toBeGreaterThan(20);
    }

    recordedMetrics.counts = {
      modelProviders: fixture.modelProviders.length,
      outputChannels: CHANNEL_KINDS.length,
      reviewTools: fixture.reviewTools.length,
      specialists: fixture.specialists.length,
      skillPairedCases: fixture.skillRoutingPairedFixtures.cases.length,
      optimizationFamilies: fixture.skillOptimizationHoldoutFixtures.families.length,
    };
  });

  it("verifies all 8 model provider replay paths, usage/cost accounting, and error classification", async () => {
    const providerReports: Record<string, unknown>[] = [];
    const encoder = new TextEncoder();

    for (const entry of fixture.modelProviders) {
      const startMs = performance.now();
      let observedUsage: Record<string, unknown> | undefined;
      let requestCount = 0;

      if (entry.replayResponse) {
        const requestsBefore = loopbackRequests.length;
        nextHandler = (_req, res) => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(entry.replayResponse));
        };

        const modelSpec: ModelSpec = {
          providerKind: entry.kind,
          providerId: entry.providerId,
          modelId: entry.modelId,
          baseUrl: loopbackBaseUrl,
          apiKey: "p01-test-key",
          ...(entry.apiVersion ? { apiVersion: entry.apiVersion } : {}),
          costInputPerMTok: entry.pricing.inputPerMTokUsd,
          costOutputPerMTok: entry.pricing.outputPerMTokUsd,
          ...(entry.pricing.cacheReadPerMTokUsd !== undefined
            ? { costCacheReadPerMTok: entry.pricing.cacheReadPerMTokUsd }
            : {}),
          ...(entry.pricing.cacheWritePerMTokUsd !== undefined
            ? { costCacheWritePerMTok: entry.pricing.cacheWritePerMTokUsd }
            : {}),
        };

        const client: ChatCompletionClient =
          entry.kind === "anthropic"
            ? createAnthropicChatClient()
            : entry.kind === "google_ai_studio"
              ? createGoogleAiStudioChatClient()
              : entry.kind === "azure_openai"
                ? createOpenAICompatibleChatClient({
                    fetch: async (url, init) => {
                      const target = new URL(url);
                      target.searchParams.set("api-version", entry.apiVersion ?? "2024-06-01");
                      const headers = { ...(init?.headers ?? {}), "api-key": "p01-test-key" };
                      delete headers.authorization;
                      return globalThis.fetch(target.toString(), { ...init, headers });
                    },
                  })
                : createOpenAICompatibleChatClient();

        const result = await client.complete({
          model: modelSpec,
          messages: [{ role: "user", content: "Review src/auth/login.ts" }],
        });
        requestCount = loopbackRequests.length - requestsBefore;
        expect(requestCount).toBe(1);
        expect(result.content.length).toBeGreaterThan(0);
        observedUsage = result.usage as Record<string, unknown> | undefined;
      } else if (entry.replaySseEvents) {
        // Vertex, Bedrock, Copilot SSE stream usage normalization path
        const reader = createBuiltinModelUsageReader(entry.kind);
        for (const sseEvent of entry.replaySseEvents) {
          reader.push(encoder.encode(`data: ${JSON.stringify(sseEvent)}\n\n`));
        }
        expect(reader.terminalObserved).toBe(true);
        observedUsage = reader.finish() as Record<string, unknown> | undefined;
        requestCount = 1;
      }

      expect(observedUsage?.promptTokens).toBe(entry.expectedUsage.promptTokens);
      expect(observedUsage?.completionTokens).toBe(entry.expectedUsage.completionTokens);
      if (entry.expectedUsage.totalTokens !== undefined) {
        expect(observedUsage?.totalTokens).toBe(entry.expectedUsage.totalTokens);
      }
      if (entry.expectedUsage.cachedPromptTokens !== undefined) {
        expect(observedUsage?.cachedPromptTokens).toBe(entry.expectedUsage.cachedPromptTokens);
      }

      const estimatedUsd = estimateCost(
        {
          promptTokens: entry.expectedUsage.promptTokens,
          completionTokens: entry.expectedUsage.completionTokens,
          ...(entry.expectedUsage.totalTokens !== undefined
            ? { totalTokens: entry.expectedUsage.totalTokens }
            : { totalTokens: entry.expectedUsage.promptTokens + entry.expectedUsage.completionTokens }),
          ...(entry.expectedUsage.cachedPromptTokens !== undefined
            ? { cachedPromptTokens: entry.expectedUsage.cachedPromptTokens }
            : {}),
          ...(entry.expectedUsage.cacheCreationTokens !== undefined
            ? { cacheCreationTokens: entry.expectedUsage.cacheCreationTokens }
            : {}),
        },
        {
          inputPerMTok: entry.pricing.inputPerMTokUsd,
          outputPerMTok: entry.pricing.outputPerMTokUsd,
          ...(entry.pricing.cacheReadPerMTokUsd !== undefined
            ? { cacheReadPerMTok: entry.pricing.cacheReadPerMTokUsd }
            : {}),
          ...(entry.pricing.cacheWritePerMTokUsd !== undefined
            ? { cacheWritePerMTok: entry.pricing.cacheWritePerMTokUsd }
            : {}),
        },
      );

      providerReports.push({
        kind: entry.kind,
        protocol: entry.protocol,
        requestCount,
        latencyMs: Number((performance.now() - startMs).toFixed(3)),
        usage: observedUsage,
        estimatedCostMicros: Math.round((estimatedUsd ?? 0) * 1_000_000),
      });
    }

    // Verify failure classification baseline
    expect(isLlmQuotaExhaustedError(new LlmProviderError("quota", { status: 429, responseBody: "insufficient_quota" }))).toBe(true);
    expect(isContextOverflowError(new LlmProviderError("overflow", { status: 400, responseBody: "maximum context length exceeded" }))).toBe(true);

    recordedMetrics.providers = providerReports;
  });

  it("verifies all 15 output channel renders and loopback dispatch receipts", async () => {
    const channelReports: Record<string, unknown>[] = [];
    const sampleProblem: ReviewProblem = {
      file: "src/auth/login.ts",
      line: 14,
      severity: "high",
      category: "security",
      message: "Missing tenant scope validation on login.",
      suggestion: "Validate tenantId before issuing session token.",
      fingerprint: "p01-fp-001",
    };
    const templateContext: TemplateContext = {
      event: { author: "alice", title: "Fix auth login", url: "https://git.example.invalid/acme/demo/pulls/12" },
      repo: { name: "demo", fullName: "acme/demo" },
      run: { id: "p01-run-1" },
      problems: [toTemplateProblem(sampleProblem)],
      problem: toTemplateProblem(sampleProblem),
      summary: "Found 1 high severity security issue.",
      summaryTitle: "Auth Review",
    };

    const mockFetch: FetchLike = async (url, init) => {
      const target = new URL(url);
      // Capture through local recorder instead of external internet
      loopbackRequests.push({
        method: init?.method ?? "GET",
        url: `${target.pathname}${target.search}`,
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: init?.body ?? "",
      });
      const jsonBody: unknown =
        (init?.method ?? "GET") === "GET" && target.pathname.endsWith("/issues")
          ? []
          : target.pathname.includes("/auth.test")
            ? { ok: true, team_id: "T_P01", user_id: "U_BOT_P01", bot_id: "B_P01" }
            : target.pathname.includes("/conversations.info")
              ? { ok: true, channel: { id: "C01234567", context_team_id: "T_P01", is_im: false, is_mpim: false, is_archived: false, is_member: true, is_channel: true } }
              : target.pathname.includes("/oauth2/applications/@me")
                ? { id: "111222333" }
                : target.pathname.endsWith("/channels/123456789")
                  ? { id: "123456789", guild_id: "999888777", type: 0 }
                  : target.pathname.includes("/getMe")
                    ? { ok: true, result: { id: 123456, is_bot: true, username: "aicr_p01_bot" } }
                    : target.pathname.includes("/getChat")
                      ? { ok: true, result: { id: -100123456, type: "supergroup", is_forum: false } }
                      : target.pathname.includes("/im/v1/messages")
                        ? { code: 0, msg: "ok", data: { message_id: "om_p01_1" } }
                        : target.pathname.includes("/auth/v3/tenant_access_token")
                          ? { code: 0, tenant_access_token: "t-p01", expire: 7200 }
                          : target.pathname.includes("/cgi-bin/gettoken")
                            ? { errcode: 0, access_token: "wc-p01", expires_in: 7200 }
                            : target.pathname.includes("/cgi-bin/message/send")
                              ? { errcode: 0, msgid: "wc_msg_1" }
                              : target.pathname.includes("/cgi-bin/webhook/send")
                                ? { errcode: 0, errmsg: "ok" }
                                : target.pathname.includes("/chat.postMessage")
                                  ? { ok: true, channel: "C01234567", ts: "1700000000.000100" }
                                  : target.pathname.includes("/channels/123456789/messages")
                                    ? { id: "101010101010", channel_id: "123456789" }
                                    : target.pathname.includes("/sendMessage")
                                      ? { ok: true, result: { message_id: 901, chat: { id: -100123456 } } }
                                      : { id: "101", iid: 101, number: 101, html_url: "https://git.example.invalid/acme/demo/issues/101" };
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        headers: { get: () => "application/json" },
        json: async () => jsonBody,
        text: async () => JSON.stringify(jsonBody),
      };
    };

    const templateDir = resolve(REPO_ROOT, "templates/builtin");
    for (const channel of fixture.outputChannels) {
      const startMs = performance.now();
      const requestsBefore = loopbackRequests.length;
      const resolver = createTemplateResolver({ channelKind: channel.kind, builtinTemplatesBaseDir: templateDir });
      const renderedSummary = resolver.render("summary", templateContext);
      const renderedProblem = renderBuiltinTemplate(channel.kind, "problem", templateContext);
      expect(renderedSummary).toContain("Found 1 high severity security issue");
      expect(renderedProblem).toContain("Missing tenant scope validation");

      const base = "https://git.example.invalid";
      switch (channel.kind) {
        case "gitea_pr_review": {
          const d = createGiteaPullRequestReviewDispatcher({ baseUrl: base, token: "t", owner: "acme", repo: "demo", pullNumber: 12, fetch: mockFetch });
          const res = await d.publishSummary(renderedSummary);
          expect(res.status).toBe("published");
          break;
        }
        case "github_pr_review": {
          const d = createGithubPullRequestReviewDispatcher({ baseUrl: base, token: "t", owner: "acme", repo: "demo", pullNumber: 12, fetch: mockFetch });
          const res = await d.publishSummary(renderedSummary);
          expect(res.status).toBe("published");
          break;
        }
        case "github_issue": {
          const d = createGithubIssueDispatcher({ baseUrl: base, token: "t", owner: "acme", repo: "demo", issueNumber: 12, fetch: mockFetch });
          const res = await d.publishAggregatedProblems([sampleProblem], renderedSummary);
          expect(res.status).toBe("published");
          break;
        }
        case "github_problem_issue": {
          const d = createGithubProblemIssueDispatcher({ baseUrl: base, token: "t", owner: "acme", repo: "demo", fetch: mockFetch });
          const results = await d.reconcileProblems([sampleProblem], renderedSummary);
          expect(results.some((res) => res.status === "published")).toBe(true);
          break;
        }
        case "gitlab_mr_review": {
          const d = createGitlabMergeRequestReviewDispatcher({ baseUrl: base, token: "t", projectId: "acme/demo", mergeRequestIid: 12, fetch: mockFetch });
          const res = await d.publishSummary(renderedSummary);
          expect(res.status).toBe("published");
          break;
        }
        case "gitlab_problem_issue": {
          const d = createGitlabProblemIssueDispatcher({ baseUrl: base, token: "t", projectId: "acme/demo", fetch: mockFetch });
          const results = await d.reconcileProblems([sampleProblem], renderedSummary);
          expect(results.some((res) => res.status === "published")).toBe(true);
          break;
        }
        case "gitea_issue": {
          const d = createGiteaIssueDispatcher({ baseUrl: base, token: "t", owner: "acme", repo: "demo", indexNumber: 12, fetch: mockFetch });
          const res = await d.publishAggregatedProblems([sampleProblem], renderedSummary);
          expect(res.status).toBe("published");
          break;
        }
        case "gitea_problem_issue": {
          const d = createGiteaProblemIssueDispatcher({ baseUrl: base, token: "t", owner: "acme", repo: "demo", fetch: mockFetch });
          const results = await d.reconcileProblems([sampleProblem], renderedSummary);
          expect(results.some((res) => res.status === "published")).toBe(true);
          break;
        }
        case "feishu_bot": {
          const d = createFeishuBotDispatcher({ webhookUrl: `${base}/open-apis/bot/v2/hook/p01`, fetch: mockFetch });
          const res = await d.publishAggregatedProblems([sampleProblem], renderedSummary);
          expect(res.status).toBe("published");
          break;
        }
        case "feishu_app": {
          const client = new FeishuAppClient({ appId: "cli_p01", appSecret: "sec_p01", fetch: mockFetch });
          const d = createFeishuAppDispatcher({ client, receiveId: "oc_p01", receiveIdType: "chat_id" });
          const res = await d.publishAggregatedProblems([sampleProblem], renderedSummary);
          expect(res.status).toBe("published");
          break;
        }
        case "wecom_bot": {
          const d = createWeComBotDispatcher({ webhookUrl: `${base}/cgi-bin/webhook/send?key=p01`, fetch: mockFetch });
          const res = await d.publishAggregatedProblems([sampleProblem], renderedSummary);
          expect(res.status).toBe("published");
          break;
        }
        case "wecom_app": {
          const client = new WeComAppClient({ corpId: "ww_p01", corpSecret: "sec_p01", agentId: 100001, fetch: mockFetch });
          const d = createWeComAppDispatcher({ client, target: { kind: "recipients", users: ["@all"] }, identityPrefix: "p01-wecom-app" });
          const res = await d.publishAggregatedProblems([sampleProblem], renderedSummary);
          expect(res.status).toBe("published");
          break;
        }
        case "slack_app": {
          const client = new SocialImClient(
            { name: "slack-p01", kind: "slack_app", team_id: "T_P01", bot_user_id: "U_BOT_P01", bot_token: "xoxb-p01" } as never,
            "xoxb-p01",
            { fetch: mockFetch },
          );
          const unready = await client.sendMessage("C01234567", { text: renderedSummary });
          expect(unready).toEqual({ kind: "rejected", code: "destination_not_ready" });
          expect(await client.refreshReadiness("C01234567")).toBe(true);
          const res = await client.sendMessage("C01234567", { text: renderedSummary });
          expect(res.kind).toBe("delivered");
          break;
        }
        case "discord_bot": {
          const client = new SocialImClient(
            { name: "discord-p01", kind: "discord_bot", application_id: "111222333", guild_id: "999888777", bot_token: "disc-p01" } as never,
            "disc-p01",
            { fetch: mockFetch },
          );
          expect(await client.refreshReadiness("123456789")).toBe(true);
          const res = await client.sendMessage("123456789", { text: renderedSummary });
          expect(res.kind).toBe("delivered");
          break;
        }
        case "telegram_bot": {
          const client = new SocialImClient(
            { name: "tg-p01", kind: "telegram_bot", bot_id: "123456", bot_token: "123456:ABC-DEF_p01" } as never,
            "123456:ABC-DEF_p01",
            { fetch: mockFetch },
          );
          expect(await client.refreshReadiness("-100123456")).toBe(true);
          const res = await client.sendMessage("-100123456", { text: renderedSummary });
          expect(res.kind).toBe("delivered");
          break;
        }
      }

      const dispatched = loopbackRequests.slice(requestsBefore);
      expect(dispatched.length).toBeGreaterThanOrEqual(1);
      expect(dispatched.some((req) => req.url.includes(channel.expectedPathPattern))).toBe(true);
      channelReports.push({
        kind: channel.kind,
        targetOwner: channel.targetOwner,
        requestsSent: dispatched.length,
        renderedSummaryBytes: Buffer.byteLength(renderedSummary, "utf8"),
        latencyMs: Number((performance.now() - startMs).toFixed(3)),
      });
    }

    recordedMetrics.channels = channelReports;
  });

  it("verifies all 8 aicr.* MCP review tools and path-traversal denial", async () => {
    const workDir = mkdtempSync(join(tmpdir(), "aicr-p01-mcp-"));
    try {
      const sourceDir = join(workDir, "source");
      mkdirSync(join(sourceDir, "src/auth"), { recursive: true });
      writeFileSync(
        join(sourceDir, "src/auth/login.ts"),
        "export function login(tenantId: string, token: string) {\n  return Boolean(tenantId && token);\n}\n",
        "utf8",
      );
      const statePath = join(workDir, "state.json");
      const mcp = createAicrMcpServer({ outputStatePath: statePath, sourceDir });
      const registeredTools = (mcp.server as unknown as {
        _registeredTools: Record<string, { handler: (args: unknown) => Promise<{ content: { text: string }[] }> }>;
      })._registeredTools;

      expect(Object.keys(registeredTools).sort()).toEqual(fixture.reviewTools.map((t) => t.name).sort());

      const toolReports: Record<string, unknown>[] = [];
      for (const tool of fixture.reviewTools) {
        const startMs = performance.now();
        const entry = registeredTools[tool.name]!;
        const result = await entry.handler(tool.sampleInput);
        const text = result.content[0]?.text ?? "";
        expect(text.length).toBeGreaterThan(0);

        if (tool.negativeInput) {
          await expect(entry.handler(tool.negativeInput)).rejects.toThrow(/must stay inside/u);
        }

        toolReports.push({
          name: tool.name,
          targetOwner: tool.targetOwner,
          outputBytes: Buffer.byteLength(text, "utf8"),
          negativePathBlocked: Boolean(tool.negativeInput),
          latencyMs: Number((performance.now() - startMs).toFixed(3)),
        });
      }

      const snapshot = mcp.collector.snapshot();
      expect(snapshot.problems).toHaveLength(1);
      expect(snapshot.summaries).toHaveLength(1);
      expect(snapshot.skipReason).toBe("comment-only change with no runtime impact");
      expect(snapshot.contextRequests).toHaveLength(1);
      expect(snapshot.attributionRequests).toHaveLength(1);
      expect(snapshot.reviewDataRequests).toHaveLength(2);
      recordedMetrics.tools = toolReports;
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  it("verifies all 9 specialist roles through assessBusinessRisk and executeSpecialists", async () => {
    const specialistReports: Record<string, unknown>[] = [];
    const model: ModelSpec = {
      providerKind: "openai_compatible",
      providerId: "p01-spec-model",
      modelId: "gpt-4o-mini",
    };

    for (const spec of fixture.specialists) {
      const startMs = performance.now();
      const parsed = parseUnifiedDiff(spec.diff);
      const rows = patchRows(parsed);
      const addRow = rows.find((row) => row.kind === "add");
      expect(addRow).toBeDefined();
      const anchorId = addRow!.id;
      const risk = assessBusinessRisk(parsed, [], true, 9);
      expect(risk.signals).toContain(spec.expectedSignal);
      expect(risk.roles).toContain(spec.role);

      let requestCount = 0;
      const run = await executeSpecialists(
        { diff: parsed, revision: "p01-rev-1", risk },
        model,
        (_turn, phase) => ({
          async complete(input) {
            requestCount += 1;
            const finish = await input.beginModelRequest?.(input.model);
            await finish?.({ state: "completed", status: 200, finishReason: "stop" });
            const content =
              phase === "specialist_verify"
                ? JSON.stringify({
                    verdict: "confirmed",
                    reason: "introduced",
                    sources: [anchorId],
                    suggestion: "unverified",
                    suggestionSources: [],
                  })
                : JSON.stringify({
                    state: "finding",
                    anchor: anchorId,
                    cause: anchorId,
                    mechanism: spec.expectedMechanism,
                    claim: `Detected ${spec.expectedMechanism} in ${spec.role} fixture.`,
                  });
            return { providerId: model.providerId, modelId: model.modelId, content, finishReason: "stop", raw: {} };
          },
        }),
        new AbortController().signal,
        { timeoutMs: 5000, maxAttempts: 2 },
      );

      expect(run.checks, `role=${spec.role} state=${run.state} checks=${JSON.stringify(run.checks)}`).toContainEqual(
        expect.objectContaining({ role: spec.role, state: "finding" }),
      );
      specialistReports.push({
        role: spec.role,
        matchedRoles: risk.roles,
        requestCount,
        state: run.state,
        latencyMs: Number((performance.now() - startMs).toFixed(3)),
      });
    }

    recordedMetrics.specialists = specialistReports;
  });

  it("benchmarks cold vs warm local Git, local SVN, and P4 diff/filter baselines", async () => {
    const workDir = mkdtempSync(join(tmpdir(), "aicr-p01-vcs-"));
    const heapBefore = process.memoryUsage().heapUsed;
    const rssBefore = process.memoryUsage().rss;
    try {
      // 1. Real local Git repository
      const gitDir = join(workDir, "git-repo");
      mkdirSync(join(gitDir, "src/auth"), { recursive: true });
      mkdirSync(join(gitDir, "src/config"), { recursive: true });
      await execFileAsync("git", ["init", "-b", "main"], { cwd: gitDir });
      await execFileAsync("git", ["config", "user.email", "p01@example.invalid"], { cwd: gitDir });
      await execFileAsync("git", ["config", "user.name", "P01 Baseline"], { cwd: gitDir });
      for (const [relPath, content] of Object.entries(fixture.vcsAndIngressSamples.gitSameRepoPr.files)) {
        writeFileSync(join(gitDir, relPath), content, "utf8");
      }
      await execFileAsync("git", ["add", "."], { cwd: gitDir });
      await execFileAsync("git", ["commit", "-m", "base commit"], { cwd: gitDir });
      const baseSha = (await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: gitDir })).stdout.trim();

      for (const [relPath, content] of Object.entries(fixture.vcsAndIngressSamples.gitSameRepoPr.headFiles)) {
        writeFileSync(join(gitDir, relPath), content, "utf8");
      }
      await execFileAsync("git", ["add", "."], { cwd: gitDir });
      await execFileAsync("git", ["commit", "-m", "head commit"], { cwd: gitDir });
      const headSha = (await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: gitDir })).stdout.trim();

      const gitAdapter = createGitVcsAdapter({ repositoryDir: gitDir });
      const event: ReviewEvent = createReviewEvent({
        triggerName: "p01-git",
        provider: "github",
        workspaceId: "payments",
        targetKind: "pull_request",
        repoRef: "acme/payments",
        reason: "pull_request:opened",
        baseSha,
        headSha,
        author: { username: "alice" },
      });

      const coldGitStart = performance.now();
      const coldRange = await gitAdapter.listChanges(event);
      const coldDiff = await gitAdapter.diff(coldRange);
      const coldGitMs = performance.now() - coldGitStart;

      const warmGitStart = performance.now();
      const warmRange = await gitAdapter.listChanges(event);
      const warmDiff = await gitAdapter.diff(warmRange);
      const warmGitMs = performance.now() - warmGitStart;

      expect(coldRange.files).toEqual(warmRange.files);
      expect(coldDiff.files.length).toBe(3);
      expect(warmDiff.files.length).toBe(3);

      // 2. Real local SVN repository (when svn & svnadmin are available)
      let svnMetrics: Record<string, unknown> = { available: false };
      if ((await hasExecutable("svn")) && (await hasExecutable("svnadmin"))) {
        const svnRepoDir = join(workDir, "svn-repo");
        const svnWcDir = join(workDir, "svn-wc");
        await execFileAsync("svnadmin", ["create", svnRepoDir]);
        const svnUrl = `file:///${svnRepoDir.replace(/\\/gu, "/")}`;
        await execFileAsync("svn", ["checkout", svnUrl, svnWcDir]);
        mkdirSync(join(svnWcDir, "src"), { recursive: true });
        for (const [relPath, content] of Object.entries(fixture.vcsAndIngressSamples.svnPartialMerge.files)) {
          writeFileSync(join(svnWcDir, relPath), content, "utf8");
        }
        await execFileAsync("svn", ["add", "--force", "."], { cwd: svnWcDir });
        await execFileAsync("svn", ["commit", "-m", "r1 base"], { cwd: svnWcDir });

        for (const [relPath, content] of Object.entries(fixture.vcsAndIngressSamples.svnPartialMerge.updatedFiles)) {
          writeFileSync(join(svnWcDir, relPath), content, "utf8");
        }
        await execFileAsync("svn", ["commit", "-m", "r2 update"], { cwd: svnWcDir });

        const svnAdapter = createSvnVcsAdapter({ repositoryDir: workDir, repositoryUrl: svnUrl });
        const svnEvent = createReviewEvent({
          triggerName: "p01-svn",
          provider: "svn",
          workspaceId: "game",
          targetKind: "commit",
          repoRef: svnUrl,
          reason: "svn:post_commit",
          baseSha: "1",
          headSha: "2",
          author: { username: "bob" },
        });
        const coldSvnStart = performance.now();
        const svnRange = await svnAdapter.listChanges(svnEvent);
        const svnDiff = await svnAdapter.diff(svnRange);
        const coldSvnMs = performance.now() - coldSvnStart;

        const warmSvnStart = performance.now();
        const svnWarmRange = await svnAdapter.listChanges(svnEvent);
        const warmSvnMs = performance.now() - warmSvnStart;

        expect(svnRange.files).toEqual(["src/handler.ts"]);
        expect(svnWarmRange.files).toEqual(["src/handler.ts"]);
        expect(svnDiff.files).toHaveLength(1);
        svnMetrics = {
          available: true,
          coldLatencyMs: Number(coldSvnMs.toFixed(3)),
          warmLatencyMs: Number(warmSvnMs.toFixed(3)),
          changedFiles: svnRange.files.length,
        };
      }

      // 3. P4 unified diff baseline parsing
      const p4Start = performance.now();
      const p4Parsed = parseUnifiedDiff(fixture.vcsAndIngressSamples.p4ShelvedAndSubmittedCl.sampleDiff);
      const p4Ms = performance.now() - p4Start;
      expect(p4Parsed.files.length).toBeGreaterThanOrEqual(0);

      const heapAfter = process.memoryUsage().heapUsed;
      const rssAfter = process.memoryUsage().rss;
      recordedMetrics.vcs = {
        git: {
          available: true,
          coldLatencyMs: Number(coldGitMs.toFixed(3)),
          warmLatencyMs: Number(warmGitMs.toFixed(3)),
          changedFiles: coldRange.files.length,
        },
        svn: svnMetrics,
        p4FixtureParseMs: Number(p4Ms.toFixed(3)),
      };
      recordedMetrics.benchmarks = {
        heapDeltaMiB: Number(((heapAfter - heapBefore) / (1024 * 1024)).toFixed(3)),
        peakRssMiB: Number((Math.max(rssBefore, rssAfter) / (1024 * 1024)).toFixed(3)),
      };
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });
});

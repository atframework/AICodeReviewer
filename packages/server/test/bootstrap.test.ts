import { generateKeyPairSync } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { beforeEach, describe, expect, it, vi } from "vitest";

import { parseEffectiveConfig, resolveAnalysisSelection, createConfigStoreFromDatabaseConfig, createReviewEvent, isAllowedInstant, type AppConfig } from "@aicr/core";
import { computeScopeFingerprint, PublicationJournal } from "@aicr/outputs";
import { closeStoreDb, createStoreDb, getProjectStats, hardDeleteExpiredProjects, insertReviewRun } from "@aicr/store";
import type * as aicrStore from "@aicr/store";
import type * as aicrCore from "@aicr/core";

import { GithubAppTokenService } from "../src/github-app-token.js";
import { translateWebhookToReviewEvent } from "../src/webhook-translator.js";
import type { ReviewOutputPublisher } from "../src/review-orchestrator.js";
import {
  blindAuditChain,
  specialistRequestPolicy,
  resolveModelSpecFromConfig,
  resolveIssueTriageModelSpecFromConfig,
  resolveGiteaWebhookConfig,
  resolveGenericWebhookConfigs,
  resolveP4TriggerConfig,
  resolveSvnTriggerConfig,
  createOutputPublisherFromConfig,
  createOutputPublisherResolverFromConfig,
  createCompositeOutputPublisher,
  createVcsAdapterFromConfig,
  bootstrapServerApp,
  buildSourceRootResolver,
  normalizeModelCatalogOverrides,
} from "../src/bootstrap.js";

const redisMock = vi.hoisted(() => {
  const stores = new Map<string, Map<string, string>>();
  const instances: Array<{ url: string; connectCount: number; quitCount: number; data: Map<string, string> }> = [];

  function globToRegExp(pattern: string): RegExp {
    const escaped = pattern.replace(/[.+?^${}()|[\]\\]/gu, "\\$&").replace(/\*/gu, ".*");
    return new RegExp(`^${escaped}$`, "u");
  }

  class MockRedis {
    readonly data: Map<string, string>;
    connectCount = 0;
    quitCount = 0;

    constructor(readonly url: string) {
      let data = stores.get(url);
      if (!data) {
        data = new Map<string, string>();
        stores.set(url, data);
      }
      this.data = data;
      instances.push(this);
    }

    async connect(): Promise<void> {
      this.connectCount += 1;
    }

    async get(key: string): Promise<string | null> {
      return this.data.get(key) ?? null;
    }

    async set(key: string, value: string): Promise<"OK"> {
      this.data.set(key, value);
      return "OK";
    }

    async scan(_cursor: string, ...args: readonly string[]): Promise<[string, string[]]> {
      const matchIndex = args.indexOf("MATCH");
      const pattern = matchIndex >= 0 ? args[matchIndex + 1] ?? "*" : "*";
      const regex = globToRegExp(pattern);
      return ["0", [...this.data.keys()].filter((key) => regex.test(key)).sort()];
    }

    async quit(): Promise<"OK"> {
      this.quitCount += 1;
      return "OK";
    }
  }

  return { stores, instances, MockRedis };
});

vi.mock("ioredis", () => ({ default: redisMock.MockRedis }));

// Pass-through wrappers: behavior is identical to the real modules, but the
// lifecycle tests below can observe close calls on bootstrap-opened handles.
vi.mock("@aicr/store", async (importOriginal) => {
  const original = await importOriginal<typeof aicrStore>();
  return { ...original, closeStoreDb: vi.fn(original.closeStoreDb) };
});
vi.mock("@aicr/core", async (importOriginal) => {
  const original = await importOriginal<typeof aicrCore>();
  return { ...original, createConfigStoreFromDatabaseConfig: vi.fn(original.createConfigStoreFromDatabaseConfig) };
});

beforeEach(() => {
  redisMock.stores.clear();
  redisMock.instances.length = 0;
});

function response(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? "OK" : "Error",
    async json() {
      return body;
    },
    async text() {
      return JSON.stringify(body);
    },
  };
}

function makeConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    llm: {
      providers: [
        {
          id: "openai-prod",
          kind: "openai_compatible",
          base_url: "https://api.openai.com/v1",
          api_key_env: "OPENAI_API_KEY",
        },
      ],
      default_model_chain: "default",
      model_chain: {
        default: [
          { provider: "openai-prod", model: "gpt-4o", role: "heavy" },
        ],
      },
      model_catalog: {
        enabled: false,
        source_url: "https://models.dev/api.json",
        refresh_interval_hours: 24,
        fetch_timeout_ms: 10000,
        offline: false,
        apply_to_model_spec: true,
        cache: { backend: "sqlite" },
        overrides: {},
      },
    },
    triggers: [
      {
        name: "gitea-internal",
        kind: "gitea",
        base_url: "https://gitea.example.com",
        token_env: "GITEA_TOKEN",
        webhook_secret_env: "GITEA_SECRET",
      },
    ],
    outputs: {
      template_engine: "handlebars",
      channels: [
        {
          name: "gitea-pr",
          kind: "gitea_pr_review",
          trigger: "gitea-internal",
          base_url: "https://gitea.example.com",
          token_env: "GITEA_TOKEN",
          owner: "owent",
          repo: "example",
        },
      ],
    },
    queue: { kind: "memory" },
    agent: {
      default: "builtin",
      timeout_seconds: 600,
      auto_approve: true,
      sandbox: { kind: "native" },
    },
    review: {
      incremental: true,
      skip_lgtm: true,
      languages_auto_detect: true,
      include: ["**/*"],
      exclude: [],
      max_files: 50,
      max_patch_bytes: 200_000,
      output_language: "en",
      commit_strategy: "aggregate",
    },
    workspaces: {
      cache: { max_total_gb: 50, eviction: "lru", ttl_days: 30 },
      defaults: {},
      instances: {
        "test-workspace": {
          source_repo: { trigger: "gitea-internal", repo: "owent/example" },
        },
      },
    },
    server: {
      port: 8080,
      hostname: "0.0.0.0",
      trust_proxy: false,
    },
    ...overrides,
  } as AppConfig;
}

type OutputPublisher = NonNullable<ReturnType<typeof createOutputPublisherFromConfig>>;
type ProblemPublisher = OutputPublisher & { readonly publishProblem: NonNullable<OutputPublisher["publishProblem"]> };
type SummaryPublisher = OutputPublisher & { readonly publishSummary: NonNullable<OutputPublisher["publishSummary"]> };

function assertProblemPublisher(publisher: OutputPublisher | undefined): asserts publisher is ProblemPublisher {
  expect(typeof publisher?.publishProblem).toBe("function");
}

function assertSummaryPublisher(publisher: OutputPublisher | undefined): asserts publisher is SummaryPublisher {
  expect(typeof publisher?.publishSummary).toBe("function");
}

describe("createCompositeOutputPublisher publication recovery", () => {
  it.each(["feishu_app", "slack_app", "discord_bot", "telegram_bot"].flatMap(kind => ["html_url", "web_url"].map(field => ({kind,field}))))("retains the $kind report link ($field) when its confirmed issue channel is skipped", async ({kind,field}) => {
    const issue = vi.fn();
    const im = vi.fn(async () => ({ channel: "im", status: "published" as const }));
    const remote = new PublicationJournal({ batchId: "batch", save: async () => {}, operations: [{
      id: "a".repeat(64), channel: "issue", call: "summary:0", strategy: "marker", status: "confirmed",
      target: "https://git.test/repos/o/r/issues", scope: "https://git.test/repos/o/r", collection: true,
      attempts: 1, reconciliations: 0, firstAttemptAt: 1, updatedAt: 1,
      response: { status: 201, data: { id: 1, [field]: "https://git.test/o/r/issues/1" } },
    }] });
    const composite = createCompositeOutputPublisher([], [
      { name: "issue", kind: field === "web_url" ? "gitlab_problem_issue" : "gitea_problem_issue", publisher: { publishSummary: issue } },
      { name: "im", kind, publisher: { publishSummary: im } },
    ], { remote, skipChannels: new Set(["issue"]) })!;
    const problems = [{ file: "a.ts", line: 1, severity: "high" as const, category: "bug", message: "detail" }];
    await composite.publishSummary!("summary", problems);
    expect(issue).not.toHaveBeenCalled();
    expect(im).toHaveBeenCalledWith("summary", problems, expect.objectContaining({ summaryIssueUrl: "https://git.test/o/r/issues/1" }));
    await composite.publishSummary!("second summary", []);
    expect(im).toHaveBeenLastCalledWith("second summary", [], undefined);
  });
  it("acknowledges an empty successful reconciliation", async () => {
    const observed = vi.fn();
    const composite = createCompositeOutputPublisher([], [{ name: "issues", publisher: { publishSummary: async () => [] } }],
      { onChannelResult: observed });
    expect(await composite!.publishSummary!("summary")).toEqual([]);
    expect(observed).toHaveBeenCalledWith(expect.objectContaining({ channel: "issues", status: "published" }), "summary", undefined);
  });

  it("checks cancellation before each channel", async () => {
    const calls: string[] = [];
    const abort = new AbortController();
    const composite = createCompositeOutputPublisher([], [fakeChannel("first", calls), fakeChannel("second", calls)], {
      signal: abort.signal, onChannelResult: () => { abort.abort(new Error("lease lost")); },
    });
    await expect(composite!.publishSummary!("summary")).rejects.toThrow("lease lost");
    expect(calls).toEqual(["first:summary"]);
  });

  it.each(["problem", "summary"] as const)("persists each %s receipt before touching the next channel", async (phase) => {
    const calls: string[] = [];
    const composite = createCompositeOutputPublisher(
      [fakeChannel("first", calls), fakeChannel("second", calls)],
      [fakeChannel("first", calls), fakeChannel("second", calls)],
      { onChannelResult: async (result) => {
        calls.push(`saved:${result.channel}`);
        if (result.channel === "first") throw new Error("checkpoint unavailable");
      } },
    )!;
    const publish = phase === "problem"
      ? composite.publishProblem!({ file: "a.ts", line: 1, severity: "low", category: "style", message: "m" })
      : composite.publishSummary!("summary");
    await expect(publish).rejects.toThrow("checkpoint unavailable");
    expect(calls).toEqual([`first:${phase}`, "saved:first"]);
  });

  function fakeChannel(name: string, calls: string[]): { name: string; publisher: ReviewOutputPublisher } {
    return {
      name,
      publisher: {
        async publishProblem() {
          calls.push(`${name}:problem`);
          return { channel: name, status: "buffered" };
        },
        async publishSummary() {
          calls.push(`${name}:summary`);
          return { channel: name, status: "published", externalId: `${name}-1` };
        },
      },
    };
  }

  it("skips channels with confirmed receipts and reports each settled channel result", async () => {
    const calls: string[] = [];
    const observed: { channel: string; status: string; phase: string }[] = [];
    const composite = createCompositeOutputPublisher(
      [fakeChannel("gitea-pr", calls), fakeChannel("feishu", calls)],
      [fakeChannel("gitea-pr", calls), fakeChannel("feishu", calls)],
      {
        skipChannels: new Set(["gitea-pr"]),
        onChannelResult: (result, phase) => {
          observed.push({ channel: result.channel, status: result.status, phase });
        },
      },
    );
    expect(composite).toBeDefined();
    await composite!.publishProblem({ file: "a.ts", line: 1, severity: "low", category: "style", message: "m" });
    await composite!.publishSummary!("summary", [], {});
    // The confirmed channel never sees another remote call.
    expect(calls).toEqual(["feishu:problem", "feishu:summary"]);
    expect(observed).toEqual([
      { channel: "feishu", status: "buffered", phase: "problem" },
      { channel: "feishu", status: "published", phase: "summary" },
    ]);
  });

  it("reports a channel failure without affecting the other channel", async () => {
    const calls: string[] = [];
    const failing = {
      name: "gitlab-mr",
      publisher: {
        async publishSummary() {
          throw new Error("connection reset");
        },
      },
    };
    const observed: { channel: string; status: string }[] = [];
    const composite = createCompositeOutputPublisher(
      [],
      [failing, fakeChannel("gitea-pr", calls)],
      { onChannelResult: (result) => { observed.push({ channel: result.channel, status: result.status }); } },
    );
    const results = await composite!.publishSummary!("summary", [], {});
    expect(results).toHaveLength(2);
    expect(observed).toEqual([
      { channel: "gitlab-mr", status: "failed" },
      { channel: "gitea-pr", status: "published" },
    ]);
  });
});

describe("normalizeModelCatalogOverrides", () => {
  it("maps snake_case config keys to camelCase service keys including MTok pricing", () => {
    const normalized = normalizeModelCatalogOverrides({
      "openai/gpt-4o": {
        context_window: 128000,
        max_output_tokens: 16384,
        catalog_id: "openai/gpt-4o",
        supports_tool_call: true,
        supports_vision: true,
        supports_logprobs: true,
        supports_computer_use: false,
        supported_reasoning_efforts: ["low", "high"],
        default_reasoning_effort: "low",
        thinking_modes: ["effort"],
        native_tool_capabilities: ["web_search"],
        supported_request_parameters: ["temperature"],
        unsupported_request_parameters: ["presence_penalty"],
        input_modalities: ["text", "image"],
        output_modalities: ["text"],
        cost_input_per_mtok: 2.5,
        cost_output_per_mtok: 10,
        cost_input_audio_per_mtok: 30,
        cost_output_audio_per_mtok: 60,
        cost_cache_read_per_mtok: 1.25,
        cost_cache_write_per_mtok: 2.5,
        cost_reasoning_per_mtok: 0.5,
        display_name: "GPT-4o",
        family: "gpt",
        model_status: "preview",
        model_links: { docs: "https://example.com/model" },
        provider_env_vars: ["OPENAI_API_KEY"],
        provider_api_base_url: "https://api.openai.com/v1",
        provider_docs_url: "https://platform.openai.com/docs",
        provider_model_aliases: ["gpt4o"],
        provider_model_ids: ["gpt-4o"],
        priority_tier_supported: true,
        concurrency_limit: 4,
        throughput_hint_tokens_per_second: 100,
      },
    });

    const fields = normalized["openai/gpt-4o"]!;
    expect(fields.contextWindow).toBe(128000);
    expect(fields.maxOutputTokens).toBe(16384);
    expect(fields.catalogId).toBe("openai/gpt-4o");
    expect(fields.supportsToolCall).toBe(true);
    expect(fields.supportsVision).toBe(true);
    expect(fields.supportsLogprobs).toBe(true);
    expect(fields.supportedReasoningEfforts).toEqual(["low", "high"]);
    expect(fields.nativeToolCapabilities).toEqual(["web_search"]);
    expect(fields.supportedRequestParameters).toEqual(["temperature"]);
    expect(fields.costInputPerMTok).toBe(2.5);
    expect(fields.costOutputPerMTok).toBe(10);
    expect(fields.costInputAudioPerMTok).toBe(30);
    expect(fields.costCacheReadPerMTok).toBe(1.25);
    expect(fields.costCacheWritePerMTok).toBe(2.5);
    expect(fields.costReasoningPerMTok).toBe(0.5);
    expect(fields.displayName).toBe("GPT-4o");
    expect(fields.family).toBe("gpt");
    expect(fields.modelLinks).toEqual({ docs: "https://example.com/model" });
    expect(fields.providerEnvVars).toEqual(["OPENAI_API_KEY"]);
    expect(fields.concurrencyLimit).toBe(4);
  });

  it("preserves already-camelCase keys", () => {
    const normalized = normalizeModelCatalogOverrides({
      "anthropic/claude": { contextWindow: 200000, costInputPerMTok: 3 },
    });
    expect(normalized["anthropic/claude"]!.contextWindow).toBe(200000);
    expect(normalized["anthropic/claude"]!.costInputPerMTok).toBe(3);
  });

  it("returns an empty record for no overrides", () => {
    expect(normalizeModelCatalogOverrides({})).toEqual({});
  });
});

describe("resolveModelSpecFromConfig", () => {
  it("carries literal credentials through provider resolution", () => {
    const config = makeConfig();
    const provider = config.llm.providers[0]!;
    delete provider.api_key_env;
    Object.assign(provider, { api_key: "literal-api", aws_access_key: "literal-access", aws_secret_key: "literal-secret",
      aws_session_token: "literal-session", google_application_credentials: "/private/adc.json" });
    expect(resolveModelSpecFromConfig(config)).toMatchObject({ apiKey: "literal-api", awsAccessKey: "literal-access",
      awsSecretKey: "literal-secret", awsSessionToken: "literal-session", googleApplicationCredentials: "/private/adc.json" });
  });
  it("returns a ModelSpec from the first provider and matching fallback", () => {
    const config = makeConfig();
    const model = resolveModelSpecFromConfig(config);

    expect(model.providerKind).toBe("openai_compatible");
    expect(model.providerId).toBe("openai-prod");
    expect(model.modelId).toBe("gpt-4o");
    expect(model.baseUrl).toBe("https://api.openai.com/v1");
    expect(model.apiKeyEnv).toBe("OPENAI_API_KEY");
  });

  it("uses the first model_chain entry as the default model route", () => {
    const config = makeConfig({
      llm: {
        providers: [
          { id: "ollama-local", kind: "ollama", base_url: "http://localhost:11434/v1" },
          { id: "openai-prod", kind: "openai_compatible", base_url: "https://api.openai.com/v1" },
        ],
        default_model_chain: "default",
        model_chain: { default: [{ provider: "openai-prod", model: "gpt-4o", role: "heavy" }] },
      },
    } as Partial<AppConfig>);

    const model = resolveModelSpecFromConfig(config);

    expect(model.providerId).toBe("openai-prod");
    expect(model.modelId).toBe("gpt-4o");
    expect(model.baseUrl).toBe("https://api.openai.com/v1");
  });

  it("throws when the first model_chain provider is not configured", () => {
    const config = makeConfig({
      llm: {
        providers: [{ id: "openai-prod", kind: "openai_compatible" }],
        default_model_chain: "default",
        model_chain: { default: [{ provider: "missing-provider", model: "gpt-4o", role: "heavy" }] },
      },
    } as Partial<AppConfig>);

    expect(() => resolveModelSpecFromConfig(config)).toThrow('LLM provider "missing-provider" not found');
  });

  it("falls back to gpt-4o-mini when no fallback entry matches", () => {
    const config = makeConfig({
      llm: {
        providers: [{ id: "p1", kind: "ollama" }],
        default_model_chain: "default",
        model_chain: {},
      },
    } as Partial<AppConfig>);
    const model = resolveModelSpecFromConfig(config);

    expect(model.modelId).toBe("gpt-4o-mini");
  });

  it("throws when no providers are configured", () => {
    const config = makeConfig({
      llm: { providers: [], default_model_chain: "default", model_chain: {} },
    } as Partial<AppConfig>);

    expect(() => resolveModelSpecFromConfig(config)).toThrow("No LLM providers configured");
  });

  it("throws when the requested provider is not found", () => {
    const config = makeConfig();

    expect(() => resolveModelSpecFromConfig(config, "missing")).toThrow("not found");
  });

  it("selects a specific provider by id", () => {
    const config = makeConfig({
      llm: {
        providers: [
          { id: "p1", kind: "openai_compatible" },
          { id: "p2", kind: "ollama", base_url: "http://localhost:11434/v1" },
        ],
        default_model_chain: "default",
        model_chain: { default: [{ provider: "p2", model: "llama3", role: "any" }] },
      },
    } as Partial<AppConfig>);
    const model = resolveModelSpecFromConfig(config, "p2");

    expect(model.providerId).toBe("p2");
    expect(model.modelId).toBe("llama3");
  });

  it("maps Plan ModelSpec provider fields from config", () => {
    const config = makeConfig({
      llm: {
        providers: [
          {
            id: "azure-prod",
            kind: "azure_openai",
            base_url: "https://azure.example.com/openai",
            api_key_env: "AZURE_KEY",
            api_version: "2025-01-01-preview",
            organization: "org-1",
            extra_headers: { "x-test": "yes" },
            extra_body: { safety: true },
            extra_params: { temperature: 0.2 },
            thinking_level: "high",
            reasoning_effort: "medium",
            response_format: { kind: "json_object" },
            tool_choice: "auto",
            parallel_tool_calls: false,
            context_window: 128000,
            max_output_tokens: 8192,
            cost_input_per_mtok: 1.5,
            cost_output_per_mtok: 6,
            supports_vision: true,
            supports_structured_output: true,
            supports_logprobs: true,
            supported_reasoning_efforts: ["low", "medium"],
            default_reasoning_effort: "medium",
            native_tool_capabilities: ["web_search"],
            supported_request_parameters: ["temperature"],
            unsupported_request_parameters: ["presence_penalty"],
            display_name: "Azure deployment A",
            model_links: { docs: "https://example.com/model" },
          },
        ],
        default_model_chain: "default",
        model_chain: { default: [{ provider: "azure-prod", model: "deployment-a", role: "heavy" }] },
      },
    } as Partial<AppConfig>);

    const model = resolveModelSpecFromConfig(config);

    expect(model.providerKind).toBe("azure_openai");
    expect(model.modelId).toBe("deployment-a");
    expect(model.baseUrl).toBe("https://azure.example.com/openai");
    expect(model.apiKeyEnv).toBe("AZURE_KEY");
    expect(model.apiVersion).toBe("2025-01-01-preview");
    expect(model.organization).toBe("org-1");
    expect(model.extraHeaders).toEqual({ "x-test": "yes" });
    expect(model.extraBody).toEqual({ safety: true });
    expect(model.extraParams).toEqual({ temperature: 0.2 });
    expect(model.thinkingLevel).toBe("high");
    expect(model.reasoningEffort).toBe("medium");
    expect(model.responseFormat).toEqual({ kind: "json_object" });
    expect(model.toolChoice).toBe("auto");
    expect(model.parallelToolCalls).toBe(false);
    expect(model.contextWindow).toBe(128000);
    expect(model.maxOutputTokens).toBe(8192);
    expect(model.costInputPerMTok).toBe(1.5);
    expect(model.costOutputPerMTok).toBe(6);
    expect(model.supportsVision).toBe(true);
    expect(model.supportsStructuredOutput).toBe(true);
    expect(model.supportsLogprobs).toBe(true);
    expect(model.supportedReasoningEfforts).toEqual(["low", "medium"]);
    expect(model.defaultReasoningEffort).toBe("medium");
    expect(model.nativeToolCapabilities).toEqual(["web_search"]);
    expect(model.supportedRequestParameters).toEqual(["temperature"]);
    expect(model.unsupportedRequestParameters).toEqual(["presence_penalty"]);
    expect(model.displayName).toBe("Azure deployment A");
    expect(model.modelLinks).toEqual({ docs: "https://example.com/model" });
  });

  it("accepts max as a reasoning effort tier", () => {
    const config = makeConfig({
      llm: {
        providers: [
          {
            id: "zhipu",
            kind: "openai_compatible",
            base_url: "https://open.bigmodel.cn/api/coding/paas/v4",
            reasoning_effort: "max",
            supported_reasoning_efforts: ["minimal", "low", "medium", "high", "max"],
            default_reasoning_effort: "max",
          },
        ],
        default_model_chain: "default",
        model_chain: { default: [{ provider: "zhipu", model: "glm-5.2", role: "heavy" }] },
      },
    } as Partial<AppConfig>);

    const model = resolveModelSpecFromConfig(config);

    expect(model.reasoningEffort).toBe("max");
    expect(model.supportedReasoningEfforts).toEqual(["minimal", "low", "medium", "high", "max"]);
    expect(model.defaultReasoningEffort).toBe("max");
  });
});

describe("resolveIssueTriageModelSpecFromConfig", () => {
  it("resolves workspace, workspace-default, global and inherited groups in order", () => {
    const base = makeConfig();
    const group = (model: string) => [{ provider: "openai-prod", model, role: "any" as const }];
    const config = makeConfig({
      llm: {
        ...base.llm,
        model_chain: { default: group("global"), team: group("team"), fast: group("fast"), special: group("special") },
        triage_model_chain: "fast",
      },
      workspaces: {
        ...base.workspaces,
        defaults: { model_chain: "team", triage_model_chain: "team" },
        instances: { one: {}, two: { model_chain: "special", triage_model_chain: "fast" } },
      },
    });
    expect(resolveModelSpecFromConfig(config, undefined, "one").modelId).toBe("team");
    expect(resolveModelSpecFromConfig(config, undefined, "two").modelId).toBe("special");
    expect(resolveIssueTriageModelSpecFromConfig(config, "one").modelId).toBe("team");
    expect(resolveIssueTriageModelSpecFromConfig(config, "two").modelId).toBe("fast");
    delete config.workspaces.defaults.triage_model_chain;
    expect(resolveIssueTriageModelSpecFromConfig(config, "one").modelId).toBe("fast");
    delete config.llm.triage_model_chain;
    expect(resolveIssueTriageModelSpecFromConfig(config, "one").modelId).toBe("team");
    delete config.workspaces.defaults.model_chain;
    config.llm.default_model_chain = "special";
    expect(resolveModelSpecFromConfig(config, undefined, "unlisted").modelId).toBe("special");
    expect(resolveIssueTriageModelSpecFromConfig(config, "unlisted").modelId).toBe("special");
    config.workspaces.instances.one!.model_chain = "missing";
    expect(() => resolveModelSpecFromConfig(config, undefined, "one")).toThrow('Model chain group "missing"');
  });
  it("inherits the code-analysis default model when no triage chain is configured", () => {
    const config = makeConfig();
    const model = resolveIssueTriageModelSpecFromConfig(config);

    expect(model.providerId).toBe("openai-prod");
    expect(model.modelId).toBe("gpt-4o");
  });

  it("inherits the code-analysis default model when the triage reference is undefined", () => {
    const config = makeConfig({
      llm: {
        providers: [
          { id: "openai-prod", kind: "openai_compatible", base_url: "https://api.openai.com/v1" },
        ],
        default_model_chain: "default",
        model_chain: { default: [{ provider: "openai-prod", model: "gpt-4o", role: "heavy" }] },
        triage_model_chain: undefined,
      },
    } as Partial<AppConfig>);
    const model = resolveIssueTriageModelSpecFromConfig(config);

    expect(model.providerId).toBe("openai-prod");
    expect(model.modelId).toBe("gpt-4o");
  });

  it("uses the first triage_model_chain entry as the triage model route", () => {
    const config = makeConfig({
      llm: {
        providers: [
          { id: "openai-prod", kind: "openai_compatible", base_url: "https://api.openai.com/v1" },
          { id: "ollama-local", kind: "ollama", base_url: "http://localhost:11434/v1" },
        ],
        default_model_chain: "default",
        model_chain: {
          default: [
            { provider: "openai-prod", model: "gpt-4o", role: "heavy" },
          ],
          triage: [
            { provider: "ollama-local", model: "qwen2.5:14b", role: "light" },
            { provider: "openai-prod", model: "gpt-4o-mini", role: "any" },
          ],
        },
        triage_model_chain: "triage",
      },
    } as Partial<AppConfig>);
    const model = resolveIssueTriageModelSpecFromConfig(config);

    expect(model.providerId).toBe("ollama-local");
    expect(model.modelId).toBe("qwen2.5:14b");
    expect(model.baseUrl).toBe("http://localhost:11434/v1");
  });

  it("throws when the first triage_model_chain provider is not configured", () => {
    const config = makeConfig({
      llm: {
        providers: [{ id: "openai-prod", kind: "openai_compatible" }],
        default_model_chain: "default",
        model_chain: {
          default: [
            { provider: "openai-prod", model: "gpt-4o", role: "heavy" },
          ],
          triage: [
            { provider: "missing-provider", model: "gpt-4o-mini", role: "light" },
          ],
        },
        triage_model_chain: "triage",
      },
    } as Partial<AppConfig>);

    expect(() => resolveIssueTriageModelSpecFromConfig(config)).toThrow(
      'LLM provider "missing-provider" not found',
    );
  });
});

describe("resolveGiteaWebhookConfig", () => {
  it("returns config for the first gitea trigger", () => {
    const originalSecret = process.env.GITEA_SECRET;
    process.env.GITEA_SECRET = "test-secret";
    try {
      const config = makeConfig();
      const result = resolveGiteaWebhookConfig(config);

      expect(result).toBeDefined();
      expect(result?.triggerName).toBe("gitea-internal");
      expect(result?.webhookSecret).toBe("test-secret");
    } finally {
      if (originalSecret === undefined) {
        delete process.env.GITEA_SECRET;
      } else {
        process.env.GITEA_SECRET = originalSecret;
      }
    }
  });

  it("returns undefined when no gitea trigger exists", () => {
    const config = makeConfig({ triggers: [] });
    const result = resolveGiteaWebhookConfig(config);

    expect(result).toBeUndefined();
  });

  it("resolves workspaceId from matching workspace instance", () => {
    const config = makeConfig();
    const result = resolveGiteaWebhookConfig(config);

    expect(result?.workspaceId).toBe("test-workspace");
  });

  it("finds a specific trigger by name", () => {
    const config = makeConfig({
      triggers: [
        { name: "t1", kind: "github" },
        { name: "t2", kind: "gitea" },
      ],
    } as Partial<AppConfig>);
    const result = resolveGiteaWebhookConfig(config, "t2");

    expect(result?.triggerName).toBe("t2");
  });
});

describe("resolveGenericWebhookConfigs", () => {
  it("returns all matching GitHub webhook configs with repo identities", () => {
    const originalAtframeworkSecret = process.env.GITHUB_ATFRAMEWORK_SECRET;
    const originalOwentSecret = process.env.GITHUB_OWENT_SECRET;
    process.env.GITHUB_ATFRAMEWORK_SECRET = "atframework-secret";
    process.env.GITHUB_OWENT_SECRET = "owent-secret";

    try {
      const config = makeConfig({
        triggers: [
          {
            name: "github-atframework",
            kind: "github",
            webhook_secret_env: "GITHUB_ATFRAMEWORK_SECRET",
          },
          {
            name: "github-owent",
            kind: "github",
            webhook_secret_env: "GITHUB_OWENT_SECRET",
          },
        ],
        workspaces: {
          cache: { max_total_gb: 50, eviction: "lru", ttl_days: 30 },
          defaults: {},
          instances: {
            "github-atsf4g-co": {
              source_repo: { trigger: "github-atframework", repo: "atframework/atsf4g-co" },
            },
            "github-libatapp": {
              source_repo: { trigger: "github-owent", repo: "owent/libatapp" },
            },
          },
        },
      } as Partial<AppConfig>);

      const result = resolveGenericWebhookConfigs(config, "github");

      expect(result).toMatchObject([
        {
          triggerName: "github-atframework",
          workspaceId: "github-atsf4g-co",
          repoRef: "atframework/atsf4g-co",
          webhookSecret: "atframework-secret",
        },
        {
          triggerName: "github-owent",
          workspaceId: "github-libatapp",
          repoRef: "owent/libatapp",
          webhookSecret: "owent-secret",
        },
      ]);
    } finally {
      if (originalAtframeworkSecret === undefined) {
        delete process.env.GITHUB_ATFRAMEWORK_SECRET;
      } else {
        process.env.GITHUB_ATFRAMEWORK_SECRET = originalAtframeworkSecret;
      }
      if (originalOwentSecret === undefined) {
        delete process.env.GITHUB_OWENT_SECRET;
      } else {
        process.env.GITHUB_OWENT_SECRET = originalOwentSecret;
      }
    }
  });
});

describe("createOutputPublisherFromConfig", () => {
  it("returns undefined when no channels are configured", () => {
    const config = makeConfig({
      outputs: { template_engine: "handlebars", channels: [] },
    } as Partial<AppConfig>);
    const result = createOutputPublisherFromConfig(config);

    expect(result).toBeUndefined();
  });

  it("returns undefined when the channel kind is not gitea_pr_review", () => {
    const config = makeConfig({
      outputs: {
        template_engine: "handlebars",
        channels: [{ name: "feishu", kind: "feishu_bot" }],
      },
    } as Partial<AppConfig>);
    const result = createOutputPublisherFromConfig(config);

    expect(result).toBeUndefined();
  });

  it("returns undefined when required fields are missing", () => {
    const config = makeConfig({
      triggers: [],
      outputs: {
        template_engine: "handlebars",
        channels: [{ name: "gitea-pr", kind: "gitea_pr_review" }],
      },
    } as Partial<AppConfig>);
    const result = createOutputPublisherFromConfig(config, "gitea-pr", 42);

    expect(result).toBeUndefined();
  });

  it("returns a publisher when all required fields are present", () => {
    const config = makeConfig();
    const result = createOutputPublisherFromConfig(config, "gitea-pr", 42);

    expect(result).toBeDefined();
    expect(typeof result?.publishProblem).toBe("function");
  });

  it("derives Gitea target from channel trigger and workspace source repo", async () => {
    const calls: { url: string; init: { headers?: Record<string, string>; body?: string } }[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: { headers?: Record<string, string>; body?: string }) => {
      calls.push({ url, init: init ?? {} });
      return response({ id: 321 });
    });

    const originalToken = process.env.GITEA_TOKEN;
    process.env.GITEA_TOKEN = "token-from-trigger";
    try {
      const config = makeConfig({
        outputs: {
          template_engine: "handlebars",
          channels: [
            { name: "plan-gitea-pr", kind: "gitea_pr_review", trigger: "gitea-internal", review_update_strategy: "always_new" },
          ],
        },
      } as Partial<AppConfig>);
      const publisher = createOutputPublisherFromConfig(config, "plan-gitea-pr", 42, "test-workspace");

      assertProblemPublisher(publisher);
      assertSummaryPublisher(publisher);
      await publisher.publishProblem({
        file: "src/app.ts",
        line: 7,
        severity: "high",
        category: "correctness",
        message: "Issue.",
      });
      const result = await publisher.publishSummary!("", []);
      const firstResult = Array.isArray(result) ? result[0] : result;

      expect(firstResult?.externalId).toBe("321");
      expect(calls[0]?.url).toBe("https://gitea.example.com/api/v1/repos/owent/example/pulls/42/reviews");
      expect(calls[0]?.init.headers).toMatchObject({ authorization: "token token-from-trigger" });
    } finally {
      vi.unstubAllGlobals();
      if (originalToken === undefined) {
        delete process.env.GITEA_TOKEN;
      } else {
        process.env.GITEA_TOKEN = originalToken;
      }
    }
  });

  it("renders and publishes Gitea PR summaries through the configured publisher", async () => {
    const calls: { url: string; init: { headers?: Record<string, string>; body?: string } }[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: { headers?: Record<string, string>; body?: string }) => {
      calls.push({ url, init: init ?? {} });
      return response({ id: 789 });
    });

    try {
      const config = makeConfig({
        outputs: {
          template_engine: "handlebars",
          channels: [
            {
               name: "gitea-pr",
               kind: "gitea_pr_review",
               trigger: "gitea-internal",
               no_problems: { action: "publish" },
               review_update_strategy: "always_new",
             },
          ],
        },
      } as Partial<AppConfig>);
      const publisher = createOutputPublisherFromConfig(
        config,
        "gitea-pr",
        42,
        "test-workspace",
        {
          triggerName: "gitea-internal",
          provider: "gitea",
          workspaceId: "test-workspace",
          targetKind: "pull_request",
          repoRef: "owent/example",
          title: "Fix parser",
          url: "https://gitea.example.com/owent/example/pulls/42",
          author: { username: "owent", displayName: "OwEnt" },
          reason: "gitea:opened",
        },
      );

      expect(publisher?.publishEmptySummary).toBe(true);
      const result = await publisher?.publishSummary?.(
        "Review summary",
        [
          { file: "src/app.ts", line: 3, severity: "medium", category: "correctness", message: "Issue." },
        ],
        { title: "Focused summary title" },
      );

      expect(result).toMatchObject({ channel: "gitea-pr", status: "published", externalId: "789" });
      expect(calls[0]?.url).toBe("https://gitea.example.com/api/v1/repos/owent/example/pulls/42/reviews");
      const body = JSON.parse(calls[0]?.init.body ?? "{}");
      expect(body.event).toBe("COMMENT");
      expect(body.body).toContain("AI Code Review Summary");
      expect(body.body).toContain("Focused summary title");
      expect(body.body).toContain("Fix parser");
      expect(body.body).toContain("**Author**: @owent (OwEnt)");
      expect(body.body).toContain("**Reviewers**: @owent (OwEnt)");
      expect(body.body).toContain("Review summary");
      expect(body.body).toContain("src/app.ts:3");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("creates a GitHub PR publisher from channel trigger and workspace source repo", async () => {
    const calls: { url: string; init: { headers?: Record<string, string>; body?: string } }[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: { headers?: Record<string, string>; body?: string }) => {
      calls.push({ url, init: init ?? {} });
      return response({ id: 987 });
    });

    const originalToken = process.env.GITHUB_TOKEN;
    process.env.GITHUB_TOKEN = "github-token";
    try {
      const config = makeConfig({
        triggers: [{ name: "github-saas", kind: "github", token_env: "GITHUB_TOKEN" }],
        outputs: {
          template_engine: "handlebars",
          channels: [{ name: "github-pr", kind: "github_pr_review", trigger: "github-saas", review_update_strategy: "always_new" }],
        },
        workspaces: {
          cache: { max_total_gb: 50, eviction: "lru", ttl_days: 30 },
          defaults: {},
          instances: {
            "test-workspace": {
              source_repo: { trigger: "github-saas", repo: "owent/example" },
            },
          },
        },
      } as Partial<AppConfig>);
      const publisher = createOutputPublisherFromConfig(config, "github-pr", 42, "test-workspace");

      assertProblemPublisher(publisher);
      assertSummaryPublisher(publisher);
      await publisher.publishProblem({
        file: "src/app.ts",
        line: 7,
        severity: "high",
        category: "correctness",
        message: "Issue.",
      });
      const result = await publisher.publishSummary!("", []);
      const firstResult = Array.isArray(result) ? result[0] : result;

      expect(firstResult?.externalId).toBe("987");
      expect(calls[0]?.url).toBe("https://api.github.com/repos/owent/example/pulls/42/reviews");
      expect(calls[0]?.init.headers).toMatchObject({ authorization: "Bearer github-token" });
    } finally {
      vi.unstubAllGlobals();
      if (originalToken === undefined) {
        delete process.env.GITHUB_TOKEN;
      } else {
        process.env.GITHUB_TOKEN = originalToken;
      }
    }
  });

  it("uses resolvedTriggerToken (GitHub App) when no token_env is configured", async () => {
    const calls: { url: string; init: { headers?: Record<string, string>; body?: string } }[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: { headers?: Record<string, string>; body?: string }) => {
      calls.push({ url, init: init ?? {} });
      return response({ id: 987 });
    });

    try {
      const config = makeConfig({
        triggers: [{ name: "github-app", kind: "github", app: { app_id: "123456", private_key_env: "APP_KEY" } }],
        outputs: {
          template_engine: "handlebars",
          channels: [{ name: "github-pr", kind: "github_pr_review", trigger: "github-app", review_update_strategy: "always_new" }],
        },
        workspaces: {
          cache: { max_total_gb: 50, eviction: "lru", ttl_days: 30 },
          defaults: {},
          instances: {
            "test-workspace": {
              source_repo: { trigger: "github-app", repo: "owent/example" },
            },
          },
        },
      } as Partial<AppConfig>);
      const publisher = createOutputPublisherFromConfig(
        config,
        "github-pr",
        42,
        "test-workspace",
        undefined,
        process.cwd(),
        "ghs_APPINSTALLATIONTOKEN",
      );

      assertProblemPublisher(publisher);
      await publisher.publishProblem({
        file: "src/app.ts",
        line: 7,
        severity: "high",
        category: "correctness",
        message: "Issue.",
      });
      await publisher.publishSummary!("", []);

      expect(calls[0]?.url).toBe("https://api.github.com/repos/owent/example/pulls/42/reviews");
      expect(calls[0]?.init.headers).toMatchObject({ authorization: "Bearer ghs_APPINSTALLATIONTOKEN" });
    } finally {
      vi.unstubAllGlobals();
    }
  });


  it("creates a GitHub issue publisher from channel trigger and workspace", async () => {
    const calls: { url: string; init: { headers?: Record<string, string>; body?: string } }[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: { headers?: Record<string, string>; body?: string }) => {
      calls.push({ url, init: init ?? {} });
      return response({ id: 555 });
    });

    const originalToken = process.env.GITHUB_TOKEN;
    process.env.GITHUB_TOKEN = "gh-issue-token";
    try {
      const config = makeConfig({
        triggers: [{ name: "github-saas", kind: "github", token_env: "GITHUB_TOKEN" }],
        outputs: {
          template_engine: "handlebars",
          channels: [{ name: "github-issue", kind: "github_issue", trigger: "github-saas" }],
        },
        workspaces: {
          cache: { max_total_gb: 50, eviction: "lru", ttl_days: 30 },
          defaults: {},
          instances: {
            "test-workspace": {
              source_repo: { trigger: "github-saas", repo: "my-org/my-repo" },
            },
          },
        },
      } as Partial<AppConfig>);
      const publisher = createOutputPublisherFromConfig(config, "github-issue", 10, "test-workspace");

      expect(publisher).toBeDefined();
      assertProblemPublisher(publisher);
      assertSummaryPublisher(publisher);
      await publisher.publishProblem({
        file: "src/app.ts",
        line: 7,
        severity: "high",
        category: "correctness",
        message: "Issue.",
      });
      await publisher.publishSummary("Review summary");

      expect(calls[0]?.url).toBe("https://api.github.com/repos/my-org/my-repo/issues/10/comments");
      expect(calls[0]?.init.headers).toMatchObject({ authorization: "Bearer gh-issue-token" });
    } finally {
      vi.unstubAllGlobals();
      if (originalToken === undefined) {
        delete process.env.GITHUB_TOKEN;
      } else {
        process.env.GITHUB_TOKEN = originalToken;
      }
    }
  });

  it("renders GitHub issue summary problems passed directly", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-bootstrap-templates-"));
    const calls: { url: string; init: { body?: string } }[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: { body?: string }) => {
      calls.push({ url, init: init ?? {} });
      return response({ id: 556 });
    });

    try {
      const templatesDir = join(tempDir, "workspaces", "test-workspace", "templates");
      await mkdir(templatesDir, { recursive: true });
      await writeFile(
        join(templatesDir, "problem.hbs"),
        "CUSTOM PROBLEM {{problem.location}} :: {{problem.message}}",
        "utf8",
      );
      const config = makeConfig({
        triggers: [{ name: "github-saas", kind: "github" }],
        outputs: {
          template_engine: "handlebars",
          channels: [{ name: "github-issue", kind: "github_issue", trigger: "github-saas" }],
        },
        workspaces: {
          cache: { max_total_gb: 50, eviction: "lru", ttl_days: 30 },
          defaults: {},
          instances: {
            "test-workspace": {
              source_repo: { trigger: "github-saas", repo: "my-org/my-repo" },
            },
          },
        },
      } as Partial<AppConfig>);
      const publisher = createOutputPublisherFromConfig(config, "github-issue", 10, "test-workspace", {
        triggerName: "github-saas",
        provider: "github",
        workspaceId: "test-workspace",
        targetKind: "pull_request",
        repoRef: "my-org/my-repo",
        author: { username: "octocat" },
        reason: "github:opened",
      }, tempDir);

      await publisher!.publishSummary?.("Review summary", [
        { file: "src/app.ts", line: 7, severity: "high", category: "correctness", message: "Issue." },
      ]);

      const body = JSON.parse(calls[0]?.init.body ?? "{}");
      expect(body.body).toContain("AI Code Review Summary");
      expect(body.body).toContain("Reviewers");
      expect(body.body).toContain("@octocat");
      expect(body.body).toContain("CUSTOM PROBLEM src/app.ts:7 :: Issue.");
    } finally {
      vi.unstubAllGlobals();
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("creates a GitHub problem issue publisher from channel config", async () => {
    const calls: { url: string; init: { headers?: Record<string, string>; body?: string; method?: string } }[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: { headers?: Record<string, string>; body?: string; method?: string }) => {
      calls.push({ url, init: init ?? {} });
      if (url.includes("/issues?state=open")) {
        return response([]);
      }
      return response({ id: 600, number: 30, html_url: "https://github.com/my-org/my-repo/issues/30" });
    });

    const originalToken = process.env.GITHUB_TOKEN;
    process.env.GITHUB_TOKEN = "gh-problem-token";
    try {
      const config = makeConfig({
        triggers: [{ name: "github-saas", kind: "github", token_env: "GITHUB_TOKEN" }],
        outputs: {
          template_engine: "handlebars",
          channels: [{
            name: "github-problem-issues",
            kind: "github_problem_issue",
            trigger: "github-saas",
            marker_prefix: "[AICR]",
            marker_label: "aicr-managed",
          }],
        },
        workspaces: {
          cache: { max_total_gb: 50, eviction: "lru", ttl_days: 30 },
          defaults: {},
          instances: {
            "test-workspace": {
              source_repo: { trigger: "github-saas", repo: "my-org/my-repo" },
            },
          },
        },
      } as Partial<AppConfig>);
      const publisher = createOutputPublisherFromConfig(config, "github-problem-issues", undefined, "test-workspace");

      expect(publisher).toBeDefined();
      expect(publisher!.publishesProblems).toBe(false);
      expect(publisher!.publishEmptySummary).toBe(true);
      assertProblemPublisher(publisher);
      assertSummaryPublisher(publisher);

      await publisher.publishProblem({
        file: "src/app.ts",
        line: 7,
        severity: "high",
        category: "correctness",
        message: "Issue.",
      });

      const results = await publisher.publishSummary(
        "Review summary",
        [{ file: "src/app.ts", line: 7, severity: "high", category: "correctness", message: "Issue." }],
        { title: "Focused summary title" },
      );

      expect(Array.isArray(results)).toBe(true);
      const issueCall = calls.find((c) => c.url.endsWith("/repos/my-org/my-repo/issues") && c.init?.method === "POST");
      expect(issueCall).toBeDefined();
      expect(issueCall?.init.headers).toMatchObject({ authorization: "Bearer gh-problem-token" });
      const body = JSON.parse(issueCall?.init.body ?? "{}");
      expect(body.title).toBe("[AICR] [HIGH] src/app.ts:7 · Issue");
      expect(body.title).not.toContain("Focused summary title");
      expect(body.body).toContain("Focused summary title");
      expect(calls[0]?.url).toBe("https://api.github.com/repos/my-org/my-repo/issues?state=open&sort=updated&direction=desc&per_page=30&page=1");
    } finally {
      vi.unstubAllGlobals();
      if (originalToken === undefined) {
        delete process.env.GITHUB_TOKEN;
      } else {
        process.env.GITHUB_TOKEN = originalToken;
      }
    }
  });

  it("passes issue_mode per_problem to GitHub problem issue publishers", async () => {
    const calls: { url: string; init: { headers?: Record<string, string>; body?: string; method?: string } }[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: { headers?: Record<string, string>; body?: string; method?: string }) => {
      calls.push({ url, init: init ?? {} });
      if (url.includes("/issues?state=open")) {
        return response([]);
      }
      return response({ id: 600 + calls.length, number: 30 + calls.length, html_url: `https://github.com/my-org/my-repo/issues/${30 + calls.length}` });
    });

    const originalToken = process.env.GITHUB_TOKEN;
    process.env.GITHUB_TOKEN = "gh-problem-token";
    try {
      const config = makeConfig({
        triggers: [{ name: "github-saas", kind: "github", token_env: "GITHUB_TOKEN" }],
        outputs: {
          template_engine: "handlebars",
          channels: [{
            name: "github-problem-issues",
            kind: "github_problem_issue",
            trigger: "github-saas",
            issue_mode: "per_problem",
            marker_prefix: "[AICR]",
            marker_label: "aicr-managed",
          }],
        },
        workspaces: {
          cache: { max_total_gb: 50, eviction: "lru", ttl_days: 30 },
          defaults: {},
          instances: {
            "test-workspace": {
              source_repo: { trigger: "github-saas", repo: "my-org/my-repo" },
            },
          },
        },
      } as Partial<AppConfig>);
      const publisher = createOutputPublisherFromConfig(config, "github-problem-issues", undefined, "test-workspace");
      assertSummaryPublisher(publisher);

      const results = await publisher.publishSummary(
        "Review summary",
        [
          { file: "src/app.ts", line: 7, severity: "high", category: "correctness", message: "First issue." },
          { file: "src/lib.ts", line: 9, severity: "medium", category: "style", message: "Second issue." },
        ],
      );

      expect(Array.isArray(results)).toBe(true);
      expect(results).toHaveLength(2);
      const issueCalls = calls.filter((c) => c.url.endsWith("/repos/my-org/my-repo/issues") && c.init?.method === "POST");
      expect(issueCalls).toHaveLength(2);
      const bodies = issueCalls.map((call) => JSON.parse(call.init.body ?? "{}"));
      expect(bodies.every((body) => typeof body.title === "string" && !body.body.includes("<!-- aicr:consolidated=true -->"))).toBe(true);
    } finally {
      vi.unstubAllGlobals();
      if (originalToken === undefined) {
        delete process.env.GITHUB_TOKEN;
      } else {
        process.env.GITHUB_TOKEN = originalToken;
      }
    }
  });

  it("creates a GitLab MR publisher with base/head SHAs from the review event", async () => {
    const calls: { url: string; init: { headers?: Record<string, string>; body?: string } }[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: { headers?: Record<string, string>; body?: string }) => {
      calls.push({ url, init: init ?? {} });
      return response({ id: 654 });
    });

    const originalToken = process.env.GITLAB_TOKEN;
    process.env.GITLAB_TOKEN = "gitlab-token";
    try {
      const config = makeConfig({
        triggers: [
          { name: "gitlab-main", kind: "gitlab", base_url: "https://gitlab.example", token_env: "GITLAB_TOKEN" },
        ],
        outputs: {
          template_engine: "handlebars",
          channels: [{ name: "gitlab-mr", kind: "gitlab_mr_review", trigger: "gitlab-main" }],
        },
        workspaces: {
          cache: { max_total_gb: 50, eviction: "lru", ttl_days: 30 },
          defaults: {},
          instances: {
            "test-workspace": {
              source_repo: { trigger: "gitlab-main", repo: "owent/example" },
            },
          },
        },
      } as Partial<AppConfig>);
      const publisher = createOutputPublisherFromConfig(
        config,
        "gitlab-mr",
        9,
        "test-workspace",
        {
          triggerName: "gitlab-main",
          provider: "gitlab",
          workspaceId: "test-workspace",
          targetKind: "pull_request",
          repoRef: "owent/example",
          baseSha: "base-sha",
          headSha: "head-sha",
          author: {},
          reason: "gitlab:merge_request",
        },
      );

      assertProblemPublisher(publisher);
      await publisher.publishProblem({
        file: "src/app.ts",
        line: 7,
        severity: "medium",
        category: "correctness",
        message: "Issue.",
      });

      expect(calls[0]?.url).toBe("https://gitlab.example/api/v4/projects/owent%2Fexample/merge_requests/9/discussions");
      expect(calls[0]?.init.headers).toMatchObject({ "private-token": "gitlab-token" });
      expect(JSON.parse(calls[0]?.init.body ?? "{}").position).toMatchObject({
        base_sha: "base-sha",
        head_sha: "head-sha",
        new_line: 7,
      });
    } finally {
      vi.unstubAllGlobals();
      if (originalToken === undefined) {
        delete process.env.GITLAB_TOKEN;
      } else {
        process.env.GITLAB_TOKEN = originalToken;
      }
    }
  });

  it("creates a Gitea problem issue lifecycle publisher without a pull number", async () => {
    const calls: { url: string; init: { headers?: Record<string, string>; body?: string; method?: string } }[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: { headers?: Record<string, string>; body?: string; method?: string }) => {
      calls.push({ url, init: init ?? {} });
      return calls.length === 1 ? response([]) : response({ id: 88, number: 12 });
    });

    const originalToken = process.env.GITEA_TOKEN;
    process.env.GITEA_TOKEN = "resolver-token";
    try {
      const config = makeConfig({
        outputs: {
          template_engine: "handlebars",
          channels: [
            {
              name: "gitea-problem-issues",
              kind: "gitea_problem_issue",
              trigger: "gitea-internal",
              marker_prefix: "[AICR Managed]",
              marker_label: "aicr-managed",
              resolved_action: "close",
            },
          ],
        },
      } as Partial<AppConfig>);
      const publisher = createOutputPublisherFromConfig(
        config,
        "gitea-problem-issues",
        undefined,
        "test-workspace",
        {
          triggerName: "gitea-internal",
          provider: "gitea",
          workspaceId: "test-workspace",
          targetKind: "push",
          repoRef: "owent/example",
          author: {},
          reason: "gitea:push",
        },
      );

      expect(publisher).toBeDefined();
      expect(publisher?.publishesProblems).toBe(false);
      expect(publisher?.publishEmptySummary).toBe(true);
      assertSummaryPublisher(publisher);
      const results = await publisher.publishSummary(
        "",
        [{ file: "src/app.ts", line: 3, severity: "high", category: "security", message: "Issue." }],
        { title: "Focused summary title" },
      );

      expect(Array.isArray(results)).toBe(true);
      expect(calls[0]?.url).toBe("https://gitea.example.com/api/v1/repos/owent/example/issues?state=open&type=issues&limit=30&page=1");
      expect(calls[1]?.url).toBe("https://gitea.example.com/api/v1/repos/owent/example/issues");
      expect(calls[1]?.init.headers).toMatchObject({ authorization: "token resolver-token" });
      const body = JSON.parse(calls[1]?.init.body ?? "{}");
      expect(body.title).toBe("[AICR Managed] [HIGH] src/app.ts:3 · Issue");
      expect(body.title).not.toContain("Focused summary title");
      expect(body.body).toContain("Focused summary title");
      expect(body.title).not.toContain(" - ");
      expect(body.body).toContain("<!-- aicr:managed=problem-issue -->");
    } finally {
      vi.unstubAllGlobals();
      if (originalToken === undefined) {
        delete process.env.GITEA_TOKEN;
      } else {
        process.env.GITEA_TOKEN = originalToken;
      }
    }
  });

  it("embeds a push-scoped consolidated fingerprint for push-triggered Gitea problem issues", async () => {
    const calls: { url: string; init: { headers?: Record<string, string>; body?: string; method?: string } }[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: { headers?: Record<string, string>; body?: string; method?: string }) => {
      calls.push({ url, init: init ?? {} });
      return calls.length === 1 ? response([]) : response({ id: 88, number: 12 });
    });

    const originalToken = process.env.GITEA_TOKEN;
    process.env.GITEA_TOKEN = "resolver-token";
    try {
      const config = makeConfig({
        outputs: {
          template_engine: "handlebars",
          channels: [
            {
              name: "gitea-problem-issues",
              kind: "gitea_problem_issue",
              trigger: "gitea-internal",
              marker_prefix: "[AICR Managed]",
              marker_label: "aicr-managed",
              resolved_action: "close",
            },
          ],
        },
      } as Partial<AppConfig>);
      const publisher = createOutputPublisherFromConfig(
        config,
        "gitea-problem-issues",
        undefined,
        "test-workspace",
        {
          triggerName: "gitea-internal",
          provider: "gitea",
          workspaceId: "test-workspace",
          targetKind: "push",
          repoRef: "owent/example",
          headSha: "push-head-sha",
          branch: "main",
          author: {},
          reason: "gitea:push",
        },
      );
      assertSummaryPublisher(publisher);

      await publisher.publishSummary(
        "",
        [{ file: "src/app.ts", line: 3, severity: "high", category: "security", message: "Issue." }],
      );

      const createCall = calls.find(
        (c) => c.url === "https://gitea.example.com/api/v1/repos/owent/example/issues" && c.init?.method === "POST",
      );
      expect(createCall).toBeDefined();
      const body = JSON.parse(createCall?.init.body ?? "{}");
      const expectedFingerprint = computeScopeFingerprint("gitea-problem-issues", "owent", "example", {
        targetKind: "push",
        headSha: "push-head-sha",
        branch: "main",
      });
      const repoWideFingerprint = computeScopeFingerprint("gitea-problem-issues", "owent", "example");
      expect(expectedFingerprint).not.toBe(repoWideFingerprint);
      expect(body.body).toContain(`<!-- aicr:scope_fingerprint=${expectedFingerprint} -->`);
      expect(body.body).not.toContain(`<!-- aicr:scope_fingerprint=${repoWideFingerprint} -->`);
    } finally {
      vi.unstubAllGlobals();
      if (originalToken === undefined) {
        delete process.env.GITEA_TOKEN;
      } else {
        process.env.GITEA_TOKEN = originalToken;
      }
    }
  });

  it("embeds a PR-number-scoped consolidated fingerprint stable across commits for GitHub problem issues", async () => {
    const calls: { url: string; init: { headers?: Record<string, string>; body?: string; method?: string } }[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: { headers?: Record<string, string>; body?: string; method?: string }) => {
      calls.push({ url, init: init ?? {} });
      if (url.includes("/issues?state=open")) {
        return response([]);
      }
      return response({ id: 600, number: 30, html_url: "https://github.com/my-org/my-repo/issues/30" });
    });

    const originalToken = process.env.GITHUB_TOKEN;
    process.env.GITHUB_TOKEN = "gh-problem-token";
    try {
      const config = makeConfig({
        triggers: [{ name: "github-saas", kind: "github", token_env: "GITHUB_TOKEN" }],
        outputs: {
          template_engine: "handlebars",
          channels: [
            {
              name: "github-problem-issues",
              kind: "github_problem_issue",
              trigger: "github-saas",
              marker_prefix: "[AICR]",
              marker_label: "aicr-managed",
            },
          ],
        },
        workspaces: {
          cache: { max_total_gb: 50, eviction: "lru", ttl_days: 30 },
          defaults: {},
          instances: {
            "test-workspace": {
              source_repo: { trigger: "github-saas", repo: "my-org/my-repo" },
            },
          },
        },
      } as Partial<AppConfig>);
      const publisher = createOutputPublisherFromConfig(
        config,
        "github-problem-issues",
        7,
        "test-workspace",
        {
          triggerName: "github-saas",
          provider: "github",
          workspaceId: "test-workspace",
          targetKind: "pull_request",
          repoRef: "my-org/my-repo",
          headSha: "commit-sha-1",
          author: {},
          reason: "github:pull_request",
        },
      );
      assertSummaryPublisher(publisher);

      await publisher.publishSummary(
        "",
        [{ file: "src/app.ts", line: 7, severity: "high", category: "correctness", message: "Issue." }],
      );

      const createCall = calls.find(
        (c) => c.url.endsWith("/repos/my-org/my-repo/issues") && c.init?.method === "POST",
      );
      expect(createCall).toBeDefined();
      const body = JSON.parse(createCall?.init.body ?? "{}");
      const expectedFingerprint = computeScopeFingerprint("github-problem-issues", "my-org", "my-repo", {
        targetKind: "pull_request",
        pullNumber: 7,
      });
      // The PR scope must ignore the commit SHA so the same PR reuses one issue across commits.
      expect(expectedFingerprint).toBe(
        computeScopeFingerprint("github-problem-issues", "my-org", "my-repo", {
          targetKind: "pull_request",
          pullNumber: 7,
          headSha: "commit-sha-2",
        }),
      );
      expect(body.body).toContain(`<!-- aicr:scope_fingerprint=${expectedFingerprint} -->`);
    } finally {
      vi.unstubAllGlobals();
      if (originalToken === undefined) {
        delete process.env.GITHUB_TOKEN;
      } else {
        process.env.GITHUB_TOKEN = originalToken;
      }
    }
  });

  it("passes issue_mode per_problem to Gitea problem issue publishers", async () => {
    const calls: { url: string; init: { headers?: Record<string, string>; body?: string; method?: string } }[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: { headers?: Record<string, string>; body?: string; method?: string }) => {
      calls.push({ url, init: init ?? {} });
      if (url.includes("/issues?state=open&type=issues")) {
        return response([]);
      }
      return response({ id: 80 + calls.length, number: 10 + calls.length });
    });

    const originalToken = process.env.GITEA_TOKEN;
    process.env.GITEA_TOKEN = "resolver-token";
    try {
      const config = makeConfig({
        outputs: {
          template_engine: "handlebars",
          channels: [
            {
              name: "gitea-problem-issues",
              kind: "gitea_problem_issue",
              trigger: "gitea-internal",
              issue_mode: "per_problem",
              marker_prefix: "[AICR Managed]",
              marker_label: "aicr-managed",
              resolved_action: "close",
            },
          ],
        },
      } as Partial<AppConfig>);
      const publisher = createOutputPublisherFromConfig(
        config,
        "gitea-problem-issues",
        undefined,
        "test-workspace",
        {
          triggerName: "gitea-internal",
          provider: "gitea",
          workspaceId: "test-workspace",
          targetKind: "push",
          repoRef: "owent/example",
          author: {},
          reason: "gitea:push",
        },
      );
      assertSummaryPublisher(publisher);

      const results = await publisher.publishSummary(
        "Review summary",
        [
          { file: "src/app.ts", line: 3, severity: "high", category: "security", message: "First issue." },
          { file: "src/lib.ts", line: 5, severity: "medium", category: "style", message: "Second issue." },
        ],
      );

      expect(Array.isArray(results)).toBe(true);
      expect(results).toHaveLength(2);
      const issueCalls = calls.filter((c) => c.url === "https://gitea.example.com/api/v1/repos/owent/example/issues" && c.init?.method === "POST");
      expect(issueCalls).toHaveLength(2);
      const bodies = issueCalls.map((call) => JSON.parse(call.init.body ?? "{}"));
      expect(bodies.every((body) => typeof body.title === "string" && !body.body.includes("<!-- aicr:consolidated=true -->"))).toBe(true);
    } finally {
      vi.unstubAllGlobals();
      if (originalToken === undefined) {
        delete process.env.GITEA_TOKEN;
      } else {
        process.env.GITEA_TOKEN = originalToken;
      }
    }
  });

  it("passes workspace managed issue fetch limit overrides to problem issue publishers", async () => {
    const calls: { url: string; init: { headers?: Record<string, string>; body?: string; method?: string } }[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: { headers?: Record<string, string>; body?: string; method?: string }) => {
      calls.push({ url, init: init ?? {} });
      return response([]);
    });

    const base = makeConfig();
    const config = makeConfig({
      triggers: [{ name: "github-saas", kind: "github" }],
      review: {
        ...base.review,
        problem_issue: { max_recent_issues: 50 },
      },
      outputs: {
        template_engine: "handlebars",
        channels: [{ name: "github-problem-issues", kind: "github_problem_issue", trigger: "github-saas" }],
      },
      workspaces: {
        cache: { max_total_gb: 50, eviction: "lru", ttl_days: 30 },
        defaults: {},
        instances: {
          "test-workspace": {
            source_repo: { trigger: "github-saas", repo: "my-org/my-repo" },
            review: { problem_issue: { max_recent_issues: 7 } },
          },
        },
      },
    } as Partial<AppConfig>);

    try {
      const publisher = createOutputPublisherFromConfig(
        config,
        "github-problem-issues",
        undefined,
        "test-workspace",
        {
          triggerName: "github-saas",
          provider: "github",
          workspaceId: "test-workspace",
          targetKind: "push",
          repoRef: "my-org/my-repo",
          author: {},
          reason: "github:push",
        },
      );

      expect(publisher).toBeDefined();
      await publisher?.publishSummary?.("", []);

      expect(calls[0]?.url).toBe("https://api.github.com/repos/my-org/my-repo/issues?state=open&sort=updated&direction=desc&per_page=7&page=1");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  describe.each(["github", "gitea", "forgejo"] as const)("%s managed issue author assignment", (provider) => {
    it.each([
      { name: "linked author", username: "author-login", expected: "author-login", lookups: 0 },
      { name: "email mapping before pusher", mapped: true, expected: "mapped-author", lookups: 0 },
      { name: "commit API before pusher", expected: "api-author", lookups: 1 },
      { name: "scheduled git author has only name and email", scheduled: true, expected: "api-author", lookups: 1 },
      { name: "pusher after unlinked commit", unlinked: true, expected: "pusher", lookups: 1 },
      { name: "blacklist blocks API and pusher", blocked: true, expected: undefined, lookups: 0 },
      { name: "explicit disable", disabled: true, expected: undefined, lookups: 0 },
    ])("$name", async (scenario) => {
      const github = provider === "github";
      const repoPath = github ? "https://api.github.com/repos/org/repo" : "https://git.example/api/v1/repos/org/repo";
      const commitPath = `${repoPath}/${github ? "commits" : "git/commits"}/head`;
      const calls: { url: string; method?: string; body?: string }[] = [];
      vi.stubGlobal("fetch", async (url: string, init?: { method?: string; body?: string }) => {
        calls.push({ url, ...init });
        if (url.includes("/issues?")) return response([]);
        if (url === commitPath) return response({ author: scenario.unlinked ? null : { login: "api-author" } });
        if (url === `${repoPath}/issues` && init?.method === "POST") return response({ id: 1, number: 1 });
        throw new Error(`Unexpected request: ${init?.method} ${url}`);
      });
      try {
        const config = makeConfig({
          triggers: [{ name: "git", kind: provider, base_url: github ? "https://github.com" : "https://git.example" }],
          outputs: {
            template_engine: "handlebars",
            author_resolution: {
              email_mappings: scenario.mapped ? { "author@example.com": "mapped-author" } : {},
              email_blacklist: scenario.blocked ? ["author@example.com"] : [],
            },
            channels: [{ name: "issues", kind: github ? "github_problem_issue" : "gitea_problem_issue", trigger: "git",
              ...(scenario.disabled ? { assign_committer: false } : {}) }],
          },
        } as Partial<AppConfig>);
        const event = await translateWebhookToReviewEvent(provider, "push", {
          before: "base", after: "head", repository: { full_name: "org/repo" },
          pusher: { login: "pusher" },
          head_commit: { author: { name: "Git Author", email: "Author@Example.com", ...(scenario.username ? { username: scenario.username } : {}) } },
        }, { triggerName: "git", workspaceId: "test-workspace" });
        expect(event).not.toBeNull();
        const reviewEvent = scenario.scheduled
          ? { ...event!, targetKind: "commit" as const, author: { displayName: "Git Author", email: "author@example.com" } }
          : event!;
        const publisher = createOutputPublisherFromConfig(config, "issues", undefined, "test-workspace", reviewEvent);
        expect(publisher).toBeDefined();
        await publisher!.publishSummary?.("Review summary", [
          { file: "src/app.ts", line: 7, severity: "high", category: "correctness", message: "Issue." },
        ]);
        const posts = calls.filter((call) => call.method === "POST");
        expect(posts).toHaveLength(1);
        expect(JSON.parse(posts[0]!.body!).assignees).toEqual(scenario.expected ? [scenario.expected] : undefined);
        expect(calls.filter((call) => call.url.includes("/commits/"))).toHaveLength(scenario.lookups);
        if (scenario.lookups) expect(calls.some((call) => call.url === commitPath)).toBe(true);
      } finally {
        vi.unstubAllGlobals();
      }
    });
  });

  it("passes configured Feishu author mappings as mention text", async () => {
    const calls: { url: string; init: { body?: string } }[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: { body?: string }) => {
      calls.push({ url, init: init ?? {} });
      return response({ code: 0 });
    });

    const originalWebhook = process.env.FEISHU_WEBHOOK;
    process.env.FEISHU_WEBHOOK = "https://open.feishu.cn/hook/test";
    try {
      const config = makeConfig({
        outputs: {
          template_engine: "handlebars",
          author_resolution: {
            email_mappings: { "dev@example.com": "ou_dev" },
            email_blacklist: [],
          },
          channels: [
            {
              name: "feishu-team",
              kind: "feishu_bot",
              webhook_url_env: "FEISHU_WEBHOOK",
              mention_author: true,
            },
          ],
        },
      } as Partial<AppConfig>);
      const publisher = createOutputPublisherFromConfig(
        config,
        "feishu-team",
        undefined,
        "test-workspace",
        {
          triggerName: "gitea-internal",
          provider: "gitea",
          workspaceId: "test-workspace",
          targetKind: "pull_request",
          repoRef: "owent/example",
          author: { email: "dev@example.com" },
          reason: "gitea:opened",
        },
      );

      await publisher?.publishSummary?.("Review summary", []);

      const body = JSON.parse(calls[0]?.init.body ?? "{}");
      const card = body.card as { schema?: string; body?: { elements: Array<{ content?: string }> } };
      expect(card.schema).toBe("2.0");
      const elements = card.body?.elements ?? [];
      expect(elements.some((element) => element.content?.includes('<at user_id="ou_dev"></at>'))).toBe(true);
    } finally {
      vi.unstubAllGlobals();
      if (originalWebhook === undefined) {
        delete process.env.FEISHU_WEBHOOK;
      } else {
        process.env.FEISHU_WEBHOOK = originalWebhook;
      }
    }
  });

  it("honors Feishu mention_fallback all and mention_author false", async () => {
    const calls: { init: { body?: string } }[] = [];
    vi.stubGlobal("fetch", async (_url: string, init?: { body?: string }) => {
      calls.push({ init: init ?? {} });
      return response({ code: 0 });
    });

    const originalWebhook = process.env.FEISHU_WEBHOOK;
    process.env.FEISHU_WEBHOOK = "https://open.feishu.cn/hook/test";
    try {
      const baseConfig = makeConfig({
        outputs: {
          template_engine: "handlebars",
          channels: [
            {
              name: "feishu-team",
              kind: "feishu_bot",
              webhook_url_env: "FEISHU_WEBHOOK",
              mention_author: true,
              mention_fallback: "all",
            },
          ],
        },
      } as Partial<AppConfig>);
      const reviewEvent = {
        triggerName: "gitea-internal",
        provider: "gitea" as const,
        workspaceId: "test-workspace",
        targetKind: "pull_request" as const,
        repoRef: "owent/example",
        author: { email: "unknown@example.com" },
        reason: "gitea:opened",
      };

      await createOutputPublisherFromConfig(
        baseConfig,
        "feishu-team",
        undefined,
        "test-workspace",
        reviewEvent,
      )?.publishSummary?.("Review summary", []);
      const fallbackBody = JSON.parse(calls[0]?.init.body ?? "{}");
      const fallbackCard = fallbackBody.card as { body?: { elements: Array<{ content?: string }> } };
      const fallbackElements = fallbackCard.body?.elements ?? [];
      expect(fallbackElements.some((element) => element.content?.includes('<at user_id="all"></at>'))).toBe(true);

      const noMentionConfig = makeConfig({
        outputs: {
          template_engine: "handlebars",
          channels: [
            {
              name: "feishu-team",
              kind: "feishu_bot",
              webhook_url_env: "FEISHU_WEBHOOK",
              mention_author: false,
              mention_fallback: "all",
            },
          ],
        },
      } as Partial<AppConfig>);
      await createOutputPublisherFromConfig(
        noMentionConfig,
        "feishu-team",
        undefined,
        "test-workspace",
        reviewEvent,
      )?.publishSummary?.("Review summary", []);
      const disabledBody = JSON.parse(calls[1]?.init.body ?? "{}");
      const disabledCard = disabledBody.card as { body?: { elements: Array<{ content?: string }> } };
      const disabledElements = disabledCard.body?.elements ?? [];
      expect(disabledElements.some((element) => element.content?.includes("<at"))).toBe(false);
    } finally {
      vi.unstubAllGlobals();
      if (originalWebhook === undefined) {
        delete process.env.FEISHU_WEBHOOK;
      } else {
        process.env.FEISHU_WEBHOOK = originalWebhook;
      }
    }
  });

  it("controls the linked-issue card content via issue_link_card", async () => {
    const calls: { init: { body?: string } }[] = [];
    vi.stubGlobal("fetch", async (_url: string, init?: { body?: string }) => {
      calls.push({ init: init ?? {} });
      return response({ code: 0 });
    });

    const originalWebhook = process.env.FEISHU_WEBHOOK;
    process.env.FEISHU_WEBHOOK = "https://open.feishu.cn/hook/test";
    try {
      const makePublisher = (channel: Record<string, unknown>) => createOutputPublisherFromConfig(
        makeConfig({
          outputs: {
            template_engine: "handlebars",
            channels: [
              { name: "feishu-team", kind: "feishu_bot", webhook_url_env: "FEISHU_WEBHOOK", ...channel },
            ],
          },
        } as Partial<AppConfig>),
        "feishu-team",
        undefined,
        "test-workspace",
        {
          triggerName: "gitea-internal",
          provider: "gitea",
          workspaceId: "test-workspace",
          targetKind: "pull_request",
          repoRef: "owent/example",
          author: {},
          reason: "gitea:opened",
        },
      );
      const problems = [{ file: "a.ts", line: 1, severity: "high" as const, category: "bug", message: "full-message-one" }];
      const publishOptions = { summaryIssueUrl: "https://github.com/o/r/issues/42" };
      const markdownAt = (index: number): string => {
        const body = JSON.parse(calls[index]?.init.body ?? "{}");
        const card = body.card as { body?: { elements: Array<{ content?: string }> } };
        return card.body?.elements[0]?.content ?? "";
      };

      // default: count and link without per-problem titles or bodies
      await makePublisher({})?.publishSummary?.("Review summary", problems, publishOptions);
      expect(markdownAt(0)).toContain("Problems (1)");
      expect(markdownAt(0)).not.toContain("a.ts:1");
      expect(markdownAt(0)).toContain("Full details: [View full report](https://github.com/o/r/issues/42)");
      expect(markdownAt(0)).not.toContain("full-message-one");

      // titles: per-problem titles without full bodies
      await makePublisher({ issue_link_card: "titles" })?.publishSummary?.("Review summary", problems, publishOptions);
      expect(markdownAt(1)).toContain("[HIGH] bug — a.ts:1");
      expect(markdownAt(1)).not.toContain("full-message-one");

      // full: complete problem sections plus the link
      await makePublisher({ issue_link_card: "full" })?.publishSummary?.("Review summary", problems, publishOptions);
      expect(markdownAt(2)).toContain("[HIGH] bug");
      expect(markdownAt(2)).toContain("full-message-one");
    } finally {
      vi.unstubAllGlobals();
      if (originalWebhook === undefined) {
        delete process.env.FEISHU_WEBHOOK;
      } else {
        process.env.FEISHU_WEBHOOK = originalWebhook;
      }
    }
  });
});

describe("createOutputPublisherResolverFromConfig", () => {
  it("creates a publisher from pull request payload and workspace route", async () => {
    const calls: { url: string; init: { headers?: Record<string, string>; body?: string } }[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: { headers?: Record<string, string>; body?: string }) => {
      calls.push({ url, init: init ?? {} });
      return response({ id: 654 });
    });

    const originalToken = process.env.GITEA_TOKEN;
    process.env.GITEA_TOKEN = "resolver-token";
    try {
      const config = makeConfig({
        outputs: {
          template_engine: "handlebars",
          channels: [
            { name: "gitea-pr", kind: "gitea_pr_review", trigger: "gitea-internal", review_update_strategy: "always_new" },
          ],
        },
        workspaces: {
          cache: { max_total_gb: 50, eviction: "lru", ttl_days: 30 },
          defaults: {},
          instances: {
            "test-workspace": {
              source_repo: { trigger: "gitea-internal", repo: "owent/example" },
              outputs: {
                line_comments: ["gitea-pr"],
                summary: ["gitea-pr"],
              },
            },
          },
        },
      } as Partial<AppConfig>);
      const resolver = createOutputPublisherResolverFromConfig(config);
      const publisher = await resolver({
        reviewEvent: {
          triggerName: "gitea-internal",
          provider: "gitea",
          workspaceId: "test-workspace",
          targetKind: "pull_request",
          repoRef: "owent/example",
          author: {},
          reason: "gitea:opened",
        },
        payload: { pull_request: { number: 77 } },
        provider: "gitea",
        eventName: "pull_request",
      });

      assertSummaryPublisher(publisher);
      await publisher.publishSummary("Review summary", [
        { file: "src/app.ts", line: 3, severity: "medium", category: "correctness", message: "Issue." },
      ]);

      expect(calls[0]?.url).toBe("https://gitea.example.com/api/v1/repos/owent/example/pulls/77/reviews");
      expect(calls[0]?.init.headers).toMatchObject({ authorization: "token resolver-token" });
    } finally {
      vi.unstubAllGlobals();
      if (originalToken === undefined) {
        delete process.env.GITEA_TOKEN;
      } else {
        process.env.GITEA_TOKEN = originalToken;
      }
    }
  });

  it("resolves a GitHub App installation token and passes it to the PR review dispatcher", async () => {
    const { privateKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });

    const appServiceCalls: string[] = [];
    const appService = new GithubAppTokenService({
      appId: "123456",
      privateKey: privateKey.toString(),
      fetchImpl: (async (url: string | URL) => {
        const urlStr = typeof url === "string" ? url : url.toString();
        appServiceCalls.push(urlStr);
        if (urlStr.includes("/repos/owent/example/installation")) {
          return response({ id: 424242 });
        }
        if (urlStr.includes("/app/installations/424242/access_tokens")) {
          return response({
            token: "ghs_APPWIRINGTOKEN",
            expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
          });
        }
        return response({}, 404);
      }) as typeof fetch,
    });

    const dispatcherCalls: { url: string; init: { headers?: Record<string, string> } }[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: { headers?: Record<string, string> }) => {
      dispatcherCalls.push({ url, init: init ?? {} });
      return response({ id: 987 });
    });

    try {
      const config = makeConfig({
        triggers: [
          {
            name: "github-app",
            kind: "github",
            base_url: "https://github.com",
            app: { app_id: "123456", private_key_env: "APP_KEY" },
          },
        ],
        outputs: {
          template_engine: "handlebars",
          channels: [
            { name: "github-pr", kind: "github_pr_review", trigger: "github-app", review_update_strategy: "always_new" },
          ],
        },
        workspaces: {
          cache: { max_total_gb: 50, eviction: "lru", ttl_days: 30 },
          defaults: {},
          instances: {
            "test-workspace": {
              source_repo: { trigger: "github-app", repo: "owent/example" },
              outputs: {
                line_comments: ["github-pr"],
                summary: ["github-pr"],
              },
            },
          },
        },
      } as Partial<AppConfig>);

      const resolver = createOutputPublisherResolverFromConfig(config, {
        appTokenServices: new Map([["github-app", appService]]),
      });
      const publisher = await resolver({
        reviewEvent: {
          triggerName: "github-app",
          provider: "github",
          workspaceId: "test-workspace",
          targetKind: "pull_request",
          repoRef: "owent/example",
          author: {},
          reason: "github:opened",
        },
        payload: { pull_request: { number: 55 } },
        provider: "github",
        eventName: "pull_request",
      });

      assertSummaryPublisher(publisher);
      await publisher.publishSummary("Review summary", [
        { file: "src/app.ts", line: 7, severity: "high", category: "correctness", message: "Issue." },
      ]);

      // The App token service resolved the installation id then minted a token.
      expect(appServiceCalls.some((url) => url.includes("/repos/owent/example/installation"))).toBe(true);
      expect(appServiceCalls.some((url) => url.includes("/app/installations/424242/access_tokens"))).toBe(true);
      // The PR review dispatcher used the App-resolved installation token, not a PAT.
      expect(dispatcherCalls[0]?.url).toBe("https://api.github.com/repos/owent/example/pulls/55/reviews");
      expect(dispatcherCalls[0]?.init.headers).toMatchObject({ authorization: "Bearer ghs_APPWIRINGTOKEN" });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("routes line comments and summaries to separate configured channels", async () => {
    const calls: { url: string; init: { body?: string } }[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: { body?: string }) => {
      calls.push({ url, init: init ?? {} });
      return response({ id: calls.length, code: 0 });
    });

    const originalGiteaToken = process.env.GITEA_TOKEN;
    const originalFeishuWebhook = process.env.FEISHU_WEBHOOK;
    process.env.GITEA_TOKEN = "resolver-token";
    process.env.FEISHU_WEBHOOK = "https://open.feishu.cn/hook/test";
    try {
      const config = makeConfig({
        outputs: {
          template_engine: "handlebars",
          channels: [
            { name: "gitea-pr", kind: "gitea_pr_review", trigger: "gitea-internal", review_update_strategy: "always_new" },
            { name: "feishu-team", kind: "feishu_bot", webhook_url_env: "FEISHU_WEBHOOK" },
          ],
          routes: {
            default: {
              line_comments: ["gitea-pr"],
              summary: ["feishu-team"],
            },
            rules: [],
          },
        },
        workspaces: {
          cache: { max_total_gb: 50, eviction: "lru", ttl_days: 30 },
          defaults: {},
          instances: {
            "test-workspace": {
              source_repo: { trigger: "gitea-internal", repo: "owent/example" },
            },
          },
        },
      } as Partial<AppConfig>);
      const publisher = await createOutputPublisherResolverFromConfig(config)({
        reviewEvent: {
          triggerName: "gitea-internal",
          provider: "gitea",
          workspaceId: "test-workspace",
          targetKind: "pull_request",
          repoRef: "owent/example",
          author: {},
          reason: "gitea:opened",
        },
        payload: { pull_request: { number: 77 } },
        provider: "gitea",
        eventName: "pull_request",
      });

      assertProblemPublisher(publisher);
      await publisher.publishProblem({
        file: "src/app.ts",
        line: 3,
        severity: "medium",
        category: "correctness",
        message: "Issue.",
      });
      await publisher?.publishSummary?.("Summary.", [
        { file: "src/app.ts", line: 3, severity: "medium", category: "correctness", message: "Issue." },
      ]);

      expect(calls.map((call) => call.url)).toEqual([
        "https://gitea.example.com/api/v1/repos/owent/example/pulls/77/reviews",
        "https://open.feishu.cn/hook/test",
      ]);
      const reviewBody = JSON.parse(calls[0]?.init.body ?? "{}");
      expect(reviewBody.comments).toBeUndefined();
      expect(reviewBody.body).toContain("src/app.ts:3");
    } finally {
      vi.unstubAllGlobals();
      if (originalGiteaToken === undefined) {
        delete process.env.GITEA_TOKEN;
      } else {
        process.env.GITEA_TOKEN = originalGiteaToken;
      }
      if (originalFeishuWebhook === undefined) {
        delete process.env.FEISHU_WEBHOOK;
      } else {
        process.env.FEISHU_WEBHOOK = originalFeishuWebhook;
      }
    }
  });

  it("flushes line-comment PR review channels even when no summary route is configured", async () => {
    const calls: { url: string; init: { body?: string } }[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: { body?: string }) => {
      calls.push({ url, init: init ?? {} });
      return response({ id: 777 });
    });

    const originalGiteaToken = process.env.GITEA_TOKEN;
    process.env.GITEA_TOKEN = "resolver-token";
    try {
      const config = makeConfig({
        outputs: {
          template_engine: "handlebars",
          channels: [
            { name: "gitea-pr", kind: "gitea_pr_review", trigger: "gitea-internal", review_update_strategy: "always_new" },
          ],
          routes: {
            default: {
              line_comments: ["gitea-pr"],
            },
            rules: [],
          },
        },
        workspaces: {
          cache: { max_total_gb: 50, eviction: "lru", ttl_days: 30 },
          defaults: {},
          instances: {
            "test-workspace": {
              source_repo: { trigger: "gitea-internal", repo: "owent/example" },
            },
          },
        },
      } as Partial<AppConfig>);
      const publisher = await createOutputPublisherResolverFromConfig(config)({
        reviewEvent: {
          triggerName: "gitea-internal",
          provider: "gitea",
          workspaceId: "test-workspace",
          targetKind: "pull_request",
          repoRef: "owent/example",
          author: {},
          reason: "gitea:opened",
        },
        payload: { pull_request: { number: 77 } },
        provider: "gitea",
        eventName: "pull_request",
      });

      assertProblemPublisher(publisher);
      assertSummaryPublisher(publisher);
      await publisher.publishProblem({
        file: "src/app.ts",
        line: 3,
        severity: "medium",
        category: "correctness",
        message: "Issue.",
      });
      const result = await publisher.publishSummary("", [
        { file: "src/app.ts", line: 3, severity: "medium", category: "correctness", message: "Issue." },
      ]);

      expect(calls.map((call) => call.url)).toEqual([
        "https://gitea.example.com/api/v1/repos/owent/example/pulls/77/reviews",
      ]);
      const firstResult = Array.isArray(result) ? result[0] : result;
      expect(firstResult?.status).toBe("published");
      const reviewBody = JSON.parse(calls[0]?.init.body ?? "{}");
      expect(reviewBody.comments).toBeUndefined();
      expect(reviewBody.body).toContain("src/app.ts:3");
    } finally {
      vi.unstubAllGlobals();
      if (originalGiteaToken === undefined) {
        delete process.env.GITEA_TOKEN;
      } else {
        process.env.GITEA_TOKEN = originalGiteaToken;
      }
    }
  });

  it("isolates a failing summary channel and continues publishing later channels", async () => {
    const calls: { url: string; init: { body?: string; method?: string } }[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: { body?: string; method?: string }) => {
      calls.push({ url, init: init ?? {} });
      if (url.startsWith("https://api.github.com/")) {
        return response({ message: "Resource not accessible by integration" }, 403);
      }
      return response({ code: 0 });
    });

    const originalGithubToken = process.env.GITHUB_TOKEN;
    const originalFeishuWebhook = process.env.FEISHU_WEBHOOK;
    process.env.GITHUB_TOKEN = "github-token-without-issues-write";
    process.env.FEISHU_WEBHOOK = "https://open.feishu.cn/hook/success";
    try {
      const config = makeConfig({
        triggers: [{ name: "github-saas", kind: "github", token_env: "GITHUB_TOKEN" }],
        outputs: {
          template_engine: "handlebars",
          channels: [
            { name: "github-problem-issues", kind: "github_problem_issue", trigger: "github-saas" },
            { name: "feishu-team", kind: "feishu_bot", webhook_url_env: "FEISHU_WEBHOOK" },
          ],
          routes: {
            default: {},
            rules: [
              { match: { trigger: "github-saas", target_kind: "push" }, summary: ["github-problem-issues", "feishu-team"] },
            ],
          },
        },
        workspaces: {
          cache: { max_total_gb: 50, eviction: "lru", ttl_days: 30 },
          defaults: {},
          instances: {
            "test-workspace": {
              source_repo: { trigger: "github-saas", repo: "my-org/my-repo" },
            },
          },
        },
      } as Partial<AppConfig>);
      const publisher = await createOutputPublisherResolverFromConfig(config)({
        reviewEvent: {
          triggerName: "github-saas",
          provider: "github",
          workspaceId: "test-workspace",
          targetKind: "push",
          repoRef: "my-org/my-repo",
          headSha: "abcdef1234567890",
          author: {},
          reason: "github:push",
        },
        payload: {},
        provider: "github",
        eventName: "push",
      });

      expect(publisher).toBeDefined();
      const results = await publisher?.publishSummary?.("Review summary", [
        { file: "src/app.ts", line: 1, severity: "high", category: "correctness", message: "Issue." },
      ]);

      expect(results).toHaveLength(2);
      expect(results?.[0]).toMatchObject({
        channel: "github-problem-issues",
        status: "failed",
        raw: {
          action: "dispatch_failed",
          phase: "summary",
          status: 403,
          github: { operation: "lookup", reason: "permission" },
        },
      });
      expect(String((results?.[0]?.raw as { hint?: unknown } | undefined)?.hint)).toContain("webhook event subscriptions");
      expect(results?.[1]).toMatchObject({ channel: "feishu-team", status: "published" });
      expect(calls.map((call) => call.url)).toEqual([
        "https://api.github.com/repos/my-org/my-repo/issues?state=open&sort=updated&direction=desc&per_page=30&page=1",
        "https://open.feishu.cn/hook/success",
      ]);
    } finally {
      vi.unstubAllGlobals();
      if (originalGithubToken === undefined) {
        delete process.env.GITHUB_TOKEN;
      } else {
        process.env.GITHUB_TOKEN = originalGithubToken;
      }
      if (originalFeishuWebhook === undefined) {
        delete process.env.FEISHU_WEBHOOK;
      } else {
        process.env.FEISHU_WEBHOOK = originalFeishuWebhook;
      }
    }
  });

  it("does not reconcile managed problem issues for trigger error reports", async () => {
    const calls: { url: string; init: { body?: string; method?: string } }[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: { body?: string; method?: string }) => {
      calls.push({ url, init: init ?? {} });
      return response(url.includes("/issues?") ? [] : { id: 1, number: 1 });
    });

    const originalGithubToken = process.env.GITHUB_TOKEN;
    process.env.GITHUB_TOKEN = "resolver-token";
    try {
      const config = makeConfig({
        triggers: [{ name: "github-saas", kind: "github", token_env: "GITHUB_TOKEN" }],
        outputs: {
          template_engine: "handlebars",
          channels: [
            { name: "github-problem-issues", kind: "github_problem_issue", trigger: "github-saas" },
          ],
          routes: {
            default: {},
            rules: [
              { match: { trigger: "github-saas", target_kind: "push" }, summary: ["github-problem-issues"] },
            ],
          },
        },
        workspaces: {
          cache: { max_total_gb: 50, eviction: "lru", ttl_days: 30 },
          defaults: {},
          instances: {
            "test-workspace": {
              source_repo: { trigger: "github-saas", repo: "my-org/my-repo" },
            },
          },
        },
      } as Partial<AppConfig>);
      const publisher = await createOutputPublisherResolverFromConfig(config)({
        reviewEvent: {
          triggerName: "github-saas",
          provider: "github",
          workspaceId: "test-workspace",
          targetKind: "push",
          repoRef: "my-org/my-repo",
          headSha: "abcdef1234567890",
          author: {},
          reason: "github:push",
        },
        payload: {},
        provider: "github",
        eventName: "push",
      });

      expect(publisher).toBeDefined();
      const errorResults = await publisher?.publishSummary?.(
        "## AICodeReviewer trigger processing failed",
        [],
        { bypassNoProblemsPolicy: true, skipReconcile: true },
      );
      expect(errorResults).toEqual([]);
      expect(calls.filter((call) => call.url.startsWith("https://api.github.com/"))).toEqual([]);

      await publisher?.publishSummary?.("", [], { bypassNoProblemsPolicy: true });
      expect(calls.some((call) => call.url.startsWith("https://api.github.com/"))).toBe(true);
    } finally {
      vi.unstubAllGlobals();
      if (originalGithubToken === undefined) {
        delete process.env.GITHUB_TOKEN;
      } else {
        process.env.GITHUB_TOKEN = originalGithubToken;
      }
    }
  });

  it("resolves a problem issue lifecycle channel for push events", async () => {
    const calls: { url: string; init: { body?: string; method?: string } }[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: { body?: string; method?: string }) => {
      calls.push({ url, init: init ?? {} });
      return calls.length === 1 ? response([]) : response({ id: 100, number: 20 });
    });

    const originalToken = process.env.GITEA_TOKEN;
    process.env.GITEA_TOKEN = "resolver-token";
    try {
      const config = makeConfig({
        outputs: {
          template_engine: "handlebars",
          channels: [
            { name: "gitea-problem-issues", kind: "gitea_problem_issue", trigger: "gitea-internal" },
          ],
          routes: {
            default: {},
            rules: [
              { match: { target_kind: "push" }, summary: ["gitea-problem-issues"] },
            ],
          },
        },
      } as Partial<AppConfig>);
      const publisher = await createOutputPublisherResolverFromConfig(config)({
        reviewEvent: {
          triggerName: "gitea-internal",
          provider: "gitea",
          workspaceId: "test-workspace",
          targetKind: "push",
          repoRef: "owent/example",
          author: {},
          reason: "gitea:push",
        },
        payload: {},
        provider: "gitea",
        eventName: "push",
      });

      expect(publisher).toBeDefined();
      await publisher?.publishSummary?.("", [
        { file: "src/app.ts", line: 1, severity: "medium", category: "correctness", message: "Issue." },
      ]);

      expect(calls[1]?.url).toBe("https://gitea.example.com/api/v1/repos/owent/example/issues");
    } finally {
      vi.unstubAllGlobals();
      if (originalToken === undefined) {
        delete process.env.GITEA_TOKEN;
      } else {
        process.env.GITEA_TOKEN = originalToken;
      }
    }
  });

  it("prefers route rules over workspace outputs for push events", async () => {
    const calls: { url: string; init: { body?: string; method?: string } }[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: { body?: string; method?: string }) => {
      calls.push({ url, init: init ?? {} });
      return calls.length === 1 ? response([]) : response({ id: 100, number: 20 });
    });

    const originalToken = process.env.GITEA_TOKEN;
    process.env.GITEA_TOKEN = "resolver-token";
    try {
      const config = makeConfig({
        outputs: {
          template_engine: "handlebars",
          channels: [
            { name: "gitea-pr", kind: "gitea_pr_review", trigger: "gitea-internal" },
            { name: "gitea-problem-issues", kind: "gitea_problem_issue", trigger: "gitea-internal" },
          ],
          routes: {
            default: {},
            rules: [
              { match: { target_kind: "push" }, summary: ["gitea-problem-issues"] },
            ],
          },
        },
        workspaces: {
          cache: { max_total_gb: 50, eviction: "lru", ttl_days: 30 },
          defaults: {},
          instances: {
            "test-workspace": {
              source_repo: { trigger: "gitea-internal", repo: "owent/example" },
              outputs: {
                line_comments: ["gitea-pr"],
                summary: ["gitea-pr"],
              },
            },
          },
        },
      } as Partial<AppConfig>);
      const publisher = await createOutputPublisherResolverFromConfig(config)({
        reviewEvent: {
          triggerName: "gitea-internal",
          provider: "gitea",
          workspaceId: "test-workspace",
          targetKind: "push",
          repoRef: "owent/example",
          author: {},
          reason: "gitea:push",
        },
        payload: {},
        provider: "gitea",
        eventName: "push",
      });

      expect(publisher).toBeDefined();
      await publisher?.publishSummary?.("", [
        { file: "src/app.ts", line: 1, severity: "medium", category: "correctness", message: "Issue." },
      ]);

      expect(calls[1]?.url).toBe("https://gitea.example.com/api/v1/repos/owent/example/issues");
    } finally {
      vi.unstubAllGlobals();
      if (originalToken === undefined) {
        delete process.env.GITEA_TOKEN;
      } else {
        process.env.GITEA_TOKEN = originalToken;
      }
    }
  });

  it("filters zero-problem summaries per channel no_problems policy", async () => {
    const calls: { url: string; init: { body?: string } }[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: { body?: string }) => {
      calls.push({ url, init: init ?? {} });
      return response({ code: 0 });
    });

    const originalSuppressWebhook = process.env.FEISHU_SUPPRESS_WEBHOOK;
    const originalPublishWebhook = process.env.FEISHU_PUBLISH_WEBHOOK;
    process.env.FEISHU_SUPPRESS_WEBHOOK = "https://open.feishu.cn/hook/suppress";
    process.env.FEISHU_PUBLISH_WEBHOOK = "https://open.feishu.cn/hook/publish";
    try {
      const config = makeConfig({
        outputs: {
          template_engine: "handlebars",
          no_problems: { action: "suppress" },
          channels: [
            {
              name: "feishu-suppress",
              kind: "feishu_bot",
              webhook_url_env: "FEISHU_SUPPRESS_WEBHOOK",
            },
            {
              name: "feishu-publish",
              kind: "feishu_bot",
              webhook_url_env: "FEISHU_PUBLISH_WEBHOOK",
            },
          ],
          routes: {
            default: { summary: ["feishu-suppress", "feishu-publish"] },
            rules: [],
          },
        },
        workspaces: {
          cache: { max_total_gb: 50, eviction: "lru", ttl_days: 30 },
          defaults: {},
          instances: {
            "test-workspace": {
              source_repo: { trigger: "gitea-internal", repo: "owent/example" },
              outputs: {
                channel_overrides: {
                  "feishu-publish": { no_problems: { action: "publish" } },
                },
              },
            },
          },
        },
      } as Partial<AppConfig>);
      const publisher = await createOutputPublisherResolverFromConfig(config)({
        reviewEvent: {
          triggerName: "gitea-internal",
          provider: "gitea",
          workspaceId: "test-workspace",
          targetKind: "push",
          repoRef: "owent/example",
          headSha: "abcdef1234567890",
          author: {},
          reason: "gitea:push",
        },
        payload: {},
        provider: "gitea",
        eventName: "push",
      });

      expect(publisher).toBeDefined();
      expect(publisher?.noProblemsAction).toBe("publish");
      const results = await publisher?.publishSummary?.("No actionable problems.", []);

      expect(Array.isArray(results)).toBe(true);
      expect(results).toHaveLength(1);
      expect(calls.map((call) => call.url)).toEqual([
        "https://open.feishu.cn/hook/publish",
      ]);
      expect(calls[0]?.init.body).toContain("No actionable problems.");
      expect(calls[0]?.init.body).toContain("Commit abcdef123456");
    } finally {
      vi.unstubAllGlobals();
      if (originalSuppressWebhook === undefined) {
        delete process.env.FEISHU_SUPPRESS_WEBHOOK;
      } else {
        process.env.FEISHU_SUPPRESS_WEBHOOK = originalSuppressWebhook;
      }
      if (originalPublishWebhook === undefined) {
        delete process.env.FEISHU_PUBLISH_WEBHOOK;
      } else {
        process.env.FEISHU_PUBLISH_WEBHOOK = originalPublishWebhook;
      }
    }
  });

  it("reconciles managed problem issues on zero-problem summaries despite no_problems suppress", async () => {
    const calls: { url: string; init: { body?: string; method?: string } }[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: { body?: string; method?: string }) => {
      calls.push({ url, init: init ?? {} });
      return response(url.includes("/issues?") ? [] : { id: 1, number: 1 });
    });

    const originalGithubToken = process.env.GITHUB_TOKEN;
    const originalFeishuWebhook = process.env.FEISHU_SUPPRESS_WEBHOOK;
    process.env.GITHUB_TOKEN = "resolver-token";
    process.env.FEISHU_SUPPRESS_WEBHOOK = "https://open.feishu.cn/hook/suppress";
    try {
      const config = makeConfig({
        triggers: [{ name: "github-saas", kind: "github", token_env: "GITHUB_TOKEN" }],
        outputs: {
          template_engine: "handlebars",
          no_problems: { action: "suppress" },
          channels: [
            {
              name: "github-problem-issues",
              kind: "github_problem_issue",
              trigger: "github-saas",
              no_problems: { action: "suppress" },
            },
            {
              name: "feishu-suppress",
              kind: "feishu_bot",
              webhook_url_env: "FEISHU_SUPPRESS_WEBHOOK",
            },
          ],
          routes: {
            default: {},
            rules: [
              { match: { trigger: "github-saas", target_kind: "push" }, summary: ["github-problem-issues", "feishu-suppress"] },
            ],
          },
        },
        workspaces: {
          cache: { max_total_gb: 50, eviction: "lru", ttl_days: 30 },
          defaults: {},
          instances: {
            "test-workspace": {
              source_repo: { trigger: "github-saas", repo: "my-org/my-repo" },
            },
          },
        },
      } as Partial<AppConfig>);
      const publisher = await createOutputPublisherResolverFromConfig(config)({
        reviewEvent: {
          triggerName: "github-saas",
          provider: "github",
          workspaceId: "test-workspace",
          targetKind: "push",
          repoRef: "my-org/my-repo",
          headSha: "abcdef1234567890",
          author: {},
          reason: "github:push",
        },
        payload: {},
        provider: "github",
        eventName: "push",
      });

      expect(publisher).toBeDefined();
      expect(publisher?.reconcilesManagedIssues).toBe(true);
      await publisher?.publishSummary?.("", []);

      expect(calls.some((call) => call.url.startsWith("https://api.github.com/repos/my-org/my-repo/issues?"))).toBe(true);
      expect(calls.some((call) => call.url.includes("open.feishu.cn"))).toBe(false);
    } finally {
      vi.unstubAllGlobals();
      if (originalGithubToken === undefined) {
        delete process.env.GITHUB_TOKEN;
      } else {
        process.env.GITHUB_TOKEN = originalGithubToken;
      }
      if (originalFeishuWebhook === undefined) {
        delete process.env.FEISHU_SUPPRESS_WEBHOOK;
      } else {
        process.env.FEISHU_SUPPRESS_WEBHOOK = originalFeishuWebhook;
      }
    }
  });

  it("publishes trigger error reports even when no_problems is suppressed", async () => {
    const calls: { url: string; init: { body?: string } }[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: { body?: string }) => {
      calls.push({ url, init: init ?? {} });
      return response({ code: 0 });
    });

    const originalSuppressWebhook = process.env.FEISHU_SUPPRESS_WEBHOOK;
    const originalPublishWebhook = process.env.FEISHU_PUBLISH_WEBHOOK;
    process.env.FEISHU_SUPPRESS_WEBHOOK = "https://open.feishu.cn/hook/suppress";
    process.env.FEISHU_PUBLISH_WEBHOOK = "https://open.feishu.cn/hook/publish";
    try {
      const config = makeConfig({
        outputs: {
          template_engine: "handlebars",
          no_problems: { action: "suppress" },
          channels: [
            {
              name: "feishu-suppress",
              kind: "feishu_bot",
              webhook_url_env: "FEISHU_SUPPRESS_WEBHOOK",
            },
            {
              name: "feishu-publish",
              kind: "feishu_bot",
              webhook_url_env: "FEISHU_PUBLISH_WEBHOOK",
              no_problems: { action: "publish" },
            },
          ],
          routes: {
            default: { summary: ["feishu-suppress", "feishu-publish"] },
            rules: [],
          },
        },
      } as Partial<AppConfig>);
      const publisher = await createOutputPublisherResolverFromConfig(config)({
        reviewEvent: {
          triggerName: "gitea-internal",
          provider: "gitea",
          workspaceId: "test-workspace",
          targetKind: "push",
          repoRef: "owent/example",
          author: {},
          reason: "gitea:push",
        },
        payload: {},
        provider: "gitea",
        eventName: "push",
      });

      const results = await publisher?.publishSummary?.(
        "## AICodeReviewer trigger processing failed\n\n- reason: test",
        [],
        { bypassNoProblemsPolicy: true },
      );

      expect(Array.isArray(results)).toBe(true);
      expect(results).toHaveLength(2);
      expect(calls.map((call) => call.url)).toEqual([
        "https://open.feishu.cn/hook/suppress",
        "https://open.feishu.cn/hook/publish",
      ]);
    } finally {
      vi.unstubAllGlobals();
      if (originalSuppressWebhook === undefined) {
        delete process.env.FEISHU_SUPPRESS_WEBHOOK;
      } else {
        process.env.FEISHU_SUPPRESS_WEBHOOK = originalSuppressWebhook;
      }
      if (originalPublishWebhook === undefined) {
        delete process.env.FEISHU_PUBLISH_WEBHOOK;
      } else {
        process.env.FEISHU_PUBLISH_WEBHOOK = originalPublishWebhook;
      }
    }
  });

  it("publishes summary to feishu when publish_if_summary and summary has content", async () => {
    const calls: { url: string; init: { body?: string } }[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: { body?: string }) => {
      calls.push({ url, init: init ?? {} });
      return response({ code: 0 });
    });

    const originalWebhook = process.env.FEISHU_IF_SUMMARY_WEBHOOK;
    process.env.FEISHU_IF_SUMMARY_WEBHOOK = "https://open.feishu.cn/hook/if-summary";
    try {
      const config = makeConfig({
        outputs: {
          template_engine: "handlebars",
          channels: [
            {
              name: "feishu-if-summary",
              kind: "feishu_bot",
              webhook_url_env: "FEISHU_IF_SUMMARY_WEBHOOK",
            },
          ],
          routes: {
            default: { summary: ["feishu-if-summary"] },
            rules: [],
          },
        },
      } as Partial<AppConfig>);
      const publisher = await createOutputPublisherResolverFromConfig(config)({
        reviewEvent: {
          triggerName: "gitea-internal",
          provider: "gitea",
          workspaceId: "test-workspace",
          targetKind: "push",
          repoRef: "owent/example",
          headSha: "abcdef1234567890",
          author: {},
          reason: "gitea:push",
        },
        payload: {},
        provider: "gitea",
        eventName: "push",
      });

      expect(publisher).toBeDefined();
      expect(publisher?.noProblemsAction).toBe("publish_if_summary");
      const results = await publisher?.publishSummary?.("Found a critical issue: runtime error.", []);

      expect(Array.isArray(results)).toBe(true);
      expect(results).toHaveLength(1);
      expect(calls[0]?.url).toBe("https://open.feishu.cn/hook/if-summary");
      expect(calls[0]?.init.body).toContain("critical issue");
    } finally {
      vi.unstubAllGlobals();
      if (originalWebhook === undefined) {
        delete process.env.FEISHU_IF_SUMMARY_WEBHOOK;
      } else {
        process.env.FEISHU_IF_SUMMARY_WEBHOOK = originalWebhook;
      }
    }
  });

  it("suppresses summary to feishu when publish_if_summary and summary is empty", async () => {
    const calls: { url: string; init: { body?: string } }[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: { body?: string }) => {
      calls.push({ url, init: init ?? {} });
      return response({ code: 0 });
    });

    const originalWebhook = process.env.FEISHU_IF_SUMMARY_EMPTY_WEBHOOK;
    process.env.FEISHU_IF_SUMMARY_EMPTY_WEBHOOK = "https://open.feishu.cn/hook/if-summary-empty";
    try {
      const config = makeConfig({
        outputs: {
          template_engine: "handlebars",
          channels: [
            {
              name: "feishu-if-summary-empty",
              kind: "feishu_bot",
              webhook_url_env: "FEISHU_IF_SUMMARY_EMPTY_WEBHOOK",
            },
          ],
          routes: {
            default: { summary: ["feishu-if-summary-empty"] },
            rules: [],
          },
        },
      } as Partial<AppConfig>);
      const publisher = await createOutputPublisherResolverFromConfig(config)({
        reviewEvent: {
          triggerName: "gitea-internal",
          provider: "gitea",
          workspaceId: "test-workspace",
          targetKind: "push",
          repoRef: "owent/example",
          headSha: "abcdef1234567890",
          author: {},
          reason: "gitea:push",
        },
        payload: {},
        provider: "gitea",
        eventName: "push",
      });

      expect(publisher).toBeDefined();
      expect(publisher?.noProblemsAction).toBe("publish_if_summary");
      const results = await publisher?.publishSummary?.("", []);

      expect(Array.isArray(results)).toBe(true);
      expect(results).toHaveLength(0);
      expect(calls).toHaveLength(0);
    } finally {
      vi.unstubAllGlobals();
      if (originalWebhook === undefined) {
        delete process.env.FEISHU_IF_SUMMARY_EMPTY_WEBHOOK;
      } else {
        process.env.FEISHU_IF_SUMMARY_EMPTY_WEBHOOK = originalWebhook;
      }
    }
  });

  it("publishes summary to a suppress channel when problems exist", async () => {
    // The suppress policy only filters zero-problem summaries; when there ARE
    // problems, every summary-capable channel (including suppress) must still
    // receive the dispatch. Over-suppressing here would silently drop findings.
    const calls: { url: string; init: { body?: string } }[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: { body?: string }) => {
      calls.push({ url, init: init ?? {} });
      return response({ code: 0 });
    });

    const originalSuppressWebhook = process.env.FEISHU_SUPPRESS_WEBHOOK;
    const originalPublishWebhook = process.env.FEISHU_PUBLISH_WEBHOOK;
    process.env.FEISHU_SUPPRESS_WEBHOOK = "https://open.feishu.cn/hook/suppress";
    process.env.FEISHU_PUBLISH_WEBHOOK = "https://open.feishu.cn/hook/publish";
    try {
      const config = makeConfig({
        outputs: {
          template_engine: "handlebars",
          no_problems: { action: "suppress" },
          channels: [
            {
              name: "feishu-suppress",
              kind: "feishu_bot",
              webhook_url_env: "FEISHU_SUPPRESS_WEBHOOK",
            },
            {
              name: "feishu-publish",
              kind: "feishu_bot",
              webhook_url_env: "FEISHU_PUBLISH_WEBHOOK",
              no_problems: { action: "publish" },
            },
          ],
          routes: {
            default: { summary: ["feishu-suppress", "feishu-publish"] },
            rules: [],
          },
        },
      } as Partial<AppConfig>);
      const publisher = await createOutputPublisherResolverFromConfig(config)({
        reviewEvent: {
          triggerName: "gitea-internal",
          provider: "gitea",
          workspaceId: "test-workspace",
          targetKind: "push",
          repoRef: "owent/example",
          headSha: "abcdef1234567890",
          author: {},
          reason: "gitea:push",
        },
        payload: {},
        provider: "gitea",
        eventName: "push",
      });

      expect(publisher).toBeDefined();
      const results = await publisher?.publishSummary?.("Found a bug.", [
        { file: "src/app.ts", line: 1, severity: "high", category: "correctness", message: "Issue." },
      ]);

      expect(Array.isArray(results)).toBe(true);
      expect(results).toHaveLength(2);
      expect(calls.map((call) => call.url)).toEqual([
        "https://open.feishu.cn/hook/suppress",
        "https://open.feishu.cn/hook/publish",
      ]);
    } finally {
      vi.unstubAllGlobals();
      if (originalSuppressWebhook === undefined) {
        delete process.env.FEISHU_SUPPRESS_WEBHOOK;
      } else {
        process.env.FEISHU_SUPPRESS_WEBHOOK = originalSuppressWebhook;
      }
      if (originalPublishWebhook === undefined) {
        delete process.env.FEISHU_PUBLISH_WEBHOOK;
      } else {
        process.env.FEISHU_PUBLISH_WEBHOOK = originalPublishWebhook;
      }
    }
  });

  it("resolves composite no_problems to publish when mixing suppress, publish_if_summary, and publish", async () => {
    // Composite action is "publish" whenever at least one channel publishes.
    // Per-channel policy still applies on the no-problems path: suppress is
    // skipped, publish_if_summary publishes only when the summary has text,
    // and publish always dispatches.
    const calls: { url: string; init: { body?: string } }[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: { body?: string }) => {
      calls.push({ url, init: init ?? {} });
      return response({ code: 0 });
    });

    const originalA = process.env.FEISHU_MIX_A_WEBHOOK;
    const originalB = process.env.FEISHU_MIX_B_WEBHOOK;
    const originalC = process.env.FEISHU_MIX_C_WEBHOOK;
    process.env.FEISHU_MIX_A_WEBHOOK = "https://open.feishu.cn/hook/a";
    process.env.FEISHU_MIX_B_WEBHOOK = "https://open.feishu.cn/hook/b";
    process.env.FEISHU_MIX_C_WEBHOOK = "https://open.feishu.cn/hook/c";
    try {
      const config = makeConfig({
        outputs: {
          template_engine: "handlebars",
          no_problems: { action: "suppress" },
          channels: [
            {
              name: "feishu-a",
              kind: "feishu_bot",
              webhook_url_env: "FEISHU_MIX_A_WEBHOOK",
            },
            {
              name: "feishu-b",
              kind: "feishu_bot",
              webhook_url_env: "FEISHU_MIX_B_WEBHOOK",
              no_problems: { action: "publish_if_summary" },
            },
            {
              name: "feishu-c",
              kind: "feishu_bot",
              webhook_url_env: "FEISHU_MIX_C_WEBHOOK",
              no_problems: { action: "publish" },
            },
          ],
          routes: {
            default: { summary: ["feishu-a", "feishu-b", "feishu-c"] },
            rules: [],
          },
        },
      } as Partial<AppConfig>);
      const publisher = await createOutputPublisherResolverFromConfig(config)({
        reviewEvent: {
          triggerName: "gitea-internal",
          provider: "gitea",
          workspaceId: "test-workspace",
          targetKind: "push",
          repoRef: "owent/example",
          headSha: "abcdef1234567890",
          author: {},
          reason: "gitea:push",
        },
        payload: {},
        provider: "gitea",
        eventName: "push",
      });

      expect(publisher).toBeDefined();
      expect(publisher?.noProblemsAction).toBe("publish");

      const results = await publisher?.publishSummary?.("Clean review, no findings.", []);

      expect(Array.isArray(results)).toBe(true);
      expect(results).toHaveLength(2);
      expect(calls.map((call) => call.url)).toEqual([
        "https://open.feishu.cn/hook/b",
        "https://open.feishu.cn/hook/c",
      ]);
    } finally {
      vi.unstubAllGlobals();
      if (originalA === undefined) {
        delete process.env.FEISHU_MIX_A_WEBHOOK;
      } else {
        process.env.FEISHU_MIX_A_WEBHOOK = originalA;
      }
      if (originalB === undefined) {
        delete process.env.FEISHU_MIX_B_WEBHOOK;
      } else {
        process.env.FEISHU_MIX_B_WEBHOOK = originalB;
      }
      if (originalC === undefined) {
        delete process.env.FEISHU_MIX_C_WEBHOOK;
      } else {
        process.env.FEISHU_MIX_C_WEBHOOK = originalC;
      }
    }
  });

  it("passes the scoped source root and lifecycle analyzer into PR reconciliation", async () => {
    const metadata = Buffer.from(JSON.stringify([{
      fingerprint: "fp-old",
      severity: "high",
      category: "correctness",
      file: "src/old.ts",
      line: 7,
      message: "The old branch can return stale data.",
    }]), "utf8").toString("base64");
    const existingBody = [
      "<!-- aicr:managed=pr-review -->",
      "<!-- aicr:scope=gitea-pr -->",
      "<!-- aicr:problems=fp-old -->",
      `<!-- aicr:problem-meta=${metadata} -->`,
    ].join("\n");
    const calls: { url: string; init?: { readonly method?: string; readonly body?: string } }[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: { readonly method?: string; readonly body?: string }) => {
      calls.push({ url, init });
      return !init?.method || init.method === "GET"
        ? response([{ id: 91, body: existingBody }])
        : response({ id: 91 });
    });
    try {
      const config = makeConfig({
        outputs: {
          template_engine: "handlebars",
          channels: [
            { name: "gitea-pr", kind: "gitea_pr_review", trigger: "gitea-internal", review_update_strategy: "update_existing" },
          ],
        },
        workspaces: {
          cache: { max_total_gb: 50, eviction: "lru", ttl_days: 30 },
          defaults: {},
          instances: {
            "test-workspace": {
              source_repo: { trigger: "gitea-internal", repo: "owent/example" },
              outputs: { summary: ["gitea-pr"] },
            },
          },
        },
      } as Partial<AppConfig>);
      const resolutionAnalyzer = vi.fn(async () => new Set(["fp-old"]));
      const resolutionAnalyzerFactory = vi.fn(() => resolutionAnalyzer);
      const materializeSourceFile = vi.fn(async () => {});
      const resolver = createOutputPublisherResolverFromConfig(config, { resolutionAnalyzerFactory });
      const publisher = await resolver({
        reviewEvent: {
          triggerName: "gitea-internal",
          provider: "gitea",
          workspaceId: "test-workspace",
          targetKind: "pull_request",
          repoRef: "owent/example",
          author: {},
          reason: "gitea:synchronize",
        },
        payload: { pull_request: { number: 77 } },
        provider: "gitea",
        eventName: "pull_request",
      }, { sourceRoot: "D:\\scoped\\source", materializeSourceFile });

      assertSummaryPublisher(publisher);
      await publisher.publishSummary("", [], {
        reviewedFiles: ["src/old.ts"],
        bypassNoProblemsPolicy: true,
      });

      expect(resolutionAnalyzerFactory).toHaveBeenCalledWith("D:\\scoped\\source", expect.any(Object), materializeSourceFile);
      expect(resolutionAnalyzer).toHaveBeenCalledOnce();
      const patchCall = calls.find((call) => call.init?.method === "PATCH");
      expect(JSON.parse(patchCall?.init?.body ?? "{}").body).toContain("Resolved (1)");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("returns undefined when pull number is not present", async () => {
    const resolver = createOutputPublisherResolverFromConfig(makeConfig());
    const publisher = await resolver({
      reviewEvent: {
        triggerName: "gitea-internal",
        provider: "gitea",
        workspaceId: "test-workspace",
        targetKind: "pull_request",
        repoRef: "owent/example",
        author: {},
        reason: "gitea:opened",
      },
      payload: {},
      provider: "gitea",
      eventName: "pull_request",
    });

    expect(publisher).toBeUndefined();
  });
});

describe("createVcsAdapterFromConfig", () => {
  it("returns a GitVcsAdapter", () => {
    const config = makeConfig();
    const adapter = createVcsAdapterFromConfig(config, "/tmp/repo");

    expect(adapter.kind).toBe("git");
  });

  it("binds the p4 adapter to the event scope, not the first configured stream", () => {
    const config = makeConfig({
      triggers: [
        {
          name: "p4-main",
          kind: "p4",
          depot_path: "//depot/legacy",
          streams: ["//depot/main", "//depot/dev"],
        } as AppConfig["triggers"][number],
      ],
    });

    // Routing-derived event for //depot/dev: the adapter must fetch/diff
    // that scope, not streams[0] or depot_path.
    const scoped = createVcsAdapterFromConfig(config, "/tmp/test", "p4-main", "//depot/dev");
    expect(scoped.kind).toBe("p4");
    expect((scoped as { boundScope?: string }).boundScope).toBe("//depot/dev");

    // No event scope: the configured streams[0] fallback is preserved.
    const fallback = createVcsAdapterFromConfig(config, "/tmp/test", "p4-main");
    expect((fallback as { boundScope?: string }).boundScope).toBe("//depot/main");

    // A non-depot repoRef (no // prefix) never overrides the config.
    const odd = createVcsAdapterFromConfig(config, "/tmp/test", "p4-main", "not-a-depot");
    expect((odd as { boundScope?: string }).boundScope).toBe("//depot/main");
  });

  it("binds the svn adapter to the project-root scope URL from the event", () => {
    const config = makeConfig({
      triggers: [
        {
          name: "svn-main",
          kind: "svn",
          repository_url: "http://svn.example.com/repo",
          project_roots: [{ prefix: "/projectA", project: "project-a" }],
        } as AppConfig["triggers"][number],
      ],
    });

    const scoped = createVcsAdapterFromConfig(
      config,
      "/tmp/test",
      "svn-main",
      "http://svn.example.com/repo/projectA",
    );
    expect(scoped.kind).toBe("svn");
    expect((scoped as { boundScope?: string }).boundScope).toBe("http://svn.example.com/repo/projectA");

    // Legacy event (repoRef === repository_url) binds the same URL.
    const legacy = createVcsAdapterFromConfig(
      config,
      "/tmp/test",
      "svn-main",
      "http://svn.example.com/repo",
    );
    expect((legacy as { boundScope?: string }).boundScope).toBe("http://svn.example.com/repo");

    // A foreign URL never leaks into the adapter.
    const foreign = createVcsAdapterFromConfig(
      config,
      "/tmp/test",
      "svn-main",
      "http://evil.example.com/other",
    );
    expect((foreign as { boundScope?: string }).boundScope).toBe("http://svn.example.com/repo");
  });
});

describe("buildSourceRootResolver", () => {
  it("returns a function that resolves to workspace/source/repo path", () => {
    const resolver = buildSourceRootResolver("/var/lib/aicr");
    const result = resolver({
      triggerName: "t",
      provider: "gitea",
      workspaceId: "ws1",
      targetKind: "pull_request",
      repoRef: "owent/example",
      author: {},
      reason: "test",
    });

    expect(result).toContain("ws1");
    expect(result).toContain("owent_example");
  });
});

describe("bootstrapServerApp", () => {
  it("verifies resolved problems with the workspace triage group", async () => {
    const scratchRoot = join(process.cwd(), "build", "tmp");
    await mkdir(scratchRoot, { recursive: true });
    const sourceRoot = await mkdtemp(join(scratchRoot, "workspace-resolution-"));
    await writeFile(join(sourceRoot, "fixed.ts"), "const value = 1;\n", "utf8");
    const metadata = Buffer.from(JSON.stringify([{
      fingerprint: "fp-old", file: "fixed.ts", line: 1, severity: "high",
      category: "correctness", message: "The old code can return stale data.",
    }]), "utf8").toString("base64");
    const existingBody = [
      "<!-- aicr:managed=pr-review -->", "<!-- aicr:scope=gitea-pr -->",
      "<!-- aicr:problems=fp-old -->", `<!-- aicr:problem-meta=${metadata} -->`,
    ].join("\n");
    const models: string[] = [];
    let patchedBody = "";
    vi.stubEnv("OPENAI_API_KEY", "test-key");
    vi.stubGlobal("fetch", async (url: string, init?: { method?: string; body?: string }) => {
      if (url.startsWith("https://api.openai.com/")) {
        models.push(JSON.parse(init?.body ?? "{}").model as string);
        return response({ choices: [{ message: { content: JSON.stringify({ decisions: [
          { fingerprint: "fp-old", resolved: true, reason: "The current source is fixed." },
        ] }) } }] });
      }
      if (init?.method === "PATCH") patchedBody = JSON.parse(init.body ?? "{}").body as string;
      return !init?.method || init.method === "GET"
        ? response([{ id: 91, body: existingBody }]) : response({ id: 91 });
    });
    try {
      const base = makeConfig();
      const config = makeConfig({
        llm: {
          ...base.llm,
          model_chain: {
            ...base.llm.model_chain,
            lifecycle: [{ provider: "openai-prod", model: "workspace-verifier", role: "light" }],
          },
          triage_model_chain: "default",
        },
        outputs: {
          template_engine: "handlebars",
          channels: [{ name: "gitea-pr", kind: "gitea_pr_review", trigger: "gitea-internal", review_update_strategy: "update_existing" }],
        },
        workspaces: {
          ...base.workspaces,
          instances: {
            "test-workspace": {
              source_repo: { trigger: "gitea-internal", repo: "owent/example" },
              triage_model_chain: "lifecycle",
              outputs: { summary: ["gitea-pr"] },
            },
          },
        },
      } as Partial<AppConfig>);
      const app = await bootstrapServerApp({ config, baseSystemPrompt: "test" });
      const publisher = await app.reviewOrchestration!.outputPublisherResolver!({
        reviewEvent: {
          triggerName: "gitea-internal", provider: "gitea", workspaceId: "test-workspace",
          targetKind: "pull_request", repoRef: "owent/example", author: {}, reason: "gitea:synchronize",
        },
        payload: { pull_request: { number: 77 } }, provider: "gitea", eventName: "pull_request",
      }, { sourceRoot });
      assertSummaryPublisher(publisher);
      await publisher.publishSummary("", [], { reviewedFiles: ["fixed.ts"], bypassNoProblemsPolicy: true });
      expect(models).toEqual(["workspace-verifier"]);
      expect(patchedBody).toContain("Resolved (1)");
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      await rm(sourceRoot, { recursive: true, force: true });
    }
  });

  it("isolates workspace fallback order, summary models and lifecycle routes with catalog metadata", async () => {
    vi.stubEnv("OPENAI_API_KEY", "test-key");
    const requests: string[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: { body?: string }) => {
      const request = JSON.parse(init.body ?? "{}") as { model: string };
      requests.push(request.model);
      if (request.model === "team-primary" || request.model === "triage-primary") {
        return new Response(JSON.stringify({ error: { code: "insufficient_quota", message: "Account quota exhausted" } }), { status: 429 });
      }
      return response({ choices: [{ message: { content: "ok" } }], usage: { prompt_tokens: 10, completion_tokens: 2 } });
    });
    try {
      const base = makeConfig();
      const entry = (model: string, role: "heavy" | "light" | "any" = "any") => ({ provider: "openai-prod", model, role });
      const config = makeConfig({
        llm: {
          ...base.llm,
          model_chain: {
            default: [entry("global")],
            team: [entry("team-primary", "heavy"), entry("team-summary", "light"), entry("team-backup")],
            fast: [entry("fast")],
            lifecycle: [entry("triage-primary"), entry("triage-backup")],
          },
          model_catalog: {
            ...base.llm.model_catalog,
            enabled: true,
            offline: true,
            cache: { backend: "memory" },
            overrides: {
              "openai-prod/team-primary": { context_window: 32768 },
              "openai-prod/team-summary": { context_window: 16384, cost_input_per_mtok: 1 },
              "openai-prod/triage-backup": { cost_input_per_mtok: 2 },
            },
          },
        },
        workspaces: {
          ...base.workspaces,
          defaults: {},
          instances: {
            one: { model_chain: "team", triage_model_chain: "lifecycle", triage: { enabled: true } },
            two: { model_chain: "fast", triage: { enabled: true } },
          },
        },
      } as Partial<AppConfig>);
      const app = await bootstrapServerApp({ config, baseSystemPrompt: "test" });
      const first = app.reviewOrchestration!.modelOptionsResolver!("one");
      const second = app.reviewOrchestration!.modelOptionsResolver!("two");
      expect(first.model.modelId).toBe("team-primary");
      expect(first.model.contextWindow).toBe(32768);
      expect(first.compression?.triggerTokens).toBe(Math.floor(32768 * 0.6));
      expect(first.agentModelChain?.map((candidate) => candidate.modelId)).toEqual(["team-primary", "team-summary", "team-backup"]);
      expect(first.agentModelChain?.[1]?.contextWindow).toBe(16384);
      expect(first.summarizeModel?.modelId).toBe("team-summary");
      expect(first.summarizeModel?.contextWindow).toBe(16384);
      expect(second.agentModelChain?.map((candidate) => candidate.modelId)).toEqual(["fast"]);
      const triage = app.issueTriage!.modelOptionsResolver!("one");
      const inherited = app.issueTriage!.modelOptionsResolver!("two");
      expect(triage.model.modelId).toBe("triage-primary");
      expect(inherited.model).toBe(second.model);
      expect(inherited.llm).toBe(second.llm);
      const complete = (route: typeof triage) => route.llm.complete({ model: route.model, messages: [{ role: "user", content: "test" }] });
      const reviewResult = await complete(first);
      expect(reviewResult.modelId).toBe("team-summary");
      expect(requests.splice(0)).toEqual(["team-primary", "team-summary"]);
      const triageResult = await complete(triage);
      expect(triageResult.modelId).toBe("triage-backup");
      expect(requests.splice(0)).toEqual(["triage-primary", "triage-backup"]);
      await complete(second);
      expect(requests).toEqual(["fast"]);
      expect(app.reviewOrchestration!.model.modelId).toBe("global");
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });
  it("keeps the provider-only fallback when no model chain groups are configured", async () => {
    vi.stubEnv("OPENAI_API_KEY", "test-key");
    try {
      const base = makeConfig();
      const config = makeConfig({
        llm: {
          ...base.llm,
          default_model_chain: "default",
          model_chain: {},
        },
      } as Partial<AppConfig>);
      const app = await bootstrapServerApp({ config, baseSystemPrompt: "test" });
      const route = app.reviewOrchestration!.modelOptionsResolver!("unlisted-workspace");
      // Workspace budget accounting uses independent clients over the same model.
      expect(route.model).toEqual(app.reviewOrchestration!.modelOptionsResolver!().model);
      expect(route).toBe(app.reviewOrchestration!.modelOptionsResolver!("unlisted-workspace"));
      expect(route.model.providerId).toBe("openai-prod");
      expect(route.model.modelId).toBe("gpt-4o-mini");
      expect(route.agentModelChain).toEqual([route.model]);
      expect(route.summarizeModel).toBeUndefined();
      expect(route.summarizeClient).toBeUndefined();
      expect(route.compression?.triggerTokens).toBe(131072);
      expect(app.reviewOrchestration!.model).toEqual(route.model);
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it("returns ServerAppOptions with orchestration", async () => {
    const originalKey = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = "test-key";
    try {
      const config = makeConfig();
      const result = await bootstrapServerApp({
        config,
        baseSystemPrompt: "test prompt",
      });

      expect(result.reviewOrchestration).toBeDefined();
      expect(result.reviewOrchestration?.liveRuns).toBeDefined();
      expect(result.liveRuns).toBe(result.reviewOrchestration?.liveRuns);
      expect(result.observability).toBeUndefined();
      expect(result.reviewOrchestration?.baseSystemPrompt).toBe("test prompt");
      expect(result.reviewOrchestration?.model.providerId).toBe("openai-prod");
      expect(result.reviewOrchestration?.agentModelChain?.map((entry) => entry.modelId)).toEqual(["gpt-4o"]);
      expect(result.reviewOrchestration?.dryRun).toBe(false);
      expect(typeof result.reviewOrchestration?.outputPublisherResolver).toBe("function");
      const sandboxA = await result.reviewOrchestration?.sandboxFactory?.();
      const sandboxB = await result.reviewOrchestration?.sandboxFactory?.();
      expect(sandboxA?.kind).toBe("native");
      expect(sandboxA).not.toBe(sandboxB);
      await sandboxA?.teardown();
      await sandboxB?.teardown();
      expect(result.reviewOrchestration?.agentAdapter?.kind).toBe("builtin");
      expect(result.reviewOrchestration?.agentTimeoutMs).toBe(600_000);
      // Hand-built AppConfig literals (like makeConfig) omit web_search; bootstrap
      // must degrade to the schema default instead of crashing.
      expect(result.reviewOrchestration?.webSearch).toEqual({ enabled: false });
    } finally {
      if (originalKey === undefined) {
        delete process.env.OPENAI_API_KEY;
      } else {
        process.env.OPENAI_API_KEY = originalKey;
      }
    }
  });

  it("wires PR schedule inheritance and whole-object workspace overrides", async () => {
    vi.stubEnv("OPENAI_API_KEY", "test-key");
    const restricted = { timezone: "Asia/Shanghai", rules: [{
      days: ["mon", "tue", "wed", "thu", "fri"],
      windows: [{ start: "00:00", end: "08:40" }, { start: "12:00", end: "13:40" }, { start: "18:00", end: "24:00" }],
    }] };
    const base = makeConfig();
    try {
      const fallback = await bootstrapServerApp({ config: makeConfig({
        review: { ...base.review, auto_commit: { schedule: restricted } },
      }), baseSystemPrompt: "test" });
      const blocked = Date.parse("2026-09-11T13:54:36+08:00");
      expect(isAllowedInstant(fallback.getExecutionSchedule!("test", "pull_request")!, blocked)).toBe(false);
      expect(isAllowedInstant(fallback.getExecutionSchedule!("test", "commit")!, blocked)).toBe(false);
      const override = await bootstrapServerApp({ config: makeConfig({
        review: { ...base.review, auto_commit: { schedule: restricted }, pull_request: { schedule: restricted } },
        workspaces: { ...base.workspaces, instances: { custom: { review: { pull_request: { schedule: { rules: [] } } } } } },
      }), baseSystemPrompt: "test" });
      expect(isAllowedInstant(override.getExecutionSchedule!("custom", "pull_request")!, blocked)).toBe(true);
      expect(isAllowedInstant(override.getExecutionSchedule!("custom", "commit")!, blocked)).toBe(false);
      expect(isAllowedInstant(override.getExecutionSchedule!("other", "pull_request")!, blocked)).toBe(false);
      await fallback.closeAutoCommit?.();
      await override.closeAutoCommit?.();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("wires the layered auto-commit branch allowlist through getAutoCommitBranches", async () => {
    vi.stubEnv("OPENAI_API_KEY", "test-key");
    const base = makeConfig();
    try {
      const app = await bootstrapServerApp({ config: makeConfig({
        review: { ...base.review, auto_commit: { include_branches: ["trunk"] } },
        workspaces: {
          ...base.workspaces,
          instances: {
            mainonly: { review: { auto_commit: { include_branches: ["main"] } } },
            cleared: { review: { auto_commit: { include_branches: [] } } },
          },
        },
      }), baseSystemPrompt: "test" });
      expect(app.getAutoCommitBranches?.("mainonly")).toEqual(["main"]);
      expect(app.getAutoCommitBranches?.("cleared")).toBeUndefined();
      expect(app.getAutoCommitBranches?.("other")).toEqual(["trunk"]);
      await app.closeAutoCommit?.();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("wires the layered pull_request target-branch allowlist through getPullRequestTargetBranches", async () => {
    vi.stubEnv("OPENAI_API_KEY", "test-key");
    const base = makeConfig();
    try {
      const app = await bootstrapServerApp({ config: makeConfig({
        review: { ...base.review, pull_request: { include_target_branches: ["trunk"] } },
        workspaces: {
          ...base.workspaces,
          instances: {
            mainonly: { review: { pull_request: { include_target_branches: ["main"] } } },
            cleared: { review: { pull_request: { include_target_branches: [] } } },
          },
        },
      }), baseSystemPrompt: "test" });
      expect(app.getPullRequestTargetBranches?.("mainonly")).toEqual(["main"]);
      expect(app.getPullRequestTargetBranches?.("cleared")).toBeUndefined();
      expect(app.getPullRequestTargetBranches?.("other")).toEqual(["trunk"]);
      await app.closeAutoCommit?.();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("passes the complete ordered model chain to agent orchestration", async () => {
    const originalKey = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = "test-key";
    try {
      const config = makeConfig({
        llm: {
          providers: [
            {
              id: "openai-prod",
              kind: "openai_compatible",
              base_url: "https://api.openai.com/v1",
              api_key_env: "OPENAI_API_KEY",
            },
            {
              id: "anthropic-prod",
              kind: "anthropic",
              base_url: "https://api.anthropic.com",
              api_key_env: "ANTHROPIC_API_KEY",
            },
          ],
          default_model_chain: "default",
          model_chain: {
            default: [
              { provider: "openai-prod", model: "gpt-primary", role: "heavy" },
              { provider: "openai-prod", model: "gpt-secondary", role: "any" },
              { provider: "anthropic-prod", model: "claude-fallback", role: "any" },
            ],
          },
          model_catalog: {
            enabled: false,
            source_url: "https://models.dev/api.json",
            refresh_interval_hours: 24,
            fetch_timeout_ms: 10000,
            offline: false,
            apply_to_model_spec: true,
            cache: { backend: "sqlite" },
            overrides: {},
          },
        },
      });

      const result = await bootstrapServerApp({ config, baseSystemPrompt: "test prompt" });

      expect(result.reviewOrchestration?.agentModelChain?.map((entry) => [
        entry.providerId,
        entry.modelId,
      ])).toEqual([
        ["openai-prod", "gpt-primary"],
        ["openai-prod", "gpt-secondary"],
        ["anthropic-prod", "claude-fallback"],
      ]);
    } finally {
      if (originalKey === undefined) {
        delete process.env.OPENAI_API_KEY;
      } else {
        process.env.OPENAI_API_KEY = originalKey;
      }
    }
  });

  it("maps agent.web_search into the review orchestration webSearch option", async () => {
    const originalKey = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = "test-key";
    try {
      const base = makeConfig();
      const config = makeConfig({
        agent: {
          ...base.agent,
          web_search: {
            enabled: true,
            providers: ["tavily", "duckduckgo"],
            exclude: ["google"],
            timeout_seconds: 30,
            credentials: { tavily: "AICR_SEARCH_TAVILY_KEY" },
            searxng: { endpoint: "https://searxng.internal:8080", safesearch: 1 },
          },
        },
      });
      const result = await bootstrapServerApp({
        config,
        baseSystemPrompt: "test prompt",
      });

      expect(result.reviewOrchestration?.webSearch).toEqual({
        enabled: true,
        providers: ["tavily", "duckduckgo"],
        exclude: ["google"],
        timeoutSeconds: 30,
        credentials: { tavily: "AICR_SEARCH_TAVILY_KEY" },
        searxng: { endpoint: "https://searxng.internal:8080", safesearch: 1 },
      });
    } finally {
      if (originalKey === undefined) {
        delete process.env.OPENAI_API_KEY;
      } else {
        process.env.OPENAI_API_KEY = originalKey;
      }
    }
  });

  it("includes gitea config when a gitea trigger is configured", async () => {
    const originalKey = process.env.OPENAI_API_KEY;
    const originalSecret = process.env.GITEA_SECRET;
    process.env.OPENAI_API_KEY = "test-key";
    process.env.GITEA_SECRET = "test-secret";
    try {
      const config = makeConfig();
      const result = await bootstrapServerApp({
        config,
        baseSystemPrompt: "test",
      });

      // Webhook fields are fixed-dispatcher providers (P4/H06): resolve the
      // current generation's profiles per request.
      const giteaConfigs = await (result.gitea as unknown as () => Promise<readonly { triggerName: string }[]>)();
      expect(giteaConfigs).toBeDefined();
      expect(giteaConfigs.map((entry) => entry.triggerName)).toContain("gitea-internal");
    } finally {
      if (originalKey === undefined) {
        delete process.env.OPENAI_API_KEY;
      } else {
        process.env.OPENAI_API_KEY = originalKey;
      }
      if (originalSecret === undefined) {
        delete process.env.GITEA_SECRET;
      } else {
        process.env.GITEA_SECRET = originalSecret;
      }
    }
  });

  it("exposes multiple GitHub webhook configs when several GitHub triggers are configured", async () => {
    const originalKey = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = "test-key";
    try {
      const config = makeConfig({
        triggers: [
          { name: "github-atframework", kind: "github" },
          { name: "github-owent", kind: "github" },
        ],
        workspaces: {
          cache: { max_total_gb: 50, eviction: "lru", ttl_days: 30 },
          defaults: {},
          instances: {
            "github-atsf4g-co": {
              source_repo: { trigger: "github-atframework", repo: "atframework/atsf4g-co" },
            },
            "github-libatapp": {
              source_repo: { trigger: "github-owent", repo: "owent/libatapp" },
            },
          },
        },
      } as Partial<AppConfig>);

      const result = await bootstrapServerApp({
        config,
        baseSystemPrompt: "test",
      });

      const githubConfigs = await (result.github as unknown as () => Promise<
        readonly { triggerName: string; workspaceId: string; repoRef?: string }[]
      >)();
      expect(Array.isArray(githubConfigs)).toBe(true);
      expect(githubConfigs).toMatchObject([
        {
          triggerName: "github-atframework",
          workspaceId: "github-atsf4g-co",
          repoRef: "atframework/atsf4g-co",
        },
        {
          triggerName: "github-owent",
          workspaceId: "github-libatapp",
          repoRef: "owent/libatapp",
        },
      ]);
    } finally {
      if (originalKey === undefined) {
        delete process.env.OPENAI_API_KEY;
      } else {
        process.env.OPENAI_API_KEY = originalKey;
      }
    }
  });

  it("passes workspace-specific triage policy into server options", async () => {
    const originalKey = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = "test-key";
    try {
      const config = makeConfig({
        workspaces: {
          cache: { max_total_gb: 50, eviction: "lru", ttl_days: 30 },
          defaults: {},
          instances: {
            "test-workspace": {
              source_repo: { trigger: "gitea-internal", repo: "owent/example" },
              triage: {
                enabled: true,
                actions: ["close"],
                categories_close: ["spam", "invalid", "duplicate"],
                events: ["issues"],
                dry_run: true,
              },
            },
          },
        },
      } as Partial<AppConfig>);

      const result = await bootstrapServerApp({ config, baseSystemPrompt: "test" });

      expect(result.issueTriage?.workspacePolicies?.["test-workspace"]).toMatchObject({
        actions: ["close"],
        categoriesClose: ["spam", "invalid", "duplicate"],
        dryRun: true,
      });
      expect(result.issueTriage?.giteaClient).toBeDefined();
    } finally {
      if (originalKey === undefined) {
        delete process.env.OPENAI_API_KEY;
      } else {
        process.env.OPENAI_API_KEY = originalKey;
      }
    }
  });

  it("wires the dedicated triage model and inherits the review model when unconfigured", async () => {
    const originalKey = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = "test-key";
    try {
      const triageWorkspace = {
        cache: { max_total_gb: 50, eviction: "lru", ttl_days: 30 },
        defaults: {},
        instances: {
          "test-workspace": {
            source_repo: { trigger: "gitea-internal", repo: "owent/example" },
            triage: { enabled: true },
          },
        },
      };

      const inheritedConfig = makeConfig({
        workspaces: triageWorkspace,
      } as Partial<AppConfig>);
      const inherited = await bootstrapServerApp({
        config: inheritedConfig,
        baseSystemPrompt: "test",
      });
      expect(inherited.issueTriage?.model.modelId).toBe("gpt-4o");
      expect(inherited.issueTriage?.model.providerId).toBe("openai-prod");

      const dedicatedConfig = makeConfig({
        llm: {
          providers: [
            {
              id: "openai-prod",
              kind: "openai_compatible",
              base_url: "https://api.openai.com/v1",
              api_key_env: "OPENAI_API_KEY",
            },
          ],
          default_model_chain: "default",
          model_chain: {
            default: [
              { provider: "openai-prod", model: "gpt-4o", role: "heavy" },
            ],
            triage: [
              { provider: "openai-prod", model: "gpt-4o-mini", role: "light" },
            ],
          },
          triage_model_chain: "triage",
        },
        workspaces: triageWorkspace,
      } as Partial<AppConfig>);
      const dedicated = await bootstrapServerApp({
        config: dedicatedConfig,
        baseSystemPrompt: "test",
      });
      expect(dedicated.issueTriage?.model.modelId).toBe("gpt-4o-mini");
      expect(dedicated.issueTriage?.model.providerId).toBe("openai-prod");
      expect(dedicated.issueTriage?.llm).toBeDefined();
    } finally {
      if (originalKey === undefined) {
        delete process.env.OPENAI_API_KEY;
      } else {
        process.env.OPENAI_API_KEY = originalKey;
      }
    }
  });

  it("uses the final primary chain by default and validates a dedicated audit chain independently", () => {
    const selection = { modelChain: "main", reviewRouting: { enabled: true, simple_model_chain: "light", complex_model_chain: "deep" } };
    expect(blindAuditChain(selection)).toBe("main");
    expect(blindAuditChain(selection, "light")).toBe("light");
    expect(blindAuditChain(selection, "deep")).toBe("deep");
    expect(blindAuditChain(selection, "unrelated")).toBeUndefined();
    const evaluation = { blind_audit_model_chain: "independent" };
    expect(blindAuditChain({ ...selection, reviewRouting: { ...selection.reviewRouting, evaluation } }, "light")).toBe("independent");
    expect(() => parseEffectiveConfig({ review: { routing: { evaluation } } })).toThrow(/nonempty model chain/u);
    const llm = makeConfig().llm;
    const configured = parseEffectiveConfig({ llm: { ...llm, model_chain: {
      ...llm.model_chain, independent: llm.model_chain.default,
    } }, review: { routing: { evaluation } } });
    expect(blindAuditChain(resolveAnalysisSelection(configured, "ws"))).toBe("independent");
  });

  it("inherits the primary deadline and retry settings unless the specialist overrides one", () => {
    const config = parseEffectiveConfig({ agent: { timeout_seconds: 1234 }, queue: { kind: "memory", retry: { attempts: 5 } } });
    const analysis = resolveAnalysisSelection(config, "ws");
    expect(specialistRequestPolicy(config, analysis, "mock")).toEqual({ timeoutMs: 1234000, maxAttempts: 5 });
    const withLlm = { ...config, llm: { ...config.llm, retry: { max_attempts: 6 },
      per_provider_overrides: { mock: { max_attempts: 7 } } } };
    expect(specialistRequestPolicy(withLlm, analysis, "other").maxAttempts).toBe(6);
    expect(specialistRequestPolicy(withLlm, analysis, "mock").maxAttempts).toBe(7);
    expect(specialistRequestPolicy(withLlm, { ...analysis, reviewRouting: { evaluation: {
      specialist_timeout_seconds: 800, specialist_max_attempts: 4,
    } } }, "mock")).toEqual({ timeoutMs: 800000, maxAttempts: 4 });
  });

  it("normalizes legacy queue retry fields into trigger retry options", async () => {
    const originalKey = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = "test-key";
    try {
      const config = makeConfig({
        queue: {
          kind: "memory",
          retry: {
            max_attempts: 3,
            backoff_seconds: 30,
          },
        },
      } as Partial<AppConfig>);

      const result = await bootstrapServerApp({ config, baseSystemPrompt: "test" });

      expect(result.triggerRetry).toEqual({
        attempts: 3,
        backoff: {
          kind: "constant",
          base_ms: 30000,
          max_ms: 30000,
          jitter: false,
        },
      });
    } finally {
      if (originalKey === undefined) {
        delete process.env.OPENAI_API_KEY;
      } else {
        process.env.OPENAI_API_KEY = originalKey;
      }
    }
  });
});

describe("resolveP4TriggerConfig", () => {
  it("returns undefined when no p4 trigger configured", () => {
    const config = makeConfig();
    const result = resolveP4TriggerConfig(config);
    expect(result).toBeUndefined();
  });

  it("resolves p4 trigger config from trigger list", () => {
    process.env.P4USER = "testuser";
    process.env.P4TICKET = "testticket";
    try {
      const config = makeConfig({
        triggers: [
          {
            name: "p4-main",
            kind: "p4",
            port: "perforce:1666",
            user_env: "P4USER",
            ticket_env: "P4TICKET",
            depot_path: "//depot/main",
            workspace: "aicr-p4-ws",
            watch_path: ["src/", "include/"],
            include_cr_file: ["**/*.cpp", "**/*.h"],
            exclude_cr_file: ["**/*.gen.cpp"],
          },
        ],
        workspaces: {
          cache: { max_total_gb: 50, eviction: "lru", ttl_days: 30 },
          defaults: {},
          instances: {
            "p4-workspace": {
              source_repo: { trigger: "p4-main", repo: "//depot/main" },
            },
          },
        },
      } as Partial<AppConfig>);

      const result = resolveP4TriggerConfig(config);
      expect(result).toBeDefined();
      expect(result!.triggerName).toBe("p4-main");
      expect(result!.workspaceId).toBe("p4-workspace");
      expect(result!.port).toBe("perforce:1666");
      expect(result!.user).toBe("testuser");
      expect(result!.password).toBe("testticket");
      expect(result!.depot).toBe("//depot/main");
      expect(result!.workspace).toBe("aicr-p4-ws");
      expect(result!.watchPath).toEqual(["src/", "include/"]);
      expect(result!.includeCrFile).toEqual(["**/*.cpp", "**/*.h"]);
      expect(result!.excludeCrFile).toEqual(["**/*.gen.cpp"]);
    } finally {
      delete process.env.P4USER;
      delete process.env.P4TICKET;
    }
  });

  it("resolves p4 trigger by name", () => {
    const config = makeConfig({
      triggers: [
        { name: "p4-first", kind: "p4", depot_path: "//depot/first" },
        { name: "p4-second", kind: "p4", depot_path: "//depot/second" },
      ],
      workspaces: {
        cache: { max_total_gb: 50, eviction: "lru", ttl_days: 30 },
        defaults: {},
        instances: {},
      },
    } as Partial<AppConfig>);

    const result = resolveP4TriggerConfig(config, "p4-second");
    expect(result).toBeDefined();
    expect(result!.triggerName).toBe("p4-second");
  });

  it("resolves svn trigger config only when repository_url is configured", () => {
    const configured = makeConfig({
      triggers: [
        {
          name: "svn-main",
          kind: "svn",
          repository_url: "https://svn.example.com/repos/project/trunk",
        },
      ],
      workspaces: {
        cache: { max_total_gb: 50, eviction: "lru", ttl_days: 30 },
        defaults: {},
        instances: {},
      },
    } as Partial<AppConfig>);
    expect(resolveSvnTriggerConfig(configured)).toEqual({
      triggerName: "svn-main",
      workspaceId: "default",
      repositoryUrl: "https://svn.example.com/repos/project/trunk",
    });

    const missingRepository = makeConfig({
      triggers: [{ name: "svn-main", kind: "svn" }],
      workspaces: {
        cache: { max_total_gb: 50, eviction: "lru", ttl_days: 30 },
        defaults: {},
        instances: {},
      },
    } as Partial<AppConfig>);
    expect(resolveSvnTriggerConfig(missingRepository)).toBeUndefined();
  });

  it("creates P4 VCS adapter when p4 trigger exists", () => {
    process.env.P4USER = "testuser";
    try {
      const config = makeConfig({
        triggers: [
          {
            name: "p4-main",
            kind: "p4",
            port: "perforce:1666",
            user_env: "P4USER",
            depot_path: "//depot/main",
          },
        ],
        workspaces: {
          cache: { max_total_gb: 50, eviction: "lru", ttl_days: 30 },
          defaults: {},
          instances: {},
        },
      } as Partial<AppConfig>);

      const adapter = createVcsAdapterFromConfig(config, "/tmp/test");
      expect(adapter.kind).toBe("p4");
    } finally {
      delete process.env.P4USER;
    }
  });

  it("creates Git VCS adapter when no p4 trigger", () => {
    const config = makeConfig();
    const adapter = createVcsAdapterFromConfig(config, "/tmp/test");
    expect(adapter.kind).toBe("git");
  });

  it("creates Git VCS adapter for a Gitea trigger when P4 is also configured", () => {
    const config = makeConfig({
      triggers: [
        { name: "gitea-main", kind: "gitea", base_url: "https://git.example.com" },
        { name: "p4-main", kind: "p4", depot_path: "//depot/main" },
      ],
      workspaces: {
        cache: { max_total_gb: 50, eviction: "lru", ttl_days: 30 },
        defaults: {},
        instances: {},
      },
    } as Partial<AppConfig>);

    const adapter = createVcsAdapterFromConfig(config, "/tmp/test", "gitea-main");
    expect(adapter.kind).toBe("git");
  });

  it("creates SVN VCS adapter for an SVN trigger when P4 is also configured", () => {
    const config = makeConfig({
      triggers: [
        { name: "p4-main", kind: "p4", depot_path: "//depot/main" },
        {
          name: "svn-main",
          kind: "svn",
          repository_url: "https://svn.example.com/repos/project/trunk",
          watch_path: ["src/"],
          include_cr_file: ["**/*.ts"],
        },
      ],
      workspaces: {
        cache: { max_total_gb: 50, eviction: "lru", ttl_days: 30 },
        defaults: {},
        instances: {},
      },
    } as Partial<AppConfig>);

    const adapter = createVcsAdapterFromConfig(
      config,
      "/tmp/test",
      "svn-main",
      "https://svn.example.com/repos/project/trunk",
    );
    expect(adapter.kind).toBe("svn");
  });

  it("bootstrapServerApp initializes store and observability when admin auth env vars are set", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "aicr-bootstrap-obs-"));
    process.env.AICR_ADMIN_USERNAME = "admin";
    process.env.AICR_ADMIN_PASSWORD = "secret";
    let result: Awaited<ReturnType<typeof bootstrapServerApp>> | undefined;
    try {
      const config = makeConfig({
        admin: {
          username_env: "AICR_ADMIN_USERNAME",
          password_env: "AICR_ADMIN_PASSWORD",
        },
        storage: {
          database: { kind: "sqlite" as const, sqlite: { path: join(tmpDir, "obs.db") } },
          cache: { kind: "memory" as const },
          object: { kind: "filesystem" as const },
          retention: { deleted_project_grace_days: 7 },
        },
      } as Partial<AppConfig>);

      result = await bootstrapServerApp({
        config,
        baseSystemPrompt: "test",
        baseDir: tmpDir,
      });

      expect(result.store).toBeDefined();
      expect(result.observability).toBeDefined();
      expect(result.observability!.store).toBe(result.store);
      expect(result.observability!.liveRuns).toBeDefined();
      expect(result.reviewOrchestration?.liveRuns).toBe(result.observability!.liveRuns);
    } finally {
      delete process.env.AICR_ADMIN_USERNAME;
      delete process.env.AICR_ADMIN_PASSWORD;
      if (result?.sessionStore) {
        await result.sessionStore.close();
      }
      if (result?.store) {
        (await closeStoreDb(result.store));
      }
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("bootstrapServerApp initializes observability from default admin env names", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "aicr-bootstrap-default-admin-"));
    process.env.AICR_ADMIN_USERNAME = "admin";
    process.env.AICR_ADMIN_PASSWORD = "secret";
    let result: Awaited<ReturnType<typeof bootstrapServerApp>> | undefined;
    try {
      const config = makeConfig({
        admin: {
          username_env: "AICR_ADMIN_USERNAME",
          password_env: "AICR_ADMIN_PASSWORD",
          session_ttl_seconds: 86400,
        },
        storage: {
          database: { kind: "sqlite" as const, sqlite: { path: join(tmpDir, "obs.db") } },
          cache: { kind: "memory" as const },
          object: { kind: "filesystem" as const },
          retention: { deleted_project_grace_days: 30 },
        },
      } as Partial<AppConfig>);

      result = await bootstrapServerApp({
        config,
        baseSystemPrompt: "test",
        baseDir: tmpDir,
      });

      expect(result.store).toBeDefined();
      expect(result.observability?.adminAuth.username).toBe("admin");
    } finally {
      delete process.env.AICR_ADMIN_USERNAME;
      delete process.env.AICR_ADMIN_PASSWORD;
      if (result?.sessionStore) {
        await result.sessionStore.close();
      }
      if (result?.store) {
        (await closeStoreDb(result.store));
      }
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("bootstrapServerApp rejects a postgres observability store without a resolvable URL", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "aicr-bootstrap-postgres-"));
    process.env.AICR_ADMIN_USERNAME = "admin";
    process.env.AICR_ADMIN_PASSWORD = "secret";
    try {
      const config = makeConfig({
        admin: {
          username_env: "AICR_ADMIN_USERNAME",
          password_env: "AICR_ADMIN_PASSWORD",
          session_ttl_seconds: 86400,
        },
        storage: {
          database: { kind: "postgres" as const, sqlite: { path: join(tmpDir, "obs.db") }, postgres: { url_env: "DATABASE_URL" } },
          cache: { kind: "memory" as const },
          object: { kind: "filesystem" as const },
          retention: { deleted_project_grace_days: 30 },
        },
      } as Partial<AppConfig>);

      await expect(bootstrapServerApp({ config, baseSystemPrompt: "test", baseDir: tmpDir })).rejects.toThrow(
        "storage.database.kind 'postgres' requires storage.database.postgres.url_env to resolve to a PostgreSQL URL.",
      );
    } finally {
      delete process.env.AICR_ADMIN_USERNAME;
      delete process.env.AICR_ADMIN_PASSWORD;
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it.each([false, true])("preserves injected worker lifecycle (injected=%s) when the IM store is opened", async injected => {
    const tmpDir = await mkdtemp(join(tmpdir(), "aicr-bootstrap-im-worker-"));
    vi.stubEnv("AICR_IM_WORKER_TEST_USER", "admin");
    vi.stubEnv("AICR_IM_WORKER_TEST_PASSWORD", "synthetic");
    let result: Awaited<ReturnType<typeof bootstrapServerApp>> | undefined;
    try {
      const config = makeConfig({
        admin: { username_env: "AICR_IM_WORKER_TEST_USER", password_env: "AICR_IM_WORKER_TEST_PASSWORD" },
        storage: { database: { kind: "sqlite", sqlite: { path: join(tmpDir, "obs.db") } },
          cache: { kind: "memory" }, object: { kind: "filesystem" }, retention: { deleted_project_grace_days: 7 } },
      } as Partial<AppConfig>);
      result = await bootstrapServerApp({ config, baseSystemPrompt: "test", baseDir: tmpDir,
        ...(injected ? { jobHandler: vi.fn(async () => {}) } : {}) });
      expect(result.worker?.isRunning()).toBe(!injected);
      await result.beginDrain?.();
      expect(result.worker?.isRunning()).toBe(false);
    } finally {
      await result?.closeAutoCommit?.();
      await result?.sessionStore?.close();
      if (result?.store) await closeStoreDb(result.store);
      vi.unstubAllEnvs();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("sweeps expired admin sessions periodically and stops when the session store closes", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "aicr-bootstrap-sweep-"));
    process.env.AICR_ADMIN_USERNAME = "admin";
    process.env.AICR_ADMIN_PASSWORD = "secret";
    vi.useFakeTimers();
    let result: Awaited<ReturnType<typeof bootstrapServerApp>> | undefined;
    try {
      const config = makeConfig({
        admin: {
          username_env: "AICR_ADMIN_USERNAME",
          password_env: "AICR_ADMIN_PASSWORD",
        },
        storage: {
          database: { kind: "sqlite" as const, sqlite: { path: join(tmpDir, "obs.db") } },
          cache: { kind: "memory" as const },
          object: { kind: "filesystem" as const },
          retention: { deleted_project_grace_days: 7 },
        },
      } as Partial<AppConfig>);

      result = await bootstrapServerApp({ config, baseSystemPrompt: "test", baseDir: tmpDir });
      const sweepSpy = vi.spyOn(result.sessionStore!, "deleteExpiredAdminSessions");

      await vi.advanceTimersByTimeAsync(15 * 60 * 1000);
      expect(sweepSpy).toHaveBeenCalled();

      await result.sessionStore!.close();
      sweepSpy.mockClear();
      await vi.advanceTimersByTimeAsync(45 * 60 * 1000);
      expect(sweepSpy).not.toHaveBeenCalled();
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
      delete process.env.AICR_ADMIN_USERNAME;
      delete process.env.AICR_ADMIN_PASSWORD;
      if (result?.store) {
        (await closeStoreDb(result.store));
      }
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it.each([false, true])("stops the auto-commit expiry sweep before closing storage (in flight=%s)", async inFlight => {
    const tmpDir = await mkdtemp(join(tmpdir(), "aicr-bootstrap-queued-timeout-"));
    vi.useFakeTimers();
    let result: Awaited<ReturnType<typeof bootstrapServerApp>> | undefined;
    const release = Promise.withResolvers<void>();
    try {
      result = await bootstrapServerApp({ config: makeConfig({}), baseSystemPrompt: "test", baseDir: tmpDir });
      const expire = vi.spyOn(result.autoCommitStore!, "timeoutStaleBatches").mockImplementation(async () => {
        await release.promise;
        return [];
      });
      if (inFlight) await vi.advanceTimersByTimeAsync(30_000);
      let drained = false;
      const draining = result.beginDrain?.().then(() => { drained = true; });
      if (inFlight) {
        await vi.advanceTimersByTimeAsync(0);
        expect(expire).toHaveBeenCalledOnce();
        expect(drained).toBe(false);
      }
      release.resolve();
      await draining;
      await vi.advanceTimersByTimeAsync(600_000);
      expect(expire).toHaveBeenCalledTimes(inFlight ? 1 : 0);
    } finally {
      release.resolve();
      await result?.closeAutoCommit?.();
      if (result?.store) await closeStoreDb(result.store);
      vi.useRealTimers();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("releases opened stores in reverse order when the build fails after session store creation", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "aicr-bootstrap-failure-"));
    process.env.AICR_ADMIN_USERNAME = "admin";
    process.env.AICR_ADMIN_PASSWORD = "secret";
    // The queue sqlite path sits under a regular file: createQueueFromConfig
    // fails deterministically AFTER the session store was opened.
    await mkdir(tmpDir, { recursive: true });
    await writeFile(join(tmpDir, "blocked"), "x");
    const closeStoreDbMock = vi.mocked(closeStoreDb);
    const factoryMock = vi.mocked(createConfigStoreFromDatabaseConfig);
    const realFactory = factoryMock.getMockImplementation()!;
    closeStoreDbMock.mockClear();
    let sessionCloseCalls = 0;
    factoryMock.mockImplementationOnce(async (database, envLookup) => {
      const store = await realFactory(database, envLookup);
      const realClose = store.close;
      store.close = (() => {
        sessionCloseCalls += 1;
        return realClose.call(store);
      }) as typeof store.close;
      return store;
    });
    try {
      const config = makeConfig({
        admin: {
          username_env: "AICR_ADMIN_USERNAME",
          password_env: "AICR_ADMIN_PASSWORD",
        },
        queue: { kind: "sqlite", sqlite: { path: join(tmpDir, "blocked", "queue.sqlite") } } as AppConfig["queue"],
        storage: {
          database: { kind: "sqlite" as const, sqlite: { path: join(tmpDir, "obs.db") } },
          cache: { kind: "memory" as const },
          object: { kind: "filesystem" as const },
          retention: { deleted_project_grace_days: 7 },
        },
      } as Partial<AppConfig>);

      await expect(bootstrapServerApp({ config, baseSystemPrompt: "test", baseDir: tmpDir })).rejects.toThrow();
      expect(sessionCloseCalls).toBe(1);
      expect(closeStoreDbMock).toHaveBeenCalledTimes(1);
    } finally {
      delete process.env.AICR_ADMIN_USERNAME;
      delete process.env.AICR_ADMIN_PASSWORD;
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("bootstrapServerApp marks removed projects inactive but keeps them visible during grace period", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "aicr-bootstrap-project-cleanup-"));
    const dbPath = join(tmpDir, "obs.db");
    process.env.AICR_ADMIN_USERNAME = "admin";
    process.env.AICR_ADMIN_PASSWORD = "secret";
    let result: Awaited<ReturnType<typeof bootstrapServerApp>> | undefined;
    const seedStore = createStoreDb(dbPath);
    try {
      (await insertReviewRun(seedStore, {
        id: "run-active",
        eventId: "evt-active",
        workspaceId: "active-workspace",
        triggerName: "gitea-active",
        repoRef: "owner/active",
        provider: null,
        providerModel: null,
        status: "succeeded",
        startedAt: new Date(),
      }));
      (await insertReviewRun(seedStore, {
        id: "run-removed",
        eventId: "evt-removed",
        workspaceId: "removed-workspace",
        triggerName: "gitea-removed",
        repoRef: "owner/removed",
        provider: null,
        providerModel: null,
        status: "succeeded",
        startedAt: new Date(),
      }));
      (await closeStoreDb(seedStore));

      const config = makeConfig({
        admin: {
          username_env: "AICR_ADMIN_USERNAME",
          password_env: "AICR_ADMIN_PASSWORD",
          session_ttl_seconds: 86400,
        },
        storage: {
          database: { kind: "sqlite" as const, sqlite: { path: dbPath } },
          cache: { kind: "memory" as const },
          object: { kind: "filesystem" as const },
          retention: { deleted_project_grace_days: 30 },
        },
        workspaces: {
          cache: { max_total_gb: 50, eviction: "lru", ttl_days: 30 },
          defaults: {},
          instances: {
            "active-workspace": {
              source_repo: { trigger: "gitea-active", repo: "owner/active" },
            },
          },
        },
      } as Partial<AppConfig>);

      result = await bootstrapServerApp({
        config,
        baseSystemPrompt: "test",
        baseDir: tmpDir,
      });

      const projects = (await getProjectStats(result.store!));
      expect(projects.length).toBe(2);
      const byWorkspace = new Map(projects.map((p) => [p.workspaceId, p]));
      expect(byWorkspace.get("active-workspace")?.isActive).toBe(true);
      expect(byWorkspace.get("removed-workspace")?.isActive).toBe(false);
    } finally {
      delete process.env.AICR_ADMIN_USERNAME;
      delete process.env.AICR_ADMIN_PASSWORD;
      if (seedStore.sqlite.open) {
        (await closeStoreDb(seedStore));
      }
      if (result?.sessionStore) {
        await result.sessionStore.close();
      }
      if (result?.store) {
        (await closeStoreDb(result.store));
      }
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("bootstrapServerApp marks all projects inactive when workspace config is empty", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "aicr-bootstrap-empty-project-cleanup-"));
    const dbPath = join(tmpDir, "obs.db");
    process.env.AICR_ADMIN_USERNAME = "admin";
    process.env.AICR_ADMIN_PASSWORD = "secret";
    let result: Awaited<ReturnType<typeof bootstrapServerApp>> | undefined;
    const seedStore = createStoreDb(dbPath);
    try {
      (await insertReviewRun(seedStore, {
        id: "run-removed-a",
        eventId: "evt-removed-a",
        workspaceId: "removed-workspace-a",
        triggerName: "gitea-removed-a",
        repoRef: "owner/removed-a",
        provider: null,
        providerModel: null,
        status: "succeeded",
        startedAt: new Date(),
      }));
      (await insertReviewRun(seedStore, {
        id: "run-removed-b",
        eventId: "evt-removed-b",
        workspaceId: "removed-workspace-b",
        triggerName: "gitea-removed-b",
        repoRef: "owner/removed-b",
        provider: null,
        providerModel: null,
        status: "succeeded",
        startedAt: new Date(),
      }));
      (await closeStoreDb(seedStore));

      const config = makeConfig({
        admin: {
          username_env: "AICR_ADMIN_USERNAME",
          password_env: "AICR_ADMIN_PASSWORD",
          session_ttl_seconds: 86400,
        },
        storage: {
          database: { kind: "sqlite" as const, sqlite: { path: dbPath } },
          cache: { kind: "memory" as const },
          object: { kind: "filesystem" as const },
          retention: { deleted_project_grace_days: 30 },
        },
        workspaces: {
          cache: { max_total_gb: 50, eviction: "lru", ttl_days: 30 },
          defaults: {},
          instances: {},
        },
      } as Partial<AppConfig>);

      result = await bootstrapServerApp({
        config,
        baseSystemPrompt: "test",
        baseDir: tmpDir,
      });

      const projects = (await getProjectStats(result.store!));
      expect(projects.length).toBe(2);
      expect(projects.every((p) => p.isActive === false)).toBe(true);

      (await hardDeleteExpiredProjects(result.store!, 0));
      expect((await getProjectStats(result.store!)).length).toBe(0);
    } finally {
      delete process.env.AICR_ADMIN_USERNAME;
      delete process.env.AICR_ADMIN_PASSWORD;
      if (seedStore.sqlite.open) {
        (await closeStoreDb(seedStore));
      }
      if (result?.sessionStore) {
        await result.sessionStore.close();
      }
      if (result?.store) {
        (await closeStoreDb(result.store));
      }
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("bootstrapServerApp expands git auto-commit receipts through a workspace-local clone", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "aicr-bootstrap-autocommit-git-"));
    let result: Awaited<ReturnType<typeof bootstrapServerApp>> | undefined;
    try {
      const git = (args: readonly string[], cwd: string): string =>
        execFileSync("git", [...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      const workDir = join(tmpDir, "remote-work");
      const remotesRoot = join(tmpDir, "remotes");
      await mkdir(join(remotesRoot, "owent"), { recursive: true });
      await mkdir(workDir, { recursive: true });
      git(["init", "-b", "main"], workDir);
      git(["config", "user.email", "ci@example.com"], workDir);
      git(["config", "user.name", "CI Bot"], workDir);
      await writeFile(join(workDir, "a.txt"), "one\n", "utf8");
      git(["add", "a.txt"], workDir);
      git(["commit", "-m", "c1"], workDir);
      await writeFile(join(workDir, "a.txt"), "two\n", "utf8");
      git(["commit", "-am", "c2"], workDir);
      const base = git(["rev-parse", "HEAD~1"], workDir).trim();
      const head = git(["rev-parse", "HEAD"], workDir).trim();
      git(["clone", "--bare", workDir, join(remotesRoot, "owent", "example.git")], tmpDir);

      // The metadata adapter must clone from <base_url>/<repo>.git into the
      // per-workspace source root — never process cwd. Two workspaces watching
      // the same trigger+repo must each get their own clone; the adapter cache
      // is keyed by workspace so neither reuses the other's directory. The
      // exclusion rule marks every member excluded so expansion is proven
      // without any batch reaching the LLM.
      const config = makeConfig({
        triggers: [
          {
            name: "gitea-internal",
            kind: "gitea",
            base_url: remotesRoot.replace(/\\/g, "/"),
            token_env: "GITEA_TOKEN",
            webhook_secret_env: "GITEA_SECRET",
          },
        ],
        review: {
          ...makeConfig().review,
          auto_commit: {
            delay_seconds: 0,
            exclude_sources: [
              { id: "all", vcs: "git", match: { author_name: { glob: "CI Bot" } } },
            ],
          },
        },
        workspaces: {
          cache: { max_total_gb: 50, eviction: "lru", ttl_days: 30 },
          defaults: {},
          instances: {
            "test-workspace": {
              source_repo: { trigger: "gitea-internal", repo: "owent/example" },
            },
            "test-workspace-2": {
              source_repo: { trigger: "gitea-internal", repo: "owent/example" },
            },
          },
        },
      } as Partial<AppConfig>);

      result = await bootstrapServerApp({
        config,
        baseSystemPrompt: "test",
        baseDir: tmpDir,
      });

      const accepted = await result.autoCommit!.accept({
        provider: "gitea",
        eventName: "push",
        reviewEvent: createReviewEvent({
          triggerName: "gitea-internal",
          provider: "gitea",
          workspaceId: "test-workspace",
          targetKind: "push",
          repoRef: "owent/example",
          baseSha: base,
          headSha: head,
          branch: "main",
          author: {},
          reason: "gitea:push",
        }),
        now: Date.now(),
      });
      expect(accepted.duplicate).toBe(false);
      const acceptedSecond = await result.autoCommit!.accept({
        provider: "gitea",
        eventName: "push",
        reviewEvent: createReviewEvent({
          triggerName: "gitea-internal",
          provider: "gitea",
          workspaceId: "test-workspace-2",
          targetKind: "push",
          repoRef: "owent/example",
          baseSha: base,
          headSha: head,
          branch: "main",
          author: {},
          reason: "gitea:push",
        }),
        now: Date.now(),
      });
      expect(acceptedSecond.duplicate).toBe(false);

      const waitForExpansion = async (streamId: string, receiptSeq: number): Promise<number> => {
        const deadline = Date.now() + 30000;
        let coverageCursor = 0;
        while (Date.now() < deadline) {
          const headRow = await result!.autoCommitStore!.readStreamHead(streamId);
          coverageCursor = headRow?.coverageCursor ?? 0;
          if (coverageCursor >= receiptSeq) {
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 250));
        }
        return coverageCursor;
      };
      expect(
        await waitForExpansion(accepted.receipt.streamId, accepted.receipt.receiptSeq),
      ).toBeGreaterThanOrEqual(accepted.receipt.receiptSeq);
      expect(
        await waitForExpansion(acceptedSecond.receipt.streamId, acceptedSecond.receipt.receiptSeq),
      ).toBeGreaterThanOrEqual(acceptedSecond.receipt.receiptSeq);

      const receipt = await result.autoCommitStore!.getReceipt(accepted.receipt.receiptId);
      expect(receipt?.receipt.metadataTerminalError).toBeNull();
      const receiptSecond = await result.autoCommitStore!.getReceipt(acceptedSecond.receipt.receiptId);
      expect(receiptSecond?.receipt.metadataTerminalError).toBeNull();
      const cloneDir = join(tmpDir, "workspaces", "test-workspace", "source", "owent_example");
      const cloneDirSecond = join(tmpDir, "workspaces", "test-workspace-2", "source", "owent_example");
      expect(existsSync(join(cloneDir, ".git"))).toBe(true);
      expect(existsSync(join(cloneDirSecond, ".git"))).toBe(true);
      expect(cloneDir).not.toBe(cloneDirSecond);
    } finally {
      if (result?.closeAutoCommit) {
        await result.closeAutoCommit();
      }
      if (result?.sessionStore) {
        await result.sessionStore.close();
      }
      if (result?.store) {
        (await closeStoreDb(result.store));
      }
      await rm(tmpDir, { recursive: true, force: true });
    }
  }, 60000);

  it("bootstrapServerApp does not initialize store when admin auth env vars are missing", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "aicr-bootstrap-no-obs-"));
    delete process.env.AICR_ADMIN_USERNAME;
    delete process.env.AICR_ADMIN_PASSWORD;
    try {
      const config = makeConfig();

      const result = await bootstrapServerApp({
        config,
        baseSystemPrompt: "test",
        baseDir: tmpDir,
      });

      expect(result.store).toBeUndefined();
      expect(result.observability).toBeUndefined();
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("initializes store when model_catalog sqlite backend is enabled even without admin auth", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "aicr-bootstrap-catalog-"));
    delete process.env.AICR_ADMIN_USERNAME;
    delete process.env.AICR_ADMIN_PASSWORD;
    try {
      const dbPath = join(tmpDir, "aicr.sqlite");
      const config = makeConfig({
        storage: {
          database: { kind: "sqlite", sqlite: { path: dbPath } },
          cache: { kind: "memory" },
          object: { kind: "filesystem", filesystem: { root: join(tmpDir, "objects") } },
          retention: { deleted_project_grace_days: 30 },
        } as Partial<AppConfig>,
        llm: {
          providers: [
            { id: "openai-prod", kind: "openai_compatible", base_url: "https://api.openai.com/v1", api_key_env: "OPENAI_API_KEY", catalog_provider: "openai" },
          ],
          default_model_chain: "default",
          model_chain: { default: [{ provider: "openai-prod", model: "gpt-4o", role: "heavy" }] },
          model_catalog: {
            enabled: true,
            source_url: "https://models.dev/api.json",
            refresh_interval_hours: 24,
            fetch_timeout_ms: 10000,
            offline: true,
            apply_to_model_spec: true,
            cache: { backend: "sqlite" },
            overrides: {},
          },
        } as Partial<AppConfig>,
      });

      const result = await bootstrapServerApp({
        config,
        baseSystemPrompt: "test",
        baseDir: tmpDir,
      });

      expect(result.store).toBeDefined();
      expect(result.observability).toBeUndefined();
      if (result.store) {
        (await closeStoreDb(result.store));
      }
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("does not initialize store when model_catalog uses memory backend", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "aicr-bootstrap-catalog-mem-"));
    delete process.env.AICR_ADMIN_USERNAME;
    delete process.env.AICR_ADMIN_PASSWORD;
    try {
      const config = makeConfig({
        llm: {
          providers: [
            { id: "openai-prod", kind: "openai_compatible", base_url: "https://api.openai.com/v1", api_key_env: "OPENAI_API_KEY" },
          ],
          default_model_chain: "default",
          model_chain: { default: [{ provider: "openai-prod", model: "gpt-4o", role: "heavy" }] },
          model_catalog: {
            enabled: true,
            source_url: "https://models.dev/api.json",
            refresh_interval_hours: 24,
            fetch_timeout_ms: 10000,
            offline: true,
            apply_to_model_spec: true,
            cache: { backend: "memory" },
            overrides: {},
          },
        } as Partial<AppConfig>,
      });

      const result = await bootstrapServerApp({
        config,
        baseSystemPrompt: "test",
        baseDir: tmpDir,
      });

      expect(result.store).toBeUndefined();
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("rejects redis model_catalog backend when storage.cache.redis url_env is unresolved", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "aicr-bootstrap-catalog-redis-missing-"));
    delete process.env.AICR_ADMIN_USERNAME;
    delete process.env.AICR_ADMIN_PASSWORD;
    delete process.env.REDIS_URL;
    try {
      const config = makeConfig({
        storage: {
          database: { kind: "sqlite", sqlite: { path: join(tmpDir, "aicr.sqlite") } },
          cache: { kind: "redis", redis: { url_env: "REDIS_URL" } },
          object: { kind: "filesystem", filesystem: { root: join(tmpDir, "objects") } },
          retention: { deleted_project_grace_days: 30 },
        } as Partial<AppConfig>,
        llm: {
          providers: [
            { id: "openai-prod", kind: "openai_compatible", base_url: "https://api.openai.com/v1", api_key_env: "OPENAI_API_KEY" },
          ],
          default_model_chain: "default",
          model_chain: { default: [{ provider: "openai-prod", model: "gpt-4o-mini", role: "heavy" }] },
          model_catalog: {
            enabled: true,
            source_url: "https://models.dev/api.json",
            refresh_interval_hours: 24,
            fetch_timeout_ms: 10000,
            offline: true,
            apply_to_model_spec: true,
            cache: { backend: "redis" },
            overrides: {},
          },
        } as Partial<AppConfig>,
      });

      await expect(
        bootstrapServerApp({ config, baseSystemPrompt: "test", baseDir: tmpDir }),
      ).rejects.toThrow(/url_env.*Redis URL/);
      expect(redisMock.instances).toHaveLength(0);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("uses redis model_catalog backend for bootstrap model enrichment", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "aicr-bootstrap-catalog-redis-"));
    delete process.env.AICR_ADMIN_USERNAME;
    delete process.env.AICR_ADMIN_PASSWORD;
    process.env.REDIS_URL = "redis://catalog-test";
    try {
      const config = makeConfig({
        storage: {
          database: { kind: "sqlite", sqlite: { path: join(tmpDir, "aicr.sqlite") } },
          cache: { kind: "redis", redis: { url_env: "REDIS_URL", key_prefix: "catalog-test:" } },
          object: { kind: "filesystem", filesystem: { root: join(tmpDir, "objects") } },
          retention: { deleted_project_grace_days: 30 },
        } as Partial<AppConfig>,
        llm: {
          providers: [
            { id: "openai-prod", kind: "openai_compatible", base_url: "https://api.openai.com/v1", api_key_env: "OPENAI_API_KEY", catalog_provider: "openai" },
          ],
          default_model_chain: "default",
          model_chain: { default: [{ provider: "openai-prod", model: "gpt-4o-mini", role: "heavy" }] },
          model_catalog: {
            enabled: true,
            source_url: "https://models.dev/api.json",
            refresh_interval_hours: 24,
            fetch_timeout_ms: 10000,
            offline: true,
            apply_to_model_spec: true,
            cache: { backend: "redis" },
            overrides: {},
          },
        } as Partial<AppConfig>,
      });

      const result = await bootstrapServerApp({ config, baseSystemPrompt: "test", baseDir: tmpDir });

      expect(result.reviewOrchestration?.model.contextWindow).toBe(128000);
      expect(result.reviewOrchestration?.model.catalogSource).toBe("bundled");
      expect(redisMock.instances).toHaveLength(1);
      expect(redisMock.instances[0]!.connectCount).toBe(1);
      expect(redisMock.instances[0]!.quitCount).toBe(0);
      expect(redisMock.stores.get("redis://catalog-test")?.has("catalog-test:model-catalog:entry:openai%2Fgpt-4o-mini")).toBe(true);
      await result.closeAutoCommit?.();
      expect(redisMock.instances[0]!.quitCount).toBe(1);
    } finally {
      delete process.env.REDIS_URL;
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});

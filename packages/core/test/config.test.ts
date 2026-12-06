import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  appConfigSchema,
  loadConfigFile,
  loadWorkspaceConfigFile,
  mergeConfigLayers,
  resolveWorkspaceConfig,
  routingRuleSchema,
  workspaceConfigFileSchema,
  workspaceRootKeys,
} from "../src/config.js";

describe("mergeConfigLayers", () => {
  it("validates the global improvement loop model and directory independently", () => {
    const llm = {
      providers: [{ id: "local", kind: "openai_compatible", base_url: "http://127.0.0.1:1234/v1" }],
      model_chain: { default: [{ provider: "local", model: "diagnostic", role: "any" }] },
    };
    const improvement_loop = { model_chain: "default", knowledge_dir: "data/agent-improvement" };
    expect(appConfigSchema.parse({ llm, agent: { improvement_loop } }).agent.improvement_loop).toEqual(improvement_loop);
    const raisedLimit = { ...improvement_loop, max_knowledge_mib: 384 };
    expect(appConfigSchema.parse({ llm, agent: { improvement_loop: raisedLimit } }).agent.improvement_loop).toEqual(raisedLimit);
    for (const max_knowledge_mib of [0, -1, 1.5, "256", Number.MAX_SAFE_INTEGER]) {
      expect(appConfigSchema.safeParse({ llm, agent: { improvement_loop: { ...improvement_loop, max_knowledge_mib } } }).success).toBe(false);
    }
    expect(appConfigSchema.safeParse({ agent: { improvement_loop: { knowledge_dir: "data/agent-improvement" } } }).success).toBe(true);
    expect(appConfigSchema.safeParse({ llm, agent: { improvement_loop: { ...improvement_loop, model_chain: "missing" } } }).success).toBe(false);
    expect(appConfigSchema.safeParse({ llm, agent: { improvement_loop: { ...improvement_loop, knowledge_dir: " " } } }).success).toBe(false);
  });

  it.each(["kilo", "opencode", "zoo", "copilot-cli", "claude-code", "pi", "oh-my-pi", "native-llm"])(
    "rejects the retired %s Agent at each active config layer",
    (kind) => {
      const agent = { default: kind };
      expect(appConfigSchema.safeParse({ agent }).success).toBe(false);
      expect(appConfigSchema.safeParse({ workspaces: { defaults: { agent } } }).success).toBe(false);
      expect(appConfigSchema.safeParse({ workspaces: { instances: { fixture: { agent } } } }).success).toBe(false);
      expect(routingRuleSchema.safeParse({ id: "fixture", workspace: "fixture", analysis: { agent } }).success).toBe(false);
    },
  );

  it("rejects the retired sequential task policy at each config layer", () => {
    const review = { routing: { long_task: { enabled: false } } };
    expect(appConfigSchema.safeParse({ review }).success).toBe(false);
    expect(appConfigSchema.safeParse({ workspaces: { defaults: { review } } }).success).toBe(false);
    expect(appConfigSchema.safeParse({ workspaces: { instances: { fixture: { review } } } }).success).toBe(false);
    expect(routingRuleSchema.safeParse({ id: "fixture", workspace: "fixture", analysis: { review } }).success).toBe(false);
  });

  it("deep merges defaults, system config, and workspace overrides", () => {
    const merged = mergeConfigLayers(
      {
        agent: {
          default: "builtin",
          sandbox: {
            kind: "docker",
            engine: "auto",
          },
        },
        workspaces: {
          cache: {
            max_total_gb: 50,
            eviction: "lru",
            ttl_days: 30,
          },
          defaults: {
            review: {
              commit_strategy: "aggregate",
            },
          },
          instances: {},
        },
      },
      {
        agent: {
          timeout_seconds: 900,
        },
        outputs: {
          template_engine: "handlebars",
        },
      },
      {
        workspaces: {
          instances: {
            "gitea-internal-owent-example": {
              agent: {
                default: "builtin",
              },
              review: {
                exclude: ["docs/**"],
              },
            },
          },
        },
      },
    );

    expect(merged.agent.default).toBe("builtin");
    expect(merged.agent.timeout_seconds).toBe(900);
    expect(merged.workspaces.instances["gitea-internal-owent-example"]?.agent?.default).toBe(
      "builtin",
    );
    expect(merged.workspaces.cache.max_total_gb).toBe(50);
    expect(merged.outputs.template_engine).toBe("handlebars");
  });

  it("rejects deprecated workspace keys at the top level", () => {
    const result = appConfigSchema.safeParse({
      workspaces: {
        cache: {
          max_total_gb: 50,
          eviction: "lru",
          ttl_days: 30,
        },
        legacyWorkspace: {},
      },
    });

    expect(result.success).toBe(false);
  });

  it.each(workspaceRootKeys)(
    "rejects reserved workspace_id %s under workspaces.instances (Plan §3.10 D14)",
    (reservedId) => {
      const result = appConfigSchema.safeParse({
        workspaces: {
          instances: {
            [reservedId]: {},
          },
        },
      });

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.issues.some((issue) => issue.path.includes("instances"))).toBe(true);
      }
    },
  );

  it("applies built-in defaults when given an empty config", () => {
    const merged = mergeConfigLayers({});

    // The empty sandbox retains H04 auto-detection; no kind or engine is invented.
    expect(merged).toEqual({
      storage: {
        database: { kind: "sqlite", migrate: "auto", sqlite: { path: "/app/data/aicr.sqlite" } },
        cache: { kind: "memory" },
        object: { kind: "filesystem", filesystem: { root: "/app/data/objects" } },
        retention: { deleted_project_grace_days: 30 },
      },
      admin: {
        username_env: "AICR_ADMIN_USERNAME",
        password_env: "AICR_ADMIN_PASSWORD",
        session_ttl_seconds: 86400,
      },
      config_sources: {
        database: { enabled: false, backend: "storage", namespace: "default" },
        runtime: { refresh_interval_seconds: 5 },
      },
      server: { port: 8080, hostname: "0.0.0.0", trust_proxy: false },
      llm: {
        providers: [],
        model_chain: {},
        default_model_chain: "default",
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
      triggers: [],
      outputs: { template_engine: "handlebars", templates: {}, channels: [] },
      prompts: { system: {} },
      queue: { kind: "memory" },
      agent: {
        default: "builtin",
        timeout_seconds: 1800,
        auto_approve: true,
        sandbox: {},
        context_compaction: { auto: true, prune: true },
        web_search: { enabled: false, providers: [], exclude: [], credentials: {} },
      },
      review: {
        incremental: true,
        skip_lgtm: true,
        languages_auto_detect: true,
        include: ["**/*"],
        exclude: ["**/vendor/**", "**/*.min.js", "**/*.lock"],
        max_files: 2000,
        max_patch_bytes: 20_971_520,
        output_language: "zh-CN",
        commit_strategy: "aggregate",
      },
      workspaces: {
        cache: { max_total_gb: 50, eviction: "lru", ttl_days: 30 },
        defaults: {},
        instances: {},
      },
    });
  });

  it("replaces arrays wholesale instead of concatenating during merge", () => {
    const merged = mergeConfigLayers(
      {
        triggers: [{ name: "gitea-internal", kind: "gitea" }],
      },
      {
        triggers: [{ name: "github-saas", kind: "github" }],
      },
    );

    expect(merged.triggers).toHaveLength(1);
    expect(merged.triggers[0]?.name).toBe("github-saas");
  });

  it("rejects an unknown sandbox kind in workspace overrides", () => {
    const result = appConfigSchema.safeParse({
      workspaces: {
        instances: {
          example: {
            sandbox: { kind: "vm-magic" },
          },
        },
      },
    });

    expect(result.success).toBe(false);
  });

  it("accepts the forgejo trigger kind alias for Gitea-compatible deployments", () => {
    const merged = mergeConfigLayers({
      triggers: [{ name: "forgejo-community", kind: "forgejo" }],
    });

    expect(merged.triggers[0]?.kind).toBe("forgejo");
  });

  it("loads an empty YAML file as the default config", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-config-"));
    const filePath = join(tempDir, "config.yaml");

    try {
      await writeFile(filePath, "\n", "utf8");

      const loaded = await loadConfigFile(filePath);

      expect(loaded.agent.default).toBe("builtin");
      expect(loaded.outputs.template_engine).toBe("handlebars");
      expect(loaded.workspaces.instances).toEqual({});
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("rejects a YAML document whose root is not an object", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-config-"));
    const filePath = join(tempDir, "config.yaml");

    try {
      await writeFile(filePath, "- not-an-object\n", "utf8");

      await expect(loadConfigFile(filePath)).rejects.toThrow(
        "Config file root must be a YAML mapping/object.",
      );
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("merges multiple workspace instances independently", () => {
    const merged = mergeConfigLayers(
      {
        workspaces: {
          instances: {
            "ws-a": {
              agent: { default: "builtin" },
              review: { commit_strategy: "aggregate" as const },
            },
          },
        },
      },
      {
        workspaces: {
          instances: {
            "ws-b": {
              agent: { default: "builtin" },
              sandbox: { kind: "docker" as const },
            },
          },
        },
      },
    );

    expect(merged.workspaces.instances["ws-a"]?.agent?.default).toBe("builtin");
    expect(merged.workspaces.instances["ws-b"]?.agent?.default).toBe("builtin");
    expect(merged.workspaces.instances["ws-b"]?.sandbox?.kind).toBe("docker");
  });

  it("accepts all LLM provider kinds from docs/ai/architecture.md §3.7.3", () => {
    const providerKinds = [
      "openai_compatible",
      "azure_openai",
      "anthropic",
      "vertex_ai",
      "bedrock",
      "google_ai_studio",
      "ollama",
      "copilot",
    ];

    for (const kind of providerKinds) {
      const result = appConfigSchema.safeParse({
        llm: {
          providers: [{ id: `test-${kind}`, kind }],
        },
      });
      expect(result.success).toBe(true);
    }
  });

  it("rejects an LLM provider with an unknown kind", () => {
    const result = appConfigSchema.safeParse({
      llm: {
        providers: [{ id: "bad", kind: "unknown_provider" }],
      },
    });

    expect(result.success).toBe(false);
  });

  it("accepts all queue kinds from docs/ai/architecture.md §3.10", () => {
    const queueKinds = ["memory", "sqlite", "redis", "rabbitmq"];

    for (const kind of queueKinds) {
      const result = appConfigSchema.safeParse({ queue: { kind } });
      expect(result.success).toBe(true);
    }
  });

  it("rejects an unknown queue kind", () => {
    const result = appConfigSchema.safeParse({ queue: { kind: "kafka" } });
    expect(result.success).toBe(false);
  });

  it("accepts queue.sqlite config from docs/ai/architecture.md §3.10", () => {
    const result = appConfigSchema.safeParse({
      queue: {
        kind: "sqlite",
        sqlite: { path: "data/queue.sqlite", lock_ttl_seconds: 300 },
      },
    });
    expect(result.success).toBe(true);
  });

  it("accepts all output template engine options", () => {
    for (const engine of ["handlebars", "eta"]) {
      const result = appConfigSchema.safeParse({
        outputs: { template_engine: engine },
      });
      expect(result.success).toBe(true);
    }
  });

  it("deep merges nested objects across layers", () => {
    const merged = mergeConfigLayers(
      {
        agent: {
          default: "builtin",
          timeout_seconds: 600,
          sandbox: { kind: "docker" as const, engine: "auto" as const },
        },
      },
      {
        agent: {
          timeout_seconds: 900,
        },
      },
    );

    expect(merged.agent.default).toBe("builtin");
    expect(merged.agent.timeout_seconds).toBe(900);
    expect(merged.agent.sandbox.kind).toBe("docker");
  });

  it("rejects non-positive timeout_seconds", () => {
    const result = appConfigSchema.safeParse({
      agent: { timeout_seconds: 0 },
    });

    expect(result.success).toBe(false);
  });

  it("accepts zoo as an agent default", () => {
    const result = appConfigSchema.safeParse({
      agent: { default: "builtin" },
    });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.agent.default).toBe("builtin");
    }
  });

  it("rejects the removed legacy agent kind", () => {
    const result = appConfigSchema.safeParse({
      agent: { default: "roo" },
    });

    expect(result.success).toBe(false);
  });

  it("rejects non-positive max_total_gb", () => {
    const result = appConfigSchema.safeParse({
      workspaces: {
        cache: { max_total_gb: -1 },
      },
    });

    expect(result.success).toBe(false);
  });

  it("handles mergeValue with undefined override values", () => {
    const merged = mergeConfigLayers(
      { agent: { default: "builtin" } },
      { agent: { default: undefined } },
    );

    expect(merged.agent.default).toBe("builtin");
  });

  it("replaces arrays wholesale when override has a different array", () => {
    const merged = mergeConfigLayers(
      { llm: { providers: [{ id: "a", kind: "openai_compatible" }] } },
      { llm: { providers: [{ id: "b", kind: "anthropic" }] } },
    );

    expect(merged.llm.providers).toHaveLength(1);
    expect(merged.llm.providers[0]!.id).toBe("b");
  });

  it("preserves primitive values when override is a primitive", () => {
    const merged = mergeConfigLayers(
      { review: { incremental: true } },
      { review: { incremental: false } },
    );

    expect(merged.review.incremental).toBe(false);
  });

  it("loads a full YAML config file with all sections", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-config-full-"));
    const filePath = join(tempDir, "config.yaml");

    try {
      await writeFile(
        filePath,
        [
          "llm:",
          "  providers:",
          "    - { id: test-openai, kind: openai_compatible, base_url: https://api.openai.com/v1 }",
          "triggers:",
          "  - { name: gitea-test, kind: gitea }",
          "outputs:",
          "  template_engine: handlebars",
          "  channels:",
          "    - { name: gitea-pr, kind: gitea_pr_review }",
          "queue:",
          "  kind: memory",
          "agent:",
          "  default: builtin",
          "  timeout_seconds: 300",
          "  auto_approve: true",
          "review:",
          "  incremental: true",
          "  skip_lgtm: true",
        ].join("\n"),
        "utf8",
      );

      const loaded = await loadConfigFile(filePath);

      expect(loaded.llm.providers).toHaveLength(1);
      expect(loaded.llm.providers[0]!.id).toBe("test-openai");
      expect(loaded.triggers).toHaveLength(1);
      expect(loaded.agent.timeout_seconds).toBe(300);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("rejects a YAML document with non-object root (list)", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-config-null-"));
    const filePath = join(tempDir, "config.yaml");

    try {
      await writeFile(filePath, "- not-an-object\n", "utf8");
      await expect(loadConfigFile(filePath)).rejects.toThrow(
        "Config file root must be a YAML mapping/object.",
      );
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("accepts an empty YAML file (null root) as default config", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-config-empty-"));
    const filePath = join(tempDir, "config.yaml");

    try {
      await writeFile(filePath, "\n", "utf8");
      const loaded = await loadConfigFile(filePath);
      expect(loaded.agent.default).toBe("builtin");
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("accepts all sandbox kinds from docs/ai/architecture.md §3.8", () => {
    const sandboxKinds = ["native", "docker", "podman", "docker_socket", "k8s_pod", "firecracker"] as const;

    for (const kind of sandboxKinds) {
      const result = appConfigSchema.safeParse({
        agent: { sandbox: { kind } },
      });
      expect(result.success).toBe(true);
    }
  });

  it("accepts all sandbox engine options from docs/ai/architecture.md §3.8", () => {
    const engines = ["auto", "docker", "podman"] as const;

    for (const engine of engines) {
      const result = appConfigSchema.safeParse({
        agent: { sandbox: { engine } },
      });
      expect(result.success).toBe(true);
    }
  });

  it("accepts workspace instances with optional fields omitted", () => {
    const result = appConfigSchema.safeParse({
      workspaces: {
        instances: {
          "minimal-workspace": {},
        },
      },
    });

    expect(result.success).toBe(true);
  });

  it("accepts workspace instances with source_repo", () => {
    const result = appConfigSchema.safeParse({
      workspaces: {
        instances: {
          "my-workspace": {
            source_repo: { trigger: "gitea-internal", repo: "owent/example" },
          },
        },
      },
    });

    expect(result.success).toBe(true);
  });

  it("accepts workspace instances with outputs routing", () => {
    const result = appConfigSchema.safeParse({
      workspaces: {
        instances: {
          "my-workspace": {
            outputs: {
              line_comments: ["gitea-pr-internal"],
              summary: ["feishu-team-a"],
            },
          },
        },
      },
    });

    expect(result.success).toBe(true);
  });

  it("accepts all trigger kinds from docs/ai/architecture.md §3.1", () => {
    const triggerKinds = [
      "gitea",
      "forgejo",
      "github",
      "gitlab",
      "p4",
      "svn",
      "scheduled",
      "manual",
    ];

    for (const kind of triggerKinds) {
      const result = appConfigSchema.safeParse({
        triggers: [{ name: `test-${kind}`, kind }],
      });
      expect(result.success).toBe(true);
    }
  });

  describe("GitHub App auth (M12 §3.2.1)", () => {
    it("accepts a github trigger with app auth using app_id and private_key_env", () => {
      const result = appConfigSchema.safeParse({
        triggers: [
          {
            name: "github-app",
            kind: "github",
            app: {
              app_id: "123456",
              private_key_env: "AICR_GITHUB_APP_PRIVATE_KEY",
            },
          },
        ],
      });

      expect(result.success).toBe(true);
    });

    it("accepts a github trigger with app auth using client_id, private_key_path and installation_id", () => {
      const result = appConfigSchema.safeParse({
        triggers: [
          {
            name: "github-app",
            kind: "github",
            app: {
              client_id: "Iv1.0123456789abcdef",
              private_key_path: "/run/secrets/github-app.pem",
              installation_id: "7890123",
            },
          },
        ],
      });

      expect(result.success).toBe(true);
    });

    it("accepts a github trigger with app_id as a numeric value", () => {
      const result = appConfigSchema.safeParse({
        triggers: [
          {
            name: "github-app",
            kind: "github",
            app: {
              app_id: 123456,
              private_key_env: "AICR_GITHUB_APP_PRIVATE_KEY",
            },
          },
        ],
      });

      expect(result.success).toBe(true);
    });

    it("accepts a github trigger with token_env and no app (existing PAT path)", () => {
      const result = appConfigSchema.safeParse({
        triggers: [
          {
            name: "github-pat",
            kind: "github",
            token_env: "AICR_GITHUB_TOKEN",
          },
        ],
      });

      expect(result.success).toBe(true);
    });

    it("rejects a github trigger that specifies both token_env and app", () => {
      const result = appConfigSchema.safeParse({
        triggers: [
          {
            name: "github-app",
            kind: "github",
            token_env: "AICR_GITHUB_TOKEN",
            app: {
              app_id: "123456",
              private_key_env: "AICR_GITHUB_APP_PRIVATE_KEY",
            },
          },
        ],
      });

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.issues.some((i) => /mutually exclusive/iu.test(i.message))).toBe(true);
      }
    });

    it("rejects a github trigger with app but no app_id or client_id", () => {
      const result = appConfigSchema.safeParse({
        triggers: [
          {
            name: "github-app",
            kind: "github",
            app: {
              private_key_env: "AICR_GITHUB_APP_PRIVATE_KEY",
            },
          },
        ],
      });

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.issues.some((i) => /app_id or client_id/iu.test(i.message))).toBe(true);
      }
    });

    it("rejects a github trigger with app but no private_key_env or private_key_path", () => {
      const result = appConfigSchema.safeParse({
        triggers: [
          {
            name: "github-app",
            kind: "github",
            app: {
              app_id: "123456",
            },
          },
        ],
      });

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.issues.some((i) => /private_key_env or private_key_path/iu.test(i.message))).toBe(true);
      }
    });

    it("rejects a github trigger with app that has both private_key_env and private_key_path", () => {
      const result = appConfigSchema.safeParse({
        triggers: [
          {
            name: "github-app",
            kind: "github",
            app: {
              app_id: "123456",
              private_key_env: "AICR_GITHUB_APP_PRIVATE_KEY",
              private_key_path: "/run/secrets/github-app.pem",
            },
          },
        ],
      });

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.issues.some((i) => /only one of private_key, private_key_env or private_key_path/iu.test(i.message))).toBe(true);
      }
    });

    it("rejects app auth on a non-github trigger kind", () => {
      const result = appConfigSchema.safeParse({
        triggers: [
          {
            name: "gitea-app",
            kind: "gitea",
            app: {
              app_id: "123456",
              private_key_env: "AICR_GITHUB_APP_PRIVATE_KEY",
            },
          },
        ],
      });

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.issues.some((i) => /only supported for kind: github/iu.test(i.message))).toBe(true);
      }
    });

    it("rejects an empty app block (app: {})", () => {
      const result = appConfigSchema.safeParse({
        triggers: [
          {
            name: "github-app",
            kind: "github",
            app: {},
          },
        ],
      });

      expect(result.success).toBe(false);
    });
  });

  it("rejects workspace instances with unknown fields", () => {
    const result = appConfigSchema.safeParse({
      workspaces: {
        instances: {
          "my-workspace": {
            unknown_field: true,
          },
        },
      },
    });

    expect(result.success).toBe(false);
  });

  it("accepts LLM model chain entries with valid roles", () => {
    const result = appConfigSchema.safeParse({
      llm: {
        providers: [{ id: "openai-prod", kind: "openai_compatible" }],
        model_chain: {
          default: [
            { provider: "openai-prod", model: "gpt-4o-mini", role: "light" },
            { provider: "openai-prod", model: "gpt-4o", role: "heavy" },
            { provider: "ollama-local", model: "qwen2.5:14b", role: "any" },
          ],
        },
      },
    });

    expect(result.success).toBe(true);
  });

  it("rejects LLM model chain entries with invalid roles", () => {
    const result = appConfigSchema.safeParse({
      llm: {
        providers: [{ id: "openai-prod", kind: "openai_compatible" }],
        model_chain: {
          default: [
            { provider: "openai-prod", model: "gpt-4o", role: "super" },
          ],
        },
      },
    });

    expect(result.success).toBe(false);
  });

  it("rejects legacy fallback_chain keys renamed to model_chain", () => {
    const legacyPrimary = appConfigSchema.safeParse({
      llm: {
        providers: [{ id: "openai-prod", kind: "openai_compatible" }],
        fallback_chain: [
          { provider: "openai-prod", model: "gpt-4o", role: "heavy" },
        ],
      },
    });

    expect(legacyPrimary.success).toBe(false);
    if (!legacyPrimary.success) {
      expect(legacyPrimary.error.issues[0]?.message).toContain(
        "llm.fallback_chain was renamed to llm.model_chain",
      );
    }

    const legacyTriage = appConfigSchema.safeParse({
      llm: {
        providers: [{ id: "openai-prod", kind: "openai_compatible" }],
        model_chain: {
          default: [
            { provider: "openai-prod", model: "gpt-4o", role: "heavy" },
          ],
        },
        triage_fallback_chain: [
          { provider: "openai-prod", model: "gpt-4o-mini", role: "light" },
        ],
      },
    });

    expect(legacyTriage.success).toBe(false);
    if (!legacyTriage.success) {
      expect(legacyTriage.error.issues[0]?.message).toContain(
        "llm.triage_fallback_chain was renamed to llm.triage_model_chain",
      );
    }
  });

  it("accepts a dedicated triage model chain and leaves it undefined when absent", () => {
    const withChain = appConfigSchema.safeParse({
      llm: {
        providers: [{ id: "openai-prod", kind: "openai_compatible" }],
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
    });

    expect(withChain.success).toBe(true);
    if (withChain.success) {
      expect(withChain.data.llm.triage_model_chain).toBe("triage");
    }

    const withoutChain = appConfigSchema.safeParse({
      llm: {
        providers: [{ id: "openai-prod", kind: "openai_compatible" }],
        model_chain: {
          default: [
            { provider: "openai-prod", model: "gpt-4o", role: "heavy" },
          ],
        },
      },
    });

    expect(withoutChain.success).toBe(true);
    if (withoutChain.success) {
      expect(withoutChain.data.llm.triage_model_chain).toBeUndefined();
    }
  });

  it.each(["model_chain", "triage_model_chain"])("rejects legacy llm.%s arrays with migration guidance", (field) => {
    const result = appConfigSchema.safeParse({
      llm: {
        providers: [{ id: "openai-prod", kind: "openai_compatible" }],
        [field]: [
          { provider: "openai-prod", model: "gpt-4o-mini", role: "light" },
        ],
      },
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues[0]?.path).toEqual(["llm", field]);
      expect(result.error.issues[0]?.message).toBe(field === "model_chain"
        ? "llm.model_chain must be a mapping of group names to model lists; move the old array to llm.model_chain.default"
        : "Model chain references must be group names; move the model list into llm.model_chain.<group> and reference that group");
    }
  });

  it("merges named groups and workspace references without combining model lists", () => {
    const entry = { provider: "p", model: "review", role: "heavy" };
    const config = mergeConfigLayers({
      llm: { model_chain: { default: [entry], fast: [{ ...entry, model: "fast" }] } },
      workspaces: {
        defaults: { model_chain: "default", triage_model_chain: "fast" },
        instances: { one: {}, two: { model_chain: "fast", triage_model_chain: "default" } },
      },
    }, {
      llm: { model_chain: { fast: [{ ...entry, model: "replacement" }] } },
    });
    expect(config.llm.default_model_chain).toBe("default");
    expect(config.llm.model_chain.default).toEqual([entry]);
    expect(config.llm.model_chain.fast).toEqual([{ ...entry, model: "replacement" }]);
    expect(resolveWorkspaceConfig(config, "one")).toMatchObject({ model_chain: "default", triage_model_chain: "fast" });
    expect(resolveWorkspaceConfig(config, "two")).toMatchObject({ model_chain: "fast", triage_model_chain: "default" });
    expect(workspaceConfigFileSchema.parse({ model_chain: "fast", triage_model_chain: "default" }))
      .toEqual({ model_chain: "fast", triage_model_chain: "default" });
  });

  it.each([
    ["llm", "default_model_chain"],
    ["llm", "triage_model_chain"],
    ["workspaces", "defaults", "model_chain"],
    ["workspaces", "defaults", "triage_model_chain"],
    ["workspaces", "instances", "one", "model_chain"],
    ["workspaces", "instances", "one", "triage_model_chain"],
  ])("rejects unknown group references at %j", (...path) => {
    const config: Record<string, unknown> = {
      llm: { model_chain: { default: [{ provider: "p", model: "m", role: "any" }] } },
      workspaces: { defaults: {}, instances: { one: {} } },
    };
    let target = config;
    for (const part of path.slice(0, -1)) target = target[part] as Record<string, unknown>;
    target[path.at(-1)!] = "missing";
    const result = appConfigSchema.safeParse(config);
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues).toContainEqual(expect.objectContaining({ path, message: 'Model chain group "missing" is not defined in llm.model_chain' }));
    }
  });

  it.each([{ default: [] }, { "": [{ provider: "p", model: "m", role: "any" }] }, { " default ": [{ provider: "p", model: "m", role: "any" }] }])(
    "rejects empty groups and empty group names: %j", (groups) => {
      expect(appConfigSchema.safeParse({ llm: { model_chain: groups } }).success).toBe(false);
    },
  );

  it("selects a named global default without requiring a group literally named default", () => {
    const config = appConfigSchema.parse({ llm: {
      model_chain: { custom: [{ provider: "p", model: "m", role: "any" }] },
      default_model_chain: "custom",
    } });
    expect(config.llm.default_model_chain).toBe("custom");
    expect(config.llm.model_chain.default).toBeUndefined();
  });

  it("rejects named groups when the implicit default group does not exist", () => {
    const result = appConfigSchema.safeParse({
      llm: { model_chain: { custom: [{ provider: "p", model: "m", role: "any" }] } },
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues).toContainEqual(expect.objectContaining({
        path: ["llm", "default_model_chain"],
        message: 'Model chain group "default" is not defined in llm.model_chain',
      }));
    }
  });

  it("accepts LLM retry configuration from Plan §3.5", () => {
    const result = appConfigSchema.safeParse({
      llm: {
        providers: [{ id: "openai-prod", kind: "openai_compatible" }],
        retry: {
          max_attempts: 5,
          respect_retry_after: true,
          backoff: {
            kind: "exponential",
            base_ms: 1000,
            max_ms: 60000,
            jitter: true,
          },
          give_up_after_seconds: 300,
        },
      },
    });

    expect(result.success).toBe(true);
  });

  it("accepts LLM budget configuration from Plan §3.5", () => {
    const result = appConfigSchema.safeParse({
      llm: {
        providers: [{ id: "openai-prod", kind: "openai_compatible" }],
        budget: {
          per_run_usd: 0.50,
          per_repo_daily_usd: 20,
        },
      },
    });

    expect(result.success).toBe(true);
  });

  it("accepts review configuration with all §3.10 fields", () => {
    const result = appConfigSchema.safeParse({
      review: {
        languages_auto_detect: true,
        include: ["**/*"],
        exclude: ["**/vendor/**"],
        max_files: 50,
        max_patch_bytes: 200000,
        incremental: true,
        skip_lgtm: true,
        output_language: "zh-CN",
        commit_strategy: "aggregate",
        git: { allow_deepen: true },
        labels: {
          ignore: ["aicr:ignore", "aicr-ignore"],
          auto_tag: "aicr",
          reviewed_tag: "aicr:reviewed",
        },
        problem_issue: {
          max_recent_issues: 20,
        },
        fetch_extra: {
          max_bytes: 524288,
          max_files: 5,
          allow_paths: ["**/*"],
        },
        reflection: { enabled: true, mode: "light" },
      },
    });

    expect(result.success).toBe(true);
  });

  it("accepts bounded managed problem issue fetch limits with workspace overrides", () => {
    const merged = mergeConfigLayers({
      review: {
        problem_issue: { max_recent_issues: 25 },
      },
      workspaces: {
        defaults: {
          review: {
            problem_issue: { max_recent_issues: 30 },
          },
        },
        instances: {
          "my-workspace": {
            review: {
              problem_issue: { max_recent_issues: 7 },
            },
          },
          "defaulted-workspace": {},
        },
      },
    });

    expect(merged.review.problem_issue?.max_recent_issues).toBe(25);
    expect(resolveWorkspaceConfig(merged, "my-workspace").review?.problem_issue?.max_recent_issues).toBe(7);
    expect(resolveWorkspaceConfig(merged, "defaulted-workspace").review?.problem_issue?.max_recent_issues).toBe(30);
  });

  it("rejects managed problem issue fetch limits outside the supported range", () => {
    expect(appConfigSchema.safeParse({ review: { problem_issue: { max_recent_issues: 0 } } }).success).toBe(false);
    expect(appConfigSchema.safeParse({ review: { problem_issue: { max_recent_issues: 201 } } }).success).toBe(false);
    expect(appConfigSchema.safeParse({ review: { problem_issue: { max_recent_issues: 200 } } }).success).toBe(true);
  });

  it("accepts review reflection modes from Plan §3.12", () => {
    for (const mode of ["off", "light", "thorough"]) {
      const result = appConfigSchema.safeParse({
        review: { reflection: { enabled: true, mode } },
      });
      expect(result.success).toBe(true);
    }
  });

  it("rejects an invalid review reflection mode", () => {
    const result = appConfigSchema.safeParse({
      review: { reflection: { enabled: true, mode: "deep" } },
    });

    expect(result.success).toBe(false);
  });

  it("accepts review labels configuration with ignore/auto_tag/reviewed_tag", () => {
    const result = appConfigSchema.safeParse({
      review: {
        labels: {
          ignore: ["aicr:ignore", "aicr-ignore"],
          auto_tag: "aicr",
          reviewed_tag: "aicr:reviewed",
        },
      },
    });

    expect(result.success).toBe(true);
  });

  it("accepts workspace-level review labels overrides", () => {
    const result = appConfigSchema.safeParse({
      workspaces: {
        defaults: {
          review: {
            labels: {
              ignore: ["aicr:ignore"],
              auto_tag: "aicr",
              reviewed_tag: "aicr:reviewed",
            },
          },
        },
        instances: {
          "my-workspace": {
            review: {
              labels: {
                ignore: ["custom-ignore"],
                auto_tag: "my-auto-tag",
                reviewed_tag: "my-reviewed-tag",
              },
            },
          },
        },
      },
    });

    expect(result.success).toBe(true);
  });

  it("accepts output channel configuration with trigger reference", () => {
    const result = appConfigSchema.safeParse({
      outputs: {
        channels: [
          { name: "gitea-pr-internal", kind: "gitea_pr_review", trigger: "gitea-internal", mention_author: true },
        ],
      },
    });

    expect(result.success).toBe(true);
  });

  it("accepts no_problems policies across global, channel, and workspace layers", () => {
    const result = appConfigSchema.safeParse({
      outputs: {
        no_problems: { action: "suppress" },
        channels: [
          {
            name: "feishu-team",
            kind: "feishu_bot",
            no_problems: { action: "publish" },
          },
        ],
      },
      workspaces: {
        defaults: {
          outputs: {
            no_problems: { action: "suppress" },
            channel_overrides: {
              "feishu-team": { no_problems: { action: "publish" } },
            },
          },
        },
        instances: {
          "my-workspace": {
            outputs: {
              summary: ["feishu-team"],
              no_problems: { action: "publish" },
              channel_overrides: {
                "feishu-team": { no_problems: { action: "suppress" } },
              },
            },
          },
        },
      },
    });

    expect(result.success).toBe(true);
  });

  it("rejects removed no_findings aliases", () => {
    const result = appConfigSchema.safeParse({
      outputs: {
        no_findings: { action: "publish" },
        channels: [
          { name: "legacy", kind: "feishu_bot", no_findings: { action: "suppress" } },
        ],
      },
      workspaces: {
        instances: {
          "legacy-workspace": {
            outputs: {
              no_findings: { action: "publish" },
              channel_overrides: {
                legacy: { no_findings: { action: "suppress" } },
              },
            },
          },
        },
      },
    });

    expect(result.success).toBe(false);
  });

  it("rejects removed gitea_finding_issue channel kind", () => {
    const result = appConfigSchema.safeParse({
      outputs: {
        channels: [
          { name: "legacy-managed", kind: "gitea_finding_issue" },
        ],
      },
    });

    expect(result.success).toBe(false);
  });

  it("rejects invalid no_problems actions", () => {
    const result = appConfigSchema.safeParse({
      outputs: {
        no_problems: { action: "skip" },
      },
    });

    expect(result.success).toBe(false);
  });

  it("accepts publish_if_summary as a no_problems action", () => {
    const result = appConfigSchema.safeParse({
      outputs: {
        channels: [
          {
            name: "feishu-team",
            kind: "feishu_bot",
            no_problems: { action: "publish_if_summary" },
          },
        ],
      },
    });

    expect(result.success).toBe(true);
  });

  it("accepts trigger and channel URL templates for non-PR targets", () => {
    const result = appConfigSchema.safeParse({
      triggers: [
        {
          name: "p4-main",
          kind: "p4",
          change_url_template: "https://swarm.example.com/changes/{{revision}}",
        },
      ],
      outputs: {
        channels: [
          {
            name: "feishu-team",
            kind: "feishu_bot",
            revision_url_template: "https://review.example.com/revisions/{{revision}}",
          },
        ],
      },
    });

    expect(result.success).toBe(true);
  });

  it("accepts output channel with mention_fallback from Plan §3.9.2", () => {
    for (const fallback of ["all", "skip"]) {
      const result = appConfigSchema.safeParse({
        outputs: {
          channels: [
            { name: "feishu-team", kind: "feishu_bot", mention_fallback: fallback },
          ],
        },
      });
      expect(result.success).toBe(true);
    }
  });

  it("accepts output author resolution mappings and email blacklist", () => {
    const result = appConfigSchema.safeParse({
      outputs: {
        author_resolution: {
          email_mappings: {
            "dev@example.com": "ou_dev",
          },
          email_blacklist: ["bot@example.com"],
        },
      },
    });

    expect(result.success).toBe(true);
  });

  it("accepts output routes configuration from Plan §3.10", () => {
    const result = appConfigSchema.safeParse({
      outputs: {
        channels: [
          { name: "gitea-pr-internal", kind: "gitea_pr_review" },
        ],
        routes: {
          default: {
            line_comments: ["gitea-pr-internal"],
            summary: ["gitea-pr-internal"],
          },
          rules: [
            {
              match: { trigger: "gitea-internal", target_kind: "pull_request" },
              line_comments: ["gitea-pr-internal"],
              summary: ["gitea-pr-internal"],
            },
          ],
        },
      },
    });

    expect(result.success).toBe(true);
  });

  it("normalizes the Plan §3.10 output route target_kind alias pr to pull_request", () => {
    const merged = mergeConfigLayers({
      outputs: {
        channels: [
          { name: "gitea-pr-internal", kind: "gitea_pr_review" },
        ],
        routes: {
          rules: [
            {
              match: { trigger: "gitea-internal", target_kind: "pr" },
              line_comments: ["gitea-pr-internal"],
            },
          ],
        },
      },
    });

    expect(merged.outputs.routes?.rules[0]?.match?.target_kind).toBe("pull_request");
  });

  it("accepts LLM retry with linear backoff", () => {
    const result = appConfigSchema.safeParse({
      llm: {
        providers: [{ id: "test", kind: "openai_compatible" }],
        retry: {
          backoff: {
            kind: "linear",
            base_ms: 2000,
          },
        },
      },
    });

    expect(result.success).toBe(true);
  });

  it("accepts LLM retry with constant backoff", () => {
    const result = appConfigSchema.safeParse({
      llm: {
        providers: [{ id: "test", kind: "openai_compatible" }],
        retry: {
          backoff: {
            kind: "constant",
            base_ms: 3000,
          },
        },
      },
    });

    expect(result.success).toBe(true);
  });

  it("defaults review fields match Plan §3.10 baseline", () => {
    const merged = mergeConfigLayers({});
    expect(merged.review.languages_auto_detect).toBe(true);
    expect(merged.review.include).toEqual(["**/*"]);
    // Full-field glob defaults (P4): single `*` spans separators.
    expect(merged.review.exclude).toEqual(["**/vendor/**", "**/*.min.js", "**/*.lock"]);
    expect(merged.review.max_files).toBe(2000);
    expect(merged.review.max_patch_bytes).toBe(20_971_520);
    expect(merged.review.output_language).toBe("zh-CN");
    expect(merged.review.commit_strategy).toBe("aggregate");
  });

  it("accepts compression configuration from Plan §3.3", () => {
    const result = appConfigSchema.safeParse({
      compression: {
        trigger_tokens: 131072,
        max_input_ratio: 0.6,
        summarize_model_role: "light",
        keep_hunks_top_k: 30,
        context_lines: 5,
        per_model_overrides: {
          "anthropic:claude-sonnet-4.6": { trigger_tokens: 393216 },
        },
      },
    });
    expect(result.success).toBe(true);
  });

  it("rejects compression max_input_ratio outside [0,1]", () => {
    const result = appConfigSchema.safeParse({
      compression: { max_input_ratio: 1.5 },
    });
    expect(result.success).toBe(false);
  });

  it("accepts agent.context_compaction configuration", () => {
    const result = appConfigSchema.safeParse({
      agent: {
        default: "builtin",
        context_compaction: {
          auto: true,
          threshold_percent: 80,
          prune: true,
        },
      },
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.agent.context_compaction.auto).toBe(true);
      expect(result.data.agent.context_compaction.threshold_percent).toBe(80);
      expect(result.data.agent.context_compaction.prune).toBe(true);
    }
  });

  it("defaults agent.context_compaction to auto+prune enabled", () => {
    const result = appConfigSchema.safeParse({});
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.agent.context_compaction.auto).toBe(true);
      expect(result.data.agent.context_compaction.prune).toBe(true);
    }
  });

  it("rejects agent.context_compaction.threshold_percent outside [1,100]", () => {
    const result = appConfigSchema.safeParse({
      agent: { context_compaction: { threshold_percent: 150 } },
    });
    expect(result.success).toBe(false);
  });

  it("defaults agent.web_search to disabled with empty provider lists", () => {
    const result = appConfigSchema.safeParse({});
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.agent.web_search.enabled).toBe(false);
      expect(result.data.agent.web_search.providers).toEqual([]);
      expect(result.data.agent.web_search.exclude).toEqual([]);
      expect(result.data.agent.web_search.credentials).toEqual({});
      expect(result.data.agent.web_search.searxng).toBeUndefined();
    }
  });

  it("accepts a full agent.web_search configuration", () => {
    const result = appConfigSchema.safeParse({
      agent: {
        web_search: {
          enabled: true,
          providers: ["tavily", "duckduckgo"],
          exclude: ["google", "ecosia", "mojeek"],
          timeout_seconds: 30,
          credentials: {
            tavily: "AICR_SEARCH_TAVILY_KEY",
            searxng_token: "AICR_SEARCH_SEARXNG_TOKEN",
            searxng_basic_username: "AICR_SEARCH_SEARXNG_USERNAME",
            searxng_basic_password: "AICR_SEARCH_SEARXNG_PASSWORD",
          },
          searxng: {
            endpoint: "https://searxng.internal:8080",
            categories: "it",
            language: "zh-CN",
            safesearch: 1,
          },
        },
      },
    });
    expect(result.success).toBe(true);
    if (result.success) {
      const webSearch = result.data.agent.web_search;
      expect(webSearch.enabled).toBe(true);
      expect(webSearch.providers).toEqual(["tavily", "duckduckgo"]);
      expect(webSearch.exclude).toEqual(["google", "ecosia", "mojeek"]);
      expect(webSearch.timeout_seconds).toBe(30);
      expect(webSearch.credentials.tavily).toBe("AICR_SEARCH_TAVILY_KEY");
      expect(webSearch.credentials.searxng_basic_password).toBe("AICR_SEARCH_SEARXNG_PASSWORD");
      expect(webSearch.searxng?.endpoint).toBe("https://searxng.internal:8080");
      expect(webSearch.searxng?.safesearch).toBe(1);
    }
  });

  it("rejects agent.web_search with unknown credential providers or out-of-range values", () => {
    expect(appConfigSchema.safeParse({
      agent: { web_search: { credentials: { gemini_oauth: "SOME_KEY" } } },
    }).success).toBe(false);
    expect(appConfigSchema.safeParse({
      agent: { web_search: { timeout_seconds: 301 } },
    }).success).toBe(false);
    expect(appConfigSchema.safeParse({
      agent: { web_search: { timeout_seconds: 0 } },
    }).success).toBe(false);
    expect(appConfigSchema.safeParse({
      agent: { web_search: { searxng: { safesearch: 3 } } },
    }).success).toBe(false);
    expect(appConfigSchema.safeParse({
      agent: { web_search: { unknown_field: true } },
    }).success).toBe(false);
  });

  it("accepts queue workers, rate_limit, retry, and dead_letter from Plan §3.10", () => {
    const result = appConfigSchema.safeParse({
      queue: {
        kind: "redis",
        workers: {
          concurrency: 4,
          per_workspace_concurrency: 1,
          lock_ttl_seconds: 1800,
        },
        rate_limit: {
          per_provider_rps: { "gitea-internal": 5, "github-saas": 3 },
        },
        retry: {
          attempts: 3,
          backoff: {
            kind: "exponential",
            base_ms: 2000,
            max_ms: 60000,
            jitter: true,
          },
        },
        dead_letter: {
          enabled: true,
          max_age_hours: 72,
        },
      },
    });
    expect(result.success).toBe(true);
  });

  it("accepts review reflection memory configuration from Plan §3.12", () => {
    const result = appConfigSchema.safeParse({
      review: {
        reflection: {
          enabled: true,
          mode: "light",
          memory: {
            max_size_kb: 64,
            max_entries: 20,
            retention_days: 180,
          },
        },
      },
    });
    expect(result.success).toBe(true);
  });

  it("accepts workspaces.defaults.agent configuration", () => {
    const result = appConfigSchema.safeParse({
      workspaces: {
        defaults: {
          agent: { default: "builtin" },
        },
      },
    });
    expect(result.success).toBe(true);
  });

  it("does not materialize global defaults for empty workspace agent overrides", () => {
    const config = appConfigSchema.parse({
      workspaces: {
        defaults: { agent: { context_compaction: {}, web_search: {} } },
        instances: { ws: { agent: { context_compaction: {}, web_search: {} } } },
      },
    });
    expect(config.workspaces.defaults.agent).toEqual({ context_compaction: {}, web_search: {} });
    expect(config.workspaces.instances.ws?.agent).toEqual({ context_compaction: {}, web_search: {} });
    expect(config.workspaces.instances.ws?.triage).toBeUndefined();
  });

  it("accepts llm per_provider_overrides from Plan §3.5", () => {
    const result = appConfigSchema.safeParse({
      llm: {
        providers: [{ id: "openai-prod", kind: "openai_compatible" }],
        per_provider_overrides: {
          "openai-prod": { max_attempts: 3 },
          "anthropic-prod": { give_up_after_seconds: 180 },
        },
      },
    });
    expect(result.success).toBe(true);
  });

  it("rejects unknown fields inside workspaces.defaults.agent", () => {
    const result = appConfigSchema.safeParse({
      workspaces: {
        defaults: {
          agent: { unknown_field: true },
        },
      },
    });
    expect(result.success).toBe(false);
  });

  it("deep merges compression settings across layers", () => {
    const merged = mergeConfigLayers(
      {
        compression: {
          trigger_tokens: 131072,
          max_input_ratio: 0.6,
        },
      },
      {
        compression: {
          context_lines: 10,
        },
      },
    );
    expect(merged.compression?.trigger_tokens).toBe(131072);
    expect(merged.compression?.max_input_ratio).toBe(0.6);
    expect(merged.compression?.context_lines).toBe(10);
  });

  it("deep merges queue settings across layers", () => {
    const merged = mergeConfigLayers(
      {
        queue: {
          kind: "redis",
          workers: { concurrency: 4 },
        },
      },
      {
        queue: {
          workers: { per_workspace_concurrency: 2 },
          retry: { attempts: 5 },
        },
      },
    );
    expect(merged.queue?.kind).toBe("redis");
    expect(merged.queue?.workers?.concurrency).toBe(4);
    expect(merged.queue?.workers?.per_workspace_concurrency).toBe(2);
    expect(merged.queue?.retry?.attempts).toBe(5);
  });

  it("resolves workspace defaults with instance overrides from Plan §3.10", () => {
    const merged = mergeConfigLayers({
      workspaces: {
        defaults: {
          sandbox: { kind: "docker", engine: "auto" },
          review: {
            commit_strategy: "aggregate",
            exclude: ["**/vendor/**"],
          },
          agent: { default: "builtin" },
          outputs: {
            no_problems: { action: "suppress" },
            channel_overrides: {
              "feishu-team": { no_problems: { action: "suppress" } },
            },
          },
        },
        instances: {
          "gitea-internal-owent-example": {
            source_repo: { trigger: "gitea-internal", repo: "owent/example" },
            agent: { default: "builtin" },
            review: { exclude: ["docs/**"] },
            outputs: {
              channel_overrides: {
                "feishu-team": { no_problems: { action: "publish" } },
              },
            },
          },
        },
      },
    });

    const workspace = resolveWorkspaceConfig(merged, "gitea-internal-owent-example");

    expect(workspace.source_repo?.repo).toBe("owent/example");
    expect(workspace.agent?.default).toBe("builtin");
    expect(workspace.sandbox?.kind).toBe("docker");
    expect(workspace.sandbox?.engine).toBe("auto");
    expect(workspace.review?.commit_strategy).toBe("aggregate");
    expect(workspace.review?.exclude).toEqual(["docs/**"]);
    expect(workspace.outputs?.no_problems?.action).toBe("suppress");
    expect(workspace.outputs?.channel_overrides?.["feishu-team"]?.no_problems?.action).toBe("publish");
  });

  it("throws a clear error when resolving an unknown workspace", () => {
    const merged = mergeConfigLayers({});

    expect(() => resolveWorkspaceConfig(merged, "missing")).toThrow(
      "Workspace missing is not configured.",
    );
  });

  it("accepts only workspace-level fields in a workspace config file", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-workspace-config-"));
    const filePath = join(tempDir, "config.yaml");

    try {
      await writeFile(
        filePath,
        [
          "source_repo: { trigger: gitea-internal, repo: owent/example }",
          "agent: { default: builtin }",
          "review: { exclude: [docs/**] }",
          "outputs:",
          "  summary: [feishu-team-a]",
        ].join("\n"),
        "utf8",
      );

      const loaded = await loadWorkspaceConfigFile(filePath);

      expect(loaded.source_repo?.repo).toBe("owent/example");
      expect(loaded.agent?.default).toBe("builtin");
      expect(loaded.review?.exclude).toEqual(["docs/**"]);
      expect(loaded.outputs?.summary).toEqual(["feishu-team-a"]);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

it("rejects system-only fields in workspace config files per Plan §3.10", () => {
    for (const config of [
      { queue: { kind: "redis" } },
      { agent: { auto_approve: true } },
      { sandbox: { kind: "native" } },
    ]) {
      expect(workspaceConfigFileSchema.safeParse(config).success).toBe(false);
    }
  });

  it("accepts all commit_strategy values from Plan §3.10", () => {
    for (const strategy of ["per_commit", "aggregate", "head_only"]) {
      const result = appConfigSchema.safeParse({
        review: { commit_strategy: strategy },
      });
      expect(result.success).toBe(true);
    }
  });

  it("rejects an invalid commit_strategy", () => {
    const result = appConfigSchema.safeParse({
      review: { commit_strategy: "per_file" },
    });
    expect(result.success).toBe(false);
  });

  it("accepts review git.allow_deepen: false", () => {
    const result = appConfigSchema.safeParse({
      review: { git: { allow_deepen: false } },
    });
    expect(result.success).toBe(true);
  });

  it("rejects unknown fields in review git section", () => {
    const result = appConfigSchema.safeParse({
      review: { git: { unknown_field: true } },
    });
    expect(result.success).toBe(false);
  });

  it("rejects unknown fields in review fetch_extra section", () => {
    const result = appConfigSchema.safeParse({
      review: { fetch_extra: { unknown_field: true } },
    });
    expect(result.success).toBe(false);
  });

  it("accepts workspace config file with only source_repo", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-workspace-src-only-"));
    const filePath = join(tempDir, "config.yaml");

    try {
      await writeFile(filePath, "source_repo: { trigger: gitea-internal, repo: owent/example }\n", "utf8");
      const loaded = await loadWorkspaceConfigFile(filePath);
      expect(loaded.source_repo?.trigger).toBe("gitea-internal");
      expect(loaded.review).toBeUndefined();
      expect(loaded.outputs).toBeUndefined();
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("workspace config file rejects unknown trigger kinds", () => {
    const result = workspaceConfigFileSchema.safeParse({
      triggers: [{ name: "test", kind: "bitbucket" }],
    });
    expect(result.success).toBe(false);
  });

  it("resolves workspace defaults merge with no instance overrides", () => {
    const merged = mergeConfigLayers({
      workspaces: {
        defaults: {
          sandbox: { kind: "docker", engine: "auto" },
          review: { commit_strategy: "aggregate" },
          agent: { default: "builtin" },
        },
        instances: {
          "bare-workspace": {},
        },
      },
    });

    const workspace = resolveWorkspaceConfig(merged, "bare-workspace");
    expect(workspace.sandbox?.kind).toBe("docker");
    expect(workspace.sandbox?.engine).toBe("auto");
    expect(workspace.review?.commit_strategy).toBe("aggregate");
    expect(workspace.agent?.default).toBe("builtin");
  });

  it("accepts workspace instances with sandbox override that upgrades isolation", () => {
    const result = appConfigSchema.safeParse({
      workspaces: {
        instances: {
          "contractor-workspace": {
            sandbox: { kind: "docker_socket", engine: "podman" },
          },
        },
      },
    });
    expect(result.success).toBe(true);
  });
});

describe("literal secret fields (architecture §3.15 literal credentials)", () => {
  it("accepts literal credentials across providers, triggers, channels, auth and admin", () => {
    const result = appConfigSchema.safeParse({
      llm: {
        providers: [
          { id: "openai-prod", kind: "openai_compatible", base_url: "https://api.openai.com/v1", api_key: "sk-live" },
          { id: "bedrock-prod", kind: "bedrock", aws_region: "us-east-1", aws_access_key: "AKIA", aws_secret_key: "awssecret" },
        ],
        model_chain: { default: [{ provider: "openai-prod", model: "gpt-4o", role: "any" }] },
      },
      triggers: [
        { name: "gitea-main", kind: "gitea", base_url: "https://gitea.example", token: "gtok", webhook_secret: "whsec" },
        { name: "p4-main", kind: "p4", port: "ssl:p4.example:1666", user: "p4user", ticket: "p4ticket" },
        { name: "svn-main", kind: "svn", repository_url: "https://svn.example/repo", username: "svnuser", password: "svnpass" },
      ],
      outputs: {
        channels: [
          { name: "feishu", kind: "feishu_bot", webhook_url: "https://open.feishu.cn/bot/x", secret: "sig" },
          { name: "issues", kind: "github_problem_issue", owner: "o", repo: "r", token: "ghtok", notify_feishu: { webhook_url: "https://open.feishu.cn/bot/y", secret: "sig2" } },
        ],
      },
      workspaces: { instances: { ws: { auth: { api_key: "ws-key" } } } },
      server: { auth: { api_key: "server-key" } },
      admin: { password: "admin-pass" },
    });
    expect(result.success).toBe(true);
  });

  it.each([
    ["provider api_key + api_key_env", { llm: { providers: [{ id: "p", kind: "ollama", api_key: "k", api_key_env: "KEY" }], model_chain: { default: [{ provider: "p", model: "m", role: "any" }] } } }, ["api_key"]],
    ["trigger token + token_env", { triggers: [{ name: "t", kind: "gitea", token: "t", token_env: "TOK" }] }, ["token"]],
    ["trigger user + user_env", { triggers: [{ name: "t", kind: "p4", user: "u", user_env: "U" }] }, ["user"]],
    ["channel webhook_url + webhook_url_env", { outputs: { channels: [{ name: "c", kind: "feishu_bot", webhook_url: "https://x.example", webhook_url_env: "HOOK" }] } }, ["webhook_url"]],
    ["notify_feishu secret + secret_env", { outputs: { channels: [{ name: "c", kind: "github_problem_issue", notify_feishu: { webhook_url: "https://x.example", secret: "s", secret_env: "S" } }] } }, ["secret"]],
    ["workspace auth api_key + api_key_env", { workspaces: { instances: { ws: { auth: { api_key: "k", api_key_env: "KEY" } } } } }, ["api_key"]],
    ["admin password + password_env", { admin: { password: "p", password_env: "PASS" } }, ["password"]],
    ["context repo token + token_env", { workspaces: { instances: { ws: { context_repositories: [{ alias: "lib", kind: "git", url: "https://x.example/lib.git", token: "t", token_env: "TOK" }] } } } }, ["token"]],
  ])("rejects %s as mutually exclusive", (_label, document, path) => {
    const result = appConfigSchema.safeParse(document);
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.some((issue) => /mutually exclusive/u.test(issue.message))).toBe(true);
      expect(result.error.issues.find((issue) => /mutually exclusive/u.test(issue.message))?.path.at(-1)).toBe(path[0]);
    }
  });

  it("accepts a github app with a literal private_key and rejects pairing it with token", () => {
    const ok = appConfigSchema.safeParse({
      triggers: [{ name: "gh", kind: "github", app: { app_id: "1", private_key: "-----BEGIN KEY-----x" } }],
    });
    expect(ok.success).toBe(true);
    const conflict = appConfigSchema.safeParse({
      triggers: [{ name: "gh", kind: "github", token: "tok", app: { app_id: "1", private_key: "-----BEGIN KEY-----x" } }],
    });
    expect(conflict.success).toBe(false);
  });

  it("requires notify_feishu to carry webhook_url or webhook_url_env", () => {
    const result = appConfigSchema.safeParse({
      outputs: { channels: [{ name: "c", kind: "github_problem_issue", notify_feishu: { secret: "s" } }] },
    });
    expect(result.success).toBe(false);
  });

  it("accepts web_search credential { value } literals next to env names", () => {
    const result = appConfigSchema.safeParse({
      agent: { web_search: { enabled: true, credentials: { exa: { value: "exa-key" }, tavily: "AICR_SEARCH_TAVILY_KEY" } } },
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.agent.web_search.credentials.exa).toEqual({ value: "exa-key" });
    }
  });
});

describe("workspaces context_repositories", () => {
  it("accepts git, p4 and svn context repositories with their kind-specific fields", () => {
    const result = appConfigSchema.safeParse({
      workspaces: {
        instances: {
          "main-workspace": {
            context_repositories: [
              { alias: "shared-lib", kind: "git", url: "https://github.com/org/shared-lib.git", ref: "main", token_env: "SHARED_LIB_TOKEN" },
              { alias: "perforce-lib", kind: "p4", port: "ssl:p4.example.com:1666", user_env: "P4USER", ticket_env: "P4TICKET", depot_path: "//depot/lib/...", revision: "6244" },
              { alias: "svn-lib", kind: "svn", repository_url: "https://svn.example.com/repos/lib/trunk", revision: 1234, max_mb: 128 },
            ],
          },
        },
      },
    });

    expect(result.success).toBe(true);
  });

  it("supports context_repositories in workspaces.defaults merged into instances", () => {
    const merged = mergeConfigLayers({
      workspaces: {
        defaults: {
          context_repositories: [
            { alias: "shared-lib", kind: "git", url: "https://github.com/org/shared-lib.git" },
          ],
        },
        instances: {
          "main-workspace": {},
        },
      },
    });

    const workspace = resolveWorkspaceConfig(merged, "main-workspace");
    expect(workspace.context_repositories).toHaveLength(1);
    expect(workspace.context_repositories?.[0]?.alias).toBe("shared-lib");
  });

  it("replaces defaults context_repositories wholesale when an instance defines its own", () => {
    const merged = mergeConfigLayers({
      workspaces: {
        defaults: {
          context_repositories: [
            { alias: "default-lib", kind: "git", url: "https://github.com/org/default-lib.git" },
          ],
        },
        instances: {
          "main-workspace": {
            context_repositories: [
              { alias: "instance-lib", kind: "svn", repository_url: "https://svn.example.com/repos/lib" },
            ],
          },
        },
      },
    });

    const workspace = resolveWorkspaceConfig(merged, "main-workspace");
    expect(workspace.context_repositories?.map((repo) => repo.alias)).toEqual(["instance-lib"]);
  });

  it.each([
    ["git without url", { alias: "lib", kind: "git" }],
    ["svn without repository_url", { alias: "lib", kind: "svn" }],
    ["p4 without depot_path", { alias: "lib", kind: "p4" }],
    ["git with svn-only repository_url", { alias: "lib", kind: "git", url: "https://example.com/a.git", repository_url: "https://svn.example.com/r" }],
    ["svn with git-only token_env", { alias: "lib", kind: "svn", repository_url: "https://svn.example.com/r", token_env: "TOKEN" }],
    ["p4 with git-only url", { alias: "lib", kind: "p4", depot_path: "//depot/lib/...", url: "https://example.com/a.git" }],
    ["unknown field", { alias: "lib", kind: "git", url: "https://example.com/a.git", branch: "main" }],
    ["alias with slash", { alias: "org/lib", kind: "git", url: "https://example.com/a.git" }],
    ["alias with leading dot", { alias: ".hidden", kind: "git", url: "https://example.com/a.git" }],
  ])("rejects %s", (_label, repo) => {
    const result = appConfigSchema.safeParse({
      workspaces: {
        instances: {
          "main-workspace": { context_repositories: [repo] },
        },
      },
    });

    expect(result.success).toBe(false);
  });

  it("rejects duplicate context repository aliases within one workspace", () => {
    const result = appConfigSchema.safeParse({
      workspaces: {
        instances: {
          "main-workspace": {
            context_repositories: [
              { alias: "lib", kind: "git", url: "https://example.com/a.git" },
              { alias: "lib", kind: "svn", repository_url: "https://svn.example.com/r" },
            ],
          },
        },
      },
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.some((issue) => /duplicate context repository alias/u.test(issue.message))).toBe(true);
    }
  });
});

describe("server config", () => {
  it("provides defaults for server config", () => {
    const result = appConfigSchema.parse({});
    expect(result.server.port).toBe(8080);
    expect(result.server.hostname).toBe("0.0.0.0");
    expect(result.server.trust_proxy).toBe(false);
    expect(result.server.base_url).toBeUndefined();
    expect(result.server.path_prefix).toBeUndefined();
  });

  it("accepts server config with trust_proxy true", () => {
    const result = appConfigSchema.parse({
      server: { trust_proxy: true },
    });
    expect(result.server.trust_proxy).toBe(true);
  });

  it("accepts server config with trust_proxy loopback", () => {
    const result = appConfigSchema.parse({
      server: { trust_proxy: "loopback" },
    });
    expect(result.server.trust_proxy).toBe("loopback");
  });

  it("accepts server config with trust_proxy CIDR array", () => {
    const result = appConfigSchema.parse({
      server: { trust_proxy: ["192.168.1.0/24", "10.0.0.0/8"] },
    });
    expect(result.server.trust_proxy).toEqual(["192.168.1.0/24", "10.0.0.0/8"]);
  });

  it("accepts server config with base_url and path_prefix", () => {
    const result = appConfigSchema.parse({
      server: {
        trust_proxy: "loopback",
        base_url: "https://aicr.example.com/aicr",
        path_prefix: "/aicr",
        port: 9090,
        hostname: "127.0.0.1",
      },
    });
    expect(result.server.base_url).toBe("https://aicr.example.com/aicr");
    expect(result.server.path_prefix).toBe("/aicr");
    expect(result.server.port).toBe(9090);
    expect(result.server.hostname).toBe("127.0.0.1");
  });

  it("merges server config across layers", () => {
    const merged = mergeConfigLayers(
      { server: { port: 8080, trust_proxy: false } },
      { server: { trust_proxy: "loopback" } },
    );
    expect(merged.server.port).toBe(8080);
    expect(merged.server.trust_proxy).toBe("loopback");
  });
});

describe("problem issue output config", () => {
  it("accepts configurable markers and resolved actions for Gitea managed issues", () => {
    const result = appConfigSchema.parse({
      outputs: {
        channels: [
          {
            name: "gitea-problem-issues",
            kind: "gitea_problem_issue",
            trigger: "gitea-internal",
            marker_prefix: "[AICR Managed]",
            marker_label: "aicr-managed",
            label_ids: [1, 2],
            resolved_action: "delete",
          },
        ],
      },
    });

    expect(result.outputs.channels[0]).toMatchObject({
      marker_prefix: "[AICR Managed]",
      marker_label: "aicr-managed",
      label_ids: [1, 2],
      resolved_action: "delete",
    });
  });

  it("accepts assignee, severity label, and Feishu notification fields", () => {
    const result = appConfigSchema.parse({
      outputs: {
        channels: [
          {
            name: "gitea-problem-issues",
            kind: "gitea_problem_issue",
            assign_committer: true,
            owners_file: "CODEOWNERS",
            add_owners_as_assignees: false,
            severity_label_prefix: "aicr:problem:",
            severity_label_colors: { high: "e11d48", critical: "b60205" },
            notify_feishu: {
              webhook_url_env: "FEISHU_NOTIFY_URL",
              secret_env: "FEISHU_NOTIFY_SECRET",
            },
          },
        ],
      },
    });

    const channel = result.outputs.channels[0]!;
    expect(channel.assign_committer).toBe(true);
    expect(channel.owners_file).toBe("CODEOWNERS");
    expect(channel.add_owners_as_assignees).toBe(false);
    expect(channel.severity_label_prefix).toBe("aicr:problem:");
    expect(channel.severity_label_colors).toEqual({ high: "e11d48", critical: "b60205" });
    expect(channel.notify_feishu).toEqual({
      webhook_url_env: "FEISHU_NOTIFY_URL",
      secret_env: "FEISHU_NOTIFY_SECRET",
    });
  });

  it("accepts review_mode and review_event for PR review channels", () => {
    const result = appConfigSchema.parse({
      outputs: {
        channels: [
          {
            name: "gitea-pr-review",
            kind: "gitea_pr_review",
            review_mode: "auto",
            review_event: "REQUEST_CHANGES",
          },
        ],
      },
    });

    const channel = result.outputs.channels[0]!;
    expect(channel.review_mode).toBe("auto");
    expect(channel.review_event).toBe("REQUEST_CHANGES");
  });

  it("accepts review_update_strategy for PR review channels", () => {
    const result = appConfigSchema.parse({
      outputs: {
        channels: [
          {
            name: "gitea-pr-review",
            kind: "gitea_pr_review",
            review_update_strategy: "update_existing",
          },
        ],
      },
    });

    const channel = result.outputs.channels[0]!;
    expect(channel.review_update_strategy).toBe("update_existing");
  });

  it("accepts string labels for GitHub managed problem issues", () => {
    const result = appConfigSchema.parse({
      outputs: {
        channels: [
          {
            name: "github-problem-issues",
            kind: "github_problem_issue",
            labels: ["bug", "aicr-managed"],
            resolved_action: "close",
          },
        ],
      },
    });

    expect(result.outputs.channels[0]).toMatchObject({
      labels: ["bug", "aicr-managed"],
      resolved_action: "close",
    });
  });

  it("accepts issue_mode for consolidated problem issue creation", () => {
    const result = appConfigSchema.parse({
      outputs: {
        channels: [
          {
            name: "gitea-problem-issues",
            kind: "gitea_problem_issue",
            issue_mode: "consolidated",
            resolved_action: "close",
          },
        ],
      },
    });

    expect(result.outputs.channels[0]).toMatchObject({
      issue_mode: "consolidated",
    });
  });

  it.each(["brief", "titles", "full"])("accepts issue_link_card %s on Feishu channels", (mode) => {
    const result = appConfigSchema.parse({
      outputs: {
        channels: [{ name: "feishu", kind: "feishu_bot", webhook_url_env: "FEISHU_URL", issue_link_card: mode }],
      },
    });

    expect(result.outputs.channels[0]).toMatchObject({ issue_link_card: mode });
  });

  it("rejects an unknown issue_link_card value", () => {
    expect(() => appConfigSchema.parse({
      outputs: {
        channels: [{ name: "feishu", kind: "feishu_bot", webhook_url_env: "FEISHU_URL", issue_link_card: "verbose" }],
      },
    })).toThrow();
  });
});

describe("triage config", () => {
  it("defaults triage to disabled", () => {
    const result = appConfigSchema.parse({});
    const instance = result.workspaces.instances["default"];
    expect(instance).toBeUndefined();
  });

  it("accepts workspace triage config with all fields", () => {
    const result = appConfigSchema.parse({
      workspaces: {
        instances: {
          myws: {
            source_repo: { trigger: "gitea", repo: "owner/repo" },
            triage: {
              enabled: true,
              actions: ["close"],
              categories_close: ["spam", "invalid", "duplicate"],
              events: ["issues"],
              dry_run: true,
              custom_prompt: "Custom triage rules",
            },
          },
        },
      },
    });
    const triage = result.workspaces.instances.myws!.triage!;
    expect(triage.enabled).toBe(true);
    expect(triage.actions).toEqual(["close"]);
    expect(triage.categories_close).toEqual(["spam", "invalid", "duplicate"]);
    expect(triage.events).toEqual(["issues"]);
    expect(triage.dry_run).toBe(true);
    expect(triage.custom_prompt).toBe("Custom triage rules");
  });

  it("provides default triage values", () => {
    const result = appConfigSchema.parse({
      workspaces: {
        instances: {
          myws: {
            source_repo: { trigger: "gitea", repo: "owner/repo" },
            triage: {
              enabled: true,
            },
          },
        },
      },
    });
    const triage = result.workspaces.instances.myws!.triage!;
    expect(triage.enabled).toBe(true);
    expect(triage.actions).toEqual(["close"]);
    expect(triage.categories_close).toEqual(["spam", "invalid"]);
    expect(triage.events).toEqual(["issues"]);
    expect(triage.dry_run).toBe(false);
  });

  it("merges triage config across layers", () => {
    const merged = mergeConfigLayers(
      {
        workspaces: {
          instances: {
            myws: {
              source_repo: { trigger: "gitea", repo: "owner/repo" },
              triage: { enabled: true, categories_close: ["spam"] },
            },
          },
        },
      },
      {
        workspaces: {
          instances: {
            myws: {
              triage: { dry_run: true },
            },
          },
        },
      },
    );
    const triage = merged.workspaces.instances.myws!.triage!;
    expect(triage.enabled).toBe(true);
    expect(triage.categories_close).toEqual(["spam"]);
    expect(triage.dry_run).toBe(true);
  });

  it("parses storage config with defaults", () => {
    const config = mergeConfigLayers({});
    expect(config.storage.database.kind).toBe("sqlite");
    expect(config.storage.database.sqlite.path).toBe("/app/data/aicr.sqlite");
    expect(config.storage.cache.kind).toBe("memory");
    expect(config.storage.object.kind).toBe("filesystem");
    expect(config.storage.object.filesystem.root).toBe("/app/data/objects");
    expect(config.storage.retention.deleted_project_grace_days).toBe(30);
  });

  it("parses storage config with overrides", () => {
    const config = mergeConfigLayers({
      storage: {
        database: {
          kind: "postgres",
          postgres: { url_env: "DATABASE_URL" },
        },
        cache: {
          kind: "redis",
          redis: { url_env: "REDIS_URL" },
          ttl_seconds: 300,
        },
        retention: { deleted_project_grace_days: 7 },
      },
    });
    expect(config.storage.database.kind).toBe("postgres");
    expect(config.storage.cache.kind).toBe("redis");
    expect(config.storage.retention.deleted_project_grace_days).toBe(7);
  });

  it("parses model_catalog config with defaults (disabled)", () => {
    const config = mergeConfigLayers({});
    expect(config.llm.model_catalog.enabled).toBe(false);
    expect(config.llm.model_catalog.source_url).toBe("https://models.dev/api.json");
    expect(config.llm.model_catalog.refresh_interval_hours).toBe(24);
    expect(config.llm.model_catalog.fetch_timeout_ms).toBe(10000);
    expect(config.llm.model_catalog.offline).toBe(false);
    expect(config.llm.model_catalog.apply_to_model_spec).toBe(true);
    expect(config.llm.model_catalog.cache.backend).toBe("sqlite");
    expect(config.llm.model_catalog.overrides).toEqual({});
  });

  it("parses model_catalog config with overrides and provider catalog fields", () => {
    const config = mergeConfigLayers({
      llm: {
        model_catalog: {
          enabled: true,
          source_url: "https://models.dev/catalog.json",
          refresh_interval_hours: 12,
          offline: true,
          cache: { backend: "memory" },
          overrides: {
            "openai/gpt-4o": {
              catalog_id: "openai/gpt-4o",
              context_window: 128000,
              max_output_tokens: 16384,
              cost_input_per_mtok: 2.5,
              cost_output_per_mtok: 10,
              supports_vision: true,
              supports_logprobs: true,
              supported_reasoning_efforts: ["low", "medium"],
              default_reasoning_effort: "max",
              native_tool_capabilities: ["web_search"],
              provider_docs_url: "https://platform.openai.com/docs",
              model_links: { docs: "https://example.com/model" },
              concurrency_limit: 4,
            },
          },
        },
        providers: [
          {
            id: "custom-openai",
            kind: "openai_compatible",
            base_url: "http://localhost:11434/v1",
            catalog_provider: "openai",
            catalog_id: "openai/gpt-4o",
          },
        ],
      },
    });
    expect(config.llm.model_catalog.enabled).toBe(true);
    expect(config.llm.model_catalog.source_url).toBe("https://models.dev/catalog.json");
    expect(config.llm.model_catalog.refresh_interval_hours).toBe(12);
    expect(config.llm.model_catalog.offline).toBe(true);
    expect(config.llm.model_catalog.cache.backend).toBe("memory");
    expect(config.llm.model_catalog.overrides["openai/gpt-4o"]?.catalog_id).toBe("openai/gpt-4o");
    expect(config.llm.model_catalog.overrides["openai/gpt-4o"]?.max_output_tokens).toBe(16384);
    expect(config.llm.model_catalog.overrides["openai/gpt-4o"]?.supports_logprobs).toBe(true);
    expect(config.llm.model_catalog.overrides["openai/gpt-4o"]?.supported_reasoning_efforts).toEqual([
      "low",
      "medium",
    ]);
    expect(config.llm.model_catalog.overrides["openai/gpt-4o"]?.default_reasoning_effort).toBe("max");
    expect(config.llm.model_catalog.overrides["openai/gpt-4o"]?.native_tool_capabilities).toEqual(["web_search"]);
    expect(config.llm.model_catalog.overrides["openai/gpt-4o"]?.provider_docs_url).toBe(
      "https://platform.openai.com/docs",
    );
    expect(config.llm.model_catalog.overrides["openai/gpt-4o"]?.model_links).toEqual({
      docs: "https://example.com/model",
    });
    expect(config.llm.model_catalog.overrides["openai/gpt-4o"]?.concurrency_limit).toBe(4);
    const provider = config.llm.providers[0]!;
    expect((provider as Record<string, unknown>).catalog_provider).toBe("openai");
    expect((provider as Record<string, unknown>).catalog_id).toBe("openai/gpt-4o");
  });

  it("rejects model_catalog redis backend without storage.cache redis config", () => {
    expect(() =>
      mergeConfigLayers({
        llm: { model_catalog: { enabled: true, cache: { backend: "redis" } } },
      }),
    ).toThrow();
  });

  it("accepts model_catalog redis backend when storage.cache redis is configured", () => {
    const config = mergeConfigLayers({
      storage: { cache: { kind: "redis", redis: { url_env: "REDIS_URL" } } },
      llm: { model_catalog: { enabled: true, cache: { backend: "redis" } } },
    });
    expect(config.llm.model_catalog.cache.backend).toBe("redis");
    expect(config.storage.cache.kind).toBe("redis");
  });

  it("parses admin auth config", () => {
    const config = mergeConfigLayers({
      admin: {
        username_env: "AICR_ADMIN_USER",
        password_env: "AICR_ADMIN_PASS",
        password_hash_env: "AICR_ADMIN_PASS_HASH",
        session_ttl_seconds: 7200,
      },
    });
    expect(config.admin).toBeDefined();
    expect(config.admin!.username_env).toBe("AICR_ADMIN_USER");
    expect(config.admin!.password_env).toBe("AICR_ADMIN_PASS");
    expect(config.admin!.password_hash_env).toBe("AICR_ADMIN_PASS_HASH");
    expect(config.admin!.session_ttl_seconds).toBe(7200);
  });

  it("admin defaults to env-backed super-admin settings", () => {
    const config = mergeConfigLayers({});
    expect(config.admin).toMatchObject({
      username_env: "AICR_ADMIN_USERNAME",
      password_env: "AICR_ADMIN_PASSWORD",
      session_ttl_seconds: 86400,
    });
  });

  describe("workspace prompt override", () => {
    it("accepts prompt.base_system_prompt_file in workspace instance", () => {
      const result = appConfigSchema.safeParse({
        workspaces: {
          instances: {
            "my-repo": {
              prompt: {
                base_system_prompt_file: "prompts/system/custom-reviewer.system.md",
              },
            },
          },
        },
      });
      expect(result.success).toBe(true);
      if (!result.success) return;
      const ws = result.data.workspaces.instances["my-repo"]!;
      expect(ws.prompt?.base_system_prompt_file).toBe("prompts/system/custom-reviewer.system.md");
    });

    it("accepts prompt.force_skills in workspace instance", () => {
      const result = appConfigSchema.safeParse({
        workspaces: {
          instances: {
            "my-repo": {
              prompt: {
                force_skills: ["security-audit", "api-review"],
              },
            },
          },
        },
      });
      expect(result.success).toBe(true);
      if (!result.success) return;
      const ws = result.data.workspaces.instances["my-repo"]!;
      expect(ws.prompt?.force_skills).toEqual(["security-audit", "api-review"]);
    });

    it("accepts prompt in workspaces.defaults", () => {
      const result = appConfigSchema.safeParse({
        workspaces: {
          defaults: {
            prompt: {
              base_system_prompt_file: "prompts/system/default.system.md",
              force_skills: ["repo-conventions"],
            },
          },
        },
      });
      expect(result.success).toBe(true);
    });

    it("merges workspace defaults prompt into instance prompt", () => {
      const config = mergeConfigLayers(
        {
          workspaces: {
            defaults: {
              prompt: {
                base_system_prompt_file: "prompts/system/default.system.md",
                force_skills: ["repo-conventions"],
              },
            },
            instances: {
              "my-repo": {
                prompt: {
                  force_skills: ["security-audit"],
                },
              },
            },
          },
        },
      );
      const ws = resolveWorkspaceConfig(config, "my-repo");
      expect(ws.prompt?.base_system_prompt_file).toBe("prompts/system/default.system.md");
      expect(ws.prompt?.force_skills).toEqual(["security-audit"]);
    });

    it("rejects unknown fields in prompt schema", () => {
      const result = appConfigSchema.safeParse({
        workspaces: {
          instances: {
            "my-repo": {
              prompt: {
                unknown_field: true,
              },
            },
          },
        },
      });
      expect(result.success).toBe(false);
    });

    it("accepts prompt.system_prompt/extra_system_prompt named references in instances and defaults", () => {
      const result = appConfigSchema.safeParse({
        workspaces: {
          defaults: { prompt: { system_prompt: "base-v2" } },
          instances: {
            "my-repo": {
              prompt: { system_prompt: "team-base", extra_system_prompt: "team-addon" },
            },
          },
        },
      });
      expect(result.success).toBe(true);
      if (!result.success) return;
      const ws = result.data.workspaces.instances["my-repo"]!;
      expect(ws.prompt?.system_prompt).toBe("team-base");
      expect(ws.prompt?.extra_system_prompt).toBe("team-addon");
      expect(result.data.workspaces.defaults?.prompt?.system_prompt).toBe("base-v2");
    });

    it("rejects empty named prompt references", () => {
      const result = appConfigSchema.safeParse({
        workspaces: { instances: { "my-repo": { prompt: { system_prompt: "" } } } },
      });
      expect(result.success).toBe(false);
    });
  });

  describe("named template and prompt documents", () => {
    it("accepts outputs.templates markdown documents and defaults to an empty map", () => {
      const result = appConfigSchema.safeParse({
        outputs: {
          templates: {
            "pr-summary": "---\nname: 汇总模板\n---\nSummary {{run.id}}\n",
            plain: "Problem {{problem.location}}",
          },
        },
      });
      expect(result.success).toBe(true);
      if (!result.success) return;
      expect(Object.keys(result.data.outputs.templates)).toEqual(["pr-summary", "plain"]);
      const bare = appConfigSchema.parse({});
      expect(bare.outputs.templates).toEqual({});
    });

    it("rejects template documents with an unusable frontmatter block", () => {
      const result = appConfigSchema.safeParse({
        outputs: { templates: { broken: "---\nname: [unclosed\n---\nbody\n" } },
      });
      expect(result.success).toBe(false);
    });

    it("accepts prompts.system markdown documents and defaults to an empty map", () => {
      const result = appConfigSchema.safeParse({
        prompts: { system: { "team-base": "---\nname: 团队基底\n---\nYou review code.\n" } },
      });
      expect(result.success).toBe(true);
      if (!result.success) return;
      expect(result.data.prompts.system["team-base"]).toContain("You review code.");
      expect(appConfigSchema.parse({}).prompts.system).toEqual({});
    });

    it("rejects prompt documents with an unclosed frontmatter fence", () => {
      const result = appConfigSchema.safeParse({
        prompts: { system: { broken: "---\nname: x\n" } },
      });
      expect(result.success).toBe(false);
    });

    it("rejects unknown keys under prompts", () => {
      const result = appConfigSchema.safeParse({ prompts: { user: { x: "y" } } });
      expect(result.success).toBe(false);
    });

    it("accepts channel templates.problem/templates.summary named references", () => {
      const result = appConfigSchema.safeParse({
        outputs: {
          channels: [
            { name: "pr", kind: "gitea_issue", templates: { problem: "issue-problem", summary: "issue-summary" } },
          ],
        },
      });
      expect(result.success).toBe(true);
      if (!result.success) return;
      expect(result.data.outputs.channels[0]?.templates).toEqual({ problem: "issue-problem", summary: "issue-summary" });
    });

    it("rejects empty channel template references and unknown template keys", () => {
      expect(
        appConfigSchema.safeParse({
          outputs: { channels: [{ name: "pr", kind: "gitea_issue", templates: { problem: "" } }] },
        }).success,
      ).toBe(false);
      expect(
        appConfigSchema.safeParse({
          outputs: { channels: [{ name: "pr", kind: "gitea_issue", templates: { finding: "x" } }] },
        }).success,
      ).toBe(false);
    });
  });
});

import { readFile } from "node:fs/promises";

import { parse as parseYaml } from "yaml";
import { z } from "zod";

import { reviewMetricsConfigSchema } from "./config-review-observability.js";
import { reviewTargetKindSchema } from "./review-event.js";
import { markdownDocumentString } from "./markdown-document.js";
import {
  CONFIG_MATCHER_LIMITS,
  addSecretMutexIssues,
  assertConfigDatabaseFormat,
  configMatcherSchema,
  reasoningEffortSchema,
} from "./config-format.js";
import { validateWorkspaceDefinitions } from "./config-workspace.js";
import { agentWebSearchShape } from "./config-web-search.js";
import { reviewApiConfigSchema, validateReviewApiConfig, workspaceReviewApiConfigSchema } from "./config-review-api.js";
import { mergeReviewRouting, modelChainReferenceSchema, reviewRoutingIssues, reviewRoutingSchema, type ReviewRoutingConfig } from "./config-review-routing.js";
import { mergePiPackagePolicies, piPackageMapSchema, piPackageStoreSchema, piPluginMapSchema } from "./config-pi-packages.js";
import {
  autoCommitConfigSchema,
  type AutoCommitConfig,
} from "./auto-commit-policy.js";
import {
  pullRequestConfigSchema,
  type PullRequestConfig,
} from "./pull-request-policy.js";
import {
  REVIEW_DEFAULT_MAX_FILES,
  REVIEW_DEFAULT_MAX_PATCH_BYTES,
} from "./review-policy.js";
import { isPlainObject } from "./utils.js";
import { validateConfigNamespace, workspaceRootKeys } from "./config-format.js";
import {
  channelMemberDirectorySchema,
  imConfigSchema,
  wecomAppTargetSchema,
  isSocialImKind,
  decimalPlatformIdSchema,
  telegramActorIdSchema,
  telegramChatIdSchema,
  slackPlatformIdSchema,
} from "./im-config.js";

import {
  assertNoSecretEnvIssues,
  convertLegacyConfigDocument,
  parseRawConfigSource,
  workspaceCompactionFields,
  type ConfigConversionChange,
  type ConfigSourceMap,
  type ParseRawConfigOptions,
} from "./config-source.js";

export { workspaceRootKeys };

const reservedWorkspaceIds: Record<string, true> = {
  cache: true,
  defaults: true,
  instances: true,
};

export const workspaceIdSchema = z
  .string()
  .min(1)
  .refine((value) => reservedWorkspaceIds[value] !== true, {
    message:
      "workspace_id must not collide with reserved keys (cache, defaults, instances); see docs/ai/architecture.md §3.10 D14",
  });

/** Unrefined provider object; config-ui-spec reads `.shape` off this base. */
export const llmProviderObjectSchema = z
  .object({
    id: z.string().min(1),
    kind: z.enum([
      "openai_compatible",
      "azure_openai",
      "anthropic",
      "vertex_ai",
      "bedrock",
      "google_ai_studio",
      "ollama",
      "copilot",
    ]),
    base_url: z.string().url().optional(),
    api_key_env: z.string().min(1).optional(),
    /** Literal API key; mutually exclusive with api_key_env (literal wins). */
    api_key: z.string().min(1).optional(),
    api_version: z.string().min(1).optional(),
    copilot_auth_file: z.string().min(1).optional(),
    catalog_provider: z.string().min(1).optional(),
    catalog_id: z.string().min(1).optional(),
  })
  .passthrough();

export const llmProviderSchema = llmProviderObjectSchema.superRefine(
  (provider, ctx) =>
    addSecretMutexIssues(ctx, provider, [
      ["api_key", "api_key_env"],
      ["aws_access_key", "aws_access_key_env"],
      ["aws_secret_key", "aws_secret_key_env"],
      ["aws_session_token", "aws_session_token_env"],
      ["google_application_credentials", "google_application_credentials_env"],
    ]),
);

/**
 * Request-level overrides on a single model-chain entry (architecture §3.15). Wired
 * into resolveModelSpecFromChain since P4: maps merge by key over provider
 * fields, arrays replace wholesale; disabling a parameter is expressed
 * through drop_params, never JSON null. Provider id/kind, endpoint, and
 * credentials are not overridable here — those belong to the provider entity.
 */
export const modelRequestOverridesSchema = z
  .object({
    extra_params: z.record(z.string().min(1), z.unknown()).optional(),
    extra_body: z.record(z.string().min(1), z.unknown()).optional(),
    extra_headers: z.record(z.string().min(1), z.string()).optional(),
    reasoning_effort: reasoningEffortSchema.optional(),
    thinking_level: z
      .enum(["off", "minimal", "low", "medium", "high", "max"])
      .optional(),
    thinking_budget_tokens: z.number().int().positive().optional(),
    thinking: z.object({ enabled: z.boolean() }).passthrough().optional(),
    response_format: z
      .object({ kind: z.enum(["json_schema", "json_object", "text"]) })
      .passthrough()
      .optional(),
    tool_choice: z
      .union([
        z.enum(["auto", "none", "required"]),
        z.record(z.string().min(1), z.unknown()),
      ])
      .optional(),
    parallel_tool_calls: z.boolean().optional(),
    seed: z.number().int().optional(),
    logit_bias: z.record(z.string().min(1), z.number()).optional(),
    drop_params: z.array(z.string().min(1)).optional(),
    allowed_openai_params: z.array(z.string().min(1)).optional(),
  })
  .strict();

export const llmModelChainEntrySchema = z
  .object({
    provider: z.string().min(1),
    model: z.string().min(1),
    role: z.enum(["light", "heavy", "any"]),
    overrides: modelRequestOverridesSchema.optional(),
  })
  .passthrough();

export { modelChainReferenceSchema, type ReviewRoutingConfig } from "./config-review-routing.js";

export const llmRetrySchema = z
  .object({
    max_attempts: z.number().int().positive().optional(),
    respect_retry_after: z.boolean().optional(),
    backoff: z
      .object({
        kind: z.enum(["exponential", "linear", "constant"]),
        base_ms: z.number().positive().optional(),
        max_ms: z.number().positive().optional(),
        jitter: z.boolean().optional(),
      })
      .passthrough()
      .optional(),
    give_up_after_seconds: z.number().positive().optional(),
  })
  .passthrough()
  .optional();

export const llmBudgetSchema = z
  .object({
    per_run_usd: z.number().nonnegative().optional(),
    per_repo_daily_usd: z.number().nonnegative().optional(),
  })
  .passthrough()
  .optional();

export const llmPerProviderOverridesSchema = z
  .record(
    z.string().min(1),
    z
      .object({
        max_attempts: z.number().int().positive().optional(),
        give_up_after_seconds: z.number().positive().optional(),
      })
      .passthrough()
      .optional(),
  )
  .optional();

export const modelStatusSchema = z.enum([
  "stable",
  "preview",
  "experimental",
  "alpha",
  "beta",
  "deprecated",
  "shutdown",
]);

export const modelCatalogOverrideSchema = z
  .object({
    catalog_id: z.string().min(1).optional(),
    context_window: z.number().int().positive().optional(),
    max_input_tokens: z.number().int().positive().optional(),
    max_output_tokens: z.number().int().positive().optional(),
    cost_input_per_mtok: z.number().nonnegative().optional(),
    cost_output_per_mtok: z.number().nonnegative().optional(),
    cost_cache_read_per_mtok: z.number().nonnegative().optional(),
    cost_cache_write_per_mtok: z.number().nonnegative().optional(),
    cost_reasoning_per_mtok: z.number().nonnegative().optional(),
    cost_input_audio_per_mtok: z.number().nonnegative().optional(),
    cost_output_audio_per_mtok: z.number().nonnegative().optional(),
    supports_tool_call: z.boolean().optional(),
    supports_attachment: z.boolean().optional(),
    supports_vision: z.boolean().optional(),
    supports_cache_prompt: z.boolean().optional(),
    supports_reasoning: z.boolean().optional(),
    supported_reasoning_efforts: z.array(reasoningEffortSchema).optional(),
    default_reasoning_effort: reasoningEffortSchema.optional(),
    thinking_modes: z.array(z.string().min(1)).optional(),
    supports_interleaved_reasoning: z.boolean().optional(),
    interleaved_reasoning_field: z.string().min(1).optional(),
    supports_structured_output: z.boolean().optional(),
    supports_temperature: z.boolean().optional(),
    supports_streaming: z.boolean().optional(),
    supports_logprobs: z.boolean().optional(),
    supports_search: z.boolean().optional(),
    supports_computer_use: z.boolean().optional(),
    native_tool_capabilities: z.array(z.string().min(1)).optional(),
    supported_request_parameters: z.array(z.string().min(1)).optional(),
    unsupported_request_parameters: z.array(z.string().min(1)).optional(),
    input_modalities: z.array(z.string().min(1)).optional(),
    output_modalities: z.array(z.string().min(1)).optional(),
    display_name: z.string().min(1).optional(),
    family: z.string().min(1).optional(),
    knowledge_cutoff: z.string().min(1).optional(),
    training_cutoff: z.string().min(1).optional(),
    release_date: z.string().min(1).optional(),
    last_updated: z.string().min(1).optional(),
    model_status: modelStatusSchema.optional(),
    open_weights: z.boolean().optional(),
    license: z.string().min(1).optional(),
    model_links: z.record(z.string().min(1), z.string().min(1)).optional(),
    provider_display_name: z.string().min(1).optional(),
    provider_npm_package: z.string().min(1).optional(),
    provider_env_vars: z.array(z.string().min(1)).optional(),
    provider_api_base_url: z.string().url().optional(),
    provider_docs_url: z.string().url().optional(),
    provider_model_aliases: z.array(z.string().min(1)).optional(),
    provider_model_ids: z.array(z.string().min(1)).optional(),
    preferred_endpoint: z.string().min(1).optional(),
    latency_class: z.string().min(1).optional(),
    priority_tier_supported: z.boolean().optional(),
    rate_limit_tier: z.string().min(1).optional(),
    concurrency_limit: z.number().int().positive().optional(),
    throughput_hint_tokens_per_second: z.number().positive().optional(),
  })
  .passthrough();

export const modelCatalogSchema = z
  .object({
    enabled: z.boolean().default(false),
    source_url: z.string().url().default("https://models.dev/api.json"),
    refresh_interval_hours: z.number().int().positive().default(24),
    fetch_timeout_ms: z.number().int().positive().default(10000),
    offline: z.boolean().default(false),
    apply_to_model_spec: z.boolean().default(true),
    cache: z
      .object({
        backend: z.enum(["sqlite", "redis", "memory"]).default("sqlite"),
      })
      .passthrough()
      .default({ backend: "sqlite" }),
    overrides: z
      .record(z.string().min(1), modelCatalogOverrideSchema)
      .default({}),
  })
  .passthrough()
  .default({
    enabled: false,
    source_url: "https://models.dev/api.json",
    refresh_interval_hours: 24,
    fetch_timeout_ms: 10000,
    offline: false,
    apply_to_model_spec: true,
    cache: { backend: "sqlite" },
    overrides: {},
  });

export const compressionSchema = z
  .object({
    trigger_tokens: z.number().int().positive().optional(),
    max_input_ratio: z.number().min(0).max(1).optional(),
    summarize_model_role: z.string().min(1).optional(),
    keep_hunks_top_k: z.number().int().positive().optional(),
    context_lines: z.number().int().positive().optional(),
    per_model_overrides: z
      .record(
        z.string().min(1),
        z
          .object({
            trigger_tokens: z.number().int().positive().optional(),
          })
          .passthrough()
          .optional(),
      )
      .optional(),
  })
  .passthrough()
  .optional();

export const githubAppIdSchema = z.union([
  z.string().min(1),
  z.number().int().positive(),
]);

export const githubAppAuthSchema = z
  .object({
    app_id: githubAppIdSchema.optional(),
    client_id: z.string().min(1).optional(),
    private_key_env: z.string().min(1).optional(),
    private_key_path: z.string().min(1).optional(),
    /** Literal PEM (or base64 PEM) private key; mutually exclusive with the env/path forms. */
    private_key: z.string().min(1).optional(),
    installation_id: githubAppIdSchema.optional(),
  })
  .passthrough()
  .superRefine((app, ctx) => {
    const forms = ["private_key", "private_key_env", "private_key_path"].filter(
      (field) => app[field as keyof typeof app] !== undefined,
    );
    if (forms.length > 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `GitHub App credentials are mutually exclusive; set exactly one of private_key, private_key_env, private_key_path (got: ${forms.join(", ")}).`,
        path: ["private_key"],
      });
    }
  });

const feedbackId = z.string().regex(/^[1-9]\d{0,19}$/u);
const reviewFeedbackSchema = z.strictObject({
  analysis: z.strictObject({
    mode: z.enum(["rules_only", "shadow"]),
    model_chain: modelChainReferenceSchema.optional(),
    daily_budget_usd: z.number().min(0).max(1_000_000).optional(),
    global_daily_budget_usd: z.number().min(0).max(1_000_000).optional(),
  }).optional(),
  enabled: z.boolean(),
  repository_id: feedbackId,
  bot_id: feedbackId,
  bot_login: z.string().regex(/^[\w.-]{1,100}(?:\[bot\])?$/u),
  allowed_user_ids: z.array(feedbackId).max(256).default([]),
});

/** Unrefined trigger object; config-ui-spec reads `.shape` off this base. */
export const triggerObjectSchema = z
  .object({
    name: z.string().min(1),
    kind: z.enum([
      "gitea",
      "forgejo",
      "github",
      "gitlab",
      "p4",
      "svn",
      "scheduled",
      "manual",
    ]),
    enabled: z.boolean().optional(),
    watch_path: z.array(z.string().min(1)).optional(),
    include_cr_file: z.array(z.string().min(1)).optional(),
    exclude_cr_file: z.array(z.string().min(1)).optional(),
    commit_url_template: z.string().min(1).optional(),
    revision_url_template: z.string().min(1).optional(),
    change_url_template: z.string().min(1).optional(),
    app: githubAppAuthSchema.optional(),
    review_feedback: reviewFeedbackSchema.optional(),
    // Literal credential forms of the passthrough *_env references (declared
    // for documentation/mutex; the env twins stay passthrough).
    token: z.string().min(1).optional(),
    webhook_secret: z.string().min(1).optional(),
    user: z.string().min(1).optional(),
    ticket: z.string().min(1).optional(),
    password: z.string().min(1).optional(),
    username: z.string().min(1).optional(),
  })
  .passthrough();

export const triggerSchema = triggerObjectSchema.superRefine((trigger, ctx) => {
  addSecretMutexIssues(ctx, trigger, [
    ["token", "token_env"],
    ["webhook_secret", "webhook_secret_env"],
    ["user", "user_env"],
    ["ticket", "ticket_env"],
    ["password", "password_env"],
    ["username", "username_env"],
  ]);
  const feedback = trigger.review_feedback;
  if (!feedback) return;
  if (!["github", "gitea", "forgejo", "gitlab"].includes(trigger.kind)) {
    ctx.addIssue({ code: "custom", path: ["review_feedback"], message: "Review feedback requires GitHub, Gitea, Forgejo or GitLab." });
  }
  if (feedback.enabled && ((!trigger.webhook_secret?.trim() &&
      !(typeof trigger.webhook_secret_env === "string" && trigger.webhook_secret_env.trim())) ||
      (trigger.kind !== "github" && !(typeof trigger.base_url === "string" && trigger.base_url.trim())) ||
      trigger.repos !== undefined || feedback.allowed_user_ids.includes(feedback.bot_id))) {
    ctx.addIssue({ code: "custom", path: ["review_feedback"],
      message: "Feedback requires an authenticated single-repository trigger, a base URL outside GitHub and non-bot users." });
  }
});

export const noProblemsPolicySchema = z
  .object({
    action: z.enum(["publish", "suppress", "publish_if_summary"]),
  })
  .strict();

export const outputChannelOverrideSchema = z
  .object({
    no_problems: noProblemsPolicySchema.optional(),
    no_findings: z.never().optional(),
  })
  .passthrough();

export const outputChannelSchema = z
  .object({
    name: z.string().min(1),
    kind: z
      .string()
      .min(1)
      .refine((value) => value !== "gitea_finding_issue", {
        message:
          "gitea_finding_issue has been removed; use gitea_problem_issue.",
      }),
    trigger: z.string().min(1).optional(),
    mention_author: z.boolean().optional(),
    mention_fallback: z.enum(["all", "skip"]).optional(),
    no_problems: noProblemsPolicySchema.optional(),
    no_findings: z.never().optional(),
    commit_url_template: z.string().min(1).optional(),
    revision_url_template: z.string().min(1).optional(),
    change_url_template: z.string().min(1).optional(),
    /** Named references into outputs.templates, one per rendered kind. */
    templates: z
      .object({
        problem: z.string().min(1).optional(),
        summary: z.string().min(1).optional(),
      })
      .strict()
      .optional(),
    marker_prefix: z.string().min(1).optional(),
    marker_label: z.string().min(1).optional(),
    label_ids: z.array(z.number().int().positive()).optional(),
    labels: z.array(z.string().min(1)).optional(),
    issue_mode: z
      .enum(["per_problem", "consolidated", "per_commit"])
      .optional(),
    /**
     * Feishu/WeCom message verbosity when the summary route also records the full
     * report on an issue or PR/MR platform and links to it: `brief` (runtime
     * default) keeps headline + repository/target metadata + count + link,
     * `titles` adds per-problem title lines, `full` renders complete problem
     * sections. Consumed by feishu_bot/feishu_app/wecom_bot/wecom_app.
     */
    issue_link_card: z.enum(["brief", "titles", "full"]).optional(),
    resolved_action: z
      .enum(["none", "close", "mark_resolved", "delete"])
      .optional(),
    reopen_on_recurrence: z.boolean().optional(),
    assign_committer: z.boolean().optional(),
    owners_file: z.string().min(1).optional(),
    add_owners_as_assignees: z.boolean().optional(),
    severity_label_prefix: z.string().min(1).optional(),
    severity_label_colors: z
      .record(z.string().min(1), z.string().min(1))
      .optional(),
    review_mode: z.enum(["auto", "review", "comment"]).optional(),
    review_event: z.enum(["COMMENT", "REQUEST_CHANGES"]).optional(),
    review_update_strategy: z
      .enum(["always_new", "update_existing"])
      .optional(),
    notify_feishu: z
      .object({
        webhook_url_env: z.string().min(1).optional(),
        secret_env: z.string().min(1).optional(),
        /** Literal webhook URL; mutually exclusive with webhook_url_env. */
        webhook_url: z.string().min(1).optional(),
        /** Literal signing secret; mutually exclusive with secret_env. */
        secret: z.string().min(1).optional(),
      })
      .passthrough()
      .superRefine((notify, ctx) => {
        addSecretMutexIssues(ctx, notify, [
          ["webhook_url", "webhook_url_env"],
          ["secret", "secret_env"],
        ]);
        if (
          notify.webhook_url === undefined &&
          notify.webhook_url_env === undefined
        ) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "notify_feishu requires webhook_url or webhook_url_env.",
            path: ["webhook_url"],
          });
        }
      })
      .optional(),
    // Literal credential forms of the passthrough *_env references.
    token: z.string().min(1).optional(),
    webhook_url: z.string().min(1).optional(),
    secret: z.string().min(1).optional(),
    app_id: z.string().min(1).optional(),
    app_secret: z.string().min(1).optional(),
    app_secret_env: z.string().min(1).optional(),
    receive_id: z.string().min(1).optional(),
    receive_id_type: z
      .enum(["chat_id", "open_id", "user_id", "union_id", "email"])
      .optional(),
    /**
     * Reference into `im.connections`. New app channels require it; historical
     * feishu_app channels keep their inline credentials, but inline and
     * reference forms are mutually exclusive (IM design §2).
     */
    connection: z.string().min(1).optional(),
    /** Explicit same-tenant application credential for a Feishu webhook's image uploads. */
    image_connection: z.string().min(1).optional(),
    channel_id: z.string().min(1).optional(),
    chat_id: z.string().min(1).optional(),
    /** WeCom application send target: recipients or appchat, exclusively. */
    target: wecomAppTargetSchema.optional(),
    member_directory: channelMemberDirectorySchema.optional(),
    user_mappings: z
      .record(z.string().min(1), z.string().regex(/^ou_[A-Za-z0-9_-]+$/u))
      .optional(),
    /** Explicit author → file member key mapping; exclusive with user_mappings (member-directory design §2). */
    author_mappings: z.record(z.string().min(1), z.string().min(1)).optional(),
    guess_author: z.boolean().optional(),
  })
  .passthrough()
  .superRefine((channel, ctx) => {
    addSecretMutexIssues(ctx, channel, [
      ["token", "token_env"],
      ["webhook_url", "webhook_url_env"],
      ["secret", "secret_env"],
      ["app_secret", "app_secret_env"],
    ]);
    if (channel.image_connection && channel.kind !== "feishu_bot") {
      ctx.addIssue({ code: "custom", path: ["image_connection"], message: "Only feishu_bot supports image_connection." });
    }
    if (channel.connection !== undefined) {
      if (channel.kind === "feishu_app") {
        for (const inlineKey of [
          "app_id",
          "app_secret",
          "app_secret_env",
        ] as const) {
          if (channel[inlineKey] !== undefined) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: `feishu_app channels cannot mix inline ${inlineKey} with a connection reference; move credentials into im.connections.`,
              path: [inlineKey],
            });
          }
        }
      } else if (
        channel.kind !== "wecom_app" &&
        !isSocialImKind(channel.kind)
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `connection references are only supported by wecom_app/feishu_app channels, not kind "${channel.kind}".`,
          path: ["connection"],
        });
      }
    }
    if (isSocialImKind(channel.kind)) {
      const allowed = new Set([
        "name",
        "kind",
        "connection",
        "channel_id",
        "chat_id",
        "trigger",
        "templates",
        "no_problems",
        "mention_author",
        "mention_fallback",
        "member_directory",
        "author_mappings",
        "guess_author",
        "commit_url_template",
        "revision_url_template",
        "change_url_template",
      ]);
      for (const key of Object.keys(channel)) {
        if (!allowed.has(key))
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [key],
            message: `${channel.kind} does not support ${key}.`,
          });
      }
      if (channel.connection === undefined)
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["connection"],
          message: "social IM channels require a connection reference.",
        });
      const targetKey =
        channel.kind === "telegram_bot" ? "chat_id" : "channel_id";
      const targetSchema =
        channel.kind === "telegram_bot"
          ? telegramChatIdSchema
          : channel.kind === "discord_bot"
            ? decimalPlatformIdSchema
            : slackPlatformIdSchema;
      if (!targetSchema.safeParse(channel[targetKey]).success)
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [targetKey],
          message: "an exact platform destination ID is required.",
        });
      const wrongKey = targetKey === "chat_id" ? "channel_id" : "chat_id";
      if (channel[wrongKey] !== undefined)
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [wrongKey],
          message: "destination field does not match platform.",
        });
      if (channel.mention_fallback === "all")
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["mention_fallback"],
          message: "social IM only supports mention_fallback: skip.",
        });
      const directory = channel.member_directory;
      if (directory !== undefined) {
        const source = "source" in directory ? directory.source : "feishu_api";
        const apiSource =
          channel.kind === "slack_app"
            ? "slack_api"
            : channel.kind === "discord_bot"
              ? "discord_api"
              : undefined;
        if (source !== "file" && source !== apiSource)
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["member_directory"],
            message: "member directory source does not match platform.",
          });
        if ("identity_scope" in directory) {
          const scope =
            channel.kind === "slack_app"
              ? "slack_team"
              : channel.kind === "discord_bot"
                ? "discord_guild"
                : "telegram_bot";
          if (directory.identity_scope.kind !== scope)
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ["member_directory", "identity_scope", "kind"],
              message:
                "member directory identity scope does not match platform.",
            });
        }
      }
      if (
        directory === undefined ||
        !("source" in directory && directory.source === "file")
      ) {
        const idSchema =
          channel.kind === "slack_app"
            ? z.string().regex(/^[UW][A-Z0-9]{1,63}$/u)
            : channel.kind === "telegram_bot"
              ? telegramActorIdSchema
              : decimalPlatformIdSchema;
        for (const [key, id] of Object.entries(channel.author_mappings ?? {})) {
          if (!idSchema.safeParse(id).success)
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ["author_mappings", key],
              message:
                "author mappings require platform user IDs, not usernames or markup.",
            });
        }
      }
    } else if (
      channel.member_directory !== undefined &&
      "source" in channel.member_directory &&
      ["slack_api", "discord_api"].includes(channel.member_directory.source)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["member_directory"],
        message: "social API directories require a matching social IM channel.",
      });
    }
    if (channel.kind === "wecom_app" && channel.connection === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "wecom_app channels require a connection reference into im.connections.",
        path: ["connection"],
      });
    }
    if (channel.kind === "wecom_app" && channel.target === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "wecom_app channels require a send target (recipients or appchat).",
        path: ["target"],
      });
    }
    if (channel.target !== undefined && channel.kind !== "wecom_app") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `send targets are only supported by wecom_app channels, not kind "${channel.kind}".`,
        path: ["target"],
      });
    }
    if (
      channel.author_mappings !== undefined &&
      channel.user_mappings !== undefined
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "user_mappings and author_mappings are mutually exclusive on one channel.",
        path: ["author_mappings"],
      });
    }
    if (channel.kind === "feishu_app") {
      // Credentials come from im.connections when the channel references one;
      // the destination and base_url rules apply to both credential forms.
      if (!channel.receive_id)
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["receive_id"],
          message: "feishu_app requires receive_id.",
        });
      if (channel.connection === undefined) {
        if (!channel.app_id)
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["app_id"],
            message: "feishu_app requires app_id.",
          });
        if (!channel.app_secret && !channel.app_secret_env) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["app_secret"],
            message: "feishu_app requires app_secret or app_secret_env.",
          });
        }
      }
      if (
        channel.base_url !== undefined &&
        (typeof channel.base_url !== "string" ||
          !["https://open.feishu.cn", "https://open.larksuite.com"].includes(
            channel.base_url.replace(/\/+$/u, ""),
          ))
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["base_url"],
          message:
            "feishu_app base_url must be https://open.feishu.cn or https://open.larksuite.com.",
        });
      }
    }
  });

export const workspaceOutputsSchema = z
  .object({
    line_comments: z.array(z.string()).optional(),
    summary: z.array(z.string()).optional(),
    no_problems: noProblemsPolicySchema.optional(),
    no_findings: z.never().optional(),
    channel_overrides: z
      .record(z.string().min(1), outputChannelOverrideSchema)
      .optional(),
  })
  .strict();

export const outputAuthorResolutionSchema = z
  .object({
    email_mappings: z.record(z.string().min(1), z.string().min(1)).optional(),
    email_blacklist: z.array(z.string().email()).optional(),
    /**
     * Global default TTL for directory-backed channel member snapshots
     * (Feishu, Slack and Discord API directories). Channel-level
     * member_directory.cache_ttl_seconds wins when both are set; the runtime
     * default is 12h; 0 disables reuse. Capped at 7 days.
     */
    directory_cache_ttl_seconds: z.number().int().min(0).max(604800).optional(),
  })
  .passthrough()
  .optional();

export const outputRouteTargetKindSchema = z.preprocess((value) => {
  return value === "pr" ? "pull_request" : value;
}, reviewTargetKindSchema);

const legacyOutputRouteMatchSchema = z
  .object({
    trigger: z.string().min(1).optional(),
    target_kind: outputRouteTargetKindSchema.optional(),
  })
  .passthrough();

export const outputRouteSchema = z
  .object({
    match: legacyOutputRouteMatchSchema
      .extend({ repo_ref: z.string().min(1).optional() })
      .optional(),
    line_comments: z.array(z.string()).optional(),
    summary: z.array(z.string()).optional(),
  })
  .passthrough();

export const sandboxSchema = z
  .object({
    kind: z
      .enum([
        "native",
        "docker",
        "podman",
        "docker_socket",
        "k8s_pod",
        "firecracker",
      ])
      .optional(),
    engine: z.enum(["auto", "docker", "podman"]).optional(),
    image: z.string().min(1).optional(),
  })
  .strict();
export const agentKindSchema = z.enum(["builtin"]);

const contextCompactionShape = workspaceCompactionFields;

export const contextCompactionSchema = z
  .object({
    auto: contextCompactionShape.auto.default(true),
    threshold_percent: contextCompactionShape.threshold_percent.optional(),
    trigger_tokens: contextCompactionShape.trigger_tokens.optional(),
    prune: contextCompactionShape.prune.default(true),
  })
  .strict();

export {
  agentWebSearchCredentialProviderSchema,
  agentWebSearchCredentialSchema,
  agentWebSearchSearxngSchema,
} from "./config-web-search.js";

export const agentWebSearchSchema = z
  .object({
    enabled: agentWebSearchShape.enabled.default(false),
    providers: agentWebSearchShape.providers.default([]),
    exclude: agentWebSearchShape.exclude.default([]),
    timeout_seconds: agentWebSearchShape.timeout_seconds.optional(),
    credentials: agentWebSearchShape.credentials.default({}),
    searxng: agentWebSearchShape.searxng.optional(),
  })
  .strict()
  .default({ enabled: false, providers: [], exclude: [], credentials: {} });

export const triageSchema = z
  .object({
    enabled: z.boolean().default(false),
    actions: z.array(z.enum(["close"])).default(["close"]),
    categories_close: z
      .array(
        z.enum([
          "spam",
          "invalid",
          "duplicate",
          "resolved",
          "out_of_scope",
          "stale",
        ]),
      )
      .default(["spam", "invalid"]),
    events: z.array(z.enum(["issues"])).default(["issues"]),
    custom_prompt: z.string().min(1).optional(),
    dry_run: z.boolean().default(false),
  })
  .passthrough()
  .default({
    enabled: false,
    actions: ["close"],
    categories_close: ["spam", "invalid"],
    events: ["issues"],
    dry_run: false,
  });

/**
 * Explicit portable shape of the `review` section. The schema below is reused
 * at three layers of the app config; without a named type the serialized
 * declaration triples every nested union and exceeds the compiler's
 * declaration-emit limit (TS7056).
 */
export interface ReviewConfig {
  languages_auto_detect?: boolean | undefined;
  include?: string[] | undefined;
  exclude?: string[] | undefined;
  /** Exact Git push branches and PR/MR targets to ignore at admission. */
  exclude_branches?: string[] | undefined;
  max_files?: number | undefined;
  max_patch_bytes?: number | undefined;
  max_task_requests?: number | undefined;
  max_task_tokens?: number | undefined;
  max_task_seconds?: number | undefined;
  routing?: ReviewRoutingConfig | undefined;
  incremental?: boolean | undefined;
  skip_lgtm?: boolean | undefined;
  output_language?: string | undefined;
  commit_strategy?: "per_commit" | "aggregate" | "head_only" | undefined;
  auto_commit?: AutoCommitConfig | undefined;
  pull_request?: PullRequestConfig | undefined;
  log_thinking?: boolean | undefined;
  git?: { allow_deepen?: boolean | undefined } | undefined;
  labels?:
    | {
        ignore?: string[] | undefined;
        auto_tag?: string | undefined;
        reviewed_tag?: string | undefined;
      }
    | undefined;
  problem_issue?: { max_recent_issues?: number | undefined } | undefined;
  fetch_extra?:
    | {
        max_bytes?: number | undefined;
        max_files?: number | undefined;
        allow_paths?: string[] | undefined;
      }
    | undefined;
  reflection?:
    | {
        enabled?: boolean | undefined;
        mode?: "off" | "light" | "thorough" | undefined;
        memory?:
          | {
              max_size_kb?: number | undefined;
              max_entries?: number | undefined;
              retention_days?: number | undefined;
            }
          | undefined;
      }
    | undefined;
  [key: string]: unknown;
}

const reviewSchema: z.ZodType<ReviewConfig> = z
  .object({
    languages_auto_detect: z.boolean().optional(),
    include: z.array(z.string()).optional(),
    exclude: z.array(z.string()).optional(),
    exclude_branches: z.array(z.string().trim().min(1)).optional(),
    max_files: z.number().int().positive().optional(),
    max_patch_bytes: z.number().int().positive().optional(),
    max_task_requests: z.int().positive().optional(),
    max_task_tokens: z.int().positive().optional(),
    max_task_seconds: z.int().positive().max(2_147_483).optional(),
    routing: reviewRoutingSchema.optional(),
    incremental: z.boolean().optional(),
    skip_lgtm: z.boolean().optional(),
    output_language: z.string().min(1).optional(),
    commit_strategy: z
      .enum(["per_commit", "aggregate", "head_only"])
      .optional(),
    auto_commit: autoCommitConfigSchema.optional(),
    pull_request: pullRequestConfigSchema.optional(),
    log_thinking: z.boolean().optional(),
    git: z
      .object({
        allow_deepen: z.boolean().optional(),
      })
      .strict()
      .optional(),
    labels: z
      .object({
        ignore: z.array(z.string().min(1)).optional(),
        auto_tag: z.string().min(1).optional(),
        reviewed_tag: z.string().min(1).optional(),
      })
      .strict()
      .optional(),
    problem_issue: z
      .object({
        max_recent_issues: z.number().int().min(1).max(200).optional(),
      })
      .strict()
      .optional(),
    fetch_extra: z
      .object({
        max_bytes: z.number().int().positive().optional(),
        max_files: z.number().int().positive().optional(),
        allow_paths: z.array(z.string()).optional(),
      })
      .strict()
      .optional(),
    reflection: z
      .object({
        enabled: z.boolean().optional(),
        mode: z.enum(["off", "light", "thorough"]).optional(),
        memory: z
          .object({
            max_size_kb: z.number().int().positive().optional(),
            max_entries: z.number().int().positive().optional(),
            retention_days: z.number().int().positive().optional(),
          })
          .strict()
          .optional(),
      })
      .strict()
      .optional(),
  })
  .passthrough();

export const contextRepositoryAliasSchema = z
  .string()
  .min(1)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/u, {
    message:
      "context repository alias must be path-safe (letters, digits, '.', '_', '-'; no slashes)",
  });

export const contextRepositorySchema = z
  .object({
    alias: contextRepositoryAliasSchema,
    kind: z.enum(["git", "p4", "svn"]),
    url: z.string().min(1).optional(),
    ref: z.string().min(1).optional(),
    token_env: z.string().min(1).optional(),
    /** Literal VCS token; mutually exclusive with token_env (literal wins). */
    token: z.string().min(1).optional(),
    repository_url: z.string().min(1).optional(),
    revision: z
      .union([z.string().min(1), z.number().int().positive()])
      .optional(),
    port: z.string().min(1).optional(),
    user_env: z.string().min(1).optional(),
    ticket_env: z.string().min(1).optional(),
    password_env: z.string().min(1).optional(),
    user: z.string().min(1).optional(),
    ticket: z.string().min(1).optional(),
    password: z.string().min(1).optional(),
    depot_path: z.string().min(1).optional(),
    max_mb: z.number().int().positive().optional(),
  })
  .strict()
  .superRefine((repo, ctx) => {
    addSecretMutexIssues(ctx, repo, [
      ["token", "token_env"],
      ["user", "user_env"],
      ["ticket", "ticket_env"],
      ["password", "password_env"],
    ]);
    const forbid = (fields: readonly string[], allowedBy: string) => {
      for (const field of fields) {
        if (repo[field as keyof typeof repo] !== undefined) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `context_repositories field '${field}' is only valid for kind: ${allowedBy}; see docs/ai/architecture.md §3.2.2`,
            path: [field],
          });
        }
      }
    };

    if (repo.kind === "git") {
      if (!repo.url) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            "kind: git context repository requires url; see docs/ai/architecture.md §3.2.2",
          path: ["url"],
        });
      }
      forbid(
        [
          "repository_url",
          "revision",
          "port",
          "user_env",
          "ticket_env",
          "password_env",
          "user",
          "ticket",
          "password",
          "depot_path",
        ],
        "svn/p4",
      );
    } else if (repo.kind === "svn") {
      if (!repo.repository_url) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            "kind: svn context repository requires repository_url; see docs/ai/architecture.md §3.2.2",
          path: ["repository_url"],
        });
      }
      forbid(
        [
          "url",
          "ref",
          "token_env",
          "token",
          "port",
          "user_env",
          "ticket_env",
          "password_env",
          "user",
          "ticket",
          "password",
          "depot_path",
        ],
        "git/p4",
      );
    } else {
      if (!repo.depot_path) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            "kind: p4 context repository requires depot_path; see docs/ai/architecture.md §3.2.2",
          path: ["depot_path"],
        });
      }
      forbid(["url", "ref", "token_env", "token", "repository_url"], "git/svn");
    }
  });

export const contextRepositoriesSchema = z
  .array(contextRepositorySchema)
  .superRefine((repos, ctx) => {
    const seen = new Set<string>();
    repos.forEach((repo, index) => {
      if (seen.has(repo.alias)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `duplicate context repository alias '${repo.alias}'; aliases must be unique per workspace`,
          path: [index, "alias"],
        });
      }
      seen.add(repo.alias);
    });
  });

export const workspacePromptSchema = z
  .object({
    base_system_prompt_file: z.string().min(1).optional(),
    /** Named reference into prompts.system; replaces the built-in base prompt. */
    system_prompt: z.string().min(1).optional(),
    /** Named reference into prompts.system; appended after the resolved base prompt. */
    extra_system_prompt: z.string().min(1).optional(),
    force_skills: z.array(z.string().min(1)).optional(),
  })
  .strict()
  .optional();

/** Workspace-layer agent selection (defaults and instances share this shape). */
export const workspaceAgentSelectionSchema = z
  .object({
    default: agentKindSchema.optional(),
    timeout_seconds: z.number().int().positive().optional(),
    auto_approve: z.boolean().optional(),
    // Layered overrides must not materialize defaults from the global schemas.
    context_compaction: z.object(contextCompactionShape).partial().optional(),
    web_search: z.object(agentWebSearchShape).partial().optional(),
    packages: piPackageMapSchema.optional(),
    plugins: piPluginMapSchema.optional(),
  })
  .strict();

/**
 * One workspace match rule (architecture §3.10): rules are OR-ed; triggers/source
 * conditions inside a rule are AND-ed; array triggers are OR-ed. At least one
 * condition is required.
 */
export const workspaceMatchRuleSchema = z
  .object({
    id: z.string().min(1).optional(),
    triggers: z.array(z.string().min(1)).min(1).optional(),
    source: z.record(z.string().min(1), configMatcherSchema).optional(),
  })
  .strict()
  .superRefine((rule, ctx) => {
    if (rule.triggers === undefined && rule.source === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "match rule must set at least one of triggers or source",
      });
    }
  });

export const workspaceInstanceSchema = z
  .object({
    enabled: z.boolean().optional(),
    model_chain: modelChainReferenceSchema.optional(),
    triage_model_chain: modelChainReferenceSchema.optional(),
    author_resolution_model_chain: modelChainReferenceSchema.optional(),
    source_repo: z
      .object({
        trigger: z.string().min(1),
        repo: z.string().min(1),
      })
      .strict()
      .optional(),
    // v2 multi-project form (architecture §3.10); mutually exclusive with source_repo,
    // enforced together with trigger references by validateWorkspaceDefinitions.
    match: z
      .array(workspaceMatchRuleSchema)
      .max(CONFIG_MATCHER_LIMITS.maxRulesPerGroup)
      .optional(),
    work_path: z.string().min(1).optional(),
    agent: workspaceAgentSelectionSchema.optional(),
    review: reviewSchema.optional(),
    review_api: workspaceReviewApiConfigSchema.optional(),
    outputs: workspaceOutputsSchema.optional(),
    sandbox: sandboxSchema.optional(),
    triage: triageSchema.unwrap().optional(),
    prompt: workspacePromptSchema,
    context_repositories: contextRepositoriesSchema.optional(),
    auth: z
      .object({
        api_key_env: z.string().min(1).optional(),
        /** Literal API key; mutually exclusive with api_key_env (literal wins). */
        api_key: z.string().min(1).optional(),
        enabled: z.boolean().default(true),
      })
      .passthrough()
      .superRefine((auth, ctx) =>
        addSecretMutexIssues(ctx, auth, [["api_key", "api_key_env"]]),
      )
      .optional(),
  })
  .strict();

const workspaceConfigFileSchema = workspaceInstanceSchema
  .omit({ sandbox: true, review_api: true })
  .extend({
    // Repository-owned files may select an adapter, but cannot grant approval,
    // change process limits or forward deployment credentials.
    agent: workspaceAgentSelectionSchema.pick({ default: true }).optional(),
  })
  .strict();

export const trustProxyValueSchema: z.ZodType<
  boolean | "loopback" | "linklocal" | "uniquelocal" | readonly string[]
> = z.union([
  z.boolean(),
  z.enum(["loopback", "linklocal", "uniquelocal"]),
  z.array(z.string().min(1)),
]);

export const authSchema = z
  .object({
    api_key_env: z.string().min(1).optional(),
    /** Literal API key; mutually exclusive with api_key_env (literal wins). */
    api_key: z.string().min(1).optional(),
    enabled: z.boolean().default(true),
  })
  .passthrough()
  .superRefine((auth, ctx) =>
    addSecretMutexIssues(ctx, auth, [["api_key", "api_key_env"]]),
  )
  .optional();

export const serverSchema = z
  .object({
    port: z.number().int().positive().default(8080),
    hostname: z.string().min(1).default("0.0.0.0"),
    trust_proxy: trustProxyValueSchema.default(false),
    base_url: z.string().min(1).optional(),
    path_prefix: z.string().min(1).optional(),
    auth: authSchema,
  })
  .passthrough()
  .default({ port: 8080, hostname: "0.0.0.0", trust_proxy: false });

export const storageDatabaseSchema = z
  .object({
    kind: z.enum(["sqlite", "postgres"]).default("sqlite"),
    /**
     * Startup migration mode (P2/M19): `auto` applies pending schema steps
     * through the shared MigrationRunner at open; `verify` refuses to start
     * when the ledger is behind, drifted, or newer than this program.
     */
    migrate: z.enum(["auto", "verify"]).default("auto"),
    sqlite: z
      .object({
        path: z.string().min(1).default("/app/data/aicr.sqlite"),
      })
      .passthrough()
      .default({ path: "/app/data/aicr.sqlite" }),
    postgres: z
      .object({
        url_env: z.string().min(1).optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough()
  .prefault({ kind: "sqlite", sqlite: { path: "/app/data/aicr.sqlite" } });

export const storageCacheSchema = z
  .object({
    kind: z.enum(["memory", "redis", "none"]).default("memory"),
    redis: z
      .object({
        url_env: z.string().min(1).optional(),
      })
      .passthrough()
      .optional(),
    ttl_seconds: z.number().int().positive().optional(),
  })
  .passthrough()
  .default({ kind: "memory" });

export const storageObjectSchema = z
  .object({
    kind: z.enum(["filesystem", "s3"]).default("filesystem"),
    filesystem: z
      .object({
        root: z.string().min(1).default("/app/data/objects"),
      })
      .passthrough()
      .default({ root: "/app/data/objects" }),
    s3: z
      .object({
        endpoint_url_env: z.string().min(1).optional(),
        bucket: z.string().min(1).optional(),
        region_env: z.string().min(1).optional(),
        access_key_id_env: z.string().min(1).optional(),
        secret_access_key_env: z.string().min(1).optional(),
        force_path_style: z.boolean().optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough()
  .default({ kind: "filesystem", filesystem: { root: "/app/data/objects" } });

export const historyRetentionPolicySchema = z.object({
  max_count: z.number().int().min(1).max(1_000_000).default(2000),
  max_age_months: z.number().int().min(1).max(1200).default(6),
});

export const storageSchema = z
  .object({
    database: storageDatabaseSchema,
    cache: storageCacheSchema,
    object: storageObjectSchema,
    retention: z
      .object({
        deleted_project_grace_days: z.number().int().nonnegative().default(30),
        // Optional parents preserve the canonical shape of pre-upgrade snapshots.
        recent_runs: historyRetentionPolicySchema.optional(),
        events: historyRetentionPolicySchema.optional(),
        queue: historyRetentionPolicySchema
          .extend({
            max_count: z.number().int().min(1).max(1_000_000).default(1000),
          })
          .optional(),
      })
      .passthrough()
      .default({ deleted_project_grace_days: 30 }),
  })
  .passthrough()
  .prefault({});

export const adminAuthSchema = z
  .object({
    username_env: z.string().min(1).default("AICR_ADMIN_USERNAME"),
    password_env: z.string().min(1).default("AICR_ADMIN_PASSWORD"),
    password_hash_env: z.string().min(1).optional(),
    /** Literal password; mutually exclusive with password_env (literal wins). */
    password: z.string().min(1).optional(),
    /** Literal sha256:<hex> password hash; mutually exclusive with password_hash_env. */
    password_hash: z.string().min(1).optional(),
    session_ttl_seconds: z.number().int().positive().default(86400),
  })
  .passthrough()
  .superRefine((admin, ctx) => {
    // password_env defaults to AICR_ADMIN_PASSWORD; only an explicitly chosen
    // (non-default) env name conflicts with a literal password.
    addSecretMutexIssues(
      ctx,
      {
        ...admin,
        password_env:
          admin.password_env === "AICR_ADMIN_PASSWORD"
            ? undefined
            : admin.password_env,
      },
      [
        ["password", "password_env"],
        ["password_hash", "password_hash_env"],
      ],
    );
  })
  .prefault({});

/**
 * Dynamic config source switch (architecture §3.15). Bootstrap-owned: the database can
 * never edit the switch that decides where configuration comes from. When
 * `database.enabled` is false the process keeps the file-only behavior and
 * never opens a config store for revisions; when enabled, admission reads the
 * durable head (P4) and the admin API can publish revisions (P5). Redis as a
 * config backend reuses the `storage.cache.redis` connection declaration.
 */
export const configSourcesSchema = z
  .object({
    secret_refs: z
      .array(
        z
          .object({
            env: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
            target: z.array(z.string().min(1)).min(1),
            destinations: z.record(z.string().min(1), z.unknown()),
          })
          .strict(),
      )
      .optional(),
    database: z
      .object({
        enabled: z.boolean().default(false),
        backend: z.enum(["storage", "redis"]).default("storage"),
        namespace: z
          .string()
          .refine((value) => {
            try {
              validateConfigNamespace(value);
              return true;
            } catch {
              return false;
            }
          }, "Config namespace must be 1..64 safe identifier characters.")
          .default("default"),
      })
      .strict()
      .default({ enabled: false, backend: "storage", namespace: "default" }),
    runtime: z
      .object({
        /** Background refresh cadence; NOT the admission consistency barrier. */
        refresh_interval_seconds: z.number().int().min(1).max(3600).default(5),
      })
      .strict()
      .default({ refresh_interval_seconds: 5 }),
  })
  .strict()
  .prefault({});

/**
 * Named system-prompt documents (markdown with optional frontmatter metadata),
 * referenced from workspace prompt config: `system_prompt` replaces the
 * built-in base prompt; `extra_system_prompt` is appended after the resolved
 * base. Values are never treated as credentials.
 */
export const promptsConfigSchema = z
  .object({
    system: z.record(z.string().min(1), markdownDocumentString).default({}),
  })
  .strict();

export const llmConfigSchema = z
  .object({
    providers: z.array(llmProviderSchema).default([]),
    model_chain: z
      .record(
        modelChainReferenceSchema,
        z.array(llmModelChainEntrySchema).min(1),
        {
          error: (issue) =>
            issue.code === "invalid_type" && issue.input !== undefined
              ? "llm.model_chain must be a mapping of group names to model lists; move the old array to llm.model_chain.default"
              : undefined,
        },
      )
      .default({}),
    default_model_chain: modelChainReferenceSchema.default("default"),
    triage_model_chain: modelChainReferenceSchema.optional(),
    author_resolution_model_chain: modelChainReferenceSchema.optional(),
    retry: llmRetrySchema,
    per_provider_overrides: llmPerProviderOverridesSchema,
    budget: llmBudgetSchema,
    model_catalog: modelCatalogSchema,
  })
  .passthrough();

export const outputsConfigSchema = z
  .object({
    template_engine: z.enum(["handlebars", "eta"]).default("handlebars"),
    /**
     * Named template documents (markdown with optional frontmatter metadata),
     * referenced per kind from output channels via `templates.problem` /
     * `templates.summary`. Values are never treated as credentials.
     */
    templates: z.record(z.string().min(1), markdownDocumentString).default({}),
    no_problems: noProblemsPolicySchema.optional(),
    no_findings: z.never().optional(),
    channels: z.array(outputChannelSchema).default([]),
    author_resolution: outputAuthorResolutionSchema,
    routes: z
      .object({
        default: outputRouteSchema
          .extend({ match: legacyOutputRouteMatchSchema.optional() })
          .optional(),
        rules: z.array(outputRouteSchema).default([]),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

export const queueConfigSchema = z
  .object({
    kind: z.enum(["memory", "sqlite", "redis", "rabbitmq"]).default("memory"),
    sqlite: z
      .object({
        path: z.string().min(1).optional(),
        lock_ttl_seconds: z.number().int().positive().optional(),
      })
      .passthrough()
      .optional(),
    workers: z
      .object({
        concurrency: z.number().int().positive().optional(),
        per_workspace_concurrency: z.number().int().positive().optional(),
        lock_ttl_seconds: z.number().int().positive().optional(),
      })
      .passthrough()
      .optional(),
    rate_limit: z
      .object({
        per_provider_rps: z
          .record(z.string().min(1), z.number().positive())
          .optional(),
      })
      .passthrough()
      .optional(),
    retry: z
      .object({
        attempts: z.number().int().positive().optional(),
        backoff: z
          .object({
            kind: z.enum(["exponential", "linear", "constant"]),
            base_ms: z.number().positive().optional(),
            max_ms: z.number().positive().optional(),
            jitter: z.boolean().optional(),
          })
          .passthrough()
          .optional(),
      })
      .passthrough()
      .optional(),
    dead_letter: z
      .object({
        enabled: z.boolean().optional(),
        max_age_hours: z.number().int().positive().optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

export const DEFAULT_IMPROVEMENT_KNOWLEDGE_MIB = 256;

export const agentConfigSchema = z
  .object({
    default: agentKindSchema.default("builtin"),
    timeout_seconds: z.number().int().positive().default(1800),
    auto_approve: z.boolean().default(true),
    review_progress_hints: z.boolean().optional(),
    // No kind default (H04): an unset kind means "auto-detect, native
    // fallback allowed", while an explicit container kind is a trust
    // statement that must not silently downgrade when preflight fails.
    sandbox: sandboxSchema.default({}),
    context_compaction: contextCompactionSchema.default({
      auto: true,
      prune: true,
    }),
    web_search: agentWebSearchSchema,
    packages: piPackageMapSchema.optional(),
    plugins: piPluginMapSchema.optional(),
    package_store: piPackageStoreSchema.optional(),
    improvement_loop: z.strictObject({
      model_chain: modelChainReferenceSchema.optional(),
      knowledge_dir: z.string().trim().min(1).max(1024).refine(path => !/\p{Cc}/u.test(path)).optional(),
      // Apply the default at runtime so older persisted configuration keeps its original hash.
      max_knowledge_mib: z.int().positive().max(Math.floor(Number.MAX_SAFE_INTEGER / (1024 * 1024))).optional(),
    }).optional(),
  })
  .strict();

export const workspacesCacheSchema = z
  .object({
    max_total_gb: z.number().positive().default(50),
    eviction: z.enum(["lru", "mru", "ttl"]).default("lru"),
    ttl_days: z.number().int().positive().default(30),
  })
  .strict();

export const workspacesDefaultsSchema = z
  .object({
    model_chain: modelChainReferenceSchema.optional(),
    triage_model_chain: modelChainReferenceSchema.optional(),
    author_resolution_model_chain: modelChainReferenceSchema.optional(),
    sandbox: sandboxSchema.optional(),
    review: reviewSchema.optional(),
    agent: workspaceAgentSelectionSchema.optional(),
    outputs: workspaceOutputsSchema.optional(),
    prompt: workspacePromptSchema,
    context_repositories: contextRepositoriesSchema.optional(),
  })
  .strict();

export const workspacesConfigSchema = z
  .object({
    // Layout root for workspace instances (architecture §3.10). Relative paths resolve
    // against the server base directory; when unset the historical
    // `<baseDir>/workspaces` root is used. Consumed by the runtime matcher
    // wiring (P1b).
    root: z.string().min(1).optional(),
    cache: workspacesCacheSchema.default({
      max_total_gb: 50,
      eviction: "lru",
      ttl_days: 30,
    }),
    defaults: workspacesDefaultsSchema.default({}),
    instances: z.record(workspaceIdSchema, workspaceInstanceSchema).default({}),
  })
  .strict();

// ---------------------------------------------------------------------------
// v2 routing rules (architecture §3.15). The v1 file schema does NOT accept `routing`;
// the merged effective document (file + database, format version 2) may carry
// it when database route records exist. Route records narrow trigger-admitted
// traffic; they can never widen a trigger's repository authorization, because
// admission runs before route selection.
// ---------------------------------------------------------------------------

/** Analysis overrides allowed on a routing rule (architecture §3.15; inheritable subset). */
export const routingRuleAnalysisSchema = z
  .object({
    model_chain: modelChainReferenceSchema.optional(),
    triage_model_chain: modelChainReferenceSchema.optional(),
    agent: workspaceAgentSelectionSchema.omit({ packages: true, plugins: true }).optional(),
    sandbox: sandboxSchema.optional(),
    review: reviewSchema.optional(),
    compression: compressionSchema.optional(),
  })
  .strict();

/** Output channel selection on a routing rule; `[]` explicitly closes a kind. */
export const routingRuleOutputsSchema = z
  .object({
    line_comments: z.array(z.string().min(1)).optional(),
    summary: z.array(z.string().min(1)).optional(),
  })
  .strict();

export const routingRuleMatchSchema = z
  .object({
    triggers: z.array(z.string().min(1)).min(1).optional(),
    target_kinds: z.array(reviewTargetKindSchema).min(1).optional(),
    source: z
      .object({
        repo_ref: configMatcherSchema.optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export const routingRuleSchema = z
  .object({
    id: z.string().min(1),
    enabled: z.boolean().default(true),
    priority: z.number().int().default(0),
    match: routingRuleMatchSchema.optional(),
    workspace: z.string().min(1),
    analysis: routingRuleAnalysisSchema.optional(),
    outputs: routingRuleOutputsSchema.optional(),
  })
  .strict();

export const routingConfigSchema = z
  .object({
    rules: z.array(routingRuleSchema).default([]),
  })
  .strict();

export type RoutingRule = z.infer<typeof routingRuleSchema>;
export type RoutingConfig = z.infer<typeof routingConfigSchema>;

// ---------------------------------------------------------------------------
// Code search index (architecture §3.x). Optional and default-free like `im`:
// an absent `search` node must keep the historical canonical document and
// snapshot hash bit-identical, so code-side defaults live in
// `resolveSearchTgrepConfig` and every consumer must go through it.
// ---------------------------------------------------------------------------

export const searchTgrepSchema = z
  .object({
    enabled: z.boolean().default(true),
    /** Use the isolated cross-revision Git builder unless explicitly disabled. */
    incremental: z.boolean().default(true),
    /** Optional external cache root; defaults to `<instanceRoot>/.tgrep-cache`. */
    data_dir: z.string().min(1).optional(),
    /** Rebuild the index when the recorded head revision or this TTL drifts. */
    index_ttl_seconds: z.number().int().positive().default(86400),
    /** Housekeeping removes index caches not used for longer than this. */
    cleanup_after_days: z.number().int().positive().default(7),
    /** Bound one index build; a timeout never fails the review. */
    build_timeout_seconds: z.number().int().positive().default(600),
  })
  .strict();

export const searchConfigSchema = z
  .object({
    tgrep: searchTgrepSchema,
  })
  .strict();

export type SearchConfig = z.infer<typeof searchConfigSchema>;
export type SearchTgrepConfig = z.infer<typeof searchTgrepSchema>;

export interface ResolvedSearchTgrepConfig {
  readonly enabled: boolean;
  readonly incremental?: boolean;
  /** External cache root; undefined means per-instance `<instanceRoot>/.tgrep-cache`. */
  readonly dataDir?: string;
  readonly indexTtlMs: number;
  readonly cleanupAfterMs: number;
  readonly buildTimeoutMs: number;
}

/** Code-side defaults for the optional `search.tgrep` section (see schema note). */
export function resolveSearchTgrepConfig(
  search: SearchConfig | undefined,
): ResolvedSearchTgrepConfig {
  const tgrep = search?.tgrep;
  return {
    enabled: tgrep?.enabled ?? true,
    incremental: tgrep?.incremental ?? true,
    ...(tgrep?.data_dir !== undefined ? { dataDir: tgrep.data_dir } : {}),
    indexTtlMs: (tgrep?.index_ttl_seconds ?? 86400) * 1000,
    cleanupAfterMs: (tgrep?.cleanup_after_days ?? 7) * 24 * 60 * 60 * 1000,
    buildTimeoutMs: (tgrep?.build_timeout_seconds ?? 600) * 1000,
  };
}

const appConfigObjectSchema = z
  .object({
    storage: storageSchema,
    admin: adminAuthSchema,
    config_sources: configSourcesSchema,
    server: serverSchema,
    llm: llmConfigSchema.prefault({ providers: [], model_chain: {} }),
    triggers: z.array(triggerSchema).default([]),
    outputs: outputsConfigSchema.default({
      template_engine: "handlebars",
      templates: {},
      channels: [],
    }),
    prompts: promptsConfigSchema.default({ system: {} }),
    queue: queueConfigSchema.default({ kind: "memory" }),
    agent: agentConfigSchema.default({
      default: "builtin",
      timeout_seconds: 1800,
      auto_approve: true,
      sandbox: {},
      context_compaction: { auto: true, prune: true },
      web_search: {
        enabled: false,
        providers: [],
        exclude: [],
        credentials: {},
      },
    }),
    compression: compressionSchema,
    review: reviewSchema.default({
      incremental: true,
      skip_lgtm: true,
      languages_auto_detect: true,
      include: ["**/*"],
      exclude: ["**/vendor/**", "**/*.min.js", "**/*.lock"],
      max_files: REVIEW_DEFAULT_MAX_FILES,
      max_patch_bytes: REVIEW_DEFAULT_MAX_PATCH_BYTES,
      output_language: "zh-CN",
      commit_strategy: "aggregate",
    }),
    workspaces: workspacesConfigSchema.default({
      cache: { max_total_gb: 50, eviction: "lru", ttl_days: 30 },
      defaults: {},
      instances: {},
    }),
    /**
     * IM connections and command bindings (IM design §2). Optional and
     * default-free: absent nodes must keep the historical canonical document
     * and snapshot hash bit-identical (execution contracts §1).
     */
    im: imConfigSchema.optional(),
    search: searchConfigSchema.optional(),
    observability: z.strictObject({
      review_metrics: reviewMetricsConfigSchema.optional(),
    }).optional(),
    review_api: reviewApiConfigSchema.optional(),
  })
  .strict();

type AppConfigRefinementTarget = z.infer<typeof appConfigObjectSchema>;

const appConfigRefinement = (
  config: AppConfigRefinementTarget,
  ctx: z.RefinementCtx,
): void => {
  validateReviewApiConfig(config.review_api, config.workspaces.instances, ctx);
  const piLayers = [
    { owner: "global", policy: config.agent },
    { owner: "workspace-defaults", policy: config.workspaces.defaults.agent },
  ];
  const validatePiPolicy = (layers: Parameters<typeof mergePiPackagePolicies>[0], path: string[]): void => {
    try {
      mergePiPackagePolicies(layers);
    } catch (error) {
      ctx.addIssue({ code: "custom", path, message: error instanceof Error ? error.message : "Invalid Pi package policy." });
    }
  };
  if (config.agent.packages || config.agent.plugins) validatePiPolicy(piLayers.slice(0, 1), ["agent"]);
  if (config.workspaces.defaults.agent?.packages || config.workspaces.defaults.agent?.plugins) {
    validatePiPolicy(piLayers, ["workspaces", "defaults", "agent"]);
  }
  for (const [id, workspace] of Object.entries(config.workspaces.instances)) {
    if (workspace.agent?.packages || workspace.agent?.plugins) {
      validatePiPolicy([...piLayers, { owner: `workspace:${id}`, policy: workspace.agent }], ["workspaces", "instances", id, "agent"]);
    }
  }
  const llmRaw = config.llm as Record<string, unknown>;
  for (const legacyKey of [
    "fallback_chain",
    "triage_fallback_chain",
  ] as const) {
    if (legacyKey in llmRaw) {
      const renamedTo =
        legacyKey === "fallback_chain" ? "model_chain" : "triage_model_chain";
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `llm.${legacyKey} was renamed to llm.${renamedTo}; rename the key in your config file`,
        path: ["llm", legacyKey],
      });
    }
  }

  // Duplicate entity ids are rejected with the exact entity path (test C01);
  // map collections (model_chain, workspaces.instances) cannot duplicate
  // because YAML parsing already enforces unique mapping keys.
  const checkDuplicateEntityIds = (
    entries: readonly Record<string, unknown>[],
    idField: "id" | "name",
    collectionPath: [string, ...string[]],
  ): void => {
    const seen = new Map<string, number>();
    entries.forEach((entry, index) => {
      const id = entry[idField];
      if (typeof id !== "string" || id.length === 0) {
        return;
      }
      const firstIndex = seen.get(id);
      if (firstIndex !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Duplicate ${idField} "${id}": entries ${firstIndex} and ${index} in ${collectionPath.join(".")} must be unique`,
          path: [...collectionPath, index, idField],
        });
        return;
      }
      seen.set(id, index);
    });
  };
  checkDuplicateEntityIds(config.llm.providers, "id", ["llm", "providers"]);
  checkDuplicateEntityIds(config.triggers, "name", ["triggers"]);
  checkDuplicateEntityIds(config.outputs.channels, "name", [
    "outputs",
    "channels",
  ]);

  // IM connection references from output channels (execution contracts §2):
  // cross-entity integrity runs on every full-document parse, so file and
  // database publish paths share it instead of only the admin UI.
  config.outputs.channels.forEach((channel, index) => {
    if (channel.connection === undefined) return;
    const connection = config.im?.connections?.[channel.connection];
    if (connection === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `outputs.channels[${index}] references unknown im.connections entry "${channel.connection}".`,
        path: ["outputs", "channels", index, "connection"],
      });
      return;
    }
    if (connection.kind !== channel.kind) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `outputs.channels[${index}] kind "${channel.kind}" cannot use connection "${channel.connection}" of kind "${connection.kind}".`,
        path: ["outputs", "channels", index, "connection"],
      });
    }
  });

  const checkModelChainReference = (
    name: string | undefined,
    path: string[],
  ): void => {
    if (name !== undefined && !Object.hasOwn(config.llm.model_chain, name)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Model chain group "${name}" is not defined in llm.model_chain`,
        path,
      });
    }
  };
  const validateReviewRouting = (path: string[], configured: ReviewRoutingConfig | undefined,
    inherited: ReviewRoutingConfig | undefined, defaultChain: string): ReviewRoutingConfig => {
    const routing = mergeReviewRouting([inherited, configured]);
    for (const issue of reviewRoutingIssues(configured, routing, defaultChain, config.llm.model_chain)) {
      ctx.addIssue({ code: "custom", path: [...path, ...issue.path], message: issue.message });
    }
    return routing;
  };
  const globalRouting = validateReviewRouting(["review", "routing"], config.review.routing, undefined, config.llm.default_model_chain);
  const defaults = config.workspaces.defaults;
  const defaultRouting = validateReviewRouting(["workspaces", "defaults", "review", "routing"], defaults.review?.routing,
    globalRouting, defaults.model_chain ?? config.llm.default_model_chain);
  for (const [id, workspace] of Object.entries(config.workspaces.instances)) {
    validateReviewRouting(["workspaces", "instances", id, "review", "routing"], workspace.review?.routing,
      defaultRouting, workspace.model_chain ?? defaults.model_chain ?? config.llm.default_model_chain);
  }
  // Preserve provider-only configurations, but never infer a group from map order.
  if (
    Object.keys(config.llm.model_chain).length > 0 ||
    config.llm.default_model_chain !== "default"
  ) {
    checkModelChainReference(config.llm.default_model_chain, [
      "llm",
      "default_model_chain",
    ]);
  }
  checkModelChainReference(config.llm.triage_model_chain, [
    "llm",
    "triage_model_chain",
  ]);
  checkModelChainReference(config.agent.improvement_loop?.model_chain, ["agent", "improvement_loop", "model_chain"]);
  checkModelChainReference(config.llm.author_resolution_model_chain, [
    "llm",
    "author_resolution_model_chain",
  ]);
  for (const field of [
    "model_chain",
    "triage_model_chain",
    "author_resolution_model_chain",
  ] as const) {
    checkModelChainReference(config.workspaces.defaults[field], [
      "workspaces",
      "defaults",
      field,
    ]);
    for (const [workspaceId, instance] of Object.entries(
      config.workspaces.instances,
    )) {
      checkModelChainReference(instance[field], [
        "workspaces",
        "instances",
        workspaceId,
        field,
      ]);
    }
  }

  const catalog = config.llm.model_catalog;
  if (catalog.enabled && catalog.cache.backend === "redis") {
    if (config.storage.cache.kind !== "redis") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "llm.model_catalog.cache.backend 'redis' requires storage.cache.kind 'redis'; see docs/ai/architecture.md §3.13 / D31",
        path: ["llm", "model_catalog", "cache", "backend"],
      });
    }
    if (!config.storage.cache.redis?.url_env) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "llm.model_catalog.cache.backend 'redis' requires storage.cache.redis.url_env; see docs/ai/architecture.md §3.13 / D31",
        path: ["storage", "cache", "redis", "url_env"],
      });
    }
  }

  if (
    config.config_sources.database.enabled &&
    config.config_sources.database.backend === "redis"
  ) {
    if (config.storage.cache.kind !== "redis") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "config_sources.database.backend 'redis' requires storage.cache.kind 'redis'; the config backend shares that connection declaration",
        path: ["config_sources", "database", "backend"],
      });
    }
    if (!config.storage.cache.redis?.url_env) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "config_sources.database.backend 'redis' requires storage.cache.redis.url_env; the config backend shares that connection declaration",
        path: ["storage", "cache", "redis", "url_env"],
      });
    }
  }

  config.triggers.forEach((trigger, index) => {
    const triggerConfig = trigger as Record<string, unknown>;
    const tokenEnv = triggerConfig.token_env;
    const hasTokenEnv = typeof tokenEnv === "string" && tokenEnv.length > 0;
    const appConfig = trigger.app;
    const hasApp = isPlainObject(appConfig);
    const analysis = trigger.review_feedback?.analysis;
    if (analysis?.mode === "shadow") {
      const path = ["triggers", index, "review_feedback", "analysis"];
      if (!analysis.model_chain || !Object.hasOwn(config.llm.model_chain, analysis.model_chain) ||
          !config.llm.model_chain[analysis.model_chain]?.length) {
        ctx.addIssue({ code: "custom", path: [...path, "model_chain"], message: "Feedback analysis requires an explicit nonempty model chain." });
      }
      if ((analysis.daily_budget_usd ?? 0) < 0.000001) {
        ctx.addIssue({ code: "custom", path: [...path, "daily_budget_usd"], message: "Feedback analysis requires a positive daily budget of at least one microdollar." });
      }
    }
    if (trigger.review_feedback?.enabled) {
      const workspaces = Object.values(config.workspaces.instances);
      const pinned = workspaces.filter(workspace => workspace.source_repo?.trigger === trigger.name);
      if (pinned.length !== 1 || !pinned[0]?.source_repo?.repo ||
          workspaces.some(workspace => workspace.match?.some(rule => !rule.triggers || rule.triggers.includes(trigger.name)))) {
        ctx.addIssue({ code: "custom", path: ["triggers", index, "review_feedback"],
          message: "Feedback requires one static workspace source_repo binding." });
      }
    }

    if (trigger.kind !== "github") {
      if (hasApp) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `app auth is only supported for kind: github, not kind: ${trigger.kind}; see docs/ai/architecture.md §3.2.1`,
          path: ["triggers", index, "app"],
        });
      }
      return;
    }

    if (!hasApp) {
      return;
    }

    const app = appConfig as Record<string, unknown>;
    const hasAppId = app.app_id !== undefined && app.app_id !== "";
    const hasClientId = app.client_id !== undefined && app.client_id !== "";
    const hasPrivateKey =
      typeof app.private_key === "string" && app.private_key.length > 0;
    const hasPrivateKeyEnv =
      typeof app.private_key_env === "string" && app.private_key_env.length > 0;
    const hasPrivateKeyPath =
      typeof app.private_key_path === "string" &&
      app.private_key_path.length > 0;

    if (!hasAppId && !hasClientId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "github app auth requires at least one of app_id or client_id; see docs/ai/architecture.md §3.2.1",
        path: ["triggers", index, "app", "app_id"],
      });
    }

    if (!hasPrivateKey && !hasPrivateKeyEnv && !hasPrivateKeyPath) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "github app auth requires exactly one of private_key, private_key_env or private_key_path; see docs/ai/architecture.md §3.2.1",
        path: ["triggers", index, "app", "private_key_env"],
      });
    }

    if (
      [hasPrivateKey, hasPrivateKeyEnv, hasPrivateKeyPath].filter(Boolean)
        .length > 1
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "github app auth accepts only one of private_key, private_key_env or private_key_path; see docs/ai/architecture.md §3.2.1",
        path: ["triggers", index, "app", "private_key_path"],
      });
    }

    const hasToken =
      typeof triggerConfig.token === "string" && triggerConfig.token.length > 0;
    if (hasTokenEnv || hasToken) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "github trigger cannot specify both token/token_env and app; they are mutually exclusive outbound auth methods; see docs/ai/architecture.md §3.2.1",
        path: ["triggers", index, hasToken ? "token" : "token_env"],
      });
    }
  });
};

const appConfigSchema = appConfigObjectSchema.superRefine(appConfigRefinement);

/**
 * v2 effective document schema: same object + refinement plus the optional
 * `routing` section. Used to validate a merged file+database effective
 * document at format version 2; plain config files stay on the v1 schema
 * (`routing` is rejected there as an unknown key, architecture §3.15).
 */
export const effectiveConfigV2Schema = appConfigObjectSchema
  .extend({ routing: routingConfigSchema.optional() })
  .strict()
  .superRefine(appConfigRefinement);

export type EffectiveConfigV2 = z.infer<typeof effectiveConfigV2Schema>;

/** Parses an effective (merged) config document at the given format version. */
export function parseEffectiveConfig(
  input: unknown,
  formatVersion = 1,
): EffectiveConfigV2 {
  assertConfigDatabaseFormat(formatVersion);
  return (formatVersion >= 2 ? effectiveConfigV2Schema : appConfigSchema).parse(
    input,
  ) as EffectiveConfigV2;
}

export type AppConfig = z.infer<typeof appConfigSchema>;
export type AppConfigInput = Record<string, unknown>;
export type WorkspaceConfig = z.infer<typeof workspaceInstanceSchema>;
export type WorkspaceConfigFile = z.infer<typeof workspaceConfigFileSchema>;
export type ContextRepositoryConfig = z.infer<typeof contextRepositorySchema>;

function mergeValue(base: unknown, override: unknown): unknown {
  if (override === undefined) {
    return base;
  }

  if (Array.isArray(base) && Array.isArray(override)) {
    return override;
  }

  if (isPlainObject(base) && isPlainObject(override)) {
    const result: Record<string, unknown> = { ...base };

    for (const [key, value] of Object.entries(override)) {
      result[key] = mergeValue(base[key], value);
    }

    return result;
  }

  return override;
}

export function mergeConfigLayers(...layers: AppConfigInput[]): AppConfig {
  const merged = layers.reduce<Record<string, unknown>>((acc, layer) => {
    return mergeValue(acc, layer) as Record<string, unknown>;
  }, {});

  return appConfigSchema.parse(merged);
}

export function resolveWorkspaceConfig(
  config: AppConfig,
  workspaceId: string,
): WorkspaceConfig {
  const instance = config.workspaces.instances[workspaceId];

  if (!instance) {
    throw new RangeError(`Workspace ${workspaceId} is not configured.`);
  }

  return workspaceInstanceSchema.parse(
    mergeValue(config.workspaces.defaults, instance),
  );
}

function normalizeConfigDocument(parsed: unknown): AppConfigInput {
  if (parsed == null) {
    return {};
  }

  if (!isPlainObject(parsed)) {
    throw new TypeError("Config file root must be a YAML mapping/object.");
  }

  return parsed;
}

export interface LoadedConfigDocument {
  readonly config: AppConfig;
  /**
   * Legacy-converted raw file document (pre-defaults). Source merging and the
   * config publish path consume this shape; re-feeding the defaults-filled
   * `config` would violate the merge contract (defaults apply exactly once).
   */
  readonly document: AppConfigInput;
  /** Historical format conversions applied in memory; the file is never rewritten. */
  readonly changes: readonly ConfigConversionChange[];
  readonly sourceMap: ConfigSourceMap;
  /** SHA-256 hex of the exact input bytes. */
  readonly digest: string;
  readonly formatVersion: number;
}

/**
 * Full config document pipeline (architecture §3.15): raw YAML with source locations →
 * in-memory legacy format conversion → one schema parse (defaults applied
 * exactly once) → secret reference validation. Historical `model_chain` array
 * and `fallback_chain`/`triage_fallback_chain` aliases are converted by the
 * versioned converter only; the latest schema itself still rejects them.
 */
export function parseConfigDocumentText(
  text: string,
  options?: ParseRawConfigOptions,
): LoadedConfigDocument {
  const raw = parseRawConfigSource(text, options);
  const { document, changes } = convertLegacyConfigDocument(raw.root);
  const config = appConfigSchema.parse(document);
  assertNoSecretEnvIssues(config);
  validateWorkspaceDefinitions(config);
  return {
    config,
    document,
    changes,
    sourceMap: raw.sourceMap,
    digest: raw.digest,
    formatVersion: raw.formatVersion,
  };
}

export async function loadConfigFile(path: string): Promise<AppConfig> {
  const raw = await readFile(path, "utf8");
  return parseConfigDocumentText(raw, { fileName: path }).config;
}

/** Full-document load for runtime/publish consumers needing digest + raw doc. */
export async function loadConfigDocumentFile(
  path: string,
): Promise<LoadedConfigDocument> {
  const raw = await readFile(path, "utf8");
  return parseConfigDocumentText(raw, { fileName: path });
}

export async function loadWorkspaceConfigFile(
  path: string,
): Promise<WorkspaceConfigFile> {
  const raw = await readFile(path, "utf8");
  const parsed = normalizeConfigDocument(parseYaml(raw));

  return workspaceConfigFileSchema.parse(parsed);
}

export { appConfigSchema, workspaceConfigFileSchema };

export { reasoningEffortSchema };

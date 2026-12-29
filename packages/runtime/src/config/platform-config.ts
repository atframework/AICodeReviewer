import { readFile } from "node:fs/promises";

import { agentResourcesConfigSchema, agentResourcesLimitsSchema, DEFAULT_AGENT_RESOURCES_CONFIG } from "@aicr/plugin-sdk/agent-resources";
import { ContextBackend, contextExecutionConfigSchema, contextExecutionOverridesSchema, DEFAULT_CONTEXT_EXECUTION_CONFIG } from "@aicr/plugin-sdk/context";
import { unmergedKnowledgeConfigSchema } from "@aicr/plugin-sdk/contracts/knowledge";
import { DEFAULT_PLUGIN_DATA_CONFIG, pluginDataConfigSchema } from "@aicr/plugin-sdk/contracts/storage";
import { DEFAULT_BACKGROUND_BUDGET_CONFIG, DEFAULT_LOOP_GUARD_CONFIG, loopGuardConfigSchema, type BackgroundBudgetConfig } from "@aicr/plugin-sdk/contracts/telemetry";
import { pluginLockEntrySchema } from "@aicr/plugin-sdk/manifest";
import { parse as parseYaml } from "yaml";
import { z } from "zod";

import {
  attemptsSchema, chainReferenceSchema, complexitySchema, createChainResolver, evaluationCandidatesSchema,
  modelCandidateSchema, namedChainsSchema, poolPoliciesSchema,
} from "./model-chains.js";

/**
 * Runtime configuration schema, loader, and global-default + per-workspace override
 * resolver for the AICR Plugin Platform (`example/config.plugin-platform.yaml`).
 *
 * Enforces mandatory architectural invariants at parse time:
 * - `model_chain.retry.pi_native_retry_enabled` MUST be `false` (single retry scheduler).
 * - `engine.delegate` MUST be `false` (`billion-context` never spawns a second subagent scheduler).
 * - `skills.optimization.allow_auto_apply / allow_auto_commit / allow_auto_rollout` MUST be `false`.
 */

const modelBindingSchema = z.strictObject({
  provider: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/u),
  endpoint: z.url().refine((value) => {
    const url = URL.parse(value);
    if (!url) return false;
    const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    return (url.protocol === "https:" || (url.protocol === "http:" && loopback)) &&
      !url.username && !url.password && !url.search && !url.hash;
  }),
  model: z.string().trim().min(1),
  supported_reasoning_efforts: z.array(z.string().trim().min(1).max(64)).optional(),
  max_output_tokens: z.number().int().positive().optional(),
  context_window_tokens: z.number().int().positive().optional(),
  max_input_tokens: z.number().int().positive().optional(),
  catalog_provider: z.string().trim().min(1).optional(),
  // An administrator imports a verified endpoint response with its binding.
  // Never apply it to a different account after a credential or URL edit.
  capability_cache: z.strictObject({
    provider: z.string().min(1),
    model: z.string().min(1),
    endpoint: z.url(),
    api_key_env: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/u).optional(),
    api_version: z.string().min(1).optional(),
    vertex_project: z.string().trim().min(1).optional(),
    vertex_location: z.string().trim().min(1).optional(),
    aws_region: z.string().trim().min(1).optional(),
    version: z.string().min(1),
    fetched_at: z.number().int().nonnegative(),
    expires_at: z.number().int().positive(),
    context_window_tokens: z.number().int().positive().optional(),
    max_input_tokens: z.number().int().positive().optional(),
    max_output_tokens: z.number().int().positive().optional(),
  }).refine((item) => item.expires_at > item.fetched_at).optional(),
  supports_tools: z.boolean().optional(),
  supports_json_object: z.boolean().optional(),
  api_key_env: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/u).optional(),
  api_version: z.string().trim().min(1).optional(),
  vertex_project: z.string().trim().min(1).optional(),
  vertex_location: z.string().trim().min(1).optional(),
  aws_region: z.string().trim().min(1).optional(),
  workspaces: z.array(z.string().min(1)).min(1),
  input_per_mtok_micros: z.number().int().nonnegative(),
  output_per_mtok_micros: z.number().int().nonnegative(),
  cache_read_per_mtok_micros: z.number().int().nonnegative().optional(),
  cache_write_per_mtok_micros: z.number().int().nonnegative().optional(),
}).refine(({ provider, api_key_env }) => provider !== "anthropic" || api_key_env !== undefined, {
  path: ["api_key_env"],
}).refine(({ provider, cache_write_per_mtok_micros }) =>
  provider === "anthropic" || provider === "bedrock" || cache_write_per_mtok_micros === undefined, {
  path: ["cache_write_per_mtok_micros"],
});

const hostConfigSchema = z.object({
  lockfile: z.string().min(1).default("./plugins.lock.json"),
  artifact_dir: z.string().min(1).default("./plugin-artifacts"),
  tgrep_executable: z.string().min(1).optional(),
  issue_diagnosis: z.strictObject({
    enabled: z.boolean(),
    daily_cost_micros: z.number().int().nonnegative().optional(),
    auto_repair: z.array(z.enum(["model_receipts", "delivery_receipts", "queue_receipts"])).optional(),
  }).optional(),
  excluded_push_branches: z.array(z.string().regex(/^(?!refs\/)\S+$/u)).optional(),
  model_bindings: z.record(z.string().regex(/^[a-zA-Z0-9_.-]{1,128}$/u), modelBindingSchema).optional(),
  local_review_operators: z.record(z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/u), z.strictObject({
    password_hash_env: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/u),
    workspaces: z.array(z.string().min(1)).min(1),
  })).optional(),
  allow_in_process_trust: z.array(z.enum(["builtin", "admin_reviewed"])).default(["builtin", "admin_reviewed"]),
  default_isolated_executor: z.string().min(1).default("wire-v1-subprocess"),
});

const storageConfigSchema = z.discriminatedUnion("backend", [
  z.object({ backend: z.literal("sqlite") }).strict(),
  z.object({
    backend: z.literal("postgres"),
    connection_env: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/u),
  }).strict(),
]);

const modelChainSchema = z.strictObject({
  primary: modelCandidateSchema.optional(),
  fallbacks: z.array(modelCandidateSchema).default([]),
  rate_limit_pools: z.record(z.string().trim().min(1), z.string().trim().min(1)).default({}),
  retry: z
    .object({
      max_attempts: attemptsSchema.default(3),
      pi_native_retry_enabled: z.literal(false).default(false),
    })
    .default({ max_attempts: 3, pi_native_retry_enabled: false }),
});

const reviewRoutingSchema = z.strictObject({
  enabled: z.boolean().default(false),
  chain: chainReferenceSchema.optional(),
  tier_chains: z.partialRecord(complexitySchema, chainReferenceSchema).optional(),
  fallback_tier: complexitySchema.exclude(["simple"]).default("medium"),
  timeout_ms: z.number().int().positive().max(120_000).default(15_000),
  eval_candidates: evaluationCandidatesSchema.optional(),
});
const feedbackSchema = z.strictObject({
  classification_chain: chainReferenceSchema.optional(),
  confidence_threshold: z.number().min(0).max(1).default(0.8),
  authorized_members: z.record(z.string().min(1), z.record(z.string().min(1), z.string().min(1))).optional(),
  tenant_ids: z.partialRecord(z.enum(["wecom", "feishu"]), z.string().trim().min(1)).optional(),
  application_ids: z.record(z.string().min(1), z.string().min(1)).optional(),
});

const engineSchema = z.object({
  delegation_complexity_tiers: z.array(complexitySchema).optional(),
  plugin_id: z.string().min(1).default(ContextBackend.Pi),
  session_context_plugin: z.string().min(1).default(ContextBackend.Pi),
  delegate: z.literal(false).default(false),
  allow_delegation: z.boolean().default(false),
  max_delegations: z.number().int().min(0).max(128).default(24),
});

const specialistConfigSchema = z.object({
  enabled_roles: z.array(z.string().min(1)).default([]),
  max_parallel: z.number().int().positive().default(8),
  max_per_review: z.number().int().positive().default(6),
  eval_candidates: evaluationCandidatesSchema.optional(),
  role_overrides: z.record(z.string().min(1), z.strictObject({
    extra_paths: z.array(z.string().trim().min(1)).optional(),
    mode: z.enum(["required", "parallel", "shadow"]).optional(),
    chain: z.string().trim().min(1).optional(),
  })).optional(),
  chain_models: z.record(z.string().trim().min(1), chainReferenceSchema).default({}),
}).strict();

const guardFields = loopGuardConfigSchema.shape;
const loopGuardOverridesSchema = z.strictObject({
  max_node_turns: guardFields.max_node_turns.unwrap(),
  max_model_requests: guardFields.max_model_requests.unwrap(),
  max_tool_intents: guardFields.max_tool_intents.unwrap(),
  max_replans: guardFields.max_replans.unwrap(),
  total_timeout_ms: guardFields.total_timeout_ms.unwrap(),
  stall_warn_turns: guardFields.stall_warn_turns.unwrap(),
  stall_stop_turns: guardFields.stall_stop_turns.unwrap(),
  redundancy_reserve_ratio: guardFields.redundancy_reserve_ratio.unwrap(),
  max_logical_decision_attempts: guardFields.max_logical_decision_attempts.unwrap(),
}).partial();

const skillsOptimizationSchema = z.object({
  mode: z.literal("suggestion_and_draft_only").default("suggestion_and_draft_only"),
  analyze: z.boolean().default(true),
  propose: z.boolean().default(false),
  draft_missing: z.boolean().default(false),
  model_chain: chainReferenceSchema.optional(),
  allow_auto_apply: z.literal(false).default(false),
  allow_auto_commit: z.literal(false).default(false),
  allow_auto_rollout: z.literal(false).default(false),
});

const summaryGenerationSchema = z.strictObject({
  enabled: z.boolean().default(true),
  workspace_isolated: z.literal(true).default(true),
  model_chain: chainReferenceSchema.optional(),
  trusted_ref: z.string().trim().min(1).optional(),
});

const skillsSchema = z.object({
  routing_eval_candidates: evaluationCandidatesSchema.optional(),
  routing_enabled: z.boolean().default(true),
  routing_chain: chainReferenceSchema.optional(),
  audit_chain: chainReferenceSchema.optional(),
  force_skills: z.array(z.string().min(1)).default([]),
  model_routing_ratio: z.number().min(0).max(1).default(0.75),
  shadow_selection_ratio: z.number().min(0).max(1).default(0.2),
  full_paired_eval_ratio: z.number().min(0).max(1).default(0.05),
  consistent_spot_check_ratio: z.number().min(0).max(1).default(0.1),
  progressive_disclosure: z.boolean().default(true),
  summary_generation: summaryGenerationSchema.default({ enabled: true, workspace_isolated: true }),
  optimization: skillsOptimizationSchema.default({
    mode: "suggestion_and_draft_only",
    analyze: true,
    propose: false,
    draft_missing: false,
    allow_auto_apply: false,
    allow_auto_commit: false,
    allow_auto_rollout: false,
  }),
});

const knowledgeEvaluationSchema = z.strictObject({
  eval_candidates: evaluationCandidatesSchema.optional(),
  shadow_kbs: z.array(z.string().min(1)).default([]),
  retrieval_shadow_percent: z.number().min(0).max(100).multipleOf(0.01).default(20),
  review_shadow_percent: z.number().min(0).max(100).multipleOf(0.01).default(5),
  agreement_audit_percent: z.number().min(0).max(100).multipleOf(0.01).default(10),
  update_gain_percent: z.number().min(0).max(100).multipleOf(0.01).default(10),
  audit_chain: chainReferenceSchema.optional(),
  compare_member_removal: z.boolean().default(false),
  scorers: z.array(z.strictObject({ instance_id: z.string().min(1), contribution_id: z.string().min(1) }))
    .max(8).refine((scorers) => new Set(scorers.map(({ contribution_id }) => contribution_id)).size === scorers.length,
      "errors.knowledge_scorer_duplicate").default([]),
});
const defaultKnowledgeEvaluation = knowledgeEvaluationSchema.parse({});
const knowledgeEvaluationOverridesSchema = z.strictObject({
  eval_candidates: evaluationCandidatesSchema.optional(),
  shadow_kbs: knowledgeEvaluationSchema.shape.shadow_kbs.unwrap().optional(),
  retrieval_shadow_percent: knowledgeEvaluationSchema.shape.retrieval_shadow_percent.unwrap().optional(),
  review_shadow_percent: knowledgeEvaluationSchema.shape.review_shadow_percent.unwrap().optional(),
  agreement_audit_percent: knowledgeEvaluationSchema.shape.agreement_audit_percent.unwrap().optional(),
  update_gain_percent: knowledgeEvaluationSchema.shape.update_gain_percent.unwrap().optional(),
  audit_chain: knowledgeEvaluationSchema.shape.audit_chain,
  compare_member_removal: knowledgeEvaluationSchema.shape.compare_member_removal.unwrap().optional(),
  scorers: knowledgeEvaluationSchema.shape.scorers.unwrap().optional(),
});

const knowledgeOptimizationSchema = z.strictObject({
  enabled: z.boolean().default(true),
  canary_percent: z.number().min(0).max(100).multipleOf(0.01).default(10),
  targets: z.array(z.enum(["query", "ranking", "fusion", "packing"])).default(["ranking", "fusion"]),
});
const defaultKnowledgeOptimization = knowledgeOptimizationSchema.parse({});
const knowledgeOptimizationOverridesSchema = z.strictObject({
  enabled: knowledgeOptimizationSchema.shape.enabled.unwrap().optional(),
  canary_percent: knowledgeOptimizationSchema.shape.canary_percent.unwrap().optional(),
  targets: knowledgeOptimizationSchema.shape.targets.unwrap().optional(),
});

const periodicKnowledgeAuditSchema = z.strictObject({
  eval_candidates: evaluationCandidatesSchema.optional(),
  enabled: z.boolean().default(true),
  run_free_checks_on_zero_budget: z.boolean().default(true),
  interval_minutes: z.number().int().min(1).max(7 * 24 * 60).default(15),
  cycle_days: z.number().int().min(1).max(365).default(30),
  units_per_tick: z.number().int().min(1).max(512).default(64),
  max_file_read_bytes: z.number().int().positive().optional(),
  extractor_chain: chainReferenceSchema.optional(),
});
const defaultPeriodicKnowledgeAudit = periodicKnowledgeAuditSchema.parse({});
const unmergedIsolationSchema = z.strictObject({
  enabled: unmergedKnowledgeConfigSchema.shape.enabled,
  reverify_on_merge: z.boolean().default(true),
  same_repo_pr_reuse: unmergedKnowledgeConfigSchema.shape.same_repo_pr_reuse,
  ttl_days: unmergedKnowledgeConfigSchema.shape.ttl_days,
});
const defaultUnmergedIsolation = unmergedIsolationSchema.parse({});
const unmergedIsolationOverridesSchema = z.strictObject({
  enabled: unmergedIsolationSchema.shape.enabled.unwrap().optional(),
  reverify_on_merge: unmergedIsolationSchema.shape.reverify_on_merge.unwrap().optional(),
  same_repo_pr_reuse: unmergedIsolationSchema.shape.same_repo_pr_reuse.unwrap().optional(),
  ttl_days: unmergedIsolationSchema.shape.ttl_days.unwrap().optional(),
});

const knowledgeSchema = z.object({
  budget_mode: z.enum(["unlimited", "shared"]).default("unlimited"),
  primary_kb: z.string().min(1).default("@aicr/plugin-knowledge-llm-wiki"),
  enabled_kbs: z.array(z.string().min(1)).min(1).default(["@aicr/plugin-knowledge-llm-wiki"]),
  maintenance_chain: chainReferenceSchema.optional(),
  evaluation: knowledgeEvaluationSchema.default(defaultKnowledgeEvaluation),
  optimization: knowledgeOptimizationSchema.default(defaultKnowledgeOptimization),
  trusted_integration_ref: z.string().regex(/^refs\/heads\/[a-zA-Z0-9_./-]+$/u).default("refs/heads/main"),
  fusion: z
    .object({
      strategy: z.enum(["weighted_rrf", "primary_only", "fallback"]).default("weighted_rrf"),
      auto_optimize_authorized: z.boolean().default(true),
      max_tokens: z.number().int().positive().optional(),
    })
    .default({ strategy: "weighted_rrf", auto_optimize_authorized: true }),
  unmerged_isolation: unmergedIsolationSchema.default(defaultUnmergedIsolation),
  periodic_audit: periodicKnowledgeAuditSchema.default(defaultPeriodicKnowledgeAudit),
});

export const DEFAULT_WORKSPACE_MODEL_SLOTS = 64;
export const DEFAULT_DEPLOYMENT_MODEL_SLOTS = 256;
export const DEFAULT_REVIEW_WORKERS = 4;

const backgroundBudgetSchema = z.object({
  model_cost_ratio: z.number().min(0).max(1).default(0.3),
  concurrency_ratio: z.number().min(0).max(1).default(0.25),
  model_slots: z.number().int().positive().default(DEFAULT_WORKSPACE_MODEL_SLOTS),
  zero_review_extra_allowance_micros: z.number().int().min(0).default(0),
  daily_cost_micros: z.number().int().min(0).optional(),
});

export function resolveBackgroundBudgetPolicy(config?: z.infer<typeof backgroundBudgetSchema>): BackgroundBudgetConfig {
  if (!config) return DEFAULT_BACKGROUND_BUDGET_CONFIG;
  return {
    currency: DEFAULT_BACKGROUND_BUDGET_CONFIG.currency,
    model_cost_ratio: config.model_cost_ratio,
    concurrency_ratio: config.concurrency_ratio,
    daily_maintenance_allowance_micros: config.zero_review_extra_allowance_micros,
    ...(config.daily_cost_micros !== undefined ? { daily_cap_micros: config.daily_cost_micros } : {}),
  };
}

const retentionSchema = z.object({
  compact_finished: z.boolean().optional(),
  execution_details_days: z.number().int().min(0).max(365).default(7),
  plugin_uninstall_days: pluginDataConfigSchema.shape.uninstall_retention_days,
});

const defaultsSchema = z.object({
  language: z.enum(["zh-CN", "en"]).default("zh-CN"),
  tgrep_enabled: z.boolean().default(true),
  model_chains: namedChainsSchema.optional(),
  rate_limit_pool_policies: poolPoliciesSchema.optional(),
  review_routing: reviewRoutingSchema.default(reviewRoutingSchema.parse({})),
  feedback: feedbackSchema.default(feedbackSchema.parse({})),
  model_chain: modelChainSchema.default({
    fallbacks: [],
    rate_limit_pools: {},
    retry: { max_attempts: 3, pi_native_retry_enabled: false },
  }),
  engine: engineSchema.default({
    plugin_id: ContextBackend.Pi,
    session_context_plugin: ContextBackend.Pi,
    delegate: false,
    allow_delegation: false,
    max_delegations: 24,
  }),
  agent_resources: agentResourcesConfigSchema.default(DEFAULT_AGENT_RESOURCES_CONFIG),
  context: contextExecutionConfigSchema.default(DEFAULT_CONTEXT_EXECUTION_CONFIG),
  specialists: specialistConfigSchema.default(specialistConfigSchema.parse({})),
  loop_guard: loopGuardConfigSchema.default(DEFAULT_LOOP_GUARD_CONFIG),
  skills: skillsSchema.default({
    routing_enabled: true,
    force_skills: [],
    model_routing_ratio: 0.75,
    shadow_selection_ratio: 0.2,
    full_paired_eval_ratio: 0.05,
    consistent_spot_check_ratio: 0.1,
    progressive_disclosure: true,
    summary_generation: { enabled: true, workspace_isolated: true },
    optimization: {
      mode: "suggestion_and_draft_only",
      analyze: true,
      propose: false,
      draft_missing: false,
      allow_auto_apply: false,
      allow_auto_commit: false,
      allow_auto_rollout: false,
    },
  }),
  knowledge: knowledgeSchema.default({
    budget_mode: "unlimited",
    primary_kb: "@aicr/plugin-knowledge-llm-wiki",
    enabled_kbs: ["@aicr/plugin-knowledge-llm-wiki"],
    evaluation: defaultKnowledgeEvaluation,
    optimization: defaultKnowledgeOptimization,
    trusted_integration_ref: "refs/heads/main",
    fusion: { strategy: "weighted_rrf", auto_optimize_authorized: true },
    unmerged_isolation: defaultUnmergedIsolation,
    periodic_audit: defaultPeriodicKnowledgeAudit,
  }),
  background_budget: backgroundBudgetSchema.default({
    model_cost_ratio: 0.3,
    concurrency_ratio: 0.25,
    model_slots: DEFAULT_WORKSPACE_MODEL_SLOTS,
    zero_review_extra_allowance_micros: 0,
  }),
  retention: retentionSchema.default({
    execution_details_days: 7,
    plugin_uninstall_days: DEFAULT_PLUGIN_DATA_CONFIG.uninstall_retention_days,
  }),
});

export const IM_WEBHOOK_OUTPUT_PLUGIN = {
  Slack: "@aicr/plugin-integration-slack",
  Discord: "@aicr/plugin-integration-discord",
  Feishu: "@aicr/plugin-integration-feishu",
  Telegram: "@aicr/plugin-integration-telegram",
  WeCom: "@aicr/plugin-integration-wecom",
} as const;

const feishuIdentity = {
  app_id: z.string().regex(/^cli_[A-Za-z0-9_-]{1,96}$/u),
  tenant_id: z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/u),
  app_secret_env: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/u),
};

const workspaceOutputChannelSchema = z.object({
  id: z.string().min(1),
  enabled: z.boolean().default(true),
  plugin_id: z.string().min(1),
  // Resolve defaults at admission, keeping old target bindings byte-for-byte stable.
  diagram: z.strictObject({
    mode: z.enum(["auto", "off", "ascii", "mermaid"]).optional(),
    labels: z.enum(["symbols", "masked"]).optional(),
    max_messages: z.union([z.literal(1), z.literal(2)]).optional(),
    feishu_upload: z.strictObject({
      ...feishuIdentity,
      scope: z.enum(["im:resource:upload", "im:resource"]),
    }).optional(),
  }).optional(),
  binding: z.strictObject({
    instance_id: z.string().min(1),
    contribution_id: z.string().min(1),
  }).optional(),
  no_problem_policy: z.enum(["summary_only", "comment", "skip"]).optional(),
  mode: z.enum(["comment", "problem_issue"]).optional(),
  endpoint: z.string().url().optional(),
  webhook_url_env: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/u).optional(),
  webhook_signing_secret_env: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/u).optional(),
  feishu_app: z.strictObject({
    ...feishuIdentity,
    chat_id: z.string().regex(/^oc_[A-Za-z0-9_-]{1,96}$/u),
  }).optional(),
  telegram_chat_id: z.string().regex(/^-?[1-9][0-9]{0,15}$/u)
    .refine((id) => Math.abs(Number(id)) < 2 ** 52, "errors.output_im_webhook_channel_invalid").optional(),
  repository_id: z.string().regex(/^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+$/u).optional(),
  status_endpoint: z.string().url().optional(),
  token_env: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/u).optional(),
  app_id: z.string().min(1).optional(),
  private_key_env: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/u).optional(),
  allow_private_network: z.boolean().default(false),
  reconcile_enabled: z.boolean().optional(),
  script_path: z.string().min(1).optional(),
  sha256: z.string().min(1).optional(),
  timeout_ms: z.number().int().positive().optional(),
}).strict().superRefine((channel, ctx) => {
  if (!channel.enabled) return;
  const isImWebhook = !channel.binding && Object.values(IM_WEBHOOK_OUTPUT_PLUGIN).some((id) => id === channel.plugin_id);
  if (channel.diagram && ((channel.diagram.max_messages === 2 && channel.plugin_id !== IM_WEBHOOK_OUTPUT_PLUGIN.WeCom) ||
      (channel.diagram.feishu_upload && (!isImWebhook || channel.plugin_id !== IM_WEBHOOK_OUTPUT_PLUGIN.Feishu)))) {
    ctx.addIssue({ code: "custom", path: ["diagram"], message: "errors.invalid_diagram_channel" });
  }
  if (channel.feishu_app) {
    const app = channel.feishu_app;
    const upload = channel.diagram?.feishu_upload;
    if (!isImWebhook || channel.plugin_id !== IM_WEBHOOK_OUTPUT_PLUGIN.Feishu || channel.webhook_url_env ||
        channel.webhook_signing_secret_env || channel.telegram_chat_id || channel.endpoint || channel.mode ||
        channel.repository_id || channel.token_env || channel.status_endpoint || channel.reconcile_enabled ||
        channel.app_id || channel.private_key_env || channel.allow_private_network || channel.script_path || channel.sha256 ||
        (upload && (upload.app_id !== app.app_id || upload.tenant_id !== app.tenant_id || upload.app_secret_env !== app.app_secret_env))) {
      ctx.addIssue({ code: "custom", path: ["feishu_app"], message: "errors.output_im_webhook_channel_invalid" });
    }
    return;
  }
  if (isImWebhook || channel.webhook_url_env || channel.webhook_signing_secret_env || channel.telegram_chat_id) {
    if (!isImWebhook || !channel.webhook_url_env || channel.endpoint || channel.repository_id ||
        channel.token_env || channel.status_endpoint || channel.reconcile_enabled || channel.script_path || channel.sha256) {
      ctx.addIssue({ code: "custom", path: ["webhook_url_env"], message: "errors.output_im_webhook_channel_invalid" });
    }
    if (channel.webhook_signing_secret_env && channel.plugin_id !== IM_WEBHOOK_OUTPUT_PLUGIN.Feishu) {
      ctx.addIssue({ code: "custom", path: ["webhook_signing_secret_env"], message: "errors.output_im_webhook_channel_invalid" });
    }
    if ((channel.plugin_id === IM_WEBHOOK_OUTPUT_PLUGIN.Telegram) !== Boolean(channel.telegram_chat_id)) {
      ctx.addIssue({ code: "custom", path: ["telegram_chat_id"], message: "errors.output_im_webhook_channel_invalid" });
    }
    return;
  }
  if (channel.binding) {
    if (!channel.endpoint || channel.repository_id || channel.script_path || channel.sha256 ||
        (channel.reconcile_enabled && !channel.status_endpoint)) {
      ctx.addIssue({ code: "custom", path: ["binding"], message: "errors.output_hosted_channel_invalid" });
    }
  }
  if (channel.binding || channel.plugin_id === "@aicr/plugin-output-http") {
    if (!channel.endpoint || (channel.reconcile_enabled && !channel.status_endpoint)) {
      ctx.addIssue({ code: "custom", path: ["endpoint"], message: "HTTP delivery needs an endpoint and a status endpoint when reconciliation is enabled" });
    }
    if (channel.endpoint && channel.status_endpoint && URL.canParse(channel.endpoint) && URL.canParse(channel.status_endpoint) &&
        new URL(channel.endpoint).origin !== new URL(channel.status_endpoint).origin) {
      ctx.addIssue({ code: "custom", path: ["status_endpoint"], message: "Delivery and status endpoints must use the same origin" });
    }
  } else if (
    channel.plugin_id === "@aicr/plugin-integration-github" ||
    channel.plugin_id === "@aicr/plugin-integration-gitea" ||
    channel.plugin_id === "@aicr/plugin-integration-gitlab"
  ) {
    const usesGithubApp = channel.plugin_id === "@aicr/plugin-integration-github" && Boolean(channel.app_id && channel.private_key_env);
    if ((channel.app_id || channel.private_key_env) && !usesGithubApp) {
      ctx.addIssue({ code: "custom", path: ["app_id"], message: "GitHub App authentication requires both app_id and private_key_env on @aicr/plugin-integration-github" });
    }
    if (!channel.endpoint || !channel.repository_id || (!channel.token_env && !usesGithubApp)) {
      ctx.addIssue({ code: "custom", path: ["endpoint"], message: "A comment channel needs an API base URL, repository ID and token or GitHub App credentials" });
    }
  } else if (channel.plugin_id === "@aicr/plugin-output-script") {
    if (!channel.script_path || !/^[0-9a-f]{64}$/u.test(channel.sha256 ?? "")) {
      ctx.addIssue({ code: "custom", path: ["sha256"], message: "Script delivery needs an approved path and SHA-256 digest" });
    }
  }
});

const workspaceOverrideSchema = z.object({
  model_chains: namedChainsSchema.optional(),
  review_routing: z.strictObject({
    ...reviewRoutingSchema.shape,
    enabled: z.boolean(),
    fallback_tier: reviewRoutingSchema.shape.fallback_tier.unwrap(),
    timeout_ms: reviewRoutingSchema.shape.timeout_ms.unwrap(),
  }).partial().optional(),
  feedback: feedbackSchema.extend({ confidence_threshold: feedbackSchema.shape.confidence_threshold.unwrap() }).partial().optional(),
  language: z.enum(["zh-CN", "en"]).optional(),
  tgrep_enabled: z.boolean().optional(),
  context: contextExecutionOverridesSchema.optional(),
  git_repositories: z.record(z.string().min(1), z.string().min(1)).optional(),
  svn_repositories: z.record(z.string().min(1), z.string().url().refine((value) => {
    if (!URL.canParse(value)) return false;
    const url = new URL(value);
    return ["file:", "https:", "http:", "svn:", "svn+ssh:"].includes(url.protocol) &&
      !url.username && !url.password && !url.search && !url.hash;
  })).optional(),
  p4_repositories: z.record(z.string().min(1), z.strictObject({
    port: z.string().min(1),
    user: z.string().min(1),
    depot_prefix: z.string().regex(/^\/\/[^\s#@*%]+$/u),
    stream_name: z.string().min(1),
    polling: z.strictObject({
      interval_seconds: z.number().int().min(60).max(86400).default(300),
      start_after: z.number().int().nonnegative().max(2147483647).optional(),
      catch_up_through: z.number().int().positive().max(2147483647).optional(),
    }).optional(),
    fixed_view: z.strictObject({
      client: z.string().regex(/^aicr-fixed-[a-z0-9]+$/u),
      insensitive: z.boolean().default(false),
      mappings: z.array(z.string().min(1)).min(1),
      limits: z.array(z.strictObject({ pattern: z.string().min(1), change: z.string().min(1), label_view: z.array(z.string()).optional() })).default([]),
    }).optional(),
  })).optional(),
  specialists: z.strictObject({
    enabled_roles: specialistConfigSchema.shape.enabled_roles.unwrap(),
    max_parallel: specialistConfigSchema.shape.max_parallel.unwrap(),
    max_per_review: specialistConfigSchema.shape.max_per_review.unwrap(),
    role_overrides: specialistConfigSchema.shape.role_overrides,
    eval_candidates: specialistConfigSchema.shape.eval_candidates,
    chain_models: specialistConfigSchema.shape.chain_models.unwrap(),
  }).partial().optional(),
  engine: z.strictObject({
    session_context_plugin: engineSchema.shape.session_context_plugin.unwrap(),
    allow_delegation: engineSchema.shape.allow_delegation.unwrap(),
    delegation_complexity_tiers: engineSchema.shape.delegation_complexity_tiers,
    max_delegations: engineSchema.shape.max_delegations.unwrap(),
  }).partial().optional(),
  agent_resources: z.strictObject({
    enabled_providers: agentResourcesConfigSchema.shape.enabled_providers.unwrap().optional(),
    source: agentResourcesConfigSchema.shape.source.unwrap().optional(),
    extra_sources: agentResourcesConfigSchema.shape.extra_sources.unwrap().optional(),
    required: agentResourcesConfigSchema.shape.required.unwrap().optional(),
    limits: z.strictObject({
      max_entries: agentResourcesLimitsSchema.shape.max_entries.unwrap().optional(),
      max_bytes: agentResourcesLimitsSchema.shape.max_bytes.unwrap().optional(),
      page_size: agentResourcesLimitsSchema.shape.page_size.unwrap().optional(),
      deadline_ms: agentResourcesLimitsSchema.shape.deadline_ms.unwrap().optional(),
    }).optional(),
  }).optional(),
  model_chain: z
    .object({
      primary: modelCandidateSchema.optional(),
      fallbacks: z.array(modelCandidateSchema).optional(),
      rate_limit_pools: modelChainSchema.shape.rate_limit_pools.unwrap().optional(),
      retry: z
        .object({
          max_attempts: attemptsSchema.optional(),
          pi_native_retry_enabled: z.literal(false).optional(),
        })
        .optional(),
    })
    .optional(),
  loop_guard: loopGuardOverridesSchema.optional(),
  skills: z
    .object({
      routing_enabled: z.boolean().optional(),
      routing_chain: skillsSchema.shape.routing_chain,
      routing_eval_candidates: evaluationCandidatesSchema.optional(),
      audit_chain: skillsSchema.shape.audit_chain,
      force_skills: z.array(z.string().min(1)).optional(),
      model_routing_ratio: z.number().min(0).max(1).optional(),
      shadow_selection_ratio: z.number().min(0).max(1).optional(),
      full_paired_eval_ratio: z.number().min(0).max(1).optional(),
      consistent_spot_check_ratio: z.number().min(0).max(1).optional(),
      summary_generation: summaryGenerationSchema.partial().optional(),
      optimization: z
        .object({
          mode: z.literal("suggestion_and_draft_only").optional(),
          analyze: z.boolean().optional(),
          propose: z.boolean().optional(),
          draft_missing: z.boolean().optional(),
          model_chain: skillsOptimizationSchema.shape.model_chain,
          allow_auto_apply: z.literal(false).optional(),
          allow_auto_commit: z.literal(false).optional(),
          allow_auto_rollout: z.literal(false).optional(),
        })
        .optional(),
    })
    .optional(),
  knowledge: z
    .object({
      budget_mode: knowledgeSchema.shape.budget_mode.unwrap().optional(),
      primary_kb: z.string().min(1).optional(),
      enabled_kbs: z.array(z.string().min(1)).min(1).optional(),
      maintenance_chain: knowledgeSchema.shape.maintenance_chain,
      evaluation: knowledgeEvaluationOverridesSchema.optional(),
      optimization: knowledgeOptimizationOverridesSchema.optional(),
      trusted_integration_ref: knowledgeSchema.shape.trusted_integration_ref.unwrap().optional(),
      fusion: knowledgeSchema.shape.fusion.unwrap().partial().optional(),
      periodic_audit: periodicKnowledgeAuditSchema.partial().optional(),
      unmerged_isolation: unmergedIsolationOverridesSchema.optional(),
    })
    .optional(),
  background_budget: z
    .object({
      model_cost_ratio: z.number().min(0).max(1).optional(),
      concurrency_ratio: z.number().min(0).max(1).optional(),
      model_slots: backgroundBudgetSchema.shape.model_slots.unwrap().optional(),
      zero_review_extra_allowance_micros: z.number().int().min(0).optional(),
      daily_cost_micros: backgroundBudgetSchema.shape.daily_cost_micros,
    })
    .optional(),
  retention: z
    .object({
      compact_finished: retentionSchema.shape.compact_finished,
      execution_details_days: z.number().int().min(0).max(365).optional(),
      plugin_uninstall_days: retentionSchema.shape.plugin_uninstall_days.unwrap().optional(),
    })
    .optional(),
  outputs: z
    .object({
      channels: z.array(workspaceOutputChannelSchema).default([]),
    })
    .optional(),
  plugin_instances: z.record(z.string().regex(/^[a-z][a-z0-9_-]*$/u), z.strictObject({
    plugin_id: pluginLockEntrySchema.shape.pluginId,
    version: pluginLockEntrySchema.shape.version,
    config: z.record(z.string(), z.unknown()).default({}),
  })).optional(),
  webhooks: z.array(z.strictObject({
    provider: z.enum(["github", "gitea", "gitlab", "wecom", "feishu", "slack", "discord", "telegram"]),
    encrypt_key_env: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/u).optional(),
    secret_env: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/u),
    repositories: z.array(z.string().min(1)).min(1),
  })).optional(),
  mcp_servers: z.record(z.string().regex(/^[a-z][a-z0-9_-]*$/u), z.strictObject({
    endpoint: z.string().url(),
    token_env: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/u).optional(),
    tools: z.array(z.string().min(1)).min(1),
    max_response_bytes: z.number().int().positive().default(1_048_576),
  })).optional(),
  web_search: z.strictObject({
    searxng_base_url: z.url(),
  }).optional(),
});

const adminConfigSchema = z.strictObject({
  public_base_url: z.url().refine((value) => {
    const url = URL.parse(value);
    return url?.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash;
  }).optional(),
  session_ttl_seconds: z.number().int().min(60).max(2_592_000).default(28_800),
});

export const pluginPlatformConfigSchema = z.object({
  plugin_platform: z.object({
    schema_version: z.literal("1.0.0"),
    model_slots: z.number().int().positive().default(DEFAULT_DEPLOYMENT_MODEL_SLOTS),
    review_workers: z.number().int().min(1).max(256).default(DEFAULT_REVIEW_WORKERS),
    admin: adminConfigSchema.optional(),
    host: hostConfigSchema.default({
      lockfile: "./plugins.lock.json",
      artifact_dir: "./plugin-artifacts",
      allow_in_process_trust: ["builtin", "admin_reviewed"],
      default_isolated_executor: "wire-v1-subprocess",
    }),
    storage: storageConfigSchema.optional(),
    telemetry: z.strictObject({
      otlp_traces_endpoint: z.string().url(),
      token_env: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/u).optional(),
    }).optional(),
    defaults: defaultsSchema,
    workspaces: z.record(z.string(), workspaceOverrideSchema).default({}),
  }),
});

export type PluginPlatformConfig = z.infer<typeof pluginPlatformConfigSchema>;
export type WorkspacePlatformOverride = z.infer<typeof workspaceOverrideSchema>;

export type EffectiveWorkspacePlatformConfig = ReturnType<typeof resolveWorkspacePlatformConfig>;

/**
 * Parses and validates plugin-platform YAML text strictly against `pluginPlatformConfigSchema`.
 */
export function parsePluginPlatformConfig(yamlText: string): PluginPlatformConfig {
  const raw: unknown = parseYaml(yamlText);
  return pluginPlatformConfigSchema.parse(raw);
}

/**
 * Loads and validates a plugin-platform YAML file from disk.
 */
export async function loadPluginPlatformConfig(filePath: string): Promise<PluginPlatformConfig> {
  const raw = await readFile(filePath, "utf8");
  return parsePluginPlatformConfig(raw);
}

function mergeDefined<T extends Record<string, unknown>>(
  base: T,
  override: { [K in keyof T]?: T[K] | undefined } | undefined,
): T {
  if (!override) return base;
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(override)) {
    if (v !== undefined) out[k] = v;
  }
  return out as T;
}

/**
 * Resolves effective runtime settings for a specific workspace by merging global
 * `defaults` with per-workspace overrides and recording the inheritance source per field.
 */
export function resolveWorkspacePlatformConfig(
  config: PluginPlatformConfig,
  workspaceId: string,
) {
  const defaults = config.plugin_platform.defaults;
  const ov = config.plugin_platform.workspaces[workspaceId];
  const sources: Record<string, "default" | "workspace"> = {
    language: ov?.language !== undefined ? "workspace" : "default",
    tgrep_enabled: ov?.tgrep_enabled !== undefined ? "workspace" : "default",
    "agent_resources.source": ov?.agent_resources?.source !== undefined ? "workspace" : "default",
    "context.model_window_tokens": ov?.context?.model_window_tokens !== undefined ? "workspace" : "default",
    "context.max_input_tokens": ov?.context?.max_input_tokens !== undefined ? "workspace" : "default",
    "knowledge.evaluation.audit_chain": ov?.knowledge?.evaluation?.audit_chain !== undefined ? "workspace" : "default",
    "skills.model_routing_ratio": ov?.skills?.model_routing_ratio !== undefined ? "workspace" : "default",
    "skills.audit_chain": ov?.skills?.audit_chain !== undefined ? "workspace" : "default",
    "skills.optimization.analyze": ov?.skills?.optimization?.analyze !== undefined ? "workspace" : "default",
    "skills.optimization.propose": ov?.skills?.optimization?.propose !== undefined ? "workspace" : "default",
    "skills.optimization.draft_missing": ov?.skills?.optimization?.draft_missing !== undefined ? "workspace" : "default",
    "skills.optimization.model_chain": ov?.skills?.optimization?.model_chain !== undefined ? "workspace" : "default",
    "skills.full_paired_eval_ratio": ov?.skills?.full_paired_eval_ratio !== undefined ? "workspace" : "default",
    "knowledge.budget_mode": ov?.knowledge?.budget_mode !== undefined ? "workspace" : "default",
    "knowledge.enabled_kbs": ov?.knowledge?.enabled_kbs !== undefined ? "workspace" : "default",
    "knowledge.maintenance_chain": ov?.knowledge?.maintenance_chain !== undefined ? "workspace" : "default",
    "knowledge.trusted_integration_ref": ov?.knowledge?.trusted_integration_ref !== undefined ? "workspace" : "default",
    "background_budget.model_cost_ratio": ov?.background_budget?.model_cost_ratio !== undefined ? "workspace" : "default",
    "background_budget.concurrency_ratio": ov?.background_budget?.concurrency_ratio !== undefined ? "workspace" : "default",
    "background_budget.model_slots": ov?.background_budget?.model_slots !== undefined ? "workspace" : "default",
    "background_budget.daily_cost_micros": ov?.background_budget?.daily_cost_micros !== undefined ? "workspace" : "default",
    "retention.compact_finished": ov?.retention?.compact_finished !== undefined ? "workspace" : "default",
    "retention.execution_details_days": ov?.retention?.execution_details_days !== undefined ? "workspace" : "default",
    "retention.plugin_uninstall_days": ov?.retention?.plugin_uninstall_days !== undefined ? "workspace" : "default",
  };
  for (const field of ["reserve", "compaction"] as const) {
    const overridden = new Set(Object.keys(ov?.context?.[field] ?? {}));
    for (const key of Object.keys(defaults.context[field])) sources[`context.${field}.${key}`] = overridden.has(key) ? "workspace" : "default";
  }
  for (const field of ["evaluation", "optimization", "fusion", "unmerged_isolation"] as const) {
    const overrides = ov?.knowledge?.[field] ?? {};
    for (const key of new Set([...Object.keys(defaults.knowledge[field]), ...Object.keys(overrides)])) {
      sources[`knowledge.${field}.${key}`] = Object.hasOwn(overrides, key) ? "workspace" : "default";
    }
  }

  const retry = mergeDefined(defaults.model_chain.retry, ov?.model_chain?.retry);
  const definitions = { ...defaults.model_chains, ...ov?.model_chains };
  const { resolve, optional, chains, evaluations } = createChainResolver(
    definitions, config.plugin_platform.host.model_bindings, workspaceId, retry.max_attempts,
  );
  const routing = mergeDefined(defaults.review_routing, ov?.review_routing);
  const tiers = { ...defaults.review_routing.tier_chains, ...ov?.review_routing?.tier_chains };
  const tierChains = {
    simple: optional(tiers.simple, "review_routing.tier_chains.simple"),
    medium: optional(tiers.medium, "review_routing.tier_chains.medium"),
    high: optional(tiers.high, "review_routing.tier_chains.high"),
  };
  if (routing.enabled && (!routing.chain || Object.values(tierChains).some((chain) => !chain))) {
    throw new Error("errors.incomplete_review_routing");
  }
  const primary = ov?.model_chain?.primary ?? defaults.model_chain.primary;
  const fallbacks = ov?.model_chain?.fallbacks ?? defaults.model_chain.fallbacks;
  if (!primary && fallbacks.length) throw new Error("errors.empty_chain model_chain.primary");
  const main = routing.enabled ? tierChains[routing.fallback_tier]
    : primary ? resolve(typeof primary === "string" && !fallbacks.length ? primary : { primary, fallbacks }, "model_chain") : undefined;
  const pools = { ...defaults.model_chain.rate_limit_pools };
  for (const [binding, pool] of Object.entries(ov?.model_chain?.rate_limit_pools ?? {})) {
    if ((pools[binding] && pools[binding] !== pool) || (defaults.rate_limit_pool_policies && !pools[binding])) {
      throw new Error("errors.shared_pool_override");
    }
    pools[binding] = pool;
  }
  const specialists = mergeDefined(defaults.specialists, ov?.specialists);
  const roles = { ...defaults.specialists.role_overrides, ...ov?.specialists?.role_overrides };
  const roleChains = { ...defaults.specialists.chain_models, ...ov?.specialists?.chain_models };
  for (const { chain } of Object.values(roles)) {
    if (chain && !Object.hasOwn(roleChains, chain)) roleChains[chain] = chain;
  }
  const feedback = mergeDefined(defaults.feedback, ov?.feedback);
  const skills = mergeDefined(defaults.skills, { ...ov?.skills, summary_generation: undefined, optimization: undefined });
  const summary = mergeDefined(defaults.skills.summary_generation, ov?.skills?.summary_generation);
  const optimization = mergeDefined(defaults.skills.optimization, ov?.skills?.optimization);
  const evaluation = mergeDefined(defaults.knowledge.evaluation, ov?.knowledge?.evaluation);
  const audit = mergeDefined(defaults.knowledge.periodic_audit, ov?.knowledge?.periodic_audit);
  for (const name of Object.keys(definitions)) sources[`model_chains.${name}`] =
    Object.hasOwn(ov?.model_chains ?? {}, name) ? "workspace" : "default";
  return {
    workspaceId,
    model_chains: definitions,
    resolvedChains: chains,
    rate_limit_pool_policies: defaults.rate_limit_pool_policies ?? {},
    feedback: { ...feedback, classification_chain: optional(feedback.classification_chain, "feedback.classification_chain") },
    review_routing: {
      ...routing, chain: optional(routing.chain, "review_routing.chain"), tier_chains: tierChains,
      eval_candidates: evaluations(routing.eval_candidates, "review_routing.eval_candidates"),
    },
    language: ov?.language ?? defaults.language,
    model_chain: {
      requestedChain: main,
      primary: main ? chains[main]!.primary : undefined,
      fallbacks: main ? chains[main]!.fallbacks : [],
      rate_limit_pools: pools,
      retry,
    },
    engine: mergeDefined(defaults.engine, ov?.engine),
    tgrep_enabled: ov?.tgrep_enabled ?? defaults.tgrep_enabled,
    context: contextExecutionConfigSchema.parse({
      model_window_tokens: ov?.context?.model_window_tokens ?? defaults.context.model_window_tokens,
      max_input_tokens: ov?.context?.max_input_tokens ?? defaults.context.max_input_tokens,
      reserve: mergeDefined(defaults.context.reserve, ov?.context?.reserve),
      compaction: mergeDefined(defaults.context.compaction, ov?.context?.compaction),
    }),
    agent_resources: {
      enabled_providers: ov?.agent_resources?.enabled_providers ?? defaults.agent_resources.enabled_providers,
      source: ov?.agent_resources?.source ?? defaults.agent_resources.source,
      extra_sources: ov?.agent_resources?.extra_sources ?? defaults.agent_resources.extra_sources,
      required: ov?.agent_resources?.required ?? defaults.agent_resources.required,
      limits: mergeDefined(defaults.agent_resources.limits, ov?.agent_resources?.limits),
    },
    specialists: {
      ...specialists,
      role_overrides: roles,
      eval_candidates: evaluations(specialists.eval_candidates, "specialists.eval_candidates"),
      chain_models: Object.fromEntries(Object.entries(roleChains).map(([name, chain]) =>
        [name, resolve(chain, "specialists.chain_models." + name)])),
    },
    loop_guard: loopGuardConfigSchema.parse(mergeDefined(defaults.loop_guard, ov?.loop_guard)),
    skills: {
      ...skills,
      routing_chain: optional(skills.routing_chain, "skills.routing_chain"),
      routing_eval_candidates: evaluations(skills.routing_eval_candidates, "skills.routing_eval_candidates"),
      audit_chain: optional(skills.audit_chain, "skills.audit_chain"),
      summary_generation: { ...summary, model_chain: optional(summary.model_chain, "skills.summary_generation.model_chain") },
      optimization: { ...optimization, model_chain: optional(optimization.model_chain, "skills.optimization.model_chain") },
    },
    knowledge: {
      ...defaults.knowledge,
      budget_mode: ov?.knowledge?.budget_mode ?? defaults.knowledge.budget_mode,
      ...(ov?.knowledge?.primary_kb !== undefined ? { primary_kb: ov.knowledge.primary_kb } : {}),
      ...(ov?.knowledge?.enabled_kbs !== undefined ? { enabled_kbs: ov.knowledge.enabled_kbs } : {}),
      maintenance_chain: optional(ov?.knowledge?.maintenance_chain ?? defaults.knowledge.maintenance_chain, "knowledge.maintenance_chain"),
      ...(ov?.knowledge?.trusted_integration_ref !== undefined ? { trusted_integration_ref: ov.knowledge.trusted_integration_ref } : {}),
      fusion: mergeDefined(defaults.knowledge.fusion, ov?.knowledge?.fusion),
      evaluation: { ...evaluation, audit_chain: optional(evaluation.audit_chain, "knowledge.evaluation.audit_chain"),
        eval_candidates: evaluations(evaluation.eval_candidates, "knowledge.evaluation.eval_candidates") },
      optimization: mergeDefined(defaults.knowledge.optimization, ov?.knowledge?.optimization),
      periodic_audit: { ...audit, extractor_chain: optional(audit.extractor_chain, "knowledge.periodic_audit.extractor_chain"),
        eval_candidates: evaluations(audit.eval_candidates, "knowledge.periodic_audit.eval_candidates") },
      unmerged_isolation: mergeDefined(defaults.knowledge.unmerged_isolation, ov?.knowledge?.unmerged_isolation),
    },
    background_budget: mergeDefined(defaults.background_budget, ov?.background_budget),
    retention: mergeDefined(defaults.retention, ov?.retention),
    outputChannels: ov?.outputs?.channels ?? [],
    sources,
  };
}

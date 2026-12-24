import { readFile } from "node:fs/promises";

import { parse as parseYaml } from "yaml";
import { z } from "zod";

/**
 * Runtime configuration schema, loader, and global-default + per-workspace override
 * resolver for the AICR Plugin Platform (`example/config.plugin-platform.yaml`).
 *
 * Enforces mandatory architectural invariants at parse time:
 * - `model_chain.retry.pi_native_retry_enabled` MUST be `false` (single retry scheduler).
 * - `engine.delegate` MUST be `false` (`billion-context` never spawns a second subagent scheduler).
 * - `skills.optimization.allow_auto_apply / allow_auto_commit / allow_auto_rollout` MUST be `false`.
 */

const hostConfigSchema = z.object({
  lockfile: z.string().min(1).default("./plugins.lock.json"),
  allow_in_process_trust: z.array(z.enum(["builtin", "admin_reviewed"])).default(["builtin", "admin_reviewed"]),
  default_isolated_executor: z.string().min(1).default("wire-v1-subprocess"),
});

const modelChainSchema = z.object({
  primary: z.string().min(1).default("anthropic-claude"),
  fallbacks: z.array(z.string().min(1)).default([]),
  retry: z
    .object({
      max_attempts: z.number().int().min(1).max(10).default(3),
      pi_native_retry_enabled: z.literal(false).default(false),
    })
    .default({ max_attempts: 3, pi_native_retry_enabled: false }),
});

const engineSchema = z.object({
  plugin_id: z.string().min(1).default("@aicr/plugin-engine-pi"),
  session_context_plugin: z.string().min(1).default("@aicr/plugin-context-billion-context"),
  delegate: z.literal(false).default(false),
});

const loopGuardSchema = z.object({
  max_turns: z.number().int().min(1).default(24),
  max_tool_calls: z.number().int().min(1).default(64),
  max_replan_rounds: z.number().int().min(0).default(3),
  redundancy_reserve_ratio: z.number().min(0).max(1).default(0.2),
});

const skillsOptimizationSchema = z.object({
  mode: z.literal("suggestion_and_draft_only").default("suggestion_and_draft_only"),
  allow_auto_apply: z.literal(false).default(false),
  allow_auto_commit: z.literal(false).default(false),
  allow_auto_rollout: z.literal(false).default(false),
});

const skillsSchema = z.object({
  routing_enabled: z.boolean().default(true),
  model_routing_ratio: z.number().min(0).max(1).default(0.75),
  shadow_selection_ratio: z.number().min(0).max(1).default(0.2),
  full_paired_eval_ratio: z.number().min(0).max(1).default(0.05),
  consistent_spot_check_ratio: z.number().min(0).max(1).default(0.1),
  progressive_disclosure: z.boolean().default(true),
  summary_generation: z
    .object({
      enabled: z.boolean().default(true),
      workspace_isolated: z.literal(true).default(true),
    })
    .default({ enabled: true, workspace_isolated: true }),
  optimization: skillsOptimizationSchema.default({
    mode: "suggestion_and_draft_only",
    allow_auto_apply: false,
    allow_auto_commit: false,
    allow_auto_rollout: false,
  }),
});

const knowledgeSchema = z.object({
  primary_kb: z.string().min(1).default("@aicr/plugin-knowledge-llm-wiki"),
  enabled_kbs: z.array(z.string().min(1)).min(1).default(["@aicr/plugin-knowledge-llm-wiki"]),
  fusion: z
    .object({
      strategy: z.enum(["weighted_rrf", "primary_only"]).default("weighted_rrf"),
      auto_optimize_authorized: z.boolean().default(true),
    })
    .default({ strategy: "weighted_rrf", auto_optimize_authorized: true }),
  unmerged_isolation: z
    .object({
      enabled: z.boolean().default(true),
      reverify_on_merge: z.boolean().default(true),
    })
    .default({ enabled: true, reverify_on_merge: true }),
  periodic_audit: z
    .object({
      enabled: z.boolean().default(true),
      run_free_checks_on_zero_budget: z.boolean().default(true),
    })
    .default({ enabled: true, run_free_checks_on_zero_budget: true }),
});

const backgroundBudgetSchema = z.object({
  model_cost_ratio: z.number().min(0).max(1).default(0.3),
  concurrency_ratio: z.number().min(0).max(1).default(0.25),
  zero_review_extra_allowance_micros: z.number().int().min(0).default(0),
});

const retentionSchema = z.object({
  execution_details_days: z.number().int().min(0).max(365).default(7),
  plugin_uninstall_days: z.number().int().min(0).max(365).default(7),
});

const defaultsSchema = z.object({
  language: z.enum(["zh-CN", "en"]).default("zh-CN"),
  model_chain: modelChainSchema.default({
    primary: "anthropic-claude",
    fallbacks: [],
    retry: { max_attempts: 3, pi_native_retry_enabled: false },
  }),
  engine: engineSchema.default({
    plugin_id: "@aicr/plugin-engine-pi",
    session_context_plugin: "@aicr/plugin-context-billion-context",
    delegate: false,
  }),
  loop_guard: loopGuardSchema.default({
    max_turns: 24,
    max_tool_calls: 64,
    max_replan_rounds: 3,
    redundancy_reserve_ratio: 0.2,
  }),
  skills: skillsSchema.default({
    routing_enabled: true,
    model_routing_ratio: 0.75,
    shadow_selection_ratio: 0.2,
    full_paired_eval_ratio: 0.05,
    consistent_spot_check_ratio: 0.1,
    progressive_disclosure: true,
    summary_generation: { enabled: true, workspace_isolated: true },
    optimization: {
      mode: "suggestion_and_draft_only",
      allow_auto_apply: false,
      allow_auto_commit: false,
      allow_auto_rollout: false,
    },
  }),
  knowledge: knowledgeSchema.default({
    primary_kb: "@aicr/plugin-knowledge-llm-wiki",
    enabled_kbs: ["@aicr/plugin-knowledge-llm-wiki"],
    fusion: { strategy: "weighted_rrf", auto_optimize_authorized: true },
    unmerged_isolation: { enabled: true, reverify_on_merge: true },
    periodic_audit: { enabled: true, run_free_checks_on_zero_budget: true },
  }),
  background_budget: backgroundBudgetSchema.default({
    model_cost_ratio: 0.3,
    concurrency_ratio: 0.25,
    zero_review_extra_allowance_micros: 0,
  }),
  retention: retentionSchema.default({
    execution_details_days: 7,
    plugin_uninstall_days: 7,
  }),
});

const workspaceOutputChannelSchema = z.object({
  id: z.string().min(1),
  plugin_id: z.string().min(1),
  no_problem_policy: z.enum(["summary_only", "comment", "skip"]).optional(),
  endpoint: z.string().url().optional(),
  token_env: z.string().min(1).optional(),
  reconcile_enabled: z.boolean().optional(),
  script_path: z.string().min(1).optional(),
  sha256: z.string().min(1).optional(),
  timeout_ms: z.number().int().positive().optional(),
});

const workspaceOverrideSchema = z.object({
  language: z.enum(["zh-CN", "en"]).optional(),
  model_chain: z
    .object({
      primary: z.string().min(1).optional(),
      fallbacks: z.array(z.string().min(1)).optional(),
      retry: z
        .object({
          max_attempts: z.number().int().min(1).max(10).optional(),
          pi_native_retry_enabled: z.literal(false).optional(),
        })
        .optional(),
    })
    .optional(),
  loop_guard: z
    .object({
      max_turns: z.number().int().min(1).optional(),
      max_tool_calls: z.number().int().min(1).optional(),
      max_replan_rounds: z.number().int().min(0).optional(),
      redundancy_reserve_ratio: z.number().min(0).max(1).optional(),
    })
    .optional(),
  skills: z
    .object({
      routing_enabled: z.boolean().optional(),
      model_routing_ratio: z.number().min(0).max(1).optional(),
      shadow_selection_ratio: z.number().min(0).max(1).optional(),
      full_paired_eval_ratio: z.number().min(0).max(1).optional(),
      consistent_spot_check_ratio: z.number().min(0).max(1).optional(),
      optimization: z
        .object({
          mode: z.literal("suggestion_and_draft_only").optional(),
          allow_auto_apply: z.literal(false).optional(),
          allow_auto_commit: z.literal(false).optional(),
          allow_auto_rollout: z.literal(false).optional(),
        })
        .optional(),
    })
    .optional(),
  knowledge: z
    .object({
      primary_kb: z.string().min(1).optional(),
      enabled_kbs: z.array(z.string().min(1)).min(1).optional(),
    })
    .optional(),
  background_budget: z
    .object({
      model_cost_ratio: z.number().min(0).max(1).optional(),
      concurrency_ratio: z.number().min(0).max(1).optional(),
      zero_review_extra_allowance_micros: z.number().int().min(0).optional(),
    })
    .optional(),
  retention: z
    .object({
      execution_details_days: z.number().int().min(0).max(365).optional(),
      plugin_uninstall_days: z.number().int().min(0).max(365).optional(),
    })
    .optional(),
  outputs: z
    .object({
      channels: z.array(workspaceOutputChannelSchema).default([]),
    })
    .optional(),
});

export const pluginPlatformConfigSchema = z.object({
  plugin_platform: z.object({
    schema_version: z.literal("1.0.0"),
    host: hostConfigSchema.default({
      lockfile: "./plugins.lock.json",
      allow_in_process_trust: ["builtin", "admin_reviewed"],
      default_isolated_executor: "wire-v1-subprocess",
    }),
    defaults: defaultsSchema,
    workspaces: z.record(z.string(), workspaceOverrideSchema).default({}),
  }),
});

export type PluginPlatformConfig = z.infer<typeof pluginPlatformConfigSchema>;
export type WorkspacePlatformOverride = z.infer<typeof workspaceOverrideSchema>;

export interface EffectiveWorkspacePlatformConfig {
  readonly workspaceId: string;
  readonly language: "zh-CN" | "en";
  readonly model_chain: z.infer<typeof modelChainSchema>;
  readonly engine: z.infer<typeof engineSchema>;
  readonly loop_guard: z.infer<typeof loopGuardSchema>;
  readonly skills: z.infer<typeof skillsSchema>;
  readonly knowledge: z.infer<typeof knowledgeSchema>;
  readonly background_budget: z.infer<typeof backgroundBudgetSchema>;
  readonly retention: z.infer<typeof retentionSchema>;
  readonly outputChannels: readonly z.infer<typeof workspaceOutputChannelSchema>[];
  readonly sources: Readonly<Record<string, "default" | "workspace">>;
}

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
): EffectiveWorkspacePlatformConfig {
  const defaults = config.plugin_platform.defaults;
  const ov = config.plugin_platform.workspaces[workspaceId];
  const sources: Record<string, "default" | "workspace"> = {
    language: ov?.language !== undefined ? "workspace" : "default",
    "skills.model_routing_ratio": ov?.skills?.model_routing_ratio !== undefined ? "workspace" : "default",
    "skills.full_paired_eval_ratio": ov?.skills?.full_paired_eval_ratio !== undefined ? "workspace" : "default",
    "knowledge.enabled_kbs": ov?.knowledge?.enabled_kbs !== undefined ? "workspace" : "default",
    "background_budget.model_cost_ratio": ov?.background_budget?.model_cost_ratio !== undefined ? "workspace" : "default",
    "background_budget.concurrency_ratio": ov?.background_budget?.concurrency_ratio !== undefined ? "workspace" : "default",
    "retention.execution_details_days": ov?.retention?.execution_details_days !== undefined ? "workspace" : "default",
    "retention.plugin_uninstall_days": ov?.retention?.plugin_uninstall_days !== undefined ? "workspace" : "default",
  };

  return {
    workspaceId,
    language: ov?.language ?? defaults.language,
    model_chain: {
      primary: ov?.model_chain?.primary ?? defaults.model_chain.primary,
      fallbacks: ov?.model_chain?.fallbacks ?? defaults.model_chain.fallbacks,
      retry: mergeDefined(defaults.model_chain.retry, ov?.model_chain?.retry),
    },
    engine: defaults.engine,
    loop_guard: mergeDefined(defaults.loop_guard, ov?.loop_guard),
    skills: {
      ...defaults.skills,
      ...(ov?.skills?.routing_enabled !== undefined ? { routing_enabled: ov.skills.routing_enabled } : {}),
      ...(ov?.skills?.model_routing_ratio !== undefined ? { model_routing_ratio: ov.skills.model_routing_ratio } : {}),
      ...(ov?.skills?.shadow_selection_ratio !== undefined ? { shadow_selection_ratio: ov.skills.shadow_selection_ratio } : {}),
      ...(ov?.skills?.full_paired_eval_ratio !== undefined ? { full_paired_eval_ratio: ov.skills.full_paired_eval_ratio } : {}),
      ...(ov?.skills?.consistent_spot_check_ratio !== undefined ? { consistent_spot_check_ratio: ov.skills.consistent_spot_check_ratio } : {}),
      optimization: mergeDefined(defaults.skills.optimization, ov?.skills?.optimization),
    },
    knowledge: {
      ...defaults.knowledge,
      ...(ov?.knowledge?.primary_kb !== undefined ? { primary_kb: ov.knowledge.primary_kb } : {}),
      ...(ov?.knowledge?.enabled_kbs !== undefined ? { enabled_kbs: ov.knowledge.enabled_kbs } : {}),
    },
    background_budget: mergeDefined(defaults.background_budget, ov?.background_budget),
    retention: mergeDefined(defaults.retention, ov?.retention),
    outputChannels: ov?.outputs?.channels ?? [],
    sources,
  };
}

import { z } from "zod";

export const tieredReviewStrategyName = "tiered-review";
export const scoreBasedPlanningStrategyName = "score-based-dag";
export const fixedReviewPlanningStrategyName = "fixed-review-dag";

export const REVIEW_CLASSIFICATION_INCOMPLETE_REASONS = [
  "diff_unavailable", "file_limit", "missing_file", "unmatched_file", "path_limit",
  "input_budget", "unsupported_diff", "incomplete_hunk", "line_limit", "empty_evidence",
] as const;

export type ReviewClassificationIncompleteReason = typeof REVIEW_CLASSIFICATION_INCOMPLETE_REASONS[number];

const strategyNameSchema = z.string().min(1).max(64)
  .regex(/^[\p{L}\p{N}][\p{L}\p{N}\p{M} ._-]*$/u)
  .refine(name => name === name.trim(), { message: "Strategy names must not have trailing whitespace." });

export const modelChainReferenceSchema = z
  .string({
    error: (issue) =>
      issue.code === "invalid_type" && issue.input !== undefined
        ? "Model chain references must be group names; move the model list into llm.model_chain.<group> and reference that group"
        : undefined,
  })
  .min(1)
  .refine((name) => name.trim() === name, {
    message: "Model chain group names must not have leading or trailing whitespace",
  });

export const reviewRoutingModelFields = {
  classifier_model_chain: modelChainReferenceSchema,
  simple_model_chain: modelChainReferenceSchema,
  complex_model_chain: modelChainReferenceSchema,
};
export const orchestrationStageNames = ["planner", "replan", "verify", "review", "summary"] as const;
const stageChain = z.strictObject({ model_chain: modelChainReferenceSchema });
const executionTiers = z.array(z.strictObject({
  min_score: z.int().min(0).max(100),
  model_chain: modelChainReferenceSchema,
})).min(1).max(101).refine(tiers => new Set(tiers.map(tier => tier.min_score)).size === tiers.length,
  "Execution tier thresholds must be unique.");
const orchestrationSchema = z.strictObject({
  enabled: z.boolean().optional(),
  strategy_name: strategyNameSchema.optional(),
  mode: z.enum(["shadow", "execute"]).optional(),
  stages: z.partialRecord(z.enum(orchestrationStageNames), stageChain).optional(),
  execution_tiers: executionTiers.optional(),
  max_parallel_nodes: z.int().min(1).max(8).optional(),
  memory: z.strictObject({ enabled: z.boolean().optional(), ttl_days: z.int().min(1).max(90).optional() }).optional(),
});
export type OrchestrationConfig = z.infer<typeof orchestrationSchema>;

export function selectOrchestrationModel(tiers: NonNullable<OrchestrationConfig["execution_tiers"]>, score: number) {
  const ordered = tiers.toSorted((a, b) => a.min_score - b.min_score);
  return ordered.findLast(tier => tier.min_score <= score) ?? ordered[0];
}
export const DEFAULT_MIN_EFFECTIVE_ROUTING_SAMPLES = 30;
export const DEFAULT_REVIEW_ROUTING_SAMPLE_RATE = 1;
export const DEFAULT_BLIND_AUDIT_SAMPLE_RATE = 0.1;
export const DEFAULT_SPECIALIST_MAX_ROLES = 4;
const patchBudget = z.union([z.number().min(0).max(1_000_000), z.literal("unlimited")]);
export const reviewRoutingEvaluationFields = {
  enabled: z.boolean(),
  sample_rate: z.number().min(0).max(1),
  simple_shadow_rate: z.number().min(0).max(1),
  complex_simple_replay_rate: z.number().min(0).max(1),
  min_effective_samples_per_tier: z.number().int().min(1),
  shadow_daily_budget_usd: z.number().min(0).max(1_000_000),
  candidate_daily_budget_usd: patchBudget,
  specialist_daily_budget_usd: patchBudget,
  specialist_timeout_seconds: z.int().positive().max(2_147_483),
  specialist_max_attempts: z.int().positive(),
  blind_audit_model_chain: modelChainReferenceSchema,
  blind_audit_enabled: z.boolean(),
  blind_audit_sample_rate: z.number().min(0).max(1),
  blind_audit_daily_budget_usd: z.number().min(0).max(1_000_000),
  specialist_max_roles: z.int().min(1).max(9),
  specialist_extended: z.boolean(),
  candidate_context_enabled: z.boolean(),
  specialist_data_paths: z.array(z.string().min(1).max(256).refine(path =>
    path === path.trim() && !/[\\:*?\r\n]/u.test(path) &&
    path.split("/").every(part => part !== "" && part !== "." && part !== ".."),
  "Use a relative file or directory path without globs or trailing slash.")).max(32),
  shadow_max_concurrency: z.number().int().min(1).max(32),
};
export const reviewRoutingFields = { enabled: z.boolean(), strategy_name: strategyNameSchema, ...reviewRoutingModelFields,
  evaluation: z.strictObject(reviewRoutingEvaluationFields).partial(),
  orchestration: orchestrationSchema };
export const reviewRoutingSchema = z.strictObject(reviewRoutingFields).partial();
export type ReviewRoutingConfig = z.infer<typeof reviewRoutingSchema>;

export function mergeReviewRouting(layers: readonly (ReviewRoutingConfig | undefined)[]): ReviewRoutingConfig {
  const merged = Object.assign({}, ...layers);
  const evaluationLayers = layers.flatMap(layer => layer?.evaluation ? [layer.evaluation] : []);
  const dataPaths = new Set(evaluationLayers.flatMap(layer => layer.specialist_data_paths ?? []));
  const evaluationDefaults = merged.enabled === true
    ? { enabled: true, sample_rate: DEFAULT_REVIEW_ROUTING_SAMPLE_RATE }
    : undefined;
  const orchestrationLayers = layers.flatMap(layer => layer?.orchestration ? [layer.orchestration] : []);
  return { ...merged,
    ...(evaluationDefaults || evaluationLayers.length ? { evaluation: Object.assign({}, evaluationDefaults, ...evaluationLayers,
      dataPaths.size ? { specialist_data_paths: [...dataPaths] } : {}) } : {}),
    ...(orchestrationLayers.length ? { orchestration: {
      ...Object.assign({}, ...orchestrationLayers),
      stages: Object.assign({}, ...orchestrationLayers.map(layer => layer.stages)),
      ...(orchestrationLayers.some(layer => layer.memory) ? { memory: Object.assign({}, ...orchestrationLayers.map(layer => layer.memory)) } : {}),
    } } : {}),
  };
}

export function reviewRoutingIssues(configured: ReviewRoutingConfig | undefined, merged: ReviewRoutingConfig,
  fallback: string, chains: Readonly<Record<string, readonly unknown[]>>) {
  const issues: { path: string[]; message: string }[] = [];
  const available = (name: string | undefined): boolean => name !== undefined && Object.hasOwn(chains, name) && !!chains[name]?.length;
  for (const field of ["classifier_model_chain", "simple_model_chain", "complex_model_chain"] as const) {
    const declared = configured?.[field];
    const effective = merged[field] ?? (field === "complex_model_chain" ? fallback : undefined);
    if ((declared !== undefined && !available(declared)) || (merged.enabled === true && !available(effective))) {
      issues.push({ path: [field], message: "Review routing requires a defined, nonempty model chain." });
    }
  }
  const auditChain = configured?.evaluation?.blind_audit_model_chain ?? merged.evaluation?.blind_audit_model_chain;
  if (auditChain !== undefined && !available(auditChain)) {
    issues.push({ path: ["evaluation", "blind_audit_model_chain"], message: "Blind audit requires a defined, nonempty model chain." });
  }
  const orchestration = merged.orchestration;
  for (const stage of orchestrationStageNames) {
    const group = orchestration?.stages?.[stage]?.model_chain;
    if ((group !== undefined && !available(group)) || (stage === "planner" && orchestration?.enabled === true && !available(group))) {
      issues.push({ path: ["orchestration", "stages", stage, "model_chain"], message: "Orchestration requires a defined, nonempty model chain." });
    }
  }
  if (orchestration?.enabled === true && !orchestration.execution_tiers) {
    issues.push({ path: ["orchestration", "execution_tiers"], message: "Enabled orchestration requires execution tiers." });
  }
  for (const [index, tier] of (orchestration?.execution_tiers ?? []).entries()) {
    if (!available(tier.model_chain)) {
      issues.push({ path: ["orchestration", "execution_tiers", String(index), "model_chain"], message: "Execution tiers require a defined, nonempty model chain." });
    }
  }
  return issues;
}

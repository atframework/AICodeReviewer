import { z } from "zod";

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
export const longTaskRoutingFields = { enabled: z.boolean(), ...reviewRoutingModelFields };
export const DEFAULT_MIN_EFFECTIVE_ROUTING_SAMPLES = 30;
export const reviewRoutingEvaluationFields = {
  enabled: z.boolean(),
  simple_shadow_rate: z.number().min(0).max(1),
  complex_simple_replay_rate: z.number().min(0).max(1),
  min_effective_samples_per_tier: z.number().int().min(1),
  shadow_daily_budget_usd: z.number().min(0).max(1_000_000),
  shadow_max_concurrency: z.number().int().min(1).max(32),
};
export const reviewRoutingFields = { enabled: z.boolean(), ...reviewRoutingModelFields,
  evaluation: z.strictObject(reviewRoutingEvaluationFields).partial(),
  long_task: z.strictObject(longTaskRoutingFields).partial() };
export const reviewRoutingSchema = z.strictObject(reviewRoutingFields).partial();
export type ReviewRoutingConfig = z.infer<typeof reviewRoutingSchema>;

export function mergeReviewRouting(layers: readonly (ReviewRoutingConfig | undefined)[]): ReviewRoutingConfig {
  const merged = Object.assign({}, ...layers);
  const evaluationLayers = layers.flatMap(layer => layer?.evaluation ? [layer.evaluation] : []);
  const longTaskLayers = layers.flatMap(layer => layer?.long_task ? [layer.long_task] : []);
  return { ...merged,
    ...(evaluationLayers.length ? { evaluation: Object.assign({}, ...evaluationLayers) } : {}),
    ...(longTaskLayers.length ? { long_task: Object.assign({}, ...longTaskLayers) } : {}),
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
    const longTaskChain = configured?.long_task?.[field];
    if ((longTaskChain !== undefined && !available(longTaskChain)) ||
      (merged.long_task?.enabled === true && !available(merged.long_task[field]))) {
      issues.push({ path: ["long_task", field], message: "Long task routing requires a defined, nonempty model chain." });
    }
  }
  return issues;
}

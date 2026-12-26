import { digestStructured } from "@aicr/plugin-sdk";
import { z } from "zod";

const identifier = z.string().regex(/^[a-zA-Z0-9_.-]{1,128}$/u)
  .refine((value) => !Object.hasOwn(Object.prototype, value) && value !== "prototype");
const candidateSchema = z.strictObject({
  binding: identifier,
  reasoning_effort: z.string().trim().min(1).max(64).optional(),
  max_output_tokens: z.number().int().positive().optional(),
});
export const modelCandidateSchema = z.union([identifier, candidateSchema]);
export const attemptsSchema = z.number().int().min(1).max(10);
const definition = z.union([
  z.array(modelCandidateSchema).min(1),
  z.strictObject({
    primary: modelCandidateSchema,
    fallbacks: z.array(modelCandidateSchema).optional(),
    retry: z.strictObject({ max_attempts: attemptsSchema }).optional(),
  }),
]);
export const chainReferenceSchema = z.union([identifier, definition]);
export const namedChainsSchema = z.record(identifier, definition);
export const evaluationCandidatesSchema = z.array(z.strictObject({
  id: identifier,
  chain: chainReferenceSchema,
  weight: z.number().min(0),
})).min(1).refine((items) => new Set(items.map(({ id }) => id)).size === items.length &&
  items.some(({ weight }) => weight > 0) && Number.isFinite(items.reduce((sum, item) => sum + item.weight, 0)),
"errors.invalid_evaluation_weights");
export const complexitySchema = z.enum(["simple", "medium", "high"]);
export const poolPoliciesSchema = z.record(identifier, z.strictObject({
  max_parallel: z.number().int().positive().optional(),
  priority: z.strictObject({
    purpose: identifier,
    role: identifier,
    complexity: complexitySchema,
  }).optional(),
}));

export type ModelCandidate = z.infer<typeof candidateSchema>;
export type ChainReference = z.infer<typeof chainReferenceSchema>;
export type EvaluationCandidate = z.infer<typeof evaluationCandidatesSchema>[number];
export type PoolPolicies = z.infer<typeof poolPoliciesSchema>;
export type ReviewComplexity = z.infer<typeof complexitySchema>;
export interface ResolvedModelChain {
  readonly requestedChain: string;
  readonly primary: string;
  readonly fallbacks: string[];
  readonly candidates: ModelCandidate[];
  readonly maxAttempts: number;
}

interface Binding {
  readonly workspaces: readonly string[];
  readonly supported_reasoning_efforts?: readonly string[] | undefined;
  readonly max_output_tokens?: number | undefined;
}

/** Inline definitions use a private key that cannot collide with user-supplied names.
 * Only slots may refer to named chains. Their members must always be leaf bindings. */
export function createChainResolver(
  definitions: z.infer<typeof namedChainsSchema>,
  bindings: Readonly<Record<string, Binding>> | undefined,
  workspace: string,
  maxAttempts: number,
) {
  const chains: Record<string, ResolvedModelChain> = Object.create(null) as Record<string, ResolvedModelChain>;
  for (const name of Object.keys(definitions)) {
    if (bindings && Object.hasOwn(bindings, name)) throw new Error("errors.ambiguous_chain " + name);
  }
  function resolve(ref: ChainReference, slot: string): string {
    const key = typeof ref === "string" ? ref : "inline:" + digestStructured(ref);
    if (chains[key]) return key;
    const named = typeof ref === "string" && Object.hasOwn(definitions, ref);
    const chain = typeof ref === "string" ? named ? definitions[key]! : [ref] : ref;
    const members = Array.isArray(chain) ? chain : [chain.primary, ...chain.fallbacks ?? []];
    const seen = new Set<string>();
    const candidates = members.map((member, index) => {
      const candidate = typeof member === "string" ? { binding: member } : member;
      const alias = candidate.binding;
      const path = (named ? "model_chains." + key : slot) + "[" + index + "]";
      if (Object.hasOwn(definitions, alias) || seen.has(alias)) throw new Error("errors.recursive_or_duplicate_candidate " + path);
      seen.add(alias);
      const binding = bindings?.[alias];
      // v1.1 direct aliases can also describe a disabled workspace. Admission
      // rechecks all aliases. New definitions must be usable in their entirety.
      if ((named || Object.keys(definitions).length || typeof member !== "string") && !binding?.workspaces.includes(workspace)) {
        throw new Error("errors.review_model_binding_denied " + path);
      }
      if (bindings && !binding) throw new Error("errors.unknown_model_binding " + path);
      if (candidate.reasoning_effort !== undefined &&
          !binding?.supported_reasoning_efforts?.includes(candidate.reasoning_effort)) {
        throw new Error("errors.unsupported_reasoning_effort " + path + ".reasoning_effort");
      }
      if (candidate.max_output_tokens && binding?.max_output_tokens && candidate.max_output_tokens > binding.max_output_tokens) {
        throw new Error("errors.model_output_limit " + path + ".max_output_tokens");
      }
      return candidate;
    });
    const [primary, ...fallbacks] = candidates.map(({ binding }) => binding);
    if (!primary) throw new Error("errors.empty_chain " + slot);
    chains[key] = { requestedChain: key, primary, fallbacks, candidates,
      maxAttempts: Array.isArray(chain) ? maxAttempts : chain.retry?.max_attempts ?? maxAttempts };
    return key;
  }
  for (const name of Object.keys(definitions)) resolve(name, "model_chains." + name);
  return {
    chains, resolve,
    optional: (ref: ChainReference | undefined, slot: string) => ref === undefined ? undefined : resolve(ref, slot),
    evaluations: (items: EvaluationCandidate[] | undefined, slot: string) =>
      items?.map((item) => ({ ...item, chain: resolve(item.chain, slot + "." + item.id) })) ?? [],
  };
}

/** The sample key is stable across retries. Persist the selected ID with the job before dispatch. */
export function assignEvaluation<T extends { readonly weight: number }>(items: readonly T[], sampleKey: string): T | undefined {
  const total = items.reduce((sum, item) => sum + item.weight, 0);
  let offset = Number.parseInt(digestStructured(sampleKey).slice(0, 12), 16) / 2 ** 48 * total;
  for (const item of items) {
    if (item.weight <= 0) continue;
    if (offset < item.weight) return item;
    offset -= item.weight;
  }
  return items.findLast((item) => item.weight > 0);
}

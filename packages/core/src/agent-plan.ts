import { z } from "zod";

export const agentRubricVersion = "reasoning-1";
export const agentScoreWeights = {
  mechanical_check: 0,
  local_read: 20,
  bounded_compare: 40,
  contract_trace: 60,
  state_sequence: 75,
  competing_orders: 90,
  cross_system_recovery: 100,
} as const;

const score = z.int().min(0).max(100);
const signals = z.array(z.enum(agentScoreWeightsKeys())).min(1).max(7);
function agentScoreWeightsKeys() {
  return Object.keys(agentScoreWeights) as (keyof typeof agentScoreWeights)[];
}
export const agentPlanId = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/u);
export const agentCriterion = z.strictObject({ id: agentPlanId, criterion: z.string().trim().min(1).max(768) });
const refs = z.array(agentPlanId).max(31);
export const agentPlanSubmission = z.strictObject({
  base_version: z.int().min(0).max(3),
  idempotency_key: agentPlanId,
  root_score: score,
  root_signals: signals,
  nodes: z.array(z.strictObject({
    id: agentPlanId,
    kind: z.enum(["execute", "verify", "review", "summary"]),
    score,
    signals,
    depends_on: refs,
    scope_refs: refs.min(1),
    acceptance_ids: refs,
    deliverable: z.string().trim().min(1).max(1024),
  })).min(1).max(32),
});

export type AgentPlan = z.infer<typeof agentPlanSubmission>;
export type AgentPlanNode = AgentPlan["nodes"][number];
export type AgentCriterion = z.infer<typeof agentCriterion>;

type PlanError = { status: "invalid"; path: string; code: string };
export function validateAgentPlan(value: unknown, scope: readonly string[], acceptance: readonly AgentCriterion[]):
  PlanError | { status: "valid"; plan: AgentPlan } {
  const invalid = (path: string, code: string): PlanError => ({ status: "invalid", path, code });
  const result = agentPlanSubmission.safeParse(value);
  if (!result.success) {
    const issue = result.error.issues[0]!;
    const code = issue.code === "too_big" || issue.code === "too_small" ? "out_of_range" : "invalid_shape";
    return invalid(issue.path.map(String).join("."), code);
  }
  const plan = result.data;
  const consistentScore = (score: number, signals: readonly (keyof typeof agentScoreWeights)[]) =>
    score === Math.max(...signals.map(signal => agentScoreWeights[signal]));
  if (!consistentScore(plan.root_score, plan.root_signals)) return invalid("root_score", "score_signal_mismatch");
  const nodes = new Map(plan.nodes.map(node => [node.id, node]));
  if (nodes.size !== plan.nodes.length) return invalid("nodes", "duplicate_node");
  const criterionIds = new Set(acceptance.map(criterion => criterion.id));
  const covered = new Set<string>();
  for (const [index, node] of plan.nodes.entries()) {
    if (!consistentScore(node.score, node.signals)) return invalid(`nodes.${index}.score`, "score_signal_mismatch");
    if (node.depends_on.some(id => !nodes.has(id)) || new Set(node.depends_on).size !== node.depends_on.length)
      return invalid(`nodes.${index}.depends_on`, "invalid_dependency");
    if (node.scope_refs.some(id => !scope.includes(id))) return invalid(`nodes.${index}.scope_refs`, "scope_not_granted");
    if (node.acceptance_ids.some(id => !criterionIds.has(id))) return invalid(`nodes.${index}.acceptance_ids`, "unknown_criterion");
    if (node.kind !== "summary") {
      if (node.acceptance_ids.length === 0) return invalid(`nodes.${index}.acceptance_ids`, "missing_criterion");
      for (const id of node.acceptance_ids) covered.add(id);
    }
  }
  if (covered.size !== criterionIds.size) return invalid("nodes", "uncovered_acceptance");
  const visited = new Set<string>();
  let ready = plan.nodes;
  for (let layer = 0; ready.length !== 0; layer++) {
    const eligible = ready.filter(node => node.depends_on.every(id => visited.has(id)));
    if (eligible.length === 0) return invalid("nodes", "dependency_cycle");
    if (layer >= 16) return invalid("nodes", "depth_exceeded");
    for (const node of eligible) visited.add(node.id);
    ready = ready.filter(node => !visited.has(node.id));
  }
  return { status: "valid", plan };
}

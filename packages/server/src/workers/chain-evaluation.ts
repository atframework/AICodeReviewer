import { createSdkError, digestStructured, ErrorCode, SdkError, type Call, type WorkspaceUid } from "@aicr/plugin-sdk";
import type { AdminAnalyticsView } from "@aicr/plugin-sdk/browser";
import type { StateStore } from "@aicr/plugin-sdk/contracts/storage";
import { routingResponseSchema } from "@aicr/review";
import { assignEvaluation, type EffectiveWorkspacePlatformConfig, type ResolvedModelChain } from "@aicr/runtime";

const COLLECTION = "chain_evaluation";
export interface EvaluationSample {
  dimension: "review_routing" | "skills" | "specialists" | "knowledge_extraction" | "knowledge_audit";
  sampleId: string;
  role: string;
  runId?: string | undefined;
  complexity?: string | undefined;
}

export interface Assignment extends EvaluationSample {
  workspaceUid: WorkspaceUid;
  candidateId: string;
  weight: number;
  strategy: string;
  chain: ResolvedModelChain;
  bindingRevision?: string | undefined;
  assignedAt: number;
  admitted?: boolean;
  sent?: boolean;
  deferred?: boolean;
  completed?: boolean;
  comparison?: { agreed: boolean; missed: number; extra: number; unresolved: number };
  findingIds?: readonly string[];
  prediction?: { complexity: string; risks: readonly string[] };
  adjudication?: { complexity: string; highRisks: readonly string[]; actor: string; at: number; tierError: boolean };
}

function candidates(config: EffectiveWorkspacePlatformConfig, dimension: EvaluationSample["dimension"]) {
  switch (dimension) {
    case "review_routing": return config.review_routing.eval_candidates;
    case "skills": return config.skills.routing_eval_candidates;
    case "specialists": return config.specialists.eval_candidates;
    case "knowledge_extraction": return config.knowledge.periodic_audit.eval_candidates;
    case "knowledge_audit": return config.knowledge.evaluation.eval_candidates;
  }
}

function location(workspace: WorkspaceUid, sample: EvaluationSample) {
  return { collection: COLLECTION, key: digestStructured(workspace) + ":" +
    digestStructured([sample.dimension, sample.sampleId, sample.role]) };
}

export async function allocate(store: StateStore, config: EffectiveWorkspacePlatformConfig, sample: EvaluationSample,
  bindingRevision: string | undefined, now: number, call: Call) {
  const workspaceUid = call.scope.workspaceUid!;
  const key = location(workspaceUid, sample);
  const current = await store.read<Assignment>(key, call);
  if (current) return current.value;
  const options = candidates(config, sample.dimension);
  if (!options.length) return;
  const strategy = digestStructured(options.map((item) => [item.id, item.weight, config.resolvedChains[item.chain]]));
  // Strategy influences only the first draw. A later weight change must not
  // create a second row for the same pinned input.
  const selected = assignEvaluation(options, digestStructured([workspaceUid, sample.sampleId, sample.dimension, strategy]));
  if (!selected) return;
  const chain = config.resolvedChains[selected.chain]!;
  const value: Assignment = { ...sample, workspaceUid, candidateId: selected.id, weight: selected.weight, strategy,
    chain: { ...chain, maxAttempts: Math.min(chain.maxAttempts, config.loop_guard.max_logical_decision_attempts) },
    bindingRevision, assignedAt: now };
  try {
    await store.commit({ preconditions: [{ ...key, expectedVersion: null }], mutations: [{ ...key, op: "put", value }] }, call);
    return value;
  } catch (error) {
    if (!(error instanceof SdkError && error.code === ErrorCode.Conflict)) throw error;
    const winner = await store.read<Assignment>(key, call);
    if (!winner) throw error;
    return winner.value;
  }
}

type Progress = Partial<Pick<Assignment, "admitted" | "sent" | "deferred" | "completed" | "comparison" | "findingIds" | "prediction">>;
export async function progress(store: StateStore, sample: EvaluationSample, changes: Progress, call: Call, onlyVersion?: number) {
  const key = location(call.scope.workspaceUid!, sample);
  for (let attempt = 0; attempt < 6; attempt++) {
    const row = await store.read<Assignment>(key, call);
    if (!row || row.value.completed && !changes.comparison) return;
    if (onlyVersion !== undefined && row.version !== onlyVersion) return;
    const value: Assignment = { ...row.value, ...changes };
    if (changes.completed) value.deferred = false;
    try {
      await store.commit({ preconditions: [{ ...key, expectedVersion: row.version }], mutations: [{ ...key, op: "put", value }] }, call);
      // A caller can withdraw its first send marker only if no other
      // attempt or worker has touched the assignment since this write.
      return changes.sent && !row.value.sent ? row.version + 1 : undefined;
    } catch (error) {
      if (!(error instanceof SdkError && error.code === ErrorCode.Conflict)) throw error;
    }
  }
  throw createSdkError(ErrorCode.Conflict, "errors.evaluation_progress_conflict");
}

export function compareLabels(expected: readonly string[], received: readonly string[], unresolved = 0) {
  const baseline = new Set(expected);
  const proposal = new Set(received);
  const missed = [...baseline].filter((id) => !proposal.has(id)).length;
  const extra = [...proposal].filter((id) => !baseline.has(id)).length;
  return { missed, extra, unresolved, agreed: !missed && !extra };
}

const reference = routingResponseSchema.omit({ reason: true });
export async function adjudicateRouting(store: StateStore, workspaceUid: WorkspaceUid, runId: string,
  payload: unknown, actor: string, at: number, call: Call) {
  const parsed = reference.safeParse(payload);
  if (!parsed.success || new Set(parsed.data.risks).size !== parsed.data.risks.length) {
    throw createSdkError(ErrorCode.InvalidContract, "errors.invalid_routing_label");
  }
  const key = location(workspaceUid, { dimension: "review_routing", role: "routing", sampleId: runId });
  const row = await store.read<Assignment>(key, call);
  if (workspaceUid !== call.scope.workspaceUid || row?.value.workspaceUid !== workspaceUid || row.value.runId !== runId ||
      !row.value.completed || !row.value.prediction) throw createSdkError(ErrorCode.NotFound, "errors.evaluation_missing");
  if (row.value.adjudication) throw createSdkError(ErrorCode.Conflict, "errors.evaluation_already_reviewed");
  const { complexity, risks: highRisks } = parsed.data;
  const { prediction } = row.value;
  const tierError = prediction.complexity !== complexity;
  const missed = highRisks.filter((risk) => !prediction.risks.includes(risk)).length;
  // The reviewer labels high risks only. Other predicted signals are unjudged.
  const value: Assignment = { ...row.value, adjudication: { complexity, highRisks, actor, at, tierError },
    comparison: { missed, extra: 0, unresolved: 0, agreed: !tierError && !missed } };
  await store.commit({ preconditions: [{ ...key, expectedVersion: row.version }],
    mutations: [{ ...key, op: "put", value }] }, call);
  return value.comparison!;
}

export async function assignmentsInWindow(store: StateStore, workspace: WorkspaceUid, from: number, to: number, call: Call) {
  const assignments: Assignment[] = [];
  let cursor: string | undefined;
  do {
    const page = await store.scan<Assignment>({ collection: COLLECTION, prefix: digestStructured(workspace) + ":",
      limit: 256, ...(cursor ? { cursor } : {}) }, call);
    for (const { value } of page.items) {
      if (value.workspaceUid === workspace && value.assignedAt >= from && value.assignedAt <= to) assignments.push(value);
    }
    cursor = page.next;
  } while (cursor);
  return assignments;
}

export async function sweepTrials(store: StateStore, now: number, call: Call) {
  const cutoff = now - 30 * 86_400_000;
  let cursor: string | undefined;
  do {
    const { items, next } = await store.scan<Assignment>({ collection: COLLECTION, limit: 256, ...(cursor ? { cursor } : {}) }, call);
    const expired = items.filter((row) => row.value.assignedAt < cutoff);
    if (expired.length) {
      await store.commit({
        preconditions: expired.map(({ key, version }) => ({ collection: COLLECTION, key, expectedVersion: version })),
        mutations: expired.map(({ key }) => ({ collection: COLLECTION, key, op: "delete" })),
      }, call);
    }
    cursor = next;
  } while (cursor);
}

export function summarizeAssignments(assignments: readonly Assignment[]): AdminAnalyticsView["evaluations"] {
  const groups = new Map<string, Assignment[]>();
  for (const item of assignments) {
    const key = digestStructured([item.dimension, item.candidateId, item.strategy]);
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  return [...groups.values()].map((items) => {
    const { dimension, candidateId, weight, strategy, chain: { requestedChain } } = items[0]!;
    return { dimension, candidateId, weight, strategy, requestedChain, assigned: items.length,
      admitted: items.filter((item) => item.admitted).length, sent: items.filter((item) => item.sent).length,
      completed: items.filter((item) => item.completed).length,
      comparable: items.filter((item) => item.completed && item.comparison).length,
      deferred: items.filter((item) => item.deferred && !item.completed).length,
      tierErrors: items.filter((item) => item.adjudication?.tierError).length,
      missed: items.reduce((sum, item) => sum + (item.comparison?.missed ?? 0), 0),
      extra: items.reduce((sum, item) => sum + (item.comparison?.extra ?? 0), 0),
      unresolved: items.reduce((sum, item) => sum + (item.comparison?.unresolved ?? 0), 0) };
  });
}

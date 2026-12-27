import { AUDIT_COVERAGE_VERSION, AUDIT_EXTRACTOR_VERSION, checkAuditCoverage, extractWikiAuditObligations } from "@aicr/plugin-knowledge-llm-wiki";
import { createSdkError, digestStructured, ErrorCode, SdkError, type Call, type WorkspaceId, type WorkspaceUid } from "@aicr/plugin-sdk";
import type { EvaluationArmSummary, EvaluationSampleCounts } from "@aicr/plugin-sdk/browser";
import type { Scorer } from "@aicr/plugin-sdk/contracts/evaluation";
import type { KnowledgeObligation } from "@aicr/plugin-sdk/contracts/knowledge";
import type { ModelProvider, ModelRequest } from "@aicr/plugin-sdk/contracts/model";
import type { RevisionSet, RevisionSource } from "@aicr/plugin-sdk/contracts/source";
import type { OutboxEntry, Queue, StateStore } from "@aicr/plugin-sdk/contracts/storage";
import { reportFindingId, routingResponseSchema, stagedFindingKey, groupedFindingKey, normalizedKnowledgeTextKey, projectSkillSelection, runSingleModelSpecialist, skillSelectionShadowArtifact, wikiUpdateComparisonArtifact,
  type KnowledgeRetrievalObservation, type ReviewKnowledgePlan, type ReviewKnowledgeComparison, type ReviewPipeline, type ReviewPipelineOptions,
  type ReviewRunRecord, type ReviewShadowCase, type SharedSkillSelection, type SkillSelectionEvaluationCase, type WikiUpdateComparison } from "@aicr/review";
import { backgroundModelJobWindow, evaluationFamilyGroup, redactSecrets, toUtcDateString, withLeaseHeartbeat, type TimelineStore } from "@aicr/runtime";

import { compareLabels, progress, type EvaluationSample } from "./chain-evaluation.js";
import { readEvaluationPatchKey, selectReviewAuditSource } from "./knowledge-audit.js";
import type { configureKnowledgeRead, KnowledgeComparison } from "./knowledge-read.js";
import { BACKGROUND_MODEL_DEFERRED } from "./budgeted-model.js";
import { auditSkillSelection, type SkillImprovementSignal } from "./skill-audit.js";
import type { configureSkillDrafts, SkillDraftJob } from "./skill-drafts.js";
import type { scoreWithHostedPlugins } from "../bootstrap/hosted-knowledge-scorer.js";

const TOPIC = "review.evaluate";
const RECEIPTS = "review_evaluation_receipt";
const UPDATE_OPPORTUNITIES = "knowledge_update_opportunity_receipt";
const DAILY_COUNTS = "review_evaluation_daily";
const DAILY_SKILL_SAMPLES = "review_evaluation_skill_samples";
const TTL_MS = 90_000;
const SHADOW_FINISH_WAIT_MS = 120_000;
const SHADOW_REVIEW_FINISHING = "errors.shadow_review_finishing";
const METRIC_VERSION = 1;

interface BaseJob {
  readonly runId: string;
  readonly workspaceUid: WorkspaceUid;
  readonly date: string;
}

interface RetrievalJob extends BaseJob {
  readonly kind: "knowledge_retrieval";
  readonly arms: readonly string[];
  readonly removedMembers?: readonly string[];
}

interface CommonAuditJob extends BaseJob {
  readonly kind: "knowledge_empty_audit" | "knowledge_agreement_audit";
  readonly comparisons: readonly KnowledgeComparison[];
}

interface UpdateStudyJob extends BaseJob {
  readonly kind: "knowledge_update_ablation";
}

interface UpdateStudyOutcome {
  readonly comparison: EvaluationArmSummary;
  readonly paired?: { readonly opportunityId: string; readonly arm: WikiUpdateComparison };
  readonly opportunities: readonly {
    readonly id: string;
    readonly retrieved: boolean;
    readonly eligible: boolean;
    readonly selected: boolean;
  }[];
}

interface SkillSelectionJob extends BaseJob {
  readonly kind: "skill_selection";
  readonly group: "routing" | "rules";
  readonly nodeIds: readonly string[];
  readonly revisions: RevisionSet;
  readonly audit?: "differences" | "differences_and_sampled_matches";
  readonly pairedReview?: true;
}

interface SkillAuditJob extends BaseJob {
  readonly kind: "skill_common_audit";
  readonly group: "different" | "same" | "both_empty";
}

interface SkillAuditPair {
  readonly nodeId: string;
  readonly rules: readonly string[];
  readonly routing: readonly string[];
}

interface SkillAuditOutcome {
  readonly results: readonly EvaluationArmSummary[];
  readonly signals?: readonly (SkillImprovementSignal & { readonly source: string })[];
  readonly verifiedSample?: { readonly revisions: RevisionSet; readonly checks: readonly string[] };
}

interface SpecialistShadowJob extends BaseJob {
  readonly kind: "specialist_shadow";
  readonly nodeId: string;
  readonly roleId: string;
  readonly reportCommittedAt: number;
}

interface FullComparisonJob extends BaseJob {
  readonly kind: "skill_full_review" | "knowledge_full_review" | "knowledge_update_review";
  readonly formalRunId: string;
  readonly arm: string;
  readonly startedAt: number;
  readonly unavailable?: "interactive" | "tool_policy" | "deadline";
}

interface RoutingJob extends BaseJob { readonly kind: "routing_shadow" }
type EvaluationJob = RoutingJob | RetrievalJob | CommonAuditJob | UpdateStudyJob | SkillSelectionJob | SkillAuditJob | SpecialistShadowJob | FullComparisonJob | SkillDraftJob;
const shadowCaseKey = (nodeId: string) => digestStructured(["specialist-shadow-input", nodeId]);
const evaluationKey = (job: EvaluationJob) => digestStructured([job.kind, job.runId,
  ...("nodeId" in job ? [job.nodeId] : "draftId" in job ? [job.draftId] : [])]);

interface RetrievalCase {
  readonly plan: ReviewKnowledgePlan;
  readonly revisions: RevisionSet;
  readonly query: string;
  readonly paths: readonly string[];
  readonly formal: KnowledgeRetrievalObservation;
  readonly modelBindingsRevision?: string;
}

type EvaluatedArm = EvaluationArmSummary & { readonly independentSample?: string; readonly registerCandidate?: string };
type Coverage = Awaited<ReturnType<typeof checkAuditCoverage>>;

const caseKey = (kind: EvaluationJob["kind"]) => `evaluation.case.${kind}`;
const skillCaseKey = (nodeId: string) => `${caseKey("skill_selection")}.${nodeId}`;
const dayKey = (workspace: string, date: string, kind: EvaluationArmSummary["kind"], arm: string) =>
  `${encodeURIComponent(workspace)}:${date}:${METRIC_VERSION}:${kind}:${encodeURIComponent(arm)}`;
const skillSamplesKey = (workspace: string, date: string) =>
  ({ collection: DAILY_SKILL_SAMPLES, key: `${encodeURIComponent(workspace)}:${date}` });
const emptySampleCounts: EvaluationSampleCounts = { reviews: 0, pinnedChanges: 0, verifiedChecks: 0 };

function pinnedChangeKey(revisions: RevisionSet) {
  const base = revisions.diffBaseRevision ?? revisions.baseRevision;
  return base && digestStructured([revisions.kind, revisions.repositoryId, revisions.viewDigest, base, revisions.headRevision]);
}

function knowledgeArm(plan: ReviewKnowledgePlan, candidate: ReviewKnowledgeComparison): string {
  if (candidate.mode === "before_wiki_update") return plan.primary;
  const baseline = plan.members.join("+");
  const alternative = candidate.mode === "none" ? "source" : candidate.mode === "member" ? candidate.member :
    candidate.mode === "without_member" ? plan.members.filter((id) => id !== candidate.member).join("+") : [...plan.members, candidate.member].join("+");
  return `${baseline} → ${alternative}`;
}

function fullComparisonKind(knowledge?: ReviewKnowledgeComparison): FullComparisonJob["kind"] {
  if (!knowledge) return "skill_full_review";
  return knowledge.mode === "before_wiki_update" ? "knowledge_update_review" : "knowledge_full_review";
}

function compare(
  kind: EvaluationArmSummary["kind"], arm: string, formalKeys: readonly string[],
  alternative: { readonly keys: readonly string[]; readonly elapsedMs: number; readonly unavailable: boolean },
): EvaluationArmSummary {
  if (alternative.unavailable) return { kind, arm, comparable: 0, unavailable: 1, baselineOnly: 0, candidateOnly: 0, shared: 0, elapsedMs: alternative.elapsedMs };
  const formal = new Set(formalKeys);
  const candidate = new Set(alternative.keys);
  const shared = [...formal].filter((key) => candidate.has(key)).length;
  return {
    kind, arm, comparable: 1, unavailable: 0, baselineOnly: formal.size - shared,
    candidateOnly: candidate.size - shared, shared, elapsedMs: alternative.elapsedMs,
  };
}

function add(prior: EvaluationArmSummary | undefined, result: EvaluationArmSummary): EvaluationArmSummary {
  if (!prior) return result;
  const reasons = { ...prior.unavailableReasons };
  for (const key of Object.keys(result.unavailableReasons ?? {}) as (keyof typeof reasons)[]) {
    reasons[key] = (reasons[key] ?? 0) + (result.unavailableReasons?.[key] ?? 0);
  }
  return {
    kind: result.kind, arm: result.arm, comparable: prior.comparable + result.comparable,
    unavailable: prior.unavailable + result.unavailable, baselineOnly: prior.baselineOnly + result.baselineOnly,
    candidateOnly: prior.candidateOnly + result.candidateOnly, shared: prior.shared + result.shared,
    elapsedMs: prior.elapsedMs + result.elapsedMs,
    ...(Object.keys(reasons).length ? { unavailableReasons: reasons } : {}),
    ...(result.kind === "knowledge_empty_audit" || result.kind === "knowledge_agreement_audit" ? {
      auditedObligations: (prior.auditedObligations ?? 0) + (result.auditedObligations ?? 0),
      ...((prior.packingChecks || result.packingChecks) ? {
        packingChecks: (prior.packingChecks ?? 0) + (result.packingChecks ?? 0),
        packingOmissions: (prior.packingOmissions ?? 0) + (result.packingOmissions ?? 0),
      } : {}),
      ...(result.removedMember ? { removedMember: true } : {}),
      ...(result.kind === "knowledge_agreement_audit" ? {
        missedByBoth: (prior.missedByBoth ?? 0) + (result.missedByBoth ?? 0),
        unresolvedObligations: (prior.unresolvedObligations ?? 0) + (result.unresolvedObligations ?? 0),
      } : {}),
    } : {}),
    ...(result.kind === "knowledge_update_ablation" ? {
      updateOpportunities: (prior.updateOpportunities ?? 0) + (result.updateOpportunities ?? 0),
      updatesRetrieved: (prior.updatesRetrieved ?? 0) + (result.updatesRetrieved ?? 0),
      updatesEligible: (prior.updatesEligible ?? 0) + (result.updatesEligible ?? 0),
    } : {}),
    ...(result.kind === "skill_common_audit" ? {
      auditedObligations: (prior.auditedObligations ?? 0) + (result.auditedObligations ?? 0),
      missedByBoth: (prior.missedByBoth ?? 0) + (result.missedByBoth ?? 0),
      unresolvedObligations: (prior.unresolvedObligations ?? 0) + (result.unresolvedObligations ?? 0),
      noGuidance: (prior.noGuidance ?? 0) + (result.noGuidance ?? 0),
      filteredGuidance: (prior.filteredGuidance ?? 0) + (result.filteredGuidance ?? 0),
    } : {}),
    ...(result.kind === "skill_improvement" ? {
      independentObservations: (prior.independentObservations ?? 0) + (result.independentObservations ?? 0),
    } : {}),
    ...(result.kind === "knowledge_external_score" ? {
      metricNumerator: (prior.metricNumerator ?? 0) + (result.metricNumerator ?? 0),
      metricDenominator: (prior.metricDenominator ?? 0) + (result.metricDenominator ?? 0),
      metricUnknown: (prior.metricUnknown ?? 0) + (result.metricUnknown ?? 0),
    } : {}),
  };
}

export function configureReviewEvaluation(input: {
  readonly stateStore: StateStore;
  readonly queue: Queue;
  readonly timeline: TimelineStore;
  readonly knowledge: Pick<ReturnType<typeof configureKnowledgeRead>, "assertAccess" | "observeEvaluation" | "assertEvaluationAccess" | "observeUpdate" |
    "canStudyPacking" | "observePackingCandidate" | "maybeStartValidatedCanary">;
  readonly skillSelection: NonNullable<ReviewPipelineOptions["skillSelection"]>;
  readonly routingModel: (run: ReviewRunRecord, binding: string, sample: EvaluationSample) => Pick<ModelProvider, "complete"> | undefined;
  readonly backgroundModel: (workspaceUid: WorkspaceUid, sample: EvaluationSample, beforeSend: (call: Call) => Promise<void>) => Pick<ModelProvider, "complete"> | undefined;
  readonly skillAuditModel: (run: ReviewRunRecord, assertInput: (call: Call) => Promise<void>) => {
    readonly model: Pick<ModelProvider, "complete">; authorize(call: Call): Promise<void>;
  } | undefined;
  readonly analyzeSkillAudit: (workspaceUid: WorkspaceUid) => boolean;
  readonly skillDrafts: Pick<ReturnType<typeof configureSkillDrafts>, "enabled" | "suggestionsEnabled" | "prepare" | "generate">;
  readonly source: RevisionSource;
  readonly readBody: (id: string) => Buffer | undefined;
  readonly specialistModel: (workspaceUid: WorkspaceUid, study: ReviewShadowCase, sample: EvaluationSample, run: ReviewRunRecord) => Pick<ModelProvider, "complete"> | undefined;
  readonly readComparisonRun: (runId: string, call: Call) => Promise<ReviewRunRecord | undefined>;
  readonly prepareKnowledgeUpdateComparison: ReviewPipeline["prepareKnowledgeUpdateComparison"];
  readonly prepareSharedSkillComparison: ReviewPipeline["prepareSharedSkillComparison"];
  readonly knowledgeAuditModel: (workspaceUid: WorkspaceUid, modelRef: string, revision: string | undefined,
    beforeSend: (call: Call) => void, sample?: EvaluationSample) => Pick<ModelProvider, "complete"> | undefined;
  readonly scoreKnowledge: (evidence: Parameters<Scorer["score"]>[0], call: Call) => ReturnType<typeof scoreWithHostedPlugins>;
  readonly now: () => number;
}) {
  function scheduleRouting(run: ReviewRunRecord): OutboxEntry {
    const payload: RoutingJob = { kind: "routing_shadow", runId: run.runId, workspaceUid: run.workspaceUid,
      date: toUtcDateString(run.report!.committedAt) };
    return { topic: TOPIC, key: evaluationKey(payload), priority: -30, dueAt: input.now(), payload };
  }

  async function runRouting(job: RoutingJob, call: Call) {
    const run = await input.readComparisonRun(job.runId, call);
    const study = await readCase<{ request: ModelRequest; binding: string }>(job.runId, "evaluation.routing", call);
    if (!run?.routing || !run.report || !study) return;
    const sample: EvaluationSample = { dimension: "review_routing", role: "routing", sampleId: job.runId, runId: job.runId,
      complexity: run.routing.complexity };
    const model = input.routingModel(run, study.binding, sample);
    if (!model) return;
    const reply = await model.complete(study.request, call);
    // A settled, malformed reply is replayed verbatim on takeover. Retrying
    // the job cannot repair it. Keep model and storage errors outside this catch.
    if (reply.finishReason === "length") return "truncated";
    let decoded: unknown;
    try {
      decoded = JSON.parse(reply.content);
    } catch (error) {
      if (error instanceof SyntaxError) return "invalid_response";
      throw error;
    }
    const result = routingResponseSchema.safeParse(decoded);
    if (!result.success) return "invalid_response";
    // The routing signal and the roles it selected share the same evidence.
    // Keep the prediction blinded until an authorized reviewer labels this run.
    await progress(input.stateStore, sample, { completed: true,
      prediction: { complexity: result.data.complexity, risks: result.data.risks } }, call);
  }

  const scheduleKnowledge: NonNullable<ReviewPipelineOptions["scheduleKnowledgeEvaluation"]> = async ({ run, query, paths, formal }, call) => {
    const plan = run.knowledgePlan;
    if (!plan || !run.report || (!plan.retrievalEvaluation && !formal.updateStudy)) return [];
    const kind = "knowledge_retrieval";
    await input.timeline.savePrivateArtifact(run.runId, caseKey(kind), JSON.stringify({
      plan, revisions: run.revisions, query, paths, formal,
      ...(run.modelBindingsRevision ? { modelBindingsRevision: run.modelBindingsRevision } : {}),
    } satisfies RetrievalCase), call);
    const base = { runId: run.runId, workspaceUid: run.workspaceUid, date: toUtcDateString(run.report.committedAt) };
    const jobs: EvaluationJob[] = [];
    if (plan.retrievalEvaluation) jobs.push({ ...base, kind, arms: plan.retrievalEvaluation.members,
      ...(plan.retrievalEvaluation.removeMembers?.length ? { removedMembers: plan.retrievalEvaluation.removeMembers } : {}),
    });
    if (formal.updateStudy) jobs.push({ ...base, kind: "knowledge_update_ablation" });
    return jobs.map((payload) => ({ key: evaluationKey(payload), topic: TOPIC, priority: -20, dueAt: input.now(), payload }));
  };

  async function readCase<T>(runId: string, key: string, call: Call): Promise<T | undefined> {
    try {
      const saved = await input.timeline.readPrivateArtifact(runId, key, call);
      return saved ? JSON.parse(saved) as T : undefined;
    } catch (error) {
      if (!(error instanceof SdkError && error.code === ErrorCode.Expired)) throw error;
      return undefined;
    }
  }

  async function runRetrieval(job: RetrievalJob, call: Call) {
    const evaluation = await readCase<RetrievalCase>(job.runId, caseKey(job.kind), call);
    const results: EvaluationArmSummary[] = [];
    const comparisons: KnowledgeComparison[] = [];
    for (const comparison of [
      ...job.arms.map((member) => ({ member, remove: false })),
      ...(job.removedMembers ?? []).map((member) => ({ member, remove: true })),
    ]) {
      let observation = { keys: [] as readonly string[], unavailable: true, elapsedMs: 0 };
      if (evaluation && !evaluation.formal.degraded.length) {
        try {
          observation = await input.knowledge.observeEvaluation(evaluation.plan, evaluation.revisions, evaluation.query, evaluation.paths, comparison, call);
        } catch (error) {
          call.signal.throwIfAborted();
          if (error instanceof SdkError && error.code === ErrorCode.LostLease) throw error;
        }
      }
      const result = compare(comparison.remove ? "knowledge_member_removal" : job.kind,
        comparison.member, evaluation?.formal.keys ?? [], observation);
      results.push(result);
      if (evaluation?.plan.retrievalEvaluation?.agreementAudit && result.comparable &&
          !result.baselineOnly && !result.candidateOnly) comparisons.push(comparison);
    }
    const followUp: CommonAuditJob = { runId: job.runId, workspaceUid: job.workspaceUid,
      date: job.date, kind: evaluation?.formal.keys.length ? "knowledge_agreement_audit" : "knowledge_empty_audit", comparisons };
    const outbox: OutboxEntry[] = comparisons.length ? [{
      key: evaluationKey(followUp), topic: TOPIC, priority: -30, dueAt: input.now(), payload: followUp,
    }] : [];
    return { results, outbox };
  }

  async function runUpdateStudy(job: UpdateStudyJob, call: Call): Promise<UpdateStudyOutcome> {
    const evaluation = await readCase<RetrievalCase>(job.runId, caseKey("knowledge_retrieval"), call);
    const study = evaluation?.formal.updateStudy;
    const selected = study?.selected;
    const spot = selected && study?.opportunities.find(({ entryId, eligible }) => eligible && entryId === selected.entryId);
    const paired = selected && spot ? { opportunityId: spot.id,
      arm: { mode: "before_wiki_update", entryId: selected.entryId, head: selected.head } satisfies WikiUpdateComparison } : undefined;
    let comparison: EvaluationArmSummary = {
      kind: job.kind, arm: "llm-wiki", comparable: 0, unavailable: study ? 0 : 1,
      baselineOnly: 0, candidateOnly: 0, shared: 0, elapsedMs: 0,
    };
    if (selected && paired && evaluation && !await input.stateStore.read({ collection: UPDATE_OPPORTUNITIES, key: paired.opportunityId }, call)) {
      let observation = { keys: [] as readonly string[], unavailable: true, elapsedMs: 0 };
      if (!evaluation.formal.degraded.length) {
        try {
          const artifact = wikiUpdateComparisonArtifact(paired.arm);
          const reused = await readCase<Awaited<ReturnType<NonNullable<ReviewPipelineOptions["knowledgeRead"]>["query"]>>>(job.runId, artifact, call);
          if (reused) {
            await input.knowledge.assertAccess(evaluation.plan, evaluation.revisions, call, paired.arm);
            observation = { keys: reused.hits.map(({ text }) => normalizedKnowledgeTextKey(text)), unavailable: false, elapsedMs: reused.elapsedMs };
          } else {
            const observed = await input.knowledge.observeUpdate(evaluation.plan, evaluation.revisions, evaluation.query, evaluation.paths, selected, call);
            if (observed.retrieval && !observed.unavailable) {
              // Retrieval statistics and the complete replay consume the same bounded evidence.
              await input.timeline.savePrivateArtifact(job.runId, artifact, JSON.stringify(observed.retrieval), call, { allowFinished: true });
            }
            observation = observed;
          }
        } catch (error) {
          call.signal.throwIfAborted();
          if (error instanceof SdkError && (error.code === ErrorCode.LostLease || error.code === ErrorCode.Conflict)) throw error;
        }
      }
      comparison = compare(job.kind, comparison.arm, evaluation.formal.keys, observation);
    }
    return {
      comparison,
      ...(paired ? { paired } : {}),
      opportunities: study?.opportunities.map(({ id, entryId, eligible }) => ({
        id, eligible, retrieved: study.retrievedEntryIds.includes(entryId), selected: study.selected?.entryId === entryId,
      })) ?? [],
    };
  }

  async function studyPacking(job: CommonAuditJob, evaluation: RetrievalCase, modelRef: string, unique: readonly KnowledgeObligation[], baseline: Coverage, coverageKey: string,
    packingOmissions: number, authorize: (call: Call) => void, call: Call): Promise<EvaluatedArm | undefined> {
    const { plan, revisions, query, paths } = evaluation;
    try {
      if (!unique.length || evaluation.formal.degraded.length || !input.knowledge.canStudyPacking(plan, revisions, call)) return undefined;
      const patch = await readEvaluationPatchKey(input.source, input.readBody, revisions, call);
      if (!patch) return undefined;
      const group = evaluationFamilyGroup(patch);
      if (group === "holdout" || (group === "optimize" && !packingOmissions)) return undefined;
      const policyVersion = plan.strategy?.policyVersion ?? 0;
      const candidateKey = digestStructured(["packing-candidate-fit-1", job.workspaceUid, plan.binding, plan.mode, plan.members,
        plan.packingStudyAuthorization, policyVersion, plan.strategy?.stable, modelRef, evaluation.modelBindingsRevision,
        AUDIT_EXTRACTOR_VERSION, AUDIT_COVERAGE_VERSION]);
      // Validation may start after the fixed strategy has produced an improvement in the optimization group.
      if (group === "validate" && !await input.stateStore.read({ collection: RECEIPTS, key: candidateKey }, call)) return undefined;
      const kind = group === "optimize" ? "knowledge_packing_trial" : "knowledge_packing_validation";
      const independentSample = digestStructured([kind, candidateKey, patch]);
      if (await input.stateStore.read({ collection: RECEIPTS, key: independentSample }, call)) return undefined;
      // Compare the same independently sourced checks at the same knowledge versions and limits.
      const candidate = await input.knowledge.observePackingCandidate(plan, revisions, query, paths, call);
      if (!candidate || candidate.hits.some((text) => redactSecrets(text).classes.length)) return undefined;
      const known = new Set(baseline.judgments.filter(({ state }) => state !== "unresolved").map(({ id }) => id));
      const obligations = unique.filter(({ id }) => known.has(id));
      if (!obligations.length) return undefined;
      const authorizeTrial = (scope: Call) => {
        authorize(scope);
        if (!input.knowledge.canStudyPacking(plan, revisions, scope)) {
          throw createSdkError(ErrorCode.Denied, "errors.knowledge_packing_trial_unavailable");
        }
      };
      const model = input.knowledgeAuditModel(job.workspaceUid, modelRef, evaluation.modelBindingsRevision, authorizeTrial);
      if (!model) return undefined;
      const key = "evaluation.packing-trial." + digestStructured([coverageKey, independentSample, candidate.hits]);
      authorizeTrial(call);
      const saved = await readCase<Coverage>(job.runId, key, call);
      const result = saved ?? await checkAuditCoverage({ model, modelRef, obligations, evidence: candidate.hits },
        { ...call, operationId: `${call.operationId}:packing-trial` });
      authorizeTrial(call);
      if (!saved) await input.timeline.savePrivateArtifact(job.runId, key, JSON.stringify(result), call, { allowFinished: true });
      const keys = (coverage: Coverage) => coverage.judgments.filter(({ state }) => state === "covered").map(({ id }) => id);
      const arm = [String(policyVersion), modelRef, candidateKey.slice(0, 12)].join(" / ");
      const outcome = compare(kind, arm, keys(baseline), {
        keys: keys(result), elapsedMs: candidate.elapsedMs, unavailable: result.unresolved > 0,
      });
      if (group === "validate" && outcome.comparable && outcome.candidateOnly > 0 && outcome.baselineOnly === 0) {
        // Automatically start authorized canary (10% default) without extra manual approval (T72-T75).
        await input.knowledge.maybeStartValidatedCanary(plan, revisions, { packing: "fit" }, outcome.candidateOnly, call).catch(() => {});
      }
      return { ...outcome, independentSample,
        ...(group === "optimize" && outcome.comparable && outcome.candidateOnly > 0 && outcome.baselineOnly === 0
          ? { registerCandidate: candidateKey } : {}) };
    } catch (error) {
      call.signal.throwIfAborted();
      if (error instanceof SdkError && (error.code === ErrorCode.LostLease || error.code === ErrorCode.Conflict)) throw error;
      return undefined;
    }
  }

  async function runCommonAudit(job: CommonAuditJob, call: Call): Promise<readonly EvaluatedArm[]> {
    const started = input.now();
    const empty = job.kind === "knowledge_empty_audit";
    const summarize = (counts?: { readonly covered: number; readonly missed: number; readonly unresolved: number },
      packing?: { readonly packingChecks: number; readonly packingOmissions: number }): EvaluationArmSummary[] =>
      job.comparisons.map(({ member, remove }) => ({
      kind: job.kind, arm: member, ...(remove ? { removedMember: true } : {}),
      comparable: counts === undefined ? 0 : 1, unavailable: counts === undefined ? 1 : 0,
      baselineOnly: 0, candidateOnly: 0, shared: counts?.covered ?? 0, elapsedMs: input.now() - started,
      auditedObligations: counts ? counts.covered + counts.missed + counts.unresolved : 0,
      ...packing,
      ...(!empty ? { missedByBoth: counts?.missed ?? 0, unresolvedObligations: counts?.unresolved ?? 0 } : {}),
    }));
    const evaluation = await readCase<RetrievalCase>(job.runId, caseKey("knowledge_retrieval"), call);
    const audit = evaluation?.plan.retrievalEvaluation?.agreementAudit;
    const snapshot = evaluation?.plan.snapshots[evaluation.plan.primary];
    if (!evaluation || !audit || !snapshot) return summarize();
    const { plan, revisions } = evaluation;
    // Evaluate facts available at review time. A change can introduce a new
    // fact that neither knowledge base could have supplied from trusted code.
    const auditRevision = revisions.baseRevision;
    if (!auditRevision || auditRevision.startsWith("@=")) return summarize();
    const evidenceTexts = evaluation.formal.auditEvidence;
    if (!empty && (!evidenceTexts?.length || evidenceTexts.some((text) => redactSecrets(text).classes.length))) return summarize();
    const authorize = (scope: Call) => {
      for (const comparison of job.comparisons) input.knowledge.assertEvaluationAccess(plan, revisions, comparison, scope);
    };
    try {
      authorize(call);
      const model = input.knowledgeAuditModel(job.workspaceUid, audit.modelRef, evaluation.modelBindingsRevision, authorize);
      if (!model) return summarize();
      const evidence = await selectReviewAuditSource({ source: input.source, readBody: input.readBody,
        revisions, paths: evaluation.paths, scope: snapshot.scope }, call);
      if (!evidence) return summarize();
      const checkpoint = `evaluation.audit-obligations.${digestStructured([evaluationKey(job), plan.binding, auditRevision,
        evidence.source.path, evidence.source.digest, audit.modelRef, evaluation.modelBindingsRevision ?? null, AUDIT_EXTRACTOR_VERSION])}`;
      let unique = await readCase<readonly KnowledgeObligation[]>(job.runId, checkpoint, call);
      if (!unique) {
        const obligations = await extractWikiAuditObligations({ model, modelRef: audit.modelRef, source: evidence.source, text: evidence.text }, call);
        unique = [...new Map(obligations.map((item) => [normalizedKnowledgeTextKey(item.expectedFact ?? ""), item])).values()];
        const verified = JSON.stringify(unique);
        authorize(call);
        if (redactSecrets(verified).classes.length || !await readCase<RetrievalCase>(job.runId, caseKey("knowledge_retrieval"), call)) return summarize();
        // The coverage stage can wait for budget or a new lease. Its worker
        // resumes with the already verified facts for this exact source.
        if ((!empty || evaluation.formal.auditOmittedEvidence?.length) && unique.length) {
          await input.timeline.savePrivateArtifact(job.runId, checkpoint, verified, call, { allowFinished: true });
        }
      }
      const coverageKey = "evaluation.audit-coverage." + digestStructured([checkpoint, AUDIT_COVERAGE_VERSION, evidenceTexts ?? []]);
      let counts: Coverage;
      if (empty) counts = { covered: 0, missed: unique.length, unresolved: 0, judgments: unique.map(({ id }) => ({ id, state: "missed" })) };
      else {
        const recorded = await readCase<typeof counts>(job.runId, coverageKey, call);
        counts = recorded ?? await checkAuditCoverage({ model, modelRef: audit.modelRef, obligations: unique, evidence: evidenceTexts! }, call);
        authorize(call);
        if (!recorded && unique.length) {
          // The coverage model has settled. A replacement worker can invoke the scorer from this result.
          await input.timeline.savePrivateArtifact(job.runId, coverageKey, JSON.stringify(counts), call, { allowFinished: true });
        }
      }
      if (!empty && unique.length) {
        const sample: EvaluationSample = { dimension: "knowledge_audit", sampleId: coverageKey, runId: job.runId, role: "audit" };
        const shadow = input.knowledgeAuditModel(job.workspaceUid, audit.modelRef, evaluation.modelBindingsRevision, authorize, sample);
        if (shadow) {
          const judged = await checkAuditCoverage({ model: shadow, modelRef: audit.modelRef, obligations: unique, evidence: evidenceTexts! }, call);
          const expected = counts.judgments.filter((item) => item.state !== "unresolved");
          const actual = judged.judgments.filter((item) => expected.some((label) => label.id === item.id) && item.state !== "unresolved");
          const comparison = compareLabels(expected.filter((item) => actual.some((row) => row.id === item.id)).map((row) => row.id + row.state),
            actual.map((row) => row.id + row.state), unique.length - actual.length);
          await progress(input.stateStore, sample, { completed: true, ...(actual.length ? { comparison } : {}) }, call);
        }
      }
      const omitted = evaluation.formal.auditOmittedEvidence;
      const missedIds = new Set(counts.judgments.filter(({ state }) => state === "missed").map(({ id }) => id));
      let packing: { packingChecks: number; packingOmissions: number } | undefined;
      if (missedIds.size && omitted?.length && !omitted.some((text) => redactSecrets(text).classes.length)) {
        const obligations = unique.filter(({ id }) => missedIds.has(id));
        const key = "evaluation.audit-packing." + digestStructured([coverageKey, [...missedIds], omitted]);
        authorize(call);
        try {
          const saved = await readCase<typeof counts>(job.runId, key, call);
          const checked = saved ?? await checkAuditCoverage({ model, modelRef: audit.modelRef, obligations, evidence: omitted },
            { ...call, operationId: `${call.operationId}:audit-packing` });
          authorize(call);
          if (!saved) await input.timeline.savePrivateArtifact(job.runId, key, JSON.stringify(checked), call, { allowFinished: true });
          packing = { packingChecks: checked.judgments.length, packingOmissions: checked.covered };
        } catch (error) {
          call.signal.throwIfAborted();
          if (error instanceof SdkError && (error.code === ErrorCode.LostLease || error.code === ErrorCode.Conflict)) throw error;
          // The independent coverage verdict remains valid if this optional check cannot run.
        }
      }
      authorize(call);
      if (!await readCase<RetrievalCase>(job.runId, caseKey("knowledge_retrieval"), call)) return summarize();
      const results: EvaluatedArm[] = summarize(counts, packing);
      const candidate = await studyPacking(job, evaluation, audit.modelRef, unique, counts, coverageKey, packing?.packingOmissions ?? 0, authorize, call);
      if (candidate) results.push(candidate);
      if (!unique.length) return results;
      const caseId = digestStructured([evaluationKey(job), "knowledge-coverage"]);
      const states = new Map(counts.judgments.map(({ id, state }) => [id, state]));
      const observations = unique.map(({ id }, index) => ({ id: "check-" + (index + 1), state: states.get(id) ?? "unresolved" }));
      await input.stateStore.commit({ preconditions: [], mutations: [] }, call);
      const scores = await input.scoreKnowledge({
        trial: { trialId: caseId, caseId, changeId: caseId, arm: empty ? "empty" : "agreement",
          status: "completed", usageRefs: [], durationMs: input.now() - started, data: { observations } },
        labels: { caseId, checklistIds: observations.map(({ id }) => id), confirmedDefectIds: [] },
      }, call);
      if (!scores.length) return results;
      authorize(call);
      if (!await readCase<RetrievalCase>(job.runId, caseKey("knowledge_retrieval"), call)) return summarize();
      for (const { pluginId, pluginVersion, metrics } of scores) {
        for (const { key, version, unit, numerator, denominator, unknownCount } of metrics.points) {
          const usable = metrics.comparable && (unit !== "ratio" || denominator > 0);
          results.push({
            kind: "knowledge_external_score", arm: [pluginId, pluginVersion, metrics.scorerId, metrics.metricVersion, key, version, unit].join(" / "),
            comparable: usable ? 1 : 0, unavailable: usable ? 0 : 1, elapsedMs: 0, baselineOnly: 0, candidateOnly: 0, shared: 0,
            metricNumerator: usable ? numerator : 0, metricDenominator: usable ? denominator : 0, metricUnknown: unknownCount ?? 0,
          });
        }
      }
      return results;
    } catch (error) {
      call.signal.throwIfAborted();
      if (error instanceof SdkError && (error.code === ErrorCode.LostLease || error.code === ErrorCode.Conflict ||
          error.messageKey === BACKGROUND_MODEL_DEFERRED)) throw error;
      return summarize();
    }
  }

  const skills: NonNullable<ReviewPipelineOptions["skillEvaluation"]> = {
    collectSuggestionEvidence: input.skillDrafts.suggestionsEnabled,
    capture: (runId, nodeId, study, call) => input.timeline.savePrivateArtifact(runId, skillCaseKey(nodeId), JSON.stringify(study), call),
    schedule(run, group, nodeIds, { auditAgreed, pairedReview }) {
      if (!run.report || !nodeIds.length) return [];
      const kind = "skill_selection";
      return [{
        key: digestStructured([kind, run.runId]), topic: TOPIC, priority: -20, dueAt: input.now(),
        payload: {
          kind, group, nodeIds, runId: run.runId, workspaceUid: run.workspaceUid, revisions: run.revisions,
          ...(pairedReview ? { pairedReview: true } : {}),
          ...(run.skillAuditModel ? { audit: auditAgreed ? "differences_and_sampled_matches" : "differences" } : {}),
          date: toUtcDateString(run.report.committedAt),
        } satisfies SkillSelectionJob,
      }];
    },
  };

  const scheduleSpecialistShadows: NonNullable<ReviewPipelineOptions["scheduleSpecialistShadows"]> = async (run, studies, call) => {
    if (!run.report) return [];
    const date = toUtcDateString(run.report.committedAt);
    const jobs = [];
    for (const study of studies) {
      await input.timeline.savePrivateArtifact(run.runId, shadowCaseKey(study.nodeId), JSON.stringify(study), call);
      const job: SpecialistShadowJob = { kind: "specialist_shadow", date, runId: run.runId,
        workspaceUid: run.workspaceUid, nodeId: study.nodeId, roleId: study.roleId, reportCommittedAt: run.report.committedAt };
      jobs.push({ key: evaluationKey(job), topic: TOPIC, priority: -30, dueAt: input.now(), payload: job });
    }
    return jobs;
  };

  function scheduleComparisonResult(run: ReviewRunRecord): OutboxEntry {
    const { formalRunId, skillGroup, knowledge, formalCommittedAt } = run.comparison!;
    const payload: FullComparisonJob = { kind: fullComparisonKind(knowledge), runId: run.runId,
      workspaceUid: run.workspaceUid, formalRunId, arm: knowledge ? knowledgeArm(run.knowledgePlan!, knowledge) : skillGroup,
      startedAt: run.comparisonStartedAt ?? run.createdAt, date: toUtcDateString(formalCommittedAt ?? run.createdAt) };
    return { topic: TOPIC, key: evaluationKey(payload), priority: -25, dueAt: input.now(), payload };
  }

  const scheduleUnavailableComparison: NonNullable<ReviewPipelineOptions["scheduleUnavailableComparison"]> = (run, formal, unavailable, knowledge) => {
    const payload: FullComparisonJob = { kind: fullComparisonKind(knowledge), runId: run.runId, workspaceUid: run.workspaceUid,
      formalRunId: run.runId, arm: knowledge ? knowledgeArm(run.knowledgePlan!, knowledge) : formal === "rules" ? "routing" : "rules", startedAt: input.now(),
      date: toUtcDateString(run.report?.committedAt ?? input.now()), unavailable };
    return { topic: TOPIC, key: evaluationKey(payload), priority: -25, dueAt: input.now(), payload };
  };

  async function compareReports(job: FullComparisonJob, call: Call) {
    if (job.unavailable) return [{ ...compare(job.kind, job.arm, [], { keys: [], elapsedMs: 0, unavailable: true }),
      unavailableReasons: { [job.unavailable]: 1 } }];
    const [main, checked] = await Promise.all([input.readComparisonRun(job.formalRunId, call), input.readComparisonRun(job.runId, call)]);
    const formal = main?.report;
    const alternative = checked?.report;
    const keys = (report: ReviewRunRecord["report"]) => report?.findings.map((finding) => groupedFindingKey(report.revision, finding)) ?? [];
    const error = checked?.errorCode;
    const reason: keyof NonNullable<EvaluationArmSummary["unavailableReasons"]> | undefined =
      error?.includes(BACKGROUND_MODEL_DEFERRED) ? "budget" :
      error?.includes("errors.review_comparison_selector_unavailable") ? "selector_unavailable" :
      error?.includes("errors.review_comparison_knowledge_unavailable") ? "knowledge_unavailable" :
      error?.includes("errors.review_total_deadline_exceeded") ? "deadline" :
      !formal || !alternative || formal.uncoveredNodes?.length || alternative.uncoveredNodes?.length ? "incomplete" :
      formal.revision !== alternative.revision || main?.resourceSnapshotId !== checked?.resourceSnapshotId ||
        checked?.comparison?.formalRunId !== job.formalRunId ||
        (job.kind !== "skill_full_review" && (!checked.comparison.knowledge ||
          digestStructured(main?.knowledgePlan ?? null) !== digestStructured(checked.knowledgePlan ?? null))) ? "version_changed" : undefined;
    return [{ ...compare(job.kind, job.arm, keys(formal), { keys: keys(alternative), unavailable: reason !== undefined,
      elapsedMs: Math.max(0, (alternative?.committedAt ?? checked?.updatedAt ?? job.startedAt) - job.startedAt) }),
      ...(reason ? { unavailableReasons: { [reason]: 1 } } : {}) }];
  }

  async function runSpecialistShadow(job: SpecialistShadowJob, call: Call) {
    const started = input.now();
    const study = await readCase<ReviewShadowCase>(job.runId, shadowCaseKey(job.nodeId), call);
    const run = await input.readComparisonRun(job.runId, call);
    const sample: EvaluationSample = { dimension: "specialists", sampleId: job.runId + ":" + job.nodeId,
      role: job.roleId, runId: job.runId, complexity: run?.routing?.complexity };
    const model = study && run ? input.specialistModel(job.workspaceUid, study, sample, run) : undefined;
    const observation = { keys: [] as readonly string[], unavailable: true, elapsedMs: 0 };
    const findingId = ({ file, line, title }: ReviewShadowCase["formalFindings"][number]) =>
      digestStructured([file, line, title.trim().toLowerCase()]);
    if (!study || !model) return [compare(job.kind, job.roleId, [], observation)];
    const timeline = await input.timeline.readTimeline({
      runId: job.runId, workspaceUid: job.workspaceUid, actor: "shadow-worker", afterSeq: Number.MAX_SAFE_INTEGER, limit: 1, continuation: true,
    }, call);
    if (!timeline.finished) throw createSdkError(ErrorCode.Conflict, SHADOW_REVIEW_FINISHING);
    let seq = 0;
    const emit = async (type: string, details: object) => {
      const localSeq = ++seq;
      for (let retry = 0; ; retry++) {
        try {
          await input.timeline.appendEvent({
            runId: job.runId, workspaceUid: job.workspaceUid,
            producerId: `shadow-${job.nodeId}-${call.fence}`, localSeq, nodeId: job.nodeId,
            executionId: job.runId, attemptId: `shadow-${call.fence}`, type, content: JSON.stringify(details),
          }, call);
          return;
        } catch (error) {
          if (retry >= 7 || !(error instanceof SdkError && error.code === ErrorCode.Conflict)) throw error;
        }
      }
    };
    const resultCheckpointKey = digestStructured(["shadow-result", job.nodeId]);
    const savedResult = await readCase<{ readonly keys: readonly string[]; readonly unavailable: boolean; readonly elapsedMs: number }>(
      job.runId, resultCheckpointKey, call,
    );
    if (savedResult) {
      return [compare(job.kind, job.roleId, study.formalFindings.map(findingId), savedResult)];
    }
    const base = study.revisions.diffBaseRevision ?? study.revisions.baseRevision;
    try {
      const result = await runSingleModelSpecialist({
        roleId: job.roleId, modelRef: study.modelRef, systemPrompt: study.systemPrompt, knowledge: study.knowledge,
        revision: study.revisions.headRevision, changedFiles: new Set(study.changedPaths), incompleteChanges: study.incompleteChanges,
        context: study.context, limits: { currency: "USD" }, model, emit,
        readDiff: async (maxBytes) => {
          const ref = await input.source.diff({
            repo: study.revisions.repositoryId, ...(study.revisions.repositoryPath ? { repositoryPath: study.revisions.repositoryPath } : {}),
            ...(base ? { base } : {}), head: study.revisions.headRevision, limit: { currency: "USD", maxBytes },
          }, call);
          const bytes = input.readBody(ref.id);
          if (!bytes) throw createSdkError(ErrorCode.NotFound, "errors.specialist_diff_missing");
          return bytes;
        },
      }, call);
      observation.keys = result.findings.map(findingId);
      observation.unavailable = result.incomplete;
      if (!result.incomplete) {
        const report = run?.report;
        const assigned = report?.findingIds && new Map(report.findings.map((finding, index) =>
          [stagedFindingKey(finding), reportFindingId(report, index)]));
        await progress(input.stateStore, sample, { completed: true, findingIds: result.findings.map((finding, index) =>
          assigned?.get(stagedFindingKey(finding)) ?? reportFindingId(result, index)) }, call);
      }
      await emit("specialist.shadow_completed", { findingCount: result.findings.length, incomplete: result.incomplete });
    } catch (error) {
      call.signal.throwIfAborted();
      if (error instanceof SdkError && (error.messageKey === BACKGROUND_MODEL_DEFERRED ||
          error.code === ErrorCode.LostLease || error.code === ErrorCode.Conflict || error.code === ErrorCode.Expired)) throw error;
      await emit("specialist.shadow_unavailable", { reason: error instanceof SdkError ? error.messageKey : "errors.review_evaluation_failed" });
    }
    observation.elapsedMs = Math.max(0, input.now() - started);
    // Persist the evaluated shadow observation before committing receipts so a crash takeover never re-calls the model.
    // Shadow specialists run after the formal timeline finishes, so the checkpoint must opt into allowFinished.
    await input.timeline.savePrivateArtifact(job.runId, resultCheckpointKey, JSON.stringify(observation), call, { allowFinished: true });
    return [compare(job.kind, job.roleId, study.formalFindings.map(findingId), observation)];
  }

  async function runSkillSelection(job: SkillSelectionJob, call: Call) {
    const arm = job.group === "routing" ? "rules" : "routing";
    let tally: EvaluationArmSummary | undefined;
    const pairs: SkillAuditPair[] = [];
    for (const nodeId of job.nodeIds) {
      const study = await readCase<SkillSelectionEvaluationCase>(job.runId, skillCaseKey(nodeId), call);
      const started = input.now();
      let keys = arm === "rules" ? study?.ruleAlternative : undefined;
      if (arm === "routing" && study?.eligibleCount === 0) keys = projectSkillSelection(study.projection, []);
      const sample: EvaluationSample = { dimension: "skills", runId: job.runId, sampleId: job.runId + ":" + nodeId,
        role: study?.role ?? nodeId };
      let disclosure: string | undefined;
      const model = arm === "routing" && study?.routingFingerprint ? input.backgroundModel(job.workspaceUid, sample, async (current) => {
        if (!disclosure) throw createSdkError(ErrorCode.Denied, "errors.skill_workspace_denied");
        await input.skillSelection.assertAccess(disclosure, current);
      }) : undefined;
      if (model && study?.routingFingerprint) {
        try {
          const artifact = skillSelectionShadowArtifact(nodeId);
          const saved = job.pairedReview ? await readCase<SharedSkillSelection>(job.runId, artifact, call) : undefined;
          if (saved) {
            if (saved.role !== study.role || saved.fingerprint !== study.routingFingerprint) {
              throw createSdkError(ErrorCode.Denied, "errors.review_comparison_selector_unavailable");
            }
            await input.skillSelection.assertAccess(saved.scope, call);
            keys = projectSkillSelection(study.projection, saved.aliases);
          } else {
            const selection = await input.skillSelection.select({
              run: job, role: study.role, paths: study.paths, candidates: study.candidates, expectedFingerprint: study.routingFingerprint,
              ...(study.resourceSnapshotId ? { resourceSnapshotId: study.resourceSnapshotId } : {}),
              send: async (request, scope) => {
                disclosure = scope;
                await input.skillSelection.assertAccess(scope, call);
                return model.complete(request, call);
              },
            }, { ...call, operationId: `${call.operationId}:skill-shadow:${nodeId}` });
            if (selection.scope) {
              await input.skillSelection.assertAccess(selection.scope, call);
              keys = projectSkillSelection(study.projection, selection.aliases);
              if (job.pairedReview && keys) await input.timeline.savePrivateArtifact(job.runId, artifact, JSON.stringify({
                role: study.role, fingerprint: study.routingFingerprint, aliases: selection.aliases, scope: selection.scope,
              } satisfies SharedSkillSelection), call, { allowFinished: true });
            }
          }
        } catch (error) {
          call.signal.throwIfAborted();
          if (error instanceof SdkError && (error.code === ErrorCode.LostLease || error.code === ErrorCode.Conflict ||
              error.messageKey === BACKGROUND_MODEL_DEFERRED)) throw error;
        }
        if (keys) await progress(input.stateStore, sample, { completed: true }, call);
      }
      tally = add(tally, compare(job.kind, arm, study?.active ?? [], {
        keys: keys ?? [], unavailable: keys === undefined, elapsedMs: input.now() - started,
      }));
      if (job.audit && keys && study?.auditCatalog) pairs.push({
        nodeId, rules: job.group === "rules" ? study.active : keys, routing: job.group === "routing" ? study.active : keys,
      });
    }
    const results = tally ? [tally] : [];
    const different = Boolean(tally?.baselineOnly || tally?.candidateOnly);
    const complete = pairs.length === job.nodeIds.length;
    if (job.audit && (different || (complete && job.audit === "differences_and_sampled_matches"))) {
      const payload: SkillAuditJob = { kind: "skill_common_audit", date: job.date, runId: job.runId, workspaceUid: job.workspaceUid,
        group: different ? "different" : pairs.every(({ rules }) => !rules.length) ? "both_empty" : "same" };
      await input.timeline.savePrivateArtifact(job.runId, caseKey(payload.kind), JSON.stringify(complete ? pairs : []), call, { allowFinished: true });
      return { results, outbox: [{ topic: TOPIC, key: evaluationKey(payload), dueAt: input.now(), priority: -30, payload }] };
    }
    return { results, outbox: [] };
  }

  async function runSkillAudit(job: SkillAuditJob, call: Call): Promise<SkillAuditOutcome> {
    const started = input.now();
    const unavailable = (): SkillAuditOutcome => ({ results: [{
      ...compare(job.kind, job.group, [], { keys: [], unavailable: true, elapsedMs: input.now() - started }),
      auditedObligations: 0, missedByBoth: 0, unresolvedObligations: 0, noGuidance: 0, filteredGuidance: 0,
    }] });
    const key = caseKey(job.kind);
    const [run, pairs] = await Promise.all([input.readComparisonRun(job.runId, call), readCase<readonly SkillAuditPair[]>(job.runId, key, call)]);
    if (!run?.skillAuditModel || !pairs?.length) return unavailable();
    const binding = input.skillAuditModel(run, async (scope) => {
      if (!await readCase(job.runId, key, scope)) throw createSdkError(ErrorCode.Expired, "errors.content_expired");
    });
    if (!binding) return unavailable();
    try {
      const cases = [];
      for (const pair of pairs) {
        const study = await readCase<SkillSelectionEvaluationCase>(job.runId, skillCaseKey(pair.nodeId), call);
        if (!study) return unavailable();
        cases.push({ ...pair, study });
      }
      const audit = await auditSkillSelection({
        run, cases, model: binding.model, modelRef: run.skillAuditModel, timeline: input.timeline,
        source: input.source, readBody: input.readBody, authorize: () => binding.authorize(call),
        collectDraftProofs: input.skillDrafts.enabled(job.workspaceUid),
        collectSuggestionProofs: input.skillDrafts.suggestionsEnabled(job.workspaceUid),
      }, call);
      if (!audit) return unavailable();
      for (const { nodeId, study, routing } of cases) {
        const applicable = audit.labels.filter((group) => group.some((set) => set.every((id) =>
          study.auditCatalog?.candidates.some((item) => item.id === id))));
        if (!applicable.length) continue;
        const missed = applicable.filter((group) => !group.some((set) => set.every((id) => routing.includes(id)))).length;
        const extra = routing.filter((id) => !applicable.some((group) => group.some((set) => set.includes(id)))).length;
        await progress(input.stateStore, { dimension: "skills", role: study.role, sampleId: job.runId + ":" + nodeId },
          { comparison: { missed, extra, agreed: !missed && !extra, unresolved: audit.counts.unresolvedObligations } }, call);
      }
      const source = digestStructured([run.revisions.viewDigest, run.revisions.repositoryId, run.revisions.baseRevision,
        run.revisions.diffBaseRevision, run.revisions.headRevision, run.knowledgePlan?.binding]);
      return {
        results: [{ kind: job.kind, arm: job.group, comparable: 1, unavailable: 0, elapsedMs: input.now() - started, ...audit.counts }],
        ...(audit.verifiedChecks.length ? { verifiedSample: { revisions: run.revisions, checks: audit.verifiedChecks } } : {}),
        ...(input.analyzeSkillAudit(job.workspaceUid) && audit.signals.length
          ? { signals: audit.signals.map((signal) => ({ ...signal, source })) } : {}),
      };
    } catch (error) {
      call.signal.throwIfAborted();
      if (error instanceof SdkError && (error.code === ErrorCode.LostLease || error.code === ErrorCode.Conflict ||
          error.messageKey === BACKGROUND_MODEL_DEFERRED)) throw error;
      return unavailable();
    }
  }

  async function commit(job: EvaluationJob, results: readonly EvaluatedArm[], call: Call,
    extra: { readonly outbox?: readonly OutboxEntry[]; readonly study?: UpdateStudyOutcome;
      readonly unavailableReason?: string;
      readonly signals?: SkillAuditOutcome["signals"]; readonly verifiedSample?: SkillAuditOutcome["verifiedSample"] } = {}) {
    const receipt = { collection: RECEIPTS, key: evaluationKey(job) };
    const { outbox = [], study, signals = [], verifiedSample } = extra;
    for (let attempt = 0; ; attempt++) {
      if (await input.stateStore.read(receipt, call)) return;
      const revisions = job.kind === "skill_selection" ? job.revisions : verifiedSample?.revisions;
      const change = revisions && pinnedChangeKey(revisions);
      const changeReceipt = job.kind === "skill_selection" && change
        ? { collection: RECEIPTS, key: digestStructured(["skill-change", job.workspaceUid, job.date, change]) } : undefined;
      const labelReceipts = change ? [...new Set(verifiedSample?.checks)].map((id) =>
        ({ collection: RECEIPTS, key: digestStructured(["skill-check", job.workspaceUid, job.date, change, id]) })) : [];
      const newChange = changeReceipt && !await input.stateStore.read(changeReceipt, call) ? changeReceipt : undefined;
      const newLabels = (await Promise.all(labelReceipts.map(async (key) => !await input.stateStore.read(key, call) ? key : undefined)))
        .filter((key) => key !== undefined);
      const samplesKey = skillSamplesKey(job.workspaceUid, job.date);
      const recordSamples = job.kind === "skill_selection" || newLabels.length > 0;
      const sampleRow = recordSamples ? await input.stateStore.read<EvaluationSampleCounts>(samplesKey, call) : undefined;
      const samples = sampleRow?.value ?? emptySampleCounts;
      const opportunities = [];
      for (const opportunity of study?.opportunities ?? []) {
        const key = { collection: UPDATE_OPPORTUNITIES, key: opportunity.id };
        if (!await input.stateStore.read(key, call)) opportunities.push({ ...opportunity, key });
      }
      const studyTallies = study ? [{
        ...study.comparison,
        // Concurrent or newly submitted reviews of the same revision must not
        // count the same update twice, even when they have different run IDs.
        ...(study.opportunities.some(({ selected }) => selected) && !opportunities.some(({ selected }) => selected) ?
          { comparable: 0, unavailable: 0, baselineOnly: 0, candidateOnly: 0, shared: 0, elapsedMs: 0 } : {}),
        updateOpportunities: opportunities.length, updatesRetrieved: opportunities.filter(({ retrieved }) => retrieved).length,
        updatesEligible: opportunities.filter(({ eligible }) => eligible).length,
      }] : [];
      const signalReceipts = new Set<string>();
      const signalTallies = new Map<SkillImprovementSignal["stage"], number>();
      if (signals.length && input.analyzeSkillAudit(job.workspaceUid)) {
        for (const { source, stage, seed } of signals) {
          const key = digestStructured(["skill_improvement", job.workspaceUid, source, stage, seed]);
          if (signalReceipts.has(key) || await input.stateStore.read({ collection: RECEIPTS, key }, call)) continue;
          signalReceipts.add(key);
          signalTallies.set(stage, (signalTallies.get(stage) ?? 0) + 1);
        }
      }
      const improvement: EvaluationArmSummary[] = [...signalTallies].map(([arm, independentObservations]) => ({
        kind: "skill_improvement", arm, independentObservations, comparable: 0, unavailable: 0, baselineOnly: 0, candidateOnly: 0, shared: 0, elapsedMs: 0,
      }));
      const independentReceipts = new Set<string>();
      const outcomes: EvaluationArmSummary[] = [];
      for (const { independentSample, registerCandidate, ...result } of results) {
        if (independentSample) {
          if (independentReceipts.has(independentSample) ||
              await input.stateStore.read({ collection: RECEIPTS, key: independentSample }, call)) continue;
          independentReceipts.add(independentSample);
        }
        if (registerCandidate && !independentReceipts.has(registerCandidate) &&
            !await input.stateStore.read({ collection: RECEIPTS, key: registerCandidate }, call)) independentReceipts.add(registerCandidate);
        outcomes.push(result);
      }
      const tallies = await Promise.all([...outcomes, ...studyTallies, ...improvement].map(async (result) => {
        const arm = result.removedMember ? `without:${result.arm}` : result.arm;
        const key = { collection: DAILY_COUNTS, key: dayKey(job.workspaceUid, job.date, result.kind, arm) };
        const prior = await input.stateStore.read<EvaluationArmSummary>(key, call);
        return { key, prior, value: add(prior?.value, result) };
      }));
      const pair = study?.paired;
      const paired = pair && opportunities.some(({ id, selected }) => id === pair.opportunityId && selected)
        ? await input.prepareKnowledgeUpdateComparison(job.runId, pair.arm, call)
        : job.kind === "skill_selection" && job.pairedReview ? await input.prepareSharedSkillComparison(job.runId, call) : undefined;
      const draft = signals.length ? await input.skillDrafts.prepare(job, TOPIC, signals, call) : undefined;
      try {
        await input.stateStore.commit({
          preconditions: [{ ...receipt, expectedVersion: null }, ...(paired?.preconditions ?? []),
            ...tallies.map(({ key, prior }) => ({ ...key, expectedVersion: prior?.version ?? null }))],
          mutations: [{ ...receipt, op: "put", value: { date: job.date,
            ...(extra.unavailableReason ? { unavailableReason: extra.unavailableReason } : {}) } },
            ...(recordSamples ? [{ ...samplesKey, op: "put" as const, expectedVersion: sampleRow?.version ?? null, value: {
              reviews: samples.reviews + Number(job.kind === "skill_selection"),
              pinnedChanges: samples.pinnedChanges + Number(newChange !== undefined),
              verifiedChecks: samples.verifiedChecks + newLabels.length,
            } satisfies EvaluationSampleCounts }] : []),
            ...[...(newChange ? [newChange] : []), ...newLabels].map((key) =>
              ({ ...key, op: "put" as const, expectedVersion: null, value: { date: job.date } })),
            ...opportunities.map(({ key }) => ({ ...key, op: "put" as const, expectedVersion: null, value: { date: job.date } })),
            ...[...signalReceipts].map((key) => ({ collection: RECEIPTS, key, op: "put" as const, expectedVersion: null, value: { date: job.date } })),
            ...[...independentReceipts].map((key) => ({ collection: RECEIPTS, key, op: "put" as const,
              expectedVersion: null, value: { date: job.date } })),
            ...(paired?.mutations ?? []),
            ...(draft?.mutations ?? []),
            ...tallies.map(({ key, value }) => ({ ...key, op: "put" as const, value }))],
          outbox: [...outbox, ...(paired?.outbox ?? []), ...(draft?.outbox ?? [])],
        }, call);
        return;
      } catch (error) {
        if (attempt >= 7 || !(error instanceof SdkError && error.code === ErrorCode.Conflict)) throw error;
      }
    }
  }

  return {
    scheduleRouting,
    scheduleKnowledge,
    scheduleSpecialistShadows,
    scheduleComparisonResult,
    scheduleUnavailableComparison,
    skills,
    async getSkillSamplesToday(workspaceUid: string, call: Call) {
      if (workspaceUid !== (call.scope.workspaceUid ?? call.scope.workspaceId)) throw createSdkError(ErrorCode.Denied, "errors.workspace_denied");
      return (await input.stateStore.read<EvaluationSampleCounts>(skillSamplesKey(workspaceUid, toUtcDateString(input.now())), call))?.value ?? emptySampleCounts;
    },
    async getToday(workspaceUid: string, call: Call) {
      if (workspaceUid !== (call.scope.workspaceUid ?? call.scope.workspaceId)) throw createSdkError(ErrorCode.Denied, "errors.workspace_denied");
      const prefix = `${encodeURIComponent(workspaceUid)}:${toUtcDateString(input.now())}:${METRIC_VERSION}:`;
      const totals: EvaluationArmSummary[] = [];
      let cursor: string | undefined;
      do {
        const page = await input.stateStore.scan<EvaluationArmSummary>({
          collection: DAILY_COUNTS, prefix, limit: 100, ...(cursor ? { cursor } : {}),
        }, call);
        totals.push(...page.items.map(({ value }) => value));
        cursor = page.next;
      } while (cursor);
      return totals;
    },
    async processNext(holderId: string, systemCall: Call) {
      const { workspaceUid: _workspaceUid, ...scope } = systemCall.scope;
      const lease = await input.queue.claim({ holderId, ttlMs: TTL_MS, allWorkspaces: true, topics: [TOPIC] }, { ...systemCall, scope });
      if (!lease) return { processed: false };
      const job = lease.job.payload as EvaluationJob;
      const identity = { leaseId: lease.leaseId, fence: lease.fence };
      const window = backgroundModelJobWindow(input.now());
      const baseCall: Call = {
        ...systemCall, ...window, fence: lease.fence,
        scope: { ...scope, workspaceUid: job.workspaceUid, workspaceId: job.workspaceUid as unknown as WorkspaceId,
          deadlineMs: window.deadlineMs, signal: window.signal },
        queueLease: { ...identity, holderId, jobId: lease.job.jobId },
      };
      return withLeaseHeartbeat({ queue: input.queue, lease, ttlMs: TTL_MS, call: baseCall, now: input.now }, async (call) => {
        if (call.signal.aborted) return { processed: true };
        if (lease.job.lastReason === "errors.model_cost_unconfirmed") {
          await input.queue.deadLetter({ ...identity, reasonCode: lease.job.lastReason }, call);
          return { processed: true };
        }
        try {
          const receipt = await input.stateStore.read({ collection: RECEIPTS, key: evaluationKey(job) }, call);
          if (!receipt) {
            if (job.kind === "routing_shadow") {
              const unavailableReason = await runRouting(job, call);
              await commit(job, [], call, unavailableReason ? { unavailableReason } : {});
            } else if (job.kind === "knowledge_retrieval") {
              const { results, outbox } = await runRetrieval(job, call);
              await commit(job, results, call, { outbox });
            } else if (job.kind === "knowledge_update_ablation") {
              await commit(job, [], call, { study: await runUpdateStudy(job, call) });
            } else if (job.kind === "skill_selection") {
              const { results, outbox } = await runSkillSelection(job, call);
              await commit(job, results, call, { outbox });
            } else if (job.kind === "skill_common_audit") {
              const { results, signals, verifiedSample } = await runSkillAudit(job, call);
              await commit(job, results, call, { signals, verifiedSample });
            } else if (job.kind === "skill_draft") {
              await input.skillDrafts.generate(job, call);
              await commit(job, [], call);
            } else {
              const results = await (job.kind === "specialist_shadow" ? runSpecialistShadow(job, call) :
                "formalRunId" in job ? compareReports(job, call) : runCommonAudit(job, call));
              await commit(job, results, call);
            }
          }
          await input.queue.ack(identity, call);
        } catch (error) {
          if (call.signal.aborted || (error instanceof SdkError && error.code === ErrorCode.LostLease)) return { processed: true };
          const reasonCode = error instanceof SdkError ? error.messageKey : "errors.review_evaluation_failed";
          if (job.kind === "specialist_shadow" && reasonCode === SHADOW_REVIEW_FINISHING &&
              input.now() - job.reportCommittedAt < SHADOW_FINISH_WAIT_MS) {
            // Report commit makes this job visible before the formal worker finishes
            // the timeline. Allow that worker or its replacement to finish first.
            const waitMs = 250 * Math.min(lease.job.attempts, 8);
            await input.queue.retry({ ...identity, nextDueAt: input.now() + waitMs, reasonCode }, call);
          } else if (reasonCode === BACKGROUND_MODEL_DEFERRED) {
            // Budget/slot deferral retries without dead-lettering premature attempts.
            await input.queue.retry({ ...identity, nextDueAt: input.now() + 60_000, reasonCode }, call);
          } else if (reasonCode === "errors.model_cost_unconfirmed" || lease.job.attempts >= 4) {
            await input.queue.deadLetter({ ...identity, reasonCode }, call);
          } else await input.queue.retry({ ...identity, nextDueAt: input.now() + 60_000, reasonCode }, call);
        }
        return { processed: true };
      });
    },
  };
}

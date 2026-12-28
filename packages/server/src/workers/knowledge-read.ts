import { buildKnowledgeScopeKey, createWeightedRrfFusionPolicy, findWikiUpdates, KnowledgeStrategyOptimizer, makeSourceRef,
  queryMultiKnowledgeBases, readTemporaryScope, sampleKnowledgeEvaluations, type WikiUpdateVersion } from "@aicr/knowledge";
import type { createCodeGraphPlugin } from "@aicr/plugin-knowledge-codegraph";
import type { LlmWikiBundle } from "@aicr/plugin-knowledge-llm-wiki";
import { createSdkError, digestStructured, ErrorCode, SdkError, type Call, type WorkspaceId, type WorkspaceUid } from "@aicr/plugin-sdk";
import { DEFAULT_AGENT_RESOURCES_LIMITS, type SourcePin } from "@aicr/plugin-sdk/agent-resources";
import type { ReviewIntent } from "@aicr/plugin-sdk/contracts/ingress";
import { DEFAULT_UNMERGED_KNOWLEDGE_CONFIG, type KnowledgeRetrievalParameters, type KnowledgeSnapshot, type KnowledgeStrategyUse,
  type Retriever } from "@aicr/plugin-sdk/contracts/knowledge";
import type { IndexRef, RevisionSet, RevisionSource } from "@aicr/plugin-sdk/contracts/source";
import type { Queue, StateStore } from "@aicr/plugin-sdk/contracts/storage";
import { ReviewMetric, ReviewSpan, type Telemetry } from "@aicr/plugin-sdk/contracts/telemetry";
import { normalizedKnowledgeTextKey, type KnowledgeUpdateStudy, type ReviewKnowledgeComparison, type ReviewKnowledgePlan, type ReviewPipelineOptions,
  type WikiUpdateComparison } from "@aicr/review";
import { redactSecrets, withLeaseHeartbeat, type EffectiveWorkspacePlatformConfig } from "@aicr/runtime";

import { knowledgeChangeIdentity, temporaryKnowledgeIdentity, temporaryKnowledgeWindow } from "./knowledge-scopes.js";

const WIKI = "llm-wiki";
const GRAPH = "codegraph";
const PLUGIN_IDS = new Map([
  ["@aicr/plugin-knowledge-llm-wiki", WIKI], ["@aicr/plugin-knowledge-codegraph", GRAPH],
]);
const TOPIC = "knowledge.build_codegraph";
const INDEX_COLLECTION = "knowledge_codegraph_index";
const LATEST_COLLECTION = "knowledge_codegraph_previous";
const MAX_QUERY_MS = 10_000;
const QUERY_LIMIT = { currency: "USD", maxCalls: 48 };
const INDEX_TTL_MS = DEFAULT_AGENT_RESOURCES_LIMITS.deadline_ms;
export const CODEGRAPH_STORAGE_LOW = "errors.codegraph_storage_low";
const DAY_MS = 86_400_000;

interface BuildRequest {
  readonly workspaceUid: WorkspaceUid;
  readonly revisions: RevisionSet;
  readonly scope: string;
  readonly revision: string;
  readonly binding: string;
}

export interface KnowledgeComparison {
  readonly member: string;
  readonly remove: boolean;
}

function keyFor(scope: string, version: string) {
  return digestStructured([scope, version]);
}

function graphBuildJob({ workspaceUid, scope, revision, binding, revisions }: BuildRequest, dueAt: number) {
  // Git and SVN describe the review head in their view digests. A formal
  // index reads only Base. P4's digest instead identifies its fixed view.
  const { kind, repositoryId, repositoryPath, repositoryUuid, streamName } = revisions;
  const base: RevisionSet = {
    kind, repositoryId, baseRevision: revision, headRevision: revision,
    viewDigest: kind === "p4" ? revisions.viewDigest : keyFor(scope, revision),
    ...(repositoryPath ? { repositoryPath } : {}),
    ...(repositoryUuid ? { repositoryUuid } : {}),
    ...(streamName ? { streamName } : {}),
  };
  return {
    // Older queue rows have the index key and contain the full review.
    // Keep the index identity, but never collide with those immutable rows.
    key: digestStructured([TOPIC, scope, revision]), topic: TOPIC, dueAt, priority: -10,
    payload: { workspaceUid, revisions: base, scope, revision, binding } satisfies BuildRequest,
  };
}

export function knowledgeStrategyAuthorization(scope: string, plan: Pick<ReviewKnowledgePlan, "primary" | "members" | "mode">,
  config: EffectiveWorkspacePlatformConfig["knowledge"]["optimization"], generation: string) {
  return digestStructured([scope, plan.primary, [...plan.members].sort(), plan.mode, config, generation]);
}

export function configureKnowledgeRead(input: {
  readonly resolveConfig: (workspace: string) => EffectiveWorkspacePlatformConfig | undefined;
  readonly isAuthorized: (workspace: WorkspaceId) => boolean;
  readonly authorizationGeneration: () => string;
  readonly bindingDigest: (revisions: RevisionSet, call: Call) => string;
  readonly stateStore: StateStore;
  readonly queue: Queue;
  readonly wiki: LlmWikiBundle;
  readonly graph: ReturnType<typeof createCodeGraphPlugin>;
  readonly source: RevisionSource;
  readonly telemetry: Telemetry;
  readonly now: () => number;
}): NonNullable<ReviewPipelineOptions["knowledgeRead"]> & {
  assertEvaluationAccess(plan: ReviewKnowledgePlan, revisions: RevisionSet, comparison: KnowledgeComparison, call: Call): void;
  canStudyPacking(plan: ReviewKnowledgePlan, revisions: RevisionSet, call: Call): boolean;
  maybeStartValidatedCanary(plan: ReviewKnowledgePlan, revisions: RevisionSet, candidate: Partial<KnowledgeRetrievalParameters>, gain: number, call: Call):
    Promise<{ readonly started: boolean; readonly trialId?: string }>;
  maybeSettleCanary(scopeKey: string, trialId: string, authorization: string, metrics: {
    readonly netGain: number; readonly severeRegression: boolean; readonly sufficientSamples: boolean; readonly completeUsage: boolean;
  }, call: Call): Promise<"stale" | "waiting" | "promoted" | "rolled_back">;
  readonly optimizer: KnowledgeStrategyOptimizer;
  observePackingCandidate(plan: ReviewKnowledgePlan, revisions: RevisionSet, query: string, paths: readonly string[], call: Call):
    Promise<{ readonly hits: readonly string[]; readonly elapsedMs: number } | undefined>;
  observeEvaluation(plan: ReviewKnowledgePlan, revisions: RevisionSet, query: string, paths: readonly string[],
    comparison: KnowledgeComparison, call: Call): Promise<{
    readonly keys: readonly string[];
    readonly elapsedMs: number;
    readonly unavailable: boolean;
  }>;
  observeUpdate(plan: ReviewKnowledgePlan, revisions: RevisionSet, query: string, paths: readonly string[],
    selected: NonNullable<KnowledgeUpdateStudy["selected"]>, call: Call): Promise<{
    readonly keys: readonly string[];
    readonly elapsedMs: number;
    readonly unavailable: boolean;
    readonly retrieval?: Awaited<ReturnType<NonNullable<ReviewPipelineOptions["knowledgeRead"]>["query"]>>;
  }>;
  processNext(holderId: string, systemCall: Call): Promise<{ readonly processed: boolean }>;
} {
  const available = new Map<string, Retriever>([[WIKI, input.wiki.retriever], [GRAPH, input.graph.retriever]]);
  const optimizer = new KnowledgeStrategyOptimizer(input.stateStore, input.now);
  const workspace = (call: Call) => (call.scope.workspaceUid ?? call.scope.workspaceId) as WorkspaceUid;
  function policy(workspaceUid: string) {
    const settings = input.resolveConfig(workspaceUid);
    const config = settings?.knowledge;
    const context = settings?.context;
    const window = context?.model_window_tokens;
    const capacity = context && Math.min(context.max_input_tokens ?? Infinity,
      window === undefined ? Infinity : window - context.reserve.output_tokens);
    const explicit = config?.fusion.max_tokens;
    const packingTokens = context && capacity !== undefined && Number.isFinite(capacity) ?
      Math.min(explicit ?? capacity, Math.max(0, capacity - context.reserve.safety_tokens - context.reserve.tool_tokens)) : explicit;
    const members = [...new Set(config?.enabled_kbs.map((id) => PLUGIN_IDS.get(id) ?? id) ?? [WIKI])];
    const primary = PLUGIN_IDS.get(config?.primary_kb ?? "") ?? config?.primary_kb ?? WIKI;
    if (primary !== WIKI || !members.includes(primary) || members.some((id) => !available.has(id))) {
      throw createSdkError(ErrorCode.InvalidContract, "errors.knowledge_binding_unavailable");
    }
    const mode = config?.fusion.strategy === "fallback" ? "fallback"
      : config?.fusion.strategy === "weighted_rrf" && members.length > 1 ? "fusion" : "primary";
    const shadow = [...new Set(config?.evaluation.shadow_kbs.map((id) => PLUGIN_IDS.get(id) ?? id) ?? [])];
    if (shadow.some((id) => !members.includes(id))) throw createSdkError(ErrorCode.InvalidContract, "errors.knowledge_shadow_binding_unavailable");
    return {
      plan: { primary, members: mode === "primary" ? [primary] : members, mode,
        ...(packingTokens !== undefined ? { packingTokens } : {}) },
      shadow, probability: (config?.evaluation.retrieval_shadow_percent ?? 20) / 100,
      reviewShadowPercent: config?.evaluation.review_shadow_percent ?? 5,
      auditModel: config?.evaluation.audit_chain,
      agreementPercent: config?.evaluation.agreement_audit_percent ?? 10,
      updateGainPercent: config?.evaluation.update_gain_percent ?? 10,
      unmerged: { ...DEFAULT_UNMERGED_KNOWLEDGE_CONFIG, ...config?.unmerged_isolation },
      integrationRef: config?.trusted_integration_ref ?? "refs/heads/main",
      compareMemberRemoval: config?.evaluation.compare_member_removal === true && mode === "fusion",
      optimization: config?.fusion.auto_optimize_authorized ? config.optimization : undefined,
    } as const;
  }

  function strategyFor(plan: ReviewKnowledgePlan, call: Call) {
    const configured = policy(workspace(call));
    const { optimization } = configured;
    const selection = plan.strategy;
    if (!selection || !optimization?.enabled ||
        selection.authorization !== knowledgeStrategyAuthorization(selection.scope, configured.plan, optimization, input.authorizationGeneration())) return undefined;
    return optimizer.parametersForReview(selection, call);
  }

  function assertPlanAccess(plan: ReviewKnowledgePlan, revisions: RevisionSet, call: Call) {
    const { plan: live } = policy(workspace(call));
    if (!input.isAuthorized(call.scope.workspaceId) || input.bindingDigest(revisions, call) !== plan.binding ||
        plan.members.some((id) => !live.members.includes(id))) {
      throw createSdkError(ErrorCode.Denied, "errors.knowledge_binding_changed");
    }
  }

  function assertEvaluationAccess(plan: ReviewKnowledgePlan, revisions: RevisionSet, { member, remove }: KnowledgeComparison, call: Call) {
    assertPlanAccess(plan, revisions, call);
    const live = policy(workspace(call));
    const authorized = remove ? live.compareMemberRemoval && plan.retrievalEvaluation?.removeMembers?.includes(member)
      : live.shadow.includes(member) && plan.retrievalEvaluation?.members.includes(member);
    if (!live.probability || !authorized) throw createSdkError(ErrorCode.Denied, "errors.knowledge_shadow_binding_unavailable");
  }

  function canStudyPacking(plan: ReviewKnowledgePlan, revisions: RevisionSet, call: Call) {
    const { optimization, plan: live } = policy(workspace(call));
    const scope = plan.snapshots[plan.primary]?.scope;
    if (!optimization?.enabled || !optimization.targets.includes("packing") || plan.strategy?.trial || plan.temporaryWiki ||
        !scope || plan.strategy?.stable.packing === "fit" || revisions.isFork ||
        plan.packingStudyAuthorization !== knowledgeStrategyAuthorization(scope, live, optimization, input.authorizationGeneration())) return false;
    assertPlanAccess(plan, revisions, call);
    return true;
  }

  function reviewArms(settings: ReturnType<typeof policy>): readonly Exclude<ReviewKnowledgeComparison, WikiUpdateComparison>[] {
    const { plan, shadow, compareMemberRemoval } = settings;
    const arms: Exclude<ReviewKnowledgeComparison, WikiUpdateComparison>[] = [];
    for (const member of [...shadow].sort()) {
      if (member !== plan.primary || plan.members.length > 1) {
        // In a two-member fusion the other-member removal already measures this arm.
        if (!compareMemberRemoval || plan.members.length !== 2) arms.push({ mode: "member", member });
      }
      if (!plan.members.includes(member)) arms.push({ mode: "fusion", member });
    }
    if (compareMemberRemoval) for (const member of [...plan.members].sort()) arms.push({ mode: "without_member", member });
    if (arms.length) arms.push({ mode: "none" });
    return arms;
  }

  function selectedMembers(plan: ReviewKnowledgePlan, comparison?: ReviewKnowledgeComparison): readonly string[] {
    if (!comparison || comparison.mode === "before_wiki_update") return plan.members;
    if (comparison.mode === "none") return [];
    if (comparison.mode === "member") return [comparison.member];
    if (comparison.mode === "without_member") return plan.members.filter((id) => id !== comparison.member);
    return [...plan.members, comparison.member];
  }

  async function pinBeforeUpdate(plan: ReviewKnowledgePlan, comparison: WikiUpdateComparison, call: Call) {
    const snapshot = plan.snapshots[WIKI];
    if (snapshot?.version !== comparison.head || !policy(workspace(call)).updateGainPercent) {
      throw createSdkError(ErrorCode.Denied, "errors.review_comparison_knowledge_unavailable");
    }
    const prior = await input.wiki.snapshotBeforeAddition(snapshot, comparison.entryId, call);
    if (!prior) throw createSdkError(ErrorCode.Denied, "errors.review_comparison_knowledge_unavailable");
    return prior;
  }

  async function pinTemporaryWiki(revisions: RevisionSet, binding: string, intent: ReviewIntent | undefined, call: Call) {
    const settings = policy(workspace(call));
    if (!settings.unmerged.enabled || !settings.unmerged.same_repo_pr_reuse || !input.source.changeStatus ||
        revisions.kind !== "git" || revisions.isFork || intent?.targetKind !== "pull_request" || !intent.operator || intent.isFork ||
        (intent.sourceRepositoryId && intent.sourceRepositoryId !== revisions.repositoryId)) return undefined;
    const scope = buildKnowledgeScopeKey({
      workspaceUid: workspace(call), purpose: "temporary", permissionDomain: binding, repositoryId: revisions.repositoryId,
      changeIdentity: temporaryKnowledgeIdentity(intent), changeOpenSeq: intent.changeOpenSeq ?? 1,
      revisionWindow: temporaryKnowledgeWindow(revisions),
    });
    const row = await readTemporaryScope(input.stateStore, scope, call);
    if (row?.value.status !== "active" || row.value.lastRevision !== revisions.headRevision || !row.value.entryIds.length ||
        input.now() >= Math.min(row.value.expiresAt, row.value.lastRevisionAt + settings.unmerged.ttl_days * DAY_MS)) return undefined;
    const status = await input.source.changeStatus({
      repo: revisions.repositoryId,
      changeRef: makeSourceRef(settings.integrationRef, revisions.headRevision, scope),
    }, call);
    if (status.state !== "open") return undefined;
    return {
      snapshot: await input.wiki.retriever.pin({ scope, revision: revisions.headRevision }, call),
      revocationSeq: row.value.revocationSeq,
      integrationRef: settings.integrationRef,
    };
  }

  return {
    optimizer,
    async maybeStartValidatedCanary(plan, revisions, candidatePatch, gain, call) {
      const configured = policy(workspace(call));
      const { optimization, plan: live } = configured;
      const scope = plan.snapshots[plan.primary]?.scope;
      if (!optimization?.enabled || !scope || revisions.isFork || gain <= 0) return { started: false };
      assertPlanAccess(plan, revisions, call);
      const authorization = knowledgeStrategyAuthorization(scope, live, optimization, input.authorizationGeneration());
      const defaultWeights = Object.fromEntries(live.members.map((m) => [m, 1]));
      let current = await optimizer.readPolicy(scope, call);
      if (!current) {
        current = await optimizer.initializePolicy(
          scope,
          { topK: QUERY_LIMIT.maxCalls, rrfK: 60, memberWeights: defaultWeights, packing: "prefix" },
          authorization,
          call,
        );
      }
      if (current.authorization !== authorization || current.trial) return { started: false };
      const bounds = {
        allowedTargets: optimization.targets,
        topKRange: [8, 96] as readonly [number, number],
        rrfKRange: [10, 120] as readonly [number, number],
        canaryPercent: optimization.canary_percent,
      };
      const candidate: KnowledgeRetrievalParameters = {
        topK: candidatePatch.topK ?? current.topK,
        rrfK: candidatePatch.rrfK ?? current.rrfK,
        memberWeights: candidatePatch.memberWeights ?? current.memberWeights,
        packing: candidatePatch.packing ?? current.packing ?? "prefix",
      };
      const trial = await optimizer.startCanary({
        scopeKey: scope,
        expectedPolicyVersion: current.policyVersion,
        bounds,
        candidate,
        authorization,
        expiresAt: input.now() + 7 * DAY_MS,
        shadowGain: gain,
        evidenceComplete: true,
        metamorphicBlocked: false,
      }, call);
      return trial ? { started: true, trialId: trial.id } : { started: false };
    },
    async maybeSettleCanary(scopeKey, trialId, authorization, metrics, call) {
      return optimizer.settleCanary({ scopeKey, trialId, authorization, metrics }, call);
    },
    async pin(revisions, call, runId, intent) {
      if (!input.isAuthorized(call.scope.workspaceId)) throw createSdkError(ErrorCode.Denied, "errors.knowledge_binding_changed");
      const workspaceUid = workspace(call);
      const settings = policy(workspaceUid);
      const { plan, shadow, probability, compareMemberRemoval, auditModel, agreementPercent, updateGainPercent, reviewShadowPercent } = settings;
      const candidates = shadow.filter((member) => plan.members.length > 1 || member !== plan.primary);
      const removeMembers = compareMemberRemoval ? plan.members : [];
      const sample = sampleKnowledgeEvaluations({
        workspaceUid, rootRunId: runId, applicableUpdateIds: [], retrievalShadowPercent: probability * 100, agreementAuditPercent: agreementPercent,
        reviewShadowPercent,
      });
      const agreementAudit = auditModel && sample.runAgreedAudit ? { modelRef: auditModel, probability: agreementPercent / 100 } : undefined;
      const retrievalEvaluation = sample.runRetrievalShadow && (candidates.length || removeMembers.length)
        ? { members: candidates, removeMembers, probability, ...(agreementAudit ? { agreementAudit } : {}) } : undefined;
      const arms = sample.runFullPaired ? reviewArms(settings) : [];
      const pairedReview = arms.length ? arms[Number.parseInt(digestStructured(["knowledge.review.arm", workspaceUid, runId]).slice(0, 8), 16) % arms.length] : undefined;
      const binding = input.bindingDigest(revisions, call);
      const temporaryWiki = await pinTemporaryWiki(revisions, binding, intent, call);
      const scope = buildKnowledgeScopeKey({
        workspaceUid, purpose: "formal", permissionDomain: binding, repositoryId: revisions.repositoryId,
      });
      const optimization = settings.optimization;
      const authorization = optimization?.enabled
        ? knowledgeStrategyAuthorization(scope, plan, optimization, input.authorizationGeneration()) : undefined;
      const strategy = optimization && authorization
        ? await optimizer.selectForReview(scope, authorization, runId, optimization.canary_percent, call) : undefined;
      const record = { ...plan, updateGainPercent, ...(retrievalEvaluation ? { retrievalEvaluation } : {}),
        ...(pairedReview ? { pairedReview } : {}), ...(temporaryWiki ? { temporaryWiki } : {}), ...(strategy ? { strategy } : {}),
        ...(authorization && optimization?.targets.includes("packing") ? { packingStudyAuthorization: authorization } : {}) };
      const snapshots: Record<string, KnowledgeSnapshot> = {
        [WIKI]: await input.wiki.retriever.pin({ scope, revision: revisions.headRevision }, call),
      };
      const base = revisions.baseRevision;
      // Index only accepted Base. A PR head or a shelved changelist cannot publish formal graph data.
      const pairedNeedsGraph = pairedReview && pairedReview.mode !== "none" && pairedReview.member === GRAPH;
      if ((!plan.members.includes(GRAPH) && !retrievalEvaluation?.members.includes(GRAPH) && !pairedNeedsGraph) || !base || base.startsWith("@=")) {
        return { plan: { ...record, snapshots, binding }, outbox: [] };
      }
      const key = keyFor(scope, base);
      const indexed = await input.stateStore.read<IndexRef>({ collection: INDEX_COLLECTION, key }, call);
      if (indexed) {
        snapshots[GRAPH] = { snapshotId: indexed.value.indexId, scope, version: 1, revision: base, purpose: "formal" };
      }
      return {
        plan: { ...record, snapshots, binding },
        outbox: indexed ? [] : [graphBuildJob({ workspaceUid, revisions, scope, revision: base, binding }, input.now())],
      };
    },
    async assertAccess(plan, revisions, call, comparison) {
      assertPlanAccess(plan, revisions, call);
      if (comparison?.mode === "before_wiki_update") await pinBeforeUpdate(plan, comparison, call);
      else if (comparison) {
        const settings = policy(workspace(call));
        const arm = digestStructured(comparison);
        if (!settings.reviewShadowPercent || digestStructured(plan.pairedReview ?? null) !== arm ||
            !reviewArms(settings).some((candidate) => digestStructured(candidate) === arm)) {
          throw createSdkError(ErrorCode.Denied, "errors.review_comparison_knowledge_unavailable");
        }
        if (!selectedMembers(plan, comparison).includes(WIKI)) return;
      }
      if (!plan.temporaryWiki) return;
      const { snapshot, revocationSeq, integrationRef } = plan.temporaryWiki;
      const { unmerged: live, integrationRef: currentRef } = policy(workspace(call));
      const row = await readTemporaryScope(input.stateStore, snapshot.scope, call);
      if (!live.enabled || !live.same_repo_pr_reuse || currentRef !== integrationRef || row?.value.status !== "active" ||
          row.value.revocationSeq !== revocationSeq || row.value.lastRevision !== snapshot.revision ||
          input.now() >= Math.min(row.value.expiresAt, row.value.lastRevisionAt + live.ttl_days * DAY_MS)) {
        throw createSdkError(ErrorCode.Denied, "errors.knowledge_temporary_scope_unavailable");
      }
    },
    async updateStudy(run, paths, call) {
      const { knowledgePlan: plan, revisions } = run;
      if (!plan?.updateGainPercent || !policy(workspace(call)).updateGainPercent || !paths.length || revisions.isFork ||
          revisions.kind !== "git" || !revisions.baseRevision || !input.source.changeStatus) return undefined;
      const snapshot = plan.snapshots[WIKI];
      if (!snapshot?.version) return undefined;
      assertPlanAccess(plan, revisions, call);
      const deadlineMs = Math.min(call.deadlineMs, input.now() + MAX_QUERY_MS);
      const signal = AbortSignal.any([call.signal, AbortSignal.timeout(Math.max(1, deadlineMs - input.now()))]);
      const bounded = { ...call, deadlineMs, signal, scope: { ...call.scope, deadlineMs, signal } };
      const candidates = await findWikiUpdates(input.stateStore, snapshot.scope, paths, bounded);
      const changeIdentityDigest = digestStructured(knowledgeChangeIdentity(run.intent));
      const ancestry = new Map<string, boolean>();
      const applicable: WikiUpdateVersion[] = [];
      for (const update of candidates) {
        if (update.head > snapshot.version || update.committedAt > run.createdAt || update.producerRunId === run.runId ||
            update.changeIdentityDigest === changeIdentityDigest || update.sourceRevision === revisions.headRevision) continue;
        const latest = await input.wiki.store.readLatest({ scope: snapshot.scope, id: update.entryId }, bounded);
        if (latest?.status !== "active" || latest.version !== (update.previous ?? 0) + 1) continue;
        let integrated = ancestry.get(update.sourceRevision);
        if (integrated === undefined) {
          const proof = await input.source.changeStatus({
            repo: revisions.repositoryId,
            changeRef: makeSourceRef(revisions.baseRevision, update.sourceRevision, snapshot.scope),
          }, bounded);
          integrated = proof.state === "integrated" && proof.targetRevision === revisions.baseRevision;
          ancestry.set(update.sourceRevision, integrated);
        }
        if (integrated) applicable.push(update);
      }
      signal.throwIfAborted();
      assertPlanAccess(plan, revisions, call);
      const eligible = applicable.filter(({ previous, head, standalone }) => previous === null && standalone && head === snapshot.version);
      const sample = sampleKnowledgeEvaluations({
        workspaceUid: run.workspaceUid, rootRunId: run.runId, applicableUpdateIds: eligible.map(({ id }) => id),
        updateGainPercent: plan.updateGainPercent,
      });
      const selected = eligible.find(({ id }) => id === sample.selectedUpdateIdForGain);
      const eligibleIds = new Set(eligible.map(({ id }) => id));
      return {
        opportunities: applicable.map(({ id, entryId }) => ({
          id: digestStructured([id, revisions.headRevision]), entryId, eligible: eligibleIds.has(id),
        })),
        ...(selected ? { selected: { entryId: selected.entryId, head: selected.head, probability: sample.updateSelectionProbability } } : {}),
      };
    },
    async query(plan, revisions, query, paths, call, comparison) {
      await this.assertAccess(plan, revisions, call, comparison?.mode === "before_wiki_update" ? undefined : comparison);
      if (comparison?.mode === "none") return { hits: [], degraded: [], elapsedMs: 0 };
      const members = selectedMembers(plan, comparison);
      const primary = members.includes(plan.primary) ? plan.primary : members[0]!;
      const retrieval = comparison?.mode === "before_wiki_update" ?
        { ...plan, snapshots: { ...plan.snapshots, [WIKI]: await pinBeforeUpdate(plan, comparison, call) } } :
        comparison ? { ...plan, mode: members.length > 1 ? "fusion" as const : "primary" as const, primary, members } : plan;
      const queryCall = boundQuery(call);
      const purpose = comparison ? "comparison" : "formal";
      const parameters = await strategyFor(plan, queryCall);
      const [initial, temporary] = await Promise.all([
        queryPinned(retrieval, query, paths, queryCall, { purpose, parameters }),
        plan.temporaryWiki && (!comparison || members.includes(WIKI)) ? queryPinned({
          ...plan, mode: "primary", primary: WIKI, members: [WIKI], snapshots: { [WIKI]: plan.temporaryWiki.snapshot },
        }, query, paths, queryCall, { purpose: "temporary" }) : undefined,
      ]);
      await this.assertAccess(plan, revisions, call, comparison);
      let formal = initial;
      const trial = plan.strategy?.trial;
      let used: KnowledgeStrategyUse["used"] = trial?.assigned
        ? parameters === trial.candidate ? "candidate" : "fallback"
        : "stable";
      if (trial?.assigned && parameters) {
        const current = await strategyFor(plan, queryCall);
        if (digestStructured(current ?? null) !== digestStructured(parameters)) {
          const fallback = await queryPinned(retrieval, query, paths, queryCall, { purpose, parameters: current });
          formal = { ...fallback, elapsedMs: formal.elapsedMs + fallback.elapsedMs };
          used = "fallback";
          await this.assertAccess(plan, revisions, call, comparison);
        }
      }
      const temporaryHits = temporary?.hits.filter(({ citations }) => citations.length &&
        citations.every(({ revision, scope }) => revision === revisions.headRevision && scope === plan.temporaryWiki?.snapshot.scope));
      const strategyUse = plan.strategy ? {
        policyVersion: plan.strategy.policyVersion, assignedCandidate: trial?.assigned === true, used, ...(trial ? { trialId: trial.id } : {}),
      } satisfies KnowledgeStrategyUse : undefined;
      return { ...formal, ...(temporaryHits?.length ? { temporaryHits } : {}), ...(strategyUse ? { strategyUse } : {}) };
    },
    assertEvaluationAccess,
    canStudyPacking,
    async observePackingCandidate(plan, revisions, query, paths, call) {
      if (!canStudyPacking(plan, revisions, call)) return undefined;
      const result = await queryPinned(plan, query, paths, call, {
        purpose: "comparison", parameters: await strategyFor(plan, call), packing: "fit",
      });
      if (result.degraded.length || !canStudyPacking(plan, revisions, call)) return undefined;
      return { hits: [...new Set(result.hits.map(({ text }) => text))], elapsedMs: result.elapsedMs };
    },
    async observeUpdate(plan, revisions, query, paths, selected, call) {
      // This is the single-addition case. Older replacements and dependent
      // updates need an isolated replay rather than a prior whole-scope read.
      const result = await this.query(plan, revisions, query, paths, call, { mode: "before_wiki_update", entryId: selected.entryId, head: selected.head });
      return { keys: result.hits.map(({ text }) => normalizedKnowledgeTextKey(text)),
        elapsedMs: result.elapsedMs, unavailable: result.degraded.length > 0, retrieval: result };
    },
    async observeEvaluation(plan, revisions, query, paths, comparison, call) {
      assertEvaluationAccess(plan, revisions, comparison, call);
      const { member, remove } = comparison;
      const members = remove ? plan.members.filter((id) => id !== member) : [member];
      if (!members.length || (remove && !plan.members.includes(member))) {
        throw createSdkError(ErrorCode.InvalidContract, "errors.knowledge_evaluation_arm_invalid");
      }
      const primary = members.includes(plan.primary) ? plan.primary : members[0]!;
      const result = await queryPinned({ ...plan, mode: members.length > 1 ? "fusion" : "primary", primary, members }, query, paths, call,
        { purpose: "comparison", parameters: await strategyFor(plan, call) });
      assertEvaluationAccess(plan, revisions, comparison, call);
      return {
        keys: result.hits.map(({ text }) => normalizedKnowledgeTextKey(text)),
        elapsedMs: result.elapsedMs, unavailable: result.degraded.length > 0,
      };
    },
    processNext: buildNext,
  };

  function boundQuery(call: Call): Call {
    const now = input.now();
    const deadlineMs = Math.min(call.deadlineMs, now + MAX_QUERY_MS);
    const signal = AbortSignal.any([call.signal, AbortSignal.timeout(Math.max(1, deadlineMs - now))]);
    return { ...call, deadlineMs, signal, scope: { ...call.scope, deadlineMs, signal } };
  }

  async function queryPinned(plan: ReviewKnowledgePlan, query: string, paths: readonly string[], call: Call,
    options: { readonly purpose: "formal" | "comparison" | "temporary"; readonly parameters?: KnowledgeRetrievalParameters | undefined;
      readonly packing?: KnowledgeRetrievalParameters["packing"] }) {
    const { purpose, parameters } = options;
    const packing = options.packing ?? parameters?.packing;
    const startedAt = performance.now();
    const bounded = boundQuery(call);
    const snapshots = new Map(plan.members.flatMap((id) => plan.snapshots[id] ? [[id, plan.snapshots[id]!] as const] : []));
    const degraded = plan.members.filter((id) => !snapshots.has(id));
    if (plan.members.includes(GRAPH) && snapshots.has(GRAPH)) {
      const snap = snapshots.get(GRAPH)!;
      const graph = await input.graph.retriever.pin({ scope: snap.scope, revision: snap.revision }, bounded);
      if (graph.snapshotId !== snap.snapshotId) {
        snapshots.delete(GRAPH);
        degraded.push(GRAPH);
      }
    }
    const retrievers = new Map(plan.members.map((id) => [id, available.get(id)!]));
    const fusionPolicy = createWeightedRrfFusionPolicy({
      memberWeights: Object.fromEntries(plan.members.map((id) => [id, parameters?.memberWeights[id] ?? 1])),
      ...(parameters ? { rrfK: parameters.rrfK } : {}),
      ...(packing ? { packing } : {}),
    });
    const result = await queryMultiKnowledgeBases({
      mode: plan.mode, primaryId: plan.primary, retrievers, snapshots, fusionPolicy, query, paths,
      limit: parameters ? { ...QUERY_LIMIT, maxCalls: parameters.topK } : QUERY_LIMIT,
    }, bounded);
    if (result.memberQueries.length) {
      void input.telemetry.metrics(result.memberQueries.flatMap(({ backendId, elapsedMs, status }) => {
        const labels = { backend: backendId, purpose, status };
        return [
          { name: ReviewMetric.KnowledgeBackendQueries, labels, value: 1 },
          { name: ReviewMetric.KnowledgeBackendDuration, labels, value: elapsedMs / 1_000 },
        ];
      }), call).catch(() => {});
    }
    const packed = await fusionPolicy.pack({ selections: result.formalEvidence,
      limit: plan.packingTokens === undefined ? QUERY_LIMIT : { ...QUERY_LIMIT, maxTokens: plan.packingTokens } }, bounded);
    const key = ({ backendId, entryId, text }: { backendId: string; entryId: string; text: string }) =>
      digestStructured([backendId, entryId, text]);
    const included = new Set(packed.map(key));
    const hits = result.formalEvidence.filter((item) => included.has(key(item)));
    const omitted = new Set<string>();
    if (purpose === "formal" && plan.retrievalEvaluation?.agreementAudit && hits.length < result.formalEvidence.length) {
      const visible = new Set(hits.map(({ text }) => normalizedKnowledgeTextKey(text)));
      for (const { text } of result.formalEvidence) {
        if (visible.has(normalizedKnowledgeTextKey(text)) || omitted.has(text)) continue;
        if (redactSecrets(text).classes.length) continue;
        omitted.add(text);
      }
    }
    call.signal.throwIfAborted();
    return {
      hits, ...(omitted.size ? { auditOmittedEvidence: [...omitted] } : {}),
      degraded: [...new Set([...degraded, ...result.degradedBackends])], elapsedMs: Math.round(performance.now() - startedAt),
    };
  }

  async function buildNext(holderId: string, systemCall: Call) {
    const { workspaceUid: _workspaceUid, ...schedulerScope } = systemCall.scope;
    const lease = await input.queue.claim({ holderId, ttlMs: INDEX_TTL_MS, allWorkspaces: true, topics: [TOPIC] }, { ...systemCall, scope: schedulerScope });
    if (!lease) return { processed: false };
    const request = lease.job.payload as BuildRequest;
    const identity = { leaseId: lease.leaseId, fence: lease.fence };
    const timeout = AbortSignal.timeout(INDEX_TTL_MS);
    const baseCall: Call = {
      ...systemCall, fence: lease.fence, deadlineMs: lease.expiresAt,
      scope: { ...systemCall.scope, workspaceUid: request.workspaceUid, workspaceId: request.workspaceUid as string as WorkspaceId, deadlineMs: lease.expiresAt },
      queueLease: { ...identity, holderId, jobId: lease.job.jobId },
    };
    const indexKey = { collection: INDEX_COLLECTION, key: keyFor(request.scope, request.revision) };
    const priorKey = { collection: LATEST_COLLECTION, key: digestStructured(request.scope) };
    const legacy = lease.job.key === indexKey.key;
    function authorize(call: Call) {
      call.signal.throwIfAborted();
      if (!input.isAuthorized(call.scope.workspaceId)) throw createSdkError(ErrorCode.Denied, "codegraph_binding_changed");
      const current = policy(request.workspaceUid);
      if ((!current.plan.members.includes(GRAPH) && !current.shadow.includes(GRAPH)) || input.bindingDigest(request.revisions, call) !== request.binding) {
        throw createSdkError(ErrorCode.Denied, "codegraph_binding_changed");
      }
    }
    return withLeaseHeartbeat({ queue: input.queue, lease, ttlMs: INDEX_TTL_MS, call: baseCall, now: input.now }, async (leaseCall) => {
      // A build timeout still owns its renewed lease. Settle it explicitly so
      // expiry cannot bypass the retry limit. Losing the lease still fences writes.
      const signal = AbortSignal.any([leaseCall.signal, timeout]);
      const call = { ...leaseCall, signal, scope: { ...leaseCall.scope, signal } };
      try {
        if (!request.revisions || typeof request.revision !== "string" || !request.revision ||
            request.revision.startsWith("@=") || request.revisions.baseRevision !== request.revision) {
          throw createSdkError(ErrorCode.Denied, "codegraph_binding_changed");
        }
        const build = graphBuildJob(request, input.now());
        const revisions = build.payload.revisions;
        const scope = buildKnowledgeScopeKey({
          workspaceUid: request.workspaceUid, purpose: "formal", permissionDomain: request.binding, repositoryId: revisions.repositoryId,
        });
        if ((!legacy && lease.job.key !== build.key) || scope !== request.scope) {
          throw createSdkError(ErrorCode.Denied, "codegraph_binding_changed");
        }
        authorize(call);
        const missing = !(await input.stateStore.read(indexKey, call));
        if (missing && legacy) {
          // Route a pre-upgrade request through the same queue entry as new
          // reviews, so two workers cannot race to publish the same index.
          await input.stateStore.commit({ preconditions: [], mutations: [], outbox: [build] }, call);
        } else if (missing) {
          const startedAt = input.now();
          const repository = {
            repo: revisions.repositoryId,
            ...(revisions.repositoryPath ? { repositoryPath: revisions.repositoryPath } : {}),
          };
          const pin: SourcePin = {
            binding: "primary-vcs", repository: repository.repo,
            ...(repository.repositoryPath ? { repositoryPath: repository.repositoryPath } : {}),
            version: request.revision, viewDigest: revisions.viewDigest, kind: revisions.kind,
            proof: {
              id: indexKey.key, kind: "vcs_pin", digest: indexKey.key, revision: request.revision,
              scope: request.scope, byteLength: 0, mediaType: "application/json",
            },
          };
          const previous = await input.stateStore.read<IndexRef>(priorKey, call);
          const indexBytes = previous ? (await input.graph.indexer.stats(previous.value, call)).bytes : 0;
          const paths = new Set<string>();
          let sourceBytes = 0;
          // Keep room for reviews and rollback. While building, two source trees,
          // the new database and its journal can coexist with the old index.
          async function checkStorage(copies: number) {
            const disk = await input.graph.storage();
            const reserve = Math.min(disk.total / 10, 8 * 1024 ** 3);
            if (disk.available <= reserve + 2 * indexBytes + copies * sourceBytes ||
                (disk.freeFiles !== undefined && disk.freeFiles <= copies * paths.size)) {
              throw createSdkError(ErrorCode.QuotaExceeded, CODEGRAPH_STORAGE_LOW);
            }
          }
          await checkStorage(2);
          const cursors = new Set<string>();
          let cursor: string | undefined;
          do {
            authorize(call);
            const page = await input.source.listTree({
              pin, root: ".", ...(cursor ? { cursor } : {}),
              limit: { currency: "USD", maxCalls: DEFAULT_AGENT_RESOURCES_LIMITS.page_size },
            }, call);
            if (page.snapshot !== pin.version || (page.truncated && !page.next)) {
              throw createSdkError(ErrorCode.Conflict, "errors.codegraph_tree_incomplete");
            }
            for (const entry of page.items) {
              if (entry.type !== "file" || !input.graph.supportsPath(entry.path) || paths.has(entry.path)) continue;
              paths.add(entry.path);
              sourceBytes += entry.size ?? 0;
            }
            cursor = page.next;
            if (cursor && cursors.has(cursor)) throw createSdkError(ErrorCode.Conflict, "errors.resource_tree_cursor_repeated");
            if (cursor) cursors.add(cursor);
          } while (cursor);
          await checkStorage(2);
          authorize(call);
          const tree = await input.source.materialize({
            ...repository, snapshot: request.revision, paths: [...paths],
          }, call);
          let index: IndexRef | undefined;
          let published = false;
          try {
            await input.stateStore.commit({ preconditions: [], mutations: [] }, call);
            await checkStorage(1);
            authorize(call);
            index = previous
              ? await input.graph.indexer.incremental({ previous: previous.value, tree, deltaRef: pin.proof }, call)
              : await input.graph.indexer.build({ tree, version: request.revision, knowledgeScope: request.scope }, call);
            authorize(call);
            await input.stateStore.commit({
              preconditions: [{ ...indexKey, expectedVersion: null }],
              mutations: [{ ...indexKey, op: "put", value: index }, { ...priorKey, op: "put", value: index }],
            }, call);
            published = true;
            void input.graph.indexer.stats(index, call).then((stats) => {
              const labels = { status: "indexed" };
              return input.telemetry.metrics([
                { name: ReviewMetric.KnowledgeIndexBytes, value: stats.bytes, labels },
                { name: ReviewMetric.KnowledgeIndexDuration, value: Math.max(0, stats.builtAt - startedAt) / 1_000, labels },
              ], call);
            }).catch(() => {});
            void input.telemetry.trace([{ name: ReviewSpan.KnowledgeIndex, startedAt, endedAt: input.now(), status: "indexed" }], call).catch(() => {});
          } finally {
            try {
              if (index && !published) await input.graph.indexer.expire(index, leaseCall);
            } finally {
              await input.source.release(tree, leaseCall);
            }
          }
        }
        await input.queue.ack(identity, leaseCall);
      } catch (error) {
        if (leaseCall.signal.aborted || (error instanceof SdkError && error.code === ErrorCode.LostLease)) return { processed: true };
        if ((error instanceof SdkError && error.messageKey === CODEGRAPH_STORAGE_LOW) ||
            (error instanceof Error && "code" in error && error.code === "ENOSPC")) {
          await input.queue.retry({ ...identity, defer: true, nextDueAt: input.now() + 30 * 60_000, reasonCode: CODEGRAPH_STORAGE_LOW }, leaseCall);
          return { processed: true };
        }
        const reasonCode = timeout.aborted ? "errors.codegraph_build_timeout"
          : error instanceof SdkError ? error.messageKey : "errors.codegraph_build_failed";
        if (lease.job.attempts >= 6 || (error instanceof SdkError && error.code === ErrorCode.Denied)) {
          await input.queue.deadLetter({ ...identity, reasonCode }, leaseCall);
        } else await input.queue.retry({ ...identity, nextDueAt: input.now() + 60_000, reasonCode }, leaseCall);
      }
      return { processed: true };
    });
  }
}

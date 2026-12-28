import { buildKnowledgeScopeKey, KnowledgeMaintenanceEngine, makeSourceRef, readTemporaryScope, type ReviewKnowledgeDelta } from "@aicr/knowledge";
import { createLlmWikiJudge, createWikiDecisionSet, type LlmWikiBundle } from "@aicr/plugin-knowledge-llm-wiki";
import { createSdkError, digestStructured, ErrorCode, SdkError, type Call, type WorkspaceUid } from "@aicr/plugin-sdk";
import { DEFAULT_UNMERGED_KNOWLEDGE_CONFIG, type Judge } from "@aicr/plugin-sdk/contracts/knowledge";
import type { ModelProvider } from "@aicr/plugin-sdk/contracts/model";
import type { RevisionSource } from "@aicr/plugin-sdk/contracts/source";
import type { StateStore } from "@aicr/plugin-sdk/contracts/storage";
import type { ReviewPipelineOptions, ReviewRunRecord } from "@aicr/review";
import type { BackgroundBudgetLedger, EffectiveWorkspacePlatformConfig, ModelCapacityLedger } from "@aicr/runtime";

import type { BackgroundReplies } from "./background-replies.js";
import { BACKGROUND_MODEL_DEFERRED, createBudgetedBackgroundModel, type BackgroundModelPrice } from "./budgeted-model.js";
import { coverageKey, deltaKeyFor, maintenanceBlockBytes, maintenancePaths, progressKey, recoveryKey, recoveryProof, temporaryScope,
  type KnowledgeCoverage, type RecoveryApproval } from "./knowledge-recovery.js";
import { knowledgeChangeIdentity, temporaryKnowledgeIdentity, temporaryKnowledgeWindow } from "./knowledge-scopes.js";
import { diffReader, obligationsFor } from "./maintenance-diff.js";

function maintenancePolicy(config: EffectiveWorkspacePlatformConfig | undefined) {
  const name = config?.knowledge.maintenance_chain;
  if (!config || !name) return undefined;
  const chain = config.resolvedChains[name];
  const pools = chain?.candidates.map(({ binding }) => {
    const pool = config.model_chain.rate_limit_pools[binding];
    return pool && [pool, config.rate_limit_pool_policies[pool]];
  });
  return digestStructured([name, chain, pools, config.loop_guard.max_logical_decision_attempts, config.knowledge.budget_mode, config.background_budget]);
}

export function configureKnowledgeMaintenance(input: {
  readonly resolveConfig: (workspace: string) => EffectiveWorkspacePlatformConfig | undefined;
  readonly stateStore: StateStore;
  readonly authorize: (run: ReviewRunRecord, call: Call) => string;
  readonly wiki: LlmWikiBundle;
  readonly source: RevisionSource;
  readonly readBody: (id: string) => Buffer | undefined;
  readonly modelProvider: ModelProvider;
  readonly modelRevision?: (workspace: WorkspaceUid) => string | undefined;
  readonly refreshConfig?: () => Promise<void>;
  readonly backgroundReplies?: BackgroundReplies;
  readonly budgetLedger: BackgroundBudgetLedger;
  readonly modelCapacity: ModelCapacityLedger;
  readonly modelPrice: BackgroundModelPrice;
  readonly now: () => number;
}): NonNullable<ReviewPipelineOptions["maintainKnowledge"]> {
  const maintain: NonNullable<ReviewPipelineOptions["maintainKnowledge"]> = async ({ run, changedPaths, knowledgeInput }, baseCall) => {
    const call = { ...baseCall, scope: { ...baseCall.scope, runId: run.runId, rootRunId: run.runId } };
    const binding = input.authorize(run, call);
    const workspaceUid = run.workspaceUid;
    const config = input.resolveConfig(workspaceUid);
    const policy = maintenancePolicy(config);
    const repository = {
      repo: run.revisions.repositoryId,
      ...(run.revisions.repositoryPath ? { repositoryPath: run.revisions.repositoryPath } : {}),
    };
    const sourceRevision = run.revisions.headRevision;
    const status = await input.source.changeStatus?.({
      ...repository,
      changeRef: makeSourceRef(config?.knowledge.trusted_integration_ref ?? "refs/heads/main", sourceRevision, workspaceUid),
    }, call);
    if (!status || status.state === "unknown") throw createSdkError(ErrorCode.TransportError,
      status?.reasonCode ?? "errors.knowledge_source_unverified");
    const isFork = run.revisions.isFork === true || run.intent.isFork === true ||
      Boolean(run.intent.sourceRepositoryId && run.intent.sourceRepositoryId !== run.revisions.repositoryId);
    const isUnmerged = isFork || status?.state !== "integrated";
    const unmergedConfig = { ...DEFAULT_UNMERGED_KNOWLEDGE_CONFIG, ...config?.knowledge.unmerged_isolation };
    if (isUnmerged && (!unmergedConfig.enabled || !unmergedConfig.ttl_days)) return "completed";
    const changeIdentity = isUnmerged ? temporaryKnowledgeIdentity(run.intent) : knowledgeChangeIdentity(run.intent);
    const changeOpenSeq = run.intent.changeOpenSeq ?? 1;
    const revisionWindow = temporaryKnowledgeWindow(run.revisions);
    const scope = buildKnowledgeScopeKey({
      workspaceUid, purpose: isUnmerged ? "temporary" : "formal", permissionDomain: binding,
      repositoryId: run.revisions.repositoryId,
      ...(isUnmerged ? { changeIdentity, changeOpenSeq, revisionWindow } : {}),
      ...(isFork ? { forkRunOnly: true, runId: run.runId } : {}),
    });
    const purpose = isUnmerged ? "temporary" : "formal";
    const key = deltaKeyFor(run, purpose);
    const prior = await input.stateStore.read<ReviewKnowledgeDelta>({ collection: "review_knowledge_delta", key }, call);
    if (prior?.value.maintenanceStatus === "completed") return "completed";
    const historic = !isUnmerged && await readTemporaryScope(input.stateStore, temporaryScope(run, binding), call);
    const approval = await input.stateStore.read<RecoveryApproval>(recoveryKey(run), call);
    if (approval && (approval.value.failed || isUnmerged)) {
      throw createSdkError(ErrorCode.InvalidContract, "errors.knowledge_recovery_stale");
    }
    if (historic && historic.value.lastRevision === sourceRevision && !approval) {
      throw createSdkError(ErrorCode.InvalidContract, "errors.knowledge_recovery_confirmation_required");
    }
    const previous = await input.stateStore.read<KnowledgeCoverage>(coverageKey(key), call);
    if (previous && (previous.value.scope !== scope || previous.value.sourceRevision !== sourceRevision)) {
      throw createSdkError(ErrorCode.Denied, "errors.knowledge_binding_changed");
    }
    const blockBytes = previous?.value.blockBytes ?? maintenanceBlockBytes(input, run);
    const verifiedPaths = await maintenancePaths(input, run, call);
    const paths = [...new Set([...changedPaths, ...verifiedPaths])];
    const reader = diffReader(input, run, paths, blockBytes);
    // Pin the complete manifest before the first paid decision. A second pass
    // proves exactly which bytes each decision consumed, without retaining the
    // entire patch or allowing an incomplete producer to publish partial facts.
    const manifest = previous?.value.manifest ?? await reader.inspect(call);
    if (approval) {
      const pinned = approval.value.targetRevision;
      // A normal fast-forward after approval preserves the reviewed proof.
      // Reject a rewritten, changed or unverifiable target before spending.
      if (pinned && status.targetRevision !== pinned) {
        const check = run.revisions.kind === "git" && status.targetRevision && await input.source.changeStatus?.({
          ...repository, changeRef: makeSourceRef(status.targetRevision, pinned, workspaceUid),
        }, call);
        if (!check || check.state !== "integrated") {
          throw createSdkError(ErrorCode.InvalidContract, "errors.knowledge_recovery_stale");
        }
      }
      const originalStatus = pinned ? { ...status, targetRevision: pinned } : status;
      if (approval.value.proof !== recoveryProof(input, run, binding, originalStatus, manifest)) {
        throw createSdkError(ErrorCode.InvalidContract, "errors.knowledge_recovery_stale");
      }
    }
    // An admin approval creates a new queue job, not a new paid decision.
    // Persist the original receipt namespace together with the manifest.
    const operationKey = previous?.value.operationKey ?? approval?.value.operationKey ??
      (approval ? "knowledge-recovery:" + key : call.queueLease?.jobId ?? call.operationId);
    if (!previous) {
      await input.stateStore.commit({
        preconditions: [{ ...coverageKey(key), expectedVersion: null }],
        mutations: [{ ...coverageKey(key), op: "put", value: {
          sourceRevision, scope, status, manifest, blockBytes, operationKey, recordedAt: input.now(),
        } satisfies KnowledgeCoverage }],
      }, call);
    }
    const { batches, obligations } = obligationsFor(manifest, paths, scope, sourceRevision);
    if (prior && digestStructured(prior.value.obligations) !== digestStructured(obligations)) {
      throw createSdkError(ErrorCode.InvalidContract, "errors.knowledge_coverage_migration_required");
    }
    const evaluateDelta: NonNullable<Judge["evaluateDelta"]> = async ({ entries }, job) => {
      if (!config?.knowledge.maintenance_chain) throw createSdkError(ErrorCode.QuotaExceeded, BACKGROUND_MODEL_DEFERRED);
      const decisions = createWikiDecisionSet();
      let index = 0;
      const provider = createBudgetedBackgroundModel({
        ...input, workspaceUid, purpose: "maintenance", config: config.background_budget, workspaceConfig: config,
        budgetLedger: input.budgetLedger.forKnowledge(config.knowledge.budget_mode),
        operationKey, maintenancePart: () => ({ deltaKey: key, index }),
        beforeSend: (scope) => { input.authorize(run, scope); },
        bindingRevision() {
          // A refresh can disable the chain or lower the budget without changing
          // the model catalog. Recheck after admission and the final part write.
          if (maintenancePolicy(input.resolveConfig(workspaceUid)) !== policy) {
            throw createSdkError(ErrorCode.QuotaExceeded, BACKGROUND_MODEL_DEFERRED);
          }
          return input.modelRevision?.(workspaceUid);
        },
      });
      for await (const { part, buffer } of reader.parts(job)) {
        const expected = manifest.parts[index];
        if (!expected || digestStructured(expected) !== digestStructured(part)) {
          throw createSdkError(ErrorCode.Conflict, "errors.knowledge_diff_changed");
        }
        const inScope = (path: string) => part.paths.includes(path);
        const selected = manifest.parts.length === 1 ? entries : entries.filter((entry) =>
          entry.applicablePaths?.some(inScope) || entry.citations.some((ref) => ref.path && inScope(ref.path)));
        const judge = createLlmWikiJudge({ modelRef: config.knowledge.maintenance_chain, provider, scope, purpose,
          patch: buffer.toString("utf8") });
        // The JSON envelope is part of the durable receipt identity. Reuse
        // the validated historical field order when resuming an old delta.
        const evidence = prior && batches.length === 1 ? prior.value.obligations : batches[index]!;
        const result = await judge.evaluateDelta({ obligations: evidence, entries: selected }, job);
        for (const item of result) decisions.add(item);
        index++;
        const ref = progressKey(key);
        const done = await input.stateStore.read<{ reviewed: number }>(ref, job);
        if (!done || done.value.reviewed < index) {
          await input.stateStore.commit({
            preconditions: [{ ...ref, expectedVersion: done?.version ?? null }],
            mutations: [{ ...ref, op: "put", value: { reviewed: index, updatedAt: input.now() } }],
          }, job);
        }
      }
      if (index !== manifest.parts.length) throw createSdkError(ErrorCode.Conflict, "errors.knowledge_diff_changed");
      return decisions.values();
    };
    const judge = { evaluateDelta };
    const engine = new KnowledgeMaintenanceEngine({
      stateStore: input.stateStore, primaryStore: input.wiki.store, judge, now: input.now,
      findEntriesBySourcePath: input.wiki.findBySourcePath,
      authorize: (scope) => input.authorize(run, scope),
    });
    try {
      const delta = await engine.recordReviewDelta({
        workspaceUid, rootRunId: run.runId, repositoryId: run.revisions.repositoryId,
        permissionDomain: binding,
        isUnmerged, isFork, sourceRevision, commitTimestampMs: run.revisions.headTimestampMs ?? run.createdAt,
        changeIdentity, ...(isUnmerged ? { changeOpenSeq, revisionWindow } : {}),
        unmergedConfig,
        finishReason: run.report?.findings.length ? "completed" : "no_findings",
        changedPaths: paths, obligations, hitEntryIds: isUnmerged ? [] : knowledgeInput?.entryIds ?? [],
        missedQueries: knowledgeInput && !knowledgeInput.entryIds.length ? [knowledgeInput.query] : [],
      }, call);
      if (delta.scopeKey !== scope) throw createSdkError(ErrorCode.Denied, "errors.knowledge_binding_changed");
      if (delta.maintenanceStatus === "completed" || delta.maintenanceStatus === "empty_delta") return "completed";
      if (!config?.knowledge.maintenance_chain) return "deferred_configuration";
      if (!obligations.length) return "completed";
      const result = await engine.runIncrementalMaintenance({ deltaKey: delta.deltaKey }, call);
      return result.status === "deferred_budget" ? "deferred_budget" : "completed";
    } catch (error) {
      if (error instanceof SdkError && error.messageKey === BACKGROUND_MODEL_DEFERRED) return "deferred_budget";
      if (error instanceof SdkError && error.code === ErrorCode.Expired && isUnmerged) return "completed";
      throw error;
    }
  };
  return async (job, call) => {
    const key = recoveryKey(job.run);
    const accepted = await input.stateStore.read<RecoveryApproval>(key, call);
    try {
      return await maintain(job, call);
    } catch (error) {
      // A permanent failure must not leave the administrator with an
      // indefinitely pending approval. Transient failures keep the same key.
      if (accepted && !accepted.value.failed && error instanceof SdkError && error.retryClass === "permanent" &&
          !/^errors\.vcs_(?:p4_|git_trusted|git_history)/u.test(error.messageKey) && !call.signal.aborted) {
        const current = await input.stateStore.read<RecoveryApproval>(key, call);
        if (current && current.version === accepted.version) {
          await input.stateStore.commit({
            preconditions: [{ ...key, expectedVersion: current.version }],
            mutations: [{ ...key, op: "put", value: { ...current.value, failed: error.messageKey } }],
          }, call);
        }
      }
      throw error;
    }
  };
}

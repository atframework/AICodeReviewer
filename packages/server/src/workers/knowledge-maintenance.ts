import { buildKnowledgeScopeKey, KnowledgeMaintenanceEngine, makeSourceRef } from "@aicr/knowledge";
import { createLlmWikiJudge, type LlmWikiBundle } from "@aicr/plugin-knowledge-llm-wiki";
import { createSdkError, digestStructured, ErrorCode, SdkError, type Call, type WorkspaceUid } from "@aicr/plugin-sdk";
import { DEFAULT_UNMERGED_KNOWLEDGE_CONFIG, type KnowledgeObligation } from "@aicr/plugin-sdk/contracts/knowledge";
import type { ModelProvider } from "@aicr/plugin-sdk/contracts/model";
import type { RevisionSource } from "@aicr/plugin-sdk/contracts/source";
import type { StateStore } from "@aicr/plugin-sdk/contracts/storage";
import type { ReviewPipelineOptions, ReviewRunRecord } from "@aicr/review";
import type { BackgroundBudgetLedger, EffectiveWorkspacePlatformConfig, ModelCapacityLedger } from "@aicr/runtime";

import type { BackgroundReplies } from "./background-replies.js";
import { BACKGROUND_MODEL_DEFERRED, createBudgetedBackgroundModel, type BackgroundModelPrice } from "./budgeted-model.js";
import { knowledgeChangeIdentity, temporaryKnowledgeIdentity, temporaryKnowledgeWindow } from "./knowledge-scopes.js";

const MAX_EVIDENCE_BYTES = 64 * 1024;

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
  return async ({ run, changedPaths, knowledgeInput }, baseCall) => {
    const call = { ...baseCall, scope: { ...baseCall.scope, runId: run.runId, rootRunId: run.runId } };
    const binding = input.authorize(run, call);
    const workspaceUid = run.workspaceUid;
    const config = input.resolveConfig(workspaceUid);
    const repository = {
      repo: run.revisions.repositoryId,
      ...(run.revisions.repositoryPath ? { repositoryPath: run.revisions.repositoryPath } : {}),
    };
    const sourceRevision = run.revisions.headRevision;
    const status = await input.source.changeStatus?.({
      ...repository,
      changeRef: makeSourceRef(config?.knowledge.trusted_integration_ref ?? "refs/heads/main", sourceRevision, workspaceUid),
    }, call);
    const isFork = run.revisions.isFork === true || run.intent.isFork === true;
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
    const base = run.revisions.diffBaseRevision ?? run.revisions.baseRevision;
    const patch = await input.source.diff({
      ...repository, ...(base ? { base } : {}), head: sourceRevision, limit: { currency: "USD", maxBytes: MAX_EVIDENCE_BYTES },
    }, call);
    const patchText = input.readBody(patch.id)?.toString("utf8") ?? "";
    const visiblePaths = new Set(patchText.split(/\r?\n/u).flatMap((line) => {
      const match = /^(?:\+\+\+ b\/|--- a\/|Index: )([^\t]+)$/u.exec(line);
      return match ? [match[1]!] : [];
    }));
    const obligations: KnowledgeObligation[] = [];
    for (const path of changedPaths) {
      if (!visiblePaths.has(path)) continue;
      obligations.push({
        id: `changed-${obligations.length + 1}`,
        question: `What project knowledge does the pinned change to ${path} confirm, invalidate or introduce?`,
        sourceRefs: [{ ...patch, id: digestStructured([patch.digest, path]), scope, path, revision: sourceRevision }],
        relationType: "project_rule",
      });
    }

    const judge = createLlmWikiJudge({
      modelRef: config?.knowledge.maintenance_chain ?? "",
      scope, purpose: isUnmerged ? "temporary" : "formal", patch: patchText,
      provider: config?.knowledge.maintenance_chain
        ? createBudgetedBackgroundModel({ ...input, workspaceUid, purpose: "maintenance", config: config.background_budget, workspaceConfig: config,
          beforeSend: (scope) => { input.authorize(run, scope); } })
        : { async complete() { throw createSdkError(ErrorCode.QuotaExceeded, BACKGROUND_MODEL_DEFERRED); } },
    });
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
        changedPaths, obligations, hitEntryIds: isUnmerged ? [] : knowledgeInput?.entryIds ?? [],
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
}

import type { WorkspaceUid } from "@aicr/plugin-sdk";

export interface KnowledgeScopeInput {
  readonly workspaceUid: WorkspaceUid;
  readonly purpose: "formal" | "temporary";
  readonly permissionDomain: string;
  readonly repositoryId: string;
  readonly changeIdentity?: string;
  readonly changeOpenSeq?: number;
  readonly revisionWindow?: string;
  readonly runId?: string;
  readonly forkRunOnly?: boolean;
}

/**
 * Deterministic scope key isolating knowledge by workspace, purpose (formal vs
 * temporary unmerged), permission domain, repository, change identity, and
 * run-only boundary for untrusted fork PRs.
 */
export function buildKnowledgeScopeKey(input: KnowledgeScopeInput): string {
  const base = [input.workspaceUid, input.purpose, input.permissionDomain, input.repositoryId].map(encodeURIComponent).join(":");
  if (input.purpose === "formal") {
    return base;
  }
  const changePart = `${encodeURIComponent(input.changeIdentity ?? "adhoc")}#open${input.changeOpenSeq ?? 1}`;
  const window = input.revisionWindow ? `:window:${encodeURIComponent(input.revisionWindow)}` : "";
  if (input.forkRunOnly && input.runId) {
    return `${base}:tmp:${changePart}${window}:run:${encodeURIComponent(input.runId)}`;
  }
  return `${base}:tmp:${changePart}${window}`;
}

export {
  KnowledgeMaintenanceEngine,
  makeSourceRef,
  readTemporaryScope,
  reconcileTemporaryScopes,
  sweepTemporaryKnowledge,
  TEMP_SCOPE_COLLECTION,
  RuntimeDiagnosticsStore,
  type KnowledgeMaintenanceOptions,
  type ReviewKnowledgeDelta,
  type RuntimeDiagnosticCard,
  type TemporaryScopeRecord,
} from "./maintenance.js";

export { findWikiUpdates, type WikiUpdateVersion } from "./update-opportunities.js";

export {
  computeAuditCoverageMetrics,
  computeKnowledgeLearningImpact,
  computeLongTermUpdateGain,
  computeMarginalContribution,
  createWeightedRrfFusionPolicy,
  detectSharedKnowledgeGap,
  evaluateMetamorphicSuite,
  evaluateMultiKbSchemes,
  localizeKnowledgeLoss,
  PeriodicPartitionedAuditScheduler,
  queryMultiKnowledgeBases,
  runExternalScorerPlugin,
  sampleKnowledgeEvaluations,
  type AuditCoverageMetrics,
  type AuditCycleRecord,
  type AuditSourceUnit,
  type AuditSourceSlice,
  type AuditUnitReceipt,
  type KnowledgeLearningImpactResult,
  type KnowledgeLossLocalizationInput,
  type KnowledgeLossStage,
  type KnowledgeSamplingDecision,
  type MetamorphicCaseResult,
  type MultiKbSchemeComparisonRow,
  type MultiKbSchemeInput,
  type RrfFusionConfig,
  type UpdateOpportunityObservation,
} from "./multi-kb-and-eval.js";

export {
  KnowledgeStrategyOptimizer,
  type KnowledgeCanary,
  type KnowledgeCanaryDecision,
  type KnowledgePolicyBounds,
  type KnowledgeRetrievalParameters,
  type KnowledgeRetrievalPolicy,
} from "./retrieval-strategy.js";

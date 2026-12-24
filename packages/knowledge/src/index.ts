import type { WorkspaceUid } from "@aicr/plugin-sdk";

export interface KnowledgeScopeInput {
  readonly workspaceUid: WorkspaceUid;
  readonly purpose: "formal" | "temporary";
  readonly permissionDomain: string;
  readonly repositoryId: string;
  readonly changeIdentity?: string;
  readonly changeOpenSeq?: number;
  readonly runId?: string;
  readonly forkRunOnly?: boolean;
}

/**
 * Deterministic scope key isolating knowledge by workspace, purpose (formal vs
 * temporary unmerged), permission domain, repository, change identity, and
 * run-only boundary for untrusted fork PRs.
 */
export function buildKnowledgeScopeKey(input: KnowledgeScopeInput): string {
  const base = `${input.workspaceUid}:${input.purpose}:${input.permissionDomain}:${input.repositoryId}`;
  if (input.purpose === "formal") {
    return base;
  }
  const changePart = `${input.changeIdentity ?? "adhoc"}#open${input.changeOpenSeq ?? 1}`;
  if (input.forkRunOnly && input.runId) {
    return `${base}:tmp:${changePart}:run:${input.runId}`;
  }
  return `${base}:tmp:${changePart}`;
}

export {
  KnowledgeMaintenanceEngine,
  makeSourceRef,
  RuntimeDiagnosticsStore,
  type KnowledgeMaintenanceOptions,
  type ReviewKnowledgeDelta,
  type RuntimeDiagnosticCard,
  type TemporaryScopeRecord,
} from "./maintenance.js";

export {
  computeAuditCoverageMetrics,
  computeLongTermUpdateGain,
  computeMarginalContribution,
  createWeightedRrfFusionPolicy,
  detectSharedKnowledgeGap,
  evaluateMetamorphicSuite,
  KnowledgeStrategyOptimizer,
  PeriodicPartitionedAuditScheduler,
  queryMultiKnowledgeBases,
  runExternalScorerPlugin,
  sampleKnowledgeEvaluations,
  type AuditCoverageMetrics,
  type AuditCycleRecord,
  type AuditSourceUnit,
  type AuditUnitReceipt,
  type KnowledgePolicyBounds,
  type KnowledgeRetrievalPolicy,
  type KnowledgeSamplingDecision,
  type MetamorphicCaseResult,
  type RrfFusionConfig,
  type UpdateOpportunityObservation,
} from "./multi-kb-and-eval.js";

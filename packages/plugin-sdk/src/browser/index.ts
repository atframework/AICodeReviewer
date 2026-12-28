/**
 * Browser-safe SDK surface (`@aicr/plugin-sdk/browser`).
 * Strictly ZERO Node.js built-in imports so dashboard bundles never pull server
 * drivers, filesystem helpers, or crypto modules.
 */

export type LocaleCode = "zh-CN" | "en";
export type * from "../contracts/hook-trials.js";
export type * from "../contracts/diagram-feedback.js";
export type * from "../contracts/diagram-view.js";
export type { DiagramKind, DiagramFormat, DiagramPanel, DiagramEdge, DiagramNode } from "../contracts/diagram.js";
export type { HookPerformanceView, HookPerformanceRow, HookPerformancePeriod } from "../contracts/hook-performance.js";
export type {
  AdminAuditEntry, AdminAuditInput, AdminAuditType, AdminDiagnosticsPage, AdminDiagnosticsQuery,
  AdminIssueAnalysis, AdminIssueAssessment, AdminIssueCard, AdminIssueCategory, AdminIssueDisposition, AdminIssueLookup,
  AdminIssueSignal, AdminIssueStatus, AdminIssueSummary, AdminIssueUpdate,
} from "../contracts/admin-diagnostics.js";

export type {
  AdminFeedbackItem, AdminFeedbackReview, AdminFeedbackSummary, AdminFeedbackView, FeedbackCategory,
} from "../contracts/admin-feedback.js";

export type AdminFieldKind =
  | "text"
  | "number"
  | "boolean"
  | "select"
  | "multiselect"
  | "binding_ref"
  | "secret_ref"
  | "template_ref"
  | "json";

export interface AdminFieldSpec {
  readonly key: string;
  readonly kind: AdminFieldKind;
  readonly labelKey: string;
  readonly helpKey?: string;
  readonly required?: boolean;
  readonly options?: readonly { readonly value: string; readonly labelKey: string }[];
  readonly bindingPort?: string;
  readonly min?: number;
  readonly max?: number;
}

export interface AdminCardSpec {
  readonly id: string;
  readonly titleKey: string;
  readonly section: "overview" | "live" | "plugins" | "templates" | "skills" | "knowledge" | "context" | "metrics";
  readonly metrics: readonly {
    readonly key: string;
    readonly labelKey: string;
    readonly unit?: "count" | "percent" | "ms" | "bytes" | "tokens" | "usd_micros";
  }[];
}

export interface AdminActionSpec {
  readonly id: string;
  readonly labelKey: string;
  readonly permission: string;
  readonly requiresPreview: boolean;
  readonly dangerous?: boolean;
}

export interface AdminContributionView {
  readonly pluginId: string;
  readonly manifestId?: string;
  readonly kind?: "builtin" | "hosted";
  readonly status?: "registered" | "mounted";
  readonly workspaceUid?: string;
  readonly mountedWorkspaces?: readonly string[];
  readonly provides?: readonly string[];
  readonly instanceId?: string;
  readonly installationId?: string;
  readonly version: string;
  readonly fields: readonly AdminFieldSpec[];
  readonly cards: readonly AdminCardSpec[];
  readonly actions: readonly AdminActionSpec[];
}

export const PluginDataAction = {
  Uninstall: "uninstall",
} as const;
export const PluginDataPermission = {
  Read: "plugin-data:read",
  Uninstall: "plugin-data:uninstall",
} as const;

export interface AdminPluginDataRequest {
  readonly action: typeof PluginDataAction.Uninstall;
  readonly installationId: string;
}

export interface AdminPluginDataPreview extends AdminPluginDataRequest {
  readonly expectedVersion: number;
  readonly fingerprint: string;
  readonly datasets?: readonly { readonly id: string; readonly retentionDays: number }[];
}

export interface AdminPluginDataOperation {
  readonly request: AdminPluginDataPreview & { readonly operationId: string };
  readonly state: "uninstalled";
  readonly uninstalledAt: number;
  readonly datasets?: readonly { readonly id: string; readonly purgeAt: number }[];
}

export interface EvaluationArmSummary {
  readonly kind: "knowledge_retrieval" | "knowledge_member_removal" | "knowledge_empty_audit" | "knowledge_agreement_audit" |
    "knowledge_update_ablation" | "knowledge_update_review" | "knowledge_full_review" | "skill_selection" | "skill_common_audit" |
    "skill_full_review" | "skill_improvement" | "specialist_shadow" | "knowledge_external_score" | "knowledge_packing_trial" |
    "knowledge_packing_validation";
  readonly arm: string;
  readonly comparable: number;
  readonly unavailable: number;
  readonly baselineOnly: number;
  readonly candidateOnly: number;
  readonly shared: number;
  readonly elapsedMs: number;
  readonly unavailableReasons?: Readonly<Partial<Record<"incomplete" | "version_changed" | "selector_unavailable" | "deadline" | "budget" |
    "interactive" | "tool_policy" | "knowledge_unavailable", number>>>;
  readonly auditedObligations?: number;
  readonly missedByBoth?: number;
  readonly unresolvedObligations?: number;
  readonly packingChecks?: number;
  readonly packingOmissions?: number;
  readonly noGuidance?: number;
  readonly filteredGuidance?: number;
  readonly independentObservations?: number;
  readonly removedMember?: boolean;
  readonly updateOpportunities?: number;
  readonly updatesRetrieved?: number;
  readonly updatesEligible?: number;
  readonly metricNumerator?: number;
  readonly metricDenominator?: number;
  readonly metricUnknown?: number;
}

export interface EvaluationSampleCounts {
  readonly reviews: number;
  readonly pinnedChanges: number;
  readonly verifiedChecks: number;
}

export interface SkillRoutingSchemeRow {
  readonly groupId: string;
  readonly label: string;
  readonly retrievalMode: string;
  readonly retrievalModel: string;
  readonly selectorModel: string;
  readonly reviews: number;
  readonly audited: number;
  readonly recallDeltaText: string;
  readonly insufficientEvidence?: boolean;
}

export interface SkillRoutingDashboardView {
  readonly workspaceUid: string;
  readonly windowLabel: string;
  readonly configVersion: string;
  readonly routingEnabled: boolean;
  readonly defaultRoutingPercent: number;
  readonly effectiveRoutingPercent: number;
  readonly configSource: "default" | "workspace";
  readonly totalReviews: number;
  readonly uniqueChanges: number;
  readonly routingReviews: number;
  readonly rulesReviews: number;
  readonly auditedReviews: number;
  readonly validLabels: number;
  readonly costDeltaStatus: "exact" | "pending" | "unknown";
  readonly costDeltaText?: string;
  readonly srmDetected: boolean;
  readonly srmPValue: number | null;
  readonly ciLower95: number | null;
  readonly ciUpper95: number | null;
  readonly schemes: readonly SkillRoutingSchemeRow[];
  readonly weightedMiss: {
    readonly comparableRuns: number;
    readonly auditedRuns: number;
    readonly diffAudited: number;
    readonly diffMissed: number;
    readonly diffSampleProb: number;
    readonly sameAudited: number;
    readonly sameMissed: number;
    readonly sameSampleProb: number;
    readonly estimatedMissRate: number | null;
  };
}

export interface KnowledgeSchemeData {
  readonly schemeId: string;
  readonly label: string;
  readonly detectedDefectIds: readonly string[];
  readonly totalCostMicros: number | null;
  readonly medianLatencyMs: number | null;
  readonly totalTokens: number | null;
}

export interface KnowledgeComparisonDashboardView {
  readonly workspaceUid: string;
  readonly purpose: string;
  readonly sampleSetId: string;
  readonly modelLabel: string;
  readonly snapshotLabel: string;
  readonly defaultBaselineId: string;
  readonly combinedSchemeId: string;
  readonly benchmarkDefectIds: readonly string[];
  readonly schemes: readonly KnowledgeSchemeData[];
  readonly learningImpact: {
    readonly status: "observing" | "insufficient_evidence" | "no_applicable_opportunities" | "confirmed_gain" | "no_gain" | "regressed";
    readonly uniqueOpportunities: number;
    readonly adoptedCorrectlyCount: number;
    readonly adoptionRate: number | null;
    readonly pairedAddedDefects: number;
    readonly pairedLostDefects: number;
    readonly pairedNetDefectDelta: number;
  };
  readonly instances: readonly {
    readonly backendId: string;
    readonly status: string;
    readonly version: string;
    readonly snapshotId?: string;
  }[];
  readonly strategyPolicy?: {
    readonly scopeKey: string;
    readonly policyVersion: number;
    readonly status: string;
    readonly topK: number;
    readonly rrfK: number;
    readonly packing: string;
    readonly canaryPercent?: number;
    readonly decisions: readonly {
      readonly trialId: string;
      readonly policyVersion: number;
      readonly reason: string;
      readonly decidedAt: number;
    }[];
  };
}

export interface WorkspaceOperationsView {
  readonly knowledgeBudgetMode?: "unlimited" | "shared";
  readonly disk?: { readonly totalBytes: number; readonly availableBytes: number };
  readonly skillEvaluationSamples?: EvaluationSampleCounts;
  readonly skillRouting?: SkillRoutingDashboardView;
  readonly knowledgeComparison?: KnowledgeComparisonDashboardView;
  readonly budget: {
    readonly utcDate: string;
    readonly currency: string;
    readonly formalSettledMicros: number;
    readonly formalSettledCalls?: number;
    readonly availableForPurposeMicros?: Readonly<Record<string, number>>;
    readonly totalBackgroundLimitMicros: number;
    readonly backgroundSettledMicros: number;
    readonly backgroundReservedMicros: number;
    readonly carriedBackgroundReservedMicros: number;
    readonly unknownCostCalls: number;
  };
  readonly retention: { readonly pending: number; readonly verified: number; readonly days: number };
  readonly modelCapacity?: {
    readonly modelSlots: number;
    readonly formal: number;
    readonly waiting: number;
    readonly maintenance: number;
    readonly evaluation: number;
    readonly experiment: number;
  };
  readonly evaluation?: readonly EvaluationArmSummary[];
  readonly audits?: readonly {
    readonly repository: string;
    readonly revision: string;
    readonly unitCoverage: number | null;
    readonly verifiedUnits: number;
    readonly totalUnits: number;
    readonly blockedBudgetUnits: number;
    readonly cycleId?: string;
    readonly trustedRef?: string;
    readonly sourceKind?: string;
    readonly refreshedAt?: number;
    readonly updatedAt?: number;
    readonly nextDueAt?: number;
    readonly failedUnits?: number;
    readonly pendingUnits?: number;
    readonly blockedDeniedUnits?: number;
    readonly emptyUnits?: number;
    readonly verified?: readonly { readonly unitId: string; readonly path: string; readonly facts: number }[];
    readonly failures?: readonly { readonly unitId: string; readonly path: string; readonly state: string; readonly reason: string }[];
    readonly sourceCheckedUnits: number;
    readonly verifiedBytes: number;
    readonly totalBytes: number;
    readonly verifiedPartitions: number;
    readonly totalPartitions: number;
    readonly obligationsChecked: number;
    readonly obligationsTotal: number;
  }[];
}

export interface SkillSuggestionSummary {
  readonly suggestionId: string;
  readonly kind: string;
  readonly status: string;
  readonly rationale: string;
}

export interface AdminSessionView {
  readonly authenticated: boolean;
  readonly authMode?: "cookie" | "bearer";
  readonly principal?: {
    readonly domain: string;
    readonly externalId: string;
    readonly displayName: string;
  };
  readonly role?: string;
  readonly workspaces: readonly string[];
  readonly expiresAt?: number | null;
}

export interface AdminMountedRouteView {
  readonly method: string;
  readonly path: string;
  readonly workspaceId?: string;
  readonly instanceId?: string;
  readonly contributionId: string;
  readonly authMode?: string;
  readonly scope: "shared" | "workspace";
}

export interface AdminTemplateView {
  readonly owner: string;
  readonly name: string;
  readonly locales: readonly string[];
  readonly parityOk: boolean;
  readonly previews?: Readonly<Record<string, string>>;
}

export interface AdminOverviewView {
  readonly scope?: "workspace";
  readonly workspaceUid: string;
  readonly activeGeneration: string | null;
  readonly configBaselineVersion: string;
  readonly health: {
    readonly status: "ok" | "draining";
    readonly schemaVersion: string;
    readonly configLoaded: boolean;
    readonly storageBackend: string;
    readonly mountedRouteCount: number;
    readonly authorizedWorkspaceCount: number;
  };
  readonly runs: {
    readonly total: number;
    readonly queued: number;
    readonly running: number;
    readonly completed: number;
    readonly failed: number;
    readonly cancelled: number;
    readonly successRate: number | null;
    readonly totalFindings: number;
    readonly recent: readonly {
      readonly runId: string;
      readonly workspaceUid?: string;
      readonly repositoryId: string;
      readonly targetId: string;
      readonly status: string;
      readonly findingsCount: number;
      readonly createdAt: number;
      readonly updatedAt: number;
    }[];
  };
  readonly queue: {
    readonly queued: number;
    readonly leased: number;
    readonly running: number;
    readonly retrying: number;
    readonly dead: number;
    readonly completed: number;
  };
  readonly capacity: {
    readonly modelSlots: number;
    readonly formal: number;
    readonly waiting: number;
    readonly maintenance: number;
    readonly evaluation: number;
    readonly experiment: number;
    readonly reviewWorkers: number;
  };
  readonly budget: {
    readonly utcDate: string;
    readonly currency: string;
    readonly formalSettledMicros: number;
    readonly totalBackgroundLimitMicros: number;
    readonly backgroundSettledMicros: number;
    readonly backgroundReservedMicros: number;
    readonly unknownCostCalls: number;
  };
  readonly alerts: readonly {
    readonly level: "info" | "warn" | "error";
    readonly code: string;
    readonly detail: string;
    readonly workspaceUid?: string;
    readonly repositoryId?: string;
    readonly count?: number;
  }[];
}

export interface AdminGlobalOverview extends Omit<AdminOverviewView, "scope" | "workspaceUid" | "capacity" | "budget"> {
  readonly scope: "all";
  readonly costs: readonly { readonly currency: string; readonly formalSettledMicros: number }[];
}

export interface WorkspaceFootprint {
  at: number;
  partial: boolean;
  bytes: Record<"repository" | "knowledge" | "config" | "improvement" | "artifacts" | "replay" | "logs" | "cache" | "other", number>;
  total: number;
  previous?: number;
  history?: { at: number; bytes: number }[];
  logical?: { knowledge: number; improvement: number; config: number };
  repositories?: { id: string; bytes: number }[];
}

export interface WorkspaceUsage {
  projects?: { id: string; runs: WorkspaceUsage["runs"]; tokens: WorkspaceUsage["tokens"]; last?: { at: number; status: string } }[];
  runs: { total: number; completed: number; failed: number; running: number; queued: number; cancelled: number;
    lgtm: number; findings: number; durationMs: number; timed: number; severity: Record<"critical" | "high" | "medium" | "low", number> };
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number; missing: number;
    costMicros: Record<string, number>; unknownCost: number };
  trend: { runs: number; tokens: number }[];
  storage?: WorkspaceFootprint;
  polls: { repo: string; interval: number; at?: number; lastSuccess?: number; latest?: number; cursor?: number; reason?: string;
    discovered: number; reviewed: number; filtered: number; cycles: number;
    history: { change: number; status: string; runId?: string }[] }[];
}

export interface WorkspacePage {
  workspaces: readonly AdminWorkspaceSummaryView[];
  total: number;
  page: number;
  pages: number;
  sampledAt: number;
  totals: { runs: number; tokens: number; bytes: number; measured: number };
  sharedBytes?: number;
  measuring: boolean;
}

export interface AdminWorkspaceSummaryView {
  readonly usage?: WorkspaceUsage;
  readonly trustedIntegrationRef?: string;
  readonly workspaceId: string;
  readonly language: LocaleCode;
  readonly repositories: readonly { readonly kind: "git" | "svn" | "p4"; readonly id: string }[];
  readonly modelChain: {
    readonly primary: string;
    readonly fallbacks: readonly string[];
    readonly specialistChains: Readonly<Record<string, string>>;
  };
  readonly primaryKb: string;
  readonly enabledKbs: readonly string[];
  readonly outputChannelCount: number;
  readonly enabledOutputChannelCount: number;
  readonly webhookProviders: readonly string[];
  readonly lastRun?: {
    readonly runId: string;
    readonly status: string;
    readonly repositoryId: string;
    readonly targetId: string;
    readonly updatedAt: number;
  } | null;
}

export type { AdminAnalyticsView, AdminPoolView, ModelTelemetryRow, ModelQualityRow, AdminSearchView } from "../contracts/admin-analytics.js";

export interface AdminModelsView {
  readonly chains?: readonly {
    readonly name: string;
    readonly maxAttempts: number;
    readonly candidates: readonly { readonly binding: string; readonly reasoningEffort?: string; readonly maxOutputTokens?: number }[];
  }[];
  readonly evaluations?: readonly { readonly dimension: string; readonly id: string; readonly chain: string; readonly weight: number }[];
  readonly workspaceUid: string;
  readonly bindings: readonly {
    readonly alias: string;
    readonly provider: string;
    readonly endpoint: string;
    readonly model: string;
    readonly pool: string;
    readonly supportedReasoningEfforts?: readonly string[];
    readonly contextWindow?: number;
    readonly maxInputTokens?: number;
    readonly maxOutputTokens?: number;
    readonly capabilitySource?: string;
    readonly capabilityVersion?: string;
    readonly capabilityFetchedAt?: number;
    readonly capabilityExpiresAt?: number;
    readonly capabilityConflict?: boolean;
    readonly authorizedForWorkspace: boolean;
    readonly workspaces: readonly string[];
    readonly pricing: {
      readonly inputPerMTokMicros: number;
      readonly outputPerMTokMicros: number;
      readonly cacheReadPerMTokMicros?: number;
      readonly cacheWritePerMTokMicros?: number;
    };
    readonly credentialEnv?: string;
    readonly credentialInjected: boolean;
  }[];
  readonly slots: readonly {
    readonly slot: string;
    readonly tier: "complex" | "simple";
    readonly chain?: string;
    readonly binding: string | null;
    readonly fallbacks?: readonly string[];
    readonly source: "default" | "workspace";
  }[];
}

export interface AdminReviewSummary {
  readonly status?: "queued" | "running" | "completed" | "cancelled" | "failed";
  readonly verdict: "lgtm" | "findings" | "partial" | "failed" | "cancelled" | "skipped" | "unavailable" | "pending";
  readonly total: number;
  readonly severity: Readonly<Record<"critical" | "high" | "medium" | "low", number>>;
  readonly reportId?: string;
  readonly delivery?: "pending" | "published" | "partial" | "failed" | "unknown" | "none";
  readonly round?: number;
  readonly changes?: { readonly added: number; readonly retained: number; readonly absent: number };
}

export interface AdminReviewFilter {
  readonly verdict?: string;
  readonly severity?: string;
  readonly minIssues?: number;
  readonly maxIssues?: number;
  readonly sort?: string;
  readonly query?: string;
  readonly offset?: number;
}

export interface AdminIngressEventView {
  readonly review?: AdminReviewSummary;
  readonly eventId: string;
  readonly at: number;
  /** Time from route match to the ingress decision. Older events omit this field. */
  readonly durationMs?: number;
  readonly workspaceUid: string;
  readonly scope: "shared" | "workspace";
  readonly method: string;
  readonly path: string;
  readonly provider: string;
  readonly instanceId: string;
  readonly repositoryId?: string;
  readonly eventType?: string;
  readonly status: "accepted" | "deduplicated" | "ignored" | "rejected";
  readonly reasonCode?: string;
  readonly runId?: string;
  readonly httpStatus: number;
}

export interface AdminQueueJobView {
  readonly review?: AdminReviewSummary;
  readonly jobId: string;
  readonly topic: string;
  readonly workspace: string;
  readonly key: string;
  readonly status: "queued" | "leased" | "running" | "retrying" | "dead" | "completed" | "cancelled";
  readonly attempts: number;
  readonly priority: number;
  readonly dueAt: number;
  readonly leaseExpiresAt?: number | null;
  readonly lastReason?: string | null;
  readonly updatedAt?: number;
  readonly runId?: string;
}

export interface AdminQueueView {
  readonly workspaceUid: string;
  readonly total?: number;
  readonly summary: {
    readonly queued: number;
    readonly leased: number;
    readonly running: number;
    readonly retrying: number;
    readonly dead: number;
    readonly completed: number;
  };
  readonly items: readonly AdminQueueJobView[];
  readonly canManage: boolean;
}

export interface AdminConfigHistoryEntryView {
  readonly generation: string;
  readonly revision: number;
  readonly digest: string;
  readonly publishedAt: number;
  readonly payloadKeys: readonly string[];
}

export interface AdminConfigHistoryView {
  readonly activeGeneration: string | null;
  readonly configBaselineVersion: string;
  readonly items: readonly AdminConfigHistoryEntryView[];
  readonly next?: string;
}

export type BrowserLocaleDictionary = Readonly<Record<string, string>>;

export function formatLocalizedMessage(
  dictionary: BrowserLocaleDictionary,
  fallbackDictionary: BrowserLocaleDictionary,
  key: string,
  args: Readonly<Record<string, string | number | boolean>> = {},
): string {
  const template = dictionary[key] ?? fallbackDictionary[key] ?? key;
  return template.replace(/\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/gu, (_m, argKey: string) =>
    args[argKey] !== undefined ? String(args[argKey]) : `{{${argKey}}}`,
  );
}

export const BrowserStatusCode = {
  Ok: "ok",
  Denied: "denied",
  Conflict: "conflict",
  Expired: "expired",
  NotFound: "not_found",
  InvalidContract: "invalid_contract",
} as const;

export type BrowserStatusCode = (typeof BrowserStatusCode)[keyof typeof BrowserStatusCode];

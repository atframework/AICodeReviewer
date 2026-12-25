/**
 * Browser-safe SDK surface (`@aicr/plugin-sdk/browser`).
 * Strictly ZERO Node.js built-in imports so dashboard bundles never pull server
 * drivers, filesystem helpers, or crypto modules.
 */

export type LocaleCode = "zh-CN" | "en";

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
  readonly skillEvaluationSamples?: EvaluationSampleCounts;
  readonly skillRouting?: SkillRoutingDashboardView;
  readonly knowledgeComparison?: KnowledgeComparisonDashboardView;
  readonly budget: {
    readonly utcDate: string;
    readonly currency: string;
    readonly formalSettledMicros: number;
    readonly formalSettledCalls?: number;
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

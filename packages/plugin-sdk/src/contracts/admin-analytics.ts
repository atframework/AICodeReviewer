import type { AdminFeedbackSummary } from "./admin-feedback.js";

/** Browser-safe aggregates. All ratios are fractions. Unknown measurements remain null. */
export interface ModelTelemetryRow {
  readonly provider: string;
  readonly model: string;
  readonly reasoningEffort: string | null;
  readonly calls: number;
  readonly decisions: number;
  readonly successes: number;
  readonly failures: number;
  readonly successRate: number;
  readonly errorRate: number;
  readonly rateLimitRate: number;
  readonly fallbackRate: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly reasoningTokens: number | null;
  readonly contentTokens: number | null;
  readonly cacheReadTokens: number | null;
  readonly cacheWriteTokens: number | null;
  readonly cacheHitRate: number | null;
  readonly truncationRate: number;
  readonly continuations: number;
  readonly costMicros: number | null;
  readonly pendingCostCalls: number;
}

export interface ModelQualityRow {
  readonly dimension: string;
  readonly role: string;
  readonly complexity: string | null;
  readonly candidateId: string | null;
  readonly requestedChain: string;
  readonly provider: string | null;
  readonly model: string;
  readonly reasoningEffort: string | null;
  readonly mixedFallback: boolean;
  readonly samples: number;
  readonly comparable: number;
  readonly agreements: number;
  readonly confirmed: number;
  readonly falsePositive: number;
  readonly duplicate: number;
  readonly fallbackRate: number;
}

export interface AdminPoolView {
  readonly pool: string;
  readonly active: number;
  readonly priorityWaiting: number;
  readonly quotaRemaining: number | null;
  readonly paused: boolean;
  readonly resumeAt?: number | undefined;
  readonly probeRequired: boolean;
  readonly reason?: string | undefined;
  readonly deferrals: Readonly<Record<string, number>>;
  readonly priority?: { readonly purpose: string; readonly role: string; readonly complexity: string };
}

export interface AdminAnalyticsView {
  readonly from: number;
  readonly to: number;
  readonly models: readonly ModelTelemetryRow[];
  readonly quality: readonly ModelQualityRow[];
  readonly pools: readonly AdminPoolView[];
  readonly evaluations: readonly {
    readonly dimension: string;
    readonly candidateId: string;
    readonly weight: number;
    readonly requestedChain: string;
    readonly assigned: number;
    readonly admitted: number;
    readonly sent: number;
    readonly completed: number;
    readonly comparable: number;
    readonly deferred: number;
    readonly strategy: string;
    readonly tierErrors: number;
    readonly missed: number;
    readonly extra: number;
    readonly unresolved: number;
  }[];
  readonly workspaces: readonly {
    readonly workspaceUid: string;
    readonly reviews: number;
    readonly suggestions: number;
    readonly auditProgress: number | null;
    readonly feedback: number;
    readonly feedbackSummary: AdminFeedbackSummary;
    readonly openIssues: number;
  }[];
}

export interface AdminSearchView {
  readonly workspaceUid: string;
  readonly enabled: boolean;
  readonly available: boolean;
  readonly expectedVersion: string;
  readonly repositories: number;
  readonly indexedRepositories: number;
  readonly snapshotReuse: number;
  readonly searches: number;
  readonly fallbacks: number;
}

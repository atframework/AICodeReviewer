export type FeedbackCategory = "confirmed" | "false_positive" | "duplicate" | "missed" | "fixed" | "harmful" | "comment";

export interface AdminFeedbackItem {
  readonly id: string;
  readonly version: number;
  readonly status: "pending" | "classified" | "needs_review" | "reviewed" | "withdrawn" | "ignored"
    | "unauthorized" | "pending_permission" | "unresolved" | "budget_deferred" | "model_failed";
  readonly provider: string;
  readonly text: string;
  readonly at: number;
  readonly runId?: string;
  readonly reportId?: string;
  readonly repositoryId?: string;
  readonly revision?: string;
  readonly findingId?: string;
  readonly category?: FeedbackCategory;
  readonly confidence?: number;
  readonly reason?: string;
  readonly model?: string;
  readonly threshold: number;
  readonly disputed?: boolean;
  readonly originalCategory?: FeedbackCategory;
}

export interface AdminFeedbackSummary {
  readonly messages: number;
  readonly findings: number;
  readonly withFeedback: number;
  readonly unanswered: number;
  readonly needsReview: number;
  readonly disputed: number;
  readonly confirmed: number;
  readonly falsePositive: number;
  readonly duplicate: number;
  readonly missed: number;
  readonly fixed: number;
  readonly harmful: number;
  readonly sampleSize: number;
  readonly coverage: number | null;
  readonly confirmationRate: number | null;
  readonly falsePositiveRate: number | null;
  readonly duplicateRate: number | null;
  readonly costPerConfirmedMicros: number | null;
  readonly classificationCalls: number;
  readonly classificationUnknownCostCalls: number;
  readonly classificationKnownCostMicros: number | null;
  readonly classificationCostMicros: number | null;
  readonly classificationAccuracy: number | null;
  readonly classificationSamples: number;
  readonly corrections: number;
  readonly correctionRate: number | null;
  readonly independentOpinions: number;
  readonly missedSamples: number;
  readonly missedRate: number | null;
}

export interface AdminFeedbackView {
  readonly items: readonly AdminFeedbackItem[];
  readonly summary: AdminFeedbackSummary;
  readonly next?: string;
}

export interface AdminFeedbackReview {
  readonly expectedVersion: number;
  readonly action: "confirm" | "correct" | "ignore";
  readonly category?: FeedbackCategory;
  readonly findingId?: string;
}

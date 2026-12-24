import type { BodyRef, Call } from "../schemas/index.js";

export interface EvalCase {
  readonly caseId: string;
  readonly changeId: string;
  readonly familyId?: string;
  readonly runId?: string;
  readonly snapshotRef: string;
  readonly slot?: number;
  readonly inclusionProbability: number;
}

export interface CaseSet {
  readonly id: string;
  readonly purpose: "skill_selection" | "skill_paired" | "skill_ablation" | "knowledge_retrieval" | "knowledge_paired" | "knowledge_update" | "metamorphic";
  readonly experimentVersion: string;
  readonly seed: string;
  readonly cases: readonly EvalCase[];
}

export interface Trial {
  readonly trialId: string;
  readonly caseId: string;
  readonly changeId: string;
  readonly arm: string;
  readonly status: "completed" | "failed" | "skipped" | "incomparable" | "cancelled";
  readonly reasonCode?: string;
  readonly outputRef?: string;
  readonly usageRefs: readonly string[];
  readonly costMicros?: number;
  readonly durationMs: number;
  readonly data?: Readonly<Record<string, unknown>>;
}

export interface MetricPoint {
  readonly key: string;
  readonly version: string;
  readonly numerator: number;
  readonly denominator: number;
  readonly value: number | null;
  readonly unit: "ratio" | "count" | "ms" | "usd_micros";
  readonly unknownCount?: number;
}

export interface Metrics {
  readonly trialId: string;
  readonly scorerId: string;
  readonly metricVersion: string;
  readonly points: readonly MetricPoint[];
  readonly comparable: boolean;
  readonly reasonCode?: string;
}

export interface Comparison {
  readonly experimentVersion: string;
  readonly arms: readonly string[];
  readonly independentChanges: number;
  readonly reviewCount: number;
  readonly labeledCount: number;
  readonly deltas: readonly {
    readonly key: string;
    readonly delta: number | null;
    readonly ciLow95?: number | null;
    readonly ciHigh95?: number | null;
    readonly insufficientSamples: boolean;
  }[];
  readonly totalCostMicros: number;
}

export interface EvalLabels {
  readonly caseId: string;
  readonly checklistIds: readonly string[];
  readonly confirmedDefectIds: readonly string[];
  readonly notes?: string;
}

export interface Scorer {
  score(input: { readonly trial: Trial; readonly labels: EvalLabels }, call: Call): Promise<Metrics>;
}

export interface Evaluator extends Scorer {
  sample(input: { readonly cohort: string; readonly seed: string; readonly purpose: CaseSet["purpose"]; readonly experimentVersion: string }, call: Call): Promise<CaseSet>;
  replay(input: { readonly caseSet: CaseSet; readonly arms: readonly string[] }, call: Call): Promise<readonly Trial[]>;
  compare(input: { readonly trials: readonly Trial[]; readonly metrics: readonly Metrics[] }, call: Call): Promise<Comparison>;
  export(id: string, call: Call): Promise<BodyRef>;
}

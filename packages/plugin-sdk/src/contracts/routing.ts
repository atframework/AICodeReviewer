import type { Call, Limit, Ref } from "../schemas/index.js";

export type RouteStage =
  | "admit"
  | "scope"
  | "evidence"
  | "classify"
  | "plan"
  | "score"
  | "select"
  | "reserve"
  | "escalate"
  | "retry"
  | "verify"
  | "deliver"
  | "assess"
  | "shadow";

export interface RouteDecision {
  readonly action: "pass" | "exclude" | "propose";
  readonly reasonCode: string;
  readonly evidenceIds: readonly string[];
  readonly proposals?: readonly unknown[];
}

export interface RoutePolicy {
  evaluate(
    input: {
      readonly stage: RouteStage;
      readonly facts: Readonly<Record<string, unknown>>;
      readonly candidates: readonly unknown[];
      readonly remaining: Limit;
    },
    call: Call,
  ): Promise<RouteDecision>;
}

export type SpecialistMode = "shadow" | "parallel" | "required";

export interface SpecialistRoleDescriptor {
  readonly roleId: string;
  readonly priority: number;
  readonly mode: SpecialistMode;
  readonly executor: "single_model" | "pi_subsession";
  readonly chain: string;
  readonly promptRef: string;
  readonly toolSet: readonly string[];
  readonly maxCalls: number;
  readonly timeoutMs: number;
  readonly conflicts: readonly string[];
  readonly dependsOnRoles?: readonly string[];
  /** Additional repository-relative globs from the admitted workspace policy. */
  readonly extraPaths?: readonly string[];
}

export interface SpecialistFinding {
  readonly id: string;
  readonly roleId: string;
  readonly file: string;
  readonly line: number;
  readonly endLine?: number;
  readonly severity: "info" | "low" | "medium" | "high" | "critical";
  readonly mechanism: string;
  readonly claim: string;
  readonly evidenceRefs: readonly string[];
  readonly rootCauseKey: string;
}

export interface SpecialistReport {
  readonly roleId: string;
  readonly state: "completed" | "skipped" | "failed" | "timed_out" | "cancelled";
  readonly findings: readonly SpecialistFinding[];
  readonly counterEvidence: readonly string[];
  readonly uncoveredScopes: readonly string[];
  readonly checkedRefs?: readonly Ref[];
  readonly usageRef?: string;
}

export interface Specialist {
  describe(call: Call): Promise<SpecialistRoleDescriptor>;
  match(input: { readonly facts: Readonly<Record<string, unknown>> }, call: Call): Promise<{ readonly matched: boolean; readonly signals: readonly string[]; readonly uncertain?: boolean }>;
  prepare(input: { readonly snapshotRef: Ref; readonly facts: Readonly<Record<string, unknown>> }, call: Call): Promise<{ readonly taskRef: Ref }>;
  parse(input: { readonly rawOutputRef: Ref }, call: Call): Promise<SpecialistReport>;
}

export interface PlanNode {
  readonly nodeId: string;
  readonly kind: "main" | "specialist" | "verify" | "join" | "compose";
  readonly roleId: string;
  readonly mode: SpecialistMode;
  readonly dependsOn: readonly string[];
  readonly evidenceRef?: Ref & { readonly line?: number; readonly roleId?: string; readonly dependsOn?: readonly string[] };
}

export interface ReviewPlan {
  readonly planVersion: number;
  readonly nodes: readonly PlanNode[];
  readonly skippedRoles: readonly { readonly roleId: string; readonly reasonCode: string }[];
  readonly limitExceptions?: readonly { readonly roleId: string; readonly reasonCode: "required" | "high_risk" }[];
  readonly skillChoices?: Readonly<Record<string, readonly string[]>>;
  readonly revisionBasisRef?: Ref & { readonly line?: number; readonly roleId?: string; readonly dependsOn?: readonly string[] };
}

export interface Planner {
  propose(input: {
    readonly facts: Readonly<Record<string, unknown>>;
    readonly roles: readonly SpecialistRoleDescriptor[];
    /** Preserve dispatched checks when the main reviewer requests additional coverage. */
    readonly current?: ReviewPlan;
    readonly catalogs?: Readonly<Record<string, readonly string[]>>;
  }, call: Call): Promise<ReviewPlan>;
  revise(input: { readonly current: ReviewPlan; readonly newEvidenceRef: Ref & { readonly line?: number; readonly roleId?: string; readonly dependsOn?: readonly string[] }; readonly catalogs?: Readonly<Record<string, readonly string[]>> }, call: Call): Promise<ReviewPlan>;
}

export interface Joiner {
  group(reports: readonly SpecialistReport[], call: Call): Promise<readonly { readonly rootCauseKey: string; readonly findings: readonly SpecialistFinding[] }[]>;
  verify(input: { readonly rootCauseKey: string; readonly finding: SpecialistFinding; readonly sourceRef: Ref }, call: Call): Promise<{ readonly verdict: "confirmed" | "refuted" | "pre_existing" | "insufficient"; readonly reasonCode: string; readonly evidenceRefs: readonly string[] }>;
  compose(input: { readonly verified: readonly SpecialistFinding[]; readonly uncovered: readonly string[] }, call: Call): Promise<{ readonly summaryMarkdown: string; readonly problems: readonly SpecialistFinding[] }>;
}

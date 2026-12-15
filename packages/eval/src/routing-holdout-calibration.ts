import { createHash } from "node:crypto";
import type { EvalExample, EvalExpectedProblem, EvalUnexpectedProblem } from "./index.js";

type Tier = "simple" | "complex";
type Policy = "simple" | "complex" | "routed";

export interface RoutingHoldoutExpectation {
  readonly workspace: string;
  readonly requiredTier: Tier;
  readonly replayable: boolean;
}

export interface RoutingHoldoutCase {
  readonly example: EvalExample;
  readonly workspace: string;
  readonly sourceFingerprint: string;
  readonly requiredTier: Tier;
  readonly replayable: boolean;
}

export interface RoutingHoldoutResult {
  readonly exampleId: string;
  readonly sourceFingerprint: string;
  readonly assigned?: Tier;
  readonly assessed?: Tier;
  readonly reviews: Partial<Record<Policy, {
    readonly modelIdentity: string;
    readonly status: "completed" | "failed" | "skipped";
    readonly problems: readonly EvalUnexpectedProblem[];
    readonly requests?: number;
    readonly costUsd?: number;
    readonly durationMs?: number;
  }>>;
}

function readonlyRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const tier = (value: unknown): value is Tier => value === "simple" || value === "complex";
const boundedText = (value: unknown, max: number): value is string => typeof value === "string" && value.trim().length > 0 && value.length <= max;
const nonNegative = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;

export function isRoutingHoldoutExpectation(value: unknown): value is RoutingHoldoutExpectation {
  return readonlyRecord(value) && boundedText(value.workspace, 160) && tier(value.requiredTier) && typeof value.replayable === "boolean" &&
    Object.keys(value).every(key => ["workspace", "requiredTier", "replayable"].includes(key));
}

export function routingHoldoutFingerprint(example: EvalExample): string {
  return createHash("sha256").update(JSON.stringify([example.id, example.changedFiles, example.diff])).digest("hex");
}

function validReview(value: unknown): boolean {
  if (!readonlyRecord(value) || !boundedText(value.modelIdentity, 256) ||
      (value.status !== "completed" && value.status !== "failed" && value.status !== "skipped") ||
      !Array.isArray(value.problems) || value.problems.length > 256 ||
      (value.requests !== undefined && (!Number.isSafeInteger(value.requests) || !nonNegative(value.requests))) ||
      (value.costUsd !== undefined && !nonNegative(value.costUsd)) || (value.durationMs !== undefined && !nonNegative(value.durationMs))) return false;
  return value.problems.every(problem => readonlyRecord(problem) && boundedText(problem.file, 1024) &&
    Number.isSafeInteger(problem.line) && nonNegative(problem.line) && problem.line > 0 &&
    boundedText(problem.severity, 16) && boundedText(problem.category, 128) && boundedText(problem.message, 8192));
}

function validCapture(value: unknown): value is RoutingHoldoutResult {
  if (!readonlyRecord(value) || !boundedText(value.exampleId, 128) || typeof value.sourceFingerprint !== "string" ||
      !/^[a-f0-9]{64}$/u.test(value.sourceFingerprint) || (value.assigned !== undefined && !tier(value.assigned)) ||
      (value.assessed !== undefined && !tier(value.assessed)) || !readonlyRecord(value.reviews)) return false;
  return Object.entries(value.reviews).every(([key, review]) => (key === "simple" || key === "complex" || key === "routed") && validReview(review));
}

export function parseRoutingHoldoutCaptures(value: unknown): { readonly rubricVersion: string; readonly results: readonly RoutingHoldoutResult[] } {
  if (!readonlyRecord(value) || !boundedText(value.rubricVersion, 128) || !Array.isArray(value.results) ||
      value.results.length === 0 || value.results.length > 2048 || !value.results.every(validCapture)) {
    throw new TypeError("Invalid routing holdout captures. Check the rubric, fixture identities, decisions and review outcomes.");
  }
  return { rubricVersion: value.rubricVersion, results: value.results };
}

function evaluatePredictions(rows: readonly { actual: Tier; predicted?: Tier | undefined }[]) {
  const counts = { tp: 0, fp: 0, tn: 0, fn: 0, unknown: 0 };
  for (const { actual, predicted } of rows) {
    if (predicted === undefined) counts.unknown++;
    else if (predicted === "complex") counts[actual === "complex" ? "tp" : "fp"]++;
    else counts[actual === "complex" ? "fn" : "tn"]++;
  }
  const ratio = (numerator: number, denominator: number) => denominator ? numerator / denominator : null;
  const decisive = rows.length - counts.unknown;
  return { ...counts, population: rows.length, decisive, coverage: ratio(decisive, rows.length),
    errorRate: ratio(counts.fp + counts.fn, decisive), missedComplexRate: ratio(counts.fn, counts.tp + counts.fn),
    overusedComplexRate: ratio(counts.fp, counts.tn + counts.fp) };
}

const policies = ["simple", "complex", "routed"] as const;

function quantified(values: readonly (number | undefined)[]) {
  if (!values.length) return { known: 0, sum: null, mean: null, p50: null, p95: null };
  const observed = values.filter((value): value is number => value !== undefined && Number.isFinite(value) && value >= 0).sort((a, b) => a - b);
  const sum = observed.reduce((total, value) => total + value, 0);
  const full = observed.length === values.length;
  return { known: observed.length, sum: full ? sum : null, mean: full ? sum / values.length : null,
    p50: full ? observed[Math.ceil(observed.length * 0.5) - 1] : null,
    p95: full ? observed[Math.ceil(observed.length * 0.95) - 1] : null };
}

export function matchFindings(expected: readonly EvalExpectedProblem[], actual: readonly EvalUnexpectedProblem[],
  matches: (problem: EvalUnexpectedProblem, target: EvalExpectedProblem) => boolean) {
  const candidates = expected.map(target => actual.flatMap((problem, index) => matches(problem, target) ? [index] : []));
  const assigned = new Map<number, number>();
  function match(index: number, visited: Set<number>): boolean {
    for (const candidate of candidates[index]!) {
      if (visited.has(candidate)) continue;
      visited.add(candidate);
      const previous = assigned.get(candidate);
      if (previous === undefined || match(previous, visited)) {
        assigned.set(candidate, index);
        return true;
      }
    }
    return false;
  }
  expected.forEach((_target, index) => match(index, new Set()));
  return { actual: assigned, expected: new Set(assigned.values()) };
}

/** Reference tiers are predetermined by fixture mechanisms. Matching a model's assessment measures that reference only. */
export function compareRoutingHoldout(input: {
  readonly rubricVersion: string;
  readonly fixtures: readonly RoutingHoldoutCase[];
  readonly results: readonly RoutingHoldoutResult[];
  readonly matchesProblem: (actual: EvalUnexpectedProblem, expected: EvalExpectedProblem) => boolean;
}) {
  if (!input.rubricVersion.trim()) throw new Error("Calibration requires a rubric version.");
  const results = new Map(input.results.map(row => [row.exampleId, row]));
  if (results.size !== input.results.length) throw new Error("Duplicate calibration result.");
  const fixtureIds = new Set(input.fixtures.map(row => row.example.id));
  if (fixtureIds.size !== input.fixtures.length || [...results.keys()].some(id => !fixtureIds.has(id)) ||
      input.fixtures.some(fixture => !/^[a-f0-9]{64}$/u.test(fixture.sourceFingerprint) || !fixture.workspace.trim())) {
    throw new Error("Calibration results must match unique fixed fixtures.");
  }
  const scope = new Set(input.fixtures.map(fixture => fixture.workspace));
  const rows = input.fixtures.map(fixture => {
    const result = results.get(fixture.example.id);
    if (result && result.sourceFingerprint !== fixture.sourceFingerprint) throw new Error("Calibration source identity mismatch.");
    const { expectedProblems } = fixture.example;
    const isCritical = (expected: EvalExpectedProblem) => expected.severity === "high" || expected.severity === "critical";
    const critical = expectedProblems?.filter(isCritical) ?? [];
    const targets = [...critical, ...expectedProblems?.filter(expected => !isCritical(expected)) ?? []];
    const delivered = policies.map(policy => {
      const review = result?.reviews[policy];
      const valid = fixture.replayable && expectedProblems !== undefined && review?.status === "completed";
      const matched = valid ? matchFindings(targets, review.problems, input.matchesProblem).expected : new Set<number>();
      const hits = new Set([...matched].filter(index => index < critical.length));
      const unexpected = valid ? review.problems.length - matched.size : null;
      return { policy, valid, hits, unexpected, review };
    });
    const [simple, complex] = delivered;
    const pair = fixture.replayable && simple?.valid && complex?.valid;
    const comparable = pair && simple.review?.modelIdentity !== complex.review?.modelIdentity;
    const differences = comparable ? { simpleOnly: [...simple.hits].filter(hit => !complex.hits.has(hit)).length,
      complexOnly: [...complex.hits].filter(hit => !simple.hits.has(hit)).length,
      bothMissed: critical.length - new Set([...simple.hits, ...complex.hits]).size,
    } : null;
    return { id: fixture.example.id, workspace: fixture.workspace, actual: fixture.requiredTier, replayable: fixture.replayable,
      assigned: result?.assigned, assessed: result?.assessed, critical: critical.length, delivered, differences,
      outcome: !fixture.replayable ? "unreplayable" : !pair ? "unavailable" : comparable ? "compared" : "same_model",
    };
  });
  const summarize = (selected: typeof rows) => {
    const comparable = selected.filter(row => row.outcome === "compared" && row.delivered.every(delivery => delivery.valid));
    const critical = comparable.reduce((sum, row) => sum + row.critical, 0);
    const byPolicy = policies.map((policy, index) => {
      const reviews = selected.map(row => row.delivered[index]?.review);
      const hits = comparable.reduce((sum, row) => sum + (row.delivered[index]?.hits.size ?? 0), 0);
      return { policy, critical, hits, recall: critical > 0 ? hits / critical : null,
        unexpected: comparable.reduce((sum, row) => sum + (row.delivered[index]?.unexpected ?? 0), 0),
        requests: quantified(reviews.map(review => review?.requests)),
        costUsd: quantified(reviews.map(review => review?.costUsd)), latencyMs: quantified(reviews.map(review => review?.durationMs)),
      };
    });
    const [simple, complex, routed] = byPolicy;
    const qualityRecovery = simple && complex && routed && complex.hits > simple.hits
      ? (routed.hits - simple.hits) / (complex.hits - simple.hits) : null;
    return { assignments: evaluatePredictions(selected.map(row => ({ actual: row.actual, predicted: row.assigned }))),
      assessments: evaluatePredictions(selected.map(row => ({ actual: row.actual, predicted: row.assessed }))),
      qualityCases: comparable.length, qualityRecovery, byPolicy,
      unavailable: selected.filter(row => row.outcome === "unavailable").length,
      sameModel: selected.filter(row => row.outcome === "same_model").length,
      unreplayable: selected.filter(row => row.outcome === "unreplayable").length,
    };
  };
  return { rubricVersion: input.rubricVersion, global: summarize(rows),
    byWorkspace: Object.fromEntries([...scope].sort().map(workspace => [workspace, summarize(rows.filter(row => row.workspace === workspace))])),
    cases: rows.map(({ delivered, ...row }) => ({ ...row, reviews: delivered.map(review => ({
      policy: review.policy, valid: review.valid, matchedCritical: review.hits.size, unexpected: review.unexpected,
    })) })),
  };
}

/**
 * Self-contained types, metrics, and I/O retry helpers for `@aicr/plugin-search-tgrep`,
 * decoupled from legacy `@aicr/core`, `@aicr/store`, `@aicr/mcp-output`, and `@aicr/server`.
 */

import { createCacheEvaluation } from "./tgrep-cache-evaluation.js";
import type { TgrepCacheFootprint } from "./tgrep-cache-footprint.js";

// ---------------------------------------------------------------------------
// Configuration & Workspace Layout
// ---------------------------------------------------------------------------

export interface ResolvedSearchTgrepConfig {
  readonly enabled: boolean;
  readonly executable?: string;
  readonly incremental?: boolean;
  readonly dataDir?: string;
  readonly indexTtlMs: number;
  readonly cleanupAfterMs: number;
  readonly buildTimeoutMs: number;
}

export interface WorkspaceLayout {
  readonly policyRoot?: string;
  readonly kind?: string;
  readonly workspacesRoot?: string;
  readonly instanceRoot: string;
  readonly sourceRoot: string;
  readonly agentDir: string;
  readonly tmpDir: string;
  readonly contextReposDir?: string;
  readonly templatesDir?: string;
}

// ---------------------------------------------------------------------------
// Search Query Observations & Cache Assessments
// ---------------------------------------------------------------------------

export const SEARCH_DURATION_SECONDS = [
  "0.01", "0.05", "0.1", "0.5", "1", "2.5", "5", "10", "30", "60", "120", "300", "+Inf",
] as const;

export const searchIntents = ["definition", "call", "reference", "config", "similar"] as const;
export const queryFailures = [
  "regex", "glob", "io", "spawn", "index", "signal", "timeout", "cancelled", "process", "diagnostics_limit",
] as const;
export type QueryFailure = (typeof queryFailures)[number];

export type TgrepQueryOutcome = "matched" | "empty" | "timeout" | "error" | "cancelled" | "unknown";

export type TgrepQueryPlan =
  | { readonly kind: "unknown" }
  | {
    readonly kind: "indexed" | "scan" | "mixed";
    readonly candidates: number;
    readonly rawCandidates?: number;
    readonly total: number;
    readonly noNarrowing: boolean;
  };

export interface TgrepQueryObservation {
  readonly diagnostic?: {
    readonly intent: (typeof searchIntents)[number] | "literal" | "regex";
    readonly first: TgrepQueryOutcome;
    readonly reason?: QueryFailure;
    readonly exit?: number;
    readonly fallbackReason?: QueryFailure;
    readonly fallbackExit?: number;
  };
  readonly queryId: string;
  readonly delivery?: {
    readonly bytes: number;
    readonly tokens: number;
    readonly retry?: "literal" | "case";
    readonly truncation?: "rows" | "bytes";
  };
  readonly durationMs: number;
  readonly outcome: TgrepQueryOutcome;
  readonly truncated: boolean;
  readonly plan?: TgrepQueryPlan;
  readonly indexCheck?: "valid" | "invalid" | "incomplete";
}

export const searchIncrementalOutcomes = [
  "published",
  "seeded",
  "control_full",
  "adaptive_full",
  "unsupported",
  "unavailable",
  "isolation_unavailable",
  "fallback_ready",
  "fallback_failed",
  "full_failed",
  "attempt_cancelled",
  "cancelled",
] as const;

export type SearchValidationStage = "lookup" | "runtime" | "background";
type SearchValidationResult = "valid" | "missing" | "malformed" | "binding" | "content" | "incomplete";

export type SearchCacheAssessment =
  | { readonly kind: "incremental"; readonly outcome: (typeof searchIncrementalOutcomes)[number]; readonly durationMs: number }
  | {
    readonly kind: "validation";
    readonly outcome: `${SearchValidationStage}:${SearchValidationResult}` | `runtime_diagnostic:${"valid" | "invalid" | "incomplete"}`;
    readonly durationMs?: never;
  }
  | { readonly kind: "quarantine"; readonly outcome: SearchValidationStage; readonly durationMs?: never }
  | { readonly kind: "lookup_result"; readonly outcome: "hit" | "absent" | "ttl" | "scope" | "validation"; readonly durationMs?: never }
  | { readonly kind: "cache_skip"; readonly outcome: "ttl" | "scope" | "retention"; readonly durationMs?: never };

export type SearchObservation = (
  | { readonly kind: "lookup"; readonly outcome: "hit" | "miss" | "error" | "bypass"; readonly durationMs?: number }
  | { readonly kind: "build"; readonly outcome: "ready" | "failed"; readonly durationMs: number }
  | {
    readonly kind: "query";
    readonly outcome: TgrepQueryOutcome;
    readonly durationMs: number;
    readonly truncated: boolean;
    readonly plan?: TgrepQueryPlan;
    readonly delivery?: {
      readonly bytes: number;
      readonly tokens: number;
      readonly retry?: "literal" | "case";
      readonly truncation?: "rows" | "bytes";
    };
  }
  | { readonly kind: "query_diagnostic"; readonly outcome: string; readonly durationMs?: never }
  | { readonly kind: "evidence"; readonly outcome: "cited" | "read" | "unused"; readonly durationMs?: never }
  | { readonly kind: "bypass_reason"; readonly outcome: "p4" | "svn" | "dry_run" | "unavailable" | "disabled" | "cancelled"; readonly durationMs?: never }
  | SearchCacheAssessment
) & { readonly id: string; readonly workspace: string; readonly occurredAt: number };

export type BypassReason = Extract<SearchObservation, { kind: "bypass_reason" }>["outcome"];
export type TgrepSnapshotOutcome = "hit" | "miss" | "error" | "bypass";
type TgrepBuildOutcome = "ready" | "failed";

// ---------------------------------------------------------------------------
// Snapshot Leases
// ---------------------------------------------------------------------------

export interface SearchSnapshotKey {
  readonly root: string;
  readonly snapshot: string;
}

export interface SearchSnapshotLease {
  renew(): Promise<boolean>;
  release(): Promise<void>;
}

export interface SearchSnapshotLeases {
  acquire(key: SearchSnapshotKey): Promise<SearchSnapshotLease>;
  /** move returns false when the unique cache path is already absent. */
  retire(key: SearchSnapshotKey, move: () => boolean): Promise<boolean>;
  prune(): Promise<void>;
}

// ---------------------------------------------------------------------------
// Metrics Series & Prometheus Formatting
// ---------------------------------------------------------------------------

export type ReviewMetricLabels = Readonly<Record<string, string>>;

interface NumberPoint {
  readonly labels: ReviewMetricLabels;
  readonly value: number | bigint;
}

interface HistogramPoint {
  readonly labels: ReviewMetricLabels;
  readonly sum: number;
  readonly cumulativeCounts: readonly number[];
}

interface MetricDescriptor {
  readonly name: string;
  readonly help?: string;
  readonly unit: string;
}

export type ReviewMetricSeries = MetricDescriptor & (
  | { readonly type: "counter" | "gauge"; readonly points: readonly NumberPoint[] }
  | { readonly type: "histogram"; readonly bounds: readonly number[]; readonly points: readonly HistogramPoint[] }
);

export function metricPoint(value: number | bigint, labels: ReviewMetricLabels = {}): NumberPoint {
  return { labels, value };
}

function escapeLabel(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll("\n", "\\n").replaceAll('"', '\\"');
}

function formatLabels(labels: ReviewMetricLabels): string {
  const entries = Object.entries(labels);
  return entries.length ? `{${entries.map(([key, value]) => `${key}="${escapeLabel(value)}"`).join(",")}}` : "";
}

export function formatReviewMetricsPrometheus(series: readonly ReviewMetricSeries[]): string {
  const lines: string[] = [];
  for (const metric of series) {
    if (metric.points.length === 0) continue;
    if (metric.help) lines.push(`# HELP ${metric.name} ${metric.help.replaceAll("\\", "\\\\").replaceAll("\n", "\\n")}`);
    lines.push(`# TYPE ${metric.name} ${metric.type}`);
    if (metric.type === "histogram") {
      for (const point of metric.points) {
        for (const [index, boundary] of [...metric.bounds, "+Inf"].entries()) {
          lines.push(`${metric.name}_bucket${formatLabels({ ...point.labels, le: String(boundary) })} ${point.cumulativeCounts[index] ?? 0}`);
        }
        lines.push(`${metric.name}_sum${formatLabels(point.labels)} ${point.sum}`);
        lines.push(`${metric.name}_count${formatLabels(point.labels)} ${point.cumulativeCounts.at(-1) ?? 0}`);
      }
    } else {
      for (const point of metric.points) lines.push(`${metric.name}${formatLabels(point.labels)} ${point.value}`);
    }
  }
  return lines.join("\n");
}

function createSearchDelivery() {
  const totals = {
    measured: 0, bytes: 0, tokens: 0, retries: 0, recovered: 0, firstMatched: 0, firstKnown: 0,
    rowLimits: 0, byteLimits: 0, reads: 0, cited: 0, tracked: 0,
  };
  const reasons = new Map<string, number>();
  const intents = new Map<string, number>();
  const retriesByOutcome = new Map<string, number>();
  let firstErrors = 0;
  const bypass: Record<BypassReason, number> = { p4: 0, svn: 0, dry_run: 0, unavailable: 0, disabled: 0, cancelled: 0 };
  return {
    query(outcome: string, measured: number, bytes: number, tokens: number, retries: number, rows: number, limits: number) {
      totals.measured += measured;
      totals.bytes += bytes;
      totals.tokens += tokens;
      totals.retries += retries;
      totals.rowLimits += rows;
      totals.byteLimits += limits;
      totals.firstKnown += outcome === "matched" || outcome === "empty" ? measured : retries;
      if (outcome === "matched") {
        totals.firstMatched += measured - retries;
        totals.recovered += retries;
      }
    },
    diagnostic(
      intent: string,
      first: string,
      reason: string | undefined,
      retry: string | undefined,
      outcome: string,
      fallbackReason: string | undefined,
      count = 1,
    ) {
      const add = (map: Map<string, number>, key: string) => map.set(key, (map.get(key) ?? 0) + count);
      if (reason) add(reasons, reason);
      if (fallbackReason) add(reasons, fallbackReason);
      if (retry) {
        add(retriesByOutcome, `${first} → ${outcome}`);
        if (first === "error") firstErrors += count;
      }
      add(intents, `${intent} · ${outcome}`);
    },
    evidence(outcome: string, count = 1) {
      if (!["read", "cited", "unused"].includes(outcome)) return;
      totals.tracked += count;
      if (outcome !== "unused") totals.reads += count;
      if (outcome === "cited") totals.cited += count;
    },
    bypass(reason: string, count = 1) {
      if (Object.hasOwn(bypass, reason)) bypass[reason as BypassReason] += count;
    },
    stats: () => ({
      ...totals,
      bypass: { ...bypass },
      firstKnown: Math.max(0, totals.firstKnown - firstErrors),
      reasons: Object.fromEntries(reasons),
      intents: Object.fromEntries(intents),
      retriesByOutcome: Object.fromEntries(retriesByOutcome),
    }),
  };
}

function searchHistogram() {
  return { sumMs: 0, buckets: SEARCH_DURATION_SECONDS.map(() => 0) };
}

export function createTgrepIndexMetrics() {
  const evaluation = createCacheEvaluation();
  const delivery = createSearchDelivery();
  const lookups: Record<TgrepSnapshotOutcome, number> = { hit: 0, miss: 0, error: 0, bypass: 0 };
  const builds = { ready: searchHistogram(), failed: searchHistogram() };
  const waits = searchHistogram();
  const updates = searchHistogram();
  const seeds = searchHistogram();
  const controls = searchHistogram();
  const adaptive = searchHistogram();
  const queries: Record<TgrepQueryOutcome, ReturnType<typeof searchHistogram>> = {
    matched: searchHistogram(),
    empty: searchHistogram(),
    timeout: searchHistogram(),
    error: searchHistogram(),
    cancelled: searchHistogram(),
    unknown: searchHistogram(),
  };
  const plans: Record<TgrepQueryPlan["kind"], number> = { indexed: 0, scan: 0, mixed: 0, unknown: 0 };
  let truncated = 0;
  let noNarrowing = 0;
  let candidateFiles = 0;
  let eligibleFiles = 0;
  let inventory: { readonly footprint: TgrepCacheFootprint; readonly sampledAtMs: number } | undefined;
  let inventoryErrors = 0;

  const observe = (histogram: ReturnType<typeof searchHistogram>, milliseconds: number) => {
    histogram.sumMs += milliseconds;
    const seconds = milliseconds / 1000;
    for (const [index, boundary] of SEARCH_DURATION_SECONDS.entries()) {
      if (boundary === "+Inf" || seconds <= Number(boundary)) histogram.buckets[index] = (histogram.buckets[index] ?? 0) + 1;
    }
  };
  const count = (histogram: ReturnType<typeof searchHistogram>) => histogram.buckets.at(-1) ?? 0;
  const quantileUpperBound = (histograms: readonly ReturnType<typeof searchHistogram>[], fraction: number) => {
    const total = histograms.reduce((sum, histogram) => sum + count(histogram), 0);
    if (!total) return null;
    const rank = Math.ceil(total * fraction);
    const bucket = SEARCH_DURATION_SECONDS.find(
      (_, index) => histograms.reduce((sum, histogram) => sum + (histogram.buckets[index] ?? 0), 0) >= rank,
    );
    return bucket === undefined || bucket === "+Inf" ? null : Number(bucket) * 1000;
  };
  const latency = (histograms: readonly ReturnType<typeof searchHistogram>[]) => ({
    p50Ms: quantileUpperBound(histograms, 0.5),
    p95Ms: quantileUpperBound(histograms, 0.95),
  });
  const ratio = (numerator: number, denominator: number) => (denominator > 0 ? numerator / denominator : null);
  const lookupPoints = (counts: Record<string, number>, label: string) =>
    Object.entries(counts).map(([key, value]) => metricPoint(value, { [label]: key }));
  const histogramPoint = (histogram: ReturnType<typeof searchHistogram>, labels: ReviewMetricLabels = {}) => ({
    labels,
    sum: histogram.sumMs / 1000,
    cumulativeCounts: [...histogram.buckets],
  });
  const bounds = SEARCH_DURATION_SECONDS.slice(0, -1).map(Number);

  function series(activeLeases = 0): ReviewMetricSeries[] {
    const partial = inventory?.footprint.incomplete === true;
    const discoveredQueries = Object.entries(queries);
    return [
      ...evaluation.series(),
      {
        type: "counter", name: "aicr_tgrep_snapshot_lookups_total", unit: "{lookup}",
        help: "Search snapshot preparation outcomes.", points: lookupPoints(lookups, "outcome"),
      },
      {
        type: "histogram", name: "aicr_tgrep_preparation_duration_seconds", unit: "s", bounds,
        points: [
          histogramPoint(updates, { outcome: "published" }),
          histogramPoint(seeds, { outcome: "seeded" }),
          histogramPoint(controls, { outcome: "control_full" }),
          histogramPoint(adaptive, { outcome: "adaptive_full" }),
        ],
      },
      {
        type: "histogram", name: "aicr_tgrep_build_duration_seconds", unit: "s",
        help: "Time spent building a search snapshot.", bounds,
        points: Object.entries(builds).map(([outcome, histogram]) => histogramPoint(histogram, { outcome })),
      },
      {
        type: "histogram", name: "aicr_tgrep_snapshot_wait_duration_seconds", unit: "s",
        help: "Time waiting to prepare a snapshot.", bounds, points: [histogramPoint(waits)],
      },
      {
        type: "counter", name: "aicr_tgrep_queries_total", unit: "{query}",
        help: "Managed tgrep query outcomes.",
        points: discoveredQueries.map(([outcome, histogram]) => metricPoint(count(histogram), { outcome })),
      },
      {
        type: "histogram", name: "aicr_tgrep_query_duration_seconds", unit: "s",
        help: "Managed tgrep query latency.", bounds,
        points: discoveredQueries.map(([outcome, histogram]) => histogramPoint(histogram, { outcome })),
      },
      {
        type: "counter", name: "aicr_tgrep_query_plans_total", unit: "{query}",
        help: "Sampled and validated tgrep query plans.", points: lookupPoints(plans, "plan"),
      },
      { type: "counter", name: "aicr_tgrep_queries_truncated_total", unit: "{query}", points: [metricPoint(truncated)] },
      { type: "counter", name: "aicr_tgrep_query_plans_no_narrowing_total", unit: "{query}", points: [metricPoint(noNarrowing)] },
      { type: "counter", name: "aicr_tgrep_query_candidate_files_total", unit: "{file}", points: [metricPoint(candidateFiles)] },
      { type: "counter", name: "aicr_tgrep_query_eligible_files_total", unit: "{file}", points: [metricPoint(eligibleFiles)] },
      { type: "counter", name: "aicr_tgrep_cache_inventory_errors_total", unit: "{error}", points: [metricPoint(inventoryErrors)] },
      { type: "gauge", name: "aicr_tgrep_active_leases", unit: "{lease}", points: [metricPoint(activeLeases)] },
      ...(inventory ? [
        {
          type: "gauge" as const, name: "aicr_tgrep_cache_bytes", unit: "By",
          help: "Logical file bytes, counting hard-linked data once within this process's sampled roots.",
          points: Object.entries(inventory.footprint.bytes).map(([component, value]) => metricPoint(value, {
            component, accounting: partial ? "logical_unique_partial" : "logical_unique",
          })),
        },
        { type: "gauge" as const, name: "aicr_tgrep_cache_inventory_complete", unit: "1", points: [metricPoint(partial ? 0 : 1)] },
        {
          type: "gauge" as const, name: "aicr_tgrep_snapshots", unit: "{snapshot}",
          points: [metricPoint(inventory.footprint.readySnapshots, partial ? { accounting: "partial" } : {})],
        },
        ...(!partial && inventory.footprint.expiredSnapshots !== undefined ? [{
          type: "gauge" as const, name: "aicr_tgrep_expired_snapshots", unit: "{snapshot}",
          points: [metricPoint(inventory.footprint.expiredSnapshots)],
        }] : []),
        { type: "gauge" as const, name: "aicr_tgrep_cache_sample_timestamp_seconds", unit: "s", points: [metricPoint(inventory.sampledAtMs / 1000)] },
      ] : []),
    ];
  }

  return {
    evidence: delivery.evidence,
    bypass: delivery.bypass,
    assess(assessment: SearchCacheAssessment): void {
      evaluation.add(assessment.kind, assessment.outcome, 1);
      if (assessment.kind === "incremental" && assessment.outcome === "published") observe(updates, assessment.durationMs);
      if (assessment.kind === "incremental" && assessment.outcome === "seeded") observe(seeds, assessment.durationMs);
      if (assessment.kind === "incremental" && assessment.outcome === "control_full") observe(controls, assessment.durationMs);
      if (assessment.kind === "incremental" && assessment.outcome === "adaptive_full") observe(adaptive, assessment.durationMs);
    },
    lookup(outcome: TgrepSnapshotOutcome, waitedMs?: number): void {
      lookups[outcome]++;
      if (waitedMs !== undefined) observe(waits, waitedMs);
    },
    build(outcome: TgrepBuildOutcome, elapsedMs: number): void {
      observe(builds[outcome], elapsedMs);
    },
    query(observation: TgrepQueryObservation): void {
      observe(queries[observation.outcome], observation.durationMs);
      const diagnostic = observation.diagnostic;
      if (diagnostic) {
        delivery.diagnostic(
          diagnostic.intent,
          diagnostic.first,
          diagnostic.reason,
          observation.delivery?.retry,
          observation.outcome,
          diagnostic.fallbackReason,
        );
      }
      const d = observation.delivery;
      if (d) {
        delivery.query(
          observation.outcome,
          1,
          d.bytes,
          d.tokens,
          Number(Boolean(d.retry)),
          Number(d.truncation === "rows"),
          Number(d.truncation === "bytes"),
        );
      }
      if (observation.truncated) truncated++;
      if (!observation.plan) return;
      plans[observation.plan.kind]++;
      if (observation.plan.kind === "unknown") return;
      if (observation.plan.noNarrowing) noNarrowing++;
      candidateFiles += observation.plan.candidates;
      eligibleFiles += observation.plan.total;
    },
    inventory(footprint: TgrepCacheFootprint, sampledAtMs: number): void {
      inventory = { footprint, sampledAtMs };
    },
    inventoryError(): void {
      inventoryErrors++;
    },
    snapshot(activeLeases = 0) {
      const lookupDecisions = lookups.hit + lookups.miss;
      const queryCounts = {
        matched: count(queries.matched),
        empty: count(queries.empty),
        timeout: count(queries.timeout),
        error: count(queries.error),
        cancelled: count(queries.cancelled),
        unknown: count(queries.unknown),
      };
      const knownPlans = plans.indexed + plans.scan + plans.mixed;
      const footprint = inventory?.footprint;
      return {
        evaluation: evaluation.stats(),
        delivery: delivery.stats(),
        incrementalLatency: latency([updates]),
        seedLatency: latency([seeds]),
        fullStrategyLatency: latency([controls, adaptive]),
        scope: "process" as const,
        lookups: { ...lookups },
        snapshotHitRate: ratio(lookups.hit, lookupDecisions),
        snapshotMissRate: ratio(lookups.miss, lookupDecisions),
        builds: { ready: count(builds.ready), failed: count(builds.failed) },
        buildLatency: latency(Object.values(builds)),
        queries: queryCounts,
        queryErrorRate: ratio(queryCounts.error, Object.values(queryCounts).reduce((n, c) => n + c, 0)),
        queryMatchRate: ratio(queryCounts.matched, queryCounts.matched + queryCounts.empty),
        queryLatency: latency(Object.values(queries)),
        truncated,
        plans: { ...plans, noNarrowing },
        planCoverage: ratio(knownPlans, Object.values(queryCounts).reduce((total, value) => total + value, 0)),
        indexedPlanRate: ratio(plans.indexed, knownPlans),
        candidateFileRate: ratio(candidateFiles, eligibleFiles),
        cache: footprint && inventory ? {
          complete: !footprint.incomplete,
          accounting: "logical_unique" as const,
          expiredSnapshots: footprint.incomplete ? null : footprint.expiredSnapshots ?? null,
          sampledAtMs: inventory.sampledAtMs,
          readySnapshots: footprint.readySnapshots,
          bytes: {
            checkout: String(footprint.bytes.checkout),
            index: String(footprint.bytes.index),
            residual: String(footprint.bytes.residual),
          },
        } : null,
        activeLeases,
        inventoryErrors,
      };
    },
    series,
    prometheus: (activeLeases = 0): string => formatReviewMetricsPrometheus(series(activeLeases)),
  };
}

export type TgrepIndexMetrics = ReturnType<typeof createTgrepIndexMetrics>;

// ---------------------------------------------------------------------------
// Transient I/O Retry Helper
// ---------------------------------------------------------------------------

export interface TransientIoRetryOptions {
  readonly attempts?: number;
  readonly baseMs?: number;
  readonly maxMs?: number;
  readonly jitter?: boolean;
  readonly isRetryable?: (error: unknown) => boolean;
  readonly onRetry?: (error: unknown, nextAttempt: number, delayMs: number) => void;
}

function defaultTransientFsRetry(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "EBUSY" || code === "EPERM" || code === "EAGAIN" || code === "EMFILE" || code === "ENFILE";
}

export async function withTransientIoRetry<T>(
  operation: (attempt: number) => Promise<T>,
  options?: TransientIoRetryOptions,
): Promise<T> {
  const attempts = Math.max(1, Math.floor(options?.attempts ?? 3));
  const baseMs = options?.baseMs ?? 50;
  const maxMs = options?.maxMs ?? 1000;
  const isRetryable = options?.isRetryable ?? defaultTransientFsRetry;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await operation(attempt);
    } catch (error) {
      if (attempt >= attempts || !isRetryable(error)) throw error;
      const delayMs = Math.min(maxMs, baseMs * Math.pow(2, attempt - 1));
      options?.onRetry?.(error, attempt + 1, delayMs);
      await new Promise<void>((resolvePromise) => setTimeout(resolvePromise, delayMs));
    }
  }
  throw new Error("withTransientIoRetry: unreachable");
}

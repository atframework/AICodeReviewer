import type { TgrepQueryObservation, TgrepQueryOutcome, TgrepQueryPlan } from "@aicr/mcp-output";
import { SEARCH_DURATION_SECONDS as searchSeconds, type SearchCacheAssessment } from "@aicr/store";
import { formatReviewMetricsPrometheus, metricPoint, type ReviewMetricLabels, type ReviewMetricSeries } from "./review-metric-series.js";
import type { TgrepCacheFootprint } from "./tgrep-cache-footprint.js";
import { createSearchDelivery } from "./search-delivery.js";
import { createCacheEvaluation } from "./tgrep-cache-evaluation.js";

export interface AicrMetrics {
  reviewsTotal: number;
  reviewsSkipped: number;
  reviewsFailed: number;
  problemsTotal: number;
  reviewDurationsMs: number[];
  reviewDurationBuckets: Record<DurationBucketLabel, number>;
  reviewDurationCount: number;
  reviewDurationSumMs: number;
}

export type TgrepSnapshotOutcome = "hit" | "miss" | "error" | "bypass";
type TgrepBuildOutcome = "ready" | "failed";

function searchHistogram() {
  return { sumMs: 0, buckets: searchSeconds.map(() => 0) };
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
    matched: searchHistogram(), empty: searchHistogram(), timeout: searchHistogram(),
    error: searchHistogram(), cancelled: searchHistogram(), unknown: searchHistogram(),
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
    for (const [index, boundary] of searchSeconds.entries()) {
      if (boundary === "+Inf" || seconds <= Number(boundary)) histogram.buckets[index] = (histogram.buckets[index] ?? 0) + 1;
    }
  };
  const count = (histogram: ReturnType<typeof searchHistogram>) => histogram.buckets.at(-1) ?? 0;
  const quantileUpperBound = (histograms: readonly ReturnType<typeof searchHistogram>[], fraction: number) => {
    const total = histograms.reduce((sum, histogram) => sum + count(histogram), 0);
    if (!total) return null;
    const rank = Math.ceil(total * fraction);
    const bucket = searchSeconds.find((_, index) => histograms.reduce((sum, histogram) => sum + (histogram.buckets[index] ?? 0), 0) >= rank);
    return bucket === undefined || bucket === "+Inf" ? null : Number(bucket) * 1000;
  };
  const latency = (histograms: readonly ReturnType<typeof searchHistogram>[]) => ({
    p50Ms: quantileUpperBound(histograms, 0.5), p95Ms: quantileUpperBound(histograms, 0.95),
  });
  const ratio = (numerator: number, denominator: number) => denominator > 0 ? numerator / denominator : null;
  const lookupPoints = (counts: Record<string, number>, label: string) =>
    Object.entries(counts).map(([key, value]) => metricPoint(value, { [label]: key }));
  const histogramPoint = (histogram: ReturnType<typeof searchHistogram>, labels: ReviewMetricLabels = {}) => ({
    labels, sum: histogram.sumMs / 1000, cumulativeCounts: [...histogram.buckets],
  });
  const bounds = searchSeconds.slice(0, -1).map(Number);
  function series(activeLeases = 0): ReviewMetricSeries[] {
    const partial = inventory?.footprint.incomplete === true;
    const discoveredQueries = Object.entries(queries);
    return [
      ...evaluation.series(),
      { type: "counter", name: "aicr_tgrep_snapshot_lookups_total", unit: "{lookup}",
        help: "Search snapshot preparation outcomes.", points: lookupPoints(lookups, "outcome") },
      { type: "histogram", name: "aicr_tgrep_preparation_duration_seconds", unit: "s", bounds,
        points: [histogramPoint(updates, { outcome: "published" }), histogramPoint(seeds, { outcome: "seeded" }),
          histogramPoint(controls, { outcome: "control_full" }), histogramPoint(adaptive, { outcome: "adaptive_full" })] },
      { type: "histogram", name: "aicr_tgrep_build_duration_seconds", unit: "s",
        help: "Time spent building a search snapshot.", bounds,
        points: Object.entries(builds).map(([outcome, histogram]) => histogramPoint(histogram, { outcome })) },
      { type: "histogram", name: "aicr_tgrep_snapshot_wait_duration_seconds", unit: "s",
        help: "Time waiting to prepare a snapshot.", bounds, points: [histogramPoint(waits)] },
      { type: "counter", name: "aicr_tgrep_queries_total", unit: "{query}",
        help: "Managed tgrep query outcomes.", points: discoveredQueries.map(([outcome, histogram]) => metricPoint(count(histogram), { outcome })) },
      { type: "histogram", name: "aicr_tgrep_query_duration_seconds", unit: "s", help: "Managed tgrep query latency.", bounds,
        points: discoveredQueries.map(([outcome, histogram]) => histogramPoint(histogram, { outcome })) },
      { type: "counter", name: "aicr_tgrep_query_plans_total", unit: "{query}",
        help: "Sampled and validated tgrep query plans.", points: lookupPoints(plans, "plan") },
      { type: "counter", name: "aicr_tgrep_queries_truncated_total", unit: "{query}", points: [metricPoint(truncated)] },
      { type: "counter", name: "aicr_tgrep_query_plans_no_narrowing_total", unit: "{query}", points: [metricPoint(noNarrowing)] },
      { type: "counter", name: "aicr_tgrep_query_candidate_files_total", unit: "{file}", points: [metricPoint(candidateFiles)] },
      { type: "counter", name: "aicr_tgrep_query_eligible_files_total", unit: "{file}", points: [metricPoint(eligibleFiles)] },
      { type: "counter", name: "aicr_tgrep_cache_inventory_errors_total", unit: "{error}", points: [metricPoint(inventoryErrors)] },
      { type: "gauge", name: "aicr_tgrep_active_leases", unit: "{lease}", points: [metricPoint(activeLeases)] },
      ...(inventory ? [{ type: "gauge" as const, name: "aicr_tgrep_cache_bytes", unit: "By",
        help: "Logical file bytes, counting hard-linked data once within this process's sampled roots.",
        points: Object.entries(inventory.footprint.bytes).map(([component, value]) => metricPoint(value, {
          component, accounting: partial ? "logical_unique_partial" : "logical_unique",
        })) },
      { type: "gauge" as const, name: "aicr_tgrep_cache_inventory_complete", unit: "1", points: [metricPoint(partial ? 0 : 1)] },
      { type: "gauge" as const, name: "aicr_tgrep_snapshots", unit: "{snapshot}",
        points: [metricPoint(inventory.footprint.readySnapshots, partial ? { accounting: "partial" } : {})] },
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
      if (diagnostic) delivery.diagnostic(diagnostic.intent, diagnostic.first, diagnostic.reason,
        observation.delivery?.retry, observation.outcome, diagnostic.fallbackReason);
      const d = observation.delivery;
      if (d) delivery.query(observation.outcome, 1, d.bytes, d.tokens, Number(Boolean(d.retry)),
        Number(d.truncation === "rows"), Number(d.truncation === "bytes"));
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
    inventoryError(): void { inventoryErrors++; },
    snapshot(activeLeases = 0) {
      const lookupDecisions = lookups.hit + lookups.miss;
      const queryCounts = { matched: count(queries.matched), empty: count(queries.empty), timeout: count(queries.timeout),
        error: count(queries.error), cancelled: count(queries.cancelled), unknown: count(queries.unknown) };
      const knownPlans = plans.indexed + plans.scan + plans.mixed;
      const footprint = inventory?.footprint;
      return {
        evaluation: evaluation.stats(), delivery: delivery.stats(),
        incrementalLatency: latency([updates]), seedLatency: latency([seeds]), fullStrategyLatency: latency([controls, adaptive]),
        scope: "process" as const,
        lookups: { ...lookups },
        snapshotHitRate: ratio(lookups.hit, lookupDecisions), snapshotMissRate: ratio(lookups.miss, lookupDecisions),
        builds: { ready: count(builds.ready), failed: count(builds.failed) }, buildLatency: latency(Object.values(builds)),
        queries: queryCounts, queryErrorRate: ratio(queryCounts.error, Object.values(queryCounts).reduce((n, count) => n + count, 0)),
        queryMatchRate: ratio(queryCounts.matched, queryCounts.matched + queryCounts.empty),
        queryLatency: latency(Object.values(queries)), truncated,
        plans: { ...plans, noNarrowing }, planCoverage: ratio(knownPlans, Object.values(queryCounts).reduce((total, value) => total + value, 0)),
        indexedPlanRate: ratio(plans.indexed, knownPlans), candidateFileRate: ratio(candidateFiles, eligibleFiles),
        cache: footprint && inventory ? { complete: !footprint.incomplete, accounting: "logical_unique" as const,
          expiredSnapshots: footprint.incomplete ? null : footprint.expiredSnapshots ?? null,
          sampledAtMs: inventory.sampledAtMs, readySnapshots: footprint.readySnapshots,
          bytes: { checkout: String(footprint.bytes.checkout), index: String(footprint.bytes.index), residual: String(footprint.bytes.residual) },
        } : null,
        activeLeases, inventoryErrors,
      };
    },
    series,
    prometheus: (activeLeases = 0): string => formatReviewMetricsPrometheus(series(activeLeases)),
  };
}

const DURATION_BUCKET_LABELS = [
  "0.005",
  "0.01",
  "0.025",
  "0.05",
  "0.1",
  "0.25",
  "0.5",
  "1",
  "2.5",
  "5",
  "10",
  "+Inf",
] as const;

type DurationBucketLabel = typeof DURATION_BUCKET_LABELS[number];

function createDurationBucketCounters(): Record<DurationBucketLabel, number> {
  return Object.fromEntries(DURATION_BUCKET_LABELS.map((label) => [label, 0])) as Record<DurationBucketLabel, number>;
}

export function createAicrMetrics(): AicrMetrics {
  return {
    reviewsTotal: 0,
    reviewsSkipped: 0,
    reviewsFailed: 0,
    problemsTotal: 0,
    reviewDurationsMs: [],
    reviewDurationBuckets: createDurationBucketCounters(),
    reviewDurationCount: 0,
    reviewDurationSumMs: 0,
  };
}

export function recordReviewResult(
  metrics: AicrMetrics,
  result: {
    status: string;
    problemCount?: number;
    durationMs?: number;
  },
): void {
  metrics.reviewsTotal += 1;
  if (result.status === "skipped") {
    metrics.reviewsSkipped += 1;
  }
  if (result.status === "failed") {
    metrics.reviewsFailed += 1;
  }
  if (typeof result.problemCount === "number" && result.problemCount > 0) {
    metrics.problemsTotal += result.problemCount;
  }
  if (typeof result.durationMs === "number" && Number.isFinite(result.durationMs) && result.durationMs >= 0) {
    const seconds = result.durationMs / 1000;
    metrics.reviewDurationCount += 1;
    metrics.reviewDurationSumMs += result.durationMs;
    for (const label of DURATION_BUCKET_LABELS) {
      if (label === "+Inf" || seconds <= Number(label)) {
        metrics.reviewDurationBuckets[label] += 1;
      }
    }
    metrics.reviewDurationsMs.push(result.durationMs);
  }

  // Keep duration buffer bounded
  if (metrics.reviewDurationsMs.length > 1000) {
    metrics.reviewDurationsMs = metrics.reviewDurationsMs.slice(-500);
  }
}

export function formatPrometheusMetrics(metrics: AicrMetrics): string {
  const lines: string[] = [];

  lines.push("# HELP aicr_reviews_total Total number of review runs.");
  lines.push("# TYPE aicr_reviews_total counter");
  lines.push(`aicr_reviews_total ${metrics.reviewsTotal}`);
  lines.push("");

  lines.push("# HELP aicr_reviews_skipped_total Total number of skipped review runs.");
  lines.push("# TYPE aicr_reviews_skipped_total counter");
  lines.push(`aicr_reviews_skipped_total ${metrics.reviewsSkipped}`);
  lines.push("");

  lines.push("# HELP aicr_reviews_failed_total Total number of failed review runs.");
  lines.push("# TYPE aicr_reviews_failed_total counter");
  lines.push(`aicr_reviews_failed_total ${metrics.reviewsFailed}`);
  lines.push("");

  lines.push("# HELP aicr_problems_total Total number of problems reported.");
  lines.push("# TYPE aicr_problems_total counter");
  lines.push(`aicr_problems_total ${metrics.problemsTotal}`);
  lines.push("");

  const count = metrics.reviewDurationCount;
  const sum = metrics.reviewDurationSumMs / 1000;

  lines.push("# HELP aicr_review_duration_seconds Review run duration in seconds.");
  lines.push("# TYPE aicr_review_duration_seconds histogram");

  for (const le of DURATION_BUCKET_LABELS) {
    lines.push(`aicr_review_duration_seconds_bucket{le="${le}"} ${metrics.reviewDurationBuckets[le]}`);
  }
  lines.push(count > 0 ? `aicr_review_duration_seconds_sum ${sum.toFixed(3)}` : "aicr_review_duration_seconds_sum 0");
  lines.push(`aicr_review_duration_seconds_count ${count}`);

  return lines.join("\n");
}

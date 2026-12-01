import type { TgrepQueryObservation, TgrepQueryOutcome, TgrepQueryPlan } from "@aicr/mcp-output";
import type { TgrepCacheFootprint } from "./tgrep-cache-footprint.js";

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

const searchSeconds = ["0.01", "0.05", "0.1", "0.5", "1", "2.5", "5", "10", "30", "60", "120", "300", "+Inf"] as const;
export type TgrepSnapshotOutcome = "hit" | "miss" | "error" | "bypass";
type TgrepBuildOutcome = "ready" | "failed";

function searchHistogram() {
  return { sumMs: 0, buckets: searchSeconds.map(() => 0) };
}

export function createTgrepIndexMetrics() {
  const lookups: Record<TgrepSnapshotOutcome, number> = { hit: 0, miss: 0, error: 0, bypass: 0 };
  const builds = { ready: searchHistogram(), failed: searchHistogram() };
  const waits = searchHistogram();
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
  const formatHistogram = (name: string, histogram: ReturnType<typeof searchHistogram>, extra: string) => [
    ...searchSeconds.map((label, index) => `${name}_bucket{${extra ? `${extra},` : ""}le="${label}"} ${histogram.buckets[index] ?? 0}`),
    `${name}_sum${extra ? `{${extra}}` : ""} ${histogram.sumMs / 1000}`,
    `${name}_count${extra ? `{${extra}}` : ""} ${histogram.buckets.at(-1) ?? 0}`,
  ];
  return {
    lookup(outcome: TgrepSnapshotOutcome, waitedMs?: number): void {
      lookups[outcome]++;
      if (waitedMs !== undefined) observe(waits, waitedMs);
    },
    build(outcome: TgrepBuildOutcome, elapsedMs: number): void {
      observe(builds[outcome], elapsedMs);
    },
    query(observation: TgrepQueryObservation): void {
      observe(queries[observation.outcome], observation.durationMs);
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
    prometheus(activeLeases = 0): string {
      const partial = inventory?.footprint.incomplete === true;
      return [
        "# HELP aicr_tgrep_snapshot_lookups_total Search snapshot preparation outcomes.",
        "# TYPE aicr_tgrep_snapshot_lookups_total counter",
        ...Object.entries(lookups).map(([outcome, count]) => `aicr_tgrep_snapshot_lookups_total{outcome="${outcome}"} ${count}`),
        "# HELP aicr_tgrep_build_duration_seconds Time spent building a search snapshot.",
        "# TYPE aicr_tgrep_build_duration_seconds histogram",
        ...formatHistogram("aicr_tgrep_build_duration_seconds", builds.ready, 'outcome="ready"'),
        ...formatHistogram("aicr_tgrep_build_duration_seconds", builds.failed, 'outcome="failed"'),
        "# HELP aicr_tgrep_snapshot_wait_duration_seconds Time waiting to prepare a snapshot.",
        "# TYPE aicr_tgrep_snapshot_wait_duration_seconds histogram",
        ...formatHistogram("aicr_tgrep_snapshot_wait_duration_seconds", waits, ""),
        "# HELP aicr_tgrep_queries_total Managed tgrep query outcomes.",
        "# TYPE aicr_tgrep_queries_total counter",
        ...Object.entries(queries).map(([outcome, histogram]) => `aicr_tgrep_queries_total{outcome="${outcome}"} ${histogram.buckets.at(-1) ?? 0}`),
        "# HELP aicr_tgrep_query_duration_seconds Managed tgrep query latency.",
        "# TYPE aicr_tgrep_query_duration_seconds histogram",
        ...Object.entries(queries).flatMap(([outcome, histogram]) => formatHistogram("aicr_tgrep_query_duration_seconds", histogram, `outcome="${outcome}"`)),
        "# HELP aicr_tgrep_query_plans_total Sampled and validated tgrep query plans.",
        "# TYPE aicr_tgrep_query_plans_total counter",
        ...Object.entries(plans).map(([plan, count]) => `aicr_tgrep_query_plans_total{plan="${plan}"} ${count}`),
        "# TYPE aicr_tgrep_queries_truncated_total counter",
        `aicr_tgrep_queries_truncated_total ${truncated}`,
        "# TYPE aicr_tgrep_query_plans_no_narrowing_total counter",
        `aicr_tgrep_query_plans_no_narrowing_total ${noNarrowing}`,
        "# TYPE aicr_tgrep_query_candidate_files_total counter",
        `aicr_tgrep_query_candidate_files_total ${candidateFiles}`,
        "# TYPE aicr_tgrep_query_eligible_files_total counter",
        `aicr_tgrep_query_eligible_files_total ${eligibleFiles}`,
        "# TYPE aicr_tgrep_cache_inventory_errors_total counter",
        `aicr_tgrep_cache_inventory_errors_total ${inventoryErrors}`,
        "# TYPE aicr_tgrep_active_leases gauge",
        `aicr_tgrep_active_leases ${activeLeases}`,
        ...(inventory ? [
          "# HELP aicr_tgrep_cache_bytes Logical file bytes, counting hard-linked data once within this process's sampled roots.",
          "# TYPE aicr_tgrep_cache_bytes gauge",
          ...Object.entries(inventory.footprint.bytes).map(([component, amount]) => `aicr_tgrep_cache_bytes{component="${component}",accounting="${partial ? "logical_unique_partial" : "logical_unique"}"} ${amount}`),
          "# TYPE aicr_tgrep_cache_inventory_complete gauge",
          `aicr_tgrep_cache_inventory_complete ${partial ? 0 : 1}`,
          "# TYPE aicr_tgrep_snapshots gauge",
          partial
            ? `aicr_tgrep_snapshots{accounting="partial"} ${inventory.footprint.readySnapshots}`
            : `aicr_tgrep_snapshots ${inventory.footprint.readySnapshots}`,
          "# TYPE aicr_tgrep_cache_sample_timestamp_seconds gauge",
          `aicr_tgrep_cache_sample_timestamp_seconds ${inventory.sampledAtMs / 1000}`,
        ] : []),
      ].join("\n");
    },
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

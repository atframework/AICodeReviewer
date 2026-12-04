import { describe, expect, it } from "vitest";

import { createAicrMetrics, createTgrepIndexMetrics, formatPrometheusMetrics, recordReviewResult } from "../src/metrics.js";
import { createServerApp } from "../src/index.js";

describe("metrics", () => {
  it("serves search preparation counters and latency buckets on the existing scrape endpoint", async () => {
    const search = createTgrepIndexMetrics();
    search.lookup("miss", 0);
    search.lookup("hit", 75);
    search.build("ready", 1_250);
    search.inventory({ bytes: { checkout: 100n, index: 50n, residual: 0n }, readySnapshots: 1, incomplete: false }, 2000);
    search.inventoryError();
    const app = createServerApp({ searchMetrics: search.prometheus });
    const body = await (await app.request("/metrics")).text();
    expect(body).toContain("aicr_reviews_total");
    expect(body).toContain('aicr_tgrep_snapshot_lookups_total{outcome="hit"} 1');
    expect(body).toContain('aicr_tgrep_snapshot_lookups_total{outcome="miss"} 1');
    expect(body).toContain('aicr_tgrep_snapshot_wait_duration_seconds_bucket{le="0.05"} 1');
    expect(body).toContain('aicr_tgrep_snapshot_wait_duration_seconds_bucket{le="0.1"} 2');
    expect(body).toContain('aicr_tgrep_build_duration_seconds_sum{outcome="ready"} 1.25');
    expect(body).toContain("aicr_tgrep_cache_inventory_errors_total 1");
    expect(body).toContain("aicr_tgrep_cache_sample_timestamp_seconds 2");
    expect(body).toContain("aicr_tgrep_cache_inventory_complete 1");
  });
  it("projects independent search rates and lossless cache values for the admin view", () => {
    const search = createTgrepIndexMetrics();
    expect(search.snapshot()).toMatchObject({ snapshotHitRate: null, queryMatchRate: null, cache: null });
    for (const outcome of ["hit", "miss", "miss", "bypass"] as const) search.lookup(outcome);
    search.query({ queryId: "zero", outcome: "empty", durationMs: 11, truncated: false,
      plan: { kind: "indexed", candidates: 1, rawCandidates: 1, total: 10, noNarrowing: false } });
    search.query({ queryId: "matched", outcome: "matched", durationMs: 80, truncated: true });
    search.query({ queryId: "timeout", outcome: "timeout", durationMs: 400_000, truncated: false });
    search.inventory({ bytes: { checkout: 9_007_199_254_740_993n, index: 12n, residual: 0n }, readySnapshots: 1, incomplete: true }, 2000);
    expect(search.snapshot(2)).toMatchObject({ scope: "process", snapshotHitRate: 1 / 3, snapshotMissRate: 2 / 3,
      queryMatchRate: 1 / 2, planCoverage: 1 / 3, indexedPlanRate: 1, candidateFileRate: 0.1, truncated: 1,
      queryLatency: { p50Ms: 100, p95Ms: null }, activeLeases: 2,
      cache: { complete: false, sampledAtMs: 2000, bytes: { checkout: "9007199254740993", index: "12", residual: "0" } },
    });
  });
  it("labels partial cache samples with explicit accounting and completeness", () => {
    const search = createTgrepIndexMetrics();
    search.inventory({ bytes: { checkout: 100n, index: 50n, residual: 2n }, readySnapshots: 2, incomplete: true }, 3000);
    const body = search.prometheus();
    expect(body).toContain("aicr_tgrep_cache_inventory_complete 0");
    expect(body).toContain('aicr_tgrep_cache_bytes{component="residual",accounting="logical_unique_partial"} 2');
    expect(body).toContain('aicr_tgrep_snapshots{accounting="partial"} 2');
    expect(body).not.toContain("aicr_tgrep_snapshots 2");
    expect(body).toContain("aicr_tgrep_cache_sample_timestamp_seconds 3");
  });
  it("aggregates every query outcome and sampled plan exactly once", () => {
    const search = createTgrepIndexMetrics();
    search.query({ queryId: "matched", outcome: "matched", durationMs: 10, truncated: true,
      plan: { kind: "indexed", candidates: 2, rawCandidates: 2, total: 5, noNarrowing: true } });
    search.query({ queryId: "empty", outcome: "empty", durationMs: 20, truncated: false,
      plan: { kind: "scan", candidates: 0, rawCandidates: 0, total: 5, noNarrowing: false } });
    search.query({ queryId: "timeout", outcome: "timeout", durationMs: 30, truncated: false });
    search.query({ queryId: "error", outcome: "error", durationMs: 40, truncated: false });
    search.query({ queryId: "cancelled", outcome: "cancelled", durationMs: 50, truncated: false });
    search.query({ queryId: "unknown", outcome: "unknown", durationMs: 60, truncated: false });
    const body = search.prometheus();
    for (const outcome of ["matched", "empty", "timeout", "error", "cancelled", "unknown"]) {
      expect(body).toContain(`aicr_tgrep_queries_total{outcome="${outcome}"} 1`);
      expect(body).toContain(`aicr_tgrep_query_duration_seconds_count{outcome="${outcome}"} 1`);
    }
    expect(body).toContain('aicr_tgrep_query_plans_total{plan="indexed"} 1');
    expect(body).toContain('aicr_tgrep_query_plans_total{plan="scan"} 1');
    expect(body).toContain("aicr_tgrep_queries_truncated_total 1");
    expect(body).toContain("aicr_tgrep_query_plans_no_narrowing_total 1");
    expect(body).toContain("aicr_tgrep_query_candidate_files_total 2");
    expect(body).toContain("aicr_tgrep_query_eligible_files_total 10");
  });

  it("creates metrics with zero values", () => {
    const m = createAicrMetrics();
    expect(m.reviewsTotal).toBe(0);
    expect(m.reviewsSkipped).toBe(0);
    expect(m.reviewsFailed).toBe(0);
    expect(m.problemsTotal).toBe(0);
    expect(m.reviewDurationsMs).toEqual([]);
    expect(m.reviewDurationCount).toBe(0);
    expect(m.reviewDurationSumMs).toBe(0);
    expect(m.reviewDurationBuckets["+Inf"]).toBe(0);
  });

  it("records a published review with problems", () => {
    const m = createAicrMetrics();
    recordReviewResult(m, { status: "published", problemCount: 3, durationMs: 1500 });
    expect(m.reviewsTotal).toBe(1);
    expect(m.problemsTotal).toBe(3);
    expect(m.reviewDurationsMs).toEqual([1500]);
  });

  it("records a skipped review", () => {
    const m = createAicrMetrics();
    recordReviewResult(m, { status: "skipped", durationMs: 500 });
    expect(m.reviewsTotal).toBe(1);
    expect(m.reviewsSkipped).toBe(1);
    expect(m.problemsTotal).toBe(0);
  });

  it("records a failed review", () => {
    const m = createAicrMetrics();
    recordReviewResult(m, { status: "failed", durationMs: 200 });
    expect(m.reviewsTotal).toBe(1);
    expect(m.reviewsFailed).toBe(1);
  });

  it("formats prometheus metrics with data", () => {
    const m = createAicrMetrics();
    recordReviewResult(m, { status: "published", problemCount: 2, durationMs: 1500 });
    recordReviewResult(m, { status: "skipped", durationMs: 300 });

    const output = formatPrometheusMetrics(m);
    expect(output).toContain("aicr_reviews_total 2");
    expect(output).toContain("aicr_reviews_skipped_total 1");
    expect(output).toContain("aicr_problems_total 2");
    expect(output).toContain("aicr_review_duration_seconds_bucket");
    expect(output).toContain("aicr_review_duration_seconds_count 2");
  });

  it("formats prometheus metrics with empty data", () => {
    const m = createAicrMetrics();
    const output = formatPrometheusMetrics(m);
    expect(output).toContain("aicr_reviews_total 0");
    expect(output).toContain("aicr_review_duration_seconds_count 0");
  });

  it("records zero-duration observations", () => {
    const m = createAicrMetrics();
    recordReviewResult(m, { status: "published", durationMs: 0 });

    const output = formatPrometheusMetrics(m);
    expect(output).toContain('aicr_review_duration_seconds_bucket{le="0.005"} 1');
    expect(output).toContain("aicr_review_duration_seconds_sum 0.000");
    expect(output).toContain("aicr_review_duration_seconds_count 1");
  });

  it("formats cumulative histogram buckets and sum", () => {
    const m = createAicrMetrics();
    recordReviewResult(m, { status: "published", durationMs: 4 });
    recordReviewResult(m, { status: "published", durationMs: 10 });
    recordReviewResult(m, { status: "published", durationMs: 11_000 });

    const output = formatPrometheusMetrics(m);
    expect(output).toContain('aicr_review_duration_seconds_bucket{le="0.005"} 1');
    expect(output).toContain('aicr_review_duration_seconds_bucket{le="0.01"} 2');
    expect(output).toContain('aicr_review_duration_seconds_bucket{le="10"} 2');
    expect(output).toContain('aicr_review_duration_seconds_bucket{le="+Inf"} 3');
    expect(output).toContain("aicr_review_duration_seconds_sum 11.014");
    expect(output).toContain("aicr_review_duration_seconds_count 3");
  });

  it("bounds the duration buffer", () => {
    const m = createAicrMetrics();
    for (let i = 0; i < 1200; i++) {
      recordReviewResult(m, { status: "published", durationMs: 100 });
    }
    expect(m.reviewDurationsMs.length).toBeLessThanOrEqual(1000);
    expect(m.reviewDurationCount).toBe(1200);

    const output = formatPrometheusMetrics(m);
    expect(output).toContain("aicr_review_duration_seconds_count 1200");
    expect(output).toContain("aicr_review_duration_seconds_sum 120.000");
    expect(output).toContain('aicr_review_duration_seconds_bucket{le="+Inf"} 1200');
  });
});

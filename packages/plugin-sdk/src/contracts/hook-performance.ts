/** Estimates are upper bounds of merged histogram buckets. Rates are fractions. */
export interface HookPerformancePeriod {
  readonly firstAt: number;
  readonly lastAt: number;
  readonly calls: number;
  readonly successes: number;
  readonly denials: number;
  readonly failures: number;
  readonly timeouts: number;
  readonly cancellations: number;
  readonly unknown: number;
  readonly missingTimings: number;
  readonly samples: number;
  readonly timeoutRate: number | null;
  readonly p50Ms: number | null;
  readonly p95Ms: number | null;
  readonly p99Ms: number | null;
  /** Percentiles above maxBucketMs have a null estimate and appear here. */
  readonly overflow: readonly ("p50" | "p95" | "p99")[];
}

export interface HookPerformanceRow {
  readonly sample?: { readonly runId: string; readonly attemptId: string };
  readonly instanceId: string;
  readonly version: string;
  readonly operation: string;
  readonly phase: "before" | "after";
  readonly channel: string | null;
  readonly revision: string;
  readonly timeoutMs: number;
  readonly histogramVersion: number;
  readonly current: HookPerformancePeriod | null;
  readonly previous: HookPerformancePeriod | null;
  readonly delta: {
    readonly p50Ms: number | null;
    readonly p95Ms: number | null;
    readonly p99Ms: number | null;
    readonly timeoutRatePoints: number | null;
  };
  readonly reasons: readonly ("no_current" | "no_baseline" | "insufficient_p95" | "insufficient_p99" |
    "missing_timings" | "incomplete" | "version_changed" | "timeout_changed" | "policy_changed" | "overflow")[];
}

export interface HookPerformanceView {
  readonly period: "24h" | "7d" | "30d";
  readonly previousFrom: number;
  readonly from: number;
  readonly to: number;
  readonly maxBucketMs: number;
  readonly truncated: boolean;
  readonly rows: readonly HookPerformanceRow[];
}

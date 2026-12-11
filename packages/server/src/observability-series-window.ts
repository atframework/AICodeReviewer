import type { Context } from "hono";
import { OBSERVABILITY_DAY_MS, readObservabilityWindow } from "./observability-window.js";

const hour = 3_600_000;
const steps = { "5m": 300_000, "15m": 900_000, "1h": hour, "6h": 6 * hour, "1d": OBSERVABILITY_DAY_MS };
type Step = keyof typeof steps;
type Window = NonNullable<ReturnType<typeof readObservabilityWindow>>;

export type MetricUnit = "count" | "ratio" | "ms" | "bytes" | "microdollars";
export interface MetricDescriptor {
  id: string;
  label: string;
  unit: MetricUnit;
  qualifier?: string;
  literal?: boolean;
}
export interface MetricPoint {
  value: number | string | null;
  numerator?: number;
  denominator?: number;
  lower?: number;
  upper?: number;
  reason?: "no_samples" | "above_histogram" | "insufficient_assessment";
}
export type MetricValues = Record<string, MetricPoint | number | string | null>;
export type BucketState = "recorded" | "empty" | "outside_retention" | "partial";
export interface SeriesBucket {
  from: number;
  to: number;
  partial: boolean;
  state: BucketState;
  values: MetricValues;
  sampledHour?: number;
  measuredRoots?: number;
  observedRoots?: number;
  incompleteRoots?: number;
}

export function intervalStart(time: number, width: number) {
  return Math.floor(time / width) * width;
}

export function parseSeriesWindow(context: Context, now: number, hourlyOnly = false) {
  const input = readObservabilityWindow(context, now);
  if (!input) return undefined;
  const window = { ...input, to: Math.min(input.to, now) };
  if (window.to <= window.from) return undefined;
  const validSteps = (Object.keys(steps) as Step[]).filter(step => {
    const width = steps[step];
    return (width >= hour || (!hourlyOnly && window.from >= now - 48 * hour)) &&
      Math.ceil((window.to - intervalStart(window.from, width)) / width) <= 240;
  });
  const requested = context.req.query("step") ?? "auto";
  const duration = window.to - window.from;
  const auto: Step = duration <= 6 * hour ? "5m" : duration <= OBSERVABILITY_DAY_MS ? "15m" : duration <= 7 * OBSERVABILITY_DAY_MS ? "1h" : "6h";
  if (requested !== "auto" && !validSteps.includes(requested as Step)) return { validSteps };
  const step = requested === "auto" ? validSteps.find(option => steps[option] >= steps[auto])! : requested as Step;
  return { window, step, width: steps[step], validSteps };
}

export function seriesBuckets(window: Window, width: number) {
  const buckets = [];
  for (let start = intervalStart(window.from, width); start < window.to; start += width) {
    const from = Math.max(window.from, start);
    const to = Math.min(window.to, start + width);
    buckets.push({ start, from, to, partial: from !== start || to !== start + width });
  }
  return buckets;
}

export function rowsByInterval<T extends { bucket_at?: number | string | null }>(rows: readonly T[], width: number) {
  const result = new Map<number, T[]>();
  for (const row of rows) {
    if (row.bucket_at == null || !Number.isSafeInteger(Number(row.bucket_at))) throw new Error("Metric row has no time bucket.");
    const start = intervalStart(Number(row.bucket_at), width);
    const group = result.get(start);
    if (group) group.push(row);
    else result.set(start, [row]);
  }
  return result;
}

export function ratioPoint(value: number | null, numerator: number, denominator: number): MetricPoint {
  return { value, numerator, denominator };
}

export function metricDescriptors(unit: MetricUnit, labels: Record<string, string>, qualifier?: string): MetricDescriptor[] {
  return Object.entries(labels).map(([id, label]) => ({ id, label, unit, ...(qualifier === undefined ? {} : { qualifier }) }));
}

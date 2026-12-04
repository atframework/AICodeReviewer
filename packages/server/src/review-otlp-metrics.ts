import { ValueType, type HrTime } from "@opentelemetry/api";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { AggregationTemporality, DataPointType, type MetricData, type ResourceMetrics } from "@opentelemetry/sdk-metrics";
import type { ReviewMetricSeries } from "./review-metric-series.js";

function toHrTime(ms: number): HrTime {
  return [Math.floor(ms / 1000), (ms % 1000) * 1_000_000];
}

function makeMetric(series: ReviewMetricSeries, startTime: HrTime, endTime: HrTime): MetricData {
  const common = { aggregationTemporality: AggregationTemporality.CUMULATIVE, descriptor: {
    name: series.name, description: series.help ?? "", unit: series.unit,
    valueType: series.type === "counter" ? ValueType.INT : ValueType.DOUBLE,
  } };
  if (series.type === "histogram") {
    return { ...common, dataPointType: DataPointType.HISTOGRAM, dataPoints: series.points.map(point => ({
      attributes: point.labels, startTime, endTime, value: {
        count: point.cumulativeCounts.at(-1) ?? 0, sum: point.sum,
        buckets: { boundaries: [...series.bounds], counts: point.cumulativeCounts.map((count, index) =>
          count - (point.cumulativeCounts[index - 1] ?? 0)) },
      },
    })) };
  }
  const dataPoints = series.points.map(point => ({
    attributes: point.labels, startTime, endTime, value: Number(point.value),
  }));
  if (series.type === "counter") return { ...common, dataPointType: DataPointType.SUM, isMonotonic: true, dataPoints };
  return { ...common, dataPointType: DataPointType.GAUGE, dataPoints };
}

export function makeOtlpReviewMetrics(input: {
  readonly namespace: string;
  readonly series: readonly ReviewMetricSeries[];
  readonly processStartedAt: number;
  readonly collectedAt: number;
}): ResourceMetrics {
  const start = toHrTime(Math.min(input.processStartedAt, input.collectedAt));
  const end = toHrTime(input.collectedAt);
  return { resource: resourceFromAttributes({ "service.name": "aicode-reviewer", "aicr.namespace": input.namespace }),
    scopeMetrics: [{ scope: { name: "aicr.review" }, metrics: input.series.filter(series => series.points.length > 0)
      .map(series => makeMetric(series, start, end)) }] };
}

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

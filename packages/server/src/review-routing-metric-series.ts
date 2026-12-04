import type { summarizeRoutingStrata } from "./review-routing-summary.js";
import { metricPoint, type ReviewMetricLabels, type ReviewMetricSeries } from "./review-metric-series.js";

type RoutingSummary = ReturnType<typeof summarizeRoutingStrata>;
type RoutingCounts = RoutingSummary["rawCounts"];

const cells = [
  { key: "tn", reference: "simple", assigned: "simple" },
  { key: "fn", reference: "complex", assigned: "simple" },
  { key: "fp", reference: "simple", assigned: "complex" },
  { key: "tp", reference: "complex", assigned: "complex" },
] as const;

function countCells(counts: RoutingCounts, labels: ReviewMetricLabels) {
  return cells.map(({ key, reference, assigned }) => metricPoint(counts[key], { ...labels, reference, assigned }));
}

export function routingMetricSeries(summaries: readonly RoutingSummary[]): ReviewMetricSeries[] {
  const scopes = summaries.map(summary => ({ summary, labels: summary.scope === null
    ? { scope: "global" } as ReviewMetricLabels : { scope: "workspace", workspace: summary.scope } }));
  return [
    { type: "gauge", name: "aicr_routing_assessed_decisions", unit: "{decision}",
      help: "Decisive sampled routing decisions by initial tier and reference tier in the rolling window.",
      points: scopes.flatMap(({ summary, labels }) => countCells(summary.rawCounts, labels)) },
    { type: "gauge", name: "aicr_routing_estimated_decisions", unit: "{decision}",
      help: "Estimated routing decisions in the rolling window, emitted only when coverage permits.",
      points: scopes.flatMap(({ summary, labels }) => summary.estimatedCounts ? countCells(summary.estimatedCounts, labels) : []) },
    { type: "gauge", name: "aicr_routing_assessment_population", unit: "{decision}",
      help: "Routing evaluation denominators by tier and sampling status in the rolling window.",
      points: scopes.flatMap(({ summary, labels }) => (["simple", "complex"] as const).flatMap(assigned =>
        (["eligible", "selected", "decisive", "unknown"] as const).map(status =>
          metricPoint(summary[assigned][status], { ...labels, assigned, status })))), },
    { type: "gauge", name: "aicr_routing_estimate_available", unit: "1",
      points: scopes.map(({ summary, labels }) => metricPoint(summary.estimatedCounts === null ? 0 : 1, labels)) },
    { type: "gauge", name: "aicr_routing_misroute_interval", unit: "1",
      points: scopes.flatMap(({ summary, labels }) => summary.misrouteInterval ? (["lower", "upper"] as const).map(bound =>
        metricPoint(summary.misrouteInterval![bound], { ...labels, bound })) : []) },
    { type: "gauge", name: "aicr_routing_window_seconds", unit: "s",
      points: scopes.map(({ summary, labels }) => metricPoint((summary.window.to - summary.window.from) / 1000, labels)) },
  ];
}

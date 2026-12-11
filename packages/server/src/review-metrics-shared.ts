import { summarizeMetricClassifierInputs, summarizeMetricReferences, type createSearchObservationStore } from "@aicr/store";
import { metricPoint, type ReviewMetricLabels, type ReviewMetricSeries } from "./review-metric-series.js";
import { routingMetricSeries } from "./review-routing-metric-series.js";
import { summarizeRoutingStrata } from "./review-routing-summary.js";
import { OBSERVABILITY_DAY_MS } from "./observability-window.js";
import { summarizeCurrentSearchCapacity, summarizeSearch } from "./search-observation-route.js";
import { createCacheEvaluation } from "./tgrep-cache-evaluation.js";

function scopeLabels(workspace?: string): ReviewMetricLabels {
  return workspace === undefined ? { scope: "global" } : { scope: "workspace", workspace };
}

export function createSharedReviewSeries(
  store: ReturnType<typeof createSearchObservationStore>,
  namespace: string,
  minimumEffectiveSamples: (workspace?: string) => number,
  retentionDays: () => number,
) {
  return async (input: { readonly now: number; readonly families: readonly ("routing" | "tgrep")[];
    readonly workspaces: readonly string[]; readonly routingWindowHours: number }): Promise<ReviewMetricSeries[]> => {
    const results: ReviewMetricSeries[] = [];
    const workspaces = [undefined, ...input.workspaces];
    if (input.families.includes("routing")) {
      const window = { from: input.now - input.routingWindowHours * 3_600_000, to: input.now };
      const { evaluation: rows, references, classifierInputs } = await store.readRouting(window, retentionDays());
      results.push(...routingMetricSeries(workspaces.map(workspace => summarizeRoutingStrata(
        workspace === undefined ? rows : rows.filter(row => row.workspace_id === workspace),
        workspace === undefined ? window : { ...window, workspace }, minimumEffectiveSamples(workspace),
      ))));
      const scoped = workspaces.flatMap(workspace => summarizeMetricReferences(references, workspace)
        .map(row => ({ row, labels: { ...scopeLabels(workspace), direction: row.phase } })));
      const inputs = workspaces.map(workspace => ({ ...summarizeMetricClassifierInputs(classifierInputs, workspace), labels: scopeLabels(workspace) }));
      results.push(
        { type: "gauge", name: "aicr_routing_classifier_incomplete", unit: "{decision}",
          help: "Routing decisions that went to the complex tier due to incomplete classifier input.",
          points: inputs.map(({ incomplete, labels }) => metricPoint(incomplete, labels)) },
        { type: "gauge", name: "aicr_routing_classifier_incomplete_by_reason", unit: "{decision}",
          help: "Classifier input omissions by reason. Multiple reasons can occur in one decision.",
          points: inputs.flatMap(({ byReason, labels }) => Object.entries(byReason)
            .map(([reason, count]) => metricPoint(count, { ...labels, reason }))) },
        { type: "gauge", name: "aicr_routing_reference_jobs", unit: "{job}",
          help: "Routing reference jobs created in the rolling decision window, by comparison direction.",
          points: scoped.flatMap(({ row, labels }) => [
            metricPoint(row.total, { ...labels, status: "enqueued" }), metricPoint(row.settled, { ...labels, status: "settled" }),
            metricPoint(row.unknownCostCount, { ...labels, status: "unknown_cost" }),
          ]) },
        { type: "gauge", name: "aicr_routing_reference_cost_microdollars", unit: "{micro_USD}",
          help: "Known routing reference model cost in millionths of a US dollar over the rolling decision window.",
          points: scoped.map(({ row, labels }) => metricPoint(BigInt(row.costMicros), labels)) },
      );
    }
    if (input.families.includes("tgrep")) {
      const activity = await store.readExportWindow(input.now - OBSERVABILITY_DAY_MS, input.now, input.workspaces, retentionDays());
      const windows = workspaces.map(workspace => {
        const labels = scopeLabels(workspace);
        const evaluation = createCacheEvaluation();
        const stats = summarizeSearch(activity.filter(row => row.workspace_id === (workspace ?? null)), evaluation);
        results.push(...evaluation.series(labels, true));
        return { labels, stats };
      });
      for (const [series, statistic] of [["snapshot_lookups", "lookups"], ["builds", "builds"], ["queries", "queries"]] as const) {
        results.push({ name: `aicr_tgrep_window_${series}`, type: "gauge", unit: "{event}",
          help: "Stored code search activity by outcome over the previous 24 hours.",
          points: windows.flatMap(({ labels, stats }) => Object.entries(stats[statistic])
            .map(([outcome, value]) => metricPoint(value, { ...labels, outcome }))) });
      }
      const quantileTypes = [["wait", "waitLatency"], ["build", "buildLatency"], ["query", "queryLatency"]] as const;
      results.push({ name: "aicr_tgrep_window_latency_seconds", type: "gauge", unit: "s",
        help: "Upper-bound latency quantiles for stored code search over the previous 24 hours.",
        points: windows.flatMap(({ labels, stats }) => quantileTypes.flatMap(([stage, statistic]) =>
          ([["0.5", "p50Ms"], ["0.95", "p95Ms"]] as const).flatMap(([quantile, key]) => {
            const value = stats[statistic][key];
            return value === null ? [] : [metricPoint(value / 1000, { ...labels, stage, quantile })];
          }))) });
      const caches: { labels: ReviewMetricLabels; cache: NonNullable<ReturnType<typeof summarizeCurrentSearchCapacity>> }[] = [];
      for (const workspace of workspaces) {
        const cache = summarizeCurrentSearchCapacity(await store.currentCapacity(input.now - 2 * OBSERVABILITY_DAY_MS, workspace), input.now);
        if (!cache) continue;
        caches.push({ labels: scopeLabels(workspace), cache });
      }
      results.push({ type: "gauge", name: "aicr_tgrep_shared_cache_bytes", unit: "By",
        help: "Latest cache bytes after deduplicating each shared root in the namespace.",
        points: caches.flatMap(({ cache, labels }) => Object.entries(cache.bytes).map(([component, value]) =>
          metricPoint(BigInt(value), { ...labels, component }))) },
      { type: "gauge", name: "aicr_tgrep_shared_cache_roots", unit: "{root}",
        points: caches.flatMap(({ cache, labels }) => [metricPoint(cache.roots, { ...labels, status: "observed" }),
          metricPoint(cache.incompleteRoots, { ...labels, status: "incomplete" }), metricPoint(cache.staleRoots, { ...labels, status: "stale" })]) },
      { type: "gauge", name: "aicr_tgrep_shared_cache_truncated", unit: "1",
        points: caches.map(({ cache, labels }) => metricPoint(cache.truncated ? 1 : 0, labels)) },
      { type: "gauge", name: "aicr_tgrep_shared_cache_sample_timestamp_seconds", unit: "s",
        points: caches.flatMap(({ cache, labels }) => cache.sampledAt === null ? [] : [metricPoint(cache.sampledAt / 1000, labels)]) });
    }
    // Namespace distinguishes independently configured business stores in a single Collector or scrape job.
    return results.map(metric => metric.type === "histogram" ? metric : { ...metric, points: metric.points.map(point =>
      ({ ...point, labels: { namespace, ...point.labels } })) });
  };
}

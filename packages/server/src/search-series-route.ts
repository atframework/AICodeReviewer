import type { createSearchObservationStore } from "@aicr/store";
import type { Context } from "hono";
import { metricDescriptors, parseSeriesWindow, ratioPoint, rowsByInterval, seriesBuckets,
  type MetricDescriptor, type MetricPoint, type MetricValues, type SeriesBucket } from "./observability-series-window.js";
import { OBSERVABILITY_DAY_MS } from "./observability-window.js";
import { summarizeSearch } from "./search-observation-route.js";

type Store = ReturnType<typeof createSearchObservationStore>;
type Summary = ReturnType<typeof summarizeSearch>;
const hour = 3_600_000;
const hitLabels = { sameRevisionRate: "Same revision available", snapshotHitRate: "Snapshot hit rate", snapshotMissRate: "Snapshot miss rate" };
const p95Labels = { queryP95: "Query latency p95 (bucket upper bound)", buildP95: "Snapshot build latency p95 (bucket upper bound)",
  waitP95: "Snapshot wait p95 (bucket upper bound)" };
const searchGroups = {
  overview: [...metricDescriptors("ratio", hitLabels), ...metricDescriptors("ms", p95Labels)],
  lookups: metricDescriptors("count", { hit: "Snapshot hits", miss: "Snapshot misses", error: "Snapshot lookup errors", bypass: "Bypassed preparations" }),
  builds: metricDescriptors("count", { ready: "Builds completed", failed: "Builds failed" }),
  queries: [...metricDescriptors("ratio", { errorRate: "Query error rate", matchRate: "Query match rate", firstMatch: "First search matches",
    recovered: "Recovered by retry", laterRead: "Later source reads", cited: "Cited after reading" }), ...metricDescriptors("count", {
    matched: "Queries with matches", empty: "Empty queries", timeout: "Query timeouts", error: "Query errors",
    cancelled: "Cancelled queries", unknown: "Unclassified query outcomes", truncated: "Truncated queries",
  })],
  latency: metricDescriptors("ms", { ...p95Labels, queryP50: "Query latency p50 (bucket upper bound)",
    buildP50: "Snapshot build latency p50 (bucket upper bound)", waitP50: "Snapshot wait p50 (bucket upper bound)" }),
  plans: [...metricDescriptors("ratio", { planCoverage: "Plan coverage", indexedPlanRate: "Pure index use among known plans",
    candidateFileRate: "Candidate file ratio" }), ...metricDescriptors("count", { indexed: "Indexed plans", scan: "Scan plans",
    mixed: "Mixed plans", unknown: "Unknown plans", noNarrowing: "Plans with no index narrowing" })],
  incremental: [...metricDescriptors("ratio", { coverage: "Incremental build coverage", success: "Incremental build success rate" }),
    ...metricDescriptors("count", { published: "Incremental builds published", adaptive_full: "Adaptive full builds", control_full: "Full control builds", seeded: "Initial full builds", fallback_ready: "Full builds after an incremental failure", fallback_failed: "Failed full builds after an incremental failure" })],
  expiry: [...metricDescriptors("ratio", { rate: "TTL miss rate" }),
    ...metricDescriptors("count", { ttl: "TTL misses", absent: "No matching snapshot", scope: "Incompatible scope",
      validation: "Snapshot check failed", retention: "Retention removals" })],
  validation: [...metricDescriptors("ratio", { detection: "Snapshot lookup invalidation rate", coverage: "Snapshot lookup check coverage" }),
    ...metricDescriptors("count", { warnings: "Runtime index warnings", quarantined: "Quarantined snapshots" })],
  capacity: [...metricDescriptors("bytes", { checkout: "Cached checkout size", index: "Cached index size", residual: "Residual cache size" }),
    ...metricDescriptors("count", { readySnapshots: "Ready snapshots", expiredSnapshots: "Expired snapshots", measuredRoots: "Measured roots", incompleteRoots: "Incomplete latest samples" })],
} satisfies Record<string, MetricDescriptor[]>;
type Group = keyof typeof searchGroups;

function latencyPoint(limits: Summary["queryLatency"], p: "p50Ms" | "p95Ms"): MetricPoint {
  const value = limits[p];
  return { value, denominator: limits.samples, ...(value === null ? { reason: limits.samples ? "above_histogram" : "no_samples" } : {}) };
}

function searchPoints(stats: Summary, group: Exclude<Group, "capacity">): MetricValues {
  const p95 = () => ({ queryP95: latencyPoint(stats.queryLatency, "p95Ms"), buildP95: latencyPoint(stats.buildLatency, "p95Ms"),
    waitP95: latencyPoint(stats.waitLatency, "p95Ms") });
  const d = stats.delivery;
  const measured = (n: number, total: number) => ratioPoint(total ? n / total : null, n, total);
  switch (group) {
    case "overview": {
      const total = stats.lookups.hit + stats.lookups.miss;
      const lookup = stats.evaluation.lookup;
      return { sameRevisionRate: ratioPoint(lookup.sameRevisionRate, lookup.sameRevision, lookup.measured),
        snapshotHitRate: ratioPoint(stats.snapshotHitRate, stats.lookups.hit, total),
        snapshotMissRate: ratioPoint(stats.snapshotMissRate, stats.lookups.miss, total), ...p95() };
    }
    case "lookups": return stats.lookups;
    case "builds": return stats.builds;
    case "queries": return { ...stats.queries, truncated: stats.truncated,
      firstMatch: measured(d.firstMatched, d.firstKnown), recovered: measured(d.recovered, d.retries),
      laterRead: measured(d.reads, d.tracked), cited: measured(d.cited, d.tracked),
      errorRate: ratioPoint(stats.queryErrorRate, stats.queries.error,
        Object.values(stats.queries).reduce((sum, count) => sum + count, 0)),
      matchRate: ratioPoint(stats.queryMatchRate, stats.queries.matched, stats.queries.matched + stats.queries.empty) };
    case "latency": return { ...p95(), queryP50: latencyPoint(stats.queryLatency, "p50Ms"),
      buildP50: latencyPoint(stats.buildLatency, "p50Ms"), waitP50: latencyPoint(stats.waitLatency, "p50Ms") };
    case "plans": {
      const known = stats.plans.indexed + stats.plans.scan + stats.plans.mixed;
      return { ...stats.plans, planCoverage: ratioPoint(stats.planCoverage, known, Object.values(stats.queries).reduce((a, b) => a + b, 0)),
        indexedPlanRate: ratioPoint(stats.indexedPlanRate, stats.plans.indexed, known),
        candidateFileRate: ratioPoint(stats.candidateFileRate, stats.candidates, stats.totalFiles) };
    }
    case "incremental": {
      const incremental = stats.evaluation.incremental;
      return { coverage: ratioPoint(incremental.coverage, incremental.published, incremental.requested),
        success: ratioPoint(incremental.successRate, incremental.published, incremental.attempts),
        adaptive_full: incremental.adaptive_full, control_full: incremental.control_full,
        published: incremental.published, seeded: incremental.seeded,
        fallback_ready: incremental.fallback_ready, fallback_failed: incremental.fallback_failed };
    }
    case "expiry": {
      const { lookup, skips } = stats.evaluation;
      const { ttl, measured, absent, scope, validation } = lookup;
      return { rate: ratioPoint(lookup.expiryRate, ttl, measured), ttl, absent, scope, validation, retention: skips.retention };
    }
    case "validation": {
      const checks = stats.evaluation.validation.lookup!;
      return { detection: ratioPoint(checks.detectionRate, checks.invalid, checks.completed),
        coverage: ratioPoint(checks.coverage, checks.completed, checks.required),
        warnings: stats.evaluation.validation.runtime_diagnostic!.invalid,
        quarantined: Object.values(stats.evaluation.quarantined).reduce((sum, count) => sum + count, 0) };
    }
  }
}

type Slot = ReturnType<typeof seriesBuckets>[number];
type History = Awaited<ReturnType<Store["capacityHistory"]>>;
function emptyValues(metrics: readonly MetricDescriptor[]) {
  return Object.fromEntries(metrics.map(({ id }) => [id, null]));
}

function capacityBuckets(slots: Slot[], history: History, retainedFrom: number): SeriesBucket[] {
  let next = 0;
  return slots.map(({ start, ...slot }) => {
    if (slot.to <= retainedFrom) return { ...slot, state: "outside_retention", values: emptyValues(searchGroups.capacity) };
    let latest: History["buckets"][number] | undefined;
    let measured: typeof latest;
    while (next < history.buckets.length && history.buckets[next]!.from < slot.to) {
      const snapshot = history.buckets[next++]!;
      if (snapshot.from < Math.max(start, retainedFrom, slot.from) || snapshot.from + hour > slot.to) continue;
      latest = snapshot;
      if (snapshot.bytes) measured = snapshot;
    }
    const sample = measured ?? latest;
    if (!sample) return { ...slot, state: "empty", values: emptyValues(searchGroups.capacity) };
    return { ...slot, state: history.truncated || sample.incompleteRoots > 0 ? "partial" : "recorded",
      sampledHour: sample.from, measuredRoots: sample.measuredRoots, observedRoots: sample.roots, incompleteRoots: sample.incompleteRoots,
      values: { ...(sample.bytes ?? { checkout: null, index: null, residual: null }),
        readySnapshots: sample.readySnapshots, expiredSnapshots: history.truncated ? null : sample.expiredSnapshots, measuredRoots: sample.measuredRoots, incompleteRoots: sample.incompleteRoots } };
  });
}

export function createSearchSeriesReader(store: Store, retentionDays: () => number) {
  return async (context: Context) => {
    context.header("Cache-Control", "no-store");
    const asOf = Date.now();
    const group = context.req.query("group") ?? "overview";
    const plan = parseSeriesWindow(context, asOf, group === "capacity");
    if (!plan || !plan.window || !Object.hasOwn(searchGroups, group)) {
      return context.json({ error: "bad_request", message: "Invalid series window, step or group.", availableSteps: plan?.validSteps }, 400);
    }
    const selected = group as Group;
    const metrics = searchGroups[selected];
    const { window, width, step, validSteps } = plan;
    const days = retentionDays();
    const retainedFrom = asOf - days * OBSERVABILITY_DAY_MS;
    const retained = { ...window, from: Math.max(window.from, retainedFrom) };
    const slots = seriesBuckets(window, width);
    try {
      let buckets: SeriesBucket[];
      let truncated = false;
      if (selected === "capacity") {
        const complete = { ...retained, from: Math.ceil(retained.from / hour) * hour, to: Math.floor(retained.to / hour) * hour };
        const history = complete.to > complete.from ? await store.capacityHistory(complete)
          : { intervalSeconds: 3600, buckets: [], truncated: false };
        buckets = capacityBuckets(slots, history, retainedFrom);
        truncated = history.truncated;
      } else {
        const rows = retained.from < retained.to ? await store.readSeries(retained, days, width) : [];
        const grouped = rowsByInterval(rows, width);
        buckets = slots.map(({ start, ...slot }) => {
          if (slot.to <= retainedFrom) return { ...slot, state: "outside_retention", values: emptyValues(metrics) };
          const activity = grouped.get(start) ?? [];
          return { ...slot, state: slot.from < retainedFrom ? "partial" : activity.length ? "recorded" : "empty",
            values: searchPoints(summarizeSearch(activity), selected) };
        });
      }
      return context.json({ group: selected, window, asOf, retainedFrom, step, availableSteps: validSteps, metrics, buckets,
        coverageKnown: false, collection: "best_effort", truncated });
    } catch {
      return context.json({ error: "stats_unavailable", message: "Stored code search trends are unavailable for this request." }, 503);
    }
  };
}

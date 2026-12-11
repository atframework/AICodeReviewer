import { REVIEW_CLASSIFICATION_INCOMPLETE_REASONS } from "@aicr/core";
import { readMetricPlanning, readRoutingMetricRows, summarizeMetricClassifierInputs, summarizeMetricReferences } from "@aicr/store";
import type { Context } from "hono";
import { metricDescriptors, parseSeriesWindow, ratioPoint, rowsByInterval, seriesBuckets,
  type MetricDescriptor, type MetricValues, type SeriesBucket } from "./observability-series-window.js";
import type { RoutingStatsOptions } from "./routing-route.js";
import { summarizeRoutingStrata } from "./review-routing-summary.js";

const sampleLabels = { eligible: "Eligible decisions", selected: "Sampled decisions",
  decisive: "Decisive assessments", unknown: "Unknown sample outcomes" };
const phases = [["shadow", "Simple-to-complex shadow"], ["reverse_shadow", "Complex-to-simple replay"]] as const;
const referenceLabels = { total: "Reference jobs", settled: "Settled reference jobs", unknownCostCount: "Jobs with unknown cost" };
const reasonLabels = (reasons: readonly string[]) => Object.fromEntries(reasons.map(reason => [reason, reason]));
const routingGroups = {
  quality: [...metricDescriptors("ratio", { misroute: "Estimated misrouting" }), ...metricDescriptors("count", sampleLabels)],
  coverage: (["simple", "complex"] as const).flatMap(tier => metricDescriptors("count",
    Object.fromEntries(Object.entries(sampleLabels).map(([key, label]) => [tier + "." + key, label])),
    tier === "simple" ? "Simple tier" : "Complex tier")),
  effective: metricDescriptors("count", { simple: "Effective simple samples", complex: "Effective complex samples", required: "Required effective samples" }),
  disagreements: [
    ...metricDescriptors("ratio", { under: "Sampled under-routing", over: "Sampled over-routing" }),
    ...metricDescriptors("count", { tn: "Sampled simple assignments confirmed", fn: "Sampled under-routing",
      fp: "Sampled over-routing", tp: "Sampled complex assignments confirmed" }),
  ],
  unknown: metricDescriptors("count", { unknown: "Unknown sample outcomes" }),
  classifier: metricDescriptors("count", { incomplete: "Decisions with incomplete classifier input",
    ...reasonLabels([...REVIEW_CLASSIFICATION_INCOMPLETE_REASONS, "unrecorded"]) }),
  references: phases.flatMap(([phase, label]) => [
    ...metricDescriptors("count", Object.fromEntries(Object.entries(referenceLabels).map(([key, text]) => [phase + "." + key, text])), label),
    ...metricDescriptors("microdollars", { [phase + ".cost"]: "Known reference cost" }, label),
  ]),
  review_strategies: [],
  planning_strategies: [],
} satisfies Record<string, MetricDescriptor[]>;
type Group = keyof typeof routingGroups;
type Rows = Awaited<ReturnType<typeof readRoutingMetricRows>>;
type Evaluation = ReturnType<typeof summarizeRoutingStrata>;

function samples(stats: Pick<Evaluation, "eligible" | "selected" | "decisive" | "unknown">) {
  return { eligible: stats.eligible, selected: stats.selected, decisive: stats.decisive, unknown: stats.unknown };
}

function evaluationPoints(stats: Evaluation, group: Group): MetricValues {
  switch (group) {
    case "quality": {
      const band = stats.misrouteInterval;
      return { ...samples(stats), misroute: {
        value: stats.misrouteRate, denominator: stats.eligible,
        ...(stats.estimatedCounts ? { numerator: stats.estimatedCounts.fn + stats.estimatedCounts.fp } : {}),
        ...(band ? { lower: band.lower, upper: band.upper } : {}),
        ...(stats.misrouteRate === null ? { reason: stats.eligible ? "insufficient_assessment" : "no_samples" } : {}),
      } };
    }
    case "coverage": return Object.fromEntries((["simple", "complex"] as const).flatMap(tier =>
      Object.entries(samples(stats[tier])).map(([id, value]) => [tier + "." + id, value])));
    case "effective": return { simple: stats.simple.effectiveSampleSize, complex: stats.complex.effectiveSampleSize,
      required: stats.minEffectivePerTier };
    case "disagreements": return { ...stats.rawCounts,
      under: ratioPoint(stats.simpleSampleMissRate, stats.rawCounts.fn, stats.simple.decisive),
      over: ratioPoint(stats.complexSampleOveruseRate, stats.rawCounts.fp, stats.complex.decisive) };
    case "unknown": return { unknown: stats.unknown, ...stats.unknownByReason };
    default: return {};
  }
}

function nonEvaluationPoints(rows: Rows, group: "classifier" | "references"): MetricValues {
  if (group === "classifier") {
    const data = summarizeMetricClassifierInputs(rows.filter(row => row.kind === "input"));
    return { incomplete: data.incomplete, ...data.byReason };
  }
  const references = rows.filter(row => row.kind === "reference");
  const refs = summarizeMetricReferences(references);
  return Object.fromEntries(phases.flatMap(([phase]) => {
    const stats = refs.find(row => row.phase === phase);
    return [[phase + ".cost", stats && references.some(row => row.phase === phase && Number(row.known_cost) > 0) ? stats.costMicros : null],
      ...Object.keys(referenceLabels).map(key => [phase + "." + key, stats?.[key as keyof typeof referenceLabels] ?? 0])];
  }));
}

type StrategyRow = { strategy_name: string | null; observations: number | string; bucket_at?: number | string | null };
function strategySeries(rows: StrategyRow[], width: number) {
  const byInterval = rowsByInterval(rows, width);
  const totals = new Map<string | null, number>();
  for (const row of rows) totals.set(row.strategy_name, (totals.get(row.strategy_name) ?? 0) + Number(row.observations));
  const top = [...totals].sort(([left, a], [right, b]) => b - a || JSON.stringify(left).localeCompare(JSON.stringify(right)))
    .slice(0, 5).map(([name]) => name);
  const id = (name: string | null) => "strategy:" + JSON.stringify(name);
  const hasOther = totals.size > top.length;
  const metrics: MetricDescriptor[] = top.map(name => ({
    id: id(name), label: name ?? "Unrecorded", literal: name !== null, unit: "count",
  }));
  if (hasOther) metrics.push({ id: "other", label: "Other strategies", unit: "count" });
  return { metrics, read(start: number) {
    const rowsInBucket = byInterval.get(start) ?? [];
    const values: MetricValues = Object.fromEntries(metrics.map(metric => [metric.id, 0]));
    for (const row of rowsInBucket) {
      const key = top.includes(row.strategy_name) ? id(row.strategy_name) : "other";
      values[key] = Number(values[key]) + Number(row.observations);
    }
    return { values, hasRows: rowsInBucket.length > 0 };
  } };
}

export function createRoutingSeriesReader(options: RoutingStatsOptions) {
  return async (context: Context) => {
    context.header("Cache-Control", "no-store");
    const asOf = Date.now();
    const plan = parseSeriesWindow(context, asOf);
    const group = context.req.query("group") ?? "quality";
    if (!plan || !plan.window || !Object.hasOwn(routingGroups, group)) {
      return context.json({ error: "bad_request", message: "Invalid series window, step or group.", availableSteps: plan?.validSteps }, 400);
    }
    const { window, step, width, validSteps } = plan;
    const selected = group as Group;
    try {
      const days = options.retentionDays?.() ?? 30;
      const slots = seriesBuckets(window, width);
      let metrics = routingGroups[selected];
      let buckets: SeriesBucket[];
      if (selected === "planning_strategies" || selected === "review_strategies") {
        const rows = selected === "planning_strategies" ? await readMetricPlanning(options.store, options.namespace, window, days, width)
          : (await readRoutingMetricRows(options.store, options.namespace, window, days, width)).filter(row => row.kind === "strategy");
        const strategies = strategySeries(rows, width);
        metrics = strategies.metrics;
        buckets = slots.map(({ start, ...slot }) => {
          const { values, hasRows } = strategies.read(start);
          return { ...slot, values, state: hasRows ? "recorded" : "empty" };
        });
      } else {
        const grouped = rowsByInterval(await readRoutingMetricRows(options.store, options.namespace, window, days, width), width);
        const seenReasons = new Set<string>();
        buckets = slots.map(({ start, ...slot }) => {
          const rows = grouped.get(start) ?? [];
          const values = selected === "classifier" || selected === "references" ? nonEvaluationPoints(rows, selected)
            : evaluationPoints(summarizeRoutingStrata(rows.filter(row => row.kind === "evaluation"), { ...window, ...slot },
              options.minimumEffectiveSamples(window.workspace)), selected);
          if (selected === "unknown") for (const key of Object.keys(values)) if (key !== "unknown") seenReasons.add(key);
          return { ...slot, values, state: rows.length ? "recorded" : "empty" };
        });
        if (selected === "unknown") metrics = [...metrics, ...metricDescriptors("count", reasonLabels([...seenReasons].sort()))];
        for (const bucket of buckets) for (const { id } of metrics) if (!Object.hasOwn(bucket.values, id)) bucket.values[id] = 0;
      }
      return context.json({ group: selected, window, asOf, step, availableSteps: validSteps, metrics, buckets, coverageKnown: false });
    } catch {
      return context.json({ error: "stats_unavailable", message: "Routing trends are unavailable for this request." }, 503);
    }
  };
}

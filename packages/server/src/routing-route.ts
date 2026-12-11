import type { Context } from "hono";

import { readMetricPlanning, readRoutingMetrics, summarizeMetricClassifierInputs, summarizeMetricReferences,
  summarizeMetricStrategies, type StoreDb } from "@aicr/store";

import { summarizeRoutingStrata } from "./review-routing-summary.js";
import { readObservabilityWindow } from "./observability-window.js";

export interface RoutingStatsOptions {
  readonly store: StoreDb;
  readonly namespace: string;
  readonly minimumEffectiveSamples: (workspace?: string) => number;
  readonly retentionDays?: () => number;
}

export function createRoutingStatsReader(options: RoutingStatsOptions) {
  return async (c: Context) => {
    c.header("Cache-Control", "no-store");
    const scope = readObservabilityWindow(c);
    if (!scope) {
      return c.json({ error: "bad_request", message: "Supply an increasing UTC window up to 31 days and an optional workspace." }, 400);
    }
    try {
      const days = options.retentionDays?.() ?? 30;
      const [routing, planning] = await Promise.all([
        readRoutingMetrics(options.store, options.namespace, scope, days), readMetricPlanning(options.store, options.namespace, scope, days),
      ]);
      const strategyUsage = [...summarizeMetricStrategies(routing.strategy, "review_routing"), ...summarizeMetricStrategies(planning, "task_planning")];
      return c.json({ ...summarizeRoutingStrata(routing.evaluation, scope, options.minimumEffectiveSamples(scope.workspace)),
        classifierInput: summarizeMetricClassifierInputs(routing.classifierInputs),
        referenceJobs: summarizeMetricReferences(routing.references), strategyUsage });
    } catch {
      return c.json({ error: "stats_unavailable", message: "Routing statistics are unavailable for this request." }, 503);
    }
  };
}

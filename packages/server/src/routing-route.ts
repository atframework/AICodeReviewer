import type { Context } from "hono";

import { createReviewRouteShadowStore, readRoutingEvaluationStrata, readRoutingStrategyUsage, type StoreDb } from "@aicr/store";

import { summarizeRoutingStrata } from "./review-routing-summary.js";
import { readObservabilityWindow } from "./observability-window.js";

export function createRoutingStatsReader(options: {
  readonly store: StoreDb;
  readonly namespace: string;
  readonly minimumEffectiveSamples: (workspace?: string) => number;
}) {
  const queue = createReviewRouteShadowStore(options.store, options.namespace);
  return async (c: Context) => {
    c.header("Cache-Control", "no-store");
    const scope = readObservabilityWindow(c);
    if (!scope) {
      return c.json({ error: "bad_request", message: "Supply an increasing UTC window up to 31 days and an optional workspace." }, 400);
    }
    try {
      const [rows, referenceJobs, strategyUsage] = await Promise.all([
        readRoutingEvaluationStrata(options.store, options.namespace, scope), queue.statistics(scope),
        readRoutingStrategyUsage(options.store, options.namespace, scope),
      ]);
      return c.json({ ...summarizeRoutingStrata(rows, scope, options.minimumEffectiveSamples(scope.workspace)), referenceJobs, strategyUsage });
    } catch {
      return c.json({ error: "stats_unavailable", message: "Routing statistics are unavailable for this request." }, 503);
    }
  };
}

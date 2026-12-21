import type { Context } from "hono";
import { SEARCH_DURATION_SECONDS, type createSearchObservationStore } from "@aicr/store";

import { OBSERVABILITY_DAY_MS, readObservabilityWindow } from "./observability-window.js";
import { createCacheEvaluation, isCacheAssessment } from "./tgrep-cache-evaluation.js";

import { createSearchDelivery } from "./search-delivery.js";

type ObservationStore = ReturnType<typeof createSearchObservationStore>;
type ObservationRows = Awaited<ReturnType<ObservationStore["read"]>>;
const ratio = (numerator: number, denominator: number) => denominator > 0 ? numerator / denominator : null;

function createHistogram() {
  const counts = Array<number>(SEARCH_DURATION_SECONDS.length).fill(0);
  const upper = (fraction: number): number | null => {
    const rank = Math.ceil(counts.reduce((total, count) => total + count, 0) * fraction);
    if (!rank) return null;
    let sum = 0;
    const index = counts.findIndex(count => (sum += count) >= rank);
    const bucket = SEARCH_DURATION_SECONDS[index];
    return bucket === undefined || bucket === "+Inf" ? null : Number(bucket) * 1000;
  };
  return {
    add(bucket: number | null, count: number) {
      // Earlier writers encoded durations above the last finite boundary as -1.
      const index = bucket === -1 ? counts.length - 1 : bucket;
      if (index !== null && counts[index] !== undefined) counts[index] += count;
    },
    latency: () => ({ p50Ms: upper(0.5), p95Ms: upper(0.95), samples: counts.reduce((total, count) => total + count, 0) }),
  };
}

export function summarizeSearch(rows: ObservationRows, evaluation = createCacheEvaluation()) {
  const lookups = { hit: 0, miss: 0, error: 0, bypass: 0 };
  const builds = { ready: 0, failed: 0 };
  const queries = { matched: 0, empty: 0, error: 0, cancelled: 0, timeout: 0, unknown: 0 };
  const plans = { indexed: 0, scan: 0, mixed: 0, unknown: 0, noNarrowing: 0 };
  const delivery = createSearchDelivery();
  const waitTime = createHistogram();
  const updates = createHistogram();
  const seeds = createHistogram();
  const fullStrategy = createHistogram();
  const buildTime = createHistogram();
  const queryTime = createHistogram();
  let truncated = 0;
  let candidates = 0;
  let totalFiles = 0;
  let latestEventAt: number | null = null;
  for (const row of rows) {
    const count = Number(row.events);
    latestEventAt = Math.max(latestEventAt ?? -Infinity, Number(row.latest_at));
    if (isCacheAssessment(row.kind)) {
      evaluation.add(row.kind, row.outcome, count);
      if (row.kind === "incremental" && row.outcome === "published") updates.add(row.duration_bucket, count);
      if (row.kind === "incremental" && row.outcome === "seeded") seeds.add(row.duration_bucket, count);
      if (row.kind === "incremental" && (row.outcome === "control_full" || row.outcome === "adaptive_full"))
        fullStrategy.add(row.duration_bucket, count);
    } else if (row.kind === "lookup") {
      if (Object.hasOwn(lookups, row.outcome)) lookups[row.outcome as keyof typeof lookups] += count;
      waitTime.add(row.duration_bucket, count);
    } else if (row.kind === "build") {
      if (Object.hasOwn(builds, row.outcome)) builds[row.outcome as keyof typeof builds] += count;
      buildTime.add(row.duration_bucket, count);
    } else if (row.kind === "bypass_reason") {
      delivery.bypass(row.outcome, count);
    } else if (row.kind === "evidence") {
      delivery.evidence(row.outcome, count);
    } else if (row.kind === "query_diagnostic") {
      const [intent, first, reason, , retry, outcome, fallbackReason] = row.outcome.split(":");
      if (intent && first && outcome) delivery.diagnostic(intent, first, reason, retry, outcome, fallbackReason, count);
    } else if (row.kind === "query") {
      if (Number(row.measured)) delivery.query(row.outcome, Number(row.measured), Number(row.output_bytes),
        Number(row.estimated_tokens), Number(row.retries), Number(row.row_limits), Number(row.byte_limits));
      if (Object.hasOwn(queries, row.outcome)) queries[row.outcome as keyof typeof queries] += count;
      queryTime.add(row.duration_bucket, count);
      if (row.plan) plans[row.plan] += count;
      truncated += Number(row.truncated);
      plans.noNarrowing += Number(row.no_narrowing);
      candidates += Number(row.candidates);
      totalFiles += Number(row.total_files);
    }
  }
  const decisions = lookups.hit + lookups.miss;
  const knownPlans = plans.indexed + plans.scan + plans.mixed;
  return {
    evaluation: evaluation.stats(), delivery: delivery.stats(),
    incrementalLatency: updates.latency(), seedLatency: seeds.latency(), fullStrategyLatency: fullStrategy.latency(),
    lookups, snapshotHitRate: ratio(lookups.hit, decisions), snapshotMissRate: ratio(lookups.miss, decisions),
    waitLatency: waitTime.latency(), builds, buildLatency: buildTime.latency(),
    queries, queryErrorRate: ratio(queries.error, Object.values(queries).reduce((sum, count) => sum + count, 0)),
    queryMatchRate: ratio(queries.matched, queries.matched + queries.empty), queryLatency: queryTime.latency(),
    truncated, plans, planCoverage: ratio(knownPlans, Object.values(queries).reduce((sum, count) => sum + count, 0)),
    indexedPlanRate: ratio(plans.indexed, knownPlans), candidates, totalFiles, candidateFileRate: ratio(candidates, totalFiles), latestEventAt,
  };
}

export function createSearchWindowReader(store: ObservationStore, retentionDays: () => number, incrementalEnabled?: boolean) {
  return async (context: Context): Promise<Response> => {
    const now = Date.now();
    const window = readObservabilityWindow(context, now);
    if (!window) return context.json({ error: "bad_request", message: "Supply an increasing UTC window up to 31 days and an optional workspace." }, 400);
    const retention = retentionDays();
    const retainedFrom = now - retention * OBSERVABILITY_DAY_MS;
    try {
      const retained = { ...window, from: Math.max(window.from, retainedFrom) };
      const available = retained.from < retained.to;
      const activity = available ? await store.readForWindow(retained, retention) : { rows: [], workspaces: { ids: [], truncated: false } };
      const workspaces = window.workspace === undefined ? activity.workspaces : undefined;
      const { roots, truncated } = await store.currentCapacity(now - 2 * OBSERVABILITY_DAY_MS, window.workspace);
      const cache = summarizeCurrentSearchCapacity({ roots, truncated }, now);
      const capacityHistory = available ? await store.capacityHistory(retained) : undefined;
      return context.json({ scope: "window", incrementalEnabled, window, retainedFrom, collection: "best_effort", workspaces, currentCache: cache, capacityHistory, ...summarizeSearch(activity.rows) });
    } catch {
      return context.json({ error: "stats_unavailable", message: "Stored code search statistics are unavailable for this request." }, 503);
    }
  };
}

export function summarizeCurrentSearchCapacity({ roots, truncated }: Awaited<ReturnType<ObservationStore["currentCapacity"]>>, now: number) {
  const aggregate = { checkout: 0n, index: 0n, residual: 0n };
  let sampledAt: number | null = null;
  let incompleteRoots = 0;
  let staleRoots = 0;
  let readySnapshots = 0;
  for (const root of roots) {
    if (root.attempt_complete !== 1) incompleteRoots++;
    if (root.sampled_at === null || Number(root.sampled_at) < now - 2 * 60 * 60 * 1000) staleRoots++;
    if (root.sampled_at !== null) sampledAt = Math.max(sampledAt ?? -Infinity, Number(root.sampled_at));
    readySnapshots += Number(root.ready_snapshots);
    aggregate.checkout += BigInt(root.checkout_bytes ?? 0);
    aggregate.index += BigInt(root.index_bytes ?? 0);
    aggregate.residual += BigInt(root.residual_bytes ?? 0);
  }
  const expiredSnapshots = truncated || staleRoots || incompleteRoots || roots.some(root => root.expired_snapshots == null)
    ? null : roots.reduce((sum, root) => sum + Number(root.expired_snapshots), 0);
  const cache = roots.length === 0 ? null : { accounting: "logical_unique_within_root", roots: roots.length,
    truncated, incompleteRoots, staleRoots, sampledAt, readySnapshots, expiredSnapshots,
    bytes: { checkout: String(aggregate.checkout), index: String(aggregate.index), residual: String(aggregate.residual) } };
  return cache;
}

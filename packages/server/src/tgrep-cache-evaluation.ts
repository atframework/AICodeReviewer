import { searchIncrementalOutcomes, type SearchCacheAssessment } from "@aicr/store";
import { metricPoint, type ReviewMetricLabels, type ReviewMetricSeries } from "./review-metric-series.js";

const phases = ["lookup", "background", "runtime", "runtime_diagnostic"] as const;
const results = ["valid", "missing", "malformed", "binding", "content", "invalid", "incomplete"] as const;
const ratio = (numerator: number, denominator: number) => denominator ? numerator / denominator : null;

export function createCacheEvaluation() {
  const incremental = Object.fromEntries(searchIncrementalOutcomes.map(key => [key, 0])) as Record<typeof searchIncrementalOutcomes[number], number>;
  const lookup = { hit: 0, absent: 0, ttl: 0, scope: 0, validation: 0 };
  const skips = { ttl: 0, scope: 0, retention: 0 };
  const quarantined = { lookup: 0, runtime: 0, background: 0 };
  const validation = Object.fromEntries(phases.map(phase => [phase, Object.fromEntries(results.map(result => [result, 0]))])) as
    Record<typeof phases[number], Record<typeof results[number], number>>;

  function add(kind: SearchCacheAssessment["kind"], outcome: string, count: number): void {
    if (kind === "incremental" && Object.hasOwn(incremental, outcome)) incremental[outcome as keyof typeof incremental] += count;
    if (kind === "lookup_result" && Object.hasOwn(lookup, outcome)) lookup[outcome as keyof typeof lookup] += count;
    if (kind === "cache_skip" && Object.hasOwn(skips, outcome)) skips[outcome as keyof typeof skips] += count;
    if (kind === "quarantine" && Object.hasOwn(quarantined, outcome)) quarantined[outcome as keyof typeof quarantined] += count;
    if (kind === "validation") {
      const [phase, result] = outcome.split(":") as [keyof typeof validation, keyof typeof validation.lookup];
      if (Object.hasOwn(validation, phase) && Object.hasOwn(validation[phase], result)) validation[phase][result] += count;
    }
  }

  function stats() {
    const phasesWithCounts = Object.fromEntries(phases.map(stage => {
      const counts = validation[stage];
      const invalid = counts.missing + counts.malformed + counts.binding + counts.content + counts.invalid;
      const completed = counts.valid + invalid;
      const required = completed + counts.incomplete;
      return [stage, { ...counts, invalid, completed, required,
        detectionRate: ratio(invalid, completed), coverage: ratio(completed, required) }];
    }));
    const requested = Object.values(incremental).reduce((sum, value) => sum + value, 0);
    const measured = Object.values(lookup).reduce((sum, n) => sum + n, 0);
    const attempts = incremental.published + incremental.fallback_ready + incremental.fallback_failed;
    return {
      lookup: { ...lookup, measured, sameRevision: measured - lookup.absent, sameRevisionRate: ratio(measured - lookup.absent, measured),
        expiryRate: ratio(lookup.ttl, measured) },
      incremental: { ...incremental, requested, attempts, coverage: ratio(incremental.published, requested),
        fallbackRate: ratio(incremental.fallback_ready + incremental.fallback_failed, attempts),
        successRate: ratio(incremental.published, attempts) },
      validation: phasesWithCounts, quarantined: { ...quarantined }, skips: { ...skips },
    };
  }

  function series(labels: ReviewMetricLabels = {}, window = false): ReviewMetricSeries[] {
    const prefix = window ? "aicr_tgrep_window_" : "aicr_tgrep_";
    const suffix = window ? "" : "_total";
    const type = window ? "gauge" as const : "counter" as const;
    return [
      { name: `${prefix}lookup_results${suffix}`, type, unit: "{lookup}",
        points: Object.entries(lookup).map(([outcome, count]) => metricPoint(count, { ...labels, outcome })) },
      { name: `${prefix}incremental_preparations${suffix}`, type, unit: "{build}",
        points: Object.entries(incremental).map(([outcome, count]) => metricPoint(count, { ...labels, outcome })) },
      { name: `${prefix}index_checks${suffix}`, type, unit: "{check}",
        points: phases.flatMap(stage => Object.entries(validation[stage])
          .map(([outcome, count]) => metricPoint(count, { ...labels, stage, outcome }))) },
      { name: `${prefix}quarantined_snapshots${suffix}`, type, unit: "{snapshot}",
        points: Object.entries(quarantined).map(([stage, count]) => metricPoint(count, { ...labels, stage })) },
      { name: `${prefix}cache_skips${suffix}`, type, unit: "{event}",
        points: Object.entries(skips).map(([outcome, count]) => metricPoint(count, { ...labels, outcome })) },
    ];
  }
  return { add, stats, series };
}

export function isCacheAssessment(kind: string): kind is SearchCacheAssessment["kind"] {
  return kind === "lookup_result" || kind === "incremental" || kind === "validation" || kind === "quarantine" || kind === "cache_skip";
}

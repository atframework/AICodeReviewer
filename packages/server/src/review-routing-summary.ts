import type { RoutingGroupRow } from "@aicr/store";
import { summarizeRoutingEvaluation } from "./review-routing-estimate.js";

interface RoutingWindow {
  readonly from: number;
  readonly to: number;
  readonly workspace?: string;
}

interface RoutingGroup {
  readonly workspace: string;
  readonly taskKind: string;
  readonly policy: string;
  strategyName: string | null;
  readonly assigned: "simple" | "complex";
  readonly samplingVersion: number;
  readonly probability: number;
  eligible: number;
  selected: number;
  referenceSimple: number;
  referenceComplex: number;
}

export function summarizeRoutingStrata(rows: readonly RoutingGroupRow[], scope: RoutingWindow, minEffectivePerTier: number) {
  const groups = new Map<string, RoutingGroup>();
  const unknownByReason = new Map<string, number>();
  let ineligible = 0;
  let unsupportedReplay = 0;
  let latestDecisionAt: number | null = null;
  for (const row of rows) {
    const count = Number(row.observations);
    const time = Number(row.latest_decision);
    const samplingVersion = Number(row.sampling_version);
    const probability = Number(row.probability);
    if (!Number.isSafeInteger(count) || count <= 0 || !Number.isSafeInteger(time) || time < scope.from || time >= scope.to ||
      !Number.isSafeInteger(samplingVersion) || !Number.isFinite(probability) || probability < 0 || probability > 1 ||
      (row.eligible !== 0 && row.eligible !== 1) || (row.assigned !== "simple" && row.assigned !== "complex")) {
      throw new Error("Invalid persisted routing stratum.");
    }
    latestDecisionAt = Math.max(latestDecisionAt ?? time, time);
    if (!row.eligible) {
      ineligible += count;
      if (row.outcome === "unsupported_replay") unsupportedReplay += count;
      continue;
    }
    const key = JSON.stringify([row.workspace_id, row.task_kind, row.policy, row.assigned, samplingVersion, probability]);
    const group = groups.get(key) ?? { workspace: row.workspace_id, taskKind: row.task_kind, policy: row.policy, strategyName: null,
      assigned: row.assigned, samplingVersion, probability, eligible: 0, selected: 0, referenceSimple: 0, referenceComplex: 0 };
    group.strategyName ??= row.strategy_name ?? null;
    group.eligible += count;
    if (row.outcome !== "not_selected") {
      group.selected += count;
      switch (row.outcome) {
        case "simple": group.referenceSimple += count; break;
        case "complex": group.referenceComplex += count; break;
        default: unknownByReason.set(row.outcome, (unknownByReason.get(row.outcome) ?? 0) + count);
      }
    }
    groups.set(key, group);
  }
  return { scope: scope.workspace ?? null, window: { from: scope.from, to: scope.to }, latestDecisionAt, ineligible, unsupportedReplay,
    minEffectivePerTier, ...summarizeRoutingEvaluation([...groups.values()], minEffectivePerTier),
    unknownByReason: Object.fromEntries(unknownByReason), strata: [...groups.values()] };
}

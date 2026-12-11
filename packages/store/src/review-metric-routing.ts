import { REVIEW_CLASSIFICATION_INCOMPLETE_REASONS, type ReviewClassificationIncompleteReason } from "@aicr/core";
import type { StoreDb } from "./database.js";
import { shadowStatisticsQuery, type WorkspaceShadowStatisticsRow } from "./review-route-shadow-jobs.js";
import { readMetricRollups } from "./review-metric-rollups.js";
import { MAX_ROUTING_GROUPED_ROWS, routingInputCoverageQuery, routingStrataQuery, routingStrategyQuery,
  type RoutingGroupRow, type RoutingInputCoverageRow, type RoutingStrategyRow } from "./routing-strata.js";

type Window = { from: number; to: number; workspace?: string };
type BoundQuery = <Row extends object>(sql: string, values: (string | number)[]) => Promise<Row[]>;
type RoutingRow = ({ kind: "evaluation" } & RoutingGroupRow) | ({ kind: "reference" } & WorkspaceShadowStatisticsRow) |
  ({ kind: "strategy" } & RoutingStrategyRow) | ({ kind: "input" } & RoutingInputCoverageRow);

async function run<T extends object>(store: StoreDb, sql: string, params: (string | number)[]) {
  return store.kind === "sqlite" ? store.sqlite.prepare(sql).all(...params) as T[] : (await store.pool.query<T>(sql, params)).rows;
}

function rollupQuery(kind: StoreDb["kind"], execute: BoundQuery) {
  return <T extends object>(sql: string, params: (string | number)[]) => {
    let index = 0;
    return execute<T>(kind === "postgres" ? sql.replace(/\?/gu, () => `$${++index}`) : sql, params);
  };
}

export async function readRoutingMetricRows(store: StoreDb, namespace: string, window: Window, retentionDays: number,
  resolution?: number, execute: BoundQuery = (sql, params) => run(store, sql, params)) {
  const kind = store.kind;
  const read = <T extends object>({ sql, params }: ReturnType<typeof routingStrataQuery>) => execute<T>(sql, params);
  const readRaw = async (scope: Window, width?: number): Promise<RoutingRow[]> => {
    const [evaluation, strategy, reference, input] = await Promise.all([
      read<RoutingGroupRow>(routingStrataQuery(kind, namespace, scope, width)),
      read<RoutingStrategyRow>(routingStrategyQuery(kind, namespace, scope, "routing", width)),
      read<WorkspaceShadowStatisticsRow>(shadowStatisticsQuery(kind, namespace, scope, width)),
      read<RoutingInputCoverageRow>(routingInputCoverageQuery(kind, namespace, scope, width)),
    ]);
    if ([evaluation, strategy, reference, input].some(rows => rows.length > MAX_ROUTING_GROUPED_ROWS)) {
      throw new RangeError("Routing statistics window has too many distinct groups.");
    }
    return [...evaluation.map(row => ({ ...row, kind: "evaluation" as const })),
      ...reference.map(row => ({ ...row, kind: "reference" as const })),
      ...strategy.map(row => ({ ...row, kind: "strategy" as const })), ...input.map(row => ({ ...row, kind: "input" as const }))];
  };
  return readMetricRollups({ kind, namespace, family: "routing", window, query: rollupQuery(kind, execute), readRaw, retentionDays,
    ...(resolution === undefined ? {} : { resolution }) });
}

export async function readRoutingMetrics(store: StoreDb, namespace: string, window: Window, retentionDays: number, execute?: BoundQuery) {
  const res = await readRoutingMetricRows(store, namespace, window, retentionDays, undefined, execute);
  const evaluation = new Map<string, RoutingGroupRow>();
  for (const row of res) {
    if (row.kind !== "evaluation") continue;
    const key = JSON.stringify([row.workspace_id, row.task_kind, row.policy, row.assigned, row.sampling_version,
      row.probability, row.eligible, row.outcome, row.strategy_name]);
    const prior = evaluation.get(key);
    if (prior === undefined) evaluation.set(key, row);
    else evaluation.set(key, { ...prior, observations: Number(prior.observations) + Number(row.observations),
      latest_decision: Math.max(Number(prior.latest_decision), Number(row.latest_decision)) });
  }
  if (evaluation.size > MAX_ROUTING_GROUPED_ROWS) throw new RangeError("Routing statistics window has too many distinct strata.");
  return {
    evaluation: [...evaluation.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, row]) => row),
    references: res.filter(row => row.kind === "reference"),
    strategy: res.filter(row => row.kind === "strategy"),
    classifierInputs: res.filter(row => row.kind === "input"),
  };
}

function readInputReasons(json: string | null): readonly ReviewClassificationIncompleteReason[] {
  if (json === null) return [];
  try {
    const values: unknown = JSON.parse(json);
    return Array.isArray(values) ? REVIEW_CLASSIFICATION_INCOMPLETE_REASONS.filter(reason => values.includes(reason)) : [];
  } catch { return []; }
}

export function summarizeMetricClassifierInputs(rows: readonly RoutingInputCoverageRow[], workspace?: string) {
  const byReason: Partial<Record<ReviewClassificationIncompleteReason | "unrecorded", number>> = {};
  let incomplete = 0;
  for (const row of rows) {
    if (workspace !== undefined && row.workspace_id !== workspace) continue;
    const count = Number(row.observations);
    incomplete += count;
    const reasons = readInputReasons(row.reasons_json);
    if (reasons.length === 0) byReason.unrecorded = (byReason.unrecorded ?? 0) + count;
    else for (const reason of reasons) byReason[reason] = (byReason[reason] ?? 0) + count;
  }
  return { incomplete, byReason };
}

export function summarizeMetricReferences(rows: readonly WorkspaceShadowStatisticsRow[], workspace?: string) {
  const groups = new Map<string, { phase: WorkspaceShadowStatisticsRow["phase"]; total: number; settled: number; cost: bigint; unknownCostCount: number }>();
  for (const row of rows) {
    if (workspace !== undefined && row.workspace_id !== workspace) continue;
    const prior = groups.get(row.phase) ?? { phase: row.phase, total: 0, settled: 0, cost: 0n, unknownCostCount: 0 };
    prior.total += Number(row.total);
    prior.settled += Number(row.settled);
    prior.cost += BigInt(row.spent);
    prior.unknownCostCount += Number(row.unknown_cost);
    groups.set(row.phase, prior);
  }
  return [...groups.values()].sort((a, b) => a.phase.localeCompare(b.phase))
    .map(({ cost, ...row }) => ({ ...row, costMicros: String(cost) }));
}

export async function readMetricPlanning(store: StoreDb, namespace: string, window: Window, retentionDays: number, resolution?: number) {
  const readRaw = async (scope: Window, width?: number) => {
    const { sql, params } = routingStrategyQuery(store.kind, namespace, scope, "planning", width);
    const rows = await run<RoutingStrategyRow>(store, sql, params);
    if (rows.length > MAX_ROUTING_GROUPED_ROWS) throw new RangeError("Planning statistics window has too many distinct groups.");
    return rows;
  };
  return readMetricRollups({ kind: store.kind, namespace, family: "planning", window, retentionDays, readRaw,
    query: rollupQuery(store.kind, (sql, params) => run(store, sql, params)),
    ...(resolution === undefined ? {} : { resolution }) });
}

export function summarizeMetricStrategies(rows: readonly RoutingStrategyRow[], kind: "review_routing" | "task_planning") {
  const totals = new Map<string, { workspace: string; strategyName: string | null; kind: typeof kind; count: number }>();
  for (const row of rows) {
    const key = JSON.stringify([row.workspace_id, row.strategy_name]);
    const total = totals.get(key) ?? { workspace: row.workspace_id, strategyName: row.strategy_name, kind, count: 0 };
    total.count += Number(row.observations);
    totals.set(key, total);
  }
  if (totals.size > MAX_ROUTING_GROUPED_ROWS) throw new RangeError("Strategy statistics window has too many distinct groups.");
  return [...totals.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, row]) => row);
}

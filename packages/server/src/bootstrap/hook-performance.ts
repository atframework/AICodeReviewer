import { setTimeout as delay } from "node:timers/promises";

import type { HookStep } from "@aicr/plugin-host";
import { createSdkError, digestStructured, ErrorCode, SdkError, type Call } from "@aicr/plugin-sdk";
import type { HookPerformancePeriod, HookPerformanceRow, HookPerformanceView } from "@aicr/plugin-sdk/browser";
import type { StateMutation, StateStore } from "@aicr/plugin-sdk/contracts/storage";
import { HOOK_ATTEMPTS, type ReviewHookAttempt } from "./result-delivery-hooks.js";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const RETENTION = 60 * DAY; // Two adjacent 30-day windows.
const HOURS = "hook_performance_hour";
const EDGES = "hook_performance_edge";
const SEEN = "hook_performance_seen";
const GAPS = "hook_performance_gap";
const VERSION = 1;
const BOUNDS = [1, 5, 20, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000, 60000];
const hourOf = (at: number) => Math.floor(at / HOUR) * HOUR;
const stamp = (at: number) => String(hourOf(at)).padStart(16, "0");

type Group = Pick<HookPerformanceRow, "instanceId" | "version" | "operation" | "phase" | "channel" |
  "revision" | "timeoutMs" | "histogramVersion">;
type Count = "successes" | "denials" | "failures" | "timeouts" | "cancellations" | "unknown";
interface Histogram extends Record<Count, number> {
  firstAt: number;
  lastAt: number;
  buckets: number[];
  missingTimings: number;
}
interface Hour {
  readonly workspaceUid: string;
  readonly group: Group;
  readonly histogram: Histogram;
}
interface Edge {
  readonly workspaceUid: string;
  readonly groupId: string;
  readonly at: number;
  readonly count: Count;
  readonly bucket: number | null;
}
interface Series {
  readonly group: Group;
  readonly current: Histogram;
  readonly previous: Histogram;
}

function dimensions(attempt: ReviewHookAttempt, step: HookStep): Group {
  return {
    instanceId: step.instanceId, version: step.version, operation: attempt.operation,
    phase: step.phase, channel: attempt.channel ?? null, revision: attempt.revision,
    timeoutMs: step.timeoutMs, histogramVersion: VERSION,
  };
}

function countFor(decision: HookStep["decision"]): Count {
  switch (decision) {
    case "pass": case "patch": case "ok": return "successes";
    case "deny": return "denials";
    case "failed": return "failures";
    case "timed_out": return "timeouts";
    case "cancelled": return "cancellations";
    default: return "unknown";
  }
}

function bucketFor(ms: number): number | null {
  if (!Number.isFinite(ms) || ms < 0) return null;
  const bucket = BOUNDS.findIndex((bound) => ms <= bound);
  return bucket < 0 ? BOUNDS.length : bucket;
}

function empty(): Histogram {
  return {
    firstAt: Infinity, lastAt: -Infinity, successes: 0, denials: 0, failures: 0, timeouts: 0,
    cancellations: 0, unknown: 0, missingTimings: 0, buckets: Array(BOUNDS.length + 1).fill(0),
  };
}

function add(hist: Histogram, edge: Edge) {
  hist.firstAt = Math.min(hist.firstAt, edge.at);
  hist.lastAt = Math.max(hist.lastAt, edge.at);
  hist[edge.count]++;
  if (edge.count === "cancellations" || edge.count === "unknown") return;
  if (edge.bucket === null) hist.missingTimings++;
  else hist.buckets[edge.bucket]!++;
}

function merge(into: Histogram, from: Histogram) {
  into.firstAt = Math.min(into.firstAt, from.firstAt);
  into.lastAt = Math.max(into.lastAt, from.lastAt);
  for (const key of ["successes", "denials", "failures", "timeouts", "cancellations", "unknown", "missingTimings"] as const) {
    into[key] += from[key];
  }
  from.buckets.forEach((n, i) => { into.buckets[i]! += n; });
}

function summarize(hist: Histogram): HookPerformancePeriod | null {
  if (!Number.isFinite(hist.firstAt)) return null;
  const { buckets, ...counts } = hist;
  const samples = buckets.reduce((sum, n) => sum + n, 0);
  const known = counts.successes + counts.denials + counts.failures + counts.timeouts;
  const overflow: ("p50" | "p95" | "p99")[] = [];
  const estimate = (p: 50 | 95 | 99) => {
    if (!samples) return null;
    let rank = Math.ceil(p * samples / 100);
    for (const [index, upper] of BOUNDS.entries()) {
      rank -= buckets[index]!;
      if (rank <= 0) return upper;
    }
    overflow.push(`p${p}`);
    return null;
  };
  return {
    ...counts, samples, calls: known + counts.cancellations + counts.unknown,
    timeoutRate: known ? counts.timeouts / known : null,
    p50Ms: estimate(50), p95Ms: estimate(95), p99Ms: estimate(99), overflow,
  };
}

function compare(series: Series, peers: readonly Group[], truncated: boolean): HookPerformanceRow {
  const { group } = series;
  const current = summarize(series.current);
  const previous = summarize(series.previous);
  const reasons: HookPerformanceRow["reasons"][number][] = [];
  if (!current) reasons.push("no_current");
  if (!previous) reasons.push("no_baseline");
  if (peers.some((peer) => peer.version !== group.version)) reasons.push("version_changed");
  if (peers.some((peer) => peer.timeoutMs !== group.timeoutMs)) reasons.push("timeout_changed");
  if (peers.some((peer) => peer.revision !== group.revision)) reasons.push("policy_changed");
  const incomplete = truncated || !!current?.unknown || !!previous?.unknown;
  const missing = !!current?.missingTimings || !!previous?.missingTimings;
  if (incomplete) reasons.push("incomplete");
  if (missing) reasons.push("missing_timings");
  if (current?.overflow.length || previous?.overflow.length) reasons.push("overflow");
  const smaller = Math.min(current?.samples ?? 0, previous?.samples ?? 0);
  const small = (n: number) => [current, previous].some((entry) => entry && entry.samples < n);
  if (small(20)) reasons.push("insufficient_p95");
  if (small(100)) reasons.push("insufficient_p99");
  const delta = (field: "p50Ms" | "p95Ms" | "p99Ms", minimum: number) =>
    incomplete || missing || smaller < minimum || current?.[field] == null || previous?.[field] == null
      ? null : current[field] - previous[field];
  return {
    ...group, current, previous, reasons,
    delta: {
      p50Ms: delta("p50Ms", 1), p95Ms: delta("p95Ms", 20), p99Ms: delta("p99Ms", 100),
      timeoutRatePoints: incomplete || current?.timeoutRate == null || previous?.timeoutRate == null
        ? null : (current.timeoutRate - previous.timeoutRate) * 100,
    },
  };
}

function requireWorkspace(workspaceUid: string, call: Call) {
  if (!workspaceUid || workspaceUid !== call.scope.workspaceUid) {
    throw createSdkError(ErrorCode.Denied, "errors.hook_performance_workspace");
  }
}

export function configureHookPerformance({ store, now }: { store: StateStore; now: () => number }) {
  async function record(attempt: ReviewHookAttempt, call: Call): Promise<void> {
    const { workspaceUid, operationId, attemptId } = attempt;
    requireWorkspace(workspaceUid, call);
    if (attempt.state === "started") return;
    const cutoff = now() - RETENTION;
    const eligible = attempt.steps.filter((step) => step.decision !== "skipped" &&
      Number.isSafeInteger(step.endedAt) && step.endedAt >= cutoff);
    if (!eligible.length) return;

    // These counters are independent of the job's write lease, including after cancellation.
    const { queueLease: _lease, ...base } = call;
    const signal = AbortSignal.timeout(5000);
    const deadlineMs = Date.now() + 5000;
    const scoped = { ...base, signal, deadlineMs, fence: 0, scope: { ...base.scope, signal, deadlineMs } };
    // Bound the number of locks per transaction. The original sequence is
    // stable even if a replay contains only the observer tail of the chain.
    const batches = new Map<number, HookStep[]>();
    for (const step of eligible) {
      const index = Math.floor((step.seq - 1) / 128);
      const batch = batches.get(index) ?? [];
      batch.push(step);
      batches.set(index, batch);
    }
    for (const [index, steps] of batches) {
      const id = digestStructured([workspaceUid, operationId, attemptId, index]);
      try {
        await recordBatch(attempt, steps, id, scoped);
      } catch (error) {
        // A failed snapshot must not look like a performance improvement.
        // Record at most one anonymous warning per workspace and hour.
        const hours = new Set(steps.map(({ endedAt }) => hourOf(endedAt)));
        await store.commit({ preconditions: [], mutations: [...hours].map((hour) => ({
          collection: GAPS, key: digestStructured(workspaceUid) + ":" + stamp(hour) + ":gap", op: "put",
          value: { lastAt: hour + HOUR - 1 },
        })) }, scoped).catch(() => {});
        throw error;
      }
    }
  }

  async function recordBatch(attempt: ReviewHookAttempt, steps: HookStep[], id: string, scoped: Call) {
    const { workspaceUid } = attempt;
    const { signal } = scoped;
    const prefix = digestStructured(workspaceUid) + ":";
    for (let retry = 0; retry < 8; retry++) {
      signal.throwIfAborted();
      const ledger = await store.read<{ seqs: number[]; lastAt: number }>({ collection: SEEN, key: id }, scoped);
      const seen = new Set(ledger?.value.seqs);
      let lastAt = ledger?.value.lastAt ?? 0;
      const mutations: StateMutation[] = [];
      const groups = new Map<string, { group: Group; edges: Edge[] }>();
      for (const step of steps) {
        if (seen.has(step.seq)) continue;
        seen.add(step.seq);
        lastAt = Math.max(lastAt, step.endedAt);
        const group = dimensions(attempt, step);
        const groupId = digestStructured(group);
        const hour = prefix + stamp(step.endedAt) + ":";
        const edge: Edge = { workspaceUid, groupId, at: step.endedAt, count: countFor(step.decision), bucket: bucketFor(step.elapsedMs) };
        const key = hour + groupId;
        const batch = groups.get(key) ?? { group, edges: [] as Edge[] };
        batch.edges.push(edge);
        groups.set(key, batch);
        // Only coarse buckets and timestamps are needed to slice an incomplete UTC hour.
        mutations.push({ collection: EDGES, key: hour + digestStructured([id, step.seq]), op: "put", value: edge, expectedVersion: null });
      }
      if (!groups.size) return;
      for (const [key, { group, edges }] of groups) {
        signal.throwIfAborted();
        const row = await store.read<Hour>({ collection: HOURS, key }, scoped);
        const histogram = row?.value.histogram ?? empty();
        for (const edge of edges) add(histogram, edge);
        mutations.push({ collection: HOURS, key, op: "put", value: { workspaceUid, group, histogram },
          expectedVersion: row?.version ?? null });
      }
      // Stable identity is (workspace, operation, attempt, handler sequence).
      // Deduplication and all affected histograms must win the same CAS.
      mutations.push({ collection: SEEN, key: id, op: "put", value: { seqs: [...seen], lastAt }, expectedVersion: ledger?.version ?? null });
      try {
        await store.commit({ preconditions: [], mutations }, scoped);
        return;
      } catch (error) {
        if (!(error instanceof SdkError && error.code === ErrorCode.Conflict)) throw error;
        // Without a yield, a burst of concurrent attempts can repeatedly read
        // the same old version together, making just one writer win per round.
        if (retry < 7) await delay(1 + parseInt(id.slice(retry, retry + 2), 16) % (2 ** retry), undefined, { signal });
      }
    }
    throw createSdkError(ErrorCode.Conflict, "errors.hook_performance_contention");
  }

  async function window(
    workspaceUid: string,
    period: HookPerformanceView["period"],
    call: Call,
    canReadRun?: (runId: string) => Promise<boolean>,
  ): Promise<HookPerformanceView> {
    requireWorkspace(workspaceUid, call);
    if (period !== "24h" && period !== "7d" && period !== "30d") {
      throw createSdkError(ErrorCode.InvalidContract, "errors.invalid_window");
    }
    const duration = (period === "24h" ? 1 : period === "7d" ? 7 : 30) * DAY;
    const to = now();
    const from = to - duration;
    const previousFrom = from - duration;
    const prefix = digestStructured(workspaceUid) + ":";
    const series = new Map<string, Series>();
    const edges = new Set([previousFrom, from, to].filter((at) => at % HOUR !== 0).map(hourOf));
    const gaps = await store.scan<{ lastAt: number }>({
      collection: GAPS, prefix, cursor: prefix + stamp(Math.max(0, previousFrom)) + ":", limit: 1,
    }, call);
    let truncated = gaps.items.some(({ value }) => value.lastAt >= previousFrom && hourOf(value.lastAt) < to);
    let scanned = 0;
    async function* scan<T>(collection: string, start: string, cursor: string) {
      for (;;) {
        if (scanned >= 50_000) {
          truncated = true;
          return;
        }
        const page = await store.scan<T>({ collection, prefix: start, cursor, limit: 500 }, call);
        scanned += page.items.length;
        for (const row of page.items) yield row.value;
        if (!page.next) return;
        cursor = page.next;
      }
    }

    // Whole hours have one read per group. At most three partial hours
    // require the original end timestamps to enforce [from,to) exactly.
    for await (const { workspaceUid: owner, group, histogram } of scan<Hour>(
      HOURS, prefix, prefix + stamp(Math.max(0, previousFrom)) + ":",
    )) {
      if (owner !== workspaceUid) continue;
      const hour = hourOf(histogram.firstAt);
      if (hour >= to) break;
      if (group.histogramVersion !== VERSION || histogram.buckets.length !== BOUNDS.length + 1) {
        truncated = true;
        continue;
      }
      const id = digestStructured(group);
      if (series.size >= 512 && !series.has(id)) {
        truncated = true;
        break;
      }
      const item = series.get(id) ?? { group, previous: empty(), current: empty() };
      series.set(id, item);
      if (!edges.has(hour)) merge(hour < from ? item.previous : item.current, histogram);
    }
    for (const hour of edges) {
      if (hour < 0) continue;
      const start = prefix + stamp(hour) + ":";
      for await (const edge of scan<Edge>(EDGES, start, start)) {
        if (edge.workspaceUid !== workspaceUid || edge.at < previousFrom || edge.at >= to) continue;
        const item = series.get(edge.groupId);
        if (item) add(edge.at < from ? item.previous : item.current, edge);
        else truncated = true;
      }
    }
    const populated = [...series.values()].filter(({ previous, current }) =>
      Number.isFinite(previous.firstAt) || Number.isFinite(current.firstAt));
    const family = (group: Group) => JSON.stringify([group.instanceId, group.phase, group.operation, group.channel]);
    const families = new Map<string, Group[]>();
    for (const { group } of populated) {
      const key = family(group);
      const peers = families.get(key) ?? [];
      peers.push(group);
      families.set(key, peers);
    }

    // A diagnostic link exists only while the original attempt is still
    // readable. Do not retain run or attempt identifiers in the aggregates.
    const samples = new Map<string, { runId: string; attemptId: string }>();
    if (canReadRun && populated.length) {
      const allowed = new Map<string, boolean>();
      let cursor: string | undefined;
      for (let n = 0; n < 16 && samples.size < populated.length && allowed.size < 32; n++) {
        const page = await store.scan<ReviewHookAttempt>({ collection: HOOK_ATTEMPTS, limit: 128, ...(cursor && { cursor }) }, call);
        const candidates = page.items.map(({ value }) => value)
          .filter((row) => row.workspaceUid === workspaceUid && row.state === "settled")
          .sort((a, b) => b.startedAt - a.startedAt);
        for (const row of candidates) {
          if (samples.size === populated.length || allowed.size >= 32) break;
          for (const step of row.steps) {
            if (step.decision === "skipped" || step.endedAt < previousFrom || step.endedAt >= to) continue;
            const id = digestStructured(dimensions(row, step));
            if (!series.has(id) || samples.has(id)) continue;
            if (!allowed.has(row.runId)) allowed.set(row.runId, await canReadRun(row.runId).catch(() => false));
            if (allowed.get(row.runId)) samples.set(id, { runId: row.runId, attemptId: row.attemptId });
          }
        }
        if (!page.next) break;
        cursor = page.next;
      }
    }
    const rows = populated.map((item) => {
      const sample = samples.get(digestStructured(item.group));
      return { ...compare(item, families.get(family(item.group))!, truncated), ...(sample && { sample }) };
    });
    return { period, previousFrom, from, to, maxBucketMs: BOUNDS[BOUNDS.length - 1]!, truncated, rows };
  }

  // Walk a bounded number of pages on each maintenance tick and resume from
  // the last key. A concurrent writer or another sweeper wins via the version.
  const cursors = new Map<string, string>();
  let nextSweep = 0;
  async function sweep(call: Call) {
    if (now() < nextSweep) return;
    const cutoff = now() - RETENTION;
    for (const collection of [HOURS, EDGES, SEEN, GAPS]) {
      let cursor = cursors.get(collection);
      for (let i = 0; i < 4; i++) {
        const page = await store.scan<Hour | Edge | { lastAt: number }>({
          collection, limit: 256, ...(cursor && { cursor }),
        }, call);
        const expired = page.items.filter(({ value }) => {
          const at = "histogram" in value ? value.histogram.lastAt : "at" in value ? value.at : value.lastAt;
          return at < cutoff;
        });
        if (expired.length) {
          try {
            await store.commit({ preconditions: [], mutations: expired.map(({ key, version }) =>
              ({ collection, key, op: "delete", expectedVersion: version })) }, call);
          } catch (error) {
            if (!(error instanceof SdkError && error.code === ErrorCode.Conflict)) throw error;
          }
        }
        cursor = page.next;
        if (!cursor) break;
      }
      if (cursor) cursors.set(collection, cursor);
      else cursors.delete(collection);
    }
    if (!cursors.size) nextSweep = now() + HOUR;
    return true;
  }
  return { record, window, sweep };
}

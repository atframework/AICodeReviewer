import { createSdkError, ErrorCode, type Call } from "@aicr/plugin-sdk";
import type { AdminOverviewView, AdminWorkspaceSummaryView, WorkspacePage, WorkspaceUsage } from "@aicr/plugin-sdk/browser";
import type { StateStore } from "@aicr/plugin-sdk/contracts/storage";
import type { ReviewRunRecord } from "@aicr/review";
import type { PluginPlatformConfig } from "@aicr/runtime";

import type { ModelObservation } from "./model-observations.js";
import { pollKey, pollWarning, type P4PollState } from "./p4-polling.js";
import { adminProjection, summarizeReview } from "./review-verdict.js";
import type { workspaceStorage } from "./workspace-storage.js";

const day = 86_400_000;

// Keep large ledger rows within one batch. The storage contract also supports
// older adapters that only implement cursor scans.
export async function* readAdminKeys<T>(store: StateStore, collection: string, keys: string[], call: Call) {
  if (!keys.length) return;
  if (store.readMany) {
    for (let start = 0; start < keys.length; start += 50) {
      call.signal.throwIfAborted();
      yield* await store.readMany<T>({ collection, keys: keys.slice(start, start + 50) }, call);
    }
    return;
  }
  const selected = new Set(keys);
  let cursor: string | undefined;
  do {
    call.signal.throwIfAborted();
    const page = await store.scan<T>({ collection, limit: 200, ...(cursor && { cursor }) }, call);
    for (const row of page.items) if (selected.delete(row.key)) yield row;
    cursor = page.next;
  } while (cursor && selected.size);
}

export async function workspacePolls(store: StateStore, config: PluginPlatformConfig | undefined,
  workspaces: readonly string[], sampledAt: number, call: Call, configuredAt: ReadonlyMap<string, number>) {
  const bindings = workspaces.flatMap((workspace) =>
    Object.entries(config?.plugin_platform.workspaces[workspace]?.p4_repositories ?? {}).map(([repo, binding]) =>
      ({ workspace, repo, ref: pollKey(workspace, repo, binding), interval: binding.polling?.interval_seconds ?? 0 })));
  const active = bindings.filter(({ interval }) => interval);
  const states = new Map<string, P4PollState>();
  if (active.length) {
    for await (const row of readAdminKeys<P4PollState>(store, active[0]!.ref.collection, active.map(({ ref }) => ref.key), call)) {
      states.set(row.key, row.value);
    }
  }
  return bindings.map(({ workspace, repo, ref, interval }) => {
    const state = states.get(ref.key);
    const reason = pollWarning(state, interval, sampledAt, configuredAt.get(ref.key) ?? 0);
    return { workspace, poll: { repo, interval, discovered: 0, reviewed: 0, filtered: 0, cycles: 0, history: [], ...state,
      ...(reason && { reason }) } };
  });
}

function emptyUsage(): WorkspaceUsage {
  return {
    runs: { total: 0, completed: 0, failed: 0, running: 0, queued: 0, cancelled: 0, lgtm: 0, findings: 0,
      durationMs: 0, timed: 0, severity: { critical: 0, high: 0, medium: 0, low: 0 } },
    tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, missing: 0, costMicros: {}, unknownCost: 0 },
    trend: Array.from({ length: 12 }, () => ({ runs: 0, tokens: 0 })),
    polls: [],
  };
}

function compactRun(run: ReviewRunRecord) {
  const { runId, workspaceUid, status, createdAt, updatedAt } = run;
  return { runId, workspaceUid, status, createdAt, updatedAt, repositoryId: run.intent?.repositoryId ?? "",
    targetId: run.intent?.targetId ?? "", formal: !run.comparison && !run.issueInput, summary: summarizeReview(run) };
}

export function workspaceUsage(store: StateStore, files: ReturnType<typeof workspaceStorage>, now: () => number,
  configuredAt: () => ReadonlyMap<string, number>) {
  const reviews = adminProjection(store, "review_run", compactRun);
  const calls = adminProjection(store, "model_physical_call", ({ startedAt, workspaceUid, usage, runId }: ModelObservation) =>
    ({ startedAt, workspaceUid, usage, runId }));
  const toRun = ({ runId, workspaceUid, repositoryId, targetId, status, createdAt }: ReturnType<typeof compactRun>) =>
    ({ runId, workspaceUid, repositoryId, targetId, status, createdAt });
  async function listRuns(authorized: readonly string[], cursor: string | null, call: Call) {
    const visible = new Set(authorized);
    const runs = (await reviews(call)).filter((run) => visible.has(run.workspaceUid))
      .sort((a, b) => b.createdAt - a.createdAt || a.runId.localeCompare(b.runId));
    const start = cursor ? runs.findIndex((run) => run.runId === cursor) + 1 : 0;
    if (cursor && !start) throw createSdkError(ErrorCode.InvalidContract, "errors.review_list_cursor_invalid");
    const items = runs.slice(start, start + 40).map(toRun);
    return { items, ...(start + items.length < runs.length && { next: items.at(-1)!.runId }) };
  }

  async function overviewRuns(authorized: readonly string[], sampledAt: number, call: Call): Promise<AdminOverviewView["runs"]> {
    const visible = new Set(authorized);
    const rows = (await reviews(call)).filter((run) => run.formal && visible.has(run.workspaceUid) &&
      run.createdAt >= sampledAt - 7 * day && run.createdAt <= sampledAt);
    const counts = { queued: 0, running: 0, completed: 0, failed: 0, cancelled: 0 };
    let totalFindings = 0;
    for (const row of rows) {
      counts[row.status]++;
      totalFindings += row.summary.total;
    }
    const terminal = counts.completed + counts.failed;
    const recent = rows.sort((a, b) => b.updatedAt - a.updatedAt || a.runId.localeCompare(b.runId)).slice(0, 10)
      .map((row) => ({ ...toRun(row), updatedAt: row.updatedAt, findingsCount: row.summary.total }));
    return { total: rows.length, ...counts, totalFindings, recent,
      successRate: terminal ? Number((counts.completed / terminal).toFixed(4)) : null };
  }

  async function page(workspaces: readonly AdminWorkspaceSummaryView[], config: PluginPlatformConfig | undefined,
    query: URLSearchParams, shared: boolean, call: Call): Promise<WorkspacePage> {
    const sampledAt = now();
    const window = query.get("window") ?? "7d";
    const span = window === "24h" ? day : window === "7d" ? 7 * day : window === "30d" ? 30 * day : 0;
    const sort = query.get("sort") ?? "name";
    const filter = (query.get("q") ?? "").trim().toLowerCase();
    const limit = Number(query.get("limit") ?? 20);
    const requested = Number(query.get("page") ?? 1);
    if (!span || !["name", "runs", "tokens", "storage", "failed", "latest", "findings"].includes(sort) ||
        !Number.isSafeInteger(requested) || requested < 1 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100 || filter.length > 256) {
      throw createSdkError(ErrorCode.InvalidContract, "errors.invalid_window");
    }
    const from = sampledAt - span;
    const { sample, measuring } = config ? files.read(config) : { sample: undefined, measuring: false };
    const rows = workspaces.filter((ws) => !filter || [ws.workspaceId, ...ws.repositories.map((repo) => repo.id)]
      .some((name) => name.toLowerCase().includes(filter)))
      .map((ws) => ({ ...ws, usage: emptyUsage() }));
    const index = new Map(rows.map((row) => [row.workspaceId, row]));
    const projects = new Map(rows.map(({ workspaceId, repositories, usage }) => {
      usage.projects = repositories.map(({ id }) => {
        const { runs, tokens } = emptyUsage();
        return { id, runs, tokens };
      });
      return [workspaceId, new Map(usage.projects.map((entry) => [entry.id, entry]))];
    }));
    const bucket = (at: number) => Math.min(11, Math.floor((at - from) * 12 / span));
    const [runRows, observations] = await Promise.all([reviews(call), calls(call)]);
    const byRun = new Map(runRows.map((run) => [run.runId, run]));
    function addRun(runs: WorkspaceUsage["runs"], run: ReturnType<typeof compactRun>) {
      runs.total++;
      runs[run.status]++;
      if (run.status === "completed" && run.updatedAt >= run.createdAt) {
        runs.durationMs += run.updatedAt - run.createdAt;
        runs.timed++;
      }
      if (run.summary.verdict === "lgtm") runs.lgtm++;
      if (run.summary.total) {
        runs.findings++;
        const { severity } = run.summary;
        for (const key of ["critical", "high", "medium", "low"] as const) runs.severity[key] += severity[key];
      }
    }
    for (const run of runRows) {
      const row = index.get(run.workspaceUid);
      if (!row || !run.formal || !Number.isFinite(run.createdAt) || run.createdAt > sampledAt) continue;
      const project = projects.get(run.workspaceUid)?.get(run.repositoryId);
      if (project && (!project.last || project.last.at < run.updatedAt)) project.last = { at: run.updatedAt, status: run.status };
      if (!row.lastRun || row.lastRun.updatedAt < run.updatedAt) row.lastRun = { ...toRun(run), updatedAt: run.updatedAt };
      if (run.createdAt < from) continue;
      addRun(row.usage.runs, run);
      row.usage.trend[bucket(run.createdAt)]!.runs++;
      if (project) addRun(project.runs, run);
    }
    // Cache reads may already be included in inputTokens. Never add them a
    // second time or treat an unpriced response as a zero-cost request.
    function addTokens(tokens: WorkspaceUsage["tokens"], usage: ModelObservation["usage"]) {
      if (usage?.costMicros !== undefined && usage.currency && /^[A-Z]{3}$/u.test(usage.currency) && !usage.usageMissing) {
        tokens.costMicros[usage.currency] = (tokens.costMicros[usage.currency] ?? 0) + usage.costMicros;
      } else tokens.unknownCost++;
      if (!usage || usage.usageMissing) { tokens.missing++; return 0; }
      const total = usage.totalTokens ?? (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0);
      tokens.input += usage.inputTokens ?? 0;
      tokens.output += usage.outputTokens ?? 0;
      tokens.cacheRead += usage.cacheReadTokens ?? 0;
      tokens.cacheWrite += usage.cacheWriteTokens ?? 0;
      tokens.total += total;
      return total;
    }
    for (const { startedAt, workspaceUid, usage, runId } of observations) {
      const row = index.get(workspaceUid);
      if (!row || !Number.isFinite(startedAt) || startedAt < from || startedAt > sampledAt) continue;
      row.usage.trend[bucket(startedAt)]!.tokens += addTokens(row.usage.tokens, usage);
      const run = runId && byRun.get(runId);
      if (run && run.workspaceUid === workspaceUid) {
        const project = projects.get(workspaceUid)?.get(run.repositoryId);
        if (project) addTokens(project.tokens, usage);
      }
    }
    const totals = { runs: 0, tokens: 0, bytes: 0, measured: 0 };
    for (const row of rows) {
      totals.runs += row.usage.runs.total;
      totals.tokens += row.usage.tokens.total;
      const storage = sample?.byWorkspace.get(row.workspaceId);
      if (storage) {
        const points = new Map<number, { at: number; bytes: number }>();
        for (const point of storage.history ?? []) if (point.at >= from) points.set(bucket(point.at), point);
        row.usage.storage = { ...storage, history: [...points.values()] };
        totals.bytes += storage.total;
        totals.measured++;
      }
    }
    for (const { workspace, poll } of await workspacePolls(store, config, [...index.keys()], sampledAt, call, configuredAt())) {
      index.get(workspace)!.usage.polls.push(poll);
    }
    const score = ({ usage, lastRun }: typeof rows[number]) => {
      if (sort === "runs") return usage.runs.total;
      if (sort === "failed") return usage.runs.failed;
      if (sort === "findings") return usage.runs.findings;
      if (sort === "tokens") return usage.tokens.total;
      if (sort === "storage") return usage.storage?.total ?? -1;
      if (sort === "latest") return lastRun?.updatedAt ?? -1;
      return 0;
    };
    rows.sort((a, b) => score(b) - score(a) || a.workspaceId.localeCompare(b.workspaceId));
    const pages = Math.max(1, Math.ceil(rows.length / limit));
    const page = Math.min(requested, pages);
    return {
      workspaces: rows.slice((page - 1) * limit, page * limit), total: rows.length, page, pages, sampledAt, totals, measuring,
      ...(shared && sample && { sharedBytes: sample.shared }),
    };
  }
  return { page, listRuns, overviewRuns };
}

import type { Call } from "@aicr/plugin-sdk";
import type { AdminReviewFilter, AdminReviewSummary } from "@aicr/plugin-sdk/browser";
import type { StateRow, StateStore } from "@aicr/plugin-sdk/contracts/storage";
import { diagramRound, reportFindingId, shouldDeliverReview, type DeliveryRecord, type ReviewRunRecord } from "@aicr/review";

export async function* scanAdminRows<T>(store: StateStore, collection: string, call: Call, prefix?: string) {
  let cursor: string | undefined;
  do {
    call.signal.throwIfAborted();
    const page = await store.scan<T>({ collection, limit: 200, ...(prefix && { prefix }), ...(cursor && { cursor }) }, call);
    for (const row of page.items) yield row.value;
    cursor = page.next;
  } while (cursor);
}

// The committed report already contains the verified, grouped findings, unlike individual node results.
export function summarizeReview(run: ReviewRunRecord): AdminReviewSummary {
  const { status, report } = run;
  const severity = { critical: 0, high: 0, medium: 0, low: 0 };
  const empty = { status, severity: { ...severity }, total: 0 };
  if (status === "failed" || status === "cancelled") return { ...empty, verdict: status };
  if (status === "running" || status === "queued") return { ...empty, verdict: "pending" };
  if (status !== "completed" || !report || run.errorCode || run.comparison || run.issueInput || report.issueTriage ||
    report.runId !== run.runId || !report.reportId || !Number.isFinite(report.committedAt) ||
    report.revision !== run.revisions?.headRevision || !report.revision || !Array.isArray(report.findings)) {
    return { ...empty, verdict: "unavailable" };
  }
  for (const finding of report.findings) {
    if (!finding || !Object.hasOwn(severity, finding.severity) || !finding.title || !finding.file) {
      return { ...empty, verdict: "unavailable" };
    }
    severity[finding.severity as keyof typeof severity] += 1;
  }
  const total = report.findings.length;
  const partial = report.uncoveredNodes?.length || report.coverageGaps?.length || run.coverageGaps?.length;
  const verdict = report.skippedReason ? total ? "partial" : "skipped" : partial ? "partial" : total ? "findings"
    : typeof report.summary === "string" && report.summary.trim() ? "lgtm" : "unavailable";
  return { status, verdict, total, severity, reportId: report.reportId };
}

// Cache only derived counts, identities and status. In particular no report body, credentials or delivery intent
// survives a page. Comparing row versions also catches concurrent completions and expiry without a separate backfill.
export function adminProjection<T, S>(store: StateStore, collection: string, project: (value: T) => S) {
  const batch = 200;
  type Entry = Pick<StateRow, "version" | "updatedAt"> & { item: S };
  let cached = new Map<string, Entry>();
  return async (call: Call) => {
    if (!store.scanVersions || !store.readMany) {
      const items: S[] = [];
      for await (const value of scanAdminRows<T>(store, collection, call)) items.push(project(value));
      return items;
    }
    const next = new Map<string, Entry>();
    let cursor: string | undefined;
    do {
      call.signal.throwIfAborted();
      const headers = await store.scanVersions({ collection, limit: batch, ...(cursor && { cursor }) }, call);
      const keys: string[] = [];
      for (const { key, version, updatedAt } of headers) {
        const prior = cached.get(key);
        if (prior && prior.version === version && prior.updatedAt === updatedAt) next.set(key, prior);
        else keys.push(key);
      }
      if (keys.length) {
        const rows = await store.readMany<T>({ collection, keys }, call);
        for (const { key, version, updatedAt, value } of rows) next.set(key, { version, updatedAt, item: project(value) });
      }
      cursor = headers.length === batch ? headers.at(-1)?.key : undefined;
    } while (cursor);
    cached = next;
    return Array.from(next.values(), ({ item }) => item);
  };
}

function reviewRow(run: ReviewRunRecord) {
  const summary = summarizeReview(run);
  const report = run.report;
  const group = summary.reportId && run.intent ? diagramRound(run)?.key : undefined;
  const ids = group && report && (summary.verdict === "lgtm" || summary.verdict === "findings")
    ? new Set(report.findings.map((_, index) => reportFindingId(report, index))) : undefined;
  const expected = report && Array.isArray(report.findings)
    ? run.outputTargets?.filter((t) => shouldDeliverReview(t, report)).length : undefined;
  return { summary, runId: run.runId, workspace: run.workspaceUid, at: report?.committedAt ?? run.createdAt, group, ids, expected };
}

function deliveryState(expected: number | undefined, receipts: readonly DeliveryRecord["state"][]): AdminReviewSummary["delivery"] {
  if (!receipts.length && expected === 0) return "none";
  const confirmed = receipts.filter((s) => s === "confirmed").length;
  if (confirmed && confirmed === receipts.length && confirmed >= (expected ?? 0)) return "published";
  if (confirmed) return "partial";
  if (receipts.includes("rejected")) return "failed";
  if (!receipts.length || receipts.includes("unknown") || receipts.length < (expected ?? 0)) return "unknown";
  return "pending";
}

export function createReviewIndex(store: StateStore) {
  const runs = adminProjection(store, "review_run", reviewRow);
  const deliveries = adminProjection(store, "review_delivery", ({ runId, workspaceUid, state }: DeliveryRecord) =>
    ({ runId, workspaceUid, state }));
  return async (allowed: readonly string[], call: Call) => {
    const scope = new Set(allowed);
    const index = new Map<string, { workspace: string; review: AdminReviewSummary }>();
    if (!scope.size) return index;
    const rows = (await runs(call)).filter((r) => scope.has(r.workspace)).sort((a, b) => a.at - b.at || a.runId.localeCompare(b.runId));
    const states = new Map<string, DeliveryRecord["state"][]>();
    for (const { runId, workspaceUid, state } of await deliveries(call)) {
      if (!scope.has(workspaceUid)) continue;
      const key = JSON.stringify([workspaceUid, runId]);
      const receipts = states.get(key) ?? [];
      receipts.push(state);
      states.set(key, receipts);
    }
    const previous = new Map<string, { round: number; ids?: Set<string> }>();
    for (const { runId, workspace, summary, expected, ids, group } of rows) {
      const prior = group ? previous.get(group) : undefined;
      const round = (prior?.round ?? 0) + 1;
      if (group) previous.set(group, { round, ...(ids && { ids }) });
      // Only compare consecutive complete rounds of the same open PR. Disappearance alone is not proof of a fix.
      const retained = prior?.ids && ids ? Array.from(ids).filter((id) => prior.ids!.has(id)).length : undefined;
      const receipts = states.get(JSON.stringify([workspace, runId])) ?? [];
      const delivery = summary.reportId ? deliveryState(expected, receipts) : undefined;
      index.set(runId, { workspace, review: {
        ...summary, ...(delivery && { delivery }), ...(group && { round }),
        ...(prior?.ids && ids && retained !== undefined && {
          changes: { added: ids.size - retained, retained, absent: prior.ids.size - retained },
        }),
      } });
    }
    return index;
  };
}

const levels = ["critical", "high", "medium", "low"] as const;
export function matchesReview(review: AdminReviewSummary | undefined, filter: AdminReviewFilter) {
  if (filter.verdict && review?.verdict !== filter.verdict) return false;
  if (filter.severity && !levels.some((s) => filter.severity === s && review?.severity[s])) return false;
  if (filter.minIssues !== undefined || filter.maxIssues !== undefined) {
    if (!review || !["lgtm", "findings", "partial"].includes(review.verdict)) return false;
    if (review.total < (filter.minIssues ?? 0) || review.total > (filter.maxIssues ?? Infinity)) return false;
  }
  return true;
}

export function compareReview(a: AdminReviewSummary | undefined, b: AdminReviewSummary | undefined, sort?: string) {
  if (!sort || sort === "recent") return 0;
  if (!a || !b) return Number(Boolean(b)) - Number(Boolean(a));
  const direction = sort.endsWith("-asc") ? 1 : -1;
  if (sort.startsWith("verdict-")) return direction * a.verdict.localeCompare(b.verdict);
  if (sort.startsWith("count-")) return direction * (a.total - b.total);
  if (sort.startsWith("severity-")) {
    for (const level of levels) {
      const difference = a.severity[level] - b.severity[level];
      if (difference) return direction * difference;
    }
  }
  return 0;
}

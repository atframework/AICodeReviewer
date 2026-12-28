import type { AdminReviewSummary } from "@aicr/plugin-sdk/browser";

import { action, choice, el } from "./form-fields.js";
import type { OpsPanelsContext } from "./ops-panels.js";

const levels = ["critical", "high", "medium", "low"] as const;
const tones = { critical: "danger", high: "danger", medium: "amber", low: "cyan" };
const verdictTone = {
  lgtm: "teal", findings: "amber", partial: "amber", failed: "danger",
  cancelled: "purple", skipped: "purple", unavailable: "purple", pending: "cyan",
};

type ReportDetail = {
  runId: string;
  report?: {
    reportId: string;
    summary: string;
    revision: string;
    skippedReason?: string;
    findings: { file: string; line: number; severity: typeof levels[number]; title: string; description: string; suggestion?: string }[];
  };
  coverageFailure?: { notice: string };
  deliveries?: { target: { destination: string }; state: string; receipt?: { remoteRef?: string } }[];
};

function severityPill(ctx: OpsPanelsContext, level: typeof levels[number], n?: number) {
  return el("span", { class: "pill pill-" + tones[level] }, ctx.t("diagram." + level), n !== undefined ? " " + n : "");
}

async function showReport(ctx: OpsPanelsContext, owner: AbortSignal, workspace: string, runId: string, review: AdminReviewSummary) {
  const dialog = el("dialog", { class: "event-report", "aria-labelledby": "event-report-heading" });
  const request = new AbortController();
  const body = el("div", { role: "status" }, ctx.t("events.loading"));
  const open = action(ctx.t("events.actions"), () => { dialog.close(); ctx.onOpenRun(runId, workspace); });
  const title = el("h3", { id: "event-report-heading" }, workspace, " · ", ctx.t("events.verdict." + review.verdict));
  dialog.append(el("div", { class: "panel-bar" }, title, action(ctx.t("ops.close"), () => dialog.close())), body,
    el("div", { class: "btn-row" }, open));
  const dismiss = () => dialog.close();
  owner.addEventListener("abort", dismiss, { once: true });
  dialog.onclose = () => { owner.removeEventListener("abort", dismiss); request.abort(); dialog.remove(); };
  document.body.append(dialog);
  dialog.showModal();
  try {
    const response = await ctx.request("/api/admin/runs/" + encodeURIComponent(runId) + "/report", request.signal, undefined, "GET", workspace);
    const data = await response.json() as ReportDetail;
    if (request.signal.aborted) return;
    const report = data.report;
    if (data.runId !== runId || (report && review.reportId !== report.reportId)) {
      body.textContent = ctx.t("ops.mismatch");
      return;
    }
    if (!report) {
      body.textContent = data.coverageFailure?.notice ?? ctx.t("events.verdict." + review.verdict);
      return;
    }
    const params = new URLSearchParams({ workspace, run: runId, report: report.reportId, locale: document.documentElement.lang });
    body.replaceChildren(el("div", { class: "panel-bar" }, el("code", {}, report.revision),
      el("a", { href: "/admin?" + params + "#live", target: "_blank", rel: "noopener noreferrer" }, ctx.t("events.report"))),
    el("p", {}, report.skippedReason ?? report.summary));
    for (const finding of report.findings) {
      body.append(el("article", {}, el("strong", {}, severityPill(ctx, finding.severity), " ", finding.title),
        el("code", {}, finding.file + ":" + finding.line), el("p", {}, finding.description),
        finding.suggestion ? el("p", { class: "muted" }, finding.suggestion) : ""));
    }
    for (const { state, target, receipt } of data.deliveries ?? []) {
      const ref = receipt?.remoteRef;
      const url = state === "confirmed" && ref ? URL.parse(ref) : null;
      const link = url?.protocol === "https:" && !url.username && !url.password && !url.search
        ? el("a", { href: url.href, target: "_blank", rel: "noopener noreferrer" }, ctx.t("events.publishedLink")) : "";
      const status = state === "confirmed" ? "published" : state === "rejected" ? "failed" : state;
      body.append(el("div", { class: "pill-row" }, target.destination, " · ", ctx.t("events.delivery." + status), link));
    }
  } catch {
    if (!request.signal.aborted) body.textContent = ctx.t("ops.failed");
  }
}

export function reviewCells(ctx: OpsPanelsContext, signal: AbortSignal, workspace: string, runId?: string, review?: AdminReviewSummary) {
  if (!runId || !review) return [el("td", {}, runId ? ctx.t("events.verdict.unavailable") : "—"), el("td", {}, "—")];
  const text = ctx.t("events.verdict." + review.verdict) + (review.total ? " · " + review.total : "");
  const open = action(text, () => void showReport(ctx, signal, workspace, runId, review));
  open.className = "pill pill-" + (review.severity.critical ? "danger" : verdictTone[review.verdict]);
  open.dataset["verdict"] = review.verdict;
  const details = el("div", { class: "event-verdict" }, open);
  const execution = [review.status && (ctx.t("events.execution") + " · " + ctx.t("queue.status." + review.status)),
    review.round && ctx.summarize("events.round", { n: review.round })].filter(Boolean);
  if (review.total) details.append(el("div", { class: "event-levels" },
    ...levels.filter((level) => review.severity[level]).map((level) => severityPill(ctx, level, review.severity[level]))));
  if (execution.length) details.append(el("small", { class: "muted" }, execution.join(" · ")));
  if (review.changes) details.append(el("small", { class: "muted" }, ctx.summarize("events.changes", review.changes)));
  const delivery = review.delivery;
  const tone = delivery === "published" ? "teal" : delivery === "partial" ? "amber" : delivery === "failed" ? "danger" : "cyan";
  return [el("td", {}, details), el("td", {}, delivery
    ? el("span", { class: "pill pill-" + tone }, ctx.t("events.delivery." + delivery)) : "—")];
}

const pageSize = 25;
type ActivitySelection = { values: URLSearchParams; offset: number; status: string };
export function activityFilters(ctx: OpsPanelsContext, kind: "events" | "queue", reload: () => void) {
  let values = new URLSearchParams();
  let offset = 0;

  function controls() {
    const change = (key: string, value: string) => {
      if (value === "") values.delete(key);
      else values.set(key, value);
      offset = 0;
      reload();
    };
    const select = (key: string, options: string[], prefix: string) => {
      const control = choice(ctx.t("events." + key),
        options.map((o) => [o, ctx.t(o ? prefix + o : "events." + key)]), values.get(key) ?? "", (value) => change(key, value));
      control.dataset["testid"] = kind + "-" + key;
      return control;
    };
    const count = (key: string) => {
      const label = ctx.t("events." + key);
      const input = el("input", { type: "number", min: "0", "aria-label": label, placeholder: label,
        value: values.get(key) ?? "", "data-testid": kind + "-" + key });
      input.onchange = () => { if (input.reportValidity()) change(key, input.value); };
      return input;
    };
    return el("div", { class: "event-filters" },
      select("verdict", ["", ...Object.keys(verdictTone)], "events.verdict."),
      select("severity", ["", ...levels], "diagram."), count("minIssues"), count("maxIssues"),
      select("sort", ["", "verdict-asc", "verdict-desc", "count-desc", "count-asc", "severity-desc", "severity-asc"], "events.sort."),
      action(ctx.t("events.reset"), () => { reset(); reload(); }));
  }

  function pagination(total: number) {
    const previous = action(ctx.t("trial.prev"), () => { offset = Math.max(0, offset - pageSize); reload(); }, kind + "-prev");
    const next = action(ctx.t("trial.next"), () => { offset += pageSize; reload(); }, kind + "-next");
    previous.disabled = offset === 0;
    next.disabled = offset + pageSize >= total;
    return el("div", { class: "event-pager" }, previous, ctx.summarize("events.page", {
      start: total ? offset + 1 : 0, end: Math.min(offset + pageSize, total), total,
    }), next);
  }

  function reset() { offset = 0; for (const key of Array.from(values.keys())) values.delete(key); }
  return {
    controls, pagination, reset, first() { offset = 0; },
    snapshot(status: string): ActivitySelection { return { values, offset, status }; },
    restore(saved?: ActivitySelection) {
      values = saved?.values ?? new URLSearchParams();
      offset = saved?.offset ?? 0;
      return saved?.status ?? "all";
    },
    path(status: string, query: string) {
      const scope = document.body.dataset["workspaceScope"] === "all" ? "all" : "workspace";
      const params = new URLSearchParams({ status, scope, limit: String(pageSize), offset: String(offset), q: query });
      for (const [key, value] of values) params.set(key, value);
      return "/api/admin/" + kind + "?" + params;
    },
  };
}

import type {
  AdminAnalyticsView, AdminAuditEntry, AdminDiagnosticsPage, AdminFeedbackItem,
  AdminFeedbackSummary, AdminFeedbackView, AdminIssueCard, AdminIssueStatus, AdminSearchView, FeedbackCategory,
  HookPerformancePeriod, HookPerformanceView,
} from "@aicr/plugin-sdk/browser";

import { renderAccess } from "./feedback-access.js";
import { mountDiagramFeedback } from "./diagram-feedback.js";
import { action, choice, el, object, table, valueText } from "./form-fields.js";
import { renderHookTrials } from "./hook-trials.js";
import { issueControls, issueMetrics } from "./issue-panel.js";
import type { OpsPanelsContext } from "./ops-panels.js";

const percent = (value: number | null) => value === null ? "—" : (value * 100).toFixed(1) + "%";
const number = (value: number | null) => value === null ? "—" : value.toLocaleString(document.documentElement.lang);
const when = (at: number) => el("time", { datetime: new Date(at).toISOString() }, new Date(at).toLocaleString(document.documentElement.lang));
const categories: FeedbackCategory[] = ["confirmed", "false_positive", "duplicate", "missed", "fixed", "harmful", "comment"];
const issueFilters = ["open", "all", "observing", "resolved", "closed", "withdrawn"] as const;

export function issueQuery(workspace: string, period: Pick<AdminAnalyticsView, "from" | "to">,
  status: AdminIssueStatus | "all", cursor = "") {
  return new URLSearchParams({ workspace, from: String(period.from), to: String(period.to), status, ...(cursor ? { cursor } : {}) });
}

export function issueReason(reason: string, t: OpsPanelsContext["t"]) {
  const key = "issue.reason." + reason;
  const translated = t(key);
  return translated === key ? reason : translated;
}

function issueAnalysis(card: AdminIssueCard, t: OpsPanelsContext["t"]) {
  const result = card.analysis;
  const view = el("div", { class: "issue-analysis" });
  if (card.status === "observing") view.append(el("p", { class: "muted" }, t("issue.observing_hint")));
  const unknownDelivery = card.category === "delivery" && card.reasonCode === "unknown" &&
    !(result?.source === "evidence" && result.outcome === "recovered" && result.recovered === card.count);
  if (unknownDelivery) {
    view.append(el("p", { class: "pill-amber" }, t("issue.delivery_unknown")));
  }
  if (!result) {
    view.append(el("p", { class: "muted" }, t("issue.not_analyzed")));
    return view;
  }
  const outcome = unknownDelivery && result.outcome === "recovered" ? "uncertain" : result.outcome;
  const facts = el("div", { class: "inline-form" }, el("strong", {}, t("issue.outcome." + outcome)),
    t("issue.source." + result.source), when(result.at));
  if (result.confidence !== undefined) facts.append(el("span", {}, t("ops.confidence") + " " + percent(result.confidence)));
  // A retry can succeed while its earlier send still awaits reconciliation.
  if (!unknownDelivery && result.recovered) facts.append(el("span", {}, t("issue.recovered") + " " + number(result.recovered)));
  if (result.missing) facts.append(el("span", {}, t("issue.missing") + " " + number(result.missing)));
  if (result.unverified) facts.append(el("span", {}, t("issue.unverified") + " " + number(result.unverified)));
  view.append(facts);
  if (card.category === "model" && result.pendingCost && result.recovered === card.count && !result.missing && !result.unverified) {
    view.append(el("p", {}, t("issue.cost_only")));
  }
  if (result.pendingCost) view.append(el("p", { class: "pill-amber" },
    t("issue.pending") + " " + number(result.pendingCost) + " · " + t("issue.pending_hint")));
  for (const key of ["reason", "note", "nextStep"] as const) {
    const text = result[key];
    if (!text) continue;
    const value = el("span");
    value.textContent = key === "reason" ? issueReason(text, t) : text;
    view.append(el("p", {}, el("strong", {}, t("issue." + key)), " ", value));
  }
  return view;
}

export function feedbackDetails(item: AdminFeedbackItem, t: OpsPanelsContext["t"]) {
  const header = el("div", { class: "inline-form" }, el("strong", {}, item.provider), when(item.at),
    el("span", { class: "pill" }, t("feedback." + item.status)), item.disputed ? el("span", { class: "pill pill-amber" }, t("ops.disputed")) : "");
  const position = [item.repositoryId, item.revision, item.reportId, item.findingId].filter(Boolean).join(" · ");
  return el("article", { class: "sub-panel", "data-feedback-id": item.id }, header,
    el("p", { class: "muted" }, position), el("p", {}, item.text),
    el("p", {}, [item.originalCategory && t("ops." + item.originalCategory), item.category && t("ops." + item.category),
      item.model, t("ops.confidence") + " " + percent(item.confidence ?? null), t("ops.threshold") + " " + percent(item.threshold)]
      .filter(Boolean).join(" · ")), el("p", { class: "muted" }, item.reason ?? ""));
}

export function mountAnalytics(ctx: OpsPanelsContext) {
  const { t } = ctx;
  const label = (key: string) => t("ops." + key);
  const roots: Record<string, HTMLElement> = {
    analytics: document.querySelector("[data-analytics-root]")!,
    audit: document.querySelector("[data-audit-root]")!,
    models: document.querySelector("[data-telemetry]")!,
    overview: document.querySelector("[data-overview-stats]")!,
  };
  const search = document.querySelector<HTMLElement>("[data-search-status]")!;
  const periodOptions = ["24h", "7d", "30d"];
  let period = "24h";
  let global = document.body.dataset.workspaceScope === "all";
  let auditType = "";
  let auditSearch = "";
  let auditFrom = "";
  let auditTo = "";
  let section = "results";
  let issueStatus: AdminIssueStatus | "all" = "open";
  let wholeHistory = false;
  const issueFilter = { source: "", severity: "", category: "", project: "", query: "" };
  let onlyReview = false;
  let controller: AbortController | undefined;
  let timer: number | undefined;
  const workspace = () => global ? "all" : ctx.getWorkspace();
  const request = async <T>(path: string, signal: AbortSignal, body?: object): Promise<T> => {
    const response = await ctx.request("/api/admin/" + path, signal, body);
    const value = await response.json() as T;
    signal.throwIfAborted();
    return value;
  };
  function error(node: HTMLElement, e: unknown) {
    node.textContent = object(e) && e.status === 409 ? label("changes") : label("failed");
  }

  function stats(items: [string, string | number][]) {
    return el("div", { class: "kpi-grid" }, ...items.map(([name, value]) =>
      el("div", { class: "sub-panel", "data-kpi": name }, el("div", { class: "kpi-label" }, label(name)), el("div", { class: "kpi-value" }, String(value)))));
  }

  function group(root: HTMLElement, title: string, headers: string[], rows: (Node | string)[][], key: string) {
    root.append(el("div", { class: "sub-panel" }, el("h3", {}, title),
      rows.length ? table(headers, rows, key) : el("p", { class: "muted" }, label("empty"))));
  }

  function renderHooks(data: HookPerformanceView, root: HTMLElement) {
    const h = (key: string) => t("hookPerf." + key);
    const signed = (value: number | null, unit = "") => value === null ? "—" :
      (value > 0 ? "+" : "") + number(value) + unit;
    const period = (name: string, p: HookPerformancePeriod | null) => {
      const quantile = (key: "p50" | "p95" | "p99") => p?.overflow.includes(key)
        ? "> " + number(data.maxBucketMs) : number(p?.[`${key}Ms`] ?? null);
      return [h(name), number(p?.calls ?? null), number(p?.samples ?? null), percent(p?.timeoutRate ?? null), quantile("p50"), quantile("p95"),
        quantile("p99"), number(p?.successes ?? null), number(p?.denials ?? null), number(p?.failures ?? null),
        number(p?.timeouts ?? null), number(p?.cancellations ?? null), number(p?.unknown ?? null), number(p?.missingTimings ?? null)];
    };
    root.append(el("p", { class: "muted" }, h("estimates")),
      el("div", { class: "inline-form" }, h("previous"), when(data.previousFrom), "–", when(data.from),
        h("current"), when(data.from), "–", when(data.to)));
    if (data.truncated) root.append(el("p", { role: "status" }, h("incomplete")));
    if (!data.rows.length) { root.append(el("p", { class: "muted" }, label("empty"))); return; }
    const list = el("div", { class: "stats-group", "data-hook-performance": "" });
    const query = el("input", { type: "search", "aria-label": h("filter"), placeholder: h("filter") });
    function update() {
      const match = query.value.trim().toLowerCase();
      list.replaceChildren();
      for (const row of data.rows) {
        const op = row.operation + "." + row.phase;
        const title = [op, row.instanceId, row.version, row.channel].filter(Boolean).join(" · ");
        if (!(title + " " + row.revision).toLowerCase().includes(match)) continue;
        const { delta, sample } = row;
        const block = el("article", { class: "sub-panel" }, el("h3", {}, title),
          el("p", { class: "muted" }, h("policy") + " " + row.revision.slice(0, 12) + " · " +
            h("limit") + " " + number(row.timeoutMs) + " ms · " + h("histogram") + " " + row.histogramVersion),
          table([label("window"), h("calls"), label("samples"), h("rate"), "P50 ms", "P95 ms", "P99 ms",
            ...["pass", "deny", "failed", "timedOut", "cancelled", "unknown", "missing"].map(h)], [
            period("current", row.current), period("previous", row.previous),
            [h("delta"), "—", "—", signed(delta.timeoutRatePoints, h("points")), signed(delta.p50Ms), signed(delta.p95Ms),
              signed(delta.p99Ms), ...Array<string>(7).fill("—")],
          ], "hook-performance-row"));
        for (const key of ["current", "previous"] as const) {
          const span = row[key];
          if (span) block.append(el("div", { class: "inline-form muted" }, h(key) + " · " + h("coverage"),
            when(span.firstAt), "–", when(span.lastAt)));
        }
        if (row.reasons.length) block.append(el("p", { class: "muted" }, row.reasons.map(h).join(" · ")));
        if (sample) {
          const params = new URLSearchParams({ locale: document.documentElement.lang, workspace: ctx.getWorkspace(), run: sample.runId, hook: sample.attemptId });
          block.append(el("a", { href: "/admin?" + params + "#live" }, h("chain")));
        }
        list.append(block);
      }
      if (!list.childElementCount) list.append(el("p", { role: "status" }, label("empty")));
    }
    query.oninput = update;
    root.append(query, list);
    update();
  }

  function renderModels(data: AdminAnalyticsView, root: HTMLElement) {
    group(root, label("telemetry"), [t("edit.provider"), label("models"), t("edit.reasoning_effort"),
      ...["calls", "decisions", "success", "failedRate", "limited", "fallback"].map(label),
      "P50 ms", "P95 ms", ...["input", "output", "reasoning", "content", "cacheRead", "cacheWrite", "cache",
        "truncation", "continuations", "cost", "pending"].map(label)], data.models.map((m) => [
      m.provider, m.model, m.reasoningEffort ?? "—", number(m.calls), number(m.decisions), percent(m.successRate),
      percent(m.errorRate), percent(m.rateLimitRate), percent(m.fallbackRate), number(m.p50Ms), number(m.p95Ms),
      number(m.inputTokens), number(m.outputTokens), number(m.reasoningTokens), number(m.contentTokens), number(m.cacheReadTokens),
      number(m.cacheWriteTokens), percent(m.cacheHitRate), percent(m.truncationRate), number(m.continuations), number(m.costMicros),
      number(m.pendingCostCalls),
    ]), "telemetry-table");
    group(root, label("pools"), [t("models.col.pool"), ...["status", "inflight", "waiting", "priority", "balance",
      "reason", "resume", "deferred"].map(label)], data.pools.map((p) => [
      p.pool, el("span", { class: "pill " + (p.paused ? "pill-amber" : "pill-teal") },
        label(p.paused ? "paused" : p.probeRequired ? "probe" : "active")), number(p.active), number(p.priorityWaiting),
      p.priority ? [p.priority.role, p.priority.purpose, p.priority.complexity].join(" · ") : "—", number(p.quotaRemaining),
      p.reason ?? "—", p.resumeAt ? when(p.resumeAt) : "—", valueText(p.deferrals),
    ]), "pool-status");
  }

  function renderAggregates(data: AdminAnalyticsView, root: HTMLElement, details: boolean) {
    group(root, label("projects"), [t("app.workspace_select"), ...["runs", "suggestions", "progress", "feedback", "unresolved"].map(label)],
      data.workspaces.map((w) => [action(w.workspaceUid, () => ctx.onSwitchWorkspace(w.workspaceUid)), number(w.reviews),
        number(w.suggestions), percent(w.auditProgress), number(w.feedback), number(w.openIssues)]), "global-projects");
    if (!details) return;
    if (global) {
      // Aggregate counts before division. Small workspaces must not outweigh
      // larger ones, and an empty denominator has no observed rate.
      const summaries = data.workspaces.map((workspace) => workspace.feedbackSummary);
      const sum = (select: (summary: AdminFeedbackSummary) => number) => summaries.reduce((n, item) => n + select(item), 0);
      const findings = sum((s) => s.findings);
      const samples = sum((s) => s.sampleSize);
      root.append(el("section", { "data-testid": "global-feedback" }, el("h3", {}, label("feedback") + " · " + label("all")), stats([
        ["coverage", percent(findings ? sum((s) => s.withFeedback) / findings : null)],
        ["approved", percent(samples ? sum((s) => s.confirmed) / samples : null)],
        ["rejected", percent(samples ? sum((s) => s.falsePositive) / samples : null)],
        ["duplicates", percent(samples ? sum((s) => s.duplicate) / samples : null)],
        ["samples", samples], ["disputed", sum((s) => s.disputed)], ["review", sum((s) => s.needsReview)],
        ["unanswered", sum((s) => s.unanswered)], ["missed", sum((s) => s.missed)], ["harmful", sum((s) => s.harmful)],
      ])));
    }
    group(root, label("quality"), [t("edit.dimension"), t("app.user_role"), label("level"), t("edit.id"), t("edit.chain"),
      t("edit.provider"), label("models"), t("edit.reasoning_effort"), ...["samples", "comparable", "agree", "approved", "rejected", "duplicates", "fallback"].map(label)],
      data.quality.map((m) => [m.dimension, m.role, m.complexity ?? "—", m.candidateId ?? "—", m.requestedChain, m.provider ?? "—",
        m.mixedFallback ? "mixed_fallback" : m.model, m.reasoningEffort ?? "—", number(m.samples), number(m.comparable),
        number(m.agreements), number(m.confirmed), number(m.falsePositive), number(m.duplicate), percent(m.fallbackRate)]), "quality-table");
    group(root, t("edit.eval_candidates"), [t("edit.dimension"), t("edit.id"), t("edit.chain"), t("edit.weight"),
      ...["strategy", "assign", "admitted", "sent", "completed", "comparable", "deferred", "tierErrors", "missed", "extra", "unresolvedSamples"].map(label)], data.evaluations.map((e) => [
      e.dimension, e.candidateId, e.requestedChain, number(e.weight), valueText(e.strategy), number(e.assigned), number(e.admitted),
      number(e.sent), number(e.completed), number(e.comparable), number(e.deferred),
      number(e.tierErrors), number(e.missed), number(e.extra), number(e.unresolved),
    ]), "eval-allocation");
    renderModels(data, root);
    root.append(el("div", { class: "btn-row" }, ...["skills", "knowledge"].map((tab) =>
      action(t("nav." + tab), () => document.querySelector<HTMLButtonElement>("[data-main-tab=" + tab + "]")?.click()))));
  }

  async function routingLabels(root: HTMLElement, data: AdminAnalyticsView, signal: AbortSignal) {
    if (!ctx.canWrite()) return;
    const { runs, risks, tiers } = await request<{ runs: string[]; risks: string[]; tiers: string[] }>(
      "routing-labels?" + new URLSearchParams({ from: String(data.from), to: String(data.to), limit: "10" }), signal);
    if (!runs.length) return;
    root.append(el("h3", {}, label("routingReview") + " · " + ctx.getWorkspace()));
    for (const runId of runs) {
      const level = choice(label("level"), [["", label("level")], ...tiers.map((id): [string, string] => [id, id])], "", () => {});
      const values = risks.map((risk) => el("input", { type: "checkbox", value: risk }));
      const status = el("span", { role: "status" });
      const submit = action(label("confirm"), async () => {
        if (!level.value) { status.textContent = label("level"); return; }
        try {
          await request("routing-labels/" + encodeURIComponent(runId), signal,
            { complexity: level.value, risks: values.filter((box) => box.checked).map((box) => box.value) });
          show("analytics");
        } catch (e) { if (!signal.aborted) error(status, e); }
      });
      root.append(el("details", { class: "sub-panel" }, el("summary", {}, runId),
        el("div", { class: "btn-row" }, action(label("open"), () => ctx.onOpenRun(runId)), level),
        el("p", {}, label("confirmedRisks")),
        el("div", { class: "btn-row" }, ...values.map((box) => el("label", {}, box, box.value))), submit, status));
    }
  }

  async function feedback(root: HTMLElement, data: AdminAnalyticsView, signal: AbortSignal, cursor = "") {
    const res = await request<AdminFeedbackView>("feedback?" + new URLSearchParams({
      from: String(data.from), to: String(data.to), ...(onlyReview ? { status: "needs_review" } : {}), cursor,
    }), signal);
    if (!cursor) {
      const s = res.summary;
      root.replaceChildren(el("h3", {}, label("feedback") + " · " + ctx.getWorkspace()),
        el("p", { class: "muted" }, label("feedback_current")), stats([
          ["coverage", percent(s.coverage)], ["approved", percent(s.confirmationRate)], ["rejected", percent(s.falsePositiveRate)],
          ["duplicates", percent(s.duplicateRate)], ["disputed", s.disputed], ["review", s.needsReview],
          ["samples", s.sampleSize], ["classification", percent(s.classificationAccuracy)], ["perConfirmed", number(s.costPerConfirmedMicros)],
          ["classificationSamples", s.classificationSamples], ["classificationCost", number(s.classificationCostMicros)],
          ["classificationCalls", s.classificationCalls], ["classificationUnknownCostCalls", s.classificationUnknownCostCalls],
          ["independentOpinions", s.independentOpinions], ["corrections", s.corrections], ["correctionRate", percent(s.correctionRate)],
          ["missedRate", percent(s.missedRate)], ["missedSamples", s.missedSamples],
          ["unanswered", s.unanswered], ["missed", s.missed], ["harmful", s.harmful], ["fixed", s.fixed],
        ]));
      const input = el("input", { type: "checkbox", "data-testid": "needs-review" });
      input.checked = onlyReview;
      input.onchange = () => { onlyReview = input.checked; section = onlyReview ? "review" : "feedback"; show("analytics"); };
      root.append(el("label", {}, input, label("review")));
    }
    for (const item of res.items) {
      const card = feedbackDetails(item, t);
      if (item.runId) card.append(action(label("open"), () => ctx.onOpenRun(item.runId!)));
      if (item.status === "needs_review" && ctx.canWrite()) {
        const category = choice(label("category"), categories.map((id) => [id, label(id)]), item.category ?? "", () => {});
        const finding = el("input", { type: "text", placeholder: label("finding"), "aria-label": label("finding") });
        finding.value = item.findingId ?? "";
        const status = el("span", { role: "status" });
        const form = el("div", { class: "btn-row" }, category, finding);
        for (const review of ["confirm", "correct", "ignore"]) form.append(action(label(review), async () => {
          try {
            await request("feedback/" + encodeURIComponent(item.id) + "/review", signal, {
              expectedVersion: item.version, action: review, ...(review === "correct" ? {
                category: category.value, ...(finding.value.trim() ? { findingId: finding.value.trim() } : {}),
              } : {}),
            });
            show("analytics");
          } catch (e) { if (!signal.aborted) error(status, e); }
        }));
        card.append(form, status);
      }
      root.append(card);
    }
    if (!res.items.length) root.append(el("p", { class: "muted" }, label("empty")));
    more(root, res.next, (next) => feedback(root, data, signal, next));
  }

  function more(root: HTMLElement, next: string | undefined, load: (cursor: string) => Promise<void>) {
    if (!next) return;
    const button = action(t("edit.more"), async () => {
      button.disabled = true;
      try { await load(next); button.remove(); } catch { button.disabled = false; }
    });
    root.append(button);
  }

  async function issues(root: HTMLElement, data: AdminAnalyticsView, signal: AbortSignal, cursor = "",
    controls = issueControls(ctx, signal, global, () => { global = false; show("analytics"); })) {
    const query = issueQuery(workspace(), data, issueStatus, cursor);
    if (wholeHistory) query.set("from", "0");
    for (const [key, value] of Object.entries(issueFilter)) if (value) query.set(key, value);
    const res = await request<AdminDiagnosticsPage<AdminIssueCard>>("improvements?" + query, signal);
    if (!cursor) {
      root.replaceChildren(el("div", { class: "panel-bar" }, el("h3", { "data-testid": "issue-count" },
        t("issue.cards") + " · " + number(res.total)), el("span", { class: "muted" }, t("issue.window"))));
      if (res.summary) root.append(issueMetrics(res.summary, Date.now(), t, reason => issueReason(reason, t)));
      root.append(controls.batch);
      if (!res.items.length) root.append(el("p", { class: "muted" }, label("empty")));
    }
    for (const card of res.items) {
      const block = el("article", { class: "sub-panel", "data-card-id": card.cardId },
        el("div", { class: "panel-bar" }, el("strong", {}, card.reasonCode),
          el("span", {}, t("issue.occurrences") + " " + number(card.count)),
          el("span", { class: "pill" }, t("issue." + card.status))),
        el("p", { class: "muted" }, [card.workspaceUid, card.category, card.stage, card.buildVersion, ...card.models].join(" · ")),
        el("div", { class: "inline-form" }, when(card.firstAt), "—", when(card.lastAt)),
        issueAnalysis(card, t),
        el("details", {}, el("summary", {}, label("history")), ...card.history.map((item) =>
          el("p", {}, when(item.at), " · ", [t("ops." + item.action), item.actor, item.guidance && t("issue.hint." + item.guidance),
            item.note, item.verification, item.verifiedVersion].filter(Boolean).join(" · ")))));
      controls.attach(block, card);
      root.append(block);
    }
    more(root, res.next, (next) => issues(root, data, signal, next, controls));
  }

  async function audit(root: HTMLElement, signal: AbortSignal, cursor = "") {
    const query = new URLSearchParams({ workspace: workspace(), cursor, type: auditType, query: auditSearch });
    if (auditFrom) query.set("from", String(Date.parse(auditFrom)));
    if (auditTo) query.set("to", String(Date.parse(auditTo)));
    if (!cursor) {
      const input = el("input", { type: "search", "aria-label": label("auditSearch"), placeholder: label("auditSearch"), value: auditSearch });
      const start = el("input", { type: "datetime-local", "aria-label": label("since"), value: auditFrom });
      const end = el("input", { type: "datetime-local", "aria-label": label("until"), value: auditTo });
      const form = el("form", { class: "inline-form" },
        choice(label("type"), ["", "auth", "timeline", "config", "improvement", "feedback", "knowledge"]
          .map((id) => [id, label(id || "filterAll")]), auditType, (key) => { auditType = key; show("audit"); }),
        input, start, end, el("button", { type: "submit" }, label("auditApply")));
      form.onsubmit = (e) => {
        e.preventDefault();
        auditSearch = input.value.trim();
        auditFrom = start.value;
        auditTo = end.value;
        show("audit");
      };
      root.replaceChildren(form);
    }
    const data = await request<AdminDiagnosticsPage<AdminAuditEntry>>("audit?" + query, signal);
    group(root, t("nav.audit") + " · " + data.total, [t("config.col.time"), t("app.workspace_select"), label("type"),
      label("actor"), label("actions"), label("target")], data.items.map((row) => [
      when(row.at), row.workspaceUid, label(row.type), row.actor, row.action, el("details", {}, el("summary", {}, valueText(row.target ?? "—")), el("code", {}, row.eventId)),
    ]), "audit-log");
    more(root, data.next, (next) => audit(root, signal, next));
  }

  function show(tab: string) {
    controller?.abort();
    clearTimeout(timer);
    const root = roots[tab];
    if (!root) return;
    controller = new AbortController();
    const { signal } = controller;
    const filters = el("div", { class: "inline-form" });
    if (tab !== "overview" && (tab !== "analytics" || section === "results" || section === "issues")) filters.append(
      choice(label("scope"), [["local", ctx.getWorkspace()], ["all", label("all")]], global ? "all" : "local",
        (next) => { global = next === "all"; show(tab); }));
    if (tab !== "audit") {
      const available = periodOptions.map(key => [key, label(key)] as const);
      const issues = tab === "analytics" && section === "issues";
      if (issues) available.push(["all", t("issue.allTime")]);
      filters.append(choice(label("window"), available, issues && wholeHistory ? "all" : period, value => {
        if (issues) wholeHistory = value === "all";
        if (value !== "all") period = value;
        show(tab);
      }));
    }
    if (tab === "analytics" && section === "issues") {
      const status = choice(t("issue.filter"), issueFilters.map((key) => [key, t("issue." + key)]), issueStatus,
        (value) => { issueStatus = value as typeof issueStatus; show(tab); });
      status.dataset.testid = "issue-filter";
      filters.append(status);
      for (const [key, values, prefix] of [
        ["source", ["review", "tools", "knowledge", "evaluation", "delivery"], "origin"],
        ["category", ["model", "agent", "tool", "delivery", "loop_guard", "interruption", "queue"], "category"],
        ["severity", ["high", "medium", "low"], "severity"],
      ] as const) {
        const name = t("issue." + key + "Filter");
        filters.append(choice(name, [["", name], ...values.map(id => [id, t("issue." + prefix + "." + id)] as const)],
          issueFilter[key], value => { issueFilter[key] = value; show(tab); }));
      }
      const inputs = (["project", "query"] as const).map(key => {
        const name = t("issue." + key);
        const input = el("input", { type: "search", placeholder: name, "aria-label": name, maxlength: "256" });
        input.value = issueFilter[key];
        return input;
      });
      const form = el("form", { class: "inline-form" }, ...inputs, el("button", { type: "submit" }, label("auditApply")));
      form.onsubmit = e => {
        e.preventDefault();
        issueFilter.project = inputs[0]!.value.trim();
        issueFilter.query = inputs[1]!.value.trim();
        show(tab);
      };
      filters.append(form);
    }
    filters.append(action(t("app.refresh"), () => show(tab)));
    const content = el("div", { class: "stats-group" });
    root.replaceChildren(filters, content);
    if (tab === "analytics") {
      const nav = el("div", { class: "sub-tabs" });
      const sections = ["results", "hooks", "trials", "feedback", "diagrams", "review", "issues", ...(ctx.canWrite() ? ["access"] : [])];
      if (!sections.includes(section)) section = "results";
      for (const name of sections) {
        const button = action(name === "access" ? t("access.title") : label(name), () => {
          section = name;
          onlyReview = name === "review";
          show(tab);
        }, "analytics-" + name);
        button.setAttribute("aria-pressed", String(section === name));
        nav.append(button);
      }
      root.prepend(nav);
      if (section === "diagrams") {
        filters.remove();
        mountDiagramFeedback(content, ctx, signal);
        return;
      }
      if (section === "trials") {
        filters.remove();
        renderHookTrials(content, ctx, signal);
        return;
      }
      if (section === "hooks") {
        void request<HookPerformanceView>("hooks/performance?" + new URLSearchParams({ window: period, workspace: ctx.getWorkspace() }), signal)
          .then((data) => renderHooks(data, content)).catch((e) => { if (!signal.aborted) error(content, e); });
        return;
      }
      if (section === "access") {
        filters.remove();
        void renderAccess(content, ctx, signal);
        return;
      }
    }
    if (tab === "audit") {
      void audit(content, signal).catch((e) => { if (!signal.aborted) error(content, e); });
      return;
    }
    if (tab === "overview") {
      void request<AdminSearchView>("search-status", signal).then((s) => {
        search.replaceChildren(el("h3", {}, label("search") + " · tgrep " + s.expectedVersion + " · " + s.workspaceUid),
          stats([["status", label(!s.enabled ? "paused" : s.available ? "active" : "failed")],
            ["indexed", s.indexedRepositories + " / " + s.repositories], ["reuse", s.snapshotReuse],
            ["searches", s.searches], ["fallbacks", s.fallbacks]]));
      }).catch((e) => { if (!signal.aborted) error(search, e); });
    }
    async function load() {
      try {
        const endpoint = tab === "models" ? "models/telemetry" : "global/analytics";
        const local = tab === "overview" || tab === "analytics" && ["feedback", "review"].includes(section);
        const data = await request<AdminAnalyticsView>(endpoint + "?" + new URLSearchParams({
          workspace: local ? ctx.getWorkspace() : workspace(), window: period,
          ...(tab === "analytics" && section === "issues" && { rangeOnly: "1" }) }), signal);
        content.replaceChildren();
        if (tab === "models") {
          filters.querySelector("time")?.remove();
          filters.append(when(data.to));
          renderModels(data, content);
        } else if (tab === "analytics" && (section === "feedback" || section === "review")) {
          const decisions = el("section", { class: "stats-group", "data-feedback-review": "" });
          content.append(decisions);
          await feedback(decisions, data, signal);
        } else if (tab === "analytics" && section === "issues") {
          const cards = el("section", { class: "stats-group", "data-issues": "" });
          content.append(cards);
          await issues(cards, data, signal);
        } else {
          renderAggregates(data, content, tab === "analytics");
          if (tab === "analytics") {
            const labels = el("section", { "data-routing-labels": "" });
            content.append(labels);
            await routingLabels(labels, data, signal);
          }
        }
      } catch (e) { if (!signal.aborted) error(content, e); }
      finally { if (tab === "models" && !signal.aborted) timer = window.setTimeout(load, 15000); }
    }
    if (tab === "models") filters.append(el("span", { class: "muted" }, label("refresh")));
    void load();
  }

  function clear() {
    auditSearch = auditType = auditFrom = auditTo = "";
    global = document.body.dataset.workspaceScope === "all";
    section = "results";
    issueStatus = "open";
    wholeHistory = false;
    Object.assign(issueFilter, { source: "", severity: "", category: "", project: "", query: "" });
    onlyReview = false;
    controller?.abort();
    clearTimeout(timer);
    for (const node of [...Object.values(roots), search]) node.replaceChildren();
  }
  function inspect(id: string) {
    auditType = auditFrom = auditTo = "";
    global = false;
    auditSearch = id;
    ctx.navigate("audit");
  }
  return { clear, show, inspect, showTrials() { section = "trials"; ctx.navigate("analytics"); } };
}

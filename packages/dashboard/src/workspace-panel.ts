import type { AdminWorkspaceSummaryView, WorkspacePage, WorkspaceUsage } from "@aicr/plugin-sdk/browser";

import { action, choice, el } from "./form-fields.js";
import type { OpsPanelsContext } from "./ops-panels.js";

const count = (n: number) => n.toLocaleString(document.documentElement.lang);
const when = (at?: number) => at ? new Date(at).toLocaleString(document.documentElement.lang) : "—";
function size(bytes: number) {
  const unit = Math.min(4, Math.max(0, Math.floor(Math.log(Math.abs(bytes) || 1) / Math.log(1024))));
  return (bytes / 1024 ** unit).toFixed(unit ? 1 : 0) + " " + ["B", "KiB", "MiB", "GiB", "TiB"][unit];
}

function trend(label: string, values: number[]) {
  const max = Math.max(1, ...values);
  return el("div", { class: "project-trend", role: "img", "aria-label": label + " · " + values.map(count).join(" / ") },
    ...values.map((value) => el("span", { title: count(value), style: "height:" + Math.max(5, 100 * value / max) + "%" })));
}

export function mountWorkspacePanel(ctx: OpsPanelsContext, copy: (value: string, label: string) => HTMLElement) {
  const root = document.querySelector<HTMLElement>("[data-projects-root]");
  const { t } = ctx;
  const label = (key: string) => t("projects." + key);
  const pair = (key: string, value: string | number) =>
    el("div", { class: "project-pair" }, el("span", {}, key), el("strong", {}, typeof value === "number" ? count(value) : value));
  let page = 1;
  let sort = "name";
  let period = "7d";
  let search = "";
  let data: WorkspacePage | undefined;
  let controller: AbortController | undefined;
  let timer: number | undefined;

  function pollView(poll: WorkspaceUsage["polls"][number], workspace: string) {
    const state = poll.reason ? label("pollFailure") : !poll.interval ? label("hook")
      : !poll.at ? label("measuring") : (poll.latest ?? 0) > (poll.cursor ?? 0) ? label("pending") : "CL " + poll.cursor;
    const panel = el("details", { class: "project-poll" }, el("summary", {},
      el("span", { class: poll.reason ? "pill pill-danger" : "pill pill-cyan" }, label("poll") + " · " + state)));
    panel.append(el("code", {}, poll.repo));
    if (!poll.interval) return panel;
    if (poll.reason) panel.append(el("p", { role: "alert" }, poll.reason));
    panel.append(pair(label("checked"), when(poll.at)), pair(label("lastSuccess"), when(poll.lastSuccess)),
      pair(label("cycles"), poll.cycles), pair(label("head"), String(poll.latest ?? "—")), pair(label("cursor"), String(poll.cursor ?? "—")),
      pair(label("discovered"), poll.discovered), pair(label("reviewed"), poll.reviewed), pair(label("filtered"), poll.filtered));
    const filter = el("input", { type: "search", "aria-label": label("lookup"), placeholder: label("lookup") });
    const history = el("div");
    function render() {
      const rows = poll.history.filter((event) => String(event.change).includes(filter.value.trim()));
      history.replaceChildren(...rows.map(({ change, status, runId }) => el("div", { class: "project-pair" },
        "CL " + change, runId ? action(label(status), () => ctx.onOpenRun(runId, workspace)) : label(status))));
      if (!rows.length) history.append(label("unknown"));
    }
    filter.oninput = render;
    render();
    panel.append(filter, history);
    return panel;
  }

  function metrics(usage: WorkspaceUsage) {
    const { runs, tokens, storage } = usage;
    const jobs = el("td", {}, el("strong", {}, count(runs.total)), trend(label("runs"), usage.trend.map((p) => p.runs)),
      el("div", { class: "muted" }, t("live.completed") + " " + count(runs.completed) + " · " + t("live.failed") + " " + count(runs.failed)),
      el("details", {}, el("summary", {}, label("breakdown")),
        ...(["running", "queued", "cancelled"] as const).map((s) => pair(t("live." + s), runs[s])),
        pair(label("duration"), runs.timed ? (runs.durationMs / runs.timed / 1000).toFixed(1) + " s" : "—")));
    const result = el("td", {}, pair("LGTM", runs.lgtm), pair(label("findings"), runs.findings),
      el("div", { class: "project-levels" }, ...(["critical", "high", "medium", "low"] as const)
        .filter((key) => runs.severity[key] > 0)
        .map((key) => el("span", { class: "pill " + (key === "critical" || key === "high" ? "pill-danger" : "pill-amber") },
          t("diagram." + key) + " " + count(runs.severity[key])))));
    const token = el("td", {}, el("strong", {}, count(tokens.total)), trend(label("tokens"), usage.trend.map((p) => p.tokens)),
      ...Object.entries(tokens.costMicros).map(([currency, value]) => el("div", { class: "muted" }, currency + " " + (value / 1e6).toFixed(4))),
      el("details", {}, el("summary", {}, label("breakdown")), pair(label("input"), tokens.input), pair(label("output"), tokens.output),
        pair(label("read"), tokens.cacheRead), pair(label("write"), tokens.cacheWrite),
        pair(label("missing"), tokens.missing), pair(label("unpriced"), tokens.unknownCost)));
    const space = el("td", {}, el("strong", {}, storage ? size(storage.total) : data?.measuring ? label("measuring") : "—"));
    if (storage) {
      const entries = Object.entries(storage.bytes);
      const bar = el("div", { class: "project-space" });
      for (const [i, [key, value]] of entries.entries()) {
        if (value > 0) bar.append(el("span", { title: label(key) + " · " + size(value), style: "--i:" + i + ";flex:" + value }));
      }
      space.append(bar);
      if (storage.partial) space.append(el("small", { class: "muted" }, label("partial")));
      const details = el("details", {}, el("summary", {}, label("detailsStorage")),
        ...entries.map(([key, value]) => pair(label(key), size(value))));
      if (storage.previous !== undefined) details.append(pair(label("previous"), size(storage.total - storage.previous)));
      if (storage.history && storage.history.length > 1) {
        const graph = trend(label("storage"), storage.history.map((point) => point.bytes));
        storage.history.forEach(({ at, bytes }, i) => graph.children[i]!.setAttribute("title", when(at) + " · " + size(bytes)));
        details.append(graph);
      }
      if (storage.logical) {
        details.append(el("small", { class: "muted" }, label("logical")));
        for (const [key, bytes] of Object.entries(storage.logical)) details.append(pair(label(key), size(bytes)));
      }
      details.append(el("small", { class: "muted" }, when(storage.at)));
      space.append(details);
    }
    return [jobs, result, token, space];
  }

  function row(ws: AdminWorkspaceSummaryView) {
    const current = document.body.dataset["workspaceScope"] !== "all" && ctx.getWorkspace() === ws.workspaceId;
    const select = action(current ? label("current") : label("switch"), () => ctx.onSwitchWorkspace(ws.workspaceId));
    select.dataset["selectWorkspace"] = ws.workspaceId;
    select.disabled = current;
    const sources = el("details", {}, el("summary", {}, label("details")),
      pair(label("trusted"), ws.trustedIntegrationRef ?? "—"), pair(label("permission"), ctx.getRole()),
      pair(label("col.language"), ws.language), pair(label("col.models"), [ws.modelChain.primary, ...ws.modelChain.fallbacks].join(" → ")),
      pair(label("col.kbs"), ws.enabledKbs.map((kb) => kb.replace("@aicr/plugin-knowledge-", "")).join(", ")),
      pair(label("col.channels"), ws.enabledOutputChannelCount + "/" + ws.outputChannelCount));
    for (const repo of ws.repositories) {
      sources.append(el("div", {}, el("code", {}, repo.id), " · " + repo.kind, copy(repo.id, label("copy"))));
      const project = ws.usage?.projects?.find((item) => item.id === repo.id);
      if (project) {
        const { runs, tokens, last } = project;
        const storage = ws.usage?.storage?.repositories?.find((item) => item.id === repo.id);
        const stats = el("details", {}, el("summary", {}, label("projectStats")),
          pair(label("runs"), runs.total), ...(["completed", "failed", "running", "queued", "cancelled"] as const)
            .map((key) => pair(t("live." + key), runs[key])),
          pair(label("duration"), runs.timed ? (runs.durationMs / runs.timed / 1000).toFixed(1) + " s" : "—"),
          pair(label("latest"), last ? t("live." + last.status) + " · " + when(last.at) : "—"),
          pair("LGTM", runs.lgtm), pair(label("findings"), runs.findings),
          ...Object.entries(runs.severity).filter(([, n]) => n > 0).map(([k, n]) => pair(t("diagram." + k), n)),
          pair(label("tokens"), tokens.total), pair(label("input"), tokens.input), pair(label("output"), tokens.output),
          pair(label("read"), tokens.cacheRead), pair(label("write"), tokens.cacheWrite),
          ...Object.entries(tokens.costMicros).map(([currency, value]) => pair(currency, (value / 1e6).toFixed(4))),
          pair(label("unpriced"), tokens.unknownCost),
          pair(label("repository"), storage ? size(storage.bytes) : "—"),
          el("small", { class: "muted" }, label("attribution")));
        sources.append(stats);
      }
      const audit = current && ctx.getAudits().find((a) => a.repository === repo.id);
      if (audit) sources.append(pair(label("pin"), audit.revision), copy(audit.revision, t("inventory.copy")),
        pair(label("refresh"), when("refreshedAt" in audit ? Number(audit.refreshedAt) : undefined)),
        pair(label("checked"), when(audit.updatedAt)),
        action(t("kb.health") + " · " + audit.verifiedUnits + "/" + audit.totalUnits, () => ctx.navigate("knowledge")));
    }
    const last = ws.lastRun;
    return el("tr", { "data-workspace-row": ws.workspaceId },
      el("td", {}, el("strong", {}, ws.workspaceId),
        el("div", { class: "muted" }, ws.repositories.map((repo) => repo.id).join(", ") || label("no_repos")),
        sources, ...(ws.usage?.polls ?? []).map((poll) => pollView(poll, ws.workspaceId))),
      ...(ws.usage ? metrics(ws.usage) : Array.from({ length: 4 }, () => el("td", {}, "—"))),
      el("td", {}, last ? action(t("live." + last.status) + " · " + last.targetId, () => ctx.onOpenRun(last.runId, ws.workspaceId)) : label("no_run"),
        last ? el("p", { class: "muted" }, when(last.updatedAt)) : ""), el("td", {}, select));
  }

  function render() {
    if (!root || !data || root.contains(document.activeElement) && document.activeElement?.matches("input[type=search]:not([data-testid])")) return;
    const active = document.activeElement === root.querySelector("[data-testid=projects-filter]");
    const input = el("input", { type: "search", value: search, placeholder: label("search_placeholder"),
      "aria-label": label("search_placeholder"), "data-testid": "projects-filter" });
    input.oninput = () => {
      search = input.value;
      page = 1;
      window.clearTimeout(timer);
      controller?.abort();
      timer = window.setTimeout(() => void load(), 220);
    };
    const prev = action(t("inventory.previous"), () => { page--; void load(); });
    const next = action(t("inventory.next"), () => { page++; void load(); });
    prev.disabled = page <= 1;
    next.disabled = page >= data.pages;
    const controls = el("div", { class: "project-controls" }, input,
      choice(t("ops.window"), ["24h", "7d", "30d"].map((key) => [key, key]), period, (key) => { period = key; page = 1; void load(); }),
      choice(label("sort"), ["name", "runs", "failed", "findings", "tokens", "storage", "latest"].map((key) => [key, label(key)]),
        sort, (key) => { sort = key; page = 1; void load(); }),
      action(t("app.refresh"), () => void load()), prev, page + " / " + data.pages, next);
    const { totals } = data;
    const overview = el("div", { class: "project-controls muted" }, ctx.summarize("projects.summary", { count: data.total }),
      pair(label("runs"), totals.runs), pair(label("tokens"), totals.tokens),
      pair(label("storage"), totals.measured ? size(totals.bytes) : "—"));
    if (data.sharedBytes !== undefined) overview.append(pair(label("shared"), size(data.sharedBytes)));
    if (data.measuring) overview.append(label("measuring"));
    const headers = ["col.workspace", "runs", "findings", "tokens", "storage", "col.last_run", "col.action"];
    const expanded = new Set([...root.querySelectorAll<HTMLElement>("[data-workspace-row]")].flatMap((tr) =>
      [...tr.querySelectorAll("details")].flatMap((details, i) => details.open ? [tr.dataset["workspaceRow"] + "/" + i] : [])));
    root.replaceChildren(controls, overview,
      data.workspaces.length ? el("div", { class: "table-scroll" },
        el("table", { "data-testid": "projects-table" }, el("thead", {}, el("tr", {}, ...headers.map((key) => el("th", {}, label(key))))),
          el("tbody", {}, ...data.workspaces.map(row)))) : el("p", { class: "muted" }, label("empty")),
      el("p", { class: "muted" }, label("period") + " " + label("files") + " · " + when(data.sampledAt)));
    for (const tr of root.querySelectorAll<HTMLElement>("[data-workspace-row]")) {
      tr.querySelectorAll("details").forEach((detail, i) => { detail.open = expanded.has(tr.dataset["workspaceRow"] + "/" + i); });
    }
    if (active) input.focus({ preventScroll: true });
  }

  async function load() {
    if (!root || ctx.getTab() !== "projects") return;
    clear();
    const request = new AbortController();
    controller = request;
    const query = new URLSearchParams({ view: "usage", window: period, sort, q: search, page: String(page), limit: "20" });
    try {
      if (!data) root.textContent = t("live.loading");
      const result = await (await ctx.request("/api/admin/workspaces?" + query, request.signal)).json() as WorkspacePage;
      if (request.signal.aborted) return;
      data = result;
      page = result.page;
      render();
      if (result.measuring) timer = window.setTimeout(() => void load(), 5000);
    } catch {
      if (!request.signal.aborted) root.textContent = t("ops.failed");
    }
  }
  function clear() {
    window.clearTimeout(timer);
    controller?.abort();
  }
  return { load, render, clear, focus(workspace: string) { search = workspace; page = 1; } };
}

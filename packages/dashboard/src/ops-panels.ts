/**
 * Pure browser-safe Operations Panels Renderer (`/assets/ops-panels.js`).
 * Strictly imports ONLY `@aicr/plugin-sdk/browser` — ZERO `node:*` imports!
 * Renders: Overview, Projects, Events & Queue, Models, Dynamic Routes, Config
 * (Effective / Draft Preview / CAS Publish / History & Rollback), Templates Preview,
 * and Knowledge Entry Version Restore.
 */
import type {
  AdminGlobalOverview,
  AdminIngressEventView,
  AdminModelsView,
  AdminOverviewView,
  AdminQueueView,
  AdminTemplateView,
  WorkspaceOperationsView,
} from "@aicr/plugin-sdk/browser";

import { mountAnalytics } from "./analytics-panels.js";
import { mountConfigEditor } from "./config-editor.js";
import { mountWorkspacePanel } from "./workspace-panel.js";
import { action, choice, table } from "./form-fields.js";
import { activityFilters, reviewCells } from "./review-verdict.js";

export interface OpsPanelsContext {
  readonly request: (path: string, signal: AbortSignal, data?: object, method?: string, workspace?: string) => Promise<Response>;
  readonly t: (key: string) => string;
  readonly summarize: (key: string, data: Readonly<Record<string, string | number>>) => string;
  readonly getWorkspace: () => string;
  readonly getTab: () => string;
  readonly getRole: () => string;
  readonly getAudits: () => NonNullable<WorkspaceOperationsView["audits"]>;
  readonly canWrite: () => boolean;
  readonly isPlatformAdmin: () => boolean;
  readonly navigate: (tab: string) => void;
  readonly onSwitchWorkspace: (workspaceId: string, openingTab?: boolean) => boolean;
  readonly onOpenRun: (runId: string, workspace?: string) => void;
  readonly onGenerationChanged: (generation: string | null, baselineVersion?: string) => void;
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs?: Record<string, string>,
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  }
  node.append(...children);
  return node;
}

function formatUtc(ms?: number | null): string {
  if (!ms || !Number.isFinite(ms)) return "—";
  return new Date(ms).toISOString().replace("T", " ").slice(0, 19);
}

function formatMoney(micros: number, currency = "USD"): string {
  return new Intl.NumberFormat(document.documentElement.lang || "en", {
    style: "currency",
    currency,
    maximumFractionDigits: 6,
  }).format(micros / 1_000_000);
}

function statusPillClass(status: string): string {
  if (status === "completed" || status === "accepted" || status === "ok") return "pill pill-teal";
  if (status === "running" || status === "leased" || status === "queued" || status === "deduplicated") return "pill pill-cyan";
  if (status === "retrying" || status === "ignored" || status === "draining") return "pill pill-amber";
  return "pill pill-danger";
}

export function mountOpsPanels(ctx: OpsPanelsContext) {
  let controller: AbortController | undefined;
  let overviewData: AdminOverviewView | AdminGlobalOverview | undefined;
  let alertOffset = 0;
  let eventsData: readonly AdminIngressEventView[] = [];
  let eventsTotal = 0;
  let queueData: AdminQueueView | undefined;
  let modelsData: AdminModelsView | undefined;
  let templatesData: readonly AdminTemplateView[] = [];
  let templateRequest: AbortController | undefined;
  let selectedTemplateKey = "";
  let eventSearch = "";
  let templateSearch = "";
  let mismatchOnly = false;
  let templateLocale = "";
  const operationFilter = document.querySelector<HTMLInputElement>("#operation-search")!;
  const eventFilters = activityFilters(ctx, "events", () => void reloadEventsOnly());
  const queueFilters = activityFilters(ctx, "queue", () => void reloadQueueOnly());
  let searchTimer: number | undefined;
  operationFilter.oninput = () => {
    eventSearch = operationFilter.value.trim().toLowerCase();
    eventFilters.first();
    queueFilters.first();
    window.clearTimeout(searchTimer);
    searchTimer = window.setTimeout(() => { void reloadEventsOnly(); void reloadQueueOnly(); }, 250);
  };
  function copyButton(value: string, label: string) {
    const button = action(label, () => {
      void navigator.clipboard?.writeText(value).then(() => { button.textContent = ctx.t("inventory.copied"); })
        .catch(() => { button.textContent = ctx.t("ops.failed"); });
    });
    button.className = "link-btn";
    return button;
  }
  let eventStatusFilter = "all";
  let queueStatusFilter = "all";
  // Keep only controls in memory. Returning from a run always reloads authorized data.
  const selections = new Map<string, {
    search: string; events: ReturnType<typeof eventFilters.snapshot>; queue: ReturnType<typeof queueFilters.snapshot>;
  }>();
  let previousScope: string | undefined;
  function restoreActivity() {
    if (previousScope !== undefined) selections.set(previousScope, {
      search: operationFilter.value, events: eventFilters.snapshot(eventStatusFilter), queue: queueFilters.snapshot(queueStatusFilter),
    });
    previousScope = document.body.dataset["workspaceScope"] === "all" ? "" : ctx.getWorkspace();
    const saved = selections.get(previousScope);
    operationFilter.value = saved?.search ?? "";
    eventSearch = operationFilter.value.trim().toLowerCase();
    eventStatusFilter = eventFilters.restore(saved?.events);
    queueStatusFilter = queueFilters.restore(saved?.queue);
  }

  const overviewRoot = document.querySelector<HTMLElement>("[data-overview-root]");
  const projectsRoot = document.querySelector<HTMLElement>("[data-projects-root]");
  const eventsRoot = document.querySelector<HTMLElement>("[data-events-root]");
  const queueRoot = document.querySelector<HTMLElement>("[data-queue-root]");
  const modelsRoot = document.querySelector<HTMLElement>("[data-models-root]");
  const analytics = mountAnalytics(ctx);
  const editor = mountConfigEditor(ctx, () => void loadAll(true), analytics.showTrials);
  const templatesRoot = document.querySelector<HTMLElement>("[data-templates-root]");
  const kbVersionsRoot = document.querySelector<HTMLElement>("[data-kb-versions-root]");

  function renderOverview() {
    if (!overviewRoot) return;
    overviewRoot.replaceChildren();
    if (!overviewData) return;
    const d = overviewData;
    const rateText = d.runs.successRate !== null ? `${Math.round(d.runs.successRate * 100)}%` : "—";
    const bgActive = d.scope === "all" ? 0 : d.capacity.maintenance + d.capacity.evaluation + d.capacity.experiment;
    const pending = d.queue.queued + d.queue.leased + d.queue.running + d.queue.retrying;

    const kpis = el("div", { class: "kpi-grid", "data-testid": "overview-kpis" },
      el("div", { class: "kpi-card" },
        el("span", { class: "kpi-label" }, ctx.t(d.scope === "all" ? "overview.global.runs" : "overview.kpi.runs")),
        el("strong", { class: "kpi-value" }, String(d.runs.total)),
        el("span", { class: "kpi-sub" }, ctx.summarize("overview.kpi.success_rate", { rate: rateText, findings: d.runs.totalFindings })),
      ),
      d.scope === "all" ? el("div", { class: "kpi-card" },
        el("span", { class: "kpi-label" }, ctx.t("overview.global.queue")),
        el("strong", { class: "kpi-value accent-cyan" }, String(pending)),
        el("span", { class: "kpi-sub" }, ctx.summarize("overview.global.jobs", {
          active: d.queue.running + d.queue.leased, queued: d.queue.queued, retrying: d.queue.retrying,
        })),
      ) : el("div", { class: "kpi-card" },
        el("span", { class: "kpi-label" }, ctx.t("overview.kpi.capacity")),
        el("strong", { class: "kpi-value accent-cyan" }, `${d.capacity.formal + bgActive} / ${d.capacity.modelSlots}`),
        el("span", { class: "kpi-sub" }, ctx.summarize("overview.kpi.capacity_sub", {
          formal: d.capacity.formal, bg: bgActive, waiting: d.capacity.waiting, workers: d.capacity.reviewWorkers,
        })),
      ),
      d.scope === "all" ? el("div", { class: "kpi-card" },
        el("span", { class: "kpi-label" }, ctx.t("overview.global.costs")),
        ...d.costs.map((cost) => el("strong", { class: "kpi-value accent-teal" }, formatMoney(cost.formalSettledMicros, cost.currency))),
        el("span", { class: "kpi-sub" }, d.costs.map((cost) => cost.currency).join(" · ") || "—"),
      ) : el("div", { class: "kpi-card" },
        el("span", { class: "kpi-label" }, ctx.t("overview.kpi.budget")),
        el("strong", { class: "kpi-value accent-teal" }, formatMoney(d.budget.formalSettledMicros, d.budget.currency)),
        el("span", { class: "kpi-sub" }, ctx.summarize("overview.kpi.budget_sub", {
          limit: formatMoney(d.budget.totalBackgroundLimitMicros, d.budget.currency),
          settled: formatMoney(d.budget.backgroundSettledMicros, d.budget.currency),
          reserved: formatMoney(d.budget.backgroundReservedMicros, d.budget.currency),
        })),
      ),
      el("div", { class: "kpi-card" },
        el("span", { class: "kpi-label" }, ctx.t("overview.kpi.health")),
        el("strong", { class: d.health.status === "ok" ? "kpi-value accent-teal" : "kpi-value accent-amber" }, ctx.t(`overview.health.${d.health.status}`)),
        el("span", { class: "kpi-sub" }, ctx.summarize("overview.kpi.health_sub", {
          routes: d.health.mountedRouteCount, workspaces: d.health.authorizedWorkspaceCount, storage: d.health.storageBackend,
        })),
      ),
    );

    const openQueue = (status: string) => {
      queueStatusFilter = status;
      queueFilters.reset();
      operationFilter.value = eventSearch = "";
      eventFilters.first();
      ctx.navigate("events");
      void reloadEventsOnly();
      void reloadQueueOnly();
      queueRoot?.scrollIntoView({ block: "start" });
    };
    const limit = 8;
    if (d.scope === "all") alertOffset = Math.min(alertOffset, Math.floor(Math.max(0, d.alerts.length - 1) / limit) * limit);
    const visible = d.scope === "all" ? d.alerts.slice(alertOffset, alertOffset + limit) : d.alerts;
    const alertsBox = el("div", { class: "sub-panel", "data-testid": "overview-alerts" },
      el("h3", {}, ctx.t("overview.alerts")),
      visible.length
        ? el("ul", { class: "clean-list" }, ...visible.map((a) => {
          const row = el("li", { class: "notice-amber", "data-alert-code": a.code });
          const ws = a.workspaceUid;
          if (ws) {
            const source = action([ws, a.repositoryId].filter(Boolean).join(" · "), () => {
              if (!ctx.onSwitchWorkspace(ws, true)) return;
              if (a.repositoryId) { projects.focus(ws); ctx.navigate("projects"); }
              else if (a.code === "dead_letter_jobs") openQueue("dead");
              else if (a.code === "codegraph_storage_low") openQueue("retrying");
              else ctx.navigate("budget");
            });
            source.className = "link-btn";
            row.append(source, " · ");
          }
          row.append(a.repositoryId ? "P4 · " + ctx.t("projects.pollFailure") + " · " + a.code
            : ctx.summarize("overview.alert." + a.code, { count: a.count ?? 0 }));
          return row;
        }))
        : el("p", { class: "muted" }, ctx.t("overview.alerts_empty")),
    );
    if (d.scope === "all" && d.alerts.length > limit) {
      const prev = action(ctx.t("trial.prev"), () => { alertOffset -= limit; renderOverview(); }, "alerts-prev");
      const next = action(ctx.t("trial.next"), () => { alertOffset += limit; renderOverview(); }, "alerts-next");
      prev.disabled = !alertOffset;
      next.disabled = alertOffset + limit >= d.alerts.length;
      alertsBox.append(el("div", { class: "event-pager" }, prev, ctx.summarize("events.page", {
        start: alertOffset + 1, end: alertOffset + visible.length, total: d.alerts.length,
      }), next));
    }

    const recentPanel = el("div", { class: "sub-panel" },
      el("h3", {}, ctx.t("overview.recent_runs")),
    );
    if (!d.runs.recent.length) {
      recentPanel.append(el("p", { class: "muted" }, ctx.t(d.scope === "all" ? "overview.global.empty" : "overview.recent_empty")));
    } else {
      const tbody = el("tbody");
      for (const r of d.runs.recent) {
        const openBtn = el("button", { type: "button", class: "link-btn" }, ctx.t("overview.open_run"));
        openBtn.onclick = () => ctx.onOpenRun(r.runId, r.workspaceUid);
        tbody.append(el("tr", {},
          el("td", {}, el("code", {}, r.runId.slice(0, 14))),
          el("td", {}, r.workspaceUid ? el("strong", {}, r.workspaceUid) : "", el("div", {}, `${r.repositoryId} · ${r.targetId}`)),
          el("td", {}, el("span", { class: statusPillClass(r.status) }, ctx.t(`live.${r.status}`))),
          el("td", {}, String(r.findingsCount)),
          el("td", {}, formatUtc(r.updatedAt)),
          el("td", {}, openBtn),
        ));
      }
      recentPanel.append(el("div", { class: "table-scroll" }, el("table", {},
        el("thead", {}, el("tr", {},
          el("th", {}, ctx.t("overview.col.run")),
          el("th", {}, ctx.t("overview.col.repo")),
          el("th", {}, ctx.t("overview.col.status")),
          el("th", {}, ctx.t("overview.col.findings")),
          el("th", {}, ctx.t("overview.col.updated")),
          el("th", {}, ctx.t("projects.col.action")),
        )),
        tbody,
      )));
    }

    const shortcuts = el("div", { class: "btn-row" },
      action(ctx.t("events.dead") + " " + (d.queue.dead + d.queue.retrying),
        () => openQueue(d.queue.dead ? "dead" : d.queue.retrying ? "retrying" : "all")),
      ...(d.scope === "all" ? [action(ctx.t("nav.live"), () => ctx.navigate("live"))] : [
        action(ctx.t("events.pending") + " · " + ctx.t("budget.unsettled") + " " + d.budget.unknownCostCalls, () => ctx.navigate("budget")),
        action(ctx.t("kb.health"), () => ctx.navigate("knowledge")),
      ]),
      action(ctx.t("events.auth"), () => ctx.navigate("projects")));
    alertsBox.append(shortcuts);
    overviewRoot.append(alertsBox, kpis, recentPanel);
  }

  const projects = mountWorkspacePanel(ctx, copyButton);
  const renderProjects = projects.render;

  function renderEvents() {
    if (!eventsRoot) return;
    eventsRoot.replaceChildren();
    const filter = el("select", { "aria-label": ctx.t("events.ingress_title"), "data-testid": "events-status-filter" });
    for (const s of ["all", "accepted", "deduplicated", "ignored", "rejected"] as const) {
      filter.add(new Option(ctx.t(`events.filter.${s}`), s, false, eventStatusFilter === s));
    }
    filter.onchange = () => {
      eventStatusFilter = filter.value;
      eventFilters.first();
      void reloadEventsOnly();
    };
    const header = el("div", { class: "panel-bar" }, el("h3", {}, ctx.t("events.ingress_title")), filter);
    eventsRoot.append(header, eventFilters.controls(), eventFilters.pagination(eventsTotal));

    if (!eventsData.length) {
      eventsRoot.append(el("p", { class: "muted", "data-testid": "events-empty" }, ctx.t("events.empty")));
      return;
    }
    const tbody = el("tbody");
    for (const ev of eventsData) {
      const runCell = el("td");
      if (ev.runId) {
        const btn = el("button", { type: "button", class: "link-btn" }, ev.runId.slice(0, 14));
        btn.onclick = () => ctx.onOpenRun(ev.runId!, ev.workspaceUid);
        runCell.append(btn);
      } else {
        runCell.textContent = "—";
      }
      tbody.append(el("tr", {},
        el("td", {}, el("details", {}, el("summary", {}, formatUtc(ev.at)), el("code", {}, ev.eventId)),
          ev.durationMs === undefined ? "" : el("small", { class: "muted" }, `${ev.durationMs} ms`)),
        el("td", {}, el("code", {}, `${ev.method} ${ev.path}`)),
        el("td", {}, el("span", { class: ev.scope === "shared" ? "pill pill-purple" : "pill pill-cyan" }, ctx.t(ev.scope === "shared" ? "routes.scope.shared" : "routes.scope.local"))),
        el("td", {}, el("strong", {}, ev.workspaceUid || "—"), el("div", {}, ev.repositoryId ?? "—")),
        el("td", {}, ev.eventType ?? ev.provider),
        el("td", {}, el("span", { class: statusPillClass(ev.status) }, ctx.t(`events.filter.${ev.status}`)), ev.reasonCode ? ` (${ev.reasonCode})` : ""),
        ...reviewCells(ctx, controller!.signal, ev.workspaceUid, ev.runId, ev.review),
        runCell,
      ));
    }
    eventsRoot.append(el("div", { class: "table-scroll" }, el("table", { "data-testid": "events-table" },
      el("thead", {}, el("tr", {},
        el("th", {}, ctx.t("events.col.time")),
        el("th", {}, ctx.t("events.col.route")),
        el("th", {}, ctx.t("events.col.scope")),
        el("th", {}, ctx.t("events.col.repo")),
        el("th", {}, ctx.t("events.col.type")),
        el("th", {}, ctx.t("events.col.status")),
        el("th", {}, ctx.t("events.col.verdict")),
        el("th", {}, ctx.t("events.col.delivery")),
        el("th", {}, ctx.t("events.col.run")),
      )),
      tbody,
    )));
  }

  function renderQueue() {
    if (!queueRoot) return;
    queueRoot.replaceChildren();
    const filter = el("select", { "aria-label": ctx.t("events.queue_title"), "data-testid": "queue-status-filter" });
    filter.add(new Option(ctx.t("events.filter.all"), "all", false, queueStatusFilter === "all"));
    for (const s of ["queued", "leased", "running", "retrying", "dead", "completed", "cancelled"] as const) {
      filter.add(new Option(ctx.t(`queue.status.${s}`), s, false, queueStatusFilter === s));
    }
    filter.onchange = () => {
      queueStatusFilter = filter.value;
      queueFilters.first();
      void reloadQueueOnly();
    };
    const statusMsg = el("p", { class: "muted", role: "status", "data-testid": "queue-action-status" });
    queueRoot.append(el("div", { class: "panel-bar" }, el("h3", {}, ctx.t("events.queue_title")), filter));

    if (!queueData) return;
    const s = queueData.summary;
    const summaryBar = el("div", { class: "pill-row" },
      el("span", { class: "pill pill-cyan" }, `${ctx.t("queue.status.queued")}: ${s.queued}`),
      el("span", { class: "pill pill-cyan" }, `${ctx.t("queue.status.running")}: ${s.running + s.leased}`),
      el("span", { class: "pill pill-amber" }, `${ctx.t("queue.status.retrying")}: ${s.retrying}`),
      el("span", { class: "pill pill-danger" }, `${ctx.t("queue.status.dead")}: ${s.dead}`),
      el("span", { class: "pill pill-teal" }, `${ctx.t("queue.status.completed")}: ${s.completed}`),
    );
    queueRoot.append(summaryBar, queueFilters.controls(), queueFilters.pagination(queueData.total ?? queueData.items.length), statusMsg);

    if (!queueData.items.length) {
      queueRoot.append(el("p", { class: "muted", "data-testid": "queue-empty" }, ctx.t("queue.empty")));
      return;
    }

    const tbody = el("tbody");
    for (const job of queueData.items) {
      const actionCell = el("td");
      if (queueData.canManage && ctx.canWrite() && job.status === "dead") {
        const retryBtn = el("button", { type: "button", "data-queue-retry": job.jobId }, ctx.t("queue.retry"));
        retryBtn.onclick = async () => {
          if (!window.confirm(ctx.t("events.confirm") + "\n" + job.topic + " · " + job.jobId)) return;
          retryBtn.disabled = true;
          try {
            await ctx.request(`/api/admin/queue/${encodeURIComponent(job.jobId)}/retry`, controller?.signal ?? new AbortController().signal, {}, "POST");
            statusMsg.textContent = ctx.t("queue.action_ok");
            await reloadQueueOnly();
          } catch {
            statusMsg.textContent = ctx.t("queue.action_err");
            retryBtn.disabled = false;
          }
        };
        actionCell.append(retryBtn);
      } else if (queueData.canManage && ctx.canWrite() && (job.status === "queued" || job.status === "running" || job.status === "leased" || job.status === "retrying")) {
        const cancelBtn = el("button", { type: "button", "data-queue-cancel": job.jobId }, ctx.t("queue.cancel"));
        cancelBtn.onclick = async () => {
          if (!window.confirm(ctx.t("events.confirm") + "\n" + job.topic + " · " + job.jobId)) return;
          cancelBtn.disabled = true;
          try {
            await ctx.request(`/api/admin/queue/${encodeURIComponent(job.jobId)}/cancel`, controller?.signal ?? new AbortController().signal, {}, "POST");
            statusMsg.textContent = ctx.t("queue.action_ok");
            await reloadQueueOnly();
          } catch {
            statusMsg.textContent = ctx.t("queue.action_err");
            cancelBtn.disabled = false;
          }
        };
        actionCell.append(cancelBtn);
      } else {
        actionCell.textContent = "—";
      }

      tbody.append(el("tr", { "data-queue-job": job.jobId },
        el("td", {}, el("details", {}, el("summary", {}, job.jobId.slice(0, 14)),
          el("code", {}, job.jobId), el("p", {}, job.key),
          job.runId ? action(ctx.t("events.actions"), () => ctx.onOpenRun(job.runId!, job.workspace)) : "",
          action(ctx.t("events.audit"), () => analytics.inspect(job.jobId)))),
        el("td", {}, el("strong", {}, job.workspace), el("div", {}, job.topic)),
        el("td", {}, el("span", { class: statusPillClass(job.status) }, ctx.t(`queue.status.${job.status}`))),
        ...reviewCells(ctx, controller!.signal, job.workspace, job.runId, job.review),
        el("td", {}, String(job.attempts)),
        el("td", {}, formatUtc(job.dueAt)),
        el("td", {}, job.lastReason ?? "—"),
        actionCell,
      ));
    }
    queueRoot.append(el("div", { class: "table-scroll" }, el("table", { "data-testid": "queue-table" },
      el("thead", {}, el("tr", {},
        el("th", {}, ctx.t("queue.col.job")),
        el("th", {}, ctx.t("queue.col.topic")),
        el("th", {}, ctx.t("queue.col.status")),
        el("th", {}, ctx.t("events.col.verdict")),
        el("th", {}, ctx.t("events.col.delivery")),
        el("th", {}, ctx.t("queue.col.attempts")),
        el("th", {}, ctx.t("queue.col.due")),
        el("th", {}, ctx.t("queue.col.reason")),
        el("th", {}, ctx.t("queue.col.actions")),
      )),
      tbody,
    )));
  }

  function renderModels() {
    if (!modelsRoot) return;
    modelsRoot.replaceChildren();
    if (!modelsData) return;

    const bindingsBox = el("div", { class: "sub-panel" }, el("h3", {}, ctx.t("models.bindings_title")));
    if (!modelsData.bindings.length) {
      bindingsBox.append(el("p", { class: "muted" }, ctx.t("models.bindings_empty")));
    } else {
      const tbody = el("tbody");
      for (const b of modelsData.bindings) {
        const priceParts = [
          `in $${(b.pricing.inputPerMTokMicros / 1_000_000).toFixed(2)}`,
          `out $${(b.pricing.outputPerMTokMicros / 1_000_000).toFixed(2)}`,
          ...(b.pricing.cacheReadPerMTokMicros !== undefined ? [`cr $${(b.pricing.cacheReadPerMTokMicros / 1_000_000).toFixed(2)}`] : []),
        ];
        const credBadge = !b.credentialEnv
          ? el("span", { class: "pill pill-cyan" }, ctx.t("models.cred.none"))
          : el("span", { class: b.credentialInjected ? "pill pill-teal" : "pill pill-amber" },
              `${b.credentialEnv} · ${ctx.t(b.credentialInjected ? "models.cred.injected" : "models.cred.missing")}`);
        tbody.append(el("tr", {},
          el("td", {}, el("strong", {}, b.alias)),
          el("td", {}, b.provider),
          el("td", {}, el("details", {}, el("summary", {}, ctx.t("models.col.endpoint")),
            el("code", {}, b.endpoint), copyButton(b.endpoint, ctx.t("inventory.copy")))),
          el("td", {}, el("code", {}, b.model)),
          el("td", {}, b.pool),
          el("td", {}, b.supportedReasoningEfforts?.join(", ") || "—"),
          el("td", {}, String(b.contextWindow ?? "—")),
          el("td", {}, String(b.maxInputTokens ?? "—")),
          el("td", {}, String(b.maxOutputTokens ?? "—")),
          el("td", {}, el("details", {}, el("summary", {}, ctx.t("models." + (b.capabilitySource ?? "unknown"))),
            el("p", {}, b.capabilityVersion ?? "—"),
            el("p", {}, ctx.t("models.updated") + " · " + formatUtc(b.capabilityFetchedAt)),
            el("p", {}, ctx.t("models.expires") + " · " + formatUtc(b.capabilityExpiresAt)),
            b.capabilityConflict ? el("p", { class: "notice-amber" }, ctx.t("models.conflict")) : "")),
          el("td", {}, priceParts.join(" / ")),
          el("td", {}, credBadge),
          el("td", {}, el("span", { class: b.authorizedForWorkspace ? "pill pill-teal" : "pill" }, ctx.t(b.authorizedForWorkspace ? "models.auth.yes" : "models.auth.no"))),
        ));
      }
      bindingsBox.append(el("div", { class: "table-scroll" }, el("table", { "data-testid": "models-bindings-table" },
        el("thead", {}, el("tr", {},
          el("th", {}, ctx.t("models.col.alias")),
          el("th", {}, ctx.t("models.col.provider")),
          el("th", {}, ctx.t("models.col.endpoint")),
          el("th", {}, ctx.t("models.col.model")),
          el("th", {}, ctx.t("models.col.pool")),
          el("th", {}, ctx.t("edit.supported_reasoning_efforts")),
          el("th", {}, ctx.t("edit.context_window_tokens")),
          el("th", {}, ctx.t("models.input")),
          el("th", {}, ctx.t("edit.max_output_tokens")),
          el("th", {}, ctx.t("models.capacity")),
          el("th", {}, ctx.t("models.col.pricing")),
          el("th", {}, ctx.t("models.col.credential")),
          el("th", {}, ctx.t("models.col.authorized")),
        )),
        tbody,
      )));
    }

    const slotsBox = el("div", { class: "sub-panel" }, el("h3", {}, ctx.t("models.slots_title")));
    const slotsTbody = el("tbody");
    for (const slot of modelsData.slots) {
      const slotLabel = slot.slot.startsWith("specialist:")
        ? ctx.t("models.slot.specialist") + " · " + slot.slot.slice("specialist:".length)
        : ctx.t(`models.slot.${slot.slot}`);
      const chainText = slot.binding
        ? [slot.binding, ...(slot.fallbacks ?? [])].join(" → ")
        : ctx.t("models.unbound");
      slotsTbody.append(el("tr", {},
        el("td", {}, slotLabel),
        el("td", {}, el("span", { class: slot.tier === "complex" ? "pill pill-purple" : "pill pill-cyan" }, ctx.t(`models.tier.${slot.tier}`))),
        el("td", {}, slot.chain ? slot.chain + " · " + chainText : chainText),
        el("td", {}, el("span", { class: "pill" }, ctx.t(`config.source.${slot.source}`))),
      ));
    }
    slotsBox.append(el("div", { class: "table-scroll" }, el("table", { "data-testid": "models-slots-table" },
      el("thead", {}, el("tr", {},
        el("th", {}, ctx.t("models.col.slot")),
        el("th", {}, ctx.t("models.col.tier")),
        el("th", {}, ctx.t("models.col.binding")),
        el("th", {}, ctx.t("models.col.source")),
      )),
      slotsTbody,
    )));

    modelsRoot.append(slotsBox, bindingsBox);
    if (modelsData.chains?.length) {
      const contents = modelsData.chains.flatMap((chain) => chain.candidates.map((candidate, index) => [
        chain.name.length > 28 ? el("details", {}, el("summary", {}, chain.name.slice(0, 20) + "…"),
          el("code", {}, chain.name), copyButton(chain.name, ctx.t("inventory.copy"))) : chain.name,
        String(index + 1), candidate.binding,
        modelsData!.bindings.find((binding) => binding.alias === candidate.binding)?.model ?? "—",
        candidate.reasoningEffort ?? ctx.t("edit.unset"),
        String(candidate.maxOutputTokens ?? ctx.t("edit.dynamic")), String(chain.maxAttempts),
      ]));
      modelsRoot.prepend(el("div", { class: "sub-panel" }, el("h3", {}, ctx.t("edit.model_chains")),
        table(["edit.chain", "edit.order", "edit.binding", "models.col.model", "edit.reasoning_effort",
          "edit.max_output_tokens", "edit.max_attempts"].map(ctx.t),
          contents, "models-chains")));
    }
    if (modelsData.evaluations?.length) {
      modelsRoot.append(el("div", { class: "sub-panel" }, el("h3", {}, ctx.t("edit.eval_candidates")),
        table(["dimension", "id", "chain", "weight"].map((key) => ctx.t("edit." + key)),
          modelsData.evaluations.map((item) => [item.dimension, item.id, item.chain, String(item.weight)]), "models-evaluations")));
    }
  }

  async function loadTemplates() {
    templateRequest?.abort();
    const current = new AbortController();
    templateRequest = current;
    templatesRoot?.replaceChildren(el("p", {}, ctx.t("live.loading")));
    try {
      const response = await ctx.request("/api/admin/templates", current.signal);
      const { templates } = await response.json() as { templates: AdminTemplateView[] };
      if (current.signal.aborted) return;
      templatesData = templates;
      renderTemplates();
    } catch {
      if (!current.signal.aborted) templatesRoot?.replaceChildren(action(ctx.t("app.refresh"), () => void loadTemplates()));
    }
  }

  function renderTemplates() {
    if (!templatesRoot) return;
    templatesRoot.replaceChildren();
    const total = templatesData.length;
    const okCount = templatesData.filter((tpl) => tpl.parityOk).length;
    const mismatchCount = total - okCount;
    templatesRoot.append(el("p", { class: "muted", "data-testid": "templates-summary" },
      ctx.summarize("templates.summary", { total, ok: okCount, mismatch: mismatchCount }),
    ));

    const tbody = el("tbody");
    const find = el("input", { type: "search", "aria-label": ctx.t("templates.find"), placeholder: ctx.t("templates.find"),
      value: templateSearch });
    const mismatch = el("input", { type: "checkbox" });
    mismatch.checked = mismatchOnly;
    const locale = choice(ctx.t("templates.locale"), [["", ctx.t("templates.locale")], ["zh-CN", "中文"], ["en", "English"]],
      templateLocale, (value) => { templateLocale = value; filter(); });
    const filter = () => {
      for (const row of tbody.rows) {
        row.hidden = !(row.dataset.template?.toLowerCase().includes(templateSearch.toLowerCase().trim())) ||
          Boolean(mismatchOnly && row.dataset.parity === "ok") ||
          Boolean(templateLocale && !row.dataset.locales?.split(",").includes(templateLocale));
      }
    };
    find.oninput = () => { templateSearch = find.value; filter(); };
    mismatch.onchange = () => { mismatchOnly = mismatch.checked; filter(); };
    templatesRoot.append(el("div", { class: "inline-form" }, find, locale,
      el("label", {}, mismatch, ctx.t("templates.mismatch"))));
    for (const tpl of templatesData) {
      const key = `${tpl.owner}/${tpl.name}`;
      const previewBtn = el("button", { type: "button", "data-template-preview": key }, ctx.t("templates.preview_btn"));
      previewBtn.onclick = () => {
        selectedTemplateKey = selectedTemplateKey === key ? "" : key;
        renderTemplates();
        templatesRoot?.querySelector<HTMLElement>('[data-testid="template-preview-box"]')?.focus();
      };
      tbody.append(el("tr", { "data-template": key, "data-locales": tpl.locales.join(","), "data-parity": tpl.parityOk ? "ok" : "mismatch" },
        el("td", {}, tpl.owner),
        el("td", {}, tpl.name),
        el("td", {}, tpl.locales.join(", ")),
        el("td", {}, el("span", { class: tpl.parityOk ? "pill pill-teal" : "pill pill-danger" }, tpl.parityOk ? "OK" : "MISMATCH")),
        el("td", {}, previewBtn),
      ));
    }
    templatesRoot.append(el("div", { class: "table-scroll" }, el("table", { "data-testid": "templates-table" },
      el("thead", {}, el("tr", {},
        el("th", {}, ctx.t("templates.col.owner")),
        el("th", {}, ctx.t("templates.col.name")),
        el("th", {}, ctx.t("templates.col.locales")),
        el("th", {}, ctx.t("templates.col.parity")),
        el("th", {}, ctx.t("templates.col.action")),
      )),
      tbody,
    )));

    filter();
    const selected = templatesData.find((tpl) => `${tpl.owner}/${tpl.name}` === selectedTemplateKey);
    const previewBox = el("div", { class: "sub-panel", "data-testid": "template-preview-box" });
    if (!selected) {
      previewBox.append(el("p", { class: "muted" }, ctx.t("templates.preview_empty")));
    } else {
      previewBox.append(el("h3", {}, ctx.summarize("templates.preview_title", { owner: selected.owner, name: selected.name })));
      const cols = el("div", { class: "eval-split" });
      for (const loc of ["zh-CN", "en"] as const) {
        const pre = el("pre", { class: "code-preview" }, selected.previews?.[loc] ?? "—");
        cols.append(el("div", { class: "inspector-card" }, el("h4", {}, loc), pre));
      }
      previewBox.tabIndex = -1;
      previewBox.append(cols, action(ctx.t("templates.close"), () => {
        selectedTemplateKey = "";
        renderTemplates();
        templatesRoot?.querySelector<HTMLButtonElement>(`[data-template-preview="${CSS.escape(selected.owner + "/" + selected.name)}"]`)?.focus();
      }));
    }
    templatesRoot.querySelector(".table-scroll")?.before(previewBox);
  }

  function renderRecovery(signal: AbortSignal) {
    const host = document.querySelector<HTMLElement>("[data-kb-recovery]")!;
    host.hidden = !ctx.canWrite();
    host.replaceChildren();
    if (host.hidden) return;
    const { t } = ctx;
    const form = el("form", { class: "field-grid" });
    for (const [id, label] of [["repositoryId", "access.repository"], ["sourceRevision", "knowledge.revision"],
      ["deltaKey", "knowledge.deltaKey"]] as const) {
      form.append(el("label", { class: "stack-label" }, t(label), el("input", { name: id, required: "", autocomplete: "off" })));
    }
    const output = el("div", { role: "status" });
    const preview = el("button", { type: "submit" }, t("knowledge.preview"));
    form.append(preview);
    let version = 0;
    form.oninput = () => { version++; output.replaceChildren(); preview.disabled = false; };
    async function submit(confirm?: string) {
      const current = ++version;
      const input = Object.fromEntries(new FormData(form));
      output.replaceChildren(el("p", {}, t("live.loading")));
      preview.disabled = true;
      try {
        const response = await ctx.request("/api/admin/knowledge/recovery", signal, { ...input, ...(confirm ? { confirm } : {}) });
        const result = await response.json() as {
          status: string; previewId: string; reasonCode?: string; previousPurpose: string; targetRevision?: string;
          paths: number; bytes: number; parts: number; remainingParts: number; uncovered: string[];
          estimatedInputTokens: number; estimatedInputMicros?: number;
        };
        if (signal.aborted || current !== version) return;
        output.replaceChildren(el("h4", {}, [t("knowledge.coverage"), result.status, result.reasonCode].filter(Boolean).join(" · ")),
          el("p", {}, [result.previousPurpose, result.targetRevision].filter(Boolean).join(" → ")),
          el("p", {}, [result.paths + " " + t("routes.col.path"), result.bytes + " B", result.remainingParts + "/" + result.parts,
            result.estimatedInputTokens + " tokens", result.estimatedInputMicros === undefined ? t("models.unknown") : formatMoney(result.estimatedInputMicros)].join(" · ")));
        if (result.uncovered.length) output.append(el("pre", { class: "code-preview" }, result.uncovered.join("\n")));
        if (!confirm && result.status === "preview" && result.previewId) {
          output.append(el("p", { class: "notice-amber" }, t("knowledge.restoreWarning")),
            action(t("knowledge.confirm"), () => void submit(result.previewId), "confirm-recovery"));
        }
      } catch { if (!signal.aborted && current === version) output.textContent = t("ops.failed"); }
      finally { if (current === version) preview.disabled = false; }
    }
    form.onsubmit = (event) => { event.preventDefault(); void submit(); };
    host.append(el("h3", {}, t("knowledge.recovery")), form, output);
  }

  function renderKbVersionsTool() {
    if (controller) renderRecovery(controller.signal);
    if (!kbVersionsRoot) return;
    kbVersionsRoot.replaceChildren();
    const scopeInput = el("input", { name: "scope", placeholder: `${ctx.getWorkspace()}:formal:repo`, "aria-label": ctx.t("kb.versions.scope") });
    const entryInput = el("input", { name: "entryId", placeholder: "entry-id", "aria-label": ctx.t("kb.versions.entry") });
    const loadBtn = el("button", { type: "submit" }, ctx.t("kb.versions.load"));
    const status = el("p", { role: "status", class: "muted" }, ctx.t("kb.versions.empty"));
    const list = el("ul", { class: "clean-list" });
    const form = el("form", { class: "inline-form" }, scopeInput, entryInput, loadBtn);
    form.onsubmit = async (ev) => {
      ev.preventDefault();
      const scope = scopeInput.value.trim();
      const entryId = entryInput.value.trim();
      if (!scope || !entryId) return;
      loadBtn.disabled = true;
      try {
        const ws = encodeURIComponent(ctx.getWorkspace());
        const res = await ctx.request(`/api/admin/workspaces/${ws}/knowledge/entries/${encodeURIComponent(entryId)}/versions?scope=${encodeURIComponent(scope)}`, controller?.signal ?? new AbortController().signal);
        const data = await res.json() as { readonly versions: readonly { readonly version: number; readonly title?: string; readonly status?: string }[] };
        list.replaceChildren();
        if (!data.versions.length) {
          status.textContent = ctx.t("kb.versions.empty");
          return;
        }
        status.textContent = "";
        for (const ver of data.versions) {
          const restoreBtn = el("button", { type: "button" }, ctx.t("kb.versions.restore"));
          restoreBtn.onclick = async () => {
            restoreBtn.disabled = true;
            try {
              await ctx.request(`/api/admin/workspaces/${ws}/knowledge/entries/${encodeURIComponent(entryId)}/restore`, controller?.signal ?? new AbortController().signal, { scope, targetVersion: ver.version }, "POST");
              status.textContent = ctx.summarize("kb.versions.restored", { version: ver.version });
            } catch {
              status.textContent = ctx.t("kb.versions.error");
              restoreBtn.disabled = false;
            }
          };
          list.append(el("li", {}, `v${ver.version} · ${ver.title ?? entryId} (${ver.status ?? "active"}) `, ctx.canWrite() ? restoreBtn : ""));
        }
      } catch {
        status.textContent = ctx.t("kb.versions.error");
      } finally {
        loadBtn.disabled = false;
      }
    };
    kbVersionsRoot.append(el("h3", {}, ctx.t("kb.versions.title")), form, status, list);
  }

  let eventRequest = 0;
  let queueRequest = 0;

  async function reloadEventsOnly() {
    if (!controller) return;
    const { signal } = controller;
    const revision = ++eventRequest;
    try {
      const res = await ctx.request(eventFilters.path(eventStatusFilter, eventSearch), signal);
      const data = await res.json() as { readonly items: readonly AdminIngressEventView[]; readonly total?: number };
      if (!signal.aborted && revision === eventRequest) {
        eventsData = data.items;
        eventsTotal = data.total ?? eventsData.length;
        renderEvents();
      }
    } catch {
      if (!signal.aborted && revision === eventRequest) {
        eventsData = [];
        eventsTotal = 0;
        renderEvents();
        eventsRoot?.querySelector("[data-testid=events-empty]")?.replaceChildren(ctx.t("ops.failed"));
      }
    }
  }

  async function reloadQueueOnly() {
    if (!controller) return;
    const { signal } = controller;
    const revision = ++queueRequest;
    try {
      const res = await ctx.request(queueFilters.path(queueStatusFilter, eventSearch), signal);
      const data = await res.json() as AdminQueueView;
      if (!signal.aborted && revision === queueRequest) {
        queueData = data;
        renderQueue();
      }
    } catch {
      if (!signal.aborted && revision === queueRequest) {
        queueData = undefined;
        renderQueue();
        queueRoot?.append(el("p", { role: "status" }, ctx.t("ops.failed")));
      }
    }
  }
  async function loadAll(preserveEditor = false) {
    window.clearTimeout(searchTimer);
    controller?.abort();
    analytics.clear();
    templateRequest?.abort();
    for (const root of document.querySelectorAll("[data-kb-recovery],[data-kb-versions-root]")) root.replaceChildren();
    analytics.show(ctx.getTab());
    if (!preserveEditor) {
      overviewData = undefined;
      templateSearch = templateLocale = selectedTemplateKey = "";
      mismatchOnly = false;
      restoreActivity();
      eventsTotal = 0;
      modelsData = undefined;
      eventsData = [];
      queueData = undefined;
      templatesData = [];
      for (const root of [overviewRoot, projectsRoot, modelsRoot, eventsRoot, queueRoot, templatesRoot]) root?.replaceChildren();
    }
    const current = new AbortController();
    controller = current;
    const { signal } = current;

    await Promise.allSettled([
      ctx.request("/api/admin/overview" + (previousScope === "" ? "?scope=all" : ""), signal)
        .then((r) => r.json() as Promise<AdminOverviewView | AdminGlobalOverview>).then((d) => {
        if (signal.aborted) return;
        overviewData = d;
        ctx.onGenerationChanged(d.activeGeneration, d.configBaselineVersion);
        renderOverview();
      }),
      projects.load(),
      reloadEventsOnly(),
      reloadQueueOnly(),
      ctx.request("/api/admin/models", signal).then((r) => r.json() as Promise<AdminModelsView>).then((d) => {
        if (signal.aborted) return;
        modelsData = d;
        renderModels();
      }),
      ...(preserveEditor ? [] : [editor.load()]),
      ...(ctx.getTab() === "templates" ? [loadTemplates()] : []),
    ]);

    if (!signal.aborted) {
      renderKbVersionsTool();
    }
  }

  function rerender() {
    renderOverview();
    renderProjects();
    renderEvents();
    renderQueue();
    renderModels();
    editor.render();
    analytics.show(ctx.getTab());
    renderTemplates();
    renderKbVersionsTool();
  }

  function clear() {
    projects.clear();
    window.clearTimeout(searchTimer);
    controller?.abort();
    templateRequest?.abort();
    editor.clear();
    analytics.clear();
  }

  function show(tab: string) {
    analytics.show(tab);
    if (tab === "projects") void projects.load();
    else projects.clear();
    if (tab === "templates") void loadTemplates();
    else templateRequest?.abort();
  }
  return { loadAll, rerender, clear, canDiscard: editor.canDiscard, show, renderProjects };
}

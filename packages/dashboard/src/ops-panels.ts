/**
 * Pure browser-safe Operations Panels Renderer (`/assets/ops-panels.js`).
 * Strictly imports ONLY `@aicr/plugin-sdk/browser` — ZERO `node:*` imports!
 * Renders: Overview, Projects, Events & Queue, Models, Dynamic Routes, Config
 * (Effective / Draft Preview / CAS Publish / History & Rollback), Templates Preview,
 * and Knowledge Entry Version Restore.
 */
import type {
  AdminConfigHistoryView,
  AdminIngressEventView,
  AdminModelsView,
  AdminMountedRouteView,
  AdminOverviewView,
  AdminQueueView,
  AdminTemplateView,
  AdminWorkspaceSummaryView,
} from "@aicr/plugin-sdk/browser";

export interface OpsPanelsContext {
  readonly request: (path: string, signal: AbortSignal, data?: object, method?: string) => Promise<Response>;
  readonly t: (key: string) => string;
  readonly summarize: (key: string, data: Readonly<Record<string, string | number>>) => string;
  readonly getWorkspace: () => string;
  readonly onSwitchWorkspace: (workspaceId: string) => void;
  readonly onOpenRun: (runId: string) => void;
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

function errorStatusCode(err: unknown): number {
  if (typeof err === "number") return err;
  if (err && typeof err === "object" && "status" in err && typeof (err as { status?: unknown }).status === "number") {
    return (err as { status: number }).status;
  }
  return 0;
}

export function mountOpsPanels(ctx: OpsPanelsContext) {
  let controller: AbortController | undefined;
  let overviewData: AdminOverviewView | undefined;
  let workspacesData: readonly AdminWorkspaceSummaryView[] = [];
  let eventsData: readonly AdminIngressEventView[] = [];
  let queueData: AdminQueueView | undefined;
  let modelsData: AdminModelsView | undefined;
  let routesData: readonly AdminMountedRouteView[] = [];
  let effectiveConfigData: Record<string, unknown> | undefined;
  let configHistoryData: AdminConfigHistoryView | undefined;
  let templatesData: readonly AdminTemplateView[] = [];
  let selectedTemplateKey = "";
  let projectFilter = "";
  let eventStatusFilter = "all";
  let queueStatusFilter = "all";
  let routeScopeFilter: "all" | "workspace" = "all";
  let stagedPreview: { readonly candidateId: string; readonly expectedGeneration: string | null; readonly digest: string; readonly changedKeys: readonly string[] } | undefined;
  let configActionStatusText = "";
  let configRollbackStatusText = "";

  const overviewRoot = document.querySelector<HTMLElement>("[data-overview-root]");
  const projectsRoot = document.querySelector<HTMLElement>("[data-projects-root]");
  const eventsRoot = document.querySelector<HTMLElement>("[data-events-root]");
  const queueRoot = document.querySelector<HTMLElement>("[data-queue-root]");
  const modelsRoot = document.querySelector<HTMLElement>("[data-models-root]");
  const routesRoot = document.querySelector<HTMLElement>("[data-routes-root]");
  const configEffectiveRoot = document.querySelector<HTMLElement>("[data-config-effective]");
  const configDraftRoot = document.querySelector<HTMLElement>("[data-config-draft]");
  const configHistoryRoot = document.querySelector<HTMLElement>("[data-config-history]");
  const templatesRoot = document.querySelector<HTMLElement>("[data-templates-root]");
  const kbVersionsRoot = document.querySelector<HTMLElement>("[data-kb-versions-root]");

  function renderOverview() {
    if (!overviewRoot) return;
    overviewRoot.replaceChildren();
    if (!overviewData) return;
    const d = overviewData;
    const rateText = d.runs.successRate !== null ? `${Math.round(d.runs.successRate * 100)}%` : "—";
    const bgActive = d.capacity.maintenance + d.capacity.evaluation + d.capacity.experiment;

    const kpis = el("div", { class: "kpi-grid", "data-testid": "overview-kpis" },
      el("div", { class: "kpi-card" },
        el("span", { class: "kpi-label" }, ctx.t("overview.kpi.runs")),
        el("strong", { class: "kpi-value" }, String(d.runs.total)),
        el("span", { class: "kpi-sub" }, ctx.summarize("overview.kpi.success_rate", { rate: rateText, findings: d.runs.totalFindings })),
      ),
      el("div", { class: "kpi-card" },
        el("span", { class: "kpi-label" }, ctx.t("overview.kpi.capacity")),
        el("strong", { class: "kpi-value accent-cyan" }, `${d.capacity.formal + bgActive} / ${d.capacity.modelSlots}`),
        el("span", { class: "kpi-sub" }, ctx.summarize("overview.kpi.capacity_sub", {
          formal: d.capacity.formal, bg: bgActive, waiting: d.capacity.waiting, workers: d.capacity.reviewWorkers,
        })),
      ),
      el("div", { class: "kpi-card" },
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

    const alertsBox = el("div", { class: "sub-panel" },
      el("h3", {}, ctx.t("overview.alerts")),
      d.alerts.length
        ? el("ul", { class: "clean-list" }, ...d.alerts.map((a) => el("li", { class: "notice-amber" }, `${a.code} — ${a.detail}`)))
        : el("p", { class: "muted" }, ctx.t("overview.alerts_empty")),
    );

    const recentPanel = el("div", { class: "sub-panel" },
      el("h3", {}, ctx.t("overview.recent_runs")),
    );
    if (!d.runs.recent.length) {
      recentPanel.append(el("p", { class: "muted" }, ctx.t("overview.recent_empty")));
    } else {
      const tbody = el("tbody");
      for (const r of d.runs.recent) {
        const openBtn = el("button", { type: "button", class: "link-btn" }, ctx.t("overview.open_run"));
        openBtn.onclick = () => ctx.onOpenRun(r.runId);
        tbody.append(el("tr", {},
          el("td", {}, el("code", {}, r.runId.slice(0, 14))),
          el("td", {}, `${r.repositoryId} · ${r.targetId}`),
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

    overviewRoot.append(kpis, alertsBox, recentPanel);
  }

  function renderProjects() {
    if (!projectsRoot) return;
    projectsRoot.replaceChildren();
    const activeWs = ctx.getWorkspace();
    const filterInput = el("input", {
      type: "search",
      value: projectFilter,
      placeholder: ctx.t("projects.search_placeholder"),
      "aria-label": ctx.t("projects.search_placeholder"),
      "data-testid": "projects-filter",
    });
    filterInput.oninput = () => {
      projectFilter = filterInput.value;
      renderProjectsList(listHost);
    };
    const toolbar = el("div", { class: "panel-bar" }, filterInput);
    const listHost = el("div", { class: "table-scroll" });
    projectsRoot.append(toolbar, listHost);
    renderProjectsList(listHost);

    function renderProjectsList(target: HTMLElement) {
      target.replaceChildren();
      const q = projectFilter.trim().toLowerCase();
      const filtered = workspacesData.filter((ws) =>
        !q || ws.workspaceId.toLowerCase().includes(q) || ws.repositories.some((r) => r.id.toLowerCase().includes(q)),
      );
      if (!filtered.length) {
        target.append(el("p", { class: "muted" }, ctx.t("projects.empty")));
        return;
      }
      const tbody = el("tbody");
      for (const ws of filtered) {
        const isCurrent = ws.workspaceId === activeWs;
        const switchBtn = el("button", {
          type: "button",
          class: isCurrent ? "pill pill-cyan" : "",
          "data-select-workspace": ws.workspaceId,
        }, isCurrent ? ctx.t("projects.current") : ctx.t("projects.switch"));
        switchBtn.disabled = isCurrent;
        switchBtn.onclick = () => ctx.onSwitchWorkspace(ws.workspaceId);

        const repoText = ws.repositories.length
          ? ws.repositories.map((r) => `[${r.kind}] ${r.id}`).join(", ")
          : ctx.t("projects.no_repos");
        const modelText = [ws.modelChain.primary, ...ws.modelChain.fallbacks].join(" → ");
        const lastRunText = ws.lastRun
          ? `${ws.lastRun.repositoryId} · ${ctx.t(`live.${ws.lastRun.status}`)}`
          : ctx.t("projects.no_run");
        tbody.append(el("tr", { "data-workspace-row": ws.workspaceId },
          el("td", {}, el("strong", {}, ws.workspaceId)),
          el("td", {}, repoText),
          el("td", {}, ws.language),
          el("td", {}, modelText),
          el("td", {}, ws.enabledKbs.map((k) => k.replace("@aicr/plugin-knowledge-", "")).join(", ")),
          el("td", {}, `${ws.enabledOutputChannelCount}/${ws.outputChannelCount}`),
          el("td", {}, lastRunText),
          el("td", {}, switchBtn),
        ));
      }
      target.append(el("table", { "data-testid": "projects-table" },
        el("thead", {}, el("tr", {},
          el("th", {}, ctx.t("projects.col.workspace")),
          el("th", {}, ctx.t("projects.col.repos")),
          el("th", {}, ctx.t("projects.col.language")),
          el("th", {}, ctx.t("projects.col.models")),
          el("th", {}, ctx.t("projects.col.kbs")),
          el("th", {}, ctx.t("projects.col.channels")),
          el("th", {}, ctx.t("projects.col.last_run")),
          el("th", {}, ctx.t("projects.col.action")),
        )),
        tbody,
      ));
    }
  }

  function renderEvents() {
    if (!eventsRoot) return;
    eventsRoot.replaceChildren();
    const filter = el("select", { "aria-label": ctx.t("events.ingress_title"), "data-testid": "events-status-filter" });
    for (const s of ["all", "accepted", "deduplicated", "ignored", "rejected"] as const) {
      filter.add(new Option(ctx.t(`events.filter.${s}`), s, false, eventStatusFilter === s));
    }
    filter.onchange = () => {
      eventStatusFilter = filter.value;
      void reloadEventsOnly();
    };
    const header = el("div", { class: "panel-bar" }, el("h3", {}, ctx.t("events.ingress_title")), filter);
    eventsRoot.append(header);

    if (!eventsData.length) {
      eventsRoot.append(el("p", { class: "muted", "data-testid": "events-empty" }, ctx.t("events.empty")));
      return;
    }
    const tbody = el("tbody");
    for (const ev of eventsData) {
      const runCell = el("td");
      if (ev.runId) {
        const btn = el("button", { type: "button", class: "link-btn" }, ev.runId.slice(0, 14));
        btn.onclick = () => ctx.onOpenRun(ev.runId!);
        runCell.append(btn);
      } else {
        runCell.textContent = "—";
      }
      tbody.append(el("tr", {},
        el("td", {}, formatUtc(ev.at)),
        el("td", {}, el("code", {}, `${ev.method} ${ev.path}`)),
        el("td", {}, el("span", { class: ev.scope === "shared" ? "pill pill-purple" : "pill pill-cyan" }, ctx.t(ev.scope === "shared" ? "routes.scope.shared" : "routes.scope.local"))),
        el("td", {}, ev.repositoryId ?? "—"),
        el("td", {}, ev.eventType ?? ev.provider),
        el("td", {}, el("span", { class: statusPillClass(ev.status) }, ctx.t(`events.filter.${ev.status}`)), ev.reasonCode ? ` (${ev.reasonCode})` : ""),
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
    for (const s of ["queued", "leased", "running", "retrying", "dead", "completed"] as const) {
      filter.add(new Option(ctx.t(`queue.status.${s}`), s, false, queueStatusFilter === s));
    }
    filter.onchange = () => {
      queueStatusFilter = filter.value;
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
    queueRoot.append(summaryBar, statusMsg);

    if (!queueData.items.length) {
      queueRoot.append(el("p", { class: "muted", "data-testid": "queue-empty" }, ctx.t("queue.empty")));
      return;
    }

    const tbody = el("tbody");
    for (const job of queueData.items) {
      const actionCell = el("td");
      if (queueData.canManage && job.status === "dead") {
        const retryBtn = el("button", { type: "button", "data-queue-retry": job.jobId }, ctx.t("queue.retry"));
        retryBtn.onclick = async () => {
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
      } else if (queueData.canManage && (job.status === "queued" || job.status === "running" || job.status === "leased" || job.status === "retrying")) {
        const cancelBtn = el("button", { type: "button", "data-queue-cancel": job.jobId }, ctx.t("queue.cancel"));
        cancelBtn.onclick = async () => {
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
        el("td", {}, el("code", {}, job.jobId.slice(0, 14))),
        el("td", {}, job.topic),
        el("td", {}, el("span", { class: statusPillClass(job.status) }, ctx.t(`queue.status.${job.status}`))),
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
          el("td", {}, el("code", {}, b.endpoint)),
          el("td", {}, el("code", {}, b.model)),
          el("td", {}, b.pool),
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
        ? slot.slot
        : ctx.t(`models.slot.${slot.slot}`);
      const chainText = slot.binding
        ? [slot.binding, ...(slot.fallbacks ?? [])].join(" → ")
        : ctx.t("models.unbound");
      slotsTbody.append(el("tr", {},
        el("td", {}, slotLabel),
        el("td", {}, el("span", { class: slot.tier === "complex" ? "pill pill-purple" : "pill pill-cyan" }, ctx.t(`models.tier.${slot.tier}`))),
        el("td", {}, chainText),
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

    modelsRoot.append(bindingsBox, slotsBox);
  }

  function renderRoutes() {
    if (!routesRoot) return;
    routesRoot.replaceChildren();
    const scopeSelect = el("select", { "aria-label": ctx.t("routes.title"), "data-testid": "routes-scope-select" });
    scopeSelect.add(new Option(ctx.t("routes.scope.all"), "all", false, routeScopeFilter === "all"));
    scopeSelect.add(new Option(ctx.t("routes.scope.workspace"), "workspace", false, routeScopeFilter === "workspace"));
    scopeSelect.onchange = () => {
      routeScopeFilter = scopeSelect.value === "workspace" ? "workspace" : "all";
      void reloadRoutesOnly();
    };
    routesRoot.append(el("div", { class: "panel-bar" },
      el("span", { class: "pill pill-cyan", "data-testid": "routes-count" }, String(routesData.length)),
      scopeSelect,
    ));

    if (!routesData.length) {
      routesRoot.append(el("p", { "data-testid": "routes-empty", class: "muted" }, ctx.t("routes.empty")));
      return;
    }
    const tbody = el("tbody");
    for (const r of routesData) {
      tbody.append(el("tr", { "data-mounted-route": `${r.method} ${r.path}` },
        el("td", {}, el("code", {}, r.method)),
        el("td", {}, el("code", {}, r.path)),
        el("td", {}, el("span", { class: r.scope === "shared" ? "pill pill-purple" : "pill pill-cyan" }, ctx.t(r.scope === "shared" ? "routes.scope.shared" : "routes.scope.local"))),
        el("td", {}, r.workspaceId ?? "—"),
        el("td", {}, r.contributionId),
        el("td", {}, r.authMode ?? "—"),
      ));
    }
    routesRoot.append(el("div", { class: "table-scroll" }, el("table", { "data-testid": "mounted-routes-table" },
      el("thead", {}, el("tr", {},
        el("th", {}, ctx.t("routes.col.method")),
        el("th", {}, ctx.t("routes.col.path")),
        el("th", {}, ctx.t("routes.col.scope")),
        el("th", {}, ctx.t("routes.col.workspace")),
        el("th", {}, ctx.t("routes.col.plugin")),
        el("th", {}, ctx.t("routes.col.auth")),
      )),
      tbody,
    )));
  }

  function renderConfig() {
    if (configEffectiveRoot) {
      configEffectiveRoot.replaceChildren();
      configEffectiveRoot.append(el("h3", {}, ctx.t("config.effective_title")));
      if (effectiveConfigData) {
        const sources = (effectiveConfigData["sources"] as Record<string, string> | undefined) ?? {};
        const tbody = el("tbody");
        for (const [fieldPath, src] of Object.entries(sources).sort(([a], [b]) => a.localeCompare(b))) {
          const value = fieldPath.split(".").reduce<unknown>((acc, seg) => (acc && typeof acc === "object" ? (acc as Record<string, unknown>)[seg] : undefined), effectiveConfigData);
          tbody.append(el("tr", {},
            el("td", {}, el("code", {}, fieldPath)),
            el("td", {}, JSON.stringify(value ?? null)),
            el("td", {}, el("span", { class: src === "workspace" ? "pill pill-cyan" : "pill" }, ctx.t(`config.source.${src}`))),
          ));
        }
        configEffectiveRoot.append(el("div", { class: "table-scroll" }, el("table", { "data-testid": "config-inheritance-table" },
          el("thead", {}, el("tr", {},
            el("th", {}, ctx.t("config.col.field")),
            el("th", {}, ctx.t("config.col.value")),
            el("th", {}, ctx.t("config.col.source")),
          )),
          tbody,
        )));
      }
    }

    if (configDraftRoot) {
      configDraftRoot.replaceChildren();
      const draftLabel = el("label", { class: "stack-label" }, el("span", {}, ctx.t("config.draft_label")));
      const textarea = el("textarea", {
        rows: "5",
        "data-testid": "config-draft-input",
        style: "width:100%;font-family:monospace",
      });
      textarea.value = JSON.stringify({ rolloutPercent: 75 }, null, 2);
      draftLabel.append(textarea);

      const previewBtn = el("button", { type: "button", "data-testid": "config-preview-btn" }, ctx.t("config.preview_btn"));
      const publishBtn = el("button", { type: "button", "data-testid": "config-publish-btn" }, ctx.t("config.publish_btn"));
      publishBtn.disabled = !stagedPreview;
      const statusEl = el("p", { role: "status", class: "muted", "data-testid": "config-action-status" },
        stagedPreview
          ? ctx.summarize("config.preview_ready", {
              candidateId: stagedPreview.candidateId,
              expected: stagedPreview.expectedGeneration ?? "baseline",
              keys: stagedPreview.changedKeys.join(", ") || "—",
            })
          : (configActionStatusText || ctx.t("config.preview_empty")),
      );

      previewBtn.onclick = async () => {
        let parsed: unknown;
        try {
          parsed = JSON.parse(textarea.value);
        } catch {
          configActionStatusText = ctx.t("config.invalid_json");
          statusEl.textContent = configActionStatusText;
          return;
        }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          configActionStatusText = ctx.t("config.invalid_json");
          statusEl.textContent = configActionStatusText;
          return;
        }
        previewBtn.disabled = true;
        try {
          const res = await ctx.request("/api/admin/config/preview", controller?.signal ?? new AbortController().signal, { payload: parsed }, "POST");
          const data = await res.json() as {
            readonly candidateId: string;
            readonly digest: string;
            readonly expectedGeneration: string | null;
            readonly changedKeys: readonly string[];
          };
          stagedPreview = data;
          publishBtn.disabled = false;
          configActionStatusText = ctx.summarize("config.preview_ready", {
            candidateId: data.candidateId,
            expected: data.expectedGeneration ?? "baseline",
            keys: data.changedKeys.join(", ") || "—",
          });
          statusEl.textContent = configActionStatusText;
        } catch {
          configActionStatusText = ctx.t("config.action_err");
          statusEl.textContent = configActionStatusText;
        } finally {
          previewBtn.disabled = false;
        }
      };

      publishBtn.onclick = async () => {
        if (!stagedPreview) return;
        publishBtn.disabled = true;
        try {
          const res = await ctx.request("/api/admin/config/publish", controller?.signal ?? new AbortController().signal, {
            candidateId: stagedPreview.candidateId,
            expectedGeneration: stagedPreview.expectedGeneration,
          }, "POST");
          const data = await res.json() as { readonly generation: string };
          stagedPreview = undefined;
          configActionStatusText = ctx.summarize("config.published_ok", { generation: data.generation });
          statusEl.textContent = configActionStatusText;
          ctx.onGenerationChanged(data.generation);
          await reloadConfigHistoryOnly();
        } catch (err) {
          const code = errorStatusCode(err);
          configActionStatusText = code === 409 ? ctx.t("config.conflict_err") : ctx.t("config.action_err");
          statusEl.textContent = configActionStatusText;
          if (code === 409) stagedPreview = undefined;
        } finally {
          publishBtn.disabled = !stagedPreview;
        }
      };

      configDraftRoot.append(
        el("h3", {}, ctx.t("config.draft_title")),
        draftLabel,
        el("div", { class: "btn-row" }, previewBtn, publishBtn),
        statusEl,
      );
    }

    if (configHistoryRoot) {
      configHistoryRoot.replaceChildren();
      configHistoryRoot.append(el("h3", {}, ctx.t("config.history_title")));
      const rbStatus = el("p", { role: "status", class: "muted", "data-testid": "config-rollback-status" }, configRollbackStatusText);
      configHistoryRoot.append(rbStatus);
      const items = configHistoryData?.items ?? [];
      if (!items.length) {
        configHistoryRoot.append(el("p", { class: "muted", "data-testid": "config-history-empty" }, ctx.t("config.history_empty")));
        return;
      }
      const tbody = el("tbody");
      for (const item of items) {
        const rbBtn = el("button", { type: "button", "data-config-rollback": item.generation }, ctx.t("config.rollback_btn"));
        rbBtn.onclick = async () => {
          rbBtn.disabled = true;
          try {
            const res = await ctx.request("/api/admin/config/rollback", controller?.signal ?? new AbortController().signal, { targetGeneration: item.generation }, "POST");
            const data = await res.json() as { readonly generation: string; readonly rolledBackTo: string };
            configRollbackStatusText = ctx.summarize("config.rollback_ok", { target: data.rolledBackTo, generation: data.generation });
            rbStatus.textContent = configRollbackStatusText;
            ctx.onGenerationChanged(data.generation);
            await reloadConfigHistoryOnly();
          } catch {
            configRollbackStatusText = ctx.t("config.action_err");
            rbStatus.textContent = configRollbackStatusText;
            rbBtn.disabled = false;
          }
        };
        tbody.append(el("tr", { "data-config-generation": item.generation },
          el("td", {}, el("code", {}, item.generation)),
          el("td", {}, String(item.revision)),
          el("td", {}, el("code", {}, item.digest.slice(0, 14))),
          el("td", {}, formatUtc(item.publishedAt)),
          el("td", {}, item.payloadKeys.join(", ") || "—"),
          el("td", {}, rbBtn),
        ));
      }
      configHistoryRoot.append(el("div", { class: "table-scroll" }, el("table", { "data-testid": "config-history-table" },
        el("thead", {}, el("tr", {},
          el("th", {}, ctx.t("config.col.gen")),
          el("th", {}, ctx.t("config.col.rev")),
          el("th", {}, ctx.t("config.col.digest")),
          el("th", {}, ctx.t("config.col.time")),
          el("th", {}, ctx.t("config.col.keys")),
          el("th", {}, ctx.t("config.col.action")),
        )),
        tbody,
      )));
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
    for (const tpl of templatesData) {
      const key = `${tpl.owner}/${tpl.name}`;
      const previewBtn = el("button", { type: "button", "data-template-preview": key }, ctx.t("templates.preview_btn"));
      previewBtn.onclick = () => {
        selectedTemplateKey = selectedTemplateKey === key ? "" : key;
        renderTemplates();
      };
      tbody.append(el("tr", { "data-template": key },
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
      previewBox.append(cols);
    }
    templatesRoot.append(previewBox);
  }

  function renderKbVersionsTool() {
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
          list.append(el("li", {}, `v${ver.version} · ${ver.title ?? entryId} (${ver.status ?? "active"}) `, restoreBtn));
        }
      } catch {
        status.textContent = ctx.t("kb.versions.error");
      } finally {
        loadBtn.disabled = false;
      }
    };
    kbVersionsRoot.append(el("h3", {}, ctx.t("kb.versions.title")), form, status, list);
  }

  async function reloadEventsOnly() {
    if (!controller) return;
    try {
      const res = await ctx.request(`/api/admin/events?status=${encodeURIComponent(eventStatusFilter)}&limit=50`, controller.signal);
      const data = await res.json() as { readonly items: readonly AdminIngressEventView[] };
      if (!controller.signal.aborted) {
        eventsData = data.items;
        renderEvents();
      }
    } catch {
      // non-fatal
    }
  }

  async function reloadQueueOnly() {
    if (!controller) return;
    try {
      const res = await ctx.request(`/api/admin/queue?status=${encodeURIComponent(queueStatusFilter)}&limit=50`, controller.signal);
      const data = await res.json() as AdminQueueView;
      if (!controller.signal.aborted) {
        queueData = data;
        renderQueue();
      }
    } catch {
      // non-fatal
    }
  }

  async function reloadRoutesOnly() {
    if (!controller) return;
    try {
      const res = await ctx.request(`/api/admin/routes?scope=${encodeURIComponent(routeScopeFilter)}`, controller.signal);
      const data = await res.json() as { readonly routes: readonly AdminMountedRouteView[] };
      if (!controller.signal.aborted) {
        routesData = data.routes;
        renderRoutes();
      }
    } catch {
      // non-fatal
    }
  }

  async function reloadConfigHistoryOnly() {
    if (!controller) return;
    try {
      const res = await ctx.request("/api/admin/config/history", controller.signal);
      const data = await res.json() as AdminConfigHistoryView;
      if (!controller.signal.aborted) {
        configHistoryData = data;
        ctx.onGenerationChanged(data.activeGeneration, data.configBaselineVersion);
        renderConfig();
      }
    } catch {
      // non-fatal
    }
  }

  async function loadAll() {
    controller?.abort();
    const current = new AbortController();
    controller = current;
    const { signal } = current;
    stagedPreview = undefined;
    configActionStatusText = "";
    configRollbackStatusText = "";

    await Promise.allSettled([
      ctx.request("/api/admin/overview", signal).then((r) => r.json() as Promise<AdminOverviewView>).then((d) => {
        if (signal.aborted) return;
        overviewData = d;
        ctx.onGenerationChanged(d.activeGeneration, d.configBaselineVersion);
        renderOverview();
      }),
      ctx.request("/api/admin/workspaces", signal).then((r) => r.json() as Promise<{ readonly workspaces: readonly AdminWorkspaceSummaryView[] }>).then((d) => {
        if (signal.aborted) return;
        workspacesData = d.workspaces;
        renderProjects();
      }),
      ctx.request(`/api/admin/events?status=${encodeURIComponent(eventStatusFilter)}&limit=50`, signal).then((r) => r.json() as Promise<{ readonly items: readonly AdminIngressEventView[] }>).then((d) => {
        if (signal.aborted) return;
        eventsData = d.items;
        renderEvents();
      }),
      ctx.request(`/api/admin/queue?status=${encodeURIComponent(queueStatusFilter)}&limit=50`, signal).then((r) => r.json() as Promise<AdminQueueView>).then((d) => {
        if (signal.aborted) return;
        queueData = d;
        renderQueue();
      }),
      ctx.request("/api/admin/models", signal).then((r) => r.json() as Promise<AdminModelsView>).then((d) => {
        if (signal.aborted) return;
        modelsData = d;
        renderModels();
      }),
      ctx.request(`/api/admin/routes?scope=${encodeURIComponent(routeScopeFilter)}`, signal).then((r) => r.json() as Promise<{ readonly routes: readonly AdminMountedRouteView[] }>).then((d) => {
        if (signal.aborted) return;
        routesData = d.routes;
        renderRoutes();
      }),
      ctx.request("/api/admin/effective-config", signal).then((r) => r.json() as Promise<Record<string, unknown>>).then((d) => {
        if (signal.aborted) return;
        effectiveConfigData = d;
        renderConfig();
      }),
      ctx.request("/api/admin/config/history", signal).then((r) => r.json() as Promise<AdminConfigHistoryView>).then((d) => {
        if (signal.aborted) return;
        configHistoryData = d;
        ctx.onGenerationChanged(d.activeGeneration, d.configBaselineVersion);
        renderConfig();
      }),
      ctx.request("/api/admin/templates", signal).then((r) => r.json() as Promise<{ readonly templates: readonly AdminTemplateView[] }>).then((d) => {
        if (signal.aborted) return;
        templatesData = d.templates;
        renderTemplates();
      }),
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
    renderRoutes();
    renderConfig();
    renderTemplates();
    renderKbVersionsTool();
  }

  function clear() {
    controller?.abort();
  }

  return { loadAll, rerender, clear };
}

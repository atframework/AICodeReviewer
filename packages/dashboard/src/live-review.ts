import type { AdminFeedbackView, AdminSessionView, SkillSuggestionSummary, WorkspaceOperationsView } from "@aicr/plugin-sdk/browser";
import type { TimelineEventHeader } from "@aicr/plugin-sdk/contracts/live";
import type { ReviewPlan } from "@aicr/plugin-sdk/contracts/routing";

import { feedbackDetails } from "./analytics-panels.js";
import { el, object } from "./form-fields.js";
import { mountEvalPanels } from "./eval-panels.js";
import { mountOpsPanels } from "./ops-panels.js";
import { mountPluginDataPanel } from "./plugin-data-panel.js";

interface ReviewItem {
  readonly runId: string;
  readonly status: string;
  readonly repositoryId: string;
  readonly targetId: string;
}

interface ReviewSummaryResponse {
  readonly runId: string;
  readonly workspaceUid: string;
  readonly status: string;
  readonly repositoryId: string;
  readonly targetId: string;
  readonly baseRevision?: string;
  readonly headRevision?: string;
  readonly resourceSnapshotId?: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly expiresAt?: number;
  readonly expired?: boolean;
  readonly usage?: {
    readonly totalInputTokens: number;
    readonly totalOutputTokens: number;
    readonly totalCostMicros: number;
    readonly currency: string;
    readonly pricingStatus: string;
  };
  readonly snapshot?: {
    readonly manifestId: string;
    readonly pins: readonly { readonly repository: string; readonly version: string }[];
    readonly assetCount: number;
    readonly gaps: readonly unknown[];
  } | null;
  readonly report?: {
    readonly reportId: string;
    readonly summary: string;
    readonly findings: readonly { readonly file: string; readonly line: number; readonly severity: string; readonly title: string }[];
    readonly committedAt: number;
  } | null;
  readonly deliveries?: readonly { readonly target: { readonly destination: string }; readonly state: string; readonly remoteRef?: string }[];
  readonly knowledge?: {
    readonly plan?: { readonly primary: string; readonly members: readonly string[]; readonly mode: string } | null;
    readonly strategyUse?: unknown;
  };
}

interface ReviewInputView {
  readonly allowed: readonly string[];
  readonly targets: readonly {
    readonly nodeId: string;
    readonly planVersion: number;
    readonly leaf: string;
    readonly open: boolean;
    readonly entries: readonly { readonly actor: string; readonly kind: string; readonly state: string; readonly operationId: string }[];
  }[];
}

interface HttpStatusError {
  readonly status: number;
  readonly code?: string;
}

const REFRESH_MS = 1200;
const workspaceHeader = "x-aicr-workspace";
const runsPath = "/api/admin/runs";
const skillSuggestionsPath = "/api/admin/skills/optimizations";
const manualSkill = "manualSkill";
const newOperationId = () => [...crypto.getRandomValues(new Uint8Array(16))].map((byte) => byte.toString(16).padStart(2, "0")).join("");

interface ManualMenu {
  readonly executionId: string;
  readonly items: readonly { readonly id: string; readonly name: string; readonly digest: string; readonly requires: readonly string[] }[];
}

function element<T extends HTMLElement = HTMLElement>(selector: string): T {
  return document.querySelector<T>(selector)!;
}

function formatUtcTime(ms?: number): string {
  if (!ms || !Number.isFinite(ms)) return "—";
  return new Date(ms).toISOString().slice(11, 19);
}

function formatUtcDateTime(ms?: number): string {
  if (!ms || !Number.isFinite(ms)) return "—";
  return new Date(ms).toISOString().replace("T", " ").slice(0, 19);
}

function mountDashboardApp() {
  const root = document.querySelector<HTMLElement>("#dashboard-root");
  if (!root) return;

  const allLocales = JSON.parse(root.dataset["locales"] ?? "{}") as Record<string, Record<string, string>>;
  let messages = JSON.parse(root.dataset["messages"] ?? "{}") as Record<string, string>;
  let currentLocale = document.documentElement.lang === "en" ? "en" : "zh-CN";
  const t = (key: string) => messages[key] ?? key;
  function summarize(key: string, data: Readonly<Record<string, string | number>>) {
    return Object.entries(data).reduce((message, [field, value]) => message.replaceAll(`{{${field}}}`, () => String(value)), t(key));
  }

  const workspaceSelect = element<HTMLSelectElement>("#global-workspace-select");
  const generationBadge = element("[data-testid=active-generation]");
  const currentUserBadge = element("[data-testid=current-user]");
  const logoutBtn = element<HTMLButtonElement>("#logout-btn");
  const mainTabButtons = [...document.querySelectorAll<HTMLButtonElement>("[data-main-tab]")];
  const mainTabPanels = [...document.querySelectorAll<HTMLElement>("[data-tab-panel]")];

  const status = element("#review-status");
  const list = element("#review-list");
  const more = element<HTMLButtonElement>("#review-more");
  const reviews = element("#review-runs");
  const runHeader = element("#review-header");
  const runHeaderTitle = element("#review-header-title");
  const runHeaderMeta = element("#review-header-meta");
  const runHeaderPill = element("#review-header-pill");
  const cancelBtn = element<HTMLButtonElement>("#review-cancel");
  const expiredBanner = element("#review-expired-banner");
  const gapBanner = element("#review-gap-banner");
  const runTabs = element("#review-tabs");
  const runTabPanel = element("#review-tab-panel");
  const mobileNav = element("#review-mobile-nav");
  const backTasksBtn = element<HTMLButtonElement>("#review-back-tasks");
  const backEventsBtn = element<HTMLButtonElement>("#review-back-events");
  const detail = element("#review-detail");
  const planField = element("#review-plan-field");
  const planSelect = element<HTMLSelectElement>("#review-plan");
  const nodes = element("#review-nodes");
  const shadowWrap = element("#review-shadow-wrap");
  const shadowNodes = element("#review-shadow-nodes");
  const eventFilter = element<HTMLSelectElement>("#review-event-filter");
  const followToggle = element<HTMLButtonElement>("#review-follow-toggle");
  const events = element("#review-events");
  const inspector = element("#review-inspector");
  const body = element("#review-body");
  const inputForm = element<HTMLFormElement>("#review-input");
  const inputNode = element<HTMLSelectElement>("#review-input [name=node]");
  const inputKind = element<HTMLSelectElement>("#review-input [name=kind]");
  const inputText = element<HTMLTextAreaElement>("#review-input [name=text]");
  const inputButton = element<HTMLButtonElement>("#review-input button");
  const inputStatus = element("#review-input-status");
  const inputReceipts = element("#review-input-receipts");
  const manualForm = element<HTMLFieldSetElement>("#review-manual-skill");
  const manualSelect = element<HTMLSelectElement>("#review-manual-skill [name=skills]");
  const operator = element<HTMLInputElement>("#review-manual-skill [name=operator]");
  const password = element<HTMLInputElement>("#review-manual-skill [name=operator-password]");
  const skillStatus = element("#review-skill-status");
  const budget = document.querySelector<HTMLElement>("[data-workspace-operations]");
  const capacity = element("[data-model-capacity]");
  const retention = element("[data-testid=retention-summary]");
  const evaluationLists = document.querySelectorAll<HTMLElement>("[data-evaluation-kind]");
  const skillSamples = element("[data-skill-evaluation-samples]");
  const audits = element("[data-knowledge-audits]");
  const skillSuggestions = element("[data-skill-suggestions]");
  const skillSuggestionStatus = element("[data-skill-suggestion-status]");

  let workspace = workspaceSelect.value || document.body.dataset["selectedWorkspace"] || "default";
  let activeGeneration: string | null = document.body.dataset["activeGeneration"] || null;
  let baselineVersion = document.body.dataset["baselineVersion"] || "1.0.0";
  let activeMainTab = "overview";
  let currentRole = "";
  let reportLink: { runId: string; reportId: string } | undefined;
  let loadedRuns: ReviewItem[] = [];
  const runButtonMap = new Map<string, HTMLButtonElement>();
  let next: string | undefined;
  let listing: AbortController | undefined;
  let active: AbortController | undefined;
  let poll: number | undefined;
  let operations: AbortController | undefined;
  let suggestionAccess: AbortController | undefined;
  let rerenderActiveRun: (() => void) | undefined;
  let lastOperationsData: WorkspaceOperationsView | undefined;

  function renderGenerationBadge() {
    generationBadge.textContent = activeGeneration
      ? summarize("app.config_rev", { generation: activeGeneration })
      : summarize("app.config_baseline", { version: baselineVersion });
  }

  function updateBrowserUrl() {
    const params = new URLSearchParams();
    params.set("locale", currentLocale);
    if (workspace) params.set("workspace", workspace);
    if (reportLink && activeMainTab === "live") {
      params.set("run", reportLink.runId);
      params.set("report", reportLink.reportId);
    }
    const nextUrl = `/admin?${params.toString()}#${activeMainTab}`;
    window.history.replaceState(null, "", nextUrl);
  }

  function switchMainTab(tabId: string, updateHash = true) {
    const valid = mainTabButtons.some((b) => b.dataset["mainTab"] === tabId);
    const target = valid ? tabId : "overview";
    activeMainTab = target;
    for (const btn of mainTabButtons) {
      btn.setAttribute("aria-selected", String(btn.dataset["mainTab"] === target));
    }
    for (const panel of mainTabPanels) {
      const activePanel = panel.dataset["tabPanel"] === target;
      panel.classList.toggle("active", activePanel);
      panel.hidden = !activePanel;
    }
    if (updateHash) updateBrowserUrl();
    if (currentRole) opsPanels.show(target);
  }

  for (const btn of mainTabButtons) {
    btn.addEventListener("click", () => {
      const id = btn.dataset["mainTab"];
      if (id) switchMainTab(id);
    });
  }

  const initialHash = window.location.hash.replace(/^#/u, "");

  window.addEventListener("hashchange", () => {
    const nextHash = window.location.hash.replace(/^#/u, "");
    if (nextHash) switchMainTab(nextHash, false);
  });

  async function request(path: string, signal: AbortSignal, data?: object, method = "POST"): Promise<Response> {
    const effectiveMethod = data ? method : "GET";
    const headers: Record<string, string> = {
      [workspaceHeader]: workspace,
      ...(data ? { "content-type": "application/json", "x-aicr-csrf": "1" } : {}),
    };
    const result = await fetch(path, {
      headers,
      credentials: "same-origin",
      ...(data ? { method: effectiveMethod, body: JSON.stringify(data) } : {}),
      signal,
      cache: "no-store",
    });
    if (!result.ok) {
      let code: string | undefined;
      try {
        const parsed = await result.clone().json() as { readonly code?: string };
        code = parsed.code;
      } catch {
        // non-JSON error
      }
      throw (code ? { status: result.status, code } satisfies HttpStatusError : result.status);
    }
    return result;
  }

  function errorStatus(error: unknown): { readonly status: number; readonly code?: string } {
    if (typeof error === "number") return { status: error };
    if (error && typeof error === "object" && "status" in error && typeof (error as HttpStatusError).status === "number") {
      return error as HttpStatusError;
    }
    return { status: 0 };
  }

  const pluginPanel = document.querySelector<HTMLElement>("[data-plugin-data]");
  const pluginData = pluginPanel ? mountPluginDataPanel(pluginPanel, { request, t, summarize }) : undefined;

  const evalPanels = mountEvalPanels(
    document.querySelector<HTMLElement>("[data-skill-comparison-panel]"),
    document.querySelector<HTMLElement>("[data-knowledge-comparison-panel]"),
    {
      t,
      summarize,
      getRecentRuns: () => loadedRuns,
      getAuditSummary: () => (lastOperationsData?.audits ?? []).map((a) => ({
        repositoryId: a.repository,
        revision: a.revision,
        coveredUnits: a.verifiedUnits,
        totalUnits: a.totalUnits,
      })),
      onOpenRun: (runId) => {
        switchMainTab("live");
        const btn = runButtonMap.get(runId);
        if (btn) openRun(runId, btn);
        else openRun(runId);
      },
    },
  );

  const opsPanels = mountOpsPanels({
    request,
    t,
    summarize,
    getWorkspace: () => workspace,
    getTab: () => activeMainTab,
    canWrite: () => currentRole === "platform_admin" || currentRole === "workspace_admin",
    onSwitchWorkspace: (nextWs) => {
      if (nextWs && nextWs !== workspace) {
        selectWorkspace(nextWs);
      }
    },
    onOpenRun: (runId) => {
      switchMainTab("live");
      const btn = runButtonMap.get(runId);
      if (btn) openRun(runId, btn);
      else openRun(runId);
    },
    onGenerationChanged: (gen, baseVer) => {
      activeGeneration = gen;
      if (baseVer) baselineVersion = baseVer;
      renderGenerationBadge();
    },
  });

  switchMainTab(initialHash || "overview", false);

  function applyLocaleInPlace(locale: string) {
    const dict = allLocales[locale];
    if (!dict) return;
    currentLocale = locale;
    messages = dict;
    document.documentElement.lang = locale;
    document.title = t("app.title");
    for (const node of document.querySelectorAll<HTMLElement>("[data-i18n]")) {
      const key = node.dataset["i18n"];
      if (key) node.textContent = t(key);
    }
    const ariaMap: Record<string, string> = {
      skill_selection: "evaluation.title",
      skill_full_review: "evaluation.skill_full_review_title",
      skill_common_audit: "evaluation.skill_common_audit_title",
      skill_improvement: "evaluation.skill_improvement_title",
      knowledge_retrieval: "evaluation.title",
      knowledge_full_review: "evaluation.knowledge_full_review_title",
      knowledge_member_removal: "evaluation.member_removal_title",
      knowledge_empty_audit: "evaluation.empty_audit_title",
      knowledge_agreement_audit: "evaluation.agreement_audit_title",
      knowledge_packing_trial: "evaluation.knowledge_packing_trial_title",
      knowledge_packing_validation: "evaluation.knowledge_packing_validation_title",
      knowledge_external_score: "evaluation.external_score_title",
      knowledge_update_ablation: "evaluation.update_title",
      knowledge_update_review: "evaluation.update_review_title",
      specialist_shadow: "evaluation.specialists_title",
    };
    for (const listEl of evaluationLists) {
      const kind = listEl.dataset["evaluationKind"] ?? "";
      const labelKey = ariaMap[kind];
      if (labelKey) listEl.setAttribute("aria-label", t(labelKey));
    }
    audits.setAttribute("aria-label", t("knowledge.audit_title"));
    renderGenerationBadge();
    if (lastOperationsData) renderOperationsView(lastOperationsData);
    evalPanels.rerender();
    opsPanels.rerender();
    rerenderActiveRun?.();
    updateBrowserUrl();
  }

  for (const link of document.querySelectorAll<HTMLAnchorElement>("[data-switch-locale]")) {
    link.addEventListener("click", (ev) => {
      const targetLocale = link.dataset["switchLocale"];
      if (!targetLocale || !allLocales[targetLocale]) return;
      ev.preventDefault();
      applyLocaleInPlace(targetLocale);
    });
  }

  logoutBtn.addEventListener("click", () => {
    logoutBtn.disabled = true;
    void fetch("/api/admin/logout", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json", "x-aicr-csrf": "1" },
      body: "{}",
      cache: "no-store",
    }).finally(() => {
      window.location.assign(`/admin?locale=${encodeURIComponent(currentLocale)}`);
    });
  });

  function clearOperations() {
    operations?.abort();
    suggestionAccess?.abort();
    lastOperationsData = undefined;
    evalPanels.clear();
    skillSuggestions.replaceChildren();
    skillSuggestionStatus.textContent = "";
    if (budget) budget.textContent = t("budget.workspace_access");
    capacity.hidden = true;
    capacity.textContent = "";
    retention.hidden = true;
    retention.textContent = "";
    audits.replaceChildren();
    skillSamples.hidden = true;
    skillSamples.textContent = "";
    for (const listEl of evaluationLists) {
      listEl.replaceChildren();
      element(`[data-evaluation-empty=${listEl.dataset["evaluationKind"]}]`).hidden = true;
    }
  }

  function renderOperationsView(data: WorkspaceOperationsView) {
    if (!budget) return;
    const money = new Intl.NumberFormat(document.documentElement.lang, {
      style: "currency", currency: data.budget.currency, maximumFractionDigits: 6,
    });
    budget.textContent = summarize("budget.workspace_usage", {
      date: data.budget.utcDate, formal: money.format(data.budget.formalSettledMicros / 1_000_000),
      formalCalls: data.budget.formalSettledCalls ?? 0,
      limit: money.format(data.budget.totalBackgroundLimitMicros / 1_000_000),
      settled: money.format(data.budget.backgroundSettledMicros / 1_000_000),
      reserved: money.format(data.budget.backgroundReservedMicros / 1_000_000),
      carried: money.format(data.budget.carriedBackgroundReservedMicros / 1_000_000),
      unknown: data.budget.unknownCostCalls,
    });
    capacity.hidden = !data.modelCapacity;
    capacity.textContent = data.modelCapacity ? summarize("budget.model_capacity", data.modelCapacity) : "";
    retention.textContent = summarize("retention.summary", data.retention);
    retention.hidden = false;
    const samples = data.skillEvaluationSamples;
    skillSamples.hidden = !samples || samples.reviews === 0;
    skillSamples.textContent = samples?.reviews ? [
      summarize("evaluation.skill_samples", { date: data.budget.utcDate, ...samples }),
      samples.pinnedChanges <= 1 || samples.verifiedChecks <= 1 ? t("evaluation.insufficient_evidence") : "",
    ].filter(Boolean).join(" ") : "";
    for (const listEl of evaluationLists) {
      const kind = listEl.dataset["evaluationKind"];
      const counts = data.evaluation?.filter((result) => result.kind === kind) ?? [];
      listEl.replaceChildren(...counts.map((result) => {
        const item = document.createElement("li");
        const { removedMember, unavailableReasons, ...values } = result;
        if (result.kind === "skill_common_audit") {
          values.arm = summarize(`evaluation.skill_audit.${result.arm}`, {});
        } else if (result.kind === "skill_improvement") {
          values.arm = summarize(`evaluation.skill_improvement.${result.arm}`, {});
        }
        item.textContent = summarize(`evaluation.${result.kind}${removedMember ? "_removed" : ""}`, values);
        if (result.packingChecks) item.textContent += " " + summarize("evaluation.knowledge_packing", {
          checks: result.packingChecks, omissions: result.packingOmissions ?? 0,
        });
        if (unavailableReasons) {
          const reasons = document.createElement("ul");
          for (const [reason, count] of Object.entries(unavailableReasons)) {
            const entry = document.createElement("li");
            entry.textContent = summarize(`evaluation.reason.${reason}`, { count });
            reasons.append(entry);
          }
          item.append(reasons);
        }
        return item;
      }));
      element(`[data-evaluation-empty=${kind}]`).hidden = counts.length > 0;
    }
    audits.replaceChildren(...(data.audits ?? []).map(({ unitCoverage: _unitCoverage, ...audit }) => {
      const item = document.createElement("li");
      item.textContent = summarize("knowledge.audit_progress", { ...audit, revision: audit.revision.slice(0, 12) });
      return item;
    }));
    evalPanels.update(data.skillRouting, data.knowledgeComparison);
  }

  async function loadOperations() {
    if (!budget) return;
    const controller = new AbortController();
    operations = controller;
    try {
      const response = await request("/api/admin/operations", controller.signal);
      const data = await response.json() as WorkspaceOperationsView;
      if (controller.signal.aborted) return;
      lastOperationsData = data;
      renderOperationsView(data);
    } catch {
      if (!controller.signal.aborted) clearOperations();
    }
  }

  function closeDetail() {
    active?.abort();
    clearTimeout(poll);
    rerenderActiveRun = undefined;
    runHeader.hidden = true;
    runTabs.hidden = true;
    runTabPanel.hidden = true;
    expiredBanner.hidden = true;
    gapBanner.hidden = true;
    mobileNav.hidden = true;
    detail.hidden = true;
    delete detail.dataset["mobileStep"];
    inspector.replaceChildren();
    body.textContent = "";
    nodes.replaceChildren();
    shadowNodes.replaceChildren();
    shadowWrap.hidden = true;
    events.replaceChildren();
    planSelect.replaceChildren();
    planSelect.onchange = null;
    inputForm.hidden = true;
    inputForm.onsubmit = null;
    inputNode.onchange = null;
    inputKind.onchange = null;
    inputForm.reset();
    inputButton.disabled = false;
    inputStatus.textContent = "";
    inputReceipts.replaceChildren();
    inputReceipts.hidden = true;
  }

  function button(container: HTMLElement, label: string, action: (item: HTMLButtonElement) => void, selected?: boolean) {
    const row = document.createElement("li");
    const item = document.createElement("button");
    item.type = "button";
    item.textContent = label;
    if (selected !== undefined) item.setAttribute("aria-pressed", String(selected));
    item.onclick = () => action(item);
    row.append(item);
    container.append(row);
    return item;
  }

  function showError(error: unknown, options: { readonly preserveRunOnExpired?: boolean } = {}) {
    const { status: codeNum } = errorStatus(error);
    if (codeNum === 401) {
      window.location.assign(`/admin?locale=${encodeURIComponent(currentLocale)}`);
      return;
    }
    if (codeNum === 403) {
      closeDetail();
      clearOperations();
      pluginData?.clear();
      list.hidden = true;
      reviews.replaceChildren();
    } else if (codeNum === 410 && !options.preserveRunOnExpired) {
      closeDetail();
    }
    status.textContent = codeNum === 410 ? t("status.expired") : codeNum === 403 ? t("status.denied") : t("live.load_error");
  }

  function renderStructuredInspector(event: TimelineEventHeader, rawText: string) {
    inspector.replaceChildren();
    let parsed: Record<string, unknown> | undefined;
    try {
      const v: unknown = JSON.parse(rawText);
      if (v && typeof v === "object" && !Array.isArray(v)) parsed = v as Record<string, unknown>;
    } catch {
      parsed = undefined;
    }

    if (event.type === "model.retry_scheduled" && parsed) {
      const card = document.createElement("div");
      card.className = "inspector-card";
      card.dataset["testid"] = "retry-inspector";
      const h4 = document.createElement("h4");
      h4.textContent = `${event.nodeId} · ${t("live.retry.title")}`;
      const dl = document.createElement("dl");
      dl.className = "kv-list";
      const addKv = (k: string, v: string, cls = "") => {
        const dt = document.createElement("dt");
        dt.textContent = k;
        const dd = document.createElement("dd");
        dd.textContent = v;
        if (cls) dd.className = cls;
        dl.append(dt, dd);
      };
      addKv(t("live.retry.status"), `${String(parsed["httpStatus"] ?? 429)} · ${String(parsed["reason"] ?? "rate_limit")}`, "accent-amber");
      addKv(t("live.retry.received"), formatUtcTime(typeof parsed["receivedAt"] === "number" ? parsed["receivedAt"] : event.at));
      addKv(t("live.retry.retry_after"), `${Math.round(Number(parsed["retryAfterMs"] ?? parsed["waitMs"] ?? 0) / 1000)}s`);
      addKv(t("live.retry.earliest"), formatUtcTime(typeof parsed["notBeforeMs"] === "number" ? parsed["notBeforeMs"] : undefined), "accent-cyan");
      addKv(t("live.retry.cost"), t("live.retry.cost_pending"), "accent-amber");
      card.append(h4, dl);
      const checks = Array.isArray(parsed["preRetryChecks"]) ? parsed["preRetryChecks"] : [];
      if (checks.length) {
        const ch = document.createElement("strong");
        ch.textContent = t("live.retry.checks");
        const ul = document.createElement("ul");
        for (const c of checks) {
          const li = document.createElement("li");
          li.textContent = `• ${String(c)}`;
          ul.append(li);
        }
        card.append(ch, ul);
      }
      inspector.append(card);
      return;
    }

    if (event.type.startsWith("tool.") && parsed) {
      const card = document.createElement("div");
      card.className = "inspector-card";
      card.dataset["testid"] = "tool-three-stage-inspector";
      const stages: readonly [string, string][] = [
        [t("live.tool.raw"), String(parsed["rawSummary"] ?? parsed["toolName"] ?? event.type)],
        [t("live.tool.visible"), String(parsed["visibleSummary"] ?? parsed["summary"] ?? "—")],
        [t("live.tool.next_input"), String(parsed["nextModelInputRef"] ?? `turn ${(Number(parsed["turn"] ?? 0) || 1) + 1}`)],
      ];
      for (const [title, desc] of stages) {
        const box = document.createElement("div");
        box.className = "inspector-card";
        const strong = document.createElement("strong");
        strong.textContent = title;
        const p = document.createElement("p");
        p.className = "muted";
        p.textContent = desc;
        box.append(strong, p);
        card.append(box);
      }
      inspector.append(card);
      return;
    }

    if (event.type === "context.compaction_committed" && parsed) {
      const card = document.createElement("div");
      card.className = "inspector-card";
      card.dataset["testid"] = "compaction-inspector";
      const h4 = document.createElement("h4");
      h4.textContent = t("live.compaction.title");
      const p = document.createElement("p");
      p.className = "muted";
      p.textContent = `${String(parsed["beforeTokens"] ?? "?")} → ${String(parsed["afterTokens"] ?? "?")} tokens`;
      card.append(h4, p);
      if (typeof parsed["summaryPreview"] === "string") {
        const prev = document.createElement("pre");
        prev.textContent = parsed["summaryPreview"];
        card.append(prev);
      }
      inspector.append(card);
    }
  }

  function openRun(runId: string, selection?: HTMLButtonElement) {
    closeDetail();
    for (const item of reviews.querySelectorAll("button")) item.setAttribute("aria-pressed", String(item === selection));
    const controller = new AbortController();
    active = controller;
    const path = `${runsPath}/${encodeURIComponent(runId)}`;
    const timeline: TimelineEventHeader[] = [];
    const seenSeqs = new Set<number>();
    const bufferedOutOfOrder = new Map<number, TimelineEventHeader>();
    const plans = new Map<string, { readonly plan: ReviewPlan; readonly seq: number }>();
    let runSummary: ReviewSummaryResponse | undefined;
    if (reportLink && reportLink.runId !== runId) {
      reportLink = undefined;
      updateBrowserUrl();
    }
    let activeTab = reportLink ? "report" : "tasks";
    let reportBusy = false;
    let reportError = false;
    let reportData: Pick<ReviewSummaryResponse, "report" | "deliveries"> | undefined;
    let feedback: AdminFeedbackView | undefined;

    async function loadReport() {
      if (reportBusy || reportError || reportData) return;
      reportBusy = true;
      try {
        const result = await request(path + "/report", controller.signal);
        const data = await result.json() as Pick<ReviewSummaryResponse, "report" | "deliveries">;
        if (controller.signal.aborted) return;
        reportData = data;
        void request("/api/admin/feedback?runId=" + encodeURIComponent(runId), controller.signal)
          .then((response) => response.json() as Promise<AdminFeedbackView>).then((items) => {
            if (controller.signal.aborted) return;
            feedback = items;
            if (activeTab === "report") renderRunHeaderAndTab();
          }).catch(() => {});
      } catch { reportError = true; }
      finally {
        reportBusy = false;
        if (!controller.signal.aborted && activeTab === "report") renderRunHeaderAndTab();
      }
    }
    let followLive = true;
    let bodyVersion = 0;
    let selectedNode = "";
    let selectedPlan = "";
    let lastSeq = 0;
    let lastContiguousSeq = 0;
    let inputTargets: ReviewInputView["targets"] = [];
    let pendingSubmission: { signature: string; operationId: string; expectedLeaf: string } | undefined;
    let inputRefresh = 0;
    let skillMenu: ManualMenu | undefined;
    let menuKey: string | undefined;
    let revocation: { readonly nodeId: string; readonly operationId: string } | undefined;

    detail.hidden = false;
    detail.dataset["mobileStep"] = "tasks";
    mobileNav.hidden = false;
    runTabs.hidden = false;
    followToggle.textContent = t("live.pause_follow");
    status.textContent = t("live.loading");

    function updateMobileStep(step: "tasks" | "events" | "body") {
      detail.dataset["mobileStep"] = step;
      backTasksBtn.hidden = step === "tasks";
      backEventsBtn.hidden = step !== "body";
    }
    updateMobileStep("tasks");
    backTasksBtn.onclick = () => updateMobileStep("tasks");
    backEventsBtn.onclick = () => updateMobileStep("events");

    followToggle.onclick = () => {
      followLive = !followLive;
      followToggle.textContent = t(followLive ? "live.pause_follow" : "live.resume_follow");
      if (followLive) render();
    };
    eventFilter.onchange = () => render();

    // Only request audited bodies on explicit expansion. Never mirror entire
    // model responses (which may include tool inputs) into the replay list.
    const replayKeys: Record<string, readonly string[]> = {
      "review.routing": ["complexity", "reason", "risks", "highRisks", "sources", "incomplete", "fallbackReason"],
      "specialists.selected": ["selections", "decision", "plan"],
      "model.dispatched": ["purpose", "turn", "attempt", "requestedChain", "executedBinding", "executedProvider",
        "requestedModel", "reasoningEffort", "maxOutputTokens", "fallbackDepth", "fallbackFrom"],
      "model.fallback_selected": ["turn", "attempt", "previous", "modelRef", "reason"],
      "model.retry_scheduled": ["turn", "attempt", "httpStatus", "retryAfterMs", "notBeforeMs", "waitMs"],
      "model.response": ["modelRef", "executedModel", "finishReason", "outputContinuation", "usage"],
      "model.incomplete": ["requestId", "finishReason", "continuation"],
    };
    const replayRows = new Map<number, HTMLDetailsElement>();
    function renderReplay() {
      const box = el("div", { class: "stats-group", "data-testid": "model-replay" },
        el("h3", {}, t("live.routeEvents")), el("p", { class: "muted" }, t("live.routeHint")));
      for (const event of timeline) {
        if (!Object.hasOwn(replayKeys, event.type) || !event.bodyRef) continue;
        let row = replayRows.get(event.seq);
        if (!row) {
          const pre = el("pre", { class: "code-preview" });
          const detail = el("details", { class: "sub-panel", "data-event": event.type }, el("summary"), pre);
          detail.ontoggle = async () => {
            if (!detail.open) return;
            pre.textContent = t("live.loading");
            try {
              const result = await request(path + "/content/" + encodeURIComponent(event.bodyRef!), controller.signal);
              const data: unknown = await result.json();
              if (controller.signal.aborted || !object(data)) return;
              const fields = replayKeys[event.type]!;
              pre.textContent = JSON.stringify(Object.fromEntries(fields.map((key) => [key, data[key]])), null, 2);
            } catch (error) {
              if (!controller.signal.aborted) pre.textContent = t(errorStatus(error).status === 410 ? "live.scope_revoked" : "ops.failed");
            }
          };
          replayRows.set(event.seq, detail);
          row = detail;
        }
        row.querySelector("summary")!.textContent = [event.seq, event.nodeId, t("live." + event.type)].join(" · ");
        box.append(row);
      }
      runTabPanel.append(box);
    }

    function renderRunHeaderAndTab() {
      if (runSummary) {
        runHeader.hidden = false;
        runHeaderTitle.textContent = `${runSummary.repositoryId} · ${runSummary.targetId}`;
        const expText = runSummary.expiresAt ? ` · ${summarize("live.expires_at", { time: formatUtcDateTime(runSummary.expiresAt) })}` : "";
        runHeaderMeta.textContent = `${runSummary.workspaceUid} / ${runSummary.runId} · head ${(runSummary.headRevision ?? "").slice(0, 12)} · base ${(runSummary.baseRevision ?? "—").slice(0, 12)} · snapshot ${runSummary.resourceSnapshotId ?? "—"}${expText}`;
        runHeaderPill.textContent = t(`live.${runSummary.status}`);
        cancelBtn.hidden = runSummary.status !== "running" && runSummary.status !== "queued";
        if (runSummary.expired) {
          expiredBanner.textContent = t("live.expired_summary_banner");
          expiredBanner.hidden = false;
        }
      }
      for (const tabBtn of runTabs.querySelectorAll<HTMLButtonElement>("[data-run-tab]")) {
        tabBtn.setAttribute("aria-selected", String(tabBtn.dataset["runTab"] === activeTab));
      }
      const isTasks = activeTab === "tasks";
      detail.hidden = !isTasks;
      mobileNav.hidden = !isTasks;
      runTabPanel.hidden = isTasks;
      if (!isTasks && runSummary) {
        runTabPanel.replaceChildren();
        const pre = document.createElement("pre");
        pre.style.whiteSpace = "pre-wrap";
        pre.style.overflowWrap = "anywhere";
        if (activeTab === "models") {
          renderReplay();
          pre.textContent = JSON.stringify(runSummary.usage ?? {}, null, 2);
        }
        else if (activeTab === "snapshot") pre.textContent = JSON.stringify(runSummary.snapshot ?? {}, null, 2);
        else if (activeTab === "report") {
          if (!reportData) {
            pre.textContent = t(reportError ? "ops.failed" : "live.loading");
            if (!reportError) void loadReport();
          } else if (!reportData.report || reportLink && reportData.report.reportId !== reportLink.reportId) {
            pre.textContent = t(reportLink ? "ops.mismatch" : "ops.empty");
          } else {
            const report = reportData.report;
            const text = el("div", { class: "report-text", "data-testid": "full-report" }, report.summary);
            runTabPanel.append(el("h3", {}, t("ops.summary") + " · " + report.reportId), text,
              el("pre", { class: "code-preview" }, JSON.stringify(report.findings, null, 2)),
              el("details", {}, el("summary", {}, t("ops.receipts")),
                el("pre", { class: "code-preview" }, JSON.stringify(reportData.deliveries, null, 2))));
            if (feedback?.items.length) runTabPanel.append(el("h3", {}, t("ops.feedback")),
              ...feedback.items.map((item) => feedbackDetails(item, t)));
            return;
          }
        }
        else if (activeTab === "knowledge") pre.textContent = JSON.stringify(runSummary.knowledge ?? {}, null, 2);
        runTabPanel.append(pre);
      }
    }

    for (const tabBtn of runTabs.querySelectorAll<HTMLButtonElement>("[data-run-tab]")) {
      tabBtn.onclick = () => {
        activeTab = tabBtn.dataset["runTab"] ?? "tasks";
        renderRunHeaderAndTab();
      };
    }

    cancelBtn.onclick = () => {
      cancelBtn.disabled = true;
      void request(`${path}/cancel`, controller.signal, {}, "POST").then(() => void loadRunSummary()).finally(() => {
        cancelBtn.disabled = false;
      });
    };

    async function loadRunSummary() {
      try {
        const res = await request(path, controller.signal);
        const data = await res.json() as ReviewSummaryResponse;
        if (controller.signal.aborted) return;
        if (runSummary?.status !== data.status && reportData && !reportData.report) reportData = undefined;
        runSummary = data;
        renderRunHeaderAndTab();
      } catch {
        // non-fatal
      }
    }

    async function refreshInputMode() {
      const manual = inputKind.value === manualSkill;
      manualForm.hidden = manualForm.disabled = !manual;
      inputText.disabled = manual;
      inputText.closest("label")!.hidden = manual;
      const revoke = manual && revocation?.nodeId === inputNode.value;
      manualSelect.disabled = revoke;
      manualSelect.required = manual && !revoke;
      manualSelect.closest("label")!.hidden = revoke;
      inputButton.textContent = t(revoke ? "live.skill_revoke" : "live.input_send");
      const target = inputTargets.find(({ nodeId }) => nodeId === inputNode.value);
      if (!manual || !target) return;
      const query = new URLSearchParams({ nodeId: target.nodeId, planVersion: String(target.planVersion), expectedLeaf: target.leaf });
      const key = query.toString();
      if (menuKey === key) return;
      menuKey = key;
      skillMenu = undefined;
      password.value = "";
      manualSelect.replaceChildren();
      skillStatus.textContent = "";
      try {
        const response = await request(`${path}/skills?${key}`, controller.signal);
        const menu = await response.json() as ManualMenu;
        if (controller.signal.aborted || menuKey !== key) return;
        skillMenu = menu;
        manualSelect.replaceChildren(...menu.items.map(({ id, name, digest, requires }) =>
          new Option([name, digest.slice(-12), ...requires].join(" · "), id)));
      } catch {
        if (controller.signal.aborted || menuKey !== key) return;
        menuKey = undefined;
        skillStatus.textContent = t("live.skill_load_error");
      }
    }

    inputKind.onchange = inputNode.onchange = () => {
      revocation = undefined;
      password.value = "";
      void refreshInputMode();
    };

    async function refreshInputs() {
      const current = ++inputRefresh;
      try {
        const view = await (await request(`${path}/inputs`, controller.signal)).json() as ReviewInputView;
        if (controller.signal.aborted || current !== inputRefresh) return;
        inputTargets = view.targets.filter(({ open }) => open);
        const previousNode = inputNode.value;
        const previousKind = inputKind.value;
        inputNode.replaceChildren(...inputTargets.map(({ nodeId }) => new Option(nodeId, nodeId)));
        inputKind.replaceChildren(...view.allowed.map((kind) => new Option(t(`live.input_${kind}`), kind)));
        if (inputTargets.some(({ nodeId }) => nodeId === previousNode)) inputNode.value = previousNode;
        if (view.allowed.includes(previousKind)) inputKind.value = previousKind;
        inputForm.hidden = !view.allowed.length || !inputTargets.length;
        await refreshInputMode();
        if (controller.signal.aborted || current !== inputRefresh) return;
        const items = view.targets.flatMap(({ nodeId, entries, open }) => entries.map(({ actor, kind, state, operationId }) => {
          const item = document.createElement("li");
          item.textContent = `${nodeId} · ${actor} · ${t(`live.input_${kind}`)} · ${t(`live.input_${state}`)}`;
          if (open && kind === manualSkill && state !== "discarded" && view.allowed.includes(manualSkill)) {
            const revoke = document.createElement("button");
            revoke.type = "button";
            revoke.textContent = t("live.skill_revoke");
            revoke.onclick = () => {
              revocation = { nodeId, operationId };
              inputNode.value = nodeId;
              inputKind.value = manualSkill;
              void refreshInputMode();
              operator.focus();
            };
            item.append(" ", revoke);
          }
          return item;
        }));
        inputReceipts.replaceChildren(...items);
        inputReceipts.hidden = !items.length;
      } catch (error) {
        const { status: s } = errorStatus(error);
        if (!controller.signal.aborted && (s === 401 || s === 403)) showError(error);
      }
    }

    inputForm.onsubmit = (event) => {
      event.preventDefault();
      const target = inputTargets.find(({ nodeId }) => nodeId === inputNode.value);
      if (!target || inputButton.disabled) return;
      if (inputKind.value === manualSkill) {
        const menu = skillMenu;
        if (!menu || !operator.value || !password.value) return;
        const selected = new Set([...manualSelect.selectedOptions].map(({ value }) => value));
        const selections = menu.items.filter(({ id }) => selected.has(id)).map(({ id, digest }) => ({ id, digest, args: {} }));
        const revoke = revocation?.nodeId === target.nodeId ? revocation.operationId : undefined;
        if (!revoke && !selections.length) return;
        const scoped = { nodeId: target.nodeId, planVersion: target.planVersion, executionId: menu.executionId };
        const confirmation = { username: operator.value, password: password.value };
        password.value = "";
        const signature = JSON.stringify([scoped, target.leaf, selections]);
        if (pendingSubmission?.signature !== signature) pendingSubmission = { signature, expectedLeaf: target.leaf, operationId: newOperationId() };
        const command = revoke ? scoped : { ...scoped, selections, expectedLeaf: pendingSubmission.expectedLeaf, operationId: pendingSubmission.operationId };
        const endpoint = `${path}/skill-invocations${revoke ? `/${encodeURIComponent(revoke)}` : ""}`;
        inputButton.disabled = true;
        void request(endpoint, controller.signal, { command, confirmation }, revoke ? "DELETE" : "POST").then(() => {
          if (controller.signal.aborted) return;
          skillStatus.textContent = t(revoke ? "live.input_discarded" : "live.input_accepted");
          revocation = undefined;
          pendingSubmission = undefined;
        }).catch((error: unknown) => {
          if (controller.signal.aborted) return;
          const { status: s } = errorStatus(error);
          if (s === 409) pendingSubmission = undefined;
          skillStatus.textContent = t(s === 409 ? "live.input_stale" : "live.skill_confirmation_error");
        }).finally(() => {
          if (controller.signal.aborted) return;
          inputButton.disabled = false;
          void refreshInputs();
        });
        return;
      }
      if (!inputText.value.trim()) return;
      const data = { nodeId: target.nodeId, planVersion: target.planVersion, kind: inputKind.value, text: inputText.value };
      const signature = JSON.stringify(data);
      if (pendingSubmission?.signature !== signature) pendingSubmission = {
        signature, expectedLeaf: target.leaf,
        operationId: newOperationId(),
      };
      inputButton.disabled = true;
      void request(`${path}/inputs`, controller.signal, { ...data, operationId: pendingSubmission.operationId, expectedLeaf: pendingSubmission.expectedLeaf }).then(() => {
        if (controller.signal.aborted) return;
        if (inputText.value === data.text) inputText.value = "";
        pendingSubmission = undefined;
        inputStatus.textContent = t("live.input_accepted");
      }).catch((error: unknown) => {
        if (controller.signal.aborted) return;
        const { status: s } = errorStatus(error);
        if (s === 409) pendingSubmission = undefined;
        inputStatus.textContent = t(s === 409 ? "live.input_stale" : "live.input_error");
        if (s === 401 || s === 403 || s === 410) showError(error);
      }).finally(() => {
        if (controller.signal.aborted) return;
        inputButton.disabled = false;
        void refreshInputs();
      });
    };

    function selectNode(nodeId: string, advanceMobile = false) {
      selectedNode = nodeId;
      bodyVersion++;
      inspector.replaceChildren();
      body.textContent = "";
      render();
      if (advanceMobile) updateMobileStep("events");
    }

    function matchesFilter(eventType: string): boolean {
      const f = eventFilter.value;
      if (f === "all") return true;
      if (f === "model") return eventType.startsWith("model.") || eventType.startsWith("context.");
      if (f === "tool") return eventType.startsWith("tool.");
      if (f === "plan") return eventType.startsWith("plan.") || eventType.startsWith("node.") || eventType.startsWith("run.");
      return true;
    }

    function render() {
      renderRunHeaderAndTab();
      const orderedPlans = [...plans.entries()];
      const selectedIndex = orderedPlans.findIndex(([id]) => id === selectedPlan);
      const version = orderedPlans[selectedIndex]?.[1];
      const nextVersion = version ? orderedPlans[selectedIndex + 1]?.[1] : undefined;
      const visible = timeline.filter((event) =>
        (!version || selectedIndex === 0 || event.seq >= version.seq) && (!nextVersion || event.seq < nextVersion.seq),
      );
      planField.hidden = !plans.size;
      nodes.replaceChildren();
      shadowNodes.replaceChildren();
      button(nodes, t("live.all_nodes"), () => selectNode("", true), !selectedNode);
      const nodeStates = new Map<string, string>();
      const reusedFromByNode = new Map<string, number>();
      for (const event of visible) {
        if (event.reusedFrom) reusedFromByNode.set(event.nodeId, event.reusedFrom.planVersion);
        if (event.nodeState) nodeStates.set(event.nodeId, event.nodeState === "succeeded" ? "completed" : event.nodeState);
        else if (event.type === "node.accepted") nodeStates.set(event.nodeId, "result_recorded");
        else if (event.type === "model.retry_scheduled") nodeStates.set(event.nodeId, "retrying");
        else if (!nodeStates.has(event.nodeId) || (event.type === "model.dispatched" && nodeStates.get(event.nodeId) === "retrying")) {
          nodeStates.set(event.nodeId, "running");
        }
      }
      const outline = version?.plan.nodes ?? [...nodeStates.keys()].map((nodeId) => ({ nodeId, dependsOn: [], mode: "required" }));
      let hasShadow = false;
      for (const node of outline) {
        const dependencies = node.dependsOn.length ? ` ← ${node.dependsOn.join(", ")}` : "";
        const rawState = nodeStates.get(node.nodeId) ?? "waiting";
        const reusedVer = reusedFromByNode.get(node.nodeId);
        const stateText = reusedVer !== undefined
          ? `${t(`live.${rawState}`)} · ${summarize("live.reused_from", { version: reusedVer })}`
          : t(`live.${rawState}`);
        if (node.mode === "shadow") {
          hasShadow = true;
          button(shadowNodes, `${node.nodeId}${dependencies} (${t("live.shadow")} · ${stateText})`, () => selectNode(node.nodeId, true), selectedNode === node.nodeId);
          continue;
        }
        const row = document.createElement("li");
        if (node.dependsOn.length) row.style.paddingLeft = "14px";
        const item = document.createElement("button");
        item.type = "button";
        item.textContent = `${node.nodeId}${dependencies} (${stateText})`;
        item.setAttribute("aria-pressed", String(selectedNode === node.nodeId));
        item.onclick = () => selectNode(node.nodeId, true);
        row.append(item);
        if (reusedVer !== undefined && plans.has(String(reusedVer))) {
          const jump = document.createElement("button");
          jump.type = "button";
          jump.className = "link-btn";
          jump.dataset["jumpOrigin"] = `${node.nodeId}:v${reusedVer}`;
          jump.textContent = summarize("live.jump_origin", { version: reusedVer });
          jump.onclick = () => {
            selectedPlan = String(reusedVer);
            planSelect.value = selectedPlan;
            selectNode(node.nodeId, true);
          };
          row.append(jump);
        }
        nodes.append(row);
      }
      shadowWrap.hidden = !hasShadow;
      if (version) {
        const delegated = new Set(visible.filter(({ type }) => type === "delegation.started").map(({ nodeId }) => nodeId));
        for (const nodeId of delegated) {
          button(nodes, `${t("live.delegation")} · ${nodeId.slice(-12)}`, () => selectNode(nodeId, true), selectedNode === nodeId);
        }
      }
      events.replaceChildren();
      for (const event of visible) {
        if (selectedNode && selectedNode !== event.nodeId) continue;
        if (!matchesFilter(event.type)) continue;
        const ts = formatUtcTime(event.at);
        button(events, `${event.seq} · ${ts} · ${event.nodeId} · ${event.attemptId} · ${event.type}`, () => {
          const versionNum = ++bodyVersion;
          inspector.replaceChildren();
          body.textContent = event.bodyRef ? t("live.loading") : "";
          updateMobileStep("body");
          if (!event.bodyRef) return;
          void request(`${path}/content/${encodeURIComponent(event.bodyRef)}`, controller.signal).then((result) => result.text())
            .then((content) => {
              if (!controller.signal.aborted && versionNum === bodyVersion) {
                renderStructuredInspector(event, content);
                body.textContent = content;
              }
            })
            .catch((error: unknown) => {
              if (controller.signal.aborted || versionNum !== bodyVersion) return;
              const err = errorStatus(error);
              if (err.status === 410 && err.code === "CONTENT_SCOPE_REVOKED") {
                const notice = document.createElement("p");
                notice.className = "notice-amber";
                notice.dataset["testid"] = "scope-revoked-placeholder";
                notice.textContent = t("live.scope_revoked");
                inspector.replaceChildren(notice);
                body.textContent = "";
                return;
              }
              if (err.status === 410) {
                expiredBanner.textContent = t("live.expired_summary_banner");
                expiredBanner.hidden = false;
                body.textContent = t("status.expired");
                showError(error, { preserveRunOnExpired: true });
                return;
              }
              showError(error);
            });
        });
      }
    }

    rerenderActiveRun = render;
    planSelect.onchange = () => { selectedPlan = planSelect.value; selectNode(""); };

    async function ingestEvent(event: TimelineEventHeader): Promise<boolean> {
      if (seenSeqs.has(event.seq)) return false;
      if (lastContiguousSeq > 0 && event.seq > lastContiguousSeq + 1) {
        bufferedOutOfOrder.set(event.seq, event);
        gapBanner.textContent = summarize("live.gap_detected", { from: lastContiguousSeq + 1, to: event.seq - 1 });
        gapBanner.hidden = false;
        try {
          const backfillRes = await request(`${path}/timeline?afterSeq=${lastContiguousSeq}&limit=200`, controller.signal);
          const backfill = await backfillRes.json() as { readonly events: readonly TimelineEventHeader[] };
          for (const ev of backfill.events) {
            if (!seenSeqs.has(ev.seq)) bufferedOutOfOrder.set(ev.seq, ev);
          }
        } catch {
          // retry next cycle
        }
      } else {
        bufferedOutOfOrder.set(event.seq, event);
      }

      let added = false;
      const ordered = [...bufferedOutOfOrder.keys()].sort((a, b) => a - b);
      for (const seqNum of ordered) {
        if (lastContiguousSeq === 0 || seqNum === lastContiguousSeq + 1 || !gapBanner.hidden) {
          const ev = bufferedOutOfOrder.get(seqNum)!;
          bufferedOutOfOrder.delete(seqNum);
          if (seenSeqs.has(ev.seq)) continue;
          seenSeqs.add(ev.seq);
          if (ev.type === "plan.saved" && ev.bodyRef) {
            const plan = await (await request(`${path}/content/${encodeURIComponent(ev.bodyRef)}`, controller.signal)).json() as ReviewPlan;
            if (controller.signal.aborted) return false;
            const id = String(plan.planVersion);
            if (!plans.has(id)) {
              const previousLatest = [...plans.keys()].at(-1);
              plans.set(id, { plan, seq: ev.seq });
              planSelect.add(new Option(id, id));
              if (!selectedPlan || selectedPlan === previousLatest) selectedPlan = id;
              planSelect.value = selectedPlan;
            }
          }
          timeline.push(ev);
          timeline.sort((a, b) => a.seq - b.seq);
          lastContiguousSeq = Math.max(lastContiguousSeq, ev.seq);
          lastSeq = Math.max(lastSeq, ev.seq);
          added = true;
        }
      }
      if (bufferedOutOfOrder.size === 0) gapBanner.hidden = true;
      return added;
    }

    async function refresh() {
      try {
        const response = await request(`${path}/stream?afterSeq=${lastSeq}`, controller.signal);
        if (!response.body) throw Error("stream_body_missing");
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffered = "";
        try {
          for (;;) {
            const chunk = await reader.read();
            if (chunk.done || controller.signal.aborted) break;
            buffered += decoder.decode(chunk.value, { stream: true });
            const frames = buffered.split("\n\n");
            buffered = frames.pop() ?? "";
            let changed = false;
            for (const frame of frames) {
              const payload = frame.split("\n").find((line) => line.startsWith("data: "));
              if (!payload) continue;
              const decoded = JSON.parse(payload.slice(6)) as TimelineEventHeader | { readonly status: number; readonly code?: string };
              if ("status" in decoded) throw decoded;
              if (await ingestEvent(decoded)) changed = true;
            }
            if (changed) {
              if (followLive) render();
              void refreshInputs();
              void loadRunSummary();
            }
            status.textContent = "";
          }
        } finally {
          await reader.cancel().catch(() => {});
        }
        if (controller.signal.aborted) return;
        if (!lastSeq && followLive) render();
        status.textContent = "";
      } catch (error) {
        if (controller.signal.aborted) return;
        const err = errorStatus(error);
        if (err.status === 410) {
          expiredBanner.textContent = t("live.expired_summary_banner");
          expiredBanner.hidden = false;
          void loadRunSummary();
          showError(error, { preserveRunOnExpired: true });
          return;
        }
        showError(error);
      }
      if (!controller.signal.aborted) poll = window.setTimeout(() => void refresh(), REFRESH_MS);
    }

    void loadRunSummary();
    void refreshInputs();
    void refresh();
  }

  async function loadReviews(cursor?: string) {
    listing?.abort();
    const controller = new AbortController();
    listing = controller;
    const path = cursor ? `${runsPath}?cursor=${encodeURIComponent(cursor)}` : runsPath;
    try {
      const response = await request(path, controller.signal);
      const page = await response.json() as { readonly items: readonly ReviewItem[]; readonly next?: string };
      if (controller.signal.aborted) return;
      list.hidden = false;
      status.textContent = !page.items.length && !cursor ? t("live.empty") : "";
      next = page.next;
      more.hidden = !next;
      if (!cursor) {
        loadedRuns = [];
        runButtonMap.clear();
        reviews.replaceChildren();
      }
      for (const review of page.items) {
        loadedRuns.push(review);
        const rowBtn = button(reviews, `${review.repositoryId} · ${review.targetId} · ${t(`live.${review.status}`)}`, (item) => openRun(review.runId, item));
        runButtonMap.set(review.runId, rowBtn);
      }
      evalPanels.rerender();
    } catch (error) {
      if (!controller.signal.aborted) showError(error);
    }
  }

  async function loadSkillSuggestions() {
    const controller = new AbortController();
    suggestionAccess = controller;
    try {
      const response = await request(skillSuggestionsPath, controller.signal);
      const { items } = await response.json() as { readonly items: readonly SkillSuggestionSummary[] };
      if (controller.signal.aborted) return;
      skillSuggestions.replaceChildren();
      for (const item of items) {
        const row = document.createElement("li");
        const text = document.createElement("span");
        const exportButton = document.createElement("button");
        text.textContent = `${item.rationale} (${item.status})`;
        exportButton.type = "button";
        exportButton.textContent = t("skills.suggestion_export");
        exportButton.onclick = async () => {
          exportButton.disabled = true;
          try {
            const id = encodeURIComponent(item.suggestionId);
            const result = await request(`${skillSuggestionsPath}/${id}/diff`, controller.signal);
            const { diff } = await result.json() as { readonly diff: string };
            if (controller.signal.aborted) return;
            const url = URL.createObjectURL(new Blob([diff], { type: "text/plain; charset=utf-8" }));
            const download = document.createElement("a");
            download.href = url;
            download.download = `${id}.${item.kind === "draft" ? "md" : "diff"}`;
            download.click();
            window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
          } catch (error) {
            const { status: s } = errorStatus(error);
            if (!controller.signal.aborted) {
              if (s === 403 || s === 404 || s === 410) row.remove();
              skillSuggestionStatus.textContent = t("skills.suggestion_unavailable");
            }
          } finally {
            exportButton.disabled = false;
          }
        };
        row.append(text, " ", exportButton);
        skillSuggestions.append(row);
      }
    } catch {
      if (!controller.signal.aborted) skillSuggestions.replaceChildren();
    }
  }

  function loadWorkspaceData() {
    closeDetail();
    clearOperations();
    reviews.replaceChildren();
    list.hidden = true;
    status.textContent = t("live.loading");
    void loadReviews();
    void loadOperations();
    void loadSkillSuggestions();
    void pluginData?.load(workspace);
    void opsPanels.loadAll();
  }

  function selectWorkspace(nextWs: string) {
    if (!opsPanels.canDiscard()) {
      workspaceSelect.value = workspace;
      return;
    }
    workspace = nextWs;
    reportLink = undefined;
    if ([...workspaceSelect.options].some((o) => o.value === nextWs)) {
      workspaceSelect.value = nextWs;
    }
    updateBrowserUrl();
    loadWorkspaceData();
  }

  workspaceSelect.addEventListener("change", () => {
    selectWorkspace(workspaceSelect.value);
  });

  more.onclick = () => { if (next) void loadReviews(next); };
  window.addEventListener("pagehide", () => {
    listing?.abort();
    closeDetail();
    clearOperations();
    pluginData?.clear();
    opsPanels.clear();
  });

  // Bootstrap authenticated session & auto-load authorized workspace without requiring token input!
  void fetch("/api/admin/session", { credentials: "same-origin", cache: "no-store" })
    .then(async (res) => {
      if (res.status === 401) {
        window.location.assign(`/admin?locale=${encodeURIComponent(currentLocale)}`);
        return;
      }
      if (!res.ok) return;
      const session = await res.json() as AdminSessionView;
      if (!session.authenticated) {
        window.location.assign(`/admin?locale=${encodeURIComponent(currentLocale)}`);
        return;
      }
      if (session.principal) {
        currentUserBadge.textContent = `${session.principal.displayName}${session.role ? ` (${session.role})` : ""}`;
      }
      currentRole = session.role ?? "";
      const listWs = session.workspaces.length ? session.workspaces : ["default"];
      const urlWs = new URLSearchParams(window.location.search).get("workspace");
      const chosen = urlWs && listWs.includes(urlWs) ? urlWs
        : listWs.includes(workspace) ? workspace
          : listWs[0]!;
      workspaceSelect.replaceChildren(...listWs.map((ws) => new Option(ws, ws, false, ws === chosen)));
      workspace = chosen;
      const params = new URLSearchParams(window.location.search);
      const runId = params.get("run");
      const reportId = params.get("report");
      if (runId && reportId && (!urlWs || chosen === urlWs)) {
        reportLink = { runId, reportId };
        switchMainTab("live", false);
      }
      updateBrowserUrl();
      loadWorkspaceData();
      if (reportLink) openRun(reportLink.runId);
    })
    .catch(() => {
      loadWorkspaceData();
    });
}

mountDashboardApp();

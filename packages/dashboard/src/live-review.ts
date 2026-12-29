import type { AdminFeedbackView, AdminSessionView, SkillSuggestionSummary, WorkspaceOperationsView } from "@aicr/plugin-sdk/browser";
import type { TimelineEventHeader } from "@aicr/plugin-sdk/contracts/live";
import type { ReviewPlan } from "@aicr/plugin-sdk/contracts/routing";

import { mountBudgetReceipts } from "./budget-panel.js";
import { feedbackDetails } from "./analytics-panels.js";
import { action, el, object, table } from "./form-fields.js";
import { mountEvalPanels } from "./eval-panels.js";
import { mountOpsPanels } from "./ops-panels.js";
import { mountInventory } from "./inventory-panel.js";
import { mountHookChain } from "./hook-chain.js";
import { mountReviewDiagram } from "./review-diagram.js";
import { contextEvent, contextStrip, createLiveIndex, eventIcons, eventInspector, eventLabel, foldable, nodeActivity, nodeElapsed, stateOf } from "./live-timeline.js";

interface ReviewItem {
  readonly workspaceUid?: string;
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
  readonly compact?: boolean;
  readonly snapshot?: {
    readonly manifestId: string;
    readonly pins: readonly { readonly repository: string; readonly version: string }[];
    readonly assetCount: number;
    readonly gaps: readonly unknown[];
  } | null;
  readonly coverageFailure?: { readonly notice: string };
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
  readonly field?: string;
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

export const retryReplayKeys = ["turn", "attempt", "httpStatus", "reason", "code", "costStatus", "retryAfterMs", "notBeforeMs", "waitMs"];

export function retryDetails(data: Record<string, unknown>, t: (key: string) => string) {
  function label(group: string, value: unknown) {
    if (typeof value !== "string" || !/^[a-z][a-z0-9_]*$/u.test(value)) return "—";
    const key = "live.retry." + group + "." + value;
    const text = t(key);
    return text === key ? value : text;
  }
  const reason = data.reason ?? data.code;
  const status = data.httpStatus;
  // Older workers synthesized 503 for timeouts. Keep the original payload
  // in replay, without presenting that placeholder as a provider response.
  const legacyTimeout = !data.reason && data.code === "timeout" && status === 503;
  const http = !legacyTimeout && typeof status === "number" && Number.isInteger(status) && status >= 100 && status < 600
    ? "HTTP " + status : undefined;
  const wait = data.waitMs ?? data.retryAfterMs;
  return {
    http,
    reason: label("reason", reason === "rate_limited" ? "rate_limit" : reason),
    wait: typeof wait === "number" && Number.isFinite(wait) && wait >= 0 ? (wait / 1000) + "s" : "—",
    cost: data.costStatus === "not_charged" ? t("live.retry.cost_rejected")
      : data.costStatus === "pending" ? t("live.retry.cost_pending") : "—",
    checks: Array.isArray(data.preRetryChecks) ? data.preRetryChecks.map((check) => label("check", check)) : [],
  };
}

function mountDashboardApp() {
  const root = document.querySelector<HTMLElement>("#dashboard-root");
  if (!root) return;

  // Tables are produced by several independent panels. Attach cell labels
  // once per table so narrow layouts can reflow without duplicating data.
  const labelTables = (scope: Element) => {
    for (const grid of scope.querySelectorAll<HTMLTableElement>(".table-scroll table:not(.responsive)")) {
      const labels = [...grid.querySelectorAll("thead th")].map((heading) => heading.textContent);
      if (!labels.length) continue;
      for (const row of grid.querySelectorAll<HTMLTableRowElement>("tbody tr")) {
        [...row.cells].forEach((cell, index) => { cell.dataset.heading = labels[index] ?? ""; });
      }
      grid.classList.add("responsive");
    }
  };
  const tables = new MutationObserver((records) => {
    if (records.some((record) => [...record.addedNodes].some((node) =>
      node instanceof HTMLElement && (node.tagName === "TABLE" || node.querySelector("table"))))) labelTables(root);
  });
  tables.observe(root, { subtree: true, childList: true });
  labelTables(root);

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

  const menu = element<HTMLButtonElement>("#nav-toggle");
  const title = element("#page-title");
  const positions = new Map<string, number>();
  menu.onclick = () => {
    const expanded = menu.getAttribute("aria-expanded") !== "true";
    menu.setAttribute("aria-expanded", String(expanded));
    if (expanded) mainTabButtons.find((item) => item.getAttribute("aria-selected") === "true")?.focus();
  };
  element("#section-tabs").onkeydown = (event) => {
    if (event.key === "Escape") {
      menu.setAttribute("aria-expanded", "false");
      menu.focus();
    }
    const index = mainTabButtons.indexOf(document.activeElement as HTMLButtonElement);
    if (index < 0 || !["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const size = mainTabButtons.length;
    const i = event.key === "Home" ? 0 : event.key === "End" ? size - 1 :
      (index + (event.key === "ArrowRight" ? 1 : -1) + size) % size;
    mainTabButtons[i]?.focus();
  };
  element("#dashboard-refresh").onclick = () => {
    if (opsPanels.canDiscard()) loadWorkspaceData();
  };

  const status = element("#review-status");
  const live = element("#live");
  const rail = element<HTMLButtonElement>("#run-selector");
  const density = element<HTMLButtonElement>("#review-density");
  const narrow = matchMedia("(max-width:860px)");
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
  const agentFilter = element<HTMLSelectElement>("#review-agent-filter");
  const stateFilter = element<HTMLSelectElement>("#review-state-filter");
  const contextPanel = element("#review-context");
  const followToggle = element<HTMLButtonElement>("#review-follow-toggle");
  const events = element("#review-events");
  const eventSearch = element<HTMLInputElement>("#event-search");
  const before = element<HTMLButtonElement>("#event-before");
  const after = element<HTMLButtonElement>("#event-after");
  const latest = element<HTMLButtonElement>("#event-latest");
  const eventCount = element("#event-count");
  const dismiss = element<HTMLButtonElement>("#review-close-body");
  const inspector = element("#review-inspector");
  const body = element("#review-body");
  const inputForm = element<HTMLFormElement>("#review-input");
  const inputNode = element<HTMLSelectElement>("#review-input [name=node]");
  const inputKind = element<HTMLSelectElement>("#review-input [name=kind]");
  const inputText = element<HTMLTextAreaElement>("#review-input [name=text]");
  const inputButton = element<HTMLButtonElement>("#review-input button[type=submit]");
  const inputModal = element<HTMLDialogElement>("#review-input-modal");
  const openInput = element<HTMLButtonElement>("#review-input-open");
  element("#review-input-close").onclick = () => inputModal.close();
  const inputStatus = element("#review-input-status");
  const inputReceipts = element("#review-input-receipts");
  const manualForm = element<HTMLFieldSetElement>("#review-manual-skill");
  const skillPicker = element("#review-skill-picker");
  const skillSearch = element<HTMLInputElement>("#review-skill-search");
  const skillList = element("#review-skill-list");
  const selectedSkills = element("#review-skill-selected");
  const operator = element<HTMLInputElement>("#review-manual-skill [name=operator]");
  const password = element<HTMLInputElement>("#review-manual-skill [name=operator-password]");
  const skillStatus = element("#review-skill-status");
  const budget = document.querySelector<HTMLElement>("[data-workspace-operations]");
  const capacity = element("[data-model-capacity]");
  const retention = element("[data-testid=retention-summary]");
  const evaluationLists = document.querySelectorAll<HTMLElement>("[data-evaluation-kind]");
  const skillSamples = element("[data-skill-evaluation-samples]");
  const audits = element("[data-knowledge-audits]");
  const budgetCards = element("[data-budget-cards]");
  const budgetLinks = element("[data-budget-links]");
  const budgetSpace = element("[data-budget-space]");
  const kbSections = document.querySelectorAll<HTMLButtonElement>("[data-kb-section]");
  function switchKnowledge(section: string) {
    for (const item of kbSections) item.setAttribute("aria-pressed", String(item.dataset.kbSection === section));
    for (const node of document.querySelectorAll<HTMLElement>("[data-kb-view]")) node.hidden = node.dataset.kbView !== section;
  }
  for (const item of kbSections) item.onclick = () => switchKnowledge(item.dataset.kbSection!);
  const skillSuggestions = element("[data-skill-suggestions]");
  const skillSuggestionStatus = element("[data-skill-suggestion-status]");

  let workspace = workspaceSelect.value || document.body.dataset["selectedWorkspace"] || "default";
  const allWorkspaces = () => document.body.dataset["workspaceScope"] === "all";
  const scopeHint = element("#workspace-scope-hint");
  function describeScope() {
    scopeHint.hidden = !allWorkspaces() || ["overview", "projects", "live", "events", "analytics", "audit", "plugins"].includes(activeMainTab);
    if (!scopeHint.hidden) {
      scopeHint.replaceChildren(el("span", {}, t("projects.local") + " · " + workspace),
        action(t("projects.switch"), () => selectWorkspace(workspace)));
    }
  }
  let activeGeneration: string | null = document.body.dataset["activeGeneration"] || null;
  let baselineVersion = document.body.dataset["baselineVersion"] || "1.0.0";
  let activeMainTab = "overview";
  let currentRole = "";
  let reportLink: { runId: string; reportId: string } | undefined;
  let loadedRuns: ReviewItem[] = [];
  let selectedRun: string | undefined;
  let selectedHook: string | undefined;
  let selectedEvent: number | undefined;
  let latestSummary: ReviewSummaryResponse | undefined;
  let listPosition = 0;
  function updateRail() {
    rail.disabled = !selectedRun;
    rail.dataset["i18n"] = selectedRun && narrow.matches ? "live.back_runs" : "live.run_selector";
    rail.textContent = t(rail.dataset["i18n"]);
    rail.setAttribute("aria-expanded", String(!selectedRun || !(narrow.matches || live.classList.contains("runs-hidden"))));
  }
  narrow.onchange = updateRail;
  rail.onclick = () => {
    if (narrow.matches && selectedRun) {
      const row = runButtonMap.get(selectedRun);
      closeDetail();
      reportLink = undefined;
      updateBrowserUrl();
      window.scrollTo(0, listPosition);
      row?.focus({ preventScroll: true });
    } else live.classList.toggle("runs-hidden");
    updateRail();
  };
  density.onclick = () => {
    const comfortable = live.classList.toggle("comfort");
    density.dataset["i18n"] = comfortable ? "live.comfort" : "live.compact";
    density.textContent = t(density.dataset["i18n"]);
    density.setAttribute("aria-pressed", String(!comfortable));
  };
  element("#review-copy").onclick = () => {
    void navigator.clipboard?.writeText(body.textContent).then(() => { status.textContent = t("inventory.copied"); })
      .catch(() => { status.textContent = t("ops.failed"); });
  };
  const runButtonMap = new Map<string, HTMLButtonElement>();
  let next: string | undefined;
  let listing: AbortController | undefined;
  let active: AbortController | undefined;
  let resumeStream: (() => void) | undefined;
  let operations: AbortController | undefined;
  let suggestionAccess: AbortController | undefined;
  let rerenderActiveRun: (() => void) | undefined;
  let lastOperationsData: WorkspaceOperationsView | undefined;

  function renderGenerationBadge() {
    generationBadge.textContent = activeGeneration
      ? summarize("app.config_rev", { generation: activeGeneration })
      : summarize("app.config_baseline", { version: baselineVersion });
  }

  function updateBrowserUrl(push = false) {
    const params = new URLSearchParams();
    params.set("locale", currentLocale);
    if (workspace) params.set("workspace", workspace);
    if (allWorkspaces()) params.set("scope", "all");
    if (selectedRun && activeMainTab === "live") {
      params.set("run", selectedRun);
      if (selectedHook !== undefined) params.set("hook", selectedHook);
      else if (selectedEvent) params.set("event", String(selectedEvent));
    }
    if (reportLink && activeMainTab === "live") {
      params.set("run", reportLink.runId);
      params.set("report", reportLink.reportId);
    }
    if (activeMainTab === "plugins") params.set("inventory", inventory.kind());
    const nextUrl = `/admin?${params.toString()}#${activeMainTab}`;
    if (push) window.history.pushState(null, "", nextUrl);
    else window.history.replaceState(activeMainTab === "plugins" ? history.state : null, "", nextUrl);
  }

  function switchMainTab(tabId: string, updateHash = true, view?: "plugins" | "routes") {
    const valid = mainTabButtons.some((b) => b.dataset["mainTab"] === tabId);
    const target = valid ? tabId : "overview";
    if (target !== activeMainTab) positions.set(workspace + "/" + activeMainTab, window.scrollY);
    const changed = target !== activeMainTab;
    activeMainTab = target;
    describeScope();
    menu.setAttribute("aria-expanded", "false");
    title.textContent = t("nav." + target);
    title.dataset["i18n"] = "nav." + target;
    for (const btn of mainTabButtons) {
      btn.setAttribute("aria-selected", String(btn.dataset["mainTab"] === target));
    }
    for (const panel of mainTabPanels) {
      const activePanel = panel.dataset["tabPanel"] === target;
      panel.classList.toggle("active", activePanel);
      panel.hidden = !activePanel;
    }
    if (updateHash) updateBrowserUrl(changed);
    if (changed || !updateHash) {
      const y = positions.get(workspace + "/" + target) ?? 0;
      const heading = document.querySelector<HTMLElement>("#tab-" + target + " h2");
      if (heading) {
        heading.tabIndex = -1;
        heading.focus({ preventScroll: true });
      }
      window.scrollTo(0, y);
    }
    if (currentRole) {
      resumeStream?.();
      opsPanels.show(target);
      if (target === "plugins") inventory.show(view, "", !updateHash);
      else inventory.clear(false);
    }
  }

  for (const btn of mainTabButtons) {
    btn.addEventListener("click", () => {
      const id = btn.dataset["mainTab"];
      if (id) switchMainTab(id);
    });
  }

  const initialHash = window.location.hash.replace(/^#/u, "");
  window.history.scrollRestoration = "manual";

  // pushState can change both query and hash, in which case Chromium emits
  // popstate without hashchange. Only restore an authorized selector option.
  window.addEventListener("popstate", () => {
    const nextHash = window.location.hash.replace(/^#/u, "");
    const params = new URLSearchParams(location.search);
    const view = params.get("inventory");
    const scope = params.get("scope") === "all" ? "" : params.get("workspace");
    if (currentRole && scope !== null && scope !== workspaceSelect.value && !selectWorkspace(scope, false)) {
      updateBrowserUrl();
      return;
    }
    switchMainTab(nextHash, false, view === "routes" ? "routes" : "plugins");
    updateBrowserUrl();
  });

  async function request(path: string, signal: AbortSignal, data?: object, method = "POST", requestedWorkspace = workspace): Promise<Response> {
    const effectiveMethod = data ? method : "GET";
    const headers: Record<string, string> = {
      [workspaceHeader]: requestedWorkspace,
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
      let field: string | undefined;
      try {
        const parsed = await result.clone().json() as { readonly code?: string; readonly field?: string };
        if (typeof parsed.field === "string") field = parsed.field;
        code = parsed.code;
      } catch {
        // non-JSON error
      }
      throw (code ? { status: result.status, code, ...(field ? { field } : {}) } satisfies HttpStatusError : result.status);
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

  const receipts = mountBudgetReceipts({ request, t });
  const inventory = mountInventory({ request, t, summarize, getWorkspace: () => workspace });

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
    getRole: () => currentRole,
    getAudits: () => lastOperationsData?.audits ?? [],
    canWrite: () => !allWorkspaces() && (currentRole === "platform_admin" || currentRole === "workspace_admin"),
    isPlatformAdmin: () => currentRole === "platform_admin",
    navigate: switchMainTab,
    onSwitchWorkspace: (nextWs, openingTab) =>
      !!nextWs && ((nextWs === workspace && !allWorkspaces()) || selectWorkspace(nextWs, !openingTab)),
    onOpenRun: (runId, target) => {
      if (target && (target !== workspace || allWorkspaces()) && !selectWorkspace(target, activeMainTab === "live")) return;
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
    describeScope();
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
    inventory.refresh();
    for (const row of loadedRuns) {
      const item = runButtonMap.get(row.runId);
      if (item) renderRunButton(item, row);
    }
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
    if (!opsPanels.canDiscard()) return;
    logoutBtn.disabled = true;
    closeDetail();
    opsPanels.clear();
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
    switchKnowledge("health");
    receipts.clear();
    budgetCards.replaceChildren();
    budgetLinks.replaceChildren();
    budgetSpace.replaceChildren();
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
    const unlimitedKnowledge = data.knowledgeBudgetMode === "unlimited";
    if (data.knowledgeBudgetMode) {
      budget.append(el("br"), t(unlimitedKnowledge ? "budget.knowledgeUnlimited" : "budget.knowledgeShared"));
    }
    const amount = (value: number) => money.format(value / 1_000_000);
    receipts.setup(amount);
    const metric = (key: string, value: string) => el("div", { class: "kpi-card" },
      el("span", { class: "kpi-label" }, t("budget." + key)), el("strong", { class: "kpi-value" }, value));
    budgetCards.replaceChildren(metric("used", amount(data.budget.backgroundSettledMicros)),
      metric("reserved", amount(data.budget.backgroundReservedMicros)),
      metric("carried", amount(data.budget.carriedBackgroundReservedMicros)),
      metric("unsettled", String(data.budget.unknownCostCalls)));
    if (data.budget.availableForPurposeMicros) {
      budgetCards.append(el("div", { class: "sub-panel" }, el("strong", {}, t("budget.remaining")),
        ...Object.entries(data.budget.availableForPurposeMicros).map(([purpose, value]) =>
          el("p", { class: "muted" }, purpose + " · " + amount(value)))));
    }
    budgetLinks.replaceChildren(action(t("nav.models"), () => switchMainTab("models")),
      action(t("budget.inspect"), () => switchMainTab("events")));
    const disk = data.disk;
    const bytes = (n: number) => (n / 1024 ** 3).toLocaleString(currentLocale, { maximumFractionDigits: 2 }) + " GiB";
    budgetSpace.replaceChildren(el("p", {}, t("budget.space") + " · " +
      (disk ? [t("budget.inUse") + " " + bytes(disk.totalBytes - disk.availableBytes),
        t("budget.available") + " " + bytes(disk.availableBytes)].join(" · ") : t("models.unknown"))),
      el("p", { class: "muted" }, t("budget.cleanup")),
      el("p", {}, t("budget.estimate") + " · " + t("models.unknown")),
      el("span", { class: "muted" }, t("budget.instructions")), " ",
      action(t("budget.preview"), () => switchMainTab("plugins", true, "plugins")));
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
    // A single depot can have thousands of blocked units. Materialize one page only on expansion.
    function unitTable<T>(title: string, id: string, headers: string[], rows: readonly T[], cells: (row: T) => string[]) {
      const details = el("details", {}, el("summary", {}, title + " · " + rows.length));
      const panel = el("div");
      details.append(panel);
      let start = 0;
      const size = 50;
      function show() {
        panel.replaceChildren();
        if (!details.open) return;
        if (rows.length > size) {
          const previous = action(t("inventory.previous"), () => { start -= size; show(); });
          const next = action(t("inventory.next"), () => { start += size; show(); });
          previous.disabled = start === 0;
          next.disabled = start + size >= rows.length;
          panel.append(el("div", { class: "pill-row" }, previous,
            (start + 1) + "–" + Math.min(start + size, rows.length) + " / " + rows.length, next));
        }
        panel.append(table(headers, rows.slice(start, start + size).map(cells), id));
      }
      details.ontoggle = show;
      return details;
    }
    audits.replaceChildren(...(data.audits ?? []).map(({ unitCoverage: _coverage, verified, failures, ...audit }) => {
      const item = el("li", { class: "sub-panel" }, el("h3", {}, audit.repository),
        el("p", { class: "muted" }, [audit.trustedRef, audit.revision, audit.cycleId,
          audit.updatedAt && formatUtcDateTime(audit.updatedAt)].filter(Boolean).join(" · ")),
        el("p", {}, summarize("knowledge.audit_progress", { ...audit, revision: audit.revision.slice(0, 12) })));
      const counts = [
        ["pending", audit.pendingUnits], ["failed", audit.failedUnits],
        [unlimitedKnowledge ? "lastBudgetBlocks" : "budget", audit.blockedBudgetUnits],
        ["blocked", audit.blockedDeniedUnits], ["empty", audit.emptyUnits],
      ] as const;
      item.append(el("div", { class: "pill-row" }, ...counts.map(([key, total]) =>
        el("span", { class: "pill " + (total && ["failed", "blocked"].includes(key) ? "pill-amber" : "") },
          t("knowledge." + key) + " " + (total ?? "—")))));
      if (audit.nextDueAt) item.append(el("p", { class: "muted" }, t("knowledge.next") + " · " + formatUtcDateTime(audit.nextDueAt)));
      item.append(el("p", { class: "muted" }, t("knowledge.scope")));
      if (audit.blockedBudgetUnits) {
        // An earlier audit can still carry blocked_budget after the workspace switches ledgers.
        if (unlimitedKnowledge) item.append(el("p", {}, t("budget.knowledgeUnlimited")));
        else if (data.budget.availableForPurposeMicros?.maintenance === 0) item.append(el("p", {}, t("knowledge.waitingBudget")));
      }
      if (verified?.length) item.append(unitTable(t("knowledge.verified"), "audit-verified",
        [t("routes.col.path"), t("knowledge.facts"), "ID"], verified,
        row => [row.path, String(row.facts), row.unitId]));
      if (failures?.length) item.append(unitTable(t("knowledge.failures"), "audit-units",
        [t("routes.col.path"), t("ops.status"), t("ops.reason"), "ID"], failures,
        row => [row.path, row.state, row.reason, row.unitId]));
      item.append(action(t("events.queueFilter"), () => switchMainTab("events")),
        action(t("kb.versions"), () => switchKnowledge("versions")));
      return item;
    }));
    if (!audits.children.length) audits.append(el("li", { class: "muted" }, t("kb.unavailable")));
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
      opsPanels.renderProjects();
    } catch {
      if (!controller.signal.aborted) clearOperations();
    }
  }

  function closeDetail() {
    active?.abort();
    active = undefined;
    selectedRun = selectedHook = selectedEvent = latestSummary = undefined;
    live.classList.remove("has-run", "runs-hidden");
    updateRail();
    eventFilter.value = "all";
    eventFilter.querySelector("optgroup")?.remove();
    delete eventFilter.dataset["types"];
    delete agentFilter.dataset["labels"];
    delete stateFilter.dataset["labels"];
    agentFilter.replaceChildren();
    stateFilter.replaceChildren();
    contextPanel.replaceChildren();
    eventSearch.value = "";
    eventCount.textContent = "";
    events.onscroll = null;
    events.onwheel = null;
    runTabPanel.replaceChildren();
    runHeaderTitle.textContent = runHeaderMeta.textContent = status.textContent = "";
    resumeStream = undefined;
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
    inputModal.close();
    skillStatus.textContent = "";
    skillList.replaceChildren();
    selectedSkills.replaceChildren();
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
      closeDetail();
      listing?.abort();
      window.location.replace(`/admin?locale=${encodeURIComponent(currentLocale)}`);
      return;
    }
    if (codeNum === 403) {
      closeDetail();
      clearOperations();
      inventory.clear();
      list.hidden = true;
      reviews.replaceChildren();
    } else if (codeNum === 410 && !options.preserveRunOnExpired) {
      closeDetail();
    }
    status.textContent = codeNum === 410 ? t("status.expired") : codeNum === 403 ? t("status.denied") : t("live.load_error");
  }

  function renderStructuredInspector(event: TimelineEventHeader, rawText: string, nextSeq?: number) {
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
      const retry = retryDetails(parsed, t);
      addKv(t("live.retry.reason"), retry.reason, "accent-amber");
      if (retry.http) addKv(t("live.retry.status"), retry.http);
      addKv(t("live.retry.received"), formatUtcTime(typeof parsed["receivedAt"] === "number" ? parsed["receivedAt"] : event.at));
      addKv(t("live.retry.wait"), retry.wait);
      addKv(t("live.retry.earliest"), formatUtcTime(typeof parsed["notBeforeMs"] === "number" ? parsed["notBeforeMs"] : undefined), "accent-cyan");
      addKv(t("live.retry.cost"), retry.cost, parsed["costStatus"] === "pending" ? "accent-amber" : "");
      card.append(h4, dl);
      if (retry.checks.length) {
        const ch = document.createElement("strong");
        ch.textContent = t("live.retry.checks");
        const ul = document.createElement("ul");
        for (const c of retry.checks) {
          const li = document.createElement("li");
          li.textContent = c;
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
        [t("live.tool.raw"), String(parsed["rawSummary"] ?? parsed["toolName"] ?? parsed["name"] ?? event.type)],
        [t("live.tool.visible"), String(parsed["visibleSummary"] ?? parsed["summary"] ?? parsed["text"] ?? "—").slice(0, 400)],
        [t("live.tool.next_input"), String(parsed["nextModelInputRef"] ?? (nextSeq ? "#" + nextSeq : "—"))],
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
      p.textContent = `${String(parsed["tokensBefore"] ?? parsed["beforeTokens"] ?? "?")} → ${String(parsed["tokensAfter"] ?? parsed["afterTokens"] ?? "?")} tokens`;
      card.append(h4, p);
      if (typeof parsed["summaryPreview"] === "string") {
        const prev = document.createElement("pre");
        prev.textContent = parsed["summaryPreview"];
        card.append(prev);
      }
      inspector.append(card);
    }
  }

  function renderRunButton(item: HTMLButtonElement, review: ReviewItem) {
    item.title = [review.repositoryId, review.targetId, review.runId].join(" · ");
    item.dataset["run"] = review.runId;
    item.setAttribute("aria-pressed", String(review.runId === selectedRun));
    item.replaceChildren(el("span", { class: "run-label" },
      el("strong", {}, review.targetId), allWorkspaces() && review.workspaceUid
        ? review.workspaceUid + " · " + review.repositoryId : review.repositoryId),
      el("span", { class: "muted" }, t("live." + review.status)));
  }

  function openRun(runId: string, selection?: HTMLButtonElement, deepSeq?: number, hook?: string) {
    listPosition = window.scrollY;
    closeDetail();
    selectedRun = runId;
    selectedHook = hook;
    live.classList.add("has-run");
    updateRail();
    if (narrow.matches) window.scrollTo(0, 0);
    for (const item of reviews.querySelectorAll("button")) item.setAttribute("aria-pressed", String(item === selection));
    const controller = new AbortController();
    active = controller;
    const path = `${runsPath}/${encodeURIComponent(runId)}`;
    const timeline: TimelineEventHeader[] = [];
    const eventIndex = createLiveIndex();
    const unfolded = new Set<number>();
    const bufferedOutOfOrder = new Map<number, TimelineEventHeader>();
    const plans = new Map<string, { readonly plan: ReviewPlan; readonly seq: number }>();
    let runSummary: ReviewSummaryResponse | undefined;
    if (reportLink && reportLink.runId !== runId) {
      reportLink = undefined;
    }
    updateBrowserUrl();
    let activeTab = reportLink ? "report" : hook !== undefined ? "hooks" : "tasks";
    const chain = mountHookChain({ workspace, runId, path, request, t, focus: hook, onDenied: showError,
      select(id) { selectedHook = id; updateBrowserUrl(); } });
    const diagram = mountReviewDiagram({ request, t, getWorkspace: () => workspace }, runId, path + "/diagram");
    controller.signal.addEventListener("abort", diagram.stop, { once: true });
    controller.signal.addEventListener("abort", chain.stop, { once: true });
    function syncRunDetails() {
      const visible = activeMainTab === "live" && !document.hidden && !controller.signal.aborted;
      const stale = expired || Boolean(runSummary?.expired);
      chain.sync(activeTab === "hooks" && visible, stale);
      const id = reportData?.report?.reportId;
      diagram.sync(visible && !stale && activeTab === "report" && (!reportLink || reportLink.reportId === id) ? id : undefined);
    }
    let reportBusy = false;
    let reportError = false;
    let reportData: Pick<ReviewSummaryResponse, "report" | "deliveries" | "coverageFailure"> | undefined;
    let feedback: AdminFeedbackView | undefined;

    async function loadReport() {
      if (reportBusy || reportError || reportData) return;
      reportBusy = true;
      try {
        const result = await request(path + "/report", controller.signal);
        const data = await result.json() as Pick<ReviewSummaryResponse, "report" | "deliveries" | "coverageFailure">;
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
    let pausedAt = 0;
    let pageStart = 0;
    let anchorSeq: number | undefined;
    let anchorTop = 0;
    let layoutScroll = 0;
    const pageSize = 100;
    let pendingLink = deepSeq;
    let summaryRequest = 0;
    let inputTargets: ReviewInputView["targets"] = [];
    let pendingSubmission: { signature: string; operationId: string; expectedLeaf: string } | undefined;
    let inputRefresh = 0;
    let skillMenu: ManualMenu | undefined;
    let menuKey: string | undefined;
    let revocation: { readonly nodeId: string; readonly operationId: string } | undefined;

    detail.hidden = false;
    mobileNav.hidden = false;
    runTabs.hidden = false;
    status.textContent = t("live.loading");

    function updateMobileStep(step: "tasks" | "events" | "body") {
      detail.dataset["mobileStep"] = step;
      backTasksBtn.hidden = step === "tasks";
      backEventsBtn.hidden = step === "events";
    }
    function setFollow(enabled: boolean) {
      if (followLive && !enabled) pausedAt = lastSeq;
      followLive = enabled;
      followToggle.textContent = t(enabled ? "live.pause_follow" : "live.resume_follow");
      latest.hidden = enabled;
    }
    function closeBody() {
      const previous = selectedEvent;
      updateMobileStep("events");
      selectedEvent = undefined;
      bodyVersion++;
      inspector.replaceChildren();
      body.textContent = "";
      updateBrowserUrl();
      render();
      events.querySelector<HTMLButtonElement>('[data-seq="' + previous + '"]')?.focus();
    }
    updateMobileStep("events");
    setFollow(true);
    backTasksBtn.onclick = () => updateMobileStep("tasks");
    backEventsBtn.onclick = dismiss.onclick = closeBody;
    followToggle.onclick = () => {
      setFollow(!followLive);
      render();
    };
    latest.onclick = () => { setFollow(true); render(); };
    function changePage(offset: number) {
      setFollow(false);
      pageStart = Math.max(0, pageStart + offset);
      anchorSeq = undefined;
      anchorTop = 0;
      render();
      events.focus();
    }
    before.onclick = () => changePage(-pageSize);
    after.onclick = () => changePage(pageSize);
    agentFilter.onchange = stateFilter.onchange = eventFilter.onchange = eventSearch.oninput = () => {
      if (agentFilter.value) selectedNode = "";
      pageStart = anchorTop = 0;
      anchorSeq = undefined;
      render();
    };
    events.onwheel = (event) => { if (event.deltaY < 0) setFollow(false); };
    events.onscroll = () => {
      // Hiding a tab resets scrollTop in Chromium. Only actual scrolling
      // inside a visible, overflowing timeline should pause live follow.
      if (!events.clientHeight || events.scrollHeight <= events.clientHeight) return;
      if (events.scrollTop < layoutScroll - 1 && events.scrollTop + events.clientHeight < events.scrollHeight - 1) setFollow(false);
      layoutScroll = events.scrollTop;
      if (!followLive) anchorTop = layoutScroll;
    };

    // Only request audited bodies on explicit expansion. Never mirror entire
    // model responses (which may include tool inputs) into the replay list.
    const replayKeys: Record<string, readonly string[]> = {
      "review.routing": ["complexity", "reason", "risks", "highRisks", "sources", "incomplete", "fallbackReason"],
      "specialists.selected": ["selections", "decision", "plan"],
      "model.dispatched": ["purpose", "turn", "attempt", "requestedChain", "executedBinding", "executedProvider",
        "requestedModel", "reasoningEffort", "maxOutputTokens", "fallbackDepth", "fallbackFrom"],
      "model.fallback_selected": ["turn", "attempt", "previous", "modelRef", "reason"],
      "model.retry_scheduled": retryReplayKeys,
      "model.response": ["modelRef", "executedModel", "finishReason", "outputContinuation", "usage"],
      "model.incomplete": ["requestId", "finishReason", "continuation"],
    };
    let replayStart = 0;
    const replayRows = new Map<number, HTMLDetailsElement>();
    function renderReplay() {
      const box = el("div", { class: "stats-group", "data-testid": "model-replay" },
        el("h3", {}, t("live.routeEvents")), el("p", { class: "muted" }, t("live.routeHint")));
      const rows = timeline.filter((event) => Object.hasOwn(replayKeys, event.type) && event.bodyRef);
      if (rows.length > pageSize) {
        const previous = action(t("inventory.previous"), () => { replayStart -= pageSize; renderRunHeaderAndTab(); });
        const next = action(t("inventory.next"), () => { replayStart += pageSize; renderRunHeaderAndTab(); });
        previous.disabled = !replayStart;
        next.disabled = replayStart + pageSize >= rows.length;
        box.append(el("div", { class: "inline-form" }, previous, next,
          (replayStart + 1) + "–" + Math.min(replayStart + pageSize, rows.length) + " / " + rows.length));
      }
      const visible = rows.slice(replayStart, replayStart + pageSize);
      const keep = new Set(visible.map(({ seq }) => seq));
      for (const seq of replayRows.keys()) if (!keep.has(seq)) replayRows.delete(seq);
      for (const event of visible) {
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
        const end = runSummary.status === "running" || runSummary.status === "queued" ? Date.now() : runSummary.updatedAt;
        const tokens = runSummary.usage ? runSummary.usage.totalInputTokens + runSummary.usage.totalOutputTokens : undefined;
        runHeaderTitle.title = runHeaderTitle.textContent;
        element("#review-progress").textContent = [
          t(runSummary.status === "running" || runSummary.status === "queued" ? "live.live" : runSummary.compact ? "live.activity_summary" : "live.replay"),
          runSummary.headRevision?.slice(0, 12), summarize("live.elapsed", { seconds: Math.max(0, Math.round((end - runSummary.createdAt) / 1000)) }),
          tokens === undefined ? "" : String(tokens) + " tokens",
        ].filter(Boolean).join(" · ");
        runHeaderPill.textContent = t(`live.${runSummary.status}`);
        cancelBtn.hidden = !["platform_admin", "workspace_admin"].includes(currentRole) || runSummary.status !== "running" && runSummary.status !== "queued";
        if (runSummary.expired) {
          expiredBanner.textContent = t("live.expired_summary_banner");
          expiredBanner.hidden = false;
        }
      }
      if (runSummary?.compact && activeTab === "snapshot") activeTab = "tasks";
      for (const tabBtn of runTabs.querySelectorAll<HTMLButtonElement>("[data-run-tab]")) {
        tabBtn.hidden = Boolean(runSummary?.compact && tabBtn.dataset["runTab"] === "snapshot");
        tabBtn.setAttribute("aria-selected", String(tabBtn.dataset["runTab"] === activeTab));
      }
      const isTasks = activeTab === "tasks";
      detail.hidden = !isTasks;
      mobileNav.hidden = !isTasks;
      runTabPanel.hidden = isTasks;
      if (activeTab === "hooks") {
        if (!runTabPanel.contains(chain.root)) runTabPanel.replaceChildren(chain.root);
        syncRunDetails();
        return;
      }
      if (!isTasks && runSummary) {
        runTabPanel.replaceChildren();
        const pre = document.createElement("pre");
        pre.style.whiteSpace = "pre-wrap";
        pre.style.overflowWrap = "anywhere";
        if (activeTab === "models") {
          if (!runSummary.compact) renderReplay();
          pre.textContent = JSON.stringify(runSummary.usage ?? {}, null, 2);
        }
        else if (activeTab === "snapshot") pre.textContent = JSON.stringify(runSummary.snapshot ?? {}, null, 2);
        else if (activeTab === "report") {
          if (!reportData) {
            pre.textContent = t(reportError ? "ops.failed" : "live.loading");
            if (!reportError) void loadReport();
          } else if (!reportData.report || reportLink && reportData.report.reportId !== reportLink.reportId) {
            if (reportLink) pre.textContent = t("ops.mismatch");
            else if (runSummary.status === "failed") {
              pre.dataset["testid"] = "failed-report";
              pre.textContent = [t("live.report_failed"), (reportData.coverageFailure ?? runSummary.coverageFailure)?.notice]
                .filter(Boolean).join("\n");
            } else pre.textContent = t("ops.empty");
          } else {
            const report = reportData.report;
            const text = el("div", { class: "report-text", "data-testid": "full-report" }, report.summary);
            runTabPanel.append(el("h3", {}, t("ops.summary") + " · " + report.reportId), text,
              diagram.root,
              el("pre", { class: "code-preview" }, JSON.stringify(report.findings, null, 2)),
              el("details", {}, el("summary", {}, t("ops.receipts")),
                el("pre", { class: "code-preview" }, JSON.stringify(reportData.deliveries, null, 2))));
            syncRunDetails();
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
        if (activeTab !== "report") reportLink = undefined;
        selectedHook = activeTab === "hooks" ? selectedHook ?? "" : undefined;
        updateBrowserUrl();
        syncRunDetails();
        renderRunHeaderAndTab();
        if (activeTab === "tasks") {
          events.scrollTop = followLive ? events.scrollHeight : anchorTop;
          layoutScroll = events.scrollTop;
        }
      };
    }

    cancelBtn.onclick = () => {
      cancelBtn.disabled = true;
      void request(`${path}/cancel`, controller.signal, {}, "POST").then(() => void loadRunSummary()).finally(() => {
        cancelBtn.disabled = false;
      });
    };

    async function loadRunSummary() {
      const version = ++summaryRequest;
      try {
        const res = await request(path, controller.signal);
        const data = await res.json() as ReviewSummaryResponse;
        if (controller.signal.aborted || data.runId !== runId || data.workspaceUid !== workspace ||
          (runSummary && (data.updatedAt < runSummary.updatedAt || data.updatedAt === runSummary.updatedAt && version < summaryRequest))) return;
        latestSummary = data;
        const index = loadedRuns.findIndex((run) => run.runId === runId);
        if (index >= 0) loadedRuns[index] = data;
        const item = runButtonMap.get(runId);
        if (item) renderRunButton(item, data);
        const changed = runSummary?.status !== data.status;
        if (changed && reportData && !reportData.report) reportData = undefined;
        runSummary = data;
        // A terminal summary may arrive after the final SSE frame. Unpaired
        // calls then lack a result even if there is no further event to render.
        if (changed && followLive && lastSeq > 0 && !["running", "queued"].includes(data.status)) render();
        else renderRunHeaderAndTab();
      } catch (error) {
        if (!controller.signal.aborted && [401, 403].includes(errorStatus(error).status)) showError(error);
      }
    }

    const selected = new Set<string>();
    function updateSelected() {
      const items = skillMenu?.items ?? [];
      selectedSkills.replaceChildren(el("span", { class: "muted" }, t("live.selected") + " " + selected.size));
      for (const skill of items) if (selected.has(skill.id)) {
        selectedSkills.append(action(skill.name + " ×", () => {
          selected.delete(skill.id);
          renderChoices();
          skillSearch.focus();
        }));
      }
    }
    function renderChoices() {
      updateSelected();
      const items = skillMenu?.items ?? [];
      const query = skillSearch.value.trim().toLowerCase();
      const focused = skillList.contains(document.activeElement) ? (document.activeElement as HTMLInputElement).value : undefined;
      const choices = items.filter(({ name, id, digest, requires }) =>
        !query || [name, id, digest, ...requires].some((term) => term.toLowerCase().includes(query)));
      const checks = choices.map(({ name, id, digest, requires }) => {
        const check = el("input", { type: "checkbox", name: "skills", value: id });
        check.checked = selected.has(id);
        check.onchange = () => {
          if (check.checked) selected.add(id);
          else selected.delete(id);
          updateSelected();
        };
        const label = el("label", {}, check, el("strong", {}, name), el("code", { title: digest }, digest.slice(-12)));
        if (requires.length) label.append(el("small", { class: "muted" }, t("live.requires") + " · " + requires.join(", ")));
        return label;
      });
      skillList.replaceChildren(...(checks.length ? checks : [el("span", { class: "muted" }, t("live.no_skills"))]));
      if (focused) [...skillList.querySelectorAll("input")].find((entry) => entry.value === focused)?.focus({ preventScroll: true });
    }
    openInput.onclick = () => {
      if (inputTargets.some(({ nodeId }) => nodeId === selectedNode)) inputNode.value = selectedNode;
      revocation = undefined;
      inputStatus.textContent = skillStatus.textContent = "";
      inputModal.showModal();
      void refreshInputMode();
    };
    inputModal.onclose = () => {
      operator.value = password.value = "";
      revocation = undefined;
      menuKey = undefined;
    };
    skillSearch.oninput = renderChoices;
    skillSearch.onkeydown = (event) => { if (event.key === "Enter") event.preventDefault(); };

    async function refreshInputMode() {
      const manual = inputKind.value === manualSkill;
      manualForm.hidden = manualForm.disabled = !manual;
      inputText.disabled = manual;
      inputText.closest("label")!.hidden = manual;
      const revoke = manual && revocation?.nodeId === inputNode.value;
      skillPicker.hidden = revoke;
      inputButton.textContent = t(revoke ? "live.skill_revoke" : "live.input_send");
      const target = inputTargets.find(({ nodeId }) => nodeId === inputNode.value);
      if (!manual || !target || !inputModal.open) return;
      const query = new URLSearchParams({ nodeId: target.nodeId, planVersion: String(target.planVersion), expectedLeaf: target.leaf });
      const key = query.toString();
      if (menuKey === key) return;
      menuKey = key;
      skillMenu = undefined;
      password.value = "";
      skillSearch.value = "";
      selected.clear();
      selectedSkills.replaceChildren();
      skillList.replaceChildren();
      skillStatus.textContent = t("live.loading");
      try {
        const response = await request(`${path}/skills?${key}`, controller.signal);
        const menu = await response.json() as ManualMenu;
        if (controller.signal.aborted || menuKey !== key) return;
        skillMenu = menu;
        skillStatus.textContent = "";
        renderChoices();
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
        if (inputForm.hidden) inputModal.close();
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
              inputModal.showModal();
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
        const selections = menu.items.filter(({ id }) => selected.has(id)).map(({ id, digest }) => ({ id, digest, args: {} }));
        const revoke = revocation?.nodeId === target.nodeId ? revocation.operationId : undefined;
        if (!revoke && !selections.length) {
          skillStatus.textContent = t("live.pick_skill");
          skillSearch.focus();
          return;
        }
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
          inputModal.close();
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
        inputModal.close();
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
      agentFilter.value = "";
      selectedEvent = undefined;
      pageStart = anchorTop = 0;
      anchorSeq = undefined;
      updateBrowserUrl();
      bodyVersion++;
      inspector.replaceChildren();
      body.textContent = "";
      render();
      if (advanceMobile) updateMobileStep("events");
    }

    function jump(seq: number) {
      pendingLink = seq;
      eventFilter.value = "all";
      stateFilter.value = agentFilter.value = eventSearch.value = "";
      selectedNode = "";
      anchorTop = 0;
      render();
    }

    function state(event: TimelineEventHeader) {
      const ended = runSummary && !["running", "queued"].includes(runSummary.status);
      return stateOf(event, eventIndex.get(event), Boolean(ended));
    }

    function matchesFilter(event: TimelineEventHeader): boolean {
      const eventType = event.type;
      const term = eventSearch.value.trim().toLowerCase();
      if (term) {
        const { title, text } = eventLabel(event, eventIndex.get(event), t);
        if (![String(event.seq), event.type, event.nodeId, event.attemptId, text, title].some((v) => v.toLowerCase().includes(term))) return false;
      }
      if (stateFilter.value && stateFilter.value !== state(event)) return false;
      if (eventFilter.value === "failure") return state(event) === "failed";
      const f = eventFilter.value;
      if (f === "all") return true;
      if (f === "context") return contextEvent(event);
      if (f === "model") return eventType.startsWith("model.") || eventType.startsWith("context.");
      if (f === "tool") return eventType.startsWith("tool.");
      if (f === "plan") return eventType.startsWith("plan.") || eventType.startsWith("node.") || eventType.startsWith("run.");
      return f === eventType;
    }

    let refreshElapsed: number | undefined;
    function stopElapsed() {
      if (refreshElapsed !== undefined) window.clearInterval(refreshElapsed);
      refreshElapsed = undefined;
    }
    controller.signal.addEventListener("abort", stopElapsed, { once: true });

    function render() {
      stopElapsed();
      renderRunHeaderAndTab();
      const orderedPlans = [...plans.entries()];
      if (pendingLink && lastSeq >= pendingLink) {
        const seq = pendingLink;
        selectedPlan = orderedPlans.findLast(([, entry]) => entry.seq <= seq)?.[0] ?? selectedPlan;
        planSelect.value = selectedPlan;
      }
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
      const activity = nodeActivity(visible);
      const shadowActivity = nodeActivity(visible, true);
      const ticking: (() => void)[] = [];
      function showTime(item: HTMLButtonElement, id: string, shadow = false) {
        const span = el("span", { class: "node-elapsed", title: t("live.elapsed_node") });
        const timing = (shadow ? shadowActivity : activity).get(id);
        const live = !nextVersion && !expired && runSummary?.status === "running";
        const update = () => { span.textContent = nodeElapsed(timing, live ? Date.now() : undefined); };
        update();
        if (live && timing?.start !== undefined && timing.end === undefined) ticking.push(update);
        item.classList.add("timed-node");
        item.replaceChildren(el("span", {}, item.textContent ?? ""), span);
      }
      const nodeStates = new Map<string, string>();
      const shadowStates = new Map<string, string>();
      const reusedFromByNode = new Map<string, number>();
      for (const event of visible) {
        if (event.attemptId?.startsWith("shadow-")) {
          shadowStates.set(event.nodeId, event.type === "specialist.shadow_completed" ? "completed"
            : event.type === "specialist.shadow_unavailable" ? "failed" : "running");
          continue;
        }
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
        const rawState = (node.mode === "shadow" ? shadowStates.get(node.nodeId) : undefined) ?? nodeStates.get(node.nodeId) ?? "waiting";
        const reusedVer = reusedFromByNode.get(node.nodeId);
        const stateText = reusedVer !== undefined
          ? `${t(`live.${rawState}`)} · ${summarize("live.reused_from", { version: reusedVer })}`
          : t(`live.${rawState}`);
        if (node.mode === "shadow") {
          hasShadow = true;
          const item = button(shadowNodes, `${node.nodeId}${dependencies} (${t("live.shadow")} · ${stateText})`, () => selectNode(node.nodeId, true), selectedNode === node.nodeId);
          showTime(item, node.nodeId, shadowActivity.has(node.nodeId));
          continue;
        }
        const row = document.createElement("li");
        if (node.dependsOn.length) row.style.paddingLeft = "14px";
        const item = document.createElement("button");
        item.type = "button";
        item.textContent = `${node.nodeId} (${stateText})`;
        showTime(item, node.nodeId);
        if (dependencies) item.append(el("small", { class: "node-dependencies" }, dependencies));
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
          const item = button(nodes, `${t("live.delegation")} · ${nodeId.slice(-12)}`, () => selectNode(nodeId, true), selectedNode === nodeId);
          showTime(item, nodeId);
        }
      }
      if (ticking.length) refreshElapsed = window.setInterval(() => ticking.forEach(update => update()), 1000);
      const agents = new Map(version?.plan.nodes.map(({ nodeId, roleId }) => [nodeId, roleId]));
      const agent = (event: TimelineEventHeader) => agents.get(event.nodeId) || event.nodeId;
      const roles = [...new Set(visible.map(agent))];
      function filters(select: HTMLSelectElement, label: string, values: string[], prefix: string) {
        const chosen = select.value;
        select.setAttribute("aria-label", label);
        if (select.dataset["labels"] === JSON.stringify([currentLocale, values])) return;
        select.dataset["labels"] = JSON.stringify([currentLocale, values]);
        select.replaceChildren(new Option(label, ""), ...values.map((key) => new Option(prefix ? t(prefix + key) : key, key)));
        if (values.includes(chosen)) select.value = chosen;
      }
      filters(agentFilter, t("live.agents"), roles, "");
      filters(stateFilter, t("live.states"), Object.keys(eventIcons), "live.");
      eventFilter.setAttribute("aria-label", t("live.filter_all"));
      const types = [...new Set(visible.map((ev) => ev.type))].sort();
      if (eventFilter.dataset["types"] !== JSON.stringify(types)) {
        const chosen = eventFilter.value;
        eventFilter.dataset["types"] = JSON.stringify(types);
        eventFilter.querySelector("optgroup")?.remove();
        const group = el("optgroup", { label: t("live.events") });
        group.append(...types.map((type) => new Option(type, type)));
        eventFilter.append(group);
        eventFilter.value = types.includes(chosen) || !chosen.includes(".") ? chosen : "all";
      }
      eventSearch.placeholder = t("live.search");
      eventSearch.setAttribute("aria-label", t("live.search"));
      followToggle.textContent = t(followLive ? "live.pause_follow" : "live.resume_follow");
      const inScope = (event: TimelineEventHeader) => (!selectedNode || selectedNode === event.nodeId) && (!agentFilter.value || agent(event) === agentFilter.value);
      const filtered = visible.filter((event) => inScope(event) && matchesFilter(event));
      if (pendingLink && lastSeq >= pendingLink) {
        setFollow(false);
        pageStart = Math.max(0, filtered.findIndex((ev) => ev.seq === pendingLink));
        anchorSeq = undefined;
      }
      if (followLive) pageStart = Math.max(0, filtered.length - pageSize);
      else if (anchorSeq !== undefined) {
        const index = filtered.findIndex((entry) => entry.seq === anchorSeq);
        if (index >= 0) pageStart = index;
      }
      const page = filtered.slice(pageStart, pageStart + pageSize);
      contextPanel.replaceChildren();
      const upTo = page.at(-1)?.seq;
      const lastRequest = upTo && visible.findLast((event) => event.seq <= upTo && event.type === "model.request" && event.summary && inScope(event));
      if (lastRequest) {
        const strip = contextStrip(lastRequest, eventIndex.get(lastRequest), t);
        strip.prepend(action("#" + lastRequest.seq + " · " + lastRequest.nodeId, () => jump(lastRequest.seq)));
        contextPanel.append(strip);
      }
      anchorSeq = page[0]?.seq;
      before.hidden = pageStart === 0;
      after.hidden = pageStart + page.length >= filtered.length;
      eventCount.textContent = page.length ? summarize("live.range", {
        from: page[0]!.seq, to: page.at(-1)!.seq, count: filtered.length,
      }) : t("live.empty_filtered");
      latest.textContent = t("live.latest");
      const focus = events.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset["seq"] : undefined;
      events.replaceChildren();
      let groupEnd = 0;
      let target = events;
      for (const [i, event] of page.entries()) {
        if (i >= groupEnd) {
          target = events;
          if (foldable(event) && !event.summary?.failed) {
            groupEnd = i + 1;
            while (page[groupEnd]?.type === event.type && page[groupEnd]?.nodeId === event.nodeId &&
              page[groupEnd]?.attemptId === event.attemptId && !page[groupEnd]?.summary?.failed &&
              page[groupEnd]?.seq === event.seq + groupEnd - i) groupEnd++;
            if (groupEnd - i > 2) {
              const fold = el("details", {}, el("summary", {}, event.nodeId + " · " + event.type + " × " + (groupEnd - i)));
              fold.open = unfolded.has(event.seq) || page.slice(i, groupEnd).some(({ seq }) => seq === pendingLink || seq === selectedEvent);
              fold.ontoggle = () => {
                if (fold.isConnected) {
                  if (fold.open) unfolded.add(event.seq);
                  else unfolded.delete(event.seq);
                }
              };
              target = el("ul");
              fold.append(target);
              events.append(el("li", {}, fold));
            }
          }
        }
        const ts = formatUtcTime(event.at);
        const related = eventIndex.get(event);
        const { title, text } = eventLabel(event, related, t);
        const statusKey = state(event);
        const statusLabel = t("live." + statusKey);
        const label = [...new Set([event.seq, ts, event.nodeId, event.attemptId, event.type, title, statusLabel, text])].filter(Boolean).join(" · ");
        const row = button(target, "", () => {
          selectedEvent = event.seq;
          setFollow(false);
          updateBrowserUrl();
          for (const btn of events.querySelectorAll("button")) btn.setAttribute("aria-pressed", String(btn === row));
          const versionNum = ++bodyVersion;
          inspector.replaceChildren(eventInspector(event, related, t, jump));
          body.textContent = event.bodyRef ? t("live.loading") : "";
          updateMobileStep("body");
          dismiss.focus();
          if (!event.bodyRef) {
            body.textContent = label;
            return;
          }
          void request(`${path}/content/${encodeURIComponent(event.bodyRef)}`, controller.signal).then((result) => result.text())
            .then((content) => {
              if (!controller.signal.aborted && versionNum === bodyVersion) {
                renderStructuredInspector(event, content, related?.nextInput?.seq);
                body.textContent = content;
              }
            })
            .catch((error: unknown) => {
              if (controller.signal.aborted || versionNum !== bodyVersion) return;
              const err = errorStatus(error);
              if (err.status === 404 && event.digest) {
                body.textContent = label;
                return;
              }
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
        }, selectedEvent === event.seq);
        row.title = label;
        row.dataset["seq"] = String(event.seq);
        row.dataset["error"] = String(statusKey === "failed");
        row.dataset["state"] = statusKey;
        row.setAttribute("aria-label", label);
        row.replaceChildren(el("span", { class: "live-seq" }, String(event.seq)), el("time", {}, ts),
          el("span", { class: "accent-cyan" }, event.nodeId), el("span", { class: "live-title" }, title),
          el("span", { class: "live-state" }, eventIcons[statusKey] + " " + statusLabel));
        if (text || event.summary?.tool) row.append(el("span", { class: "live-meta" },
          [event.summary?.tool ? event.type : "", text].filter(Boolean).join(" · ")));
        if (event.seq === pendingLink) {
          pendingLink = undefined;
          row.click();
        }
      }
      events.scrollTop = followLive ? events.scrollHeight : anchorTop;
      layoutScroll = events.scrollTop;
      if (focus) events.querySelector<HTMLButtonElement>('[data-seq="' + focus + '"]')?.focus({ preventScroll: true });
    }

    rerenderActiveRun = () => {
      render();
      if (skillMenu) renderChoices();
      if (activeTab === "hooks") chain.render();
    };
    planSelect.onchange = () => { selectedPlan = planSelect.value; selectNode(""); };

    function enqueue(event: TimelineEventHeader) {
      if (event.runId !== runId || !Number.isSafeInteger(event.seq) || event.seq <= lastSeq) return;
      bufferedOutOfOrder.set(event.seq, event);
    }

    async function drain(signal: AbortSignal) {
      const initial = lastSeq;
      // A reported gap is never an acknowledgement. Resume only after a
      // contiguous prefix has reached the UI, including plan hydration.
      while (bufferedOutOfOrder.size && !signal.aborted) {
        if (!bufferedOutOfOrder.has(lastSeq + 1)) {
          let first = Infinity;
          for (const seq of bufferedOutOfOrder.keys()) first = Math.min(first, seq);
          gapBanner.textContent = summarize("live.gap_detected", { from: lastSeq + 1, to: first - 1 });
          gapBanner.hidden = false;
          const result = await request(`${path}/timeline?afterSeq=${lastSeq}&limit=500`, signal);
          const page = await result.json() as { readonly events: readonly TimelineEventHeader[] };
          if (signal.aborted) return false;
          for (const item of page.events) enqueue(item);
          if (!bufferedOutOfOrder.has(lastSeq + 1)) break;
        }
        const ev = bufferedOutOfOrder.get(lastSeq + 1)!;
        if (ev.type === "plan.saved" && ev.bodyRef) {
          const plan = await (await request(`${path}/content/${encodeURIComponent(ev.bodyRef)}`, signal)).json() as ReviewPlan;
          if (signal.aborted) break;
          const id = String(plan.planVersion);
          if (!plans.has(id)) {
            const previousLatest = [...plans.keys()].at(-1);
            plans.set(id, { plan, seq: ev.seq });
            planSelect.add(new Option(id, id));
            if (!selectedPlan || followLive && selectedPlan === previousLatest) selectedPlan = id;
            planSelect.value = selectedPlan;
          }
        }
        timeline.push(ev);
        eventIndex.add(ev);
        bufferedOutOfOrder.delete(ev.seq);
        lastSeq = ev.seq;
      }
      if (signal.aborted) return false;
      gapBanner.hidden = bufferedOutOfOrder.size === 0;
      return initial !== lastSeq;
    }

    let scheduled: number | undefined;
    function onEvents() {
      if (scheduled !== undefined) return;
      scheduled = window.setTimeout(() => {
        scheduled = undefined;
        if (controller.signal.aborted) return;
        if (followLive || pendingLink) render();
        else latest.textContent = t("live.latest") + " · " + summarize("live.new_events", { count: lastSeq - pausedAt });
        void refreshInputs();
        void loadRunSummary();
      }, 80);
    }

    // Stop reading the stream while the page is hidden. The position lives
    // with the selected run so returning resumes from the contiguous prefix.
    let stream: AbortController | undefined;
    let poll: number | undefined;
    let expired = false;
    function stopStream() {
      clearTimeout(poll);
      stream?.abort();
      stream = undefined;
    }
    function syncStream() {
      syncRunDetails();
      if (document.hidden || activeMainTab !== "live" || controller.signal.aborted || expired) {
        stopStream();
      } else if (!stream) {
        stream = new AbortController();
        void refresh(stream.signal);
      }
    }

    async function refresh(signal: AbortSignal) {
      const initial = lastSeq;
      try {
        const response = await request(`${path}/stream?afterSeq=${lastSeq}`, signal);
        if (!response.body) throw Error("stream_body_missing");
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffered = "";
        try {
          for (;;) {
            const chunk = await reader.read();
            if (chunk.done || signal.aborted) break;
            buffered += decoder.decode(chunk.value, { stream: true });
            const frames = buffered.split("\n\n");
            buffered = frames.pop() ?? "";
            for (const frame of frames) {
              const payload = frame.split("\n").find((line) => line.startsWith("data: "));
              if (!payload) continue;
              const decoded = JSON.parse(payload.slice(6)) as TimelineEventHeader | { readonly status: number; readonly code?: string };
              if ("status" in decoded) throw decoded;
              enqueue(decoded);
            }
            if (await drain(signal)) onEvents();
            if (signal.aborted) return;
            status.textContent = "";
          }
        } finally {
          await reader.cancel().catch(() => {});
        }
        if (signal.aborted) return;
        if (!lastSeq && followLive) render();
        if (bufferedOutOfOrder.size && await drain(signal)) onEvents();
        status.textContent = "";
      } catch (error) {
        if (signal.aborted) return;
        const err = errorStatus(error);
        if (err.status === 410) {
          expired = true;
          syncRunDetails();
          expiredBanner.textContent = t("live.expired_summary_banner");
          expiredBanner.hidden = false;
          void loadRunSummary();
          showError(error, { preserveRunOnExpired: true });
          return;
        }
        // A failed gap fill can follow a valid prefix in the same frame.
        // Render the prefix even if the next stream has no additional data.
        if (initial !== lastSeq && err.status !== 401 && err.status !== 403) onEvents();
        showError(error);
      }
      if (!signal.aborted) poll = window.setTimeout(() => void refresh(signal), REFRESH_MS);
    }

    if (activeTab === "hooks") renderRunHeaderAndTab();
    void loadRunSummary();
    void refreshInputs();
    resumeStream = syncStream;
    document.addEventListener("visibilitychange", syncStream, { signal: controller.signal });
    controller.signal.addEventListener("abort", stopStream, { once: true });
    syncStream();
  }

  async function loadReviews(cursor?: string) {
    listing?.abort();
    const controller = new AbortController();
    listing = controller;
    const path = allWorkspaces()
      ? "/api/admin/workspaces?view=runs" + (cursor ? "&cursor=" + encodeURIComponent(cursor) : "")
      : cursor ? `${runsPath}?cursor=${encodeURIComponent(cursor)}` : runsPath;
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
        if (runButtonMap.has(review.runId)) continue;
        const record = latestSummary?.runId === review.runId ? latestSummary : review;
        loadedRuns.push(record);
        const rowBtn = button(reviews, "", (item) => {
          if (allWorkspaces()) {
            if (review.workspaceUid && selectWorkspace(review.workspaceUid)) openRun(review.runId);
          } else openRun(review.runId, item);
        });
        renderRunButton(rowBtn, record);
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
    describeScope();
    closeDetail();
    clearOperations();
    reviews.replaceChildren();
    loadedRuns = [];
    runButtonMap.clear();
    list.hidden = true;
    status.textContent = t("live.loading");
    void loadReviews();
    void loadOperations();
    void loadSkillSuggestions();
    inventory.clear();
    if (activeMainTab === "plugins") inventory.show();
    void opsPanels.loadAll();
  }

  function selectWorkspace(nextWs: string, push = true) {
    if (![...workspaceSelect.options].some((option) => option.value === nextWs) || !opsPanels.canDiscard()) {
      workspaceSelect.value = allWorkspaces() ? "" : workspace;
      return false;
    }
    closeDetail();
    document.body.dataset["workspaceScope"] = nextWs ? "workspace" : "all";
    if (nextWs) workspace = nextWs;
    reportLink = undefined;
    positions.clear();
    window.scrollTo(0, 0);
    workspaceSelect.value = nextWs;
    if (push) updateBrowserUrl(true);
    loadWorkspaceData();
    return true;
  }

  workspaceSelect.addEventListener("change", () => {
    selectWorkspace(workspaceSelect.value);
  });

  more.onclick = () => { if (next) void loadReviews(next); };
  window.addEventListener("pagehide", () => {
    tables.disconnect();
    listing?.abort();
    closeDetail();
    clearOperations();
    inventory.clear();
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
      const all = new URLSearchParams(location.search).get("scope") === "all" && !new URLSearchParams(location.search).has("run");
      const option = new Option(t("inventory.all"), "", false, all);
      option.dataset["i18n"] = "inventory.all";
      document.body.dataset["workspaceScope"] = all ? "all" : "workspace";
      workspaceSelect.replaceChildren(...listWs.map((ws) => new Option(ws, ws, false, !all && ws === chosen)), option);
      workspace = chosen;
      const params = new URLSearchParams(window.location.search);
      const runId = params.get("run");
      const reportId = params.get("report");
      if (runId && (!urlWs || chosen === urlWs)) {
        if (reportId) reportLink = { runId, reportId };
        switchMainTab("live", false);
      }
      updateBrowserUrl();
      loadWorkspaceData();
      if (runId && (!urlWs || chosen === urlWs)) openRun(runId, undefined, Number(params.get("event")) || undefined,
        reportId ? undefined : params.get("hook") ?? undefined);
    })
    .catch(() => {
      loadWorkspaceData();
    });
}

if (typeof document !== "undefined") mountDashboardApp();

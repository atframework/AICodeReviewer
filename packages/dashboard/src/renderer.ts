/**
 * Pure browser-safe Dashboard & Login Renderer (`@aicr/dashboard/browser`).
 * Strictly imports ONLY `@aicr/plugin-sdk/browser` and local dictionaries — ZERO `node:*` imports!
 */
import {
  formatLocalizedMessage,
  PluginDataAction,
  type AdminContributionView,
  type AdminMountedRouteView,
  type AdminSessionView,
  type AdminTemplateView,
  type LocaleCode,
} from "@aicr/plugin-sdk/browser";

import { ADMIN_CSS } from "./admin-styles.js";
import { DASHBOARD_LOCALES } from "./locales.js";

export interface DashboardRenderState {
  readonly locale: LocaleCode;
  readonly activeGeneration: string | null;
  readonly configBaselineVersion?: string;
  readonly session?: AdminSessionView;
  readonly selectedWorkspace?: string;
  readonly plugins: readonly AdminContributionView[];
  readonly mountedRoutes?: readonly AdminMountedRouteView[];
  readonly templates: readonly AdminTemplateView[];
  readonly budget: { readonly formal: string; readonly limit: string; readonly settled: string; readonly reserved: string };
  readonly retention: { readonly pending: number; readonly verified: number; readonly days: number };
  readonly loadWorkspaceOperations?: boolean;
  readonly managePluginData?: boolean;
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

const SHARED_CSS = `
    *, *::before, *::after { box-sizing: border-box; }
    html, body { max-width: 100%; }
    body { margin: 0; font-family: "Segoe UI", "Microsoft YaHei", "Noto Sans CJK SC", system-ui, -apple-system, sans-serif; background: #0b1220; color: #edf4fc; line-height: 1.5; }
    button, input, select, textarea { font: inherit; color: inherit; background: #0b1220; border: 1px solid #293c55; border-radius: 6px; padding: 6px 10px; max-width: 100%; }
    button { cursor: pointer; }
    button:disabled { opacity: 0.55; cursor: not-allowed; }
    :focus-visible { outline: 2px solid #7dd3fc; outline-offset: 2px; }
    [hidden] { display: none !important; }
    a { color: #7dd3fc; text-decoration: none; }
`;

/**
 * Unauthenticated Login Gate HTML (`GET /` and `GET /admin` when no valid session exists).
 * SECURITY INVARIANT: Emits ZERO plugin IDs, ZERO mounted routes, ZERO template names,
 * ZERO workspace names, ZERO config generations, and ZERO runtime metrics!
 */
export function renderLoginHtml(state: { readonly locale: LocaleCode }): string {
  const dict = DASHBOARD_LOCALES[state.locale] ?? DASHBOARD_LOCALES.en;
  const fallback = DASHBOARD_LOCALES.en;
  const t = (key: string) => escapeHtml(formatLocalizedMessage(dict, fallback, key));
  const loginKeys = [
    "login.title",
    "login.subtitle",
    "login.username",
    "login.password",
    "login.submit",
    "login.submitting",
    "login.error.invalid",
    "login.error.throttled",
    "login.error.unavailable",
    "login.error.network",
  ];
  const pickLogin = (d: typeof dict) => Object.fromEntries(loginKeys.map((k) => [k, d[k] ?? fallback[k] ?? k]));
  const loginLocales = escapeHtml(JSON.stringify({
    "zh-CN": pickLogin(DASHBOARD_LOCALES["zh-CN"]),
    en: pickLogin(DASHBOARD_LOCALES.en),
  }));

  return `<!doctype html>
<html lang="${escapeHtml(state.locale)}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <link rel="icon" type="image/svg+xml" href="/favicon.svg" />
  <title>${t("login.title")}</title>
  <style>${SHARED_CSS}
    body { min-height: 100vh; display: grid; place-items: center; padding: 16px; }
    #login-view { width: 100%; max-width: 420px; background: #111d31; border: 1px solid #293c55; border-radius: 12px; padding: 24px; display: grid; gap: 16px; }
    .login-top { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
    .login-top h1 { margin: 0; font-size: clamp(1rem, 4.5vw, 1.25rem); }
    .login-sub { margin: 0; color: #a5b8cf; font-size: 0.92rem; }
    #login-form { display: grid; gap: 12px; }
    #login-form label { display: grid; gap: 5px; font-size: 0.9rem; color: #a5b8cf; }
    #login-form button[type=submit] { background: #14344a; border-color: #7dd3fc; color: #edf4fc; font-weight: 600; padding: 9px 14px; }
    #login-error { margin: 0; padding: 9px 12px; border-radius: 6px; background: #331922; border: 1px solid #f87171; color: #fecaca; font-size: 0.88rem; }
    .lang-switch { font-size: 0.88rem; display: flex; gap: 8px; align-items: center; }
  </style>
</head>
<body>
  <main id="login-view" data-testid="login-view" data-locales="${loginLocales}">
    <div class="login-top">
      <h1 data-testid="login-title" data-i18n="login.title">${t("login.title")}</h1>
      <div class="lang-switch" data-testid="lang-switch">
        <a href="/admin?locale=zh-CN" data-testid="lang-zh" data-switch-locale="zh-CN">中文</a>
        <span>|</span>
        <a href="/admin?locale=en" data-testid="lang-en" data-switch-locale="en">English</a>
      </div>
    </div>
    <p class="login-sub" data-i18n="login.subtitle">${t("login.subtitle")}</p>
    <p id="login-error" data-testid="login-error" role="alert" hidden></p>
    <form id="login-form" method="post" autocomplete="on">
      <label>
        <span data-i18n="login.username">${t("login.username")}</span>
        <input name="username" type="text" autocomplete="username" maxlength="128" required />
      </label>
      <label>
        <span data-i18n="login.password">${t("login.password")}</span>
        <input name="password" type="password" autocomplete="current-password" maxlength="1024" required />
      </label>
      <button type="submit" data-testid="login-submit" data-i18n="login.submit">${t("login.submit")}</button>
    </form>
  </main>
  <script type="module" src="/assets/login.js"></script>
</body>
</html>`;
}

const MAIN_TABS = [
  { id: "overview", labelKey: "nav.overview" },
  { id: "projects", labelKey: "nav.projects" },
  { id: "live", labelKey: "nav.live" },
  { id: "events", labelKey: "nav.events" },
  { id: "models", labelKey: "nav.models" },
  { id: "analytics", labelKey: "nav.analytics" },
  { id: "plugins", labelKey: "nav.plugins" },
  { id: "skills", labelKey: "nav.skills" },
  { id: "knowledge", labelKey: "nav.knowledge" },
  { id: "config", labelKey: "nav.config" },
  { id: "templates", labelKey: "nav.templates" },
  { id: "budget", labelKey: "nav.budget" },
  { id: "audit", labelKey: "nav.audit" },
] as const;

/**
 * Render the authenticated bilingual Admin Console HTML driven strictly by
 * `@aicr/plugin-sdk/browser` types and locale packs.
 */
export function renderDashboardHtml(state: DashboardRenderState): string {
  const dict = DASHBOARD_LOCALES[state.locale] ?? DASHBOARD_LOCALES.en;
  const fallback = DASHBOARD_LOCALES.en;
  const t = (key: string, args?: Readonly<Record<string, string | number | boolean>>) =>
    escapeHtml(formatLocalizedMessage(dict, fallback, key, args));

  const baselineVersion = state.configBaselineVersion ?? "1.0.0";
  const generationLabel = state.activeGeneration
    ? t("app.config_rev", { generation: state.activeGeneration })
    : t("app.config_baseline");

  const workspaces = state.session?.workspaces?.length ? state.session.workspaces : [state.selectedWorkspace ?? "default"];
  const selectedWorkspace = state.selectedWorkspace && workspaces.includes(state.selectedWorkspace)
    ? state.selectedWorkspace
    : (workspaces[0] ?? "default");
  const workspaceOptions = workspaces
    .map((ws) => `<option value="${escapeHtml(ws)}"${ws === selectedWorkspace ? " selected" : ""}>${escapeHtml(ws)}</option>`)
    .join("");

  const userDisplay = state.session?.principal
    ? `${state.session.principal.displayName}${state.session.role ? ` (${state.session.role})` : ""}`
    : "";

  const templateRows = state.templates
    .map(
      (tpl) =>
        `<tr data-template="${escapeHtml(tpl.owner)}/${escapeHtml(tpl.name)}"><td>${escapeHtml(tpl.owner)}</td><td>${escapeHtml(tpl.name)}</td><td>${escapeHtml(tpl.locales.join(", "))}</td><td><span class="pill ${tpl.parityOk ? "pill-teal" : "pill-danger"}">${tpl.parityOk ? "OK" : "MISMATCH"}</span></td></tr>`,
    )
    .join("");

  const groups = [
    ["app.monitor", ["overview", "projects", "live", "events"]],
    ["app.review", ["models", "analytics", "skills", "knowledge"]],
    ["app.platform", ["plugins", "config", "templates", "budget", "audit"]],
  ] as const;
  const tabButtonsHtml = groups.map(([key, ids]) => {
    const buttons = ids.map((id) => {
      const { labelKey } = MAIN_TABS.find((tab) => tab.id === id)!;
      return `<button type="button" role="tab" class="main-tab-btn" data-main-tab="${id}" data-testid="tab-btn-${id}" aria-controls="tab-${id}" aria-selected="${id === "overview"}" data-i18n="${labelKey}">${t(labelKey)}</button>`;
    });
    return `<div class="tab-group"><span class="group-label" data-i18n="${key}">${t(key)}</span>${buttons.join("")}</div>`;
  }).join("");

  const allLocales = escapeHtml(JSON.stringify({
    "zh-CN": DASHBOARD_LOCALES["zh-CN"],
    en: DASHBOARD_LOCALES.en,
  }));
  const currentMessages = escapeHtml(JSON.stringify(dict));

  return `<!doctype html>
<html lang="${escapeHtml(state.locale)}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <link rel="icon" type="image/svg+xml" href="/favicon.svg" />
  <title>${t("app.title")}</title>
  <style>${SHARED_CSS}
    header.topbar { padding: 12px 18px; border-bottom: 1px solid #293c55; display: flex; flex-wrap: wrap; gap: 10px 14px; align-items: center; justify-content: space-between; background: #0d1627; position: sticky; top: 0; z-index: 20; }
    .topbar-brand { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 10px; min-width: 0; max-width: 100%; }
    .topbar-brand h1 { margin: 0; font-size: clamp(1rem, 3.8vw, 1.15rem); font-weight: 700; overflow-wrap: anywhere; }
    .topbar-controls { display: flex; flex-wrap: wrap; gap: 8px 10px; align-items: center; min-width: 0; }
    .inline-control { display: inline-flex; align-items: center; gap: 6px; color: #a5b8cf; font-size: 0.88rem; max-width: 100%; }
    #global-workspace-select { max-width: 240px; }
    .lang-switch { display: inline-flex; gap: 6px; align-items: center; font-size: 0.88rem; }
    .tab-nav { background: #0f192c; border-bottom: 1px solid #293c55; padding: 8px 18px; display: flex; flex-wrap: wrap; gap: 6px; }
    .main-tab-btn { background: transparent; border: 1px solid transparent; color: #a5b8cf; padding: 6px 11px; font-size: 0.9rem; border-radius: 6px; }
    .main-tab-btn:hover { background: #14253d; color: #edf4fc; }
    .main-tab-btn[aria-selected="true"] { border-color: #7dd3fc; background: #14344a; color: #7dd3fc; font-weight: 600; }
    main.shell-main { width: 100%; margin: 0 auto; padding: clamp(10px, 1.1vw, 32px); display: grid; grid-template-columns: minmax(0, 1fr); gap: 16px; min-width: 0; }
    .tab-panel { display: none; min-width: 0; }
    .tab-panel.active { display: grid; gap: 16px; min-width: 0; }
    section.panel-card { background: #111d31; border: 1px solid #293c55; border-radius: 9px; padding: 16px; min-width: 0; overflow: hidden; }
    section.panel-card h2 { margin: 0 0 12px; font-size: 1.1rem; }
    .card-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 12px; }
    .plugin-card { background: #101a2b; border: 1px solid #293c55; border-radius: 8px; padding: 12px; word-break: break-word; min-width: 0; }
    .plugin-card h3 { margin: 0 0 6px; font-size: 0.95rem; }
    #plugins [data-plugin-instances] { overflow-wrap: anywhere; }
    table { width: 100%; border-collapse: collapse; font-size: 0.88rem; }
    th, td { padding: 7px 8px; border-bottom: 1px solid #20324b; text-align: left; vertical-align: top; }
    th { color: #a5b8cf; font-weight: 500; font-size: 0.83rem; }
    code { background: #101a2b; padding: 2px 6px; border-radius: 4px; font-size: 0.85em; }
    .table-scroll { overflow: auto; max-width: 100%; min-width: 0; -webkit-overflow-scrolling: touch; }
    @media (min-width: 861px) {
      .table-scroll:has(tbody tr:nth-child(16)) { max-height: max(26rem, 72dvh); }
      .table-scroll thead th { position: sticky; top: 0; background: #152338; z-index: 1; }
      .table-scroll tbody tr:hover { background: #14273e; }
      .table-scroll :is(td,th) { overflow-wrap: anywhere; }
      .table-scroll :is(td,th):first-child { min-width: 7rem; }
      .table-scroll :is(td,th):last-child { min-width: 5rem; }
      #global-workspace-select { max-width: min(32vw, 32rem); }
    }
    .table-scroll table { min-width: 520px; width: 100%; }
    .code-preview { white-space: pre-wrap; overflow-wrap: anywhere; max-height: 22rem; overflow: auto; background: #0b1220; padding: 10px; border-radius: 6px; border: 1px solid #20324b; font-size: 0.84rem; margin: 0; }
    .clean-list { margin: 8px 0; padding: 0; list-style: none; display: grid; gap: 6px; }
    .btn-row { display: flex; flex-wrap: wrap; gap: 8px; margin: 10px 0; }
    .pill-row { display: flex; flex-wrap: wrap; gap: 8px; margin: 8px 0; }
    .stack-label { display: grid; gap: 6px; color: #a5b8cf; font-size: 0.9rem; }
    .inline-form { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin: 8px 0; }
    #live button { text-align: left; overflow-wrap: anywhere; }
    #live [aria-pressed="true"], .sub-tabs [aria-selected="true"] { border-color: #7dd3fc; background: #14344a; color: #7dd3fc; }
    #live ul { display: grid; gap: 6px; margin: 8px 0; padding: 0; list-style: none; }
    #live li button { width: 100%; background: #101a2b; }
    .run-header { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 10px; padding: 12px; margin: 10px 0; background: #101a2b; border: 1px solid #293c55; border-radius: 8px; }
    .sub-tabs { display: flex; flex-wrap: wrap; gap: 6px; border-bottom: 1px solid #293c55; padding-bottom: 8px; margin: 10px 0; }
    .sub-tabs button { background: transparent; border-color: transparent; color: #a5b8cf; padding: 6px 10px; }
    .review-columns { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1.35fr) minmax(0, 1.65fr); gap: 12px; }
    .review-columns section { min-width: 0; background: #101a2b; border: 1px solid #293c55; border-radius: 8px; padding: 12px; }
    .panel-bar { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 8px; margin-bottom: 10px; }
    .panel-bar h3 { margin: 0; font-size: 1rem; }
    .inspector-card { background: #111d31; border: 1px solid #293c55; border-radius: 7px; padding: 10px; margin-bottom: 8px; min-width: 0; }
    .inspector-card h4 { margin: 0 0 6px; font-size: 0.95rem; color: #edf4fc; }
    .kv-list { display: grid; grid-template-columns: auto 1fr; gap: 4px 12px; margin: 6px 0; font-size: 0.9rem; }
    .kv-list dt { color: #a5b8cf; }
    .kv-list dd { margin: 0; text-align: right; font-weight: 500; overflow-wrap: anywhere; }
    .pill { display: inline-block; padding: 2px 8px; border-radius: 7px; background: #152842; border: 1px solid #293c55; font-size: 0.8rem; font-weight: 600; white-space: nowrap; }
    .pill-cyan { color: #7dd3fc; }
    .pill-teal { color: #61e4bd; }
    .pill-amber { color: #ffd187; }
    .pill-purple { color: #c2b3ff; }
    .pill-danger { color: #fecaca; border-color: #f87171; background: #331922; }
    .accent-cyan { color: #7dd3fc; }
    .accent-teal { color: #61e4bd; }
    .accent-amber { color: #ffd187; }
    .accent-purple { color: #c2b3ff; }
    .muted { color: #a5b8cf; font-size: 0.88rem; margin: 4px 0; overflow-wrap: anywhere; }
    .notice-amber { background: #152842; border-left: 3px solid #ffd187; color: #ffd187; padding: 8px 10px; border-radius: 6px; font-size: 0.88rem; overflow-wrap: anywhere; }
    .eval-panel-head { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 10px; margin-bottom: 10px; }
    .eval-meta { color: #a5b8cf; font-size: 0.9rem; overflow-wrap: anywhere; }
    .kpi-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 10px; margin: 10px 0; }
    .kpi-card { background: #101a2b; border: 1px solid #293c55; border-radius: 8px; padding: 12px; display: grid; gap: 4px; min-width: 0; }
    .kpi-label { color: #a5b8cf; font-size: 0.84rem; }
    .kpi-value { font-size: 1.45rem; font-weight: 650; overflow-wrap: anywhere; }
    .kpi-sub { color: #a5b8cf; font-size: 0.82rem; overflow-wrap: anywhere; }
    .eval-split { display: grid; grid-template-columns: minmax(0, 1.55fr) minmax(0, 1fr); gap: 12px; margin-top: 10px; }
    .sub-panel { background: #101a2b; border: 1px solid #293c55; border-radius: 8px; padding: 12px; min-width: 0; }
    .sub-panel h3 { margin: 0 0 8px; font-size: 1rem; }
    .eval-table { min-width: 520px; font-size: 0.88rem; }
    .bar-cell { display: flex; align-items: center; gap: 8px; }
    .bar-track { flex: 1; height: 9px; background: #293c55; border-radius: 4px; overflow: hidden; min-width: 48px; }
    .bar-fill { height: 100%; border-radius: 4px; }
    .bar-num { min-width: 28px; text-align: right; font-weight: 600; }
    .big-metric-row { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; margin: 6px 0; }
    .big-metric { font-size: 1.9rem; font-weight: 650; }
    .formula-line { font-weight: 600; font-size: 0.95rem; overflow-wrap: anywhere; }
    .link-btn { background: transparent; border: none; color: #7dd3fc; padding: 2px 4px; }
    .drilldown-box { margin-top: 10px; padding: 10px; background: #111d31; border: 1px solid #3d718e; border-radius: 6px; font-size: 0.86rem; overflow-wrap: anywhere; }
    #review-body { white-space: pre-wrap; overflow-wrap: anywhere; max-height: 24rem; overflow: auto; background: #0b1220; padding: 10px; border-radius: 6px; border: 1px solid #20324b; }
    #review-events { max-height: 28rem; overflow: auto; }
    .mobile-nav { display: none; margin-bottom: 8px; }
    button, .pill, .inline-control, .lang-switch, th, td time, .actions { white-space: nowrap; flex-shrink: 0; }
    #live li button { white-space: normal; }
    .topbar-controls, .panel-bar, .inline-form { max-width: 100%; min-width: 0; }
    .inline-control span { flex-shrink: 0; }
    .pill, .link-btn { overflow: hidden; text-overflow: ellipsis; max-width: 100%; }
    .table-scroll { min-width: 0; }
    .table-scroll table { min-width: 640px; }
    .table-scroll td { max-width: 32rem; overflow-wrap: anywhere; }
    .table-scroll td:first-child, .table-scroll td:has(> button) { white-space: nowrap; }
    .table-scroll td:first-child { max-width: none; }
    .panel-card > *, .tab-panel > *, .stack-label { min-width: 0; }
    .panel-card p, .stack-label, summary { overflow-wrap: anywhere; }
    details > summary { color: #a8d7fb; cursor: pointer; font-weight: 600; padding: 4px 0; }
    details[open] > summary { margin-bottom: 8px; }
    .config-fields { min-width: 0; padding: 10px 0; border: none; margin: 0; }
    .config-item { display: grid; gap: 8px; border-top: 1px solid #293c55; margin-top: 9px; padding-top: 8px; min-width: 0; }
    .config-nested { padding-inline-start: 14px; border-left: 2px solid #293c55; min-width: 0; }
    .field-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(220px, 100%), 1fr)); align-items: end; gap: 12px; min-width: 0; }
    .field-grid > * { min-width: 0; }
    .field-grid > details, .field-grid > .config-item { grid-column: 1 / -1; }
    .field-grid input, .field-grid select, .stack-label input, .stack-label select { width: 100%; min-width: 0; }
    .stack-label input[type=checkbox], .stack-label input[type=radio] { width: auto; }
    .field-grid label { min-width: 0; }
    .config-advanced { font-family: ui-monospace, monospace; width: 100%; resize: vertical; }
    .primary-action { border-color: #7dd3fc; color: #b7e6ff; background: #14344a; }
    .stats-group { display: grid; gap: 12px; min-width: 0; }
    .stats-group > * { min-width: 0; }
    .report-text { white-space: pre-wrap; overflow-wrap: anywhere; max-height: 65vh; overflow-y: auto; }
    @media (max-width: 860px) {
      header.topbar { padding: 10px 12px; }
      .tab-nav { padding: 6px 10px; }
      main.shell-main { padding: 10px; }
      section.panel-card { padding: 12px; }
      .review-columns, .eval-split { grid-template-columns: 1fr; }
      .kpi-grid { grid-template-columns: 1fr; }
      .mobile-nav { display: flex; gap: 8px; flex-wrap: wrap; }
      #global-workspace-select { min-width: 0; max-width: 170px; }
      .config-nested { padding-inline-start: 7px; }
      .panel-bar select { max-width: 100%; }
      header.topbar { position: static; }
      #review-detail[data-mobile-step="tasks"] [data-pane="events"],
      #review-detail[data-mobile-step="tasks"] [data-pane="body"] { display: none; }
      #review-detail[data-mobile-step="events"] [data-pane="tasks"],
      #review-detail[data-mobile-step="events"] [data-pane="body"] { display: none; }
      #review-detail[data-mobile-step="body"] [data-pane="tasks"],
      #review-detail[data-mobile-step="body"] [data-pane="events"] { display: none; }
    }
    ${ADMIN_CSS}
  </style>
</head>
<body data-active-generation="${escapeHtml(state.activeGeneration ?? "")}" data-baseline-version="${escapeHtml(baselineVersion)}" data-selected-workspace="${escapeHtml(selectedWorkspace)}">
  <header class="topbar">
    <div class="topbar-brand">
      <h1 data-testid="app-title" data-i18n="app.title">${t("app.title")}</h1>
    </div>
    <div class="topbar-controls">
      <label class="inline-control">
        <span data-i18n="app.workspace_select">${t("app.workspace_select")}</span>
        <select id="global-workspace-select" data-testid="workspace-select">${workspaceOptions}</select>
      </label>
      <div class="lang-switch" data-testid="lang-switch">
        <a href="/admin?locale=zh-CN" data-testid="lang-zh" data-switch-locale="zh-CN">中文</a>
        <span>|</span>
        <a href="/admin?locale=en" data-testid="lang-en" data-switch-locale="en">English</a>
      </div>
      <button type="button" id="dashboard-refresh" data-i18n="app.refresh">${t("app.refresh")}</button>
      <span class="pill" data-testid="current-user">${escapeHtml(userDisplay)}</span>
      <button type="button" id="logout-btn" data-testid="logout-btn" data-i18n="app.logout">${t("app.logout")}</button>
    </div>
  </header>
  <button id="nav-toggle" aria-controls="section-tabs" aria-expanded="false" type="button"><span data-i18n="app.menu">${t("app.menu")}</span> <strong id="page-title"></strong> ▾</button>
  <nav class="tab-nav" id="section-tabs" role="tablist" aria-label="Admin sections" data-testid="main-tabs">
      ${tabButtonsHtml}
  </nav>
  <main class="shell-main" id="dashboard-root" data-messages="${currentMessages}" data-locales="${allLocales}">
    <div class="panel-bar" id="workspace-scope-hint" hidden></div>
    <!-- 1. Overview -->
    <div class="tab-panel active" id="tab-overview" data-tab-panel="overview" role="tabpanel">
      <section class="panel-card">
        <h2 data-i18n="overview.title">${t("overview.title")}</h2>
        <div data-overview-root></div>
        <div data-overview-stats></div>
        <div data-search-status></div>
      </section>
    </div>

    <!-- 2. Projects / Workspaces -->
    <div class="tab-panel" id="tab-projects" data-tab-panel="projects" role="tabpanel" hidden>
      <section class="panel-card">
        <h2 data-i18n="projects.title">${t("projects.title")}</h2>
        <div data-projects-root></div>
      </section>
    </div>

    <!-- 3. Live & Replay -->
    <div class="tab-panel" id="tab-live" data-tab-panel="live" role="tabpanel" hidden>
      <section id="live" class="panel-card">
        <div class="panel-bar review-heading">
          <h2 data-i18n="nav.live">${t("nav.live")}</h2>
          <div>
            <button id="run-selector" type="button" aria-controls="review-list" aria-expanded="true" data-i18n="live.run_selector">${t("live.run_selector")}</button>
            <button id="review-density" type="button" aria-pressed="true" data-i18n="live.compact">${t("live.compact")}</button>
          </div>
        </div>
        <p id="review-status" role="status"></p>
        <div class="run-view">
        <div id="review-list" hidden>
          <h3 data-i18n="live.runs">${t("live.runs")}</h3>
          <ul id="review-runs"></ul>
          <button id="review-more" type="button" hidden data-i18n="live.more">${t("live.more")}</button>
        </div>
        <div id="review-main">
        <div id="review-header" class="run-header" hidden>
          <div>
            <strong id="review-header-title"></strong>
            <div id="review-progress" class="muted"></div>
            <details><summary data-i18n="live.expand_meta">${t("live.expand_meta")}</summary><div id="review-header-meta" class="muted"></div></details>
          </div>
          <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
            <span id="review-header-pill" class="pill pill-cyan"></span>
            <button id="review-cancel" type="button" hidden data-i18n="live.cancel_run">${t("live.cancel_run")}</button>
          </div>
        </div>
        <p id="review-expired-banner" class="notice-amber" hidden></p>
        <p id="review-gap-banner" class="notice-amber" hidden></p>
        <div id="review-tabs" class="sub-tabs" role="tablist" hidden>
          <button type="button" role="tab" data-run-tab="tasks" aria-selected="true" data-i18n="live.tab.tasks">${t("live.tab.tasks")}</button>
          <button type="button" role="tab" data-run-tab="models" aria-selected="false" data-i18n="live.tab.models">${t("live.tab.models")}</button>
          <button type="button" role="tab" data-run-tab="snapshot" aria-selected="false" data-i18n="live.tab.snapshot">${t("live.tab.snapshot")}</button>
          <button type="button" role="tab" data-run-tab="report" aria-selected="false" data-i18n="live.tab.report">${t("live.tab.report")}</button>
          <button type="button" role="tab" data-run-tab="hooks" aria-selected="false" data-i18n="live.tab.hooks">${t("live.tab.hooks")}</button>
          <button type="button" role="tab" data-run-tab="knowledge" aria-selected="false" data-i18n="live.tab.knowledge">${t("live.tab.knowledge")}</button>
        </div>
        <div id="review-tab-panel" class="inspector-card" hidden></div>
        <div id="review-mobile-nav" class="mobile-nav" hidden>
          <button type="button" id="review-back-tasks" data-i18n="live.open_tasks">${t("live.open_tasks")}</button>
          <button type="button" id="review-back-events" data-i18n="live.open_events">${t("live.open_events")}</button>
        </div>
        <div id="review-detail" class="review-columns" hidden>
          <section data-pane="tasks">
            <div class="panel-bar">
              <h3 data-i18n="live.nodes">${t("live.nodes")}</h3>
              <label id="review-plan-field" hidden><span data-i18n="live.plan_version">${t("live.plan_version")}</span><select id="review-plan"></select></label>
            </div>
            <ul id="review-nodes"></ul>
            <div id="review-shadow-wrap" hidden>
              <div class="panel-bar">
                <span class="muted" data-i18n="live.shadow_tasks">${t("live.shadow_tasks")}</span>
                <span class="pill pill-purple" data-i18n="live.shadow_independent">${t("live.shadow_independent")}</span>
              </div>
              <ul id="review-shadow-nodes"></ul>
            </div>
            <form id="review-input" hidden>
              <button type="button" id="review-input-open" aria-haspopup="dialog" class="primary-action" data-i18n="live.controls">${t("live.controls")}</button>
              <dialog id="review-input-modal" aria-labelledby="review-input-title">
              <div class="panel-bar">
                <strong id="review-input-title" data-i18n="live.controls">${t("live.controls")}</strong>
                <button type="button" id="review-input-close" data-i18n="inventory.close">${t("inventory.close")}</button>
              </div>
              <div class="field-grid">
                <label><span data-i18n="live.input_target">${t("live.input_target")}</span><select name="node" required></select></label>
                <label><span data-i18n="live.input_kind">${t("live.input_kind")}</span><select name="kind" required></select></label>
              </div>
              <label><span data-i18n="live.input_text">${t("live.input_text")}</span><textarea name="text" maxlength="32768" rows="3" required></textarea></label>
              <fieldset id="review-manual-skill" hidden disabled>
                <legend data-i18n="live.input_manualSkill">${t("live.input_manualSkill")}</legend>
                <div id="review-skill-picker">
                  <label><span data-i18n="live.skill_search">${t("live.skill_search")}</span><input type="search" id="review-skill-search" autocomplete="off"></label>
                  <small class="muted" data-i18n="live.skill_versions">${t("live.skill_versions")}</small>
                  <div id="review-skill-selected" class="event-controls" aria-live="polite"></div>
                  <div id="review-skill-list"></div>
                </div>
                <div class="field-grid">
                  <label><span data-i18n="live.operator_name">${t("live.operator_name")}</span><input name="operator" autocomplete="username" maxlength="128" required /></label>
                  <label><span data-i18n="live.operator_password">${t("live.operator_password")}</span><input name="operator-password" type="password" autocomplete="current-password" required /></label>
                </div>
                <p id="review-skill-status" role="status"></p>
              </fieldset>
              <button type="submit" class="primary-action" data-i18n="live.input_send">${t("live.input_send")}</button>
              <p id="review-input-status" role="status"></p>
              </dialog>
            </form>
            <ul id="review-input-receipts" hidden></ul>
          </section>
          <section data-pane="events">
            <div class="panel-bar">
              <h3 data-i18n="live.events">${t("live.events")}</h3>
              <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap">
                <select id="review-event-filter" aria-label="Filter events">
                  <option value="failure" data-i18n="live.filter_failure">${t("live.filter_failure")}</option>
                  <option value="all" data-i18n="live.filter_all">${t("live.filter_all")}</option>
                  <option value="model" data-i18n="live.filter_model">${t("live.filter_model")}</option>
                  <option value="tool" data-i18n="live.filter_tool">${t("live.filter_tool")}</option>
                  <option value="plan" data-i18n="live.filter_plan">${t("live.filter_plan")}</option>
                  <option value="context" data-i18n="live.filter_context">${t("live.filter_context")}</option>
                </select>
                <select id="review-agent-filter" aria-label="${t("live.agents")}"></select>
                <select id="review-state-filter" aria-label="${t("live.states")}"></select>
                <button type="button" id="review-follow-toggle" data-live-follow-toggle data-i18n="live.pause_follow">${t("live.pause_follow")}</button>
              </div>
            </div>
            <div class="event-controls">
              <input type="search" id="event-search" aria-label="${t("live.search")}" placeholder="${t("live.search")}">
              <button type="button" id="event-before" data-i18n="live.before">${t("live.before")}</button>
              <button type="button" id="event-after" data-i18n="live.after">${t("live.after")}</button>
              <button type="button" id="event-latest" hidden data-i18n="live.latest">${t("live.latest")}</button>
              <span id="event-count" class="muted" aria-live="polite"></span>
            </div>
            <div id="review-context"></div>
            <ul id="review-events" tabindex="0"></ul>
          </section>
          <section data-pane="body">
            <div class="panel-bar"><h3 data-i18n="live.body">${t("live.body")}</h3><button type="button" id="review-close-body" data-i18n="inventory.close">${t("inventory.close")}</button></div>
            <div class="event-controls"><button type="button" id="review-copy" data-i18n="live.copy">${t("live.copy")}</button></div>
            <div id="review-inspector"></div>
            <pre id="review-body" tabindex="0"></pre>
          </section>
        </div>
        </div>
        </div>
      </section>
    </div>

    <!-- 4. Events & Queue -->
    <div class="tab-panel" id="tab-events" data-tab-panel="events" role="tabpanel" hidden>
      <section class="panel-card">
        <h2 data-i18n="events.title">${t("events.title")}</h2>
        <label class="stack-label"><span data-i18n="events.find">${t("events.find")}</span><input id="operation-search" type="search"></label>
        <div class="sub-panel" data-events-root></div>
      </section>
      <section class="panel-card">
        <div class="sub-panel" data-queue-root></div>
      </section>
    </div>

    <!-- 5. Models & Chains -->
    <div class="tab-panel" id="tab-models" data-tab-panel="models" role="tabpanel" hidden>
      <section class="panel-card">
        <h2 data-i18n="models.title">${t("models.title")}</h2>
        <div data-models-root></div>
        <div data-telemetry></div>
      </section>
    </div>

    <!-- 6. Plugins & Dynamic Routes -->
    <div class="tab-panel" id="tab-plugins" data-tab-panel="plugins" role="tabpanel" hidden>
      <section id="plugins" class="panel-card">
        <h2 data-i18n="plugins.title">${t("plugins.title")}</h2>
        <div data-plugin-details hidden></div>
        ${state.managePluginData ? `<div hidden data-plugin-data="${escapeHtml(PluginDataAction.Uninstall)}" style="margin-top:12px">
          <p data-plugin-status role="status" data-i18n="plugins.workspace_access">${t("plugins.workspace_access")}</p>
          <ul data-plugin-instances></ul>
          <div data-plugin-preview></div>
        </div>` : ""}
        <div data-inventory></div>
      </section>
    </div>

    <!-- 7. Skills -->
    <div class="tab-panel" id="tab-skills" data-tab-panel="skills" role="tabpanel" hidden>
      <section id="skills" class="panel-card">
        <h2 data-i18n="nav.skills">${t("nav.skills")}</h2>
        <p data-testid="skill-policy-notice" class="notice-amber" data-i18n="skills.notice.no_auto_apply">${t("skills.notice.no_auto_apply")}</p>
        <div data-skill-comparison-panel></div>
        <p data-skill-evaluation-samples hidden></p>
        <p data-evaluation-empty="skill_selection" hidden>${t("evaluation.no_samples")}</p>
        <ul data-evaluation-kind="skill_selection" aria-label="${t("evaluation.title")}"></ul>
        <p data-evaluation-empty="skill_full_review" hidden>${t("evaluation.no_samples")}</p>
        <ul data-evaluation-kind="skill_full_review" aria-label="${t("evaluation.skill_full_review_title")}"></ul>
        <p data-evaluation-empty="skill_common_audit" hidden>${t("evaluation.no_samples")}</p>
        <ul data-evaluation-kind="skill_common_audit" aria-label="${t("evaluation.skill_common_audit_title")}"></ul>
        <p data-evaluation-empty="skill_improvement" hidden>${t("evaluation.no_samples")}</p>
        <ul data-evaluation-kind="skill_improvement" aria-label="${t("evaluation.skill_improvement_title")}"></ul>
        <p data-skill-suggestion-status aria-live="polite"></p>
        <ul data-skill-suggestions></ul>
      </section>
    </div>

    <!-- 8. Knowledge -->
    <div class="tab-panel" id="tab-knowledge" data-tab-panel="knowledge" role="tabpanel" hidden>
      <section id="knowledge" class="panel-card">
        <h2 data-i18n="nav.knowledge">${t("nav.knowledge")}</h2>
        <p data-testid="knowledge-policy-notice" class="muted" data-i18n="knowledge.notice.auto_opt">${t("knowledge.notice.auto_opt")}</p>
        <div class="sub-tabs" data-kb-sections>${["health", "versions", "compare", "evidence"].map((id) =>
          `<button type="button" data-kb-section="${id}" aria-pressed="${id === "health"}" data-i18n="kb.${id}">${t("kb." + id)}</button>`).join("")}</div>
        <div data-kb-view="health">
          <ul data-knowledge-audits class="clean-list" aria-label="${t("knowledge.audit_title")}"></ul>
        </div>
        <div data-kb-view="versions" hidden>
          <div class="sub-panel" data-kb-recovery hidden></div>
          <div class="sub-panel" data-kb-versions-root style="margin-top:12px"></div>
        </div>
        <div data-kb-view="compare" data-knowledge-comparison-panel hidden></div>
        <div data-kb-view="evidence" hidden>
        <p data-evaluation-empty="knowledge_retrieval" hidden>${t("evaluation.no_samples")}</p>
        <ul data-evaluation-kind="knowledge_retrieval" aria-label="${t("evaluation.title")}"></ul>
        <p data-evaluation-empty="knowledge_full_review" hidden>${t("evaluation.no_samples")}</p>
        <ul data-evaluation-kind="knowledge_full_review" aria-label="${t("evaluation.knowledge_full_review_title")}"></ul>
        <p data-evaluation-empty="knowledge_member_removal" hidden>${t("evaluation.member_removal_no_samples")}</p>
        <ul data-evaluation-kind="knowledge_member_removal" aria-label="${t("evaluation.member_removal_title")}"></ul>
        <p data-evaluation-empty="knowledge_empty_audit" hidden>${t("evaluation.empty_audit_no_samples")}</p>
        <ul data-evaluation-kind="knowledge_empty_audit" aria-label="${t("evaluation.empty_audit_title")}"></ul>
        <p data-evaluation-empty="knowledge_agreement_audit" hidden>${t("evaluation.agreement_audit_no_samples")}</p>
        <ul data-evaluation-kind="knowledge_agreement_audit" aria-label="${t("evaluation.agreement_audit_title")}"></ul>
        <p data-evaluation-empty="knowledge_packing_trial" hidden>${t("evaluation.no_samples")}</p>
        <ul data-evaluation-kind="knowledge_packing_trial" aria-label="${t("evaluation.knowledge_packing_trial_title")}"></ul>
        <p data-evaluation-empty="knowledge_packing_validation" hidden>${t("evaluation.no_samples")}</p>
        <ul data-evaluation-kind="knowledge_packing_validation" aria-label="${t("evaluation.knowledge_packing_validation_title")}"></ul>
        <p data-evaluation-empty="knowledge_external_score" hidden>${t("evaluation.external_score_no_samples")}</p>
        <ul data-evaluation-kind="knowledge_external_score" aria-label="${t("evaluation.external_score_title")}"></ul>
        <p data-evaluation-empty="knowledge_update_ablation" hidden>${t("evaluation.update_no_samples")}</p>
        <ul data-evaluation-kind="knowledge_update_ablation" aria-label="${t("evaluation.update_title")}"></ul>
        <p data-evaluation-empty="knowledge_update_review" hidden>${t("evaluation.no_samples")}</p>
        <ul data-evaluation-kind="knowledge_update_review" aria-label="${t("evaluation.update_review_title")}"></ul>
        </div>
      </section>
      <section id="specialists" class="panel-card" data-kb-view="evidence" hidden>
        <h2 data-i18n="evaluation.specialists_title">${t("evaluation.specialists_title")}</h2>
        <p data-evaluation-empty="specialist_shadow" hidden>${t("evaluation.no_samples")}</p>
        <ul data-evaluation-kind="specialist_shadow" aria-label="${t("evaluation.specialists_title")}"></ul>
      </section>
    </div>

    <div class="tab-panel" id="tab-analytics" data-tab-panel="analytics" role="tabpanel" hidden>
      <section class="panel-card">
        <h2 data-i18n="nav.analytics">${t("nav.analytics")}</h2>
        <div data-analytics-root></div>
      </section>
    </div>
    <div class="tab-panel" id="tab-audit" data-tab-panel="audit" role="tabpanel" hidden>
      <section class="panel-card">
        <h2 data-i18n="nav.audit">${t("nav.audit")}</h2>
        <div data-audit-root></div>
      </section>
    </div>

    <!-- Config -->
    <div class="tab-panel" id="tab-config" data-tab-panel="config" role="tabpanel" hidden>
      <section class="panel-card">
        <div class="panel-bar">
          <h2 data-i18n="config.title">${t("config.title")}</h2>
          <span class="pill pill-amber" role="status" data-testid="config-unsaved" data-i18n="config.unsaved" hidden>${t("config.unsaved")}</span>
        </div>
        <dl class="config-summary" data-testid="config-summary">
          <div><dt data-i18n="config.file_baseline">${t("config.file_baseline")}</dt><dd data-testid="config-file-baseline">v${escapeHtml(baselineVersion)}</dd></div>
          <div><dt data-i18n="config.published_version">${t("config.published_version")}</dt><dd data-testid="active-generation">${generationLabel}</dd></div>
          <div><dt data-i18n="config.field_sources">${t("config.field_sources")}</dt><dd data-testid="config-field-sources">—</dd></div>
        </dl>
        <div data-config-controls></div>
        <details class="sub-panel" id="effective-details">
          <summary data-i18n="config.effective_title">${t("config.effective_title")}</summary>
          <div data-config-effective></div>
        </details>
      </section>
      <section class="panel-card">
        <div class="sub-panel" data-config-draft></div>
      </section>
      <section class="panel-card">
        <div class="sub-panel" data-config-history></div>
      </section>
    </div>

    <!-- 10. Templates -->
    <div class="tab-panel" id="tab-templates" data-tab-panel="templates" role="tabpanel" hidden>
      <section id="templates" class="panel-card">
        <h2 data-i18n="templates.title">${t("templates.title")}</h2>
        <div data-templates-root>
          <div class="table-scroll"><table data-testid="templates-table"><tbody>${templateRows}</tbody></table></div>
        </div>
      </section>
    </div>

    <!-- 11. Budget & Retention -->
    <div class="tab-panel" id="tab-budget" data-tab-panel="budget" role="tabpanel" hidden>
      <section id="budget" class="panel-card">
        <h2 data-i18n="nav.budget">${t("nav.budget")}</h2>
        <p class="muted" data-i18n="budget.policy_card">${t("budget.policy_card")}</p>
        <p data-testid="budget-summary"${state.loadWorkspaceOperations ? " data-workspace-operations" : ""}>${state.loadWorkspaceOperations ? t("budget.workspace_access") : t("budget.summary", state.budget)}</p>
        <div data-budget-cards class="kpi-grid"></div>
        <details data-budget-receipts><summary data-i18n="budget.receipts">${t("budget.receipts")}</summary><div></div></details>
        <h3 data-i18n="budget.subscription">${t("budget.subscription")}</h3>
        <p data-model-capacity hidden></p>
        <div data-budget-links class="btn-row"></div>
        <h3 data-i18n="budget.storage">${t("budget.storage")}</h3>
        <div data-budget-space></div>
        <p data-testid="retention-summary"${state.loadWorkspaceOperations ? " hidden" : ""}>${state.loadWorkspaceOperations ? "" : t("retention.summary", state.retention)}</p>
      </section>
    </div>
  </main>
  <script type="module" src="/assets/live-review.js"></script>
</body>
</html>`;
}

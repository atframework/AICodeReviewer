/**
 * Pure browser-safe Dashboard Renderer (`@aicr/dashboard/browser`).
 * Strictly imports ONLY `@aicr/plugin-sdk/browser` and local dictionaries — ZERO `node:*` imports!
 */
import {
  formatLocalizedMessage,
  PluginDataAction,
  type AdminContributionView,
  type LocaleCode,
} from "@aicr/plugin-sdk/browser";

import { DASHBOARD_LOCALES } from "./locales.js";

export interface DashboardRenderState {
  readonly locale: LocaleCode;
  readonly activeGeneration: string | null;
  readonly plugins: readonly AdminContributionView[];
  readonly mountedRoutes?: readonly { readonly method: string; readonly path: string; readonly contributionId: string }[];
  readonly templates: readonly { readonly owner: string; readonly name: string; readonly locales: readonly string[]; readonly parityOk: boolean }[];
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

/**
 * Render the declarative Admin HTML page driven solely by plugin `AdminContributionView` metadata
 * and bilingual locale packs (no hardcoded platform enums!).
 */
export function renderDashboardHtml(state: DashboardRenderState): string {
  const dict = DASHBOARD_LOCALES[state.locale] ?? DASHBOARD_LOCALES.en;
  const fallback = DASHBOARD_LOCALES.en;
  const t = (key: string, args?: Readonly<Record<string, string | number | boolean>>) =>
    escapeHtml(formatLocalizedMessage(dict, fallback, key, args));

  const pluginCards =
    state.plugins.length === 0
      ? `<p data-testid="plugins-empty">${t("plugins.empty")}</p>`
      : `<div class="card-grid">${state.plugins
          .map(
            (p) => `
      <article class="plugin-card" data-plugin-id="${escapeHtml(p.pluginId)}">
        <h3>${escapeHtml(p.pluginId)} <small>v${escapeHtml(p.version)}</small></h3>
        <ul>
          ${p.fields.map((f) => `<li data-field="${escapeHtml(f.key)}">${escapeHtml(f.key)} (${escapeHtml(f.kind)})</li>`).join("")}
        </ul>
      </article>`,
          )
          .join("\n")}</div>`;

  const routes = state.mountedRoutes ?? [];
  const routesHtml =
    routes.length === 0
      ? `<p data-testid="routes-empty">${t("routes.empty")}</p>`
      : `<ul data-testid="mounted-routes-list">${routes
          .map((r) => `<li><code>${escapeHtml(r.method)} ${escapeHtml(r.path)}</code> — ${escapeHtml(r.contributionId)}</li>`)
          .join("")}</ul>`;

  const templateRows = state.templates
    .map(
      (tpl) =>
        `<tr data-template="${escapeHtml(tpl.owner)}/${escapeHtml(tpl.name)}"><td>${escapeHtml(tpl.owner)}</td><td>${escapeHtml(tpl.name)}</td><td>${escapeHtml(tpl.locales.join(", "))}</td><td>${tpl.parityOk ? "OK" : "MISMATCH"}</td></tr>`,
    )
    .join("");

  const pickMessages = (d: typeof dict) => Object.fromEntries(Object.entries(d).filter(([key]) =>
    ["app.", "nav.", "live.", "status.", "budget.", "retention.", "plugins.", "routes.", "evaluation.", "knowledge.", "skills.", "kb."].some((prefix) => key.startsWith(prefix)),
  ));
  const reviewMessages = escapeHtml(JSON.stringify(pickMessages(dict)));
  const allLocales = escapeHtml(JSON.stringify({
    "zh-CN": pickMessages(DASHBOARD_LOCALES["zh-CN"]),
    en: pickMessages(DASHBOARD_LOCALES.en),
  }));

  return `<!doctype html>
<html lang="${escapeHtml(state.locale)}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <link rel="icon" type="image/svg+xml" href="/favicon.svg" />
  <title>${t("app.title")}</title>
  <style>
    *, *::before, *::after { box-sizing: border-box; }
    body { margin: 0; font-family: "Segoe UI", "Microsoft YaHei", "Noto Sans CJK SC", system-ui, -apple-system, sans-serif; background: #0b1220; color: #edf4fc; line-height: 1.5; overflow-x: hidden; }
    header { padding: 14px 20px; border-bottom: 1px solid #293c55; display: flex; flex-wrap: wrap; gap: 12px; align-items: center; justify-content: space-between; background: #0b1220; }
    header h1 { margin: 0; font-size: 1.2rem; font-weight: 700; }
    nav { display: flex; flex-wrap: wrap; gap: 10px; }
    nav a, .lang-switch a { color: #7dd3fc; text-decoration: none; font-size: 0.9rem; }
    main { max-width: 1248px; margin: 0 auto; padding: 18px; display: grid; gap: 18px; }
    section { background: #111d31; border: 1px solid #293c55; border-radius: 9px; padding: 16px; min-width: 0; }
    .card-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 12px; }
    .plugin-card { background: #101a2b; border: 1px solid #293c55; border-radius: 8px; padding: 12px; word-break: break-word; }
    button, input, select, textarea { font: inherit; color: inherit; background: #0b1220; border: 1px solid #293c55; border-radius: 6px; padding: 6px 10px; max-width: 100%; }
    button { cursor: pointer; }
    :focus-visible { outline: 2px solid #7dd3fc; outline-offset: 2px; }
    #plugins [data-plugin-instances] { overflow-wrap: anywhere; }
    table { width: 100%; border-collapse: collapse; table-layout: fixed; }
    th, td { padding: 7px 8px; border-bottom: 1px solid #20324b; word-break: break-word; text-align: left; }
    th { color: #a5b8cf; font-weight: 500; font-size: 0.85rem; }
    code { background: #101a2b; padding: 2px 6px; border-radius: 4px; }
    #live form { display: flex; flex-wrap: wrap; align-items: end; gap: 10px; }
    [hidden] { display: none !important; }
    #live label { display: grid; gap: 4px; font-size: 0.9rem; color: #a5b8cf; }
    #live button { text-align: left; overflow-wrap: anywhere; }
    #live [aria-pressed="true"], .sub-tabs [aria-selected="true"] { border-color: #7dd3fc; background: #14344a; color: #7dd3fc; }
    #live ul { display: grid; gap: 6px; margin: 8px 0; padding: 0; list-style: none; }
    #live li button { width: 100%; background: #101a2b; }
    .run-header { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 10px; padding: 12px; margin: 10px 0; background: #101a2b; border: 1px solid #293c55; border-radius: 8px; }
    .sub-tabs { display: flex; flex-wrap: wrap; gap: 6px; border-bottom: 1px solid #293c55; padding-bottom: 8px; margin: 10px 0; }
    .sub-tabs button { background: transparent; border-color: transparent; color: #a5b8cf; padding: 6px 10px; }
    .review-columns { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1.35fr) minmax(0, 1.65fr); gap: 12px; }
    .review-columns section { min-width: 0; background: #101a2b; }
    .panel-bar { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 6px; margin-bottom: 8px; }
    .panel-bar h3 { margin: 0; font-size: 1rem; }
    .inspector-card { background: #111d31; border: 1px solid #293c55; border-radius: 7px; padding: 10px; margin-bottom: 8px; }
    .inspector-card h4 { margin: 0 0 6px; font-size: 0.95rem; color: #edf4fc; }
    .kv-list { display: grid; grid-template-columns: auto 1fr; gap: 4px 12px; margin: 6px 0; font-size: 0.9rem; }
    .kv-list dt { color: #a5b8cf; }
    .kv-list dd { margin: 0; text-align: right; font-weight: 500; overflow-wrap: anywhere; }
    .pill { display: inline-block; padding: 3px 9px; border-radius: 7px; background: #152842; border: 1px solid #293c55; font-size: 0.82rem; font-weight: 600; }
    .pill-cyan { color: #7dd3fc; }
    .pill-teal { color: #61e4bd; }
    .pill-amber { color: #ffd187; }
    .pill-purple { color: #c2b3ff; }
    .accent-cyan { color: #7dd3fc; }
    .accent-teal { color: #61e4bd; }
    .accent-amber { color: #ffd187; }
    .accent-purple { color: #c2b3ff; }
    .muted { color: #a5b8cf; font-size: 0.88rem; margin: 4px 0; }
    .notice-amber { background: #152842; border-left: 3px solid #ffd187; color: #ffd187; padding: 8px 10px; border-radius: 6px; font-size: 0.88rem; }
    .eval-panel-head { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 10px; margin-bottom: 10px; }
    .eval-meta { color: #a5b8cf; font-size: 0.9rem; overflow-wrap: anywhere; }
    .kpi-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 10px; margin: 10px 0; }
    .kpi-card { background: #101a2b; border: 1px solid #293c55; border-radius: 8px; padding: 12px; display: grid; gap: 4px; }
    .kpi-label { color: #a5b8cf; font-size: 0.85rem; }
    .kpi-value { font-size: 1.5rem; font-weight: 650; }
    .kpi-sub { color: #a5b8cf; font-size: 0.82rem; }
    .eval-split { display: grid; grid-template-columns: minmax(0, 1.65fr) minmax(0, 1fr); gap: 12px; margin-top: 10px; }
    .sub-panel { background: #101a2b; border: 1px solid #293c55; border-radius: 8px; padding: 12px; min-width: 0; }
    .sub-panel h3 { margin: 0 0 8px; font-size: 1rem; }
    .table-scroll { overflow-x: auto; max-width: 100%; }
    .table-scroll table { table-layout: auto; min-width: 540px; font-size: 0.88rem; }
    .table-scroll th, .table-scroll td { white-space: nowrap; }
    .eval-table { table-layout: auto; min-width: 540px; font-size: 0.88rem; }
    .bar-cell { display: flex; align-items: center; gap: 8px; }
    .bar-track { flex: 1; height: 9px; background: #293c55; border-radius: 4px; overflow: hidden; min-width: 48px; }
    .bar-fill { height: 100%; border-radius: 4px; }
    .bar-num { min-width: 28px; text-align: right; font-weight: 600; }
    .big-metric-row { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; margin: 6px 0; }
    .big-metric { font-size: 2rem; font-weight: 650; }
    .formula-line { font-weight: 600; font-size: 0.95rem; overflow-wrap: anywhere; }
    .link-btn { background: transparent; border: none; color: #7dd3fc; padding: 2px 4px; }
    .drilldown-box { margin-top: 10px; padding: 10px; background: #111d31; border: 1px solid #3d718e; border-radius: 6px; font-size: 0.86rem; overflow-wrap: anywhere; }
    .inline-control { display: inline-flex; align-items: center; gap: 6px; color: #a5b8cf; font-size: 0.9rem; }
    #review-body { white-space: pre-wrap; overflow-wrap: anywhere; max-height: 24rem; overflow: auto; background: #0b1220; padding: 10px; border-radius: 6px; border: 1px solid #20324b; }
    #review-events { max-height: 28rem; overflow: auto; }
    .mobile-nav { display: none; margin-bottom: 8px; }
    @media (max-width: 820px) {
      .review-columns, .eval-split { grid-template-columns: 1fr; }
      .mobile-nav { display: flex; gap: 8px; flex-wrap: wrap; }
      #review-detail[data-mobile-step="tasks"] [data-pane="events"],
      #review-detail[data-mobile-step="tasks"] [data-pane="body"] { display: none; }
      #review-detail[data-mobile-step="events"] [data-pane="tasks"],
      #review-detail[data-mobile-step="events"] [data-pane="body"] { display: none; }
      #review-detail[data-mobile-step="body"] [data-pane="tasks"],
      #review-detail[data-mobile-step="body"] [data-pane="events"] { display: none; }
    }
  </style>
</head>
<body>
  <header>
    <h1 data-testid="app-title" data-i18n="app.title">${t("app.title")}</h1>
    <nav aria-label="Main">
      <a href="#plugins" data-i18n="nav.plugins">${t("nav.plugins")}</a>
      <a href="#live" data-i18n="nav.live">${t("nav.live")}</a>
      <a href="#routes" data-i18n="nav.routes">${t("nav.routes")}</a>
      <a href="#templates" data-i18n="nav.templates">${t("nav.templates")}</a>
      <a href="#skills" data-i18n="nav.skills">${t("nav.skills")}</a>
      <a href="#knowledge" data-i18n="nav.knowledge">${t("nav.knowledge")}</a>
      <a href="#budget" data-i18n="nav.budget">${t("nav.budget")}</a>
    </nav>
    <div class="lang-switch" data-testid="lang-switch">
      <a href="/admin?locale=zh-CN" data-testid="lang-zh" data-switch-locale="zh-CN">中文</a> |
      <a href="/admin?locale=en" data-testid="lang-en" data-switch-locale="en">English</a>
    </div>
    <div data-testid="active-generation">${escapeHtml(state.activeGeneration ?? "uninitialized")}</div>
  </header>
  <main>
    <section id="live" data-messages="${reviewMessages}" data-locales="${allLocales}">
      <h2 data-i18n="nav.live">${t("nav.live")}</h2>
      <form data-review-access method="post" autocomplete="off">
        <label><span data-i18n="live.workspace">${t("live.workspace")}</span><input name="workspace" value="default" required /></label>
        <label><span data-i18n="live.token">${t("live.token")}</span><input data-review-token type="password" autocomplete="off" required /></label>
        <button type="submit" data-i18n="live.load">${t("live.load")}</button>
      </form>
      <p id="review-status" role="status"></p>
      <div id="review-list" hidden>
        <h3 data-i18n="live.runs">${t("live.runs")}</h3>
        <ul id="review-runs"></ul>
        <button id="review-more" type="button" hidden data-i18n="live.more">${t("live.more")}</button>
      </div>
      <div id="review-header" class="run-header" hidden>
        <div>
          <strong id="review-header-title"></strong>
          <div id="review-header-meta" class="muted"></div>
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
        <button type="button" role="tab" data-run-tab="knowledge" aria-selected="false" data-i18n="live.tab.knowledge">${t("live.tab.knowledge")}</button>
      </div>
      <div id="review-tab-panel" class="inspector-card" hidden></div>
      <div id="review-mobile-nav" class="mobile-nav" hidden>
        <button type="button" id="review-back-tasks" data-i18n="live.mobile.back_tasks">${t("live.mobile.back_tasks")}</button>
        <button type="button" id="review-back-events" data-i18n="live.mobile.back_events">${t("live.mobile.back_events")}</button>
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
            <label><span data-i18n="live.input_target">${t("live.input_target")}</span><select name="node" required></select></label>
            <label><span data-i18n="live.input_kind">${t("live.input_kind")}</span><select name="kind" required></select></label>
            <label><span data-i18n="live.input_text">${t("live.input_text")}</span><textarea name="text" maxlength="32768" rows="3" required></textarea></label>
            <fieldset id="review-manual-skill" hidden disabled>
              <legend data-i18n="live.input_manualSkill">${t("live.input_manualSkill")}</legend>
              <label><span data-i18n="live.skill_versions">${t("live.skill_versions")}</span><select name="skills" multiple size="4"></select></label>
              <label><span data-i18n="live.operator_name">${t("live.operator_name")}</span><input name="operator" autocomplete="username" maxlength="128" required /></label>
              <label><span data-i18n="live.operator_password">${t("live.operator_password")}</span><input name="operator-password" type="password" autocomplete="current-password" required /></label>
              <p id="review-skill-status" role="status"></p>
            </fieldset>
            <button type="submit" data-i18n="live.input_send">${t("live.input_send")}</button>
            <p id="review-input-status" role="status"></p>
          </form>
          <ul id="review-input-receipts" hidden></ul>
        </section>
        <section data-pane="events">
          <div class="panel-bar">
            <h3 data-i18n="live.events">${t("live.events")}</h3>
            <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap">
              <select id="review-event-filter" aria-label="Filter events">
                <option value="all" data-i18n="live.filter_all">${t("live.filter_all")}</option>
                <option value="model" data-i18n="live.filter_model">${t("live.filter_model")}</option>
                <option value="tool" data-i18n="live.filter_tool">${t("live.filter_tool")}</option>
                <option value="plan" data-i18n="live.filter_plan">${t("live.filter_plan")}</option>
              </select>
              <button type="button" id="review-follow-toggle" data-live-follow-toggle data-i18n="live.pause_follow">${t("live.pause_follow")}</button>
            </div>
          </div>
          <ul id="review-events"></ul>
        </section>
        <section data-pane="body">
          <div class="panel-bar"><h3 data-i18n="live.body">${t("live.body")}</h3></div>
          <div id="review-inspector"></div>
          <pre id="review-body" tabindex="0"></pre>
        </section>
      </div>
    </section>
    <section id="plugins">
      <h2 data-i18n="plugins.title">${t("plugins.title")}</h2>
      ${pluginCards}
      ${state.managePluginData ? `<div data-plugin-data="${escapeHtml(PluginDataAction.Uninstall)}">
        <p data-plugin-status role="status" data-i18n="plugins.workspace_access">${t("plugins.workspace_access")}</p>
        <ul data-plugin-instances></ul>
        <div data-plugin-preview></div>
      </div>` : ""}
    </section>
    <section id="routes">
      <h2 data-i18n="routes.title">${t("routes.title")}</h2>
      ${routesHtml}
    </section>
    <section id="templates">
      <h2 data-i18n="nav.templates">${t("nav.templates")}</h2>
      <div class="table-scroll"><table><tbody>${templateRows}</tbody></table></div>
    </section>
    <section id="skills">
      <h2 data-i18n="nav.skills">${t("nav.skills")}</h2>
      <p data-testid="skill-policy-notice" data-i18n="skills.notice.no_auto_apply">${t("skills.notice.no_auto_apply")}</p>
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
    <section id="knowledge">
      <h2 data-i18n="nav.knowledge">${t("nav.knowledge")}</h2>
      <p data-testid="knowledge-policy-notice" data-i18n="knowledge.notice.auto_opt">${t("knowledge.notice.auto_opt")}</p>
      <div data-knowledge-comparison-panel></div>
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
      <ul data-knowledge-audits aria-label="${t("knowledge.audit_title")}"></ul>
    </section>
    <section id="specialists">
      <h2>${t("evaluation.specialists_title")}</h2>
      <p data-evaluation-empty="specialist_shadow" hidden>${t("evaluation.no_samples")}</p>
      <ul data-evaluation-kind="specialist_shadow" aria-label="${t("evaluation.specialists_title")}"></ul>
    </section>
    <section id="budget">
      <h2 data-i18n="nav.budget">${t("nav.budget")}</h2>
      <p data-testid="budget-summary"${state.loadWorkspaceOperations ? ' data-workspace-operations' : ""}>${state.loadWorkspaceOperations ? t("budget.workspace_access") : t("budget.summary", state.budget)}</p>
      <p data-model-capacity hidden></p>
      <p data-testid="retention-summary"${state.loadWorkspaceOperations ? " hidden" : ""}>${state.loadWorkspaceOperations ? "" : t("retention.summary", state.retention)}</p>
    </section>
  </main>
  <script type="module" src="/assets/live-review.js"></script>
</body>
</html>`;
}

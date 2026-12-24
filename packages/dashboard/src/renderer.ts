/**
 * Pure browser-safe Dashboard Renderer (`@aicr/dashboard/browser`).
 * Strictly imports ONLY `@aicr/plugin-sdk/browser` and local dictionaries — ZERO `node:*` imports!
 */
import {
  formatLocalizedMessage,
  type AdminContributionView,
  type LocaleCode,
} from "@aicr/plugin-sdk/browser";

import { DASHBOARD_LOCALES } from "./locales.js";

export interface DashboardRenderState {
  readonly locale: LocaleCode;
  readonly activeGeneration: string | null;
  readonly plugins: readonly AdminContributionView[];
  readonly templates: readonly { readonly owner: string; readonly name: string; readonly locales: readonly string[]; readonly parityOk: boolean }[];
  readonly skillSuggestions: readonly { readonly suggestionId: string; readonly kind: string; readonly status: string; readonly rationale: string }[];
  readonly budget: { readonly formal: string; readonly limit: string; readonly settled: string; readonly reserved: string };
  readonly retention: { readonly pending: number; readonly verified: number; readonly days: number };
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
      : state.plugins
          .map(
            (p) => `
      <article class="plugin-card" data-plugin-id="${escapeHtml(p.pluginId)}">
        <h3>${escapeHtml(p.pluginId)} <small>v${escapeHtml(p.version)}</small></h3>
        <ul>
          ${p.fields.map((f) => `<li data-field="${escapeHtml(f.key)}">${escapeHtml(f.key)} (${escapeHtml(f.kind)})</li>`).join("")}
        </ul>
      </article>`,
          )
          .join("\n");

  const templateRows = state.templates
    .map(
      (tpl) =>
        `<tr data-template="${escapeHtml(tpl.owner)}/${escapeHtml(tpl.name)}"><td>${escapeHtml(tpl.owner)}</td><td>${escapeHtml(tpl.name)}</td><td>${escapeHtml(tpl.locales.join(", "))}</td><td>${tpl.parityOk ? "OK" : "MISMATCH"}</td></tr>`,
    )
    .join("");

  const suggestionRows = state.skillSuggestions
    .map(
      (s) =>
        `<li data-suggestion="${escapeHtml(s.suggestionId)}">[${escapeHtml(s.kind)}] ${escapeHtml(s.status)} — ${escapeHtml(s.rationale)} <a href="/api/admin/skills/optimizations/${encodeURIComponent(s.suggestionId)}/diff">Export Diff</a></li>`,
    )
    .join("");

  return `<!doctype html>
<html lang="${escapeHtml(state.locale)}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${t("app.title")}</title>
</head>
<body>
  <header>
    <h1 data-testid="app-title">${t("app.title")}</h1>
    <nav aria-label="Main">
      <a href="#plugins">${t("nav.plugins")}</a>
      <a href="#templates">${t("nav.templates")}</a>
      <a href="#skills">${t("nav.skills")}</a>
      <a href="#knowledge">${t("nav.knowledge")}</a>
      <a href="#budget">${t("nav.budget")}</a>
    </nav>
    <div data-testid="active-generation">${escapeHtml(state.activeGeneration ?? "uninitialized")}</div>
  </header>
  <main>
    <section id="plugins">
      <h2>${t("plugins.title")}</h2>
      ${pluginCards}
    </section>
    <section id="templates">
      <h2>${t("nav.templates")}</h2>
      <table><tbody>${templateRows}</tbody></table>
    </section>
    <section id="skills">
      <h2>${t("nav.skills")}</h2>
      <p data-testid="skill-policy-notice">${t("skills.notice.no_auto_apply")}</p>
      <ul>${suggestionRows}</ul>
    </section>
    <section id="knowledge">
      <h2>${t("nav.knowledge")}</h2>
      <p data-testid="knowledge-policy-notice">${t("knowledge.notice.auto_opt")}</p>
    </section>
    <section id="budget">
      <h2>${t("nav.budget")}</h2>
      <p data-testid="budget-summary">${t("budget.summary", state.budget)}</p>
      <p data-testid="retention-summary">${t("retention.summary", state.retention)}</p>
    </section>
  </main>
</body>
</html>`;
}

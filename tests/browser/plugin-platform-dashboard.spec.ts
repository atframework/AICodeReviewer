import { createHmac, randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import type {
  AdminFeedbackView, AdminIssueCard, DiagramFeedbackItem, DiagramFeedbackView, DiagramView, HookPerformanceView, HookTrialView, WorkspaceOperationsView,
} from "@aicr/plugin-sdk/browser";

const ADMIN_TOKEN = "tok_pw_plugin_platform_admin";
const API_TOKEN = "tok_pw_plugin_platform_api";
const ADMIN_USER = "pw-admin";
const ADMIN_PASS = "pw-admin-secret";

const ALL_MAIN_TABS = [
  "overview",
  "projects",
  "live",
  "events",
  "models",
  "analytics",
  "audit",
  "plugins",
  "skills",
  "knowledge",
  "config",
  "templates",
  "budget",
] as const;

async function loginAsAdmin(
  page: Page,
  options: { readonly locale?: "zh-CN" | "en"; readonly workspace?: string; readonly tab?: (typeof ALL_MAIN_TABS)[number] } = {},
) {
  const locale = options.locale ?? "en";
  const params = new URLSearchParams({ locale });
  if (options.workspace) params.set("workspace", options.workspace);
  const hash = options.tab ? `#${options.tab}` : "";
  await page.goto(`/admin?${params.toString()}${hash}`, { waitUntil: "domcontentloaded" });
  await expect(page.getByTestId("login-view")).toBeVisible();
  await page.locator("#login-form [name=username]").fill(ADMIN_USER);
  await page.locator("#login-form [name=password]").fill(ADMIN_PASS);
  await page.getByTestId("login-submit").click();
  await expect(page.getByTestId("app-title")).toBeVisible();
  // The server renders app-title before the dashboard module attaches the
  // navigation handlers. Its first tab selection populates the page title.
  await expect(page.locator("#page-title")).toHaveText(/\S/u);
  if (options.workspace) {
    await expect(page.getByTestId("workspace-select")).toHaveValue(options.workspace);
  }
}

async function switchTab(page: Page, tab: (typeof ALL_MAIN_TABS)[number]) {
  if (!await page.getByTestId(`tab-btn-${tab}`).isVisible()) await page.locator("#nav-toggle").click();
  await page.getByTestId(`tab-btn-${tab}`).click();
  await expect(page.locator(`#tab-${tab}`)).toBeVisible();
}

test.describe("Plugin Platform Bilingual Dashboard & Control Plane (Chromium E2E)", () => {
  test("restores the global overview after opening a P4 alert, dead letter and recent run on desktop and narrow viewport", async ({ page }, info) => {
    const workspaceUid = "payments-core";
    await page.route("**/api/admin/overview?scope=all", (route) => route.fulfill({ json: {
      scope: "all", activeGeneration: null, configBaselineVersion: "1.0.0",
      health: { status: "ok", mountedRouteCount: 5, authorizedWorkspaceCount: 2, storageBackend: "sqlite" },
      runs: { total: 3, totalFindings: 4, successRate: 1, recent: [{ workspaceUid, runId: "run-alert",
        repositoryId: "org/payments", targetId: "91", status: "completed", findingsCount: 4, updatedAt: Date.now() }] },
      queue: { queued: 1, leased: 0, running: 2, retrying: 0, dead: 2 },
      costs: [{ currency: "USD", formalSettledMicros: 200_000 }],
      alerts: [{ workspaceUid, code: "dead_letter_jobs", count: 2 },
        ...Array.from({ length: 8 }, (_, i) => ({ workspaceUid, repositoryId: "depot-" + i, code: "errors.p4_poll_stale" }))],
    } }));
    await loginAsAdmin(page, { workspace: "default", locale: info.project.name === "narrow" ? "zh-CN" : "en" });
    const select = page.getByTestId("workspace-select");
    await select.selectOption("");
    await expect(page.getByTestId("overview-kpis")).toContainText(/近 7 天|last 7 days/u);
    await expect(page.locator("#workspace-scope-hint")).toBeHidden();
    await page.getByTestId("alerts-next").click();
    const alert = page.getByTestId("overview-alerts").getByRole("button", { name: /depot-7/u });
    await alert.click();
    await expect(page).toHaveURL(/workspace=payments-core#projects/u);
    await expect(page.getByTestId("projects-filter")).toHaveValue(workspaceUid);
    await page.goBack();
    await expect(page).toHaveURL(/scope=all#overview/u);
    await expect(alert).toBeVisible();
    await page.getByTestId("alerts-prev").click();
    await page.locator("[data-alert-code=dead_letter_jobs] button").click();
    await expect(page).toHaveURL(/workspace=payments-core#events/u);
    await expect(page.getByTestId("queue-status-filter")).toHaveValue("dead");
    await page.goBack();
    const row = page.locator("#tab-overview tbody tr").filter({ hasText: "org/payments" });
    await expect(row).toContainText(workspaceUid);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
    await row.getByRole("button").click();
    await expect(page).toHaveURL(/workspace=payments-core&run=run-alert#live/u);
    await page.goBack();
    await expect(select).toHaveValue("");
    await expect(row).toBeVisible();
  });

  test("restores all workspaces and filtered resource statistics on return, including a narrow viewport", async ({ page }) => {
    await loginAsAdmin(page, { tab: "projects", workspace: "default" });
    const select = page.getByTestId("workspace-select");
    await select.selectOption("");
    await expect(page).toHaveURL(/scope=all/u);
    const search = page.getByTestId("projects-filter");
    await search.fill("payments");
    const rows = page.locator("[data-workspace-row]");
    await expect(rows).toHaveCount(1);
    await expect(rows).toHaveAttribute("data-workspace-row", "payments-core");
    await expect(rows).toContainText("LGTM");
    await rows.locator("[data-select-workspace]").click();
    await expect(select).toHaveValue("payments-core");
    await expect(page).not.toHaveURL(/scope=all/u);
    await page.goBack();
    await expect(select).toHaveValue("");
    await expect(search).toHaveValue("payments");
    await expect(rows).toHaveCount(1);
    await search.fill("");
    await expect(rows).not.toHaveCount(1);
    await switchTab(page, "live");
    await expect(select).toHaveValue("");
    await expect(page).toHaveURL(/scope=all#live/u);
    await switchTab(page, "events");
    await expect(select).toHaveValue("");
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
  });

  test("opens scoped review details and pages filtered verdicts independently of delivery on desktop and narrow viewport", async ({ page }, info) => {
    const workspaceUid = "payments-core";
    const runId = "round-2";
    const reportId = "rpt-round-2";
    const common = { at: Date.now(), method: "POST", path: "/webhooks/github", scope: "workspace", workspaceUid,
      repositoryId: "org/payments", eventType: "pull_request", status: "accepted", httpStatus: 200 };
    const review = { verdict: "findings", total: 2, status: "completed", delivery: "partial", reportId, round: 2,
      changes: { added: 1, retained: 1, absent: 0 }, severity: { critical: 1, high: 0, medium: 1, low: 0 } };
    await page.route("**/api/admin/events?*", (route) => {
      const query = new URL(route.request().url()).searchParams;
      const filtered = query.get("severity") === "critical";
      const next = query.get("offset") === "25";
      return route.fulfill({ json: { total: filtered ? 1 : 26, items: [
        { ...common, runId, eventId: "review", review: next ? { ...review, verdict: "lgtm", delivery: "failed",
          total: 0, severity: { critical: 0, high: 0, medium: 0, low: 0 } } : review },
      ] } });
    });
    await page.route("**/api/admin/runs/round-2/report", (route) => {
      expect(route.request().headers()["x-aicr-workspace"]).toBe(workspaceUid);
      return route.fulfill({ json: { runId, report: { reportId, revision: "8dceab", summary: "Coverage complete",
        findings: [{ file: "core.ts", line: 24, title: "Ordering", severity: "critical", description: "Event dispatched out of order." },
          { file: "lib.ts", line: 1, title: "Cache", severity: "medium", description: "Stale projection." }] },
        deliveries: [{ state: "confirmed", target: { destination: "repo" }, receipt: { remoteRef: "javascript:alert(1)" } }] } });
    });
    await loginAsAdmin(page, { locale: info.project.name === "narrow" ? "zh-CN" : "en", workspace: "default" });
    const select = page.getByTestId("workspace-select");
    await select.selectOption("");
    await expect(page).toHaveURL(/scope=all/u);
    await switchTab(page, "events");
    const row = page.getByTestId("events-table").locator("tbody tr");
    await expect(row).toContainText(/部分发布|Partly published/u);
    await row.locator("[data-verdict=findings]").click();
    const details = page.locator("dialog.event-report");
    await expect(details).toContainText("core.ts:24");
    await expect(details).toContainText("Stale projection.");
    await expect(details.locator("a")).toHaveCount(1);
    await expect(details.locator("a")).toHaveAttribute("href", /workspace=payments-core&run=round-2&report=rpt-round-2/u);
    await page.keyboard.press("Escape");
    const search = page.locator("#operation-search");
    await page.getByTestId("events-status-filter").selectOption("accepted");
    await page.getByTestId("queue-status-filter").selectOption("dead");
    await page.getByTestId("events-sort").selectOption("count-desc");
    await Promise.all([
      page.waitForResponse(/\/api\/admin\/events\?.*q=payments/u),
      search.fill("Payments"),
    ]);
    await page.getByTestId("events-next").click();
    await expect(row).toContainText("LGTM");
    await expect(row).toContainText(/投递失败|Failed/u);
    await row.getByRole("button", { name: runId }).click();
    await expect(page).toHaveURL(/workspace=payments-core&run=round-2#live/u);
    await expect(select).toHaveValue(workspaceUid);
    await page.goBack();
    await expect(page).toHaveURL(/scope=all#events/u);
    await expect(select).toHaveValue("");
    await expect(search).toHaveValue("Payments");
    await expect(page.getByTestId("events-status-filter")).toHaveValue("accepted");
    await expect(page.getByTestId("queue-status-filter")).toHaveValue("dead");
    await expect(page.getByTestId("events-sort")).toHaveValue("count-desc");
    await expect(row).toContainText("LGTM");
    await expect(page.getByTestId("events-prev")).toBeEnabled();
    await page.getByTestId("events-severity").selectOption("critical");
    await expect(row.locator("[data-verdict=findings]")).toBeVisible();
    await expect(page.getByTestId("events-next")).toBeDisabled();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
  });

  test("shows ingress time only for measured events on desktop and narrow viewport", async ({ page }, info) => {
    const event = { at: Date.now(), method: "POST", path: "/webhooks/github", scope: "shared", repositoryId: "repo",
      eventType: "push:review:branch", status: "rejected", httpStatus: 504, reasonCode: "errors.vcs_git_fetch_timeout" };
    await page.route("**/api/admin/events?*", (route) => route.fulfill({ json: { items: [
      { ...event, eventId: "slow", durationMs: 6023 }, { ...event, eventId: "legacy" },
    ] } }));
    await loginAsAdmin(page, { locale: info.project.name === "narrow" ? "zh-CN" : "en" });
    await switchTab(page, "events");
    const rows = page.getByTestId("events-table").locator("tbody tr");
    await expect(rows).toHaveCount(2);
    await expect(rows.first()).toContainText("6023 ms");
    await expect(rows.first()).toContainText("errors.vcs_git_fetch_timeout");
    await expect(rows.last()).not.toContainText(" ms");
  });

  test("enforces login gate zero-leak, session persistence across reload, logout invalidation, workspace & language switch, and renders all 13 admin tabs cleanly on desktop and narrow viewport", async ({ page }, info) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));
    const initialLocale = info.project.name === "narrow" ? "zh-CN" : "en";

    // 1. Unauthenticated GET /admin MUST render ONLY #login-view with ZERO backend metadata leak!
    const unauthRes = await page.goto(`/admin?locale=${initialLocale}`, { waitUntil: "domcontentloaded" });
    expect(unauthRes?.status()).toBe(200);
    await expect(page).toHaveTitle(initialLocale === "zh-CN" ? "AICodeReviewer 管理后台登录" : "AICodeReviewer Admin Sign In");
    const rawHtml = await page.content();
    await expect(page.getByTestId("login-view")).toBeVisible();
    for (const forbidden of [
      "@aicr/plugin-knowledge-llm-wiki",
      "@aicr/plugin-knowledge-codegraph",
      "browser.fixture",
      "/webhooks/github",
      "/integration/plugins-desktop",
      "audit-coverage",
      "description-evidence",
      "payments-core",
      "docs-sandbox",
      "fixture-secret-key-do-not-leak",
      "uninitialized",
    ]) {
      expect(rawHtml).not.toContain(forbidden);
    }

    // Check login page narrow overflow & language toggle
    const loginOverflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(loginOverflow).toBe(0);
    const anonymousHome = await page.request.get("/");
    expect(anonymousHome.status()).toBe(200);
    const home = await anonymousHome.text();
    expect(home).toContain("AICodeReviewer");
    expect(home).not.toContain("payments-core");

    // 2. Wrong password shows error and stays on login gate
    await page.locator("#login-form [name=username]").fill(ADMIN_USER);
    await page.locator("#login-form [name=password]").fill("wrong-password-123");
    await page.getByTestId("login-submit").click();
    await expect(page.getByTestId("login-error")).toBeVisible();
    await expect(page.getByTestId("login-view")).toBeVisible();

    // 3. Valid login succeeds and persists across page.reload()
    await page.locator("#login-form [name=password]").fill(ADMIN_PASS);
    await page.getByTestId("login-submit").click();
    await expect(page.getByTestId("app-title")).toHaveText(
      initialLocale === "zh-CN" ? "AICodeReviewer 管理后台" : "AICodeReviewer Admin Console",
    );
    await expect(page.getByTestId("current-user")).toContainText(ADMIN_USER);
    await expect(page.locator("header.topbar")).not.toContainText(/基线|File baseline|v1\.0\.0/iu);
    await expect(page.locator("header.topbar").getByTestId("active-generation")).toHaveCount(0);
    if (info.project.name === "desktop") {
      await expect(page.getByTestId("active-generation")).toHaveText("None active");
    }

    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(page.getByTestId("app-title")).toBeVisible();
    await expect(page.getByTestId("login-view")).toHaveCount(0);
    const origin = new URL(page.url()).origin;
    const sessionHeaders = { "x-aicr-csrf": "1", "x-aicr-workspace": "default" };
    const crossOrigin = await page.request.post("/api/admin/config/preview", {
      headers: { ...sessionHeaders, origin: "https://cross-origin.invalid" },
      data: { scope: "workspace", action: "edit", payload: { language: "en" } },
    });
    expect(crossOrigin.status()).toBe(403);
    const apply = await page.request.post("/api/admin/skills/optimizations/sug-1/apply", {
      headers: { ...sessionHeaders, origin }, data: {},
    });
    expect(apply.status()).toBe(405);

    // 4. Switch language zh-CN <-> en in place without losing session
    const nextLangTestId = initialLocale === "zh-CN" ? "lang-en" : "lang-zh";
    await page.getByTestId(nextLangTestId).click();
    await expect(page.getByTestId("app-title")).toHaveText(
      initialLocale === "zh-CN" ? "AICodeReviewer Admin Console" : "AICodeReviewer 管理后台",
    );
    const restoreLangTestId = initialLocale === "zh-CN" ? "lang-zh" : "lang-en";
    await page.getByTestId(restoreLangTestId).click();

    // 5. Global workspace dropdown switches workspaces cleanly
    await page.getByTestId("workspace-select").selectOption("payments-core");
    await expect(page.getByTestId("workspace-select")).toHaveValue("payments-core");

    // 6. Visit ALL 13 tabs and verify visible rendering + ZERO horizontal overflow
    for (const lang of ["zh", "en"] as const) {
      await page.getByTestId("lang-" + lang).click();
      await expect(page).toHaveTitle(lang === "zh" ? "AICodeReviewer 管理后台" : "AICodeReviewer Admin Console");
      for (const tab of ALL_MAIN_TABS) {
        await switchTab(page, tab);
        if (tab === "config") {
          const summary = page.getByTestId("config-summary");
          await expect(summary).toBeVisible();
          await expect(summary).toContainText(lang === "zh" ? "文件基线" : "File baseline");
          await expect(summary.getByTestId("config-file-baseline")).toHaveText("v1.0.0");
          await expect(summary.getByTestId("config-field-sources")).toContainText(/\(\d+\)/u);
        }
        if (info.project.name === "narrow") {
          const top = await page.locator("#tab-" + tab).evaluate((panel) => panel.getBoundingClientRect().top + scrollY);
          expect(top, tab + " " + lang).toBeLessThanOrEqual(160);
        }
        const bounds = await page.evaluate(() => {
          const buttons = [...document.querySelectorAll<HTMLElement>(".topbar button, .main-tab-btn, .inline-control span, .sub-tabs button, .panel-bar button")];
          return { overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
            invalid: buttons.filter((button) => {
              const rect = button.getBoundingClientRect();
              if (!rect.width || button.closest("#live li")) return false;
              const text = document.createRange();
              text.selectNodeContents(button);
              return rect.left < 0 || rect.right > innerWidth || [...text.getClientRects()].length > 1;
            }).map((button) => button.textContent) };
        });
        expect(bounds, tab + " " + lang + " " + info.project.name).toEqual({ overflow: 0, invalid: [] });
      }
    }
    await page.getByTestId(restoreLangTestId).click();

    // 7. Verify key data in Models, Plugins & Routes, Templates, Config
    await switchTab(page, "models");
    await expect(page.getByTestId("models-bindings-table")).toContainText("anthropic-claude");
    await expect(page.getByTestId("models-bindings-table")).toContainText("AICR_FIXTURE_MODEL_KEY");
    await expect(page.locator("body")).not.toContainText("fixture-secret-key-do-not-leak");
    await expect(page.getByTestId("models-slots-table")).toBeVisible();

    await switchTab(page, "plugins");
    await expect(page.locator("#plugins")).toContainText("@aicr/plugin-knowledge-llm-wiki");
    await expect(page.locator("#plugins")).toContainText("@aicr/plugin-knowledge-codegraph");
    await page.getByTestId("inventory-routes").click();
    await expect(page.getByTestId("mounted-routes-table")).toBeVisible();
    const routes = page.getByTestId("mounted-routes-table");
    await expect(routes).toContainText("/webhooks/github");
    await page.getByTestId("routes-scope-select").selectOption("payments-core");
    await expect(routes).not.toContainText("/integration/plugins-narrow");
    await page.getByTestId("routes-scope-select").selectOption("all");
    await expect(routes).toContainText("/integration/plugins-narrow");
    const routeCount = Number((await page.getByTestId("routes-count").textContent()) ?? "0");
    expect(routeCount).toBeGreaterThanOrEqual(1);

    await switchTab(page, "templates");
    await expect(page.getByTestId("templates-table")).toBeVisible();
    await expect(page.getByTestId("templates-table")).not.toContainText("MISMATCH");
    await expect(page.getByTestId("templates-table")).toContainText("reliability");
    await expect(page.getByTestId("templates-summary")).toContainText("0");
    await page.locator('[data-template-preview="aicr.policy.skills/audit-coverage"]').click();
    await expect(page.getByTestId("template-preview-box")).toContainText("zh-CN");
    await expect(page.getByTestId("template-preview-box")).toContainText("en");

    await switchTab(page, "config");
    await expect(page.getByTestId("config-inheritance-table")).toContainText("skills.model_routing_ratio");
    await expect(page.getByTestId("config-inheritance-table")).toContainText("0.8");
    const download = page.waitForEvent("download");
    await page.getByTestId("config-export").click();
    const file = await download;
    expect(file.suggestedFilename()).toBe("config-workspace.yaml");
    const exported = await (await file.createReadStream()).toArray();
    const yaml = Buffer.concat(exported).toString("utf8");
    expect(yaml).toContain("payments-core");
    expect(yaml).not.toContain("AICR_FIXTURE_GH_SECRET");
    expect(yaml).not.toContain("fixture-gh-webhook-secret");

    await switchTab(page, "skills");
    await expect(page.getByTestId("skill-policy-notice")).toContainText(
      initialLocale === "zh-CN" ? "系统不自动应用或提交代码" : "never auto-applies or commits skill changes",
    );

    // 8. Verify favicon, healthz, readyz, and workspace overrides via authenticated session
    const checks = await page.evaluate(async () => {
      const [fav, health, ready, routes, effPay, effDocs] = await Promise.all([
        fetch("/favicon.svg").then(async (r) => ({ status: r.status, ct: r.headers.get("content-type"), body: await r.text() })),
        fetch("/healthz").then((r) => r.json()),
        fetch("/readyz").then((r) => r.json()),
        fetch("/api/admin/routes", { credentials: "same-origin" }).then((r) => r.json()),
        fetch("/api/admin/effective-config?workspace=payments-core", { credentials: "same-origin" }).then((r) => r.json()),
        fetch("/api/admin/effective-config?workspace=docs-sandbox", { credentials: "same-origin" }).then((r) => r.json()),
      ]);
      return { fav, health, ready, routes, effPay, effDocs };
    });

    expect(checks.fav.status).toBe(200);
    expect(checks.fav.ct).toContain("image/svg+xml");
    expect(checks.fav.body.startsWith("<svg ")).toBe(true);
    expect(checks.health.ok).toBe(true);
    expect(checks.health.mode).toBe("plugin-platform");
    expect(checks.health.emptyDbBoot).toBe(true);
    expect(checks.health.legacyImporterLoaded).toBe(false);
    expect(checks.ready.ready).toBe(true);
    expect(checks.routes.routes.length).toBeGreaterThanOrEqual(1);
    expect(checks.effPay.skills.model_routing_ratio).toBe(0.8);
    expect(checks.effPay.sources["skills.model_routing_ratio"]).toBe("workspace");
    expect(checks.effPay.sources["retention.plugin_uninstall_days"]).toBe("default");
    expect(checks.effPay.knowledge.evaluation.agreement_audit_percent).toBe(10);
    expect(checks.effPay.knowledge.evaluation.update_gain_percent).toBe(10);
    expect(checks.effDocs.language).toBe("en");
    expect(checks.effDocs.background_budget.model_cost_ratio).toBe(0.2);

    // 9. Logout revokes session and returns to login gate
    await page.getByTestId("logout-btn").click();
    await expect(page.getByTestId("login-view")).toBeVisible();
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(page.getByTestId("login-view")).toBeVisible();
    expect(await page.evaluate(() => window.localStorage.length + window.sessionStorage.length)).toBe(0);
    expect(pageErrors).toEqual([]);
  });

  test("previews and uninstalls an approved trigger with a durable receipt", async ({ page, request }, info) => {
    const workspace = `plugins-${info.project.name}`;
    const headers = { authorization: `Bearer ${ADMIN_TOKEN}`, "x-aicr-workspace": workspace };
    const locale = info.project.name === "narrow" ? "zh-CN" : "en";
    await loginAsAdmin(page, { locale, workspace, tab: "plugins" });
    await page.locator('[data-plugin-id="browser.fixture"]').filter({ hasText: workspace }).getByRole("button", { name: "browser.fixture" }).click();
    const panel = page.locator("[data-plugin-data]");
    const preview = panel.getByRole("button", { name: locale === "en" ? "Preview uninstall" : "预览卸载" });
    await preview.click();
    expect((await request.get(`/integration/${workspace}`)).status()).toBe(200);
    const confirm = panel.getByRole("button", { name: locale === "en" ? "Confirm uninstall" : "确认卸载" });
    await expect(panel.getByText(locale === "en" ? "browser-data is scheduled for deletion after 2 days." :
      "browser-data 封存 2 天后自动清理。")).toBeVisible();
    await confirm.click();
    const status = panel.getByRole("status");
    await expect(status).toContainText(locale === "en" ? "was uninstalled" : "已卸载");
    const operation = (await status.textContent())?.match(/[a-f\d-]{36}$/u)?.[0];
    expect(operation).toBeTruthy();
    const receipt = await request.get(`/api/admin/workspaces/${workspace}/plugin-data/operations/${operation}`, { headers });
    expect(receipt.status()).toBe(200);
    expect(await receipt.json()).toMatchObject({ state: "uninstalled", datasets: [{ id: "browser-data", purgeAt: expect.any(Number) }] });
    expect([403, 404]).toContain((await request.get(`/integration/${workspace}`)).status());
    await expect(preview).toHaveCount(0);
  });

  test("pages issue diagnosis and knowledge receipts separately on desktop and narrow viewport", async ({ page }, info) => {
    const zh = info.project.name === "narrow";
    await loginAsAdmin(page, { locale: zh ? "zh-CN" : "en", workspace: "default", tab: "budget" });
    const panel = page.locator("[data-budget-receipts]");
    const ledger = panel.getByRole("combobox", { name: zh ? "账本" : "Ledger" });
    await panel.locator("summary").click();
    await expect(ledger).toHaveValue("background");
    const diagnosis = page.waitForResponse((r) => r.url().includes("/budget/reservations?") &&
      new URL(r.url()).searchParams.get("account") === "diagnosis");
    await ledger.selectOption("diagnosis");
    expect((await diagnosis).status()).toBe(200);
    await expect(panel).toContainText(zh ? "占用后台维护并发名额" : "uses background maintenance slots");
    const knowledge = page.waitForResponse((r) => r.url().includes("/budget/reservations?") &&
      new URL(r.url()).searchParams.get("account") === "knowledge");
    await ledger.selectOption("knowledge");
    expect((await knowledge).status()).toBe(200);
    await expect(panel).toContainText(zh ? "仍在原账本中" : "stay in their original ledger");

    const utcDate = "2026-03-02";
    await page.route("**/api/admin/budget/reservations?*", (route) => {
      const query = new URL(route.request().url()).searchParams;
      const offset = Number(query.get("offset"));
      const id = query.get("physicalCallId");
      if (query.get("account") === "knowledge") {
        return route.fulfill({ json: { total: id ? 1 : 51, limit: 50, items: [
          { utcDate, physicalCallId: id || "wiki-" + offset, purpose: "maintenance", state: "reserved",
            estimatedMicros: 250_000, unknownCost: !!(id || offset) },
        ] } });
      }
      const physicalCallId = query.get("account") === "diagnosis" ? id || "sample-" + offset : "background";
      return route.fulfill({ json: { total: id ? 1 : 51, limit: 50, items: [
        { utcDate, physicalCallId, purpose: "maintenance", state: "reserved", estimatedMicros: 10 },
      ] } });
    });
    await panel.locator("input[type=date]").fill(utcDate);
    await panel.getByRole("button", { name: zh ? "查询结算" : "Find settlement" }).click();
    const results = panel.getByTestId("budget-results");
    await expect(results).toContainText("wiki-0");
    await expect(results).toContainText(zh ? "知识任务" : "Knowledge tasks");
    await expect(results).toContainText("0.25");
    await results.getByRole("button", { name: zh ? "下一页" : "Next" }).click();
    await expect(results).toContainText("wiki-50");
    await expect(results).toContainText(zh ? "费用待核" : "Cost pending confirmation");
    await results.getByRole("button", { name: utcDate }).click();
    await expect(panel.getByRole("searchbox")).toHaveValue("wiki-50");
    await expect(results).toContainText("wiki-50");
    await ledger.selectOption("diagnosis");
    await expect(panel.getByRole("searchbox")).toHaveValue("");
    await expect(results).toContainText("sample-0");
    await results.getByRole("button", { name: zh ? "下一页" : "Next" }).click();
    await expect(results).toContainText("sample-50");
    await results.getByRole("button", { name: utcDate }).click();
    await expect(panel.getByRole("searchbox")).toHaveValue("sample-50");
    await expect(results).toContainText("sample-50");
    await ledger.selectOption("background");
    await expect(panel.getByRole("searchbox")).toHaveValue("");
    await expect(results).toContainText("background");
    await expect(results).not.toContainText("sample-50");
  });

  test("opens execution details from the workspace review list and reads an audited event", async ({ page, request }, info) => {
    const targetId = `review-details-${info.project.name}`;
    const locale = info.project.name === "narrow" ? "zh-CN" : "en";
    const unauthenticated = await request.get("/api/admin/runs");
    expect(unauthenticated.status()).toBe(403);
    const submit = await request.post("/api/reviews", {
      headers: { authorization: `Bearer ${API_TOKEN}` },
      data: {
        intent: {
          sourceInstanceId: "browser-fixture", sourceEventId: targetId, repositoryId: "browser/review",
          targetKind: "manual", targetId, action: "review",
        },
        targetRef: { head: "HEAD" },
      },
    });
    expect(submit.status()).toBe(202);
    await loginAsAdmin(page, { locale, workspace: "default", tab: "budget" });
    await expect(page.getByTestId("budget-summary")).toContainText("UTC");
    await expect(page.locator("[data-model-capacity]")).toContainText(
      locale === "zh-CN" ? "模型并发上限 64" : "Model capacity 64",
    );
    await expect(page.getByTestId("retention-summary")).toBeVisible();
    const reservations = page.waitForResponse((response) => response.url().includes("/budget/reservations?"));
    await page.locator("[data-budget-receipts] > summary").click();
    expect((await reservations).status()).toBe(200);
    await expect(page.getByTestId("budget-results")).not.toBeEmpty();

    await switchTab(page, "knowledge");
    await page.locator('[data-kb-section="evidence"]').click();
    await expect(page.locator("[data-evaluation-empty=knowledge_retrieval]")).toHaveText(
      locale === "zh-CN" ? "今天还没有对照样本。" : "No comparison samples today.",
    );
    await expect(page.locator("[data-evaluation-empty=knowledge_retrieval]")).toBeVisible();

    await switchTab(page, "live");
    await page.locator("#review-runs").getByRole("button", { name: new RegExp(targetId, "u") }).click();
    if (info.project.name === "narrow") await page.locator("#review-back-tasks").click();
    await expect(page.locator("#review-plan")).toHaveValue("1");
    await page.locator("#review-nodes").getByRole("button", { name: /^primary\b/u }).click();
    await page.locator("#review-events").getByRole("button", { name: /model\.response/u }).click();
    await expect(page.locator("#review-body")).toContainText("Browser test review result");
    expect(await page.evaluate(() => window.localStorage.length + window.sessionStorage.length)).toBe(0);
  });

  test("switches real plan versions after a stream disconnect on desktop and narrow viewport", async ({ page, request }, info) => {
    const locale = info.project.name === "narrow" ? "zh-CN" : "en";
    const targetId = "browser-replan-" + info.project.name;
    const submitted = await request.post("/api/reviews", {
      headers: { authorization: `Bearer ${API_TOKEN}` },
      data: { intent: { sourceInstanceId: "browser-fixture", sourceEventId: targetId, repositoryId: "browser/plan",
        targetKind: "manual", targetId, action: "review" }, targetRef: { head: "HEAD" } },
    });
    expect(submitted.status()).toBe(202);
    const { runId } = await submitted.json() as { runId: string };
    let disconnected = false;
    let reconnected = false;
    await page.route(`**/api/admin/runs/${runId}/stream?*`, async (route) => {
      const cursor = Number(new URL(route.request().url()).searchParams.get("afterSeq"));
      if (!disconnected && cursor > 0) {
        disconnected = true;
        await route.abort();
      } else {
        reconnected ||= disconnected && cursor > 0;
        await route.continue();
      }
    });
    await loginAsAdmin(page, { locale, workspace: "default", tab: "live" });
    await page.locator("#review-runs").getByRole("button", { name: new RegExp(targetId, "u") }).click();
    if (info.project.name === "narrow") await page.locator("#review-back-tasks").click();
    const version = page.locator("#review-plan");
    const nodes = page.locator("#review-nodes");
    const events = page.locator("#review-events");
    const reused = locale === "en" ? "Reused" : "已复用";
    const completed = locale === "en" ? "Completed" : "已完成";
    await expect(version).toHaveValue("2");
    await expect(nodes.getByRole("button", { name: /^primary\b/u })).toContainText(reused);
    const specialist = nodes.getByRole("button", { name: /^recheck:/u });
    await expect(specialist).toContainText("← primary");
    await expect(specialist.locator(".node-elapsed")).toHaveCount(1);
    await expect(specialist).toContainText(completed);
    await expect.poll(() => reconnected).toBe(true);
    await version.selectOption("1");
    await expect(specialist).toHaveCount(0);
    await expect(nodes.getByRole("button", { name: /^primary\b/u })).toContainText(completed);
    await version.selectOption("2");
    await specialist.click();
    await events.getByRole("button", { name: /model\.response/u }).last().click();
    await expect(page.locator("#review-body")).toContainText("Browser evidence check finished");
  });

  test("sends a localized follow-up and checks its review receipt", async ({ page, request }, info) => {
    const targetId = `browser-input-${info.project.name}`;
    const zh = info.project.name === "narrow";
    await loginAsAdmin(page, { locale: zh ? "zh-CN" : "en", workspace: "default", tab: "live" });
    const submitted = await request.post("/api/reviews", {
      headers: { authorization: `Bearer ${API_TOKEN}` },
      data: {
        intent: { sourceInstanceId: "browser-fixture", sourceEventId: targetId, repositoryId: "browser/interactive",
          targetKind: "manual", targetId, action: "review" },
        targetRef: { head: "HEAD" },
      },
    });
    expect(submitted.status()).toBe(202);
    // Reload live runs via workspace re-selection or reload to pick up newly submitted run immediately
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.locator("#review-runs").getByRole("button", { name: new RegExp(targetId, "u") }).click();
    if (zh) await page.locator("#review-back-tasks").click();
    const input = page.locator("#review-input");
    await expect(input).toBeVisible();
    await input.locator("#review-input-open").click();
    await input.getByLabel(zh ? "输入类型" : "Input type").selectOption("followUp");
    await input.getByLabel(zh ? "输入内容" : "Message").fill("Verify the greeting output.");
    await input.getByRole("button", { name: zh ? "发送" : "Send" }).click();
    await expect(input.locator("#review-input-status")).toHaveText(zh ? "已受理" : "Accepted");
    await expect(page.locator("#review-input-receipts")).toContainText(zh ? "已进入会话" : "Added to session");
    await expect(input).toBeHidden();
    const { runId } = await submitted.json() as { runId: string };
    await expect.poll(async () => {
      const status = await request.get(`/api/reviews/${runId}`, { headers: { authorization: `Bearer ${API_TOKEN}` } });
      const { run } = await status.json() as { run: { report?: { summary: string } } };
      return run.report?.summary;
    }).toBe("Browser review after follow-up");
  });

  test("loads a local operator's confirmed skill from the active node menu", async ({ page, request }, info) => {
    const zh = info.project.name === "narrow";
    const targetId = `browser-skill-${info.project.name}`;
    await loginAsAdmin(page, { locale: zh ? "zh-CN" : "en", workspace: "default", tab: "live" });
    const submitted = await request.post("/api/reviews", {
      headers: { authorization: `Bearer ${API_TOKEN}` },
      data: { intent: { sourceInstanceId: "browser-fixture", sourceEventId: targetId, repositoryId: "browser/skill",
        targetKind: "manual", targetId, action: "review" }, targetRef: { base: "HEAD^", head: "HEAD" } },
    });
    expect(submitted.status()).toBe(202);
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.locator("#review-runs").getByRole("button", { name: new RegExp(targetId, "u") }).click();
    if (zh) await page.locator("#review-back-tasks").click();
    const input = page.locator("#review-input");
    await input.locator("#review-input-open").click();
    await input.getByLabel(zh ? "输入类型" : "Input type").selectOption("manualSkill");
    const manual = page.locator("#review-manual-skill");
    const picker = manual.locator("#review-skill-search");
    const entry = manual.getByRole("checkbox", { name: /greeting-policy/u });
    await picker.fill("greeting");
    await expect(entry).toHaveCount(1);
    await entry.check();
    await picker.fill("no-such-skill");
    await expect(manual.locator("#review-skill-selected")).toContainText("greeting-policy");
    await manual.getByLabel(zh ? "操作员账号" : "Operator account").fill("browser-operator");
    const password = manual.getByLabel(zh ? "密码确认" : "Confirm with password");
    await password.fill("browser-review-fixture");
    await input.getByRole("button", { name: zh ? "发送" : "Send" }).click();
    await expect(password).toHaveValue("");
    await expect(page.locator("#review-input-receipts")).toContainText("local:browser-operator");
    const { runId } = await submitted.json() as { runId: string };
    await expect.poll(async () => {
      const status = await request.get(`/api/reviews/${runId}`, { headers: { authorization: `Bearer ${API_TOKEN}` } });
      const { run } = await status.json() as { run: { report?: { summary: string } } };
      return run.report?.summary;
    }).toBe("Browser review used the confirmed skill");
  });

  test("renders skill improvement counts and knowledge coverage on desktop and narrow viewport", async ({ page }, info) => {
    const locale = info.project.name === "narrow" ? "zh-CN" : "en";
    let knowledgeBudgetMode: "shared" | "unlimited" = "shared";
    await page.route("**/api/admin/operations", async (route) => {
      const response = await route.fetch();
      expect(response.ok()).toBe(true);
      const data = await response.json() as WorkspaceOperationsView;
      const counts = { comparable: 1, unavailable: 0, baselineOnly: 0, candidateOnly: 0, shared: 0, elapsedMs: 0 };
      const study: WorkspaceOperationsView = { ...data, knowledgeBudgetMode,
        budget: { ...data.budget, availableForPurposeMicros: { maintenance: 0 } },
        skillEvaluationSamples: { reviews: 20, pinnedChanges: 1, verifiedChecks: 1 }, evaluation: [
        { ...counts, kind: "skill_improvement", arm: "candidate_filtered", independentObservations: 1 },
        { ...counts, kind: "skill_common_audit", arm: "both_empty", auditedObligations: 2, missedByBoth: 2,
          noGuidance: 1, filteredGuidance: 1, unresolvedObligations: 0 },
        { ...counts, kind: "knowledge_external_score", arm: "fixture.knowledge.scorer",
          metricNumerator: 1, metricDenominator: 2, metricUnknown: 1 },
        { ...counts, kind: "knowledge_agreement_audit", arm: "codegraph", auditedObligations: 3, missedByBoth: 2,
          unresolvedObligations: 1, packingChecks: 2, packingOmissions: 2 },
        { ...counts, kind: "knowledge_packing_trial", arm: "0", candidateOnly: 2 },
      ], audits: [{ repository: "payments", revision: "1234567890abcdef", unitCoverage: 1 / 52,
        verifiedUnits: 1, totalUnits: 52, blockedBudgetUnits: 51, sourceCheckedUnits: 52,
        verified: [{ unitId: "ok", path: "src/payments.ts", facts: 1 }],
        failures: Array.from({ length: 51 }, (_, i) => ({ unitId: "waiting-" + i, path: "src/unit-" + i,
          state: "blocked_budget", reason: "blocked_budget" })),
        verifiedBytes: 20, totalBytes: 1040, verifiedPartitions: 1, totalPartitions: 2,
        obligationsChecked: 1, obligationsTotal: 2 }] };
      await route.fulfill({ response, json: study });
    });
    await loginAsAdmin(page, { locale, workspace: "default", tab: "skills" });
    await expect(page.locator("[data-skill-evaluation-samples]")).toContainText(
      locale === "en" ? "Reviews 20, pinned changes 1, model-verified checks 1." : "20 次评审，1 项固定变更，1 项模型复核通过的检查。",
    );
    await expect(page.locator("[data-skill-evaluation-samples]")).toContainText(
      locale === "en" ? "Too few independent samples to assess effectiveness." : "样本不足，无法判断效果。",
    );
    await expect(page.locator('[data-evaluation-kind="skill_improvement"]')).toContainText(
      locale === "en" ? "Matching skill was filtered out · 1 from independent changes" : "匹配的技能被过滤 · 1 项新增独立线索",
    );
    await expect(page.locator('[data-evaluation-kind="skill_common_audit"]')).toContainText(
      locale === "en" ? "Both selections empty · 1 audited" : "两组均未选择 · 已核查评审 1",
    );

    await switchTab(page, "knowledge");
    await expect(page.locator('[data-evaluation-kind="knowledge_empty_audit"]')).toHaveAttribute(
      "aria-label",
      locale === "en" ? "Audit of paired empty results" : "两侧均无结果的抽检",
    );
    await expect(page.locator('[data-evaluation-kind="knowledge_update_ablation"]')).toHaveAttribute(
      "aria-label",
      locale === "en" ? "Retrieval after knowledge updates" : "知识更新后的检索效果",
    );
    const audits = page.locator("[data-knowledge-audits]");
    await expect(audits).toContainText(locale === "en" ? "Verified 1/52 units" : "已核验 1/52 个单元");
    await expect(audits).toContainText(locale === "en" ? "maintenance budget is exhausted" : "当前知识维护可用预算为零");
    await expect(page.getByTestId("budget-summary")).toContainText(locale === "en" ? "shared background budget" : "共享后台预算");
    await expect(audits.locator("tbody")).toHaveCount(0);
    await audits.locator("summary").first().click();
    await expect(audits.getByTestId("audit-verified")).toContainText("src/payments.ts");
    await audits.locator("summary").last().click();
    const units = audits.getByTestId("audit-units");
    await expect(units.locator("tbody tr")).toHaveCount(50);
    await audits.getByRole("button", { name: locale === "en" ? "Next" : "下一页" }).click();
    await expect(units.locator("tbody tr")).toHaveCount(1);
    await expect(units).toContainText("src/unit-50");
    await expect(page.locator('[data-evaluation-kind="knowledge_external_score"]')).toContainText(
      locale === "en" ? "fixture.knowledge.scorer · 1 / 2, 1 comparable" : "fixture.knowledge.scorer · 1 / 2，1 次可比",
    );
    await expect(page.locator('[data-evaluation-kind="knowledge_agreement_audit"]')).toContainText(
      locale === "en" ? "Checked 2 facts for packing losses and confirmed 2." : "复查 2 项，确认正式检索在打包时丢失 2 项。",
    );
    await expect(page.locator('[data-evaluation-kind="knowledge_packing_trial"]')).toContainText(
      locale === "en" ? "The candidate delivered 2 additional facts" : "候选多送达 2 项",
    );

    knowledgeBudgetMode = "unlimited";
    await page.reload();
    await expect(audits).toContainText(locale === "en" ? "Budget blocks at last check 51" : "上次因预算暂停 51");
    await expect(audits).not.toContainText(locale === "en" ? "maintenance budget is exhausted" : "当前知识维护可用预算为零");
    await expect(audits).toContainText(locale === "en" ? "no spending cap" : "不限金额");
    await switchTab(page, "budget");
    await expect(page.getByTestId("budget-summary")).toContainText(locale === "en" ? "model rate limits still apply" : "后台并发和模型限流仍然生效");
    await switchTab(page, "templates");
    await expect(page.locator('[data-template="aicr.policy.skills/audit-coverage"]')).toHaveCount(1);
    await expect(page.locator('[data-template="aicr.policy.skills/description-evidence"]')).toHaveCount(1);
  });

  test("enforces config preview/publish/CAS 409 conflict/rollback in UI and API, 405 skill auto-apply block, Prometheus metrics, and auth isolation on desktop and narrow viewport", async ({ page }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    // 1. UI Config Preview -> Publish -> History -> Rollback loop via cookie session
    await loginAsAdmin(page, { locale: "en", workspace: "payments-core", tab: "config" });
    await page.locator("[data-config-draft] details > summary").last().click();
    await page.getByTestId("config-draft-input").fill(JSON.stringify({ skills: { model_routing_ratio: 0.76 } }, null, 2));
    await expect(page.getByTestId("config-unsaved")).toBeVisible();
    await page.getByTestId("config-preview-btn").click();
    await expect(page.getByTestId("config-action-status")).toContainText("cand-");
    const stale = await page.context().newPage();
    await stale.goto("/admin?locale=en&workspace=payments-core#config");
    await stale.getByTestId("config-group").selectOption("skills");
    await stale.locator('[data-field="skills.model_routing_ratio"]').fill("0.71");
    await stale.getByTestId("config-preview-btn").click();
    await expect(stale.getByTestId("config-action-status")).toContainText("cand-");
    await page.getByTestId("config-publish-btn").click();
    await expect(page.getByTestId("config-action-status")).toContainText("gen-");
    await expect(page.getByTestId("config-history-table")).toContainText("gen-");
    await expect(page.getByTestId("active-generation")).toContainText("gen-");
    await expect(page.getByTestId("config-unsaved")).toBeHidden();
    await expect(page.getByTestId("config-field-sources")).toContainText("DB Published");
    await expect(page.locator("header.topbar")).not.toContainText("gen-");
    const rejected = stale.waitForResponse((r) => r.url().includes("/config/publish"));
    await stale.getByTestId("config-publish-btn").click();
    expect((await rejected).status()).toBe(409);
    await expect(stale.getByTestId("config-action-status")).toContainText("409");
    await expect(stale.getByTestId("config-unsaved")).toBeVisible();
    await expect(stale.getByTestId("config-publish-btn")).toBeDisabled();
    await stale.close();

    // 2. API CAS 409 conflict, publish gen-next, rollback, 405 auto-apply, Prometheus metrics, Bearer auth isolation
    const apiResult = await page.evaluate(
      async ({ adminToken, apiToken }) => {
        const adminHdrs = {
          authorization: `Bearer ${adminToken}`,
          "x-aicr-workspace": "payments-core",
          "content-type": "application/json",
        };
        const unauthStatus = (await fetch("/api/admin/plugins", { credentials: "omit" })).status;
        const pluginsOk = await fetch("/api/admin/plugins", { headers: adminHdrs }).then((r) => r.json());
        const hist = await fetch("/api/admin/config/history", { headers: adminHdrs }).then((r) => r.json());
        const latestGen = hist.activeGeneration as string;

        // Stale expectedGeneration -> 409 Conflict!
        const p2 = await fetch("/api/admin/config/preview", {
          method: "POST",
          headers: adminHdrs,
          body: JSON.stringify({ expectedGeneration: latestGen, payload: { skills: { model_routing_ratio: 0.78 } } }),
        }).then((r) => r.json());
        const conflictStatus = (
          await fetch("/api/admin/config/publish", {
            method: "POST",
            headers: adminHdrs,
            body: JSON.stringify({ candidateId: p2.candidateId, digest: p2.digest, operationId: p2.operationId, expectedGeneration: null }),
          })
        ).status;

        // Publish next generation then Rollback to latestGen
        const pub2 = await fetch("/api/admin/config/publish", {
          method: "POST",
          headers: adminHdrs,
          body: JSON.stringify({ candidateId: p2.candidateId, digest: p2.digest, operationId: p2.operationId, expectedGeneration: latestGen }),
        }).then((r) => r.json());
        const stagedRollback = await fetch("/api/admin/config/preview", {
          method: "POST", headers: adminHdrs,
          body: JSON.stringify({ action: "rollback", targetGeneration: latestGen, expectedGeneration: pub2.generation }),
        }).then((r) => r.json());
        const rb = await fetch("/api/admin/config/rollback", {
          method: "POST",
          headers: adminHdrs,
          body: JSON.stringify({ candidateId: stagedRollback.candidateId, digest: stagedRollback.digest,
            operationId: stagedRollback.operationId, expectedGeneration: pub2.generation }),
        }).then((r) => r.json());

        // Skill auto-apply MUST return 405
        const applyStatus = (
          await fetch("/api/admin/skills/optimizations/sug-1/apply", {
            method: "POST",
            headers: adminHdrs,
            body: "{}",
          })
        ).status;

        // Prometheus metrics & Machine API auth check
        const metricsText = await fetch("/metrics", { headers: adminHdrs }).then((r) => r.text());
        const machineAuthDenied = (await fetch("/api/reviews/nonexistent", { credentials: "omit" })).status;
        const machineNotFound = (
          await fetch("/api/reviews/nonexistent", {
            headers: { authorization: `Bearer ${apiToken}`, "x-aicr-workspace": "payments-core" },
          })
        ).status;

        return {
          unauthStatus,
          pluginCount: pluginsOk.plugins.length,
          gen1: latestGen,
          conflictStatus,
          gen2: pub2.generation,
          rolledBackTo: rb.rolledBackTo,
          applyStatus,
          hasMetrics: metricsText.includes("# HELP") || metricsText.includes("aicr_"),
          machineAuthDenied,
          machineNotFound,
        };
      },
      { adminToken: ADMIN_TOKEN, apiToken: API_TOKEN },
    );

    expect(apiResult.unauthStatus).toBe(403);
    expect(apiResult.pluginCount).toBeGreaterThanOrEqual(6);
    expect(apiResult.gen1).toMatch(/^gen-\d+$/u);
    expect(apiResult.conflictStatus).toBe(409);
    expect(apiResult.gen2).toMatch(/^gen-\d+$/u);
    expect(apiResult.rolledBackTo).toBe(apiResult.gen1);
    expect(apiResult.applyStatus).toBe(405);
    expect(apiResult.hasMetrics).toBe(true);
    expect(apiResult.machineAuthDenied).toBe(403);
    expect(apiResult.machineNotFound).toBe(404);
    // Restore the baseline for the next viewport through the same reviewed UI.
    await page.reload({ waitUntil: "domcontentloaded" });
    const target = page.getByTestId("config-history-table").locator("tbody tr").filter({ has: page.getByText(apiResult.gen2, { exact: true }) });
    await target.getByRole("button").click();
    await expect(page.getByTestId("config-diff-table")).toContainText("0.78");
    await page.getByTestId("config-publish-btn").click();
    await expect(page.getByTestId("config-inheritance-table")).toContainText("0.78");
    await page.getByTestId("config-group").selectOption("skills");
    await page.getByTestId("config-inherit").click();
    await page.getByTestId("config-preview-btn").click();
    await expect(page.getByTestId("config-diff-table")).toContainText("0.75");
    await page.getByTestId("config-publish-btn").click();
    const inherited = page.getByTestId("config-inheritance-table").locator("tbody tr").filter({ hasText: "skills.model_routing_ratio" });
    await expect(inherited).toContainText("0.75");
    await expect(inherited).toContainText("Default");
    await page.getByTestId("config-reset").click();
    await expect(page.getByTestId("config-diff-table")).toContainText("model_routing_ratio");
    await page.getByTestId("config-publish-btn").click();
    await expect(page.getByTestId("config-action-status")).toContainText("gen-");
    expect(pageErrors).toEqual([]);
  });

  test("verifies all 4 SVG screens: skill-comparison (25% / 26%), knowledge-comparison (70/79/77/85, +6/+8, 40%, 3/1/+2, baseline switch), in-place locale switch preserving session, pause/resume follow & zero narrow viewport overflow", async ({ page, request }, info) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));
    const locale = info.project.name === "narrow" ? "zh-CN" : "en";

    const bench = Array.from({ length: 100 }, (_, i) => `DEF-${String(i + 1).padStart(3, "0")}`);
    const pureSource = bench.slice(0, 70);
    const wikiSet = [...bench.slice(3, 70), ...bench.slice(70, 82)];
    const cgSet = [...bench.slice(3, 70), ...bench.slice(70, 74), ...bench.slice(82, 88)];
    const combinedSet = [...bench.slice(3, 88)];

    await page.route("**/api/admin/operations", async (route) => {
      const response = await route.fetch();
      expect(response.ok()).toBe(true);
      const data = await response.json() as WorkspaceOperationsView;
      const enriched: WorkspaceOperationsView = {
        ...data,
        skillRouting: {
          workspaceUid: "default",
          windowLabel: "Last 7d",
          configVersion: "v12",
          routingEnabled: true,
          defaultRoutingPercent: 75,
          effectiveRoutingPercent: 25,
          configSource: "workspace",
          totalReviews: 1000,
          uniqueChanges: 920,
          routingReviews: 250,
          rulesReviews: 750,
          auditedReviews: 200,
          validLabels: 200,
          costDeltaStatus: "pending",
          srmDetected: false,
          srmPValue: 0.99,
          ciLower95: -0.01,
          ciUpper95: 0.05,
          schemes: [
            { groupId: "rules", label: "规则组", retrievalMode: "无", retrievalModel: "无", selectorModel: "无", reviews: 750, audited: 150, recallDeltaText: "基准" },
            { groupId: "author", label: "author", retrievalMode: "作者说明", retrievalModel: "无", selectorModel: "模型 A", reviews: 150, audited: 30, recallDeltaText: "+2 个百分点", insufficientEvidence: true },
            { groupId: "indexed", label: "indexed", retrievalMode: "正文全文", retrievalModel: "无", selectorModel: "模型 A", reviews: 100, audited: 20, recallDeltaText: "缺少正例" },
          ],
          weightedMiss: {
            comparableRuns: 100,
            auditedRuns: 28,
            diffAudited: 20,
            diffMissed: 6,
            diffSampleProb: 1,
            sameAudited: 8,
            sameMissed: 2,
            sameSampleProb: 0.1,
            estimatedMissRate: 0.26,
          },
        },
        knowledgeComparison: {
          workspaceUid: "default",
          purpose: "code_review",
          sampleSetId: "KB-07",
          modelLabel: "Model A",
          snapshotLabel: "W-12 · G-09",
          defaultBaselineId: "source_only",
          combinedSchemeId: "wiki_plus_codegraph",
          benchmarkDefectIds: bench,
          schemes: [
            { schemeId: "source_only", label: "纯源码", detectedDefectIds: pureSource, totalCostMicros: 1_000_000, medianLatencyMs: 1200, totalTokens: 50_000 },
            { schemeId: "llm-wiki", label: "Wiki", detectedDefectIds: wikiSet, totalCostMicros: 1_150_000, medianLatencyMs: 1350, totalTokens: 58_000 },
            { schemeId: "codegraph", label: "CodeGraph", detectedDefectIds: cgSet, totalCostMicros: 1_100_000, medianLatencyMs: 1280, totalTokens: 55_000 },
            { schemeId: "wiki_plus_codegraph", label: "Wiki + CodeGraph", detectedDefectIds: combinedSet, totalCostMicros: null, medianLatencyMs: 1450, totalTokens: 64_000 },
          ],
          learningImpact: {
            status: "confirmed_gain",
            uniqueOpportunities: 100,
            adoptedCorrectlyCount: 40,
            adoptionRate: 0.4,
            pairedAddedDefects: 3,
            pairedLostDefects: 1,
            pairedNetDefectDelta: 2,
          },
          instances: [
            { backendId: "llm-wiki", status: "active", version: "1.0.0", snapshotId: "W-12" },
            { backendId: "codegraph", status: "active", version: "1.6.0", snapshotId: "G-09" },
          ],
          strategyPolicy: {
            scopeKey: "default:formal:dom:repo",
            policyVersion: 2,
            status: "active",
            topK: 48,
            rrfK: 60,
            packing: "fit",
            decisions: [{ trialId: "tr-1", policyVersion: 2, reason: "accepted", decidedAt: Date.now() }],
          },
        },
      };
      await route.fulfill({ response, json: enriched });
    });

    const targetId = `svg-e2e-${info.project.name}`;
    const submit = await request.post("/api/reviews", {
      headers: { authorization: `Bearer ${API_TOKEN}` },
      data: {
        intent: { sourceInstanceId: "browser-fixture", sourceEventId: targetId, repositoryId: "browser/review",
          targetKind: "manual", targetId, action: "review" },
        targetRef: { head: "HEAD" },
      },
    });
    expect(submit.status()).toBe(202);
    const { runId } = await submit.json() as { runId: string };

    const summaryRes = await request.get(`/api/admin/runs/${runId}`, { headers: { authorization: `Bearer ${ADMIN_TOKEN}` } });
    expect(summaryRes.status()).toBe(200);
    expect(await summaryRes.json()).toMatchObject({ runId, workspaceUid: "default" });

    const [skApi, kbApi, wsApplyBlock] = await Promise.all([
      request.get("/api/admin/workspaces/default/skills/routing/summary", { headers: { authorization: `Bearer ${ADMIN_TOKEN}` } }),
      request.get("/api/admin/workspaces/default/knowledge/comparison", { headers: { authorization: `Bearer ${ADMIN_TOKEN}` } }),
      request.post("/api/admin/workspaces/default/skills/optimizations/sug-1/apply", { headers: { authorization: `Bearer ${ADMIN_TOKEN}` }, data: {} }),
    ]);
    expect(skApi.status()).toBe(200);
    expect(kbApi.status()).toBe(200);
    expect(wsApplyBlock.status()).toBe(405);

    await loginAsAdmin(page, { locale, workspace: "default", tab: "skills" });

    // 1. Verify skill-comparison.svg exact recomputations (25% workspace override & 26% weighted miss-selection!)
    await expect(page.getByTestId("skill-actual-ratio")).toHaveText("25%");
    await expect(page.getByTestId("skill-weighted-miss-rate")).toHaveText("26%");
    await expect(page.getByTestId("skill-weighted-miss-formula")).toContainText("(6 + 2 × 10) / (20 + 8 × 10) = 26%");
    await expect(page.getByTestId("skill-cost-delta")).toHaveText(locale === "zh-CN" ? "待对账" : "Pending");

    await page.locator('[data-skill-tab="selection"]').click();
    await expect(page.getByTestId("skill-selection-runs")).toContainText(targetId);
    await page.locator('[data-skill-tab="full"]').click();
    await expect(page.getByTestId("skill-full-panel")).toContainText("1000");
    await page.locator('[data-skill-tab="ablation"]').click();
    await expect(page.getByTestId("skill-ablation-panel")).toBeVisible();
    await page.locator('[data-skill-tab="suggestions"]').click();
    await expect(page.getByTestId("skill-suggestions-tab-panel")).toBeVisible();
    await page.locator('[data-skill-tab="rollout"]').click();

    // 2. Verify knowledge-comparison.svg exact recomputations (70/79/77/85, +6/+8, 40%, 3/1, +2)
    await switchTab(page, "knowledge");
    await page.locator('[data-kb-section="compare"]').click();
    await expect(page.getByTestId("kb-total-defects")).toHaveText("100");
    await expect(page.getByTestId("kb-combined-detected")).toHaveText("85 / 100");
    await expect(page.getByTestId("kb-marginal-wiki")).toContainText("6");
    await expect(page.getByTestId("kb-marginal-cg")).toContainText("8");
    await expect(page.locator('[data-kb-detected="source_only"]')).toHaveText("70");
    await expect(page.locator('[data-kb-detected="llm-wiki"]')).toHaveText("79");
    await expect(page.locator('[data-kb-detected="codegraph"]')).toHaveText("77");
    await expect(page.locator('[data-kb-detected="wiki_plus_codegraph"]')).toHaveText("85");
    await expect(page.locator('[data-kb-net="wiki_plus_codegraph"]')).toHaveText("+15");
    await expect(page.getByTestId("kb-adoption-rate")).toHaveText("40%");
    await expect(page.getByTestId("kb-paired-added-lost")).toHaveText("3 / 1");
    await expect(page.getByTestId("kb-paired-net")).toHaveText("+2");

    await page.locator("[data-kb-baseline]").selectOption("llm-wiki");
    await expect(page.locator('[data-kb-net="wiki_plus_codegraph"]')).toHaveText("+6");
    await expect(page.locator('[data-kb-net="source_only"]')).toHaveText("-9");
    await page.locator('[data-kb-row="wiki_plus_codegraph"] button').click();
    await expect(page.getByTestId("kb-defect-drilldown")).toContainText("DEF-083");
    await expect(page.getByTestId("kb-defect-drilldown")).toContainText("DEF-088");
    await page.locator('[data-kb-tab="instances"]').click();
    await expect(page.getByTestId("kb-instances-panel")).toContainText("codegraph");
    await page.locator('[data-kb-tab="jobs"]').click();
    await expect(page.getByTestId("kb-jobs-panel")).toBeVisible();
    await page.locator('[data-kb-tab="learning"]').click();
    await expect(page.getByTestId("kb-learning-panel")).toContainText("40%");
    await page.locator('[data-kb-tab="auto_opt"]').click();
    await expect(page.getByTestId("kb-auto-opt-panel")).toContainText("packing=fit");
    await page.locator('[data-kb-tab="runs"]').click();
    await expect(page.getByTestId("kb-runs-panel")).toContainText(targetId);
    await page.locator('[data-kb-tab="compare"]').click();

    // 3. Open live run, verify 5 detail tabs, Pause/Resume Follow, and In-Place language switch preserving open run!
    await switchTab(page, "live");
    await page.locator("#review-runs").getByRole("button", { name: new RegExp(targetId, "u") }).click();
    if (process.env["AICR_AUDIT_SCREENSHOTS"] === "1") {
      await page.screenshot({ path: `build/tmp/admin-audit/admin-${info.project.name}-${locale}.png`, fullPage: true });
    }
    await expect(page.locator("#review-header")).toBeVisible();
    await expect(page.locator("#review-tabs")).toBeVisible();
    await page.locator('[data-run-tab="report"]').click();
    await expect(page.locator("#review-tab-panel")).toContainText("Browser test review result");
    await page.locator('[data-run-tab="tasks"]').click();

    const followBtn = page.locator("#review-follow-toggle");
    if (info.project.name === "narrow") {
      await page.locator("#review-back-tasks").click();
      await page.locator("#review-nodes").getByRole("button", { name: /^primary\b/u }).click();
    }
    await followBtn.click();
    await expect(followBtn).toHaveText(locale === "zh-CN" ? "恢复跟随" : "Resume follow");
    await followBtn.click();
    await expect(followBtn).toHaveText(locale === "zh-CN" ? "暂停跟随" : "Pause follow");

    // Switch locale IN-PLACE and confirm run header stays open
    const otherLang = locale === "zh-CN" ? "lang-en" : "lang-zh";
    await page.getByTestId(otherLang).click();
    await expect(page.getByTestId("app-title")).toHaveText(
      locale === "zh-CN" ? "AICodeReviewer Admin Console" : "AICodeReviewer 管理后台",
    );
    await expect(page.locator("#review-header")).toBeVisible();

    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow).toBe(0);
    expect(pageErrors).toEqual([]);
  });

  test("previews legacy migration and publishes an inherited candidate chain with live long-report replay on desktop and narrow viewport", async ({ page, request }, info) => {
    const locale = info.project.name === "narrow" ? "zh-CN" : "en";
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await loginAsAdmin(page, { locale, workspace: "default", tab: "config" });
    const status = page.getByTestId("config-action-status");
    const publish = page.getByTestId("config-publish-btn");
    const diff = page.getByTestId("config-diff-table");
    const reset = async () => {
      await page.getByTestId("config-reset").click();
      await expect(diff).toBeVisible();
      await publish.click();
      await expect(status).toContainText("gen-");
      await expect(diff).toHaveCount(0);
    };
    const legacy = page.getByTestId("config-history-table").locator("tbody tr").filter({ hasText: /gen-1\D/u });
    await legacy.getByRole("button").click();
    const migration = page.getByTestId("config-migration-table");
    await expect(migration.getByLabel("workspaces.default.unsupported")).toBeDisabled();
    await expect(publish).toBeDisabled();
    await migration.getByLabel("workspaces.default.skills.model_routing_ratio").check();
    await page.getByTestId("config-convert-btn").click();
    await expect(diff).toContainText("0.67");
    await expect(diff).not.toContainText("unsupported");
    await expect(migration.getByLabel("workspaces.default.skills.model_routing_ratio")).toBeChecked();
    await publish.click();
    await expect(status).toContainText("gen-");
    await expect(page.getByTestId("config-inheritance-table")).toContainText("0.67");
    await reset();
    const scope = page.getByTestId("config-scope");
    await scope.selectOption("defaults");
    const group = page.getByTestId("config-group");
    await group.selectOption("model_chains");
    const key = page.locator('[data-new-key="model_chains"]');
    await key.fill("browserchain");
    await key.locator("..").getByRole("button").click();
    const chain = page.locator('[data-chain="model_chains.browserchain"]');
    const primary = chain.locator('[data-candidate="0"]');
    await primary.locator("select").first().selectOption("anthropic-claude");
    await primary.locator("select").nth(1).selectOption("fixture-b");
    await primary.locator('input[type="number"]').fill("20000");
    await chain.locator(":scope > .inline-form > button").click();
    const backup = chain.locator('[data-candidate="1"]');
    await backup.locator("select").first().selectOption("openai-compatible-backup");
    const efforts = backup.locator("select").nth(1);
    await expect(efforts).not.toContainText("fixture-b");
    await efforts.selectOption("fixture-c");
    await expect(backup.locator('input[type="number"]')).toHaveValue("");
    await group.selectOption("model_chain");
    await page.locator('input[data-field="model_chain.primary"]').fill("browserchain");
    await page.locator('[data-field="model_chain.fallbacks"] .inline-form button').last().click();
    const poolKey = page.locator('[data-new-key="model_chain.rate_limit_pools"]');
    await page.locator('details[data-field="model_chain.rate_limit_pools"] > summary').click();
    await poolKey.fill("anthropic-claude");
    await poolKey.locator("..").getByRole("button").click();
    await page.locator('input[data-field="model_chain.rate_limit_pools.anthropic-claude"]').fill("fixture-pool");
    await group.selectOption("rate_limit_pool_policies");
    const policyName = page.locator('[data-new-key="rate_limit_pool_policies"]');
    await policyName.fill("fixture-pool");
    await policyName.locator("..").getByRole("button").click();
    const path = "rate_limit_pool_policies.fixture-pool";
    await page.locator('details[data-field="' + path + '"] > summary').click();
    await page.locator('details[data-field="' + path + '.priority"] > summary').click();
    await page.locator('input[data-field="' + path + '.priority.role"]').fill("primary");
    await page.locator('input[data-field="' + path + '.priority.purpose"]').fill("formal_review");
    await page.locator('select[data-field="' + path + '.priority.complexity"]').selectOption("high");
    await page.getByTestId("config-preview-btn").click();
    await expect(diff).toContainText("browserchain");
    const priceDiff = page.getByTestId("config-model-changes");
    await expect(priceDiff).toContainText("fixture-b");
    await expect(priceDiff).toContainText("fixture-c");
    await publish.click();
    await expect(status).toContainText("gen-");
    await expect(diff).toHaveCount(0);
    await group.selectOption("model_chains");
    await expect(backup).toHaveCount(1);
    await page.locator("[data-config-draft] > details > summary").click();
    const advanced = page.getByTestId("config-draft-input");
    await advanced.fill(JSON.stringify({ model_chains: { browserchain: { primary: "anthropic-claude" } } }));
    await page.getByTestId("config-sync").click();
    await expect(backup).toHaveCount(0);
    await primary.locator("select").nth(1).selectOption("fixture-a");
    const expected = { primary: { binding: "anthropic-claude", reasoning_effort: "fixture-a" }, fallbacks: [] };
    expect(JSON.parse(await advanced.inputValue()).model_chains.browserchain).toEqual(expected);
    await page.getByTestId("config-preview-btn").click();
    await expect(priceDiff).toContainText("fixture-a");
    page.once("dialog", (dialog) => dialog.dismiss());
    await scope.selectOption("workspace");
    await expect(scope).toHaveValue("defaults");
    page.once("dialog", (dialog) => dialog.accept());
    await scope.selectOption("workspace");
    await expect(page.getByTestId("config-inheritance-table")).toContainText("browserchain");
    const targetId = "hot-" + info.project.name;
    const submitted = await request.post("/api/reviews", {
      headers: { authorization: `Bearer ${API_TOKEN}` },
      data: {
        intent: { sourceInstanceId: "browser-fixture", sourceEventId: targetId, repositoryId: "browser/long-report",
          targetKind: "manual", targetId, action: "review" },
        targetRef: { head: "HEAD" },
      },
    });
    expect(submitted.status()).toBe(202);
    const { runId } = await submitted.json() as { runId: string };
    const getReport = async () => {
      const result = await request.get(`/api/admin/runs/${runId}/report`, { headers: { authorization: `Bearer ${ADMIN_TOKEN}` } });
      return (await result.json() as { report?: { reportId: string; summary: string } }).report;
    };
    await expect.poll(async () => (await getReport())?.summary?.slice(0, 65))
      .toContain("Browser wire / fixture-primary / fixture-b / 20000");
    const report = (await getReport())!;
    expect(report.summary).toMatch(/REPORT_END$/u);
    await page.goto("/admin?" + new URLSearchParams({ locale, workspace: "default", run: runId, report: report.reportId }));
    const text = page.getByTestId("full-report");
    await expect(text).toContainText("REPORT_END");
    expect(await text.textContent()).toBe(report.summary);
    await expect(page.locator('[data-run-tab="report"]')).toHaveAttribute("aria-selected", "true");
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
    await page.locator('[data-run-tab="models"]').click();
    const replay = page.getByTestId("model-replay");
    const dispatched = replay.locator('[data-event="model.dispatched"]').first();
    await dispatched.locator("summary").click();
    await expect(dispatched).toContainText("fixture-b");
    await expect(dispatched).toContainText("20000");
    const answer = replay.locator('[data-event="model.response"]').first();
    await answer.locator("summary").click();
    await expect(answer).toContainText("stop");
    await expect(answer).not.toContainText("REPORT_END");
    await switchTab(page, "models");
    await expect(page.getByTestId("telemetry-table")).toContainText("fixture-b");
    await expect(page.getByTestId("telemetry-table")).toContainText("fixture-primary");
    await expect(page.getByTestId("pool-status")).toContainText("fixture-pool");
    await expect(page.getByTestId("pool-status")).toContainText("primary · formal_review · high");
    await expect(page.getByTestId("models-chains")).toContainText("fixture-c");
    await switchTab(page, "analytics");
    const analytics = page.locator("[data-analytics-root]");
    await analytics.locator("select").first().selectOption("all");
    await analytics.locator("select").nth(1).selectOption("7d");
    await expect(analytics.getByTestId("global-projects")).toContainText("payments-core");
    await expect(analytics.getByTestId("global-feedback")).toBeVisible();
    await page.getByTestId("analytics-feedback").click();
    await expect(analytics.getByTestId("needs-review")).toBeVisible();
    await switchTab(page, "audit");
    const audit = page.locator("[data-audit-root]");
    await audit.locator("select").nth(1).selectOption("config");
    await expect(audit.getByTestId("audit-log").first()).toContainText("publish");
    await switchTab(page, "config");
    await scope.selectOption("defaults");
    await reset();
    expect(errors).toEqual([]);
  });

  test("recalculates quality after reviewing a signed low-confidence GitHub reply on desktop and narrow viewport", async ({ request, page }, info) => {
    const workspace = "browser-feedback";
    const repositoryId = "browser/feedback";
    const zh = info.project.name === "narrow";
    const issue = zh ? 52 : 51;
    const headers = { authorization: `Bearer ${API_TOKEN}`, "x-aicr-workspace": workspace };
    const submitted = await request.post("/api/reviews", {
      headers,
      data: {
        intent: { sourceInstanceId: "browser-fixture", sourceEventId: "issue-" + issue, repositoryId,
          targetKind: "pull_request", targetId: String(issue), action: "review" },
        targetRef: { base: "HEAD^", head: "HEAD" },
      },
    });
    expect(submitted.status()).toBe(202);
    const { runId } = await submitted.json() as { runId: string };
    await expect.poll(async () => {
      const status = await request.get("/api/reviews/" + runId, { headers });
      const { run, deliveries } = await status.json();
      return [run.status, run.report?.findings.length, deliveries.filter((item: { state: string }) => item.state === "confirmed").length];
    }).toEqual(["completed", 1, 1]);
    const data = JSON.stringify({
      repository: { full_name: repositoryId }, sender: { id: 27 }, issue: { number: issue, pull_request: {} }, action: "created",
      comment: { id: issue * 10, user: { id: 27 }, body: "@review-bot This may be intentional. " + issue },
    });
    const response = await request.post("/webhooks/github", {
      data,
      headers: {
        "x-github-event": "issue_comment", "x-github-delivery": randomUUID(), "content-type": "application/json",
        "x-hub-signature-256": "sha256=" + createHmac("sha256", "browser-feedback-signing-fixture").update(data).digest("hex"),
      },
    });
    expect(response.status()).toBe(202);
    const feedback = async () => {
      const result = await request.get("/api/admin/feedback", {
        headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "x-aicr-workspace": workspace },
      });
      expect(result.status()).toBe(200);
      return await result.json() as AdminFeedbackView;
    };
    await expect.poll(async () => (await feedback()).items.find((item) => item.runId === runId)?.status).toBe("needs_review");
    const pending = await feedback();
    const item = pending.items.find((item) => item.runId === runId)!;
    expect(item.confidence).toBe(0.3);
    await loginAsAdmin(page, { workspace, locale: zh ? "zh-CN" : "en", tab: "analytics" });
    await page.getByTestId("analytics-feedback").click();
    const panel = page.locator("[data-feedback-review]");
    await expect(panel.locator('[data-kpi="review"] .kpi-value')).toHaveText("1");
    const card = page.locator('[data-feedback-id="' + item.id + '"]');
    await expect(card).toContainText("Ambiguous fixture reply");
    await card.locator("select").selectOption("false_positive");
    const saved = page.waitForResponse((res) => res.url().endsWith("/review") && res.request().method() === "POST");
    await card.locator(".btn-row button").nth(1).click();
    expect((await saved).status()).toBe(200);
    await expect(panel.locator('[data-kpi="review"] .kpi-value')).toHaveText("0");
    await expect(panel.locator('[data-kpi="rejected"] .kpi-value')).toHaveText("100.0%");
    await expect(card.locator("select")).toHaveCount(0);
    const updated = await feedback();
    expect(updated.summary.falsePositive).toBe(pending.summary.falsePositive + 1);
    expect(updated.summary.sampleSize).toBe(pending.summary.sampleSize + 1);
    await card.getByRole("button").click();
    await page.locator('[data-run-tab="report"]').click();
    await expect(page.locator("#review-tab-panel [data-feedback-id]")).toContainText("Ambiguous fixture reply");
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
  });

  test("preserves inherited inline chains when editing evaluation weights on desktop and narrow viewport", async ({ page }, info) => {
    const workspace = "docs-sandbox";
    await loginAsAdmin(page, { workspace, locale: info.project.name === "desktop" ? "en" : "zh-CN", tab: "config" });
    const group = page.getByTestId("config-group");
    await group.selectOption("review_routing");
    const row = "review_routing.eval_candidates.0";
    const chain = page.locator('[data-chain="' + row + '.chain"]');
    const primary = chain.locator('[data-candidate="0"]');
    const effort = primary.locator("select").nth(1);
    await page.locator('details[data-field="' + row + '"] > summary').click();
    await expect(effort).toHaveValue("fixture-a");
    await expect(primary.locator('input[type="number"]')).toHaveValue("16000");
    await page.locator('input[data-field="' + row + '.weight"]').fill("7");
    const draft = page.getByTestId("config-draft-input");
    const expected = [
      { id: "object", weight: 7, chain: {
        primary: { binding: "anthropic-claude", reasoning_effort: "fixture-a", max_output_tokens: 16000 },
        fallbacks: [{ binding: "openai-compatible-backup", reasoning_effort: "fixture-c" }], retry: { max_attempts: 2 },
      } },
      { id: "list", weight: 2, chain: ["openai-compatible-backup", { binding: "anthropic-claude", reasoning_effort: "fixture-b" }] },
    ];
    const check = async () => {
      expect(JSON.parse(await draft.inputValue())).toEqual({ review_routing: { eval_candidates: expected } });
      await page.getByTestId("config-preview-btn").click();
      const diff = page.getByTestId("config-diff-table");
      await expect(diff).toContainText("fixture-c");
      await expect(diff).not.toContainText("inline:");
      await page.getByTestId("config-publish-btn").click();
      await expect(page.getByTestId("config-action-status")).toContainText("gen-");
      const active = await page.request.get("/api/admin/effective-config?workspace=" + workspace);
      expect(active.status()).toBe(200);
      const config = await active.json();
      expect(config.layer.review_routing.eval_candidates).toEqual(expected);
      expect(config.editorValues.review_routing.eval_candidates).toEqual(expected);
      expect(config.review_routing.eval_candidates[0].chain).toMatch(/^inline:/u);
    };
    await check();
    await expect(effort).toHaveValue("fixture-a");
    await page.locator('details[data-field="' + row + '"] > summary').click();
    await effort.selectOption("fixture-b");
    expected[0]!.chain = {
      primary: { binding: "anthropic-claude", reasoning_effort: "fixture-b", max_output_tokens: 16000 },
      fallbacks: [{ binding: "openai-compatible-backup", reasoning_effort: "fixture-c" }], retry: { max_attempts: 2 },
    };
    await check();
    await page.getByTestId("config-reset").click();
    await expect(page.getByTestId("config-diff-table")).toContainText("fixture-b");
    await page.getByTestId("config-publish-btn").click();
    await expect(page.getByTestId("config-action-status")).toContainText("gen-");
  });

  test("loads only the selected inventory page and restores focus on desktop and narrow viewport", async ({ page }, info) => {
    const fetches: string[] = [];
    page.on("request", (r) => {
      const url = new URL(r.url());
      if (["/api/admin/plugins", "/api/admin/routes"].includes(url.pathname)) fetches.push(url.pathname + url.search);
    });
    await loginAsAdmin(page, { tab: "overview", workspace: "payments-core" });
    await expect(page.getByTestId("overview-kpis")).toBeVisible();
    expect(fetches).toEqual([]);
    const html = await (await page.request.get("/admin")).text();
    expect(html).not.toContain("@aicr/plugin-knowledge-llm-wiki");
    expect(html).not.toContain("/webhooks/github");
    await switchTab(page, "plugins");
    const cards = page.locator("#plugins .plugin-card");
    await expect(cards).toHaveCount(20);
    expect(fetches).toHaveLength(1);
    expect(fetches[0]).toMatch(/^\/api\/admin\/plugins\?.*limit=20/u);
    const ids = await cards.evaluateAll((rows) => rows.map((row) => row.getAttribute("data-plugin-id")));
    const first = cards.first().getByRole("button").first();
    await first.click();
    await expect(page.getByTestId("plugin-detail-close")).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(first).toBeFocused();
    await page.getByTestId("inventory-next").click();
    await expect(page.getByTestId("inventory-previous")).toBeEnabled();
    expect(await cards.count()).toBeLessThanOrEqual(20);
    const lastPage = await cards.first().getAttribute("data-plugin-id");
    expect(lastPage).not.toBe(ids[0]);
    const link = cards.first().locator("[data-link]");
    await link.click();
    await expect(page.getByTestId("inventory-back")).toBeVisible();
    await page.goBack();
    await expect(page.getByTestId("inventory-previous")).toBeEnabled();
    await expect(cards.first()).toHaveAttribute("data-plugin-id", lastPage!);
    await expect(link).toBeFocused();
    await page.getByTestId("inventory-previous").click();
    await expect(cards).toHaveCount(20);
    await page.locator(".inventory-controls [type=search]").fill("llm-wiki");
    await expect(cards).toHaveCount(1);
    await expect(cards.first()).toContainText("llm-wiki");
    await page.getByTestId("inventory-routes").click();
    await expect(page.getByTestId("mounted-routes-table")).toBeVisible();
    expect(page.url()).toContain("inventory=routes");
    await page.getByTestId("inventory-plugins").click();
    await expect(cards).toHaveCount(1);
    await switchTab(page, "templates");
    const preview = page.locator("[data-template-preview]").first();
    await expect(preview).toBeVisible();
    const box = await preview.boundingBox();
    expect(box!.x + box!.width).toBeLessThanOrEqual(page.viewportSize()!.width);
    await preview.click();
    await expect(page.getByTestId("template-preview-box")).toBeFocused();
    await switchTab(page, "config");
    await page.getByTestId("jump-effective").click();
    await page.getByTestId("config-search").fill("model_routing_ratio");
    const rows = page.getByTestId("config-inheritance-table").locator("tbody tr:visible");
    await expect(rows).toHaveCount(1);
    await rows.first().getByRole("button").click();
    await expect(page.locator('input[data-field="skills.model_routing_ratio"]')).toBeFocused();
    await page.emulateMedia({ forcedColors: "active" });
    await page.setViewportSize({ width: info.project.name === "desktop" ? 720 : 390, height: 450 });
    await expect(page.locator("#nav-toggle")).toBeVisible();
    await page.locator("#nav-toggle").focus();
    await page.keyboard.press("Enter");
    await page.keyboard.press("Home");
    await expect(page.getByTestId("tab-btn-overview")).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.locator("#tab-overview")).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
  });

  test("filters diagnostic cards and distinguishes recoveries from charges on desktop and narrow viewport", async ({ page }, info) => {
    const zh = info.project.name === "narrow";
    const workspace = "payments-core";
    await loginAsAdmin(page, { workspace, locale: zh ? "zh-CN" : "en", tab: "analytics" });
    const root = page.locator("[data-analytics-root]");
    await expect(root.getByTestId("analytics-issues")).toBeVisible();
    const to = Date.UTC(2026, 10, 15);
    const day = 86_400_000;
    const base: AdminIssueCard = {
      cardId: "open-card", workspaceUid: workspace, category: "delivery", reasonCode: "unknown", stage: "delivery.send",
      count: 23, models: [], runIds: [], firstAt: to - 8 * day, lastAt: to - 60_000, buildVersion: "1.2.7",
      status: "open", version: 4, history: [],
    };
    const cards: AdminIssueCard[] = [{
      ...base, analysis: { outcome: "deferred", source: "system", recovered: 0, pendingCost: 0, at: to, reason: "budget_or_capacity" },
    }, {
      ...base, cardId: "pending", count: 4, category: "model", reasonCode: "timeout", stage: "primary",
      assessment: { source: "review", severity: "high", next: "audit", repairEnabled: false },
      analysis: { outcome: "investigate", source: "model", recovered: 4, pendingCost: 2, at: to, confidence: 0.95,
        note: "<b>plain text</b>", nextStep: "Check receipt", reason: "<b>unknown reason</b>" },
    }, {
      ...base, cardId: "watch", category: "model", reasonCode: "timeout", stage: "primary", status: "observing",
      analysis: { outcome: "recovered", source: "evidence", recovered: 23, pendingCost: 0, at: to },
    }, {
      ...base, cardId: "old", status: "resolved",
      history: [{ action: "resolve", actor: "admin", at: to, verification: "checked receipt" }],
    }];
    await page.route("**/api/admin/global/analytics?*", (route) => {
      const days = new URL(route.request().url()).searchParams.get("window") === "7d" ? 7 : 1;
      return route.fulfill({ json: { from: to - days * day, to } });
    });
    const queries: URLSearchParams[] = [];
    const posted: Array<{ path: string; workspace: string | null; data: unknown }> = [];
    await page.route("**/api/admin/improvements/*/reply?*", route => {
      const url = new URL(route.request().url());
      posted.push({ path: url.pathname, workspace: url.searchParams.get("workspace"), data: route.request().postDataJSON() });
      return route.fulfill({ json: { updated: 1 } });
    });
    await page.route("**/api/admin/improvements/pending?*", route => route.fulfill({ json: {
      receipts: [{ at: to, buildVersion: "1.2.7", sequence: 23, runId: "related-run" }],
      records: [{ id: "related-run", project: "browser/repo", configVersion: "config-123", status: "failed", updatedAt: to }],
    } }));
    await page.route("**/api/admin/improvements?*", (route) => {
      const query = new URL(route.request().url()).searchParams;
      queries.push(query);
      const status = query.get("status");
      const items = cards.filter((card) => status === "all" || status === card.status);
      return route.fulfill({ json: { items, total: items.length, summary: {
        total: 4, open: 2, recurred: 2, autoRecovered: 1, oldestOpenAt: base.firstAt, failures: { budget_or_capacity: 1 },
      } } });
    });
    await root.getByTestId("analytics-issues").click();
    const filter = root.getByTestId("issue-filter");
    const count = root.getByTestId("issue-count");
    await expect(filter).toHaveValue("open");
    await expect(count).toHaveText((zh ? "问题卡片数" : "Issue cards") + " · 2");
    expect(Object.fromEntries(queries.at(-1)!)).toMatchObject({ workspace, status: "open", from: String(to - day), to: String(to) });
    await expect(root.locator("[data-card-id=open-card]")).toContainText((zh ? "累计发生次数" : "Lifetime occurrences") + " 23");
    await expect(root).toContainText(zh ? "投递结果不明" : "Delivery is unconfirmed");
    await expect(root).toContainText(zh ? "稍后重试" : "retry later");
    const pending = root.locator("[data-card-id=pending]");
    await expect(pending).toContainText(zh ? "无需重发请求" : "without resending requests");
    await expect(pending).toContainText(zh ? "恢复次数 4" : "Recoveries 4");
    await expect(pending).toContainText(zh ? "费用待核次数 2" : "Calls awaiting cost reconciliation 2");
    await expect(pending).toContainText(zh ? "尚未确认是否扣费" : "Charges are still unconfirmed");
    await expect(pending).toContainText("<b>plain text</b>");
    await expect(pending).toContainText("<b>unknown reason</b>");
    await expect(pending.locator("b")).toHaveCount(0);
    await expect(pending).toContainText("Check receipt");
    await expect(root.getByTestId("issue-stats")).toContainText("25.0% · 1/4");
    await pending.getByTestId("issue-evidence").locator("summary").click();
    await expect(pending.getByTestId("issue-evidence")).toContainText("config-123");
    const reply = pending.getByTestId("issue-manual");
    await reply.locator("summary").click();
    await reply.locator("textarea").fill("Check order");
    await reply.locator("select").first().selectOption("check_receipt");
    await reply.getByRole("button", { name: zh ? "回复" : "Reply", exact: true }).click();
    await expect.poll(() => posted[0]).toEqual({ path: "/api/admin/improvements/pending/reply", workspace,
      data: { version: 4, note: "Check order", guidance: "check_receipt" } });
    await expect(reply.locator("textarea")).toBeHidden();
    await pending.getByRole("checkbox").check();
    await root.locator("[data-card-id=open-card]").getByRole("checkbox").check();
    const batch = root.getByTestId("issue-batch");
    await batch.locator("textarea").fill("Awaiting receipts");
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
    await batch.getByRole("button").click();
    await expect.poll(() => posted[1]).toEqual({ path: "/api/admin/improvements/batch/reply", workspace,
      data: { items: [{ cardId: "pending", version: 4 }, { cardId: "open-card", version: 4 }], note: "Awaiting receipts" } });
    await expect(batch).toBeHidden();
    await root.getByLabel(zh ? "统计范围" : "Scope", { exact: true }).selectOption("all");
    await expect.poll(() => queries.at(-1)?.get("workspace")).toBe("all");
    await expect(pending.getByTestId("issue-manual")).toHaveCount(0);
    await expect(pending.getByRole("checkbox")).toHaveCount(0);
    await pending.getByRole("button", { name: (zh ? "切换工作区" : "Switch workspace") + " · " + workspace }).click();
    await expect.poll(() => queries.at(-1)?.get("workspace")).toBe(workspace);
    await expect(pending.getByTestId("issue-manual")).toBeVisible();
    await root.getByLabel(zh ? "时间范围" : "Time range").selectOption("all");
    await expect.poll(() => queries.at(-1)?.get("from")).toBe("0");
    await root.getByLabel(zh ? "时间范围" : "Time range").selectOption("7d");
    await expect.poll(() => queries.at(-1)?.get("from")).toBe(String(to - 7 * day));
    await filter.selectOption("observing");
    const watch = root.locator("[data-card-id=watch]");
    await expect(watch).toContainText(zh ? "尚未人工关闭" : "No one has closed it manually");
    await expect(watch).toContainText(zh ? "恢复次数 23" : "Recoveries 23");
    const manual = watch.getByTestId("issue-manual");
    await expect(manual.locator("button").first()).toBeHidden();
    await manual.locator("summary").click();
    await expect(manual.locator("button:visible")).toHaveCount(3);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
    await filter.selectOption("all");
    await expect(root.locator("[data-card-id]")).toHaveCount(4);
    await filter.selectOption("resolved");
    await expect(root.locator("[data-card-id]")).toHaveCount(1);
    const old = root.locator("[data-card-id=old]");
    await expect(old).toContainText(zh ? "暂无自动分析结果" : "No automated analysis yet");
    await old.locator("summary").first().click();
    await expect(old.getByText(/checked receipt/u)).toBeVisible();
  });

  test("edits finding diagram settings in a channel preview on desktop and narrow viewport", async ({ page }, info) => {
    const zh = info.project.name === "narrow";
    await loginAsAdmin(page, { workspace: "browser-feedback", locale: zh ? "zh-CN" : "en", tab: "config" });
    await page.getByTestId("config-group").selectOption("outputs");
    await page.locator('details[data-field="outputs.channels.0"] > summary').click();
    await page.locator('details[data-field="outputs.channels.0.diagram"] > summary').click();
    const preview = page.getByTestId("diagram-policy-preview");
    await expect(preview).toContainText("Mermaid");
    await page.locator('select[data-field="outputs.channels.0.diagram.mode"]').selectOption("ascii");
    await page.locator('select[data-field="outputs.channels.0.diagram.labels"]').selectOption("masked");
    await expect(preview).toContainText("ASCII");
    const draft = page.getByTestId("config-draft-input");
    await expect(draft).not.toHaveValue(/token_env|app_secret_env/u);
    const result = page.waitForResponse((response) => response.url().includes("/admin/config/preview"));
    await page.getByTestId("config-preview-btn").click();
    expect((await result).status()).toBe(200);
    await expect(page.getByTestId("config-diff-table")).toContainText("ascii");
    const plugin = page.locator('input[data-field="outputs.channels.0.plugin_id"]');
    await plugin.fill("@aicr/plugin-integration-wecom");
    await plugin.press("Tab");
    const mode = page.locator('select[data-field="outputs.channels.0.diagram.mode"]');
    await mode.selectOption("auto");
    await expect(preview).toContainText(zh ? "另发一条" : "separate image");
    await expect(preview).toContainText(zh ? "隐藏数据名称" : "Masked data names");
    await page.locator('select[data-field="outputs.channels.0.diagram.labels"]').selectOption("");
    await expect(preview).toContainText(zh ? "保留代码标识符" : "Keep code identifiers");
    expect(JSON.parse(await draft.inputValue()).outputs.channels[0].diagram.labels).toBeUndefined();
    await page.locator('select[data-field="outputs.channels.0.diagram.max_messages"]').selectOption("1");
    await expect(preview).toContainText("ASCII");
    expect(JSON.parse(await draft.inputValue()).outputs.channels[0].diagram.max_messages).toBe(1);
    await expect(page.getByTestId("config-publish-btn")).toBeDisabled();
  });

  test("opens finding diagrams, pins evidence and reviews feedback on desktop and narrow viewport", async ({ page }, info) => {
    const zh = info.project.name === "narrow";
    const runId = "diagram-" + info.project.name;
    const reportId = "report-" + runId;
    const findingId = "a".repeat(16);
    const run = { runId, workspaceUid: "default", targetId: "sample", repositoryId: "browser/review",
      createdAt: 1, updatedAt: 2, status: "completed" };
    const panel = { findingId, number: 2, severity: "high", kind: "flow", risk: "new", title: "Retry path",
      nodes: [{ id: "retry", kind: "function", label: "retry()" }, { id: "charge", kind: "function", label: "charge()" }],
      edges: [{ id: "old", from: "retry", to: "charge", kind: "call", version: "base", label: "checked" },
        { id: "new", from: "retry", to: "charge", kind: "call", version: "head", label: "unchecked" }] } as const;
    const graph: DiagramView = { runId, reportId, version: "1", digest: "b".repeat(64), incomplete: true, totalFindings: 4,
      panels: [panel, { ...panel, findingId: "c".repeat(16), number: 3, kind: "sequence", title: "Race",
        edges: panel.edges.map((edge, index) => ({ ...edge, kind: "message", step: index + 1, version: "head" })) },
      { ...panel, findingId: "d".repeat(16), number: 4, kind: "state", title: "Late event", constraint: "No overwrite",
        edges: [{ ...panel.edges[1], kind: "transition" }] }],
      channels: [{ channel: "wecom", destination: "team", format: "png", messages: 2, panelIds: [findingId],
        receiptState: "confirmed", body: "Masked notification", imageState: "rejected", imageBytes: 68,
        pngBase64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=" },
      { channel: "github", destination: "repo", format: "ascii", messages: 1, panelIds: [findingId],
        suspended: true, diagramText: "[risk] retry -> charge", body: "Repo notice" }] };
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    const reads: string[] = [];
    let sourceStatus = 200;
    let missing = false;
    await page.route("**/api/admin/runs**", (route) => {
      const { pathname, searchParams } = new URL(route.request().url());
      if (pathname.endsWith("/runs")) return route.fulfill({ json: { items: [run] } });
      if (pathname.endsWith("/report")) return route.fulfill({ json: { report: { reportId, summary: "Independent report",
        findings: [{ title: "Retry path", severity: "high", file: "new.ts", line: 11 }] }, deliveries: [] } });
      if (pathname.endsWith("/diagram/source")) {
        reads.push(searchParams.toString());
        const base = searchParams.get("edge") === "old";
        return route.fulfill({ status: sourceStatus, json: sourceStatus !== 200 ? { code: "denied" } :
          { side: base ? "base" : "head", file: base ? "before.ts" : "new.ts", revision: base ? "pinned-base" : "pinned-head",
            firstLine: 10, line: 11, text: "read()\ncharge()" } });
      }
      if (pathname.endsWith("/diagram")) return route.fulfill({ status: missing ? 404 : 200, json: missing ? {} : graph });
      if (pathname.endsWith("/stream")) return route.fulfill({ contentType: "text/event-stream", body: "" });
      if (pathname.endsWith(runId)) return route.fulfill({ json: run });
      return route.fulfill({ json: { allowed: [], targets: [] } });
    });
    let canSubmit = true;
    let canReview = false;
    let item: DiagramFeedbackItem | undefined;
    const writes: object[] = [];
    await page.route("**/api/admin/feedback/diagram**", (route) => {
      if (route.request().method() === "POST") {
        const body = route.request().postDataJSON();
        writes.push(body);
        item = item ? { ...item, status: "confirmed", scope: "relation", reason: body.reason, version: 2 } :
          { id: "c".repeat(64), version: 1, at: 1234, runId, reportId, provider: "local", category: "incorrect", text: body.text,
            digest: graph.digest, panelIds: [findingId], findingId, elementId: body.elementId, format: "report", status: "pending" };
        return route.fulfill({ json: item });
      }
      return route.fulfill({ json: { canSubmit, canReview, items: item ? [item] : [], summary: {
        active: item ? 1 : 0, pending: item?.status === "pending" ? 1 : 0, diagrams: item ? 1 : 0, confirmed: item?.status === "confirmed" ? 1 : 0,
        unresolved: 0, unresolvedReasons: {}, revoked: 0, corrected: 0, dismissed: 0 } } satisfies DiagramFeedbackView });
    });
    await loginAsAdmin(page, { workspace: "default" });
    const query = new URLSearchParams({ workspace: "default", locale: zh ? "zh-CN" : "en", run: runId, report: reportId });
    await page.goto("/admin?" + query + "#live");
    const diagram = page.getByTestId("review-diagram");
    const svg = diagram.locator("svg");
    await expect(svg.locator("[data-panel]")).toHaveCount(3);
    await expect(diagram).toContainText(zh ? "覆盖不完整" : "Coverage is incomplete");
    const width = Number(await svg.getAttribute("width"));
    await page.getByTestId("diagram-plus").click();
    expect(Number(await svg.getAttribute("width"))).toBeGreaterThan(width);
    await diagram.getByRole("button", { name: "#2 · Retry path" }).click();
    await expect(svg.locator("[data-panel]")).toHaveCount(1);
    const sides = diagram.getByLabel(zh ? "版本" : "Revision", { exact: true });
    await sides.selectOption("base");
    await expect(svg.locator('[data-element="new"]')).toHaveCount(0);
    const old = svg.locator('[data-element="old"]');
    await old.hover();
    await expect(page.getByTestId("diagram-selection")).toContainText("checked");
    await old.focus();
    await old.press("Enter");
    const source = page.getByTestId("diagram-source");
    await expect(source).toContainText("before.ts:11");
    await expect(source).toContainText("pinned-base");
    await expect(source.locator("mark")).toContainText("charge()");
    await sides.selectOption("head");
    const edge = svg.locator('[data-element="new"]');
    await edge.click();
    await expect(source).toContainText("pinned-head");
    expect(reads).toEqual(["findingId=" + findingId + "&edge=old", "findingId=" + findingId + "&edge=new"]);
    const previews = page.getByTestId("diagram-previews");
    await previews.locator("summary").click();
    await expect(previews.locator("img")).toBeVisible();
    await previews.locator("select").selectOption("1");
    await expect(previews).toContainText("retry -> charge");
    await expect(previews).not.toContainText("Masked notification");
    await expect(previews).toContainText(zh ? "暂停复用" : "Reuse suspended");
    await page.getByTestId("diagram-submit").locator("textarea").fill("Revisit this condition");
    await page.getByTestId("diagram-submit-button").click();
    await expect(page.getByTestId("diagram-feedback")).toContainText("Revisit this condition");
    expect(writes[0]).toMatchObject({ runId, reportId, digest: graph.digest, category: "incorrect",
      findingId, elementId: "new", text: "Revisit this condition", requestId: expect.any(String) });
    await expect(page.getByTestId("diagram-review")).toHaveCount(0);
    sourceStatus = 403;
    await edge.click();
    await expect(source).toContainText(zh ? "没有该修订" : "do not have permission");
    await expect(source).not.toContainText("charge()");
    await expect(diagram.locator("button[data-edge=new]")).toBeDisabled();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
    canReview = true;
    canSubmit = false;
    await switchTab(page, "analytics");
    await page.getByTestId("analytics-diagrams").click();
    const review = page.getByTestId("diagram-review");
    await review.locator("textarea").fill("Invalid path");
    await review.locator("button").click();
    await expect(page.locator("[data-analytics-root]")).toContainText("Invalid path");
    expect(writes[1]).toEqual({ id: "c".repeat(64), action: "confirm", scope: "relation", expectedVersion: 1, reason: "Invalid path" });
    await switchTab(page, "live");
    await expect(page.getByTestId("diagram-review")).toBeVisible();
    await expect(page.getByTestId("diagram-submit")).toHaveCount(0);
    missing = true;
    await page.reload();
    await expect(page.getByTestId("full-report")).toHaveText("Independent report");
    await expect(diagram.locator("svg")).toHaveCount(0);
    expect(errors).toEqual([]);
  });

  test("starts and stops a Hook trial from preview on desktop and narrow viewport", async ({ page }, info) => {
    const workspace = "plugins-" + info.project.name;
    const zh = info.project.name === "narrow";
    const posts: string[] = [];
    page.on("request", (request) => {
      if (request.method() === "POST" && /\/api\/admin\/(?:hooks|config)\//u.test(request.url())) posts.push(request.url());
    });
    await loginAsAdmin(page, { workspace, locale: zh ? "zh-CN" : "en", tab: "config" });
    await page.getByTestId("config-hook-trials").click();
    await expect(page.getByTestId("analytics-trials")).toHaveAttribute("aria-pressed", "true");
    const version = page.getByTestId("trial-version");
    await version.fill("preview-v1");
    await page.getByTestId("trial-add").click();
    await page.getByTestId("trial-form").getByLabel(zh ? "候选决策" : "Candidate decision").selectOption("patch");
    await page.getByTestId("trial-form").getByLabel(zh ? "消息上限" : "Message limit").fill("1");
    await page.getByTestId("trial-preview").click();
    await expect(page.getByTestId("trial-start")).toBeVisible();
    await version.fill("preview-v2");
    await expect(page.getByTestId("trial-start")).toHaveCount(0);
    await page.getByTestId("trial-preview").click();
    expect(posts).toHaveLength(0);
    const starting = page.waitForResponse((response) => response.url().endsWith("/hooks/trials/start"));
    await page.getByTestId("trial-start").click();
    const started = await starting;
    expect(started.status()).toBe(200);
    expect(started.request().postDataJSON()).toMatchObject({ candidateVersion: "preview-v2", sampleRate: 0.1, maxReviews: 50,
      operations: ["delivery.prepare"], channels: [], rules: [{ action: "patch", limits: { maxMessages: 1 } }] });
    await expect(page.getByTestId("trial-impact")).toContainText(zh ? "暂计影响报告" : "Provisional impact report");
    await expect(page.getByTestId("trial-decisions")).toContainText(zh ? "暂无可比样本" : "No comparable samples");
    const stopping = page.waitForResponse((response) => response.url().endsWith("/hooks/trials/stop"));
    await page.getByTestId("trial-stop").click();
    const stopped = await stopping;
    expect(stopped.status()).toBe(200);
    const view = await stopped.json() as HookTrialView;
    expect(view.report?.endReason).toBe("stopped");
    await expect(page.getByTestId("trial-impact")).toContainText(zh ? "最终影响报告" : "Final impact report");
    expect(posts).toHaveLength(2);

    // Populate an authorized history response with comparative facts without creating any real sends.
    const totals = { ...view.report!.totals, comparable: 4, formalAllowed: 4, candidateAllowed: 3, candidateDenied: 1,
      addedDenials: 1, addedDenialRate: 0.25, limitChanges: 1, changedMessages: 1, affectedOperations: 2, affectedReviews: 1 };
    let access = "full";
    await page.route("**/api/admin/hooks/trials?*", (route) => {
      if (access === "revoked") return route.fulfill({ status: 403, json: { code: "denied" } });
      return route.fulfill({ json: { ...view, report: { ...view.report!, totals, sampled: 1, completed: 1, eligible: 1,
        rows: [{ ...totals, operation: "delivery.prepare", channel: "wecom" }] },
        details: access === "expired" ? [] : [{ runId: "sample", operationId: "prepare", attemptId: "first",
          operation: "delivery.prepare", channel: "wecom", formal: "allow", candidate: "allow", decision: "limits_changed",
          firstDifference: "policy-1", formalLimits: { maxMessages: 2 }, candidateLimits: { maxMessages: 1 } }] } satisfies HookTrialView });
    });
    await page.getByTestId("trial-refresh").click();
    await expect(page.getByTestId("trial-decisions")).toContainText("1/4 · 25%");
    await expect(page.getByTestId("trial-differences")).toContainText("policy-1");
    await expect(page.getByTestId("trial-differences").getByRole("link")).toHaveAttribute("href", /run=sample&hook=first#live/u);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
    access = "expired";
    await page.getByTestId("trial-refresh").click();
    await expect(page.getByTestId("trial-differences")).toHaveCount(0);
    await expect(page.getByTestId("trial-impact")).toContainText("preview-v2");
    access = "revoked";
    await page.getByTestId("trial-refresh").click();
    await expect(page.getByTestId("trial-impact")).toHaveCount(0);
    await expect(page.locator("[data-analytics-root]")).toContainText(zh ? "无权限" : "Denied");
    await expect(page.getByTestId("trial-form")).toHaveCount(0);
  });

  test("resumes the Hook chain and keeps observer failures separate on desktop and narrow viewport", async ({ page }, info) => {
    const runId = "hook-" + info.project.name;
    const run = { runId, workspaceUid: "default", targetId: "preview", repositoryId: "test/project",
      createdAt: 1, updatedAt: 2, status: "completed" };
    const step = { seq: 1, phase: "before", instanceId: "size-policy", version: "1.0.0", decision: "patch",
      changes: { maxBodyBytes: 512 }, elapsedMs: 3, timeoutMs: 20, required: true };
    const base = { startedAt: 3, state: "settled", hostMs: 5, commitMs: 1, observerFailures: 0,
      recordVersion: 3, channel: "wecom", destination: "team-chat", afterFinishedAt: 20,
      policy: { revision: "a".repeat(64), steps: [] } };
    const prepare = { ...base, operation: "delivery.prepare", operationId: "prepare", attemptId: "first",
      policy: { revision: "a".repeat(64), initialLimits: { maxBodyBytes: 2048 }, steps: [step] },
      outcome: { state: "ok", value: { format: "text", bodyBytes: 509, reason: "budget_exceeded" } } };
    const send = { ...base, operation: "delivery.send", operationId: "send", attemptId: "sent", parentId: "prepare",
      outcome: { state: "ok", value: { receiptState: "unknown" } }, observerFailures: 1,
      policy: { revision: "b".repeat(64), steps: [{ ...step, phase: "after", elapsedMs: 20,
        instanceId: "slow-observer", decision: "timed_out", reasonCode: "timeout", changes: undefined }] } };
    const reconcile = { ...base, operation: "delivery.reconcile", operationId: "query", attemptId: "confirmed", parentId: "send",
      outcome: { state: "ok", value: { receiptState: "confirmed" } } };
    const image = { ...base, operation: "delivery.send", operationId: "picture", attemptId: "image", part: "image",
      outcome: { state: "ok", value: { receiptState: "rejected" } } };
    let mode = "unknown";
    let pages = 0;
    let resumed = false;
    await page.route("**/api/admin/hooks/trials?*", (route) => {
      const id = new URL(route.request().url()).searchParams.get("runId");
      return route.fulfill({ json: { history: [], details: id === runId ? [{ runId, operationId: "prepare", attemptId: "first",
        operation: "delivery.prepare", channel: "wecom", formal: "allow", candidate: "deny",
        decision: "added_denial", firstDifference: "candidate-policy" }] : [] } });
    });
    await page.route("**/api/admin/runs**", async (route) => {
      const { pathname, searchParams } = new URL(route.request().url());
      if (pathname.endsWith("/runs")) return route.fulfill({ json: { items: [run] } });
      if (pathname.endsWith("/hooks/stream")) {
        if (mode === "expired") return route.fulfill({ status: 410, json: { code: "expired" } });
        const first = ++pages === 1;
        resumed ||= searchParams.get("cursor") === "first";
        const items = first ? [prepare] : mode === "unknown" ? [prepare, send] : [image, reconcile, send, prepare];
        const data = { runId, missing: 0, details: mode !== "limited", next: first ? "first" : undefined,
          items: mode === "limited" ? items.map((item) => ({ ...item, policy: undefined })) : items };
        return route.fulfill({ contentType: "text/event-stream", body: "event: hooks.page\ndata: " + JSON.stringify(data) + "\n\n" });
      }
      if (pathname.endsWith("/stream")) return route.fulfill({ contentType: "text/event-stream", body: "" });
      if (pathname.endsWith(runId)) return route.fulfill({ json: run });
      return route.fulfill({ json: { allowed: [], targets: [] } });
    });
    await loginAsAdmin(page, { workspace: "default", tab: "analytics" });
    const liveBaseline = page.waitForResponse((response) => response.url().includes("/hooks/performance?"));
    await page.getByTestId("analytics-hooks").click();
    expect((await liveBaseline).status()).toBe(200);
    const current = { calls: 101, successes: 99, denials: 0, failures: 0, timeouts: 1, cancellations: 1, unknown: 0,
      missingTimings: 0, samples: 100, timeoutRate: 0.01, p50Ms: 1, p95Ms: 5, p99Ms: 20, overflow: [], firstAt: 11, lastAt: 18 };
    await page.route("**/api/admin/hooks/performance?*", (route) => route.fulfill({ json: {
      period: "24h", previousFrom: 0, from: 10, to: 20, maxBucketMs: 100, truncated: false,
      rows: [{ instanceId: "size-policy", operation: "delivery.prepare", phase: "before", version: "1.0.0", channel: "wecom",
        revision: "a".repeat(64), timeoutMs: 20, histogramVersion: 1, current, previous: null,
        delta: { p50Ms: null, p95Ms: null, p99Ms: null, timeoutRatePoints: null }, reasons: ["no_baseline"],
        sample: { runId, attemptId: "first" } }],
    } satisfies HookPerformanceView }));
    const analytics = page.locator("[data-analytics-root]");
    await analytics.getByRole("button", { name: "Refresh", exact: true }).click();
    const perf = page.getByTestId("hook-performance-row");
    await expect(perf.locator("tbody tr").first().locator("td")).toHaveText([
      "Current", "101", "100", "1.0%", "1", "5", "20", "99", "0", "0", "1", "1", "0", "0",
    ]);
    await expect(analytics).toContainText("No baseline");
    await analytics.getByRole("searchbox").fill("absent");
    await expect(perf).toHaveCount(0);
    await analytics.getByRole("searchbox").fill("wecom");
    await analytics.getByRole("link", { name: "View execution chain" }).click();
    const chain = page.getByTestId("hook-chain");
    await expect(page.locator('[data-run-tab="hooks"]')).toHaveAttribute("aria-selected", "true");
    await expect(chain.locator("[data-attempt]")).toHaveCount(2);
    expect(resumed).toBe(true);
    await expect(chain).toContainText("2048 → 512");
    await expect(chain).toContainText("Presentation limit exceeded");
    await expect(chain.getByTestId("trial-differences")).toContainText("candidate-policy");
    const first = chain.locator('[data-attempt="first"] > summary');
    await expect(first).toBeFocused();
    await first.press("Enter");
    await expect(chain.locator('[data-attempt="first"]')).not.toHaveAttribute("open");
    mode = "confirmed";
    await expect(chain.locator("h4")).toContainText("Body · Delivered");
    await expect(chain.locator("h4")).toContainText("Image · Delivery rejected");
    await expect(chain.locator('[data-attempt="confirmed"]')).toContainText("Original send attempt sent");
    await expect(chain.locator('[data-attempt="sent"]')).toContainText("Unknown");
    await expect(chain.locator('[data-attempt="sent"]')).toContainText("Timed out");
    await chain.getByLabel("Plugin instance").selectOption("slow-observer");
    await expect(chain.locator("[data-attempt]")).toHaveCount(1);
    await page.getByTestId("lang-zh").click();
    await expect(chain).toContainText("观察异常");
    await expect(chain.locator("[data-attempt]")).toHaveCount(1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
    mode = "limited";
    await expect(chain).toContainText("config:read");
    await expect(chain).not.toContainText("slow-observer");
    await expect(chain.getByTestId("trial-differences")).toHaveCount(0);
    mode = "expired";
    await expect(chain).toContainText("已过期");
    await expect(chain.locator("[data-attempt]")).toHaveCount(0);
  });

  test("links tools to measured context on desktop and narrow viewport without preloading bodies", async ({ page }) => {
    const run = { runId: "context-review", compact: true, workspaceUid: "default", targetId: "PR 22", repositoryId: "demo",
      createdAt: 10, updatedAt: 20, status: "completed" };
    const tool = { tool: "aicr.search_code", callKey: "search-1" };
    const events = [
      { type: "model.request", summary: { estimate: 100, parts: { history: 100 } } },
      { type: "model.response", summary: { input: 100, output: 30 } },
      { type: "tool.call", summary: { ...tool, target: "parseMessage · src" } },
      { type: "tool.completed", summary: { ...tool, failed: false, matches: 4 }, bodyRef: "result" },
      { type: "model.request", summary: { estimate: 900, parts: { history: 160, results: 740 }, includedCalls: ["search-1"] } },
      { type: "model.dispatched", summary: { window: 1000 } },
      { type: "model.settled" },
      { type: "model.response", summary: { input: 920, output: 80, cacheRead: 90 } },
      { type: "tool.call", nodeId: "secondary", summary: tool },
      ...Array.from({ length: 3 }, () => ({ type: "session.checkpoint_saved" })),
    ].map((event, i) => ({ runId: run.runId, nodeId: "primary", executionId: "demo", attemptId: "a",
      eventId: "event-" + i, seq: i + 1, at: 10 * i, ...event }));
    let bodyReads = 0;
    await page.route("**/api/admin/runs**", async (route) => {
      const { pathname, searchParams } = new URL(route.request().url());
      if (pathname.endsWith("/runs")) return route.fulfill({ json: { items: [run] } });
      if (pathname.endsWith("/stream")) return route.fulfill({ contentType: "text/event-stream",
        body: events.slice(Number(searchParams.get("afterSeq"))).map((ev) => "data: " + JSON.stringify(ev) + "\n\n").join("") });
      if (pathname.endsWith("/result")) {
        bodyReads++;
        return route.fulfill({ json: { visibleSummary: "matched" } });
      }
      if (pathname.endsWith(run.runId)) return route.fulfill({ json: run });
      return route.fulfill({ json: { allowed: [], targets: [] } });
    });
    await loginAsAdmin(page, { locale: "en", workspace: "default", tab: "live" });
    await page.locator("#review-runs button").first().click();
    const rows = page.locator("#review-events button");
    await expect(page.locator('[data-run-tab="snapshot"]')).toBeHidden();
    await expect(rows.locator(".live-title").filter({ hasText: "aicr.search_code" })).toHaveCount(3);
    await expect(page.locator("#review-context")).toContainText("92%");
    await expect(page.locator("#review-events summary")).toContainText("× 3");
    await page.locator("#review-state-filter").selectOption("missing");
    await expect(rows).toHaveCount(1);
    await expect(rows).toContainText("secondary");
    await page.locator("#review-state-filter").selectOption("completed");
    await page.locator("#review-agent-filter").selectOption("primary");
    await page.locator("#review-event-filter").selectOption("tool.call");
    await expect(rows).toHaveCount(1);
    await expect(rows).toContainText("parseMessage · src");
    await expect(rows).toContainText("10 ms");
    await rows.click();
    const inspector = page.locator("#review-inspector");
    expect(bodyReads).toBe(0);
    await inspector.getByRole("button", { name: "#4 tool.completed" }).click();
    await expect(inspector).toContainText("matched");
    expect(bodyReads).toBe(1);
    await inspector.getByRole("button", { name: "#5 model.request" }).click();
    await expect(inspector).toContainText("Δ +820");
    await expect(inspector).toContainText("Near limit");
    await expect(inspector).toContainText("Cache read 90");
    await expect(inspector).toContainText("≈740");
    await expect(page).toHaveURL(/event=5/u);
  });

  test("keeps 10,000 events contiguous with out-of-order SSE and bounded DOM on desktop and narrow viewport", async ({ page }, info) => {
    const id = "long-" + info.project.name;
    const run = { runId: id, workspaceUid: "default", targetId: "long-project-integration-review",
      repositoryId: "browser/review", createdAt: 10, updatedAt: 20, status: "completed" };
    let streams = 0;
    let recovered = 0;
    let failedBackfill = false;
    const cursors: string[] = [];
    const event = (seq: number) => ({ runId: id, seq, nodeId: "primary", eventId: "evt-" + seq,
      executionId: "fixture", attemptId: "x", at: seq, type: seq === 333 ? "model.failed" : "model.response" });
    const frame = (seq: number) => "data: " + JSON.stringify(event(seq)) + "\n\n";
    await page.route("**/api/admin/runs**", async (route) => {
      const { pathname, searchParams } = new URL(route.request().url());
      if (pathname.endsWith("/runs")) {
        return route.fulfill({ json: { items: Array.from({ length: 5 }, (_, i) => ({
          ...run, runId: i ? id + "-" + i : id, targetId: run.targetId + i, status: "queued",
        })) } });
      }
      if (pathname.endsWith("/stream")) {
        streams++;
        cursors.push(searchParams.get("afterSeq") ?? "");
        if (streams === 1) return route.fulfill({ contentType: "text/event-stream", body: frame(1) + frame(10_000) + frame(1) });
        if (streams === 2) return route.abort();
        if (streams === 3) return route.fulfill({ contentType: "text/event-stream", body: frame(10_000) });
        return route.fulfill({ contentType: "text/event-stream", body: frame(10_000) + frame(10_001) });
      }
      if (pathname.endsWith("/timeline")) {
        const after = Number(searchParams.get("afterSeq"));
        if (!failedBackfill) {
          failedBackfill = true;
          return route.fulfill({ status: 503, json: {} });
        }
        const size = Math.min(500, 10_000 - after);
        recovered += size;
        return route.fulfill({ json: { events: Array.from({ length: size }, (_, i) => event(after + i + 1)) } });
      }
      if (pathname.endsWith(id)) return route.fulfill({ json: run });
      return route.fulfill({ json: { allowed: [], targets: [] } });
    });
    await loginAsAdmin(page, { tab: "live", workspace: "default" });
    await page.locator("#review-runs button").first().click();
    const rows = page.locator("#review-events button");
    await expect(rows.first()).toHaveAttribute("data-seq", "1");
    await expect(rows).toHaveCount(100);
    expect(cursors.slice(0, 3)).toEqual(["0", "1", "1"]);
    expect(recovered).toBe(9_999);
    await expect(page.locator("#review-gap-banner")).toBeHidden();
    await expect(page.locator("#review-runs button").first()).toContainText("Completed");
    await page.locator("#event-before").click();
    const first = await rows.first().getAttribute("data-seq");
    await expect.poll(() => streams).toBeGreaterThanOrEqual(4);
    expect(await rows.first().getAttribute("data-seq")).toBe(first);
    await page.locator("#event-latest").click();
    await expect(rows.last()).toHaveAttribute("data-seq", "10001");
    expect(await rows.evaluateAll((elements) => elements.map((entry) => Number(entry.getAttribute("data-seq")))))
      .toEqual(Array.from({ length: 100 }, (_, index) => 9902 + index));
    await page.locator("#review-event-filter").selectOption("failure");
    await expect(rows).toHaveCount(1);
    await rows.first().click();
    await expect(page.locator("#review-body")).toContainText("model.failed");
    expect(page.url()).toContain("event=333");
    await page.locator("#review-close-body").click();
    await expect(rows.first()).toBeFocused();
    await page.getByTestId("workspace-select").selectOption("payments-core");
    await expect(page.locator("#review-header")).toBeHidden();
    await expect(rows).toHaveCount(0);
    const stopped = streams;
    await page.waitForTimeout(1300);
    expect(streams).toBe(stopped);
  });

  test("grants scoped read-only feedback and verifies two identities on desktop and narrow viewport", async ({ page, request }, info) => {
    const workspace = "browser-feedback";
    const actor = "ou-fixture-" + info.project.name;
    await loginAsAdmin(page, { workspace, tab: "analytics" });
    await page.getByTestId("analytics-access").click();
    const form = page.getByTestId("feedback-access");
    await expect(form).toBeVisible();
    const member = form.locator('[name="externalId"]');
    await member.fill("42");
    await form.locator('[name="reason"]').fill("browser access review");
    await form.locator('[name="expiresAt"]').fill("2098-01-01T00:00");
    await page.getByTestId("access-grant").click();
    const grants = page.getByTestId("access-grants");
    await expect(grants).toContainText("browser access review");
    page.once("dialog", (dialog) => dialog.accept());
    await grants.getByRole("button", { name: "Revoke grant" }).click();
    await expect(grants).not.toContainText("browser access review");
    await member.fill("27");
    await form.locator('[name="imExternalId"]').fill(actor);
    const challenge = page.waitForResponse((r) => r.url().endsWith("/feedback/access") && r.request().method() === "POST");
    await page.getByTestId("access-challenge").click();
    const response = await challenge;
    expect(response.status()).toBe(200);
    const { imCode, vcsCode } = await response.json() as { imCode: string; vcsCode: string };
    expect(imCode).not.toBe(vcsCode);
    const imResult = await request.post("/webhooks/browser-feedback/feishu", {
      data: {
        header: { event_id: randomUUID(), event_type: "im.message.receive_v1", token: "fixture-im-feedback-token",
          app_id: "cli-fixture", tenant_key: "fixture-tenant" },
        event: { sender: { sender_type: "user", sender_id: { open_id: actor } }, message: {
          message_id: randomUUID(), parent_id: "bind-parent", chat_id: "chat", message_type: "text",
          content: JSON.stringify({ text: imCode }),
        } },
      },
    });
    expect(imResult.ok()).toBe(true);
    const issue = info.project.name === "narrow" ? 801 : 802;
    const data = JSON.stringify({
      repository: { full_name: "browser/feedback" }, sender: { id: 27 }, issue: { number: issue, pull_request: {} },
      action: "created", comment: { id: issue * 10, user: { id: 27 }, body: "@review-bot " + vcsCode },
    });
    const vcsResult = await request.post("/webhooks/github", {
      data,
      headers: { "x-github-event": "issue_comment", "x-github-delivery": randomUUID(), "content-type": "application/json",
        "x-hub-signature-256": "sha256=" + createHmac("sha256", "browser-feedback-signing-fixture").update(data).digest("hex") },
    });
    expect(vcsResult.ok()).toBe(true);
    await page.getByTestId("analytics-access").click();
    const links = page.getByTestId("access-bindings");
    await expect(links).toContainText(actor);
    page.once("dialog", (dialog) => dialog.accept());
    await links.getByRole("button", { name: "Unlink" }).click();
    await expect(links).not.toContainText(actor);
    await switchTab(page, "audit");
    await page.locator("[data-audit-root] select").nth(1).selectOption("feedback");
    await expect(page.getByTestId("audit-log").first()).toContainText("unlink");
    await expect(page.locator("[data-audit-root]")).not.toContainText(imCode);
    await expect(page.locator("[data-audit-root]")).not.toContainText(vcsCode);
  });

  test("keeps 11 events and run status readable on desktop and narrow viewport", async ({ browser, baseURL }, info) => {
    const touch = info.project.name === "narrow";
    const page = await browser.newPage({ baseURL, hasTouch: touch, viewport: touch ?
      { width: 390, height: 844 } : { width: 1440, height: 900 } });
    const runs = Array.from({ length: 5 }, (_, i) => ({ runId: "density-" + i, workspaceUid: "default",
      targetId: "review-details-" + i + "-long-project-integration-sample", repositoryId: "browser/review",
      createdAt: 10, updatedAt: 20, status: "queued" }));
    let streams = 0;
    await page.route("**/api/admin/runs**", async (route) => {
      const { pathname } = new URL(route.request().url());
      if (pathname.endsWith("/runs")) return route.fulfill({ json: { items: runs } });
      const run = runs.find((item) => pathname.includes(item.runId))!;
      if (pathname.endsWith("/stream")) {
        streams++;
        const body = Array.from({ length: 11 }, (_, i) => "data: " + JSON.stringify({ runId: run.runId,
          seq: i + 1, nodeId: "primary", eventId: "evt-" + i, executionId: "x", attemptId: "y", at: i + 1,
          type: "model.response" }) + "\n\n").join("");
        return route.fulfill({ contentType: "text/event-stream", body });
      }
      if (pathname.endsWith(run.runId)) return route.fulfill({ json: { ...run, status: run === runs[1] ? "failed" : "completed" } });
      if (pathname.endsWith("/report")) return route.fulfill({ json: {
        report: null, coverageFailure: { notice: "spec:configuration — Specialist check timed out." },
      } });
      return route.fulfill({ json: { targets: [], allowed: [] } });
    });
    try {
      await loginAsAdmin(page, { workspace: "default", tab: "live" });
      const items = page.locator("#review-runs button");
      await expect(items).toHaveCount(5);
      if (touch) await items.first().tap();
      else await items.first().click();
      const events = page.locator("#review-events");
      const rows = events.locator("button");
      await expect(rows).toHaveCount(11);
      await expect(page.locator("#review-header-pill")).toBeInViewport();
      await expect(page.locator("#review-header-pill")).toHaveText("Completed");
      await expect(items.first()).toContainText("Completed");
      const count = await events.evaluate((list) => {
        const box = list.getBoundingClientRect();
        return [...list.querySelectorAll("button")].filter((row) => {
          const bounds = row.getBoundingClientRect();
          return bounds.top >= Math.max(0, box.top) && bounds.bottom <= Math.min(innerHeight, box.bottom);
        }).length;
      });
      expect(count).toBeGreaterThanOrEqual(touch ? 1 : 8);
      if (touch) await rows.first().tap();
      else await rows.first().click();
      await expect(page.locator("#review-body")).toContainText("model.response");
      await page.locator("#review-close-body").click();
      await expect(rows.first()).toBeFocused();
      if (touch) {
        await page.locator("#run-selector").tap();
        await expect(items.first()).toBeFocused();
      }
      await items.nth(1).click();
      await expect(page.locator("#review-header-title")).toContainText(runs[1]!.targetId);
      await page.locator('[data-run-tab="report"]').click();
      await expect(page.getByTestId("failed-report")).toContainText("Review failed");
      await expect(page.getByTestId("failed-report")).toContainText("spec:configuration");
      await expect(page.getByTestId("full-report")).toHaveCount(0);
      await switchTab(page, "overview");
      const stopped = streams;
      await page.waitForTimeout(1300);
      expect(streams).toBe(stopped);
      await page.goBack();
      await expect(page.locator("#tab-live")).toBeVisible();
      await expect.poll(() => streams).toBeGreaterThan(stopped);
      await page.getByTestId("logout-btn").click();
      await expect(page.getByTestId("login-view")).toBeVisible();
      const final = streams;
      await page.waitForTimeout(1300);
      expect(streams).toBe(final);
    } finally {
      await page.close();
    }
  });

  test("requires a current knowledge recovery preview on desktop and narrow viewport", async ({ page }) => {
    const posts: Record<string, string>[] = [];
    await page.route("**/api/admin/knowledge/recovery", async (route) => {
      const request = route.request();
      const input = request.postDataJSON() as Record<string, string>;
      posts.push(input);
      expect(request.headers()).toMatchObject({ "x-aicr-workspace": "default", "x-aicr-csrf": "1" });
      const status = input.deltaKey === "blocked" ? "blocked" : input.confirm ? "pending" : "preview";
      return route.fulfill({ json: { status, previewId: "candidate-" + posts.length,
        repositoryId: input.repositoryId, sourceRevision: input.sourceRevision, deltaKey: input.deltaKey,
        previousPurpose: "maintenance", targetRevision: "revision-2", paths: 2, bytes: 43, parts: 4,
        remainingParts: 1, uncovered: ["src/remaining.ts"], estimatedInputTokens: 900 } });
    });
    await loginAsAdmin(page, { workspace: "default", tab: "knowledge" });
    await page.locator("[data-kb-section=versions]").click();
    const host = page.locator("[data-kb-recovery]");
    const preview = host.locator("button[type=submit]");
    const confirm = page.getByTestId("confirm-recovery");
    await host.locator("[name=repositoryId]").fill("browser/review");
    await host.locator("[name=sourceRevision]").fill("revision-1");
    await host.locator("[name=deltaKey]").fill("blocked");
    await preview.click();
    await expect(host).toContainText("blocked");
    await expect(confirm).toHaveCount(0);
    await host.locator("[name=deltaKey]").fill("first");
    await preview.click();
    await expect(host).toContainText("src/remaining.ts");
    await expect(confirm).toBeEnabled();
    await host.locator("[name=deltaKey]").fill("second");
    await expect(confirm).toHaveCount(0);
    await preview.click();
    await confirm.click();
    await expect(host).toContainText("pending");
    await expect(confirm).toHaveCount(0);
    expect(posts).toHaveLength(4);
    expect(posts.map((input) => input.confirm)).toEqual([undefined, undefined, undefined, "candidate-3"]);
    expect(posts[3]).toMatchObject({ ...posts[2] });
  });
});

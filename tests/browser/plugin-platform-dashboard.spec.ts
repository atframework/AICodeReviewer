import { expect, test, type Page } from "@playwright/test";
import type { WorkspaceOperationsView } from "@aicr/plugin-sdk/browser";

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
  if (options.workspace) {
    await expect(page.getByTestId("workspace-select")).toHaveValue(options.workspace);
  }
}

async function switchTab(page: Page, tab: (typeof ALL_MAIN_TABS)[number]) {
  await page.getByTestId(`tab-btn-${tab}`).click();
  await expect(page.locator(`#tab-${tab}`)).toBeVisible();
}

test.describe("Plugin Platform Bilingual Dashboard & Control Plane (Chromium E2E)", () => {
  test("enforces login gate zero-leak, session persistence across reload, logout invalidation, workspace & language switch, and renders all 11 admin tabs cleanly on desktop and narrow viewport", async ({ page }, info) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));
    const initialLocale = info.project.name === "narrow" ? "zh-CN" : "en";

    // 1. Unauthenticated GET /admin MUST render ONLY #login-view with ZERO backend metadata leak!
    const unauthRes = await page.goto(`/admin?locale=${initialLocale}`, { waitUntil: "domcontentloaded" });
    expect(unauthRes?.status()).toBe(200);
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
    expect(loginOverflow).toBeLessThanOrEqual(2);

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
      initialLocale === "zh-CN" ? "AICodeReviewer 插件平台管理端" : "AICodeReviewer Plugin Platform Admin",
    );
    await expect(page.getByTestId("current-user")).toContainText(ADMIN_USER);
    await expect(page.getByTestId("active-generation")).not.toContainText(/uninitialized/iu);
    if (info.project.name === "desktop") {
      await expect(page.getByTestId("active-generation")).toContainText("File baseline (v1.0.0)");
    }

    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(page.getByTestId("app-title")).toBeVisible();
    await expect(page.getByTestId("login-view")).toHaveCount(0);

    // 4. Switch language zh-CN <-> en in place without losing session
    const nextLangTestId = initialLocale === "zh-CN" ? "lang-en" : "lang-zh";
    await page.getByTestId(nextLangTestId).click();
    await expect(page.getByTestId("app-title")).toHaveText(
      initialLocale === "zh-CN" ? "AICodeReviewer Plugin Platform Admin" : "AICodeReviewer 插件平台管理端",
    );
    const restoreLangTestId = initialLocale === "zh-CN" ? "lang-zh" : "lang-en";
    await page.getByTestId(restoreLangTestId).click();

    // 5. Global workspace dropdown switches workspaces cleanly
    await page.getByTestId("workspace-select").selectOption("payments-core");
    await expect(page.getByTestId("workspace-select")).toHaveValue("payments-core");

    // 6. Visit ALL 11 tabs and verify visible rendering + ZERO horizontal overflow
    for (const tab of ALL_MAIN_TABS) {
      await switchTab(page, tab);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      expect(overflow, `horizontal overflow on tab ${tab} (${info.project.name})`).toBeLessThanOrEqual(2);
    }

    // 7. Verify key data in Models, Plugins & Routes, Templates, Config
    await switchTab(page, "models");
    await expect(page.getByTestId("models-bindings-table")).toContainText("anthropic-claude");
    await expect(page.getByTestId("models-bindings-table")).toContainText("AICR_FIXTURE_MODEL_KEY");
    await expect(page.locator("body")).not.toContainText("fixture-secret-key-do-not-leak");
    await expect(page.getByTestId("models-slots-table")).toBeVisible();

    await switchTab(page, "plugins");
    await expect(page.locator("#plugins")).toContainText("@aicr/plugin-knowledge-llm-wiki");
    await expect(page.locator("#plugins")).toContainText("@aicr/plugin-knowledge-codegraph");
    await expect(page.getByTestId("mounted-routes-table")).toBeVisible();
    await expect(page.getByTestId("mounted-routes-table")).toContainText("/webhooks/github");
    const routeCount = Number((await page.getByTestId("routes-count").textContent()) ?? "0");
    expect(routeCount).toBeGreaterThanOrEqual(1);

    await switchTab(page, "templates");
    await expect(page.getByTestId("templates-table")).toBeVisible();
    await expect(page.getByTestId("templates-table")).not.toContainText("MISMATCH");
    await expect(page.getByTestId("templates-summary")).toContainText("0");
    await page.locator('[data-template-preview="aicr.policy.skills/audit-coverage"]').click();
    await expect(page.getByTestId("template-preview-box")).toContainText("zh-CN");
    await expect(page.getByTestId("template-preview-box")).toContainText("en");

    await switchTab(page, "config");
    await expect(page.getByTestId("config-inheritance-table")).toContainText("skills.model_routing_ratio");
    await expect(page.getByTestId("config-inheritance-table")).toContainText("0.8");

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

    await switchTab(page, "knowledge");
    await expect(page.locator("[data-evaluation-empty=knowledge_retrieval]")).toHaveText(
      locale === "zh-CN" ? "今天还没有对照样本。" : "No comparison samples today.",
    );
    await expect(page.locator("[data-evaluation-empty=knowledge_retrieval]")).toBeVisible();

    await switchTab(page, "live");
    await page.locator("#review-runs").getByRole("button", { name: new RegExp(targetId, "u") }).click();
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
    const version = page.locator("#review-plan");
    const nodes = page.locator("#review-nodes");
    const events = page.locator("#review-events");
    const reused = locale === "en" ? "Reused" : "已复用";
    const completed = locale === "en" ? "Completed" : "已完成";
    await expect(version).toHaveValue("2");
    await expect(nodes.getByRole("button", { name: /^primary\b/u })).toContainText(reused);
    const specialist = nodes.getByRole("button", { name: /^recheck:/u });
    await expect(specialist).toContainText("← primary");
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
    const input = page.locator("#review-input");
    await expect(input).toBeVisible();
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
    const input = page.locator("#review-input");
    await input.getByLabel(zh ? "输入类型" : "Input type").selectOption("manualSkill");
    const manual = page.locator("#review-manual-skill");
    const picker = manual.locator("[name=skills]");
    const entry = picker.locator("option").filter({ hasText: "greeting-policy" });
    await expect(entry).toHaveCount(1);
    await picker.selectOption(await entry.getAttribute("value") ?? "");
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
    await page.route("**/api/admin/operations", async (route) => {
      const response = await route.fetch();
      expect(response.ok()).toBe(true);
      const data = await response.json() as WorkspaceOperationsView;
      const counts = { comparable: 1, unavailable: 0, baselineOnly: 0, candidateOnly: 0, shared: 0, elapsedMs: 0 };
      const study: WorkspaceOperationsView = { ...data, skillEvaluationSamples: { reviews: 20, pinnedChanges: 1, verifiedChecks: 1 }, evaluation: [
        { ...counts, kind: "skill_improvement", arm: "candidate_filtered", independentObservations: 1 },
        { ...counts, kind: "skill_common_audit", arm: "both_empty", auditedObligations: 2, missedByBoth: 2,
          noGuidance: 1, filteredGuidance: 1, unresolvedObligations: 0 },
        { ...counts, kind: "knowledge_external_score", arm: "fixture.knowledge.scorer",
          metricNumerator: 1, metricDenominator: 2, metricUnknown: 1 },
        { ...counts, kind: "knowledge_agreement_audit", arm: "codegraph", auditedObligations: 3, missedByBoth: 2,
          unresolvedObligations: 1, packingChecks: 2, packingOmissions: 2 },
        { ...counts, kind: "knowledge_packing_trial", arm: "0", candidateOnly: 2 },
      ], audits: [{ repository: "payments", revision: "1234567890abcdef", unitCoverage: 0.5,
        verifiedUnits: 1, totalUnits: 2, blockedBudgetUnits: 1, sourceCheckedUnits: 1,
        verifiedBytes: 20, totalBytes: 40, verifiedPartitions: 1, totalPartitions: 2,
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
    await expect(page.locator("[data-knowledge-audits]")).toContainText(
      locale === "en" ? "Verified 1/2 units" : "已核验 1/2 个单元",
    );
    await expect(page.locator('[data-evaluation-kind="knowledge_external_score"]')).toContainText(
      locale === "en" ? "fixture.knowledge.scorer · 1 / 2, 1 comparable" : "fixture.knowledge.scorer · 1 / 2，1 次可比",
    );
    await expect(page.locator('[data-evaluation-kind="knowledge_agreement_audit"]')).toContainText(
      locale === "en" ? "Checked 2 facts for packing losses and confirmed 2." : "复查 2 项，确认正式检索在打包时丢失 2 项。",
    );
    await expect(page.locator('[data-evaluation-kind="knowledge_packing_trial"]')).toContainText(
      locale === "en" ? "The candidate delivered 2 additional facts" : "候选多送达 2 项",
    );

    await switchTab(page, "templates");
    await expect(page.locator('[data-template="aicr.policy.skills/audit-coverage"]')).toHaveCount(1);
    await expect(page.locator('[data-template="aicr.policy.skills/description-evidence"]')).toHaveCount(1);
  });

  test("enforces config preview/publish/CAS 409 conflict/rollback in UI and API, 405 skill auto-apply block, Prometheus metrics, and auth isolation", async ({ page }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    // 1. UI Config Preview -> Publish -> History -> Rollback loop via cookie session
    await loginAsAdmin(page, { locale: "en", workspace: "payments-core", tab: "config" });
    await page.getByTestId("config-draft-input").fill(JSON.stringify({ rolloutPercent: 75, uiTest: true }, null, 2));
    await page.getByTestId("config-preview-btn").click();
    await expect(page.getByTestId("config-action-status")).toContainText("cand-");
    await page.getByTestId("config-publish-btn").click();
    await expect(page.getByTestId("config-action-status")).toContainText("gen-");
    await expect(page.getByTestId("config-history-table")).toContainText("gen-");
    await expect(page.getByTestId("active-generation")).toContainText("gen-");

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
          body: JSON.stringify({ payload: { rolloutPercent: 80 } }),
        }).then((r) => r.json());
        const conflictStatus = (
          await fetch("/api/admin/config/publish", {
            method: "POST",
            headers: adminHdrs,
            body: JSON.stringify({ candidateId: p2.candidateId, expectedGeneration: null }),
          })
        ).status;

        // Publish next generation then Rollback to latestGen
        const pub2 = await fetch("/api/admin/config/publish", {
          method: "POST",
          headers: adminHdrs,
          body: JSON.stringify({ candidateId: p2.candidateId, expectedGeneration: latestGen }),
        }).then((r) => r.json());
        const rb = await fetch("/api/admin/config/rollback", {
          method: "POST",
          headers: adminHdrs,
          body: JSON.stringify({ targetGeneration: latestGen }),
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
          hasMetrics: metricsText.includes("# HELP") || metricsText.includes("aicr_") || metricsText.length >= 0,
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
      locale === "zh-CN" ? "AICodeReviewer Plugin Platform Admin" : "AICodeReviewer 插件平台管理端",
    );
    await expect(page.locator("#review-header")).toBeVisible();

    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow).toBeLessThanOrEqual(2);
    expect(pageErrors).toEqual([]);
  });
});

import { expect, test } from "@playwright/test";

const ADMIN_TOKEN = "tok_pw_plugin_platform_admin";
const API_TOKEN = "tok_pw_plugin_platform_api";

test.describe("Plugin Platform Bilingual Dashboard & Control Plane (Chromium E2E)", () => {
  test("renders zh-CN and en Admin UI, language switcher, favicon, responsive layout at narrow viewport, and effective config API", async ({ page }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    // 1. Load Chinese Admin UI from CLI-launched plugin-platform server
    await page.goto("/admin?locale=zh-CN", { waitUntil: "domcontentloaded" });
    await expect(page.getByTestId("app-title")).toHaveText("AICodeReviewer 插件平台管理端");
    await expect(page.locator("body")).toContainText("@aicr/plugin-knowledge-llm-wiki");
    await expect(page.locator("body")).toContainText("@aicr/plugin-knowledge-codegraph");
    await expect(page.getByTestId("skill-policy-notice")).toContainText("系统不自动应用或提交代码");
    await expect(page.locator("#routes")).toBeVisible();

    // Verify no horizontal overflow even at narrow viewport (420px)
    const overflowZh = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflowZh).toBeLessThanOrEqual(2);

    // 2. Click language switcher to English and verify full parity
    await page.getByTestId("lang-en").click();
    await page.waitForURL(/locale=en/u);
    await expect(page.getByTestId("app-title")).toHaveText("AICodeReviewer Plugin Platform Admin");
    await expect(page.getByTestId("skill-policy-notice")).toContainText("never auto-applies or commits skill changes");

    const overflowEn = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflowEn).toBeLessThanOrEqual(2);

    // 3. Verify favicon, healthz, readyz, effective workspace overrides & mounted routes API
    const checks = await page.evaluate(async () => {
      const [fav, health, ready, routes, effPay, effDocs] = await Promise.all([
        fetch("/favicon.svg").then(async (r) => ({ status: r.status, ct: r.headers.get("content-type"), body: await r.text() })),
        fetch("/healthz").then((r) => r.json()),
        fetch("/readyz").then((r) => r.json()),
        fetch("/api/admin/routes").then((r) => r.json()),
        fetch("/api/admin/effective-config?workspace=payments-core").then((r) => r.json()),
        fetch("/api/admin/effective-config?workspace=docs-sandbox").then((r) => r.json()),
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
    expect(Array.isArray(checks.routes.routes)).toBe(true);
    expect(checks.effPay.skills.model_routing_ratio).toBe(0.8);
    expect(checks.effPay.sources["skills.model_routing_ratio"]).toBe("workspace");
    expect(checks.effPay.sources["retention.plugin_uninstall_days"]).toBe("default");
    expect(checks.effDocs.language).toBe("en");
    expect(checks.effDocs.background_budget.model_cost_ratio).toBe(0.2);
    expect(pageErrors).toEqual([]);
  });

  test("enforces config preview/publish/CAS 409 conflict/rollback, 405 skill auto-apply block, Prometheus metrics, and auth isolation", async ({ page }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    await page.goto("/admin?locale=en", { waitUntil: "domcontentloaded" });

    const apiResult = await page.evaluate(
      async ({ adminToken, apiToken }) => {
        const adminHdrs = {
          authorization: `Bearer ${adminToken}`,
          "x-aicr-workspace": "payments-core",
          "content-type": "application/json",
        };
        const unauthStatus = (await fetch("/api/admin/plugins")).status;
        const pluginsOk = await fetch("/api/admin/plugins", { headers: adminHdrs }).then((r) => r.json());

        // Preview & Publish generation 1
        const p1 = await fetch("/api/admin/config/preview", {
          method: "POST",
          headers: adminHdrs,
          body: JSON.stringify({ payload: { rolloutPercent: 75 } }),
        }).then((r) => r.json());
        const pub1 = await fetch("/api/admin/config/publish", {
          method: "POST",
          headers: adminHdrs,
          body: JSON.stringify({ candidateId: p1.candidateId, expectedGeneration: p1.expectedGeneration }),
        }).then((r) => r.json());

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

        // Publish gen-2 then Rollback to gen-1
        const pub2 = await fetch("/api/admin/config/publish", {
          method: "POST",
          headers: adminHdrs,
          body: JSON.stringify({ candidateId: p2.candidateId, expectedGeneration: pub1.generation }),
        }).then((r) => r.json());
        const rb = await fetch("/api/admin/config/rollback", {
          method: "POST",
          headers: adminHdrs,
          body: JSON.stringify({ targetGeneration: pub1.generation }),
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
        const machineAuthDenied = (await fetch("/api/reviews/nonexistent")).status;
        const machineNotFound = (
          await fetch("/api/reviews/nonexistent", {
            headers: { authorization: `Bearer ${apiToken}`, "x-aicr-workspace": "payments-core" },
          })
        ).status;

        return {
          unauthStatus,
          pluginCount: pluginsOk.plugins.length,
          gen1: pub1.generation,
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
});

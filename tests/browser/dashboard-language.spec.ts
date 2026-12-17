import { expect, test } from "@playwright/test";

test.describe("dashboard language in a zh-HK browser", () => {
  test.use({ locale: "zh-HK" });

  test("selects the browser language, switches live, and remembers the selection", async ({ page }) => {
    await page.goto("/dashboard");
    await expect(page.locator("html")).toHaveAttribute("lang", "zh-TW");
    await expect(page.getByRole("button", { name: "登入", exact: true })).toBeVisible();

    await page.getByLabel("使用者名稱").fill("admin");
    await page.getByLabel("密碼").fill("browser-test-password");
    await page.getByRole("button", { name: "登入", exact: true }).click();
    const overview = page.locator(".tab[data-tab=overview]");
    await expect(overview).toBeVisible();
    await overview.focus();
    await expect(overview).toBeFocused();
    await overview.press("ArrowRight");
    await expect(page.locator(".tab[data-tab=live]")).toHaveAttribute("aria-selected", "true");
    await page.getByText("程式碼搜尋", { exact: true }).click();
    const search = page.locator("#tab-search");
    await expect(search.getByRole("row", { name: /快取快照命中率/u })).toBeVisible();
    await expect(search.locator("#search-summary .stat-card").filter({ hasText: "快取快照命中率" })).toContainText("1 / 2");
    await expect(search.getByRole("row", { name: /增量建置涵蓋率/u })).toBeVisible();

    await page.locator("#dashboard-language").selectOption("fr");
    await expect(page.locator("html")).toHaveAttribute("lang", "fr");
    await expect(search.getByRole("row", { name: /Taux de succès des instantanés/u })).toBeVisible();
    await expect(search.getByRole("row", { name: /Couverture de l’indexation incrémentale/u })).toBeVisible();
    await page.locator(".tab[data-tab='config']").click();
    await expect(page.locator("#config-nav").getByRole("button", { name: "Fournisseurs", exact: true })).toBeVisible();
    await page.locator("#dashboard-language").selectOption("es");
    await expect(page.locator("#config-nav").getByRole("button", { name: "Proveedores", exact: true })).toBeVisible();

    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("lang", "es");
    await expect(page.locator("#dashboard-language")).toHaveValue("es");
    await page.locator("#dashboard-language").selectOption("");
    await expect(page.locator("html")).toHaveAttribute("lang", "zh-TW");
    await expect(page.locator("#dashboard-language")).toHaveValue("");
  });
});

test("all tab controls fit a narrow viewport with long labels", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 800 });
  await page.goto("/dashboard");
  await page.fill("#username", "admin");
  await page.fill("#password", "browser-test-password");
  await page.click("#login-form button[type=submit]");
  await page.selectOption("#dashboard-language", "fr");
  const tabs = page.locator(".tab[data-tab]");
  await expect(tabs.first()).toBeVisible();
  for (const tab of await tabs.all()) {
    await tab.click();
    await expect(tab).toHaveAttribute("aria-selected", "true");
    await expect(page.locator("#tab-" + await tab.getAttribute("data-tab"))).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth),
      await tab.innerText()).toBeLessThanOrEqual(0);
  }
});

test("tries the next browser language before falling back to English", async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "languages", { configurable: true, value: ["ar-EG", "ja-JP"] });
  });
  await page.goto("/");
  await expect(page.locator("html")).toHaveAttribute("lang", "ja");
  await expect(page.getByRole("button", { name: "ログイン", exact: true })).toBeVisible();

  await page.evaluate(() => {
    Object.defineProperty(navigator, "languages", { configurable: true, value: ["ar-EG"] });
    window.dispatchEvent(new Event("languagechange"));
  });
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  await expect(page.getByRole("button", { name: "Sign In", exact: true })).toBeVisible();
});

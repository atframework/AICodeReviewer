/**
 * P6 browser gate (A14/U-series): drives the management UI in Chromium against
 * the real CLI server (playwright.config.ts webServer → start-fixture.mjs).
 *
 * Selector contract (grounded against the live fixture, 2026-09-14):
 * - dashboard login: #username/#password/#login-form; tabs: .tab[data-tab]
 * - config shell: #config-nav button (page nav), #config-status (revision bar),
 *   #config-main (page body), #config-editor (drawer host, hidden until open)
 * - drawer: .cfg-drawer-title, fields [data-field-id="<page>:<path>"] with a
 *   single input/select/textarea control; optional fields start absent behind
 *   a "Set value" button; actions "Save"/"Cancel"/"Close"/
 *   "Copy as new database config"
 * - conflict: .cfg-panel-conflict with "Keep my changes and retry" /
 *   "Reload latest"
 */
import { once } from "node:events";
import { createServer } from "node:http";
import { test, expect, type Page, type Locator, type APIRequestContext } from "@playwright/test";

const ADMIN = { username: "admin", password: "browser-test-password" };

async function login(page: Page): Promise<void> {
  await page.goto("/dashboard");
  await page.fill("#username", ADMIN.username);
  await page.fill("#password", ADMIN.password);
  await page.click("#login-form button[type=submit]");
  await expect(page.locator(".tab[data-tab='config']")).toBeVisible();
}

async function openConfigTab(page: Page, navLabel?: string): Promise<void> {
  await page.click(".tab[data-tab='config']");
  await expect(page.locator("#config-nav button", { hasText: "Providers" })).toBeVisible();
  if (navLabel !== undefined) {
    await page.click(`#config-nav button:has-text("${navLabel}")`);
  }
}

async function bearerToken(page: Page): Promise<string> {
  return page.evaluate(() => {
    const token = localStorage.getItem("aicr_token");
    if (token === null) throw new Error("dashboard token missing");
    return token;
  });
}

async function apiLogin(request: APIRequestContext): Promise<string> {
  const response = await request.post("/api/admin/login", { data: ADMIN });
  expect(response.status()).toBe(200);
  const body = (await response.json()) as { token?: string };
  expect(typeof body.token).toBe("string");
  return body.token as string;
}

interface ConfigView {
  head: { activeRevision: number } | null;
  fileDigest: string;
}

test("code search statistics from the real Admin endpoint declare process scope", async ({ page }) => {
  await login(page);
  const response = page.waitForResponse(resp => new URL(resp.url()).pathname === "/api/admin/stats/search");
  await page.locator(".tab[data-tab='search']").click();
  expect((await response).status()).toBe(200);
  const panel = page.locator("#tab-search");
  await panel.getByLabel("Window").selectOption("process");
  await expect(panel.getByRole("status")).toContainText("since this server process started");
  await expect(panel.getByRole("row", { name: /Snapshot hit rate/ })).toBeVisible();
  await expect(panel.getByRole("row", { name: /Snapshot miss rate/ })).toBeVisible();
  await expect(panel.getByRole("row", { name: /Cached index size/ })).toBeVisible();
  const storedResponse = page.waitForResponse(resp => new URL(resp.url()).searchParams.get("mode") === "window");
  await panel.getByLabel("Window").selectOption("1");
  expect((await storedResponse).status()).toBe(200);
  await expect(panel.getByRole("status")).toContainText("Recorded activity");
  await expect(panel.getByRole("row", { name: /Current cache inventory/ })).toContainText("Unavailable");
  const workspaceResponse = page.waitForResponse(resp => new URL(resp.url()).searchParams.get("workspace") === "default-project");
  await panel.getByLabel("Workspace").fill("default-project");
  await panel.getByLabel("Workspace").blur();
  expect((await workspaceResponse).status()).toBe(200);
  await page.route("**/api/admin/stats/search?*", async route => {
    const actual = await route.fetch();
    const json = await actual.json() as Record<string, unknown>;
    await route.fulfill({ response: actual, json: { ...json, capacityHistory: { intervalSeconds: 3600, truncated: false,
      buckets: [{ from: 1760000400000, roots: 2, measuredRoots: 1, incompleteRoots: 1,
        bytes: { checkout: "12", index: "3", residual: "1" } }],
    } } });
  });
  await panel.getByRole("button", { name: "Refresh code search" }).click();
  await expect(panel).toContainText("Full control builds");
  await expect(panel).toContainText("Adaptive full builds");
  await expect(panel).toContainText("TTL miss rate");
  await expect(panel).toContainText("Incremental fallback rate");
  await expect(panel).toContainText("Expired snapshots");
  await expect(panel).toContainText("Cross-revision indexing");
  const history = panel.locator("#search-capacity-history");
  await expect(history).toBeVisible();
  await history.locator("summary").click();
  await expect(history.getByRole("cell", { name: "12 bytes" })).toBeVisible();
  await expect(history.getByRole("cell", { name: "1 / 2" })).toBeVisible();
  await panel.getByLabel("Window").selectOption("process");
  await expect(history).toBeHidden();
});

test("Admin trends plot stored search and routing data and support a keyboard drilldown", async ({ page }) => {
  await page.setViewportSize({ width: 410, height: 900 });
  await login(page);
  const search = page.locator("#tab-search");
  const first = page.waitForResponse(response => new URL(response.url()).pathname === "/api/admin/stats/search/series");
  await page.locator(".tab[data-tab='search']").click();
  expect((await first).status()).toBe(200);
  await expect(search.getByLabel("Window")).toHaveValue("1");
  await expect(search.locator("[data-trend-status]")).toContainText("15 minutes");
  await expect(search.locator("canvas")).toHaveCount(2);
  const workspace = search.getByLabel("Workspace");
  await workspace.fill("trend-fixture");
  await workspace.blur();
  await expect(search.locator("canvas")).toHaveCount(2);
  const hourly = page.waitForResponse(response => new URL(response.url()).searchParams.get("step") === "1h");
  await search.getByLabel("Granularity").selectOption("1h");
  const data = await (await hourly).json() as { buckets: { values: { snapshotHitRate: { value: number | null } } }[] };
  const measured = data.buckets.findIndex(bucket => bucket.values.snapshotHitRate.value === 0.5);
  expect(measured).toBeGreaterThanOrEqual(0);
  const canvas = search.locator("canvas").first();
  await canvas.focus();
  await canvas.press("End");
  for (let index = data.buckets.length - 1; index > measured; index--) await canvas.press("ArrowLeft");
  await canvas.press("Enter");
  const details = search.locator("[data-trend-details]");
  await expect(details.getByRole("row", { name: /Snapshot hit rate/ })).toContainText("50%");
  await expect(details.getByRole("row", { name: /Snapshot hit rate/ })).toContainText("1 / 2");
  await details.getByRole("button", { name: "Zoom to this bucket" }).click();
  await expect(search.getByLabel("Window")).toHaveValue("custom");
  await expect(search.locator("[data-trend-status]")).toContainText("1 hour");
  await search.getByLabel("Window").selectOption("process");
  await expect(search.locator("#search-trends")).toBeHidden();

  const routing = page.locator("#tab-routing");
  await page.locator(".tab[data-tab='routing']").click();
  await expect(routing.locator("canvas")).toHaveCount(2);
  await routing.getByLabel("Workspace").selectOption("trend-fixture");
  await routing.getByLabel("Metrics").selectOption("classifier");
  await expect(routing.getByRole("button", { name: "input_budget", exact: true })).toBeVisible();
  await routing.getByRole("button", { name: "input_budget", exact: true }).click();
  await expect(routing.getByRole("button", { name: "input_budget", exact: true })).toHaveAttribute("aria-pressed", "false");
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(410);

  let releaseOld!: () => void;
  const oldRequest = new Promise<void>(resolve => { releaseOld = resolve; });
  await page.route("**/api/admin/stats/routing/series?*", async route => {
    const current = new URL(route.request().url()).searchParams.get("group");
    if (current === "references") {
      await oldRequest;
      await route.fulfill({ status: 503 }).catch(() => {});
    } else if (current === "unknown") await route.fulfill({ status: 503 });
    else await route.continue();
  });
  const slow = page.waitForRequest(request => new URL(request.url()).searchParams.get("group") === "references");
  await routing.getByLabel("Metrics").selectOption("references");
  await slow;
  await routing.getByLabel("Metrics").selectOption("effective");
  await expect(routing.getByRole("button", { name: "Required effective samples" })).toBeVisible();
  releaseOld();
  await routing.getByLabel("Metrics").selectOption("unknown");
  await expect(routing.locator("[data-trend-status]")).toHaveText("Trend data is unavailable.");
  await expect(routing.getByRole("row", { name: /Eligible decisions/ })).toBeVisible();
});

test("routing statistics display named review and planning strategies without an evaluation sample", async ({ page }) => {
  await login(page);
  await page.route("**/api/admin/stats/routing?**", route => {
    const workspace = new URL(route.request().url()).searchParams.get("workspace");
    const strategyUsage = [
      { workspace: "review-ws", kind: "review_routing", strategyName: "证据选路", count: 3 },
      { workspace: "planning-ws", kind: "task_planning", strategyName: "分档规划", count: 2 },
    ].filter(row => !workspace || workspace === row.workspace);
    return route.fulfill({ json: { strata: [], eligible: 0, strategyUsage,
      classifierInput: workspace === "planning-ws" ? { incomplete: 0, byReason: {} }
        : { incomplete: 3, byReason: { file_limit: 2, input_budget: 1 } } } });
  });
  await page.locator(".tab[data-tab='routing']").click();
  const strategies = page.locator("#routing-strategies");
  await expect(strategies.getByRole("row", { name: "Review routing · 证据选路 3" })).toBeVisible();
  await expect(strategies.getByRole("row", { name: "Task planning · 分档规划 2" })).toBeVisible();
  const routing = page.locator("#tab-routing");
  await expect(routing.getByRole("row", { name: /Classifier input omissions by reason/ })).toContainText("file_limit: 2, input_budget: 1");
  await page.locator("#routing-workspace").selectOption("planning-ws");
  await expect(strategies.getByRole("row", { name: "Task planning · 分档规划 2" })).toBeVisible();
  await expect(strategies.getByText("证据选路")).toHaveCount(0);
  await expect(routing.getByRole("row", { name: /Classifier input omissions by reason/ })).toHaveCount(0);
});

test("routing quality filters workspace and distinguishes incomplete coverage", async ({ page }) => {
  await page.route("**/api/admin/stats/routing?*", route => {
    const url = new URL(route.request().url());
    const workspace = url.searchParams.get("workspace");
    const alpha = workspace === "alpha";
    return route.fulfill({ json: { strata: [{ workspace: "alpha" }, { workspace: "beta" }],
      eligible: alpha ? 800 : 1000, selected: alpha ? 40 : 240, decisive: alpha ? 36 : 240, unknown: alpha ? 4 : 0,
      minEffectivePerTier: 30,
      simple: { eligible: 800, selected: 40, decisive: 36, unknown: 4, effectiveSampleSize: 36 },
      complex: { eligible: 200, selected: 200, decisive: 200, unknown: 0, effectiveSampleSize: 200 },
      simpleSampleMissRate: 2 / 36, complexSampleOveruseRate: 0.1, unknownByReason: alpha ? { uncertain: 4 } : {},
      misrouteRate: alpha ? null : 0.06, misrouteInterval: { lower: 0.026, upper: alpha ? 0.255 : 0.153 },
      rawCounts: { tn: 38, fn: 2, fp: 20, tp: 180 } } });
  });
  await login(page);
  await page.locator(".tab[data-tab='routing']").click();
  const panel = page.locator("#tab-routing");
  await expect(panel.getByRole("row", { name: /Estimated misrouting/ })).toContainText("6%");
  await expect(panel.getByRole("row", { name: /Sampled over-routing/ })).toContainText("20 / 200 (10%)");
  await expect(panel.getByRole("row", { name: /Effective complex samples/ })).toContainText("200 / 30");
  await panel.getByLabel("Workspace").selectOption("alpha");
  await expect(panel.getByRole("row", { name: /Estimated misrouting/ })).toContainText("Unavailable");
  await expect(panel.getByRole("row", { name: /Unknown sample outcomes/ })).toContainText("4");
  await expect(panel.getByRole("row", { name: /Unknown outcomes by reason/ })).toContainText("uncertain: 4");
  await expect(panel.getByRole("row", { name: /Sampled under-routing/ })).toContainText("2 / 36 (5.56%)");
  await expect(panel.getByRole("status")).toContainText("4 sampled outcomes are unknown");
});

test("config lazy loading requests only active page values and document assets", async ({ page }) => {
  const requests: string[] = [];
  page.on("request", request => requests.push(new URL(request.url()).pathname + new URL(request.url()).search));
  await login(page);
  expect(requests.some(url => url.includes("/dashboard/client/") || url.includes("/api/admin/config"))).toBe(false);
  await openConfigTab(page);
  await expect(page.getByRole("button", { name: "New provider", exact: true })).toBeVisible();
  expect(requests.filter(url => url.includes("/collections/")).every(url => url.includes("/collections/provider?"))).toBe(true);
  expect(requests.some(url => url.includes("/builtin-assets"))).toBe(false);
  expect(requests.some(url => url.endsWith("/weekly-schedule.js"))).toBe(false);
  await page.locator("#config-nav").getByRole("button", { name: "Templates", exact: true }).click();
  await expect(page.locator("#config-main")).toContainText("Built-in");
  expect(requests.filter(url => url.includes("/builtin-assets"))).toEqual(["/api/admin/config/builtin-assets?kind=templates"]);
  await page.locator("#config-nav").getByRole("button", { name: "Prompts", exact: true }).click();
  await expect(page.locator("#config-main")).toContainText("Built-in");
  expect(requests.filter(url => url.includes("/builtin-assets"))).toHaveLength(2);
  await page.locator("#config-nav").getByRole("button", { name: "Review", exact: true }).click();
  await expect(page.locator('[data-field-id="review:max_files"]')).toBeVisible();
  expect(requests.some(url => url.endsWith("/weekly-schedule.js"))).toBe(true);
  await page.locator("#config-nav").getByRole("button", { name: "Templates", exact: true }).click();
  await expect(page.getByRole("button", { name: "New template", exact: true })).toBeVisible();
  expect(requests.filter(url => url.includes("/builtin-assets"))).toHaveLength(2);
});

test("config lazy loading retries failed assets without caching an empty result", async ({ page }) => {
  let attempts = 0;
  await page.route("**/api/admin/config/builtin-assets?kind=templates", route => {
    attempts += 1;
    return attempts === 1 ? route.fulfill({ status: 503, json: { message: "Asset service unavailable" } }) : route.continue();
  });
  await login(page);
  await openConfigTab(page, "Templates");
  await expect(page.locator("#config-main")).toContainText("Asset service unavailable");
  await page.locator("#config-main").getByRole("button", { name: "Retry", exact: true }).click();
  await expect(page.locator("#config-main")).toContainText("Built-in");
  expect(attempts).toBe(2);
});

test("config lazy loading ignores a failed request from a previous tab", async ({ page }) => {
  let release!: () => void;
  let started!: () => void;
  let finished!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const requested = new Promise<void>(resolve => { started = resolve; });
  const completed = new Promise<void>(resolve => { finished = resolve; });
  await page.route("**/api/admin/config/collections/trigger?*", async route => {
    started();
    await pending;
    await route.fulfill({ status: 503, json: { message: "Old tab failure" } });
    finished();
  });
  await login(page);
  await openConfigTab(page);
  await expect(page.getByRole("button", { name: "New provider", exact: true })).toBeVisible();
  await page.locator("#config-nav").getByRole("button", { name: "Triggers", exact: true }).click();
  await requested;
  await page.locator("#config-nav").getByRole("button", { name: "Review", exact: true }).click();
  const field = page.locator('[data-field-id="review:max_files"]');
  await expect(field).toBeVisible();
  release();
  await completed;
  await expect(page.locator("#config-main")).not.toContainText("Old tab failure");
  await expect(field).toBeVisible();
});

test("config lazy loading retries the entire page when a revision moves between parallel reads", async ({ page }) => {
  let revision = 100;
  let collections = 0;
  let released!: () => void;
  const collectionLoaded = new Promise<void>(resolve => { released = resolve; });
  await page.route(/\/api\/admin\/config(?:\/|\?|$)/u, async route => {
    const url = new URL(route.request().url());
    const response = await route.fetch();
    const data = await response.json();
    if (url.pathname.endsWith("/fields") && url.searchParams.get("page") === "workspaces" && revision === 100) {
      await collectionLoaded;
      revision = 101;
    }
    if ("head" in data) data.head = { ...data.head, activeRevision: revision };
    if (url.pathname.endsWith("/collections/workspace")) collections += 1;
    await route.fulfill({ response, json: data });
    if (url.pathname.endsWith("/collections/workspace")) released();
  });
  await login(page);
  await openConfigTab(page);
  await expect(page.getByRole("button", { name: "New provider", exact: true })).toBeVisible();
  await page.locator("#config-nav").getByRole("button", { name: "Workspaces", exact: true }).click();
  await expect(page.locator("#config-main tbody tr", { hasText: "default-project" })).toBeVisible();
  await expect(page.locator("#config-status")).toContainText("Revision 101");
  expect(collections).toBe(2);
});

test("kind-specific sections hide in file views, database drafts and channel views", async ({ page }) => {
  await login(page);
  await openConfigTab(page, "Triggers");
  const drawer = page.locator("#config-editor");
  await page.locator("#config-main tbody tr", { hasText: "git-main" }).getByRole("button", { name: "View", exact: true }).click();
  for (const field of ["trigger:port", "trigger:app.app_id", "trigger:repository_url"]) {
    const hiddenField = drawer.locator(`[data-field-id="${field}"]`);
    await expect(hiddenField).toHaveCount(1);
    await expect(hiddenField).toBeHidden();
  }
  await drawer.getByRole("button", { name: "Close", exact: true }).click();
  await page.getByRole("button", { name: "New trigger", exact: true }).click();
  for (const kind of ["github", "gitea"]) {
    await drawer.locator("#cfg-drawer-kind").selectOption(kind);
    const feedback = drawer.locator("details.cfg-section", { has: page.locator('[data-field-id="trigger:review_feedback.enabled"]') });
    await expect(feedback).toBeVisible();
    if (await feedback.getAttribute("open") === null) await feedback.locator("summary").first().click();
    await expect(feedback.locator('[data-field-id="trigger:review_feedback.allowed_user_ids"]')).toBeVisible();
    for (const field of ["mode", "model_chain", "daily_budget_usd", "global_daily_budget_usd"]) {
      await expect(feedback.locator(`[data-field-id="trigger:review_feedback.analysis.${field}"]`)).toBeVisible();
    }
  }
  await drawer.locator("#cfg-drawer-kind").selectOption("p4");
  for (const field of ["trigger:app.app_id", "trigger:base_url", "trigger:repository_url", "trigger:review_feedback.enabled"]) {
    const hiddenField = drawer.locator(`[data-field-id="${field}"]`);
    await expect(hiddenField).toHaveCount(1);
    await expect(hiddenField).toBeHidden();
    const section = drawer.locator("details.cfg-section", { has: page.locator(`[data-field-id="${field}"]`) });
    await expect(section).toHaveCount(1);
    await expect(section).toBeHidden();
  }
  await cancelDrawerAndDiscard(page);
  await openConfigTab(page, "Channels");
  await page.locator("#config-main tbody tr", { hasText: "pr-comments" }).getByRole("button", { name: "View", exact: true }).click();
  await expect(drawer.locator('[data-field-id="channel:issue_mode"]')).toBeHidden();
  await expect(drawer.locator('[data-field-id="channel:webhook_url"]')).toBeHidden();
  await drawer.getByRole("button", { name: "Close", exact: true }).click();
});

test("Overview is the landing page after login and reload, and Live remains available", async ({ page }) => {
  const liveRequests: string[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname.endsWith("/runs/live")) liveRequests.push(request.url());
  });
  await login(page);
  await expect(page.locator("#tab-overview")).toBeVisible();
  await expect(page.locator(".tab.active")).toHaveAttribute("data-tab", "overview");
  await expect(page.locator("#tab-live")).toBeHidden();
  await expect(page.locator("#refresh-indicator")).toContainText("Updated");
  expect(liveRequests).toHaveLength(0);
  await page.click(".tab[data-tab='live']");
  await expect(page.locator("#tab-live")).toBeVisible();
  await expect.poll(() => liveRequests.length).toBe(1);
  liveRequests.length = 0;
  await page.reload();
  await expect(page.locator("#tab-overview")).toBeVisible();
  await expect(page.locator("#tab-live")).toBeHidden();
  await expect(page.locator("#refresh-indicator")).toContainText("Updated");
  expect(liveRequests).toHaveLength(0);
});

test("Runs, Events and Queue request server pages and stop at the last page", async ({ page }) => {
  for (const [tab, endpoint] of [["runs", "runs"], ["events", "events"], ["queue", "auto-commit/batches"]]) {
    await page.route(`**/api/admin/${endpoint}?*`, async route => {
      const params = new URL(route.request().url()).searchParams;
      expect(params.get("limit")).toBe("20");
      const current = Number(params.get("page"));
      const items = Array.from({ length: current === 1 ? 20 : 1 }, (_, index) => ({
        id: `${tab}-${current}-${index}`, batchId: `${tab}-${current}-${index}`, workspaceId: `workspace-page-${current}`,
        triggerName: "test", status: "completed", decision: "queued", eventName: "push", members: [],
        createdAt: Date.now(), receivedAt: new Date().toISOString(), startedAt: new Date().toISOString(),
      }));
      await route.fulfill({ json: { items, page: current, hasMore: current === 1 } });
    });
  }
  await login(page);
  for (const tab of ["runs", "events", "queue"]) {
    await page.click(`.tab[data-tab='${tab}']`);
    await expect(page.locator(`#${tab}-table tr`)).toHaveCount(20);
    await expect(page.locator(`#${tab}-prev`)).toBeDisabled();
    if (tab === "events") {
      await expect(page.locator("#events-help")).toContainText("Receipt history");
      await expect(page.locator("#events-help")).toContainText("refresh Live");
      await expect(page.locator("#events-table .badge").first()).toHaveText("queued at receipt");
      await expect(page.locator("#events-table .badge-running")).toHaveCount(0);
      await expect(page.locator("#tab-events th", { hasText: "Receipt decision" })).toBeVisible();
    }
    await page.click(`#${tab}-next`);
    await expect(page.locator(`#${tab}-table tr`)).toHaveCount(1);
    await expect(page.locator(`#${tab}-table`)).toContainText("workspace-page-2");
    await expect(page.locator(`#${tab}-next`)).toBeDisabled();
    await page.click(`#${tab}-prev`);
    await expect(page.locator(`#${tab}-table tr`)).toHaveCount(20);
  }
});

test("P6 regression: config tab can be reopened", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await login(page);
  await openConfigTab(page);
  await page.click(".tab[data-tab='overview']");
  await openConfigTab(page);
  expect(errors).toEqual([]);
});

test("P6 regression: switching config pages closes the drawer and confirms dirty drafts", async ({ page }) => {
  await login(page);
  await openConfigTab(page);
  const drawer = page.locator("#config-editor");

  await expect(page).toHaveTitle("AICodeReviewer Admin");
  await expect(page.locator(".header h1")).toHaveText("AICodeReviewer Admin");
  await page.locator("#config-main tbody tr", { hasText: "file-llm" }).getByRole("button", { name: "View", exact: true }).click();
  await expect(drawer.locator(".cfg-drawer-title")).toHaveText("View file-llm");
  await page.locator("#config-nav").getByRole("button", { name: "Triggers", exact: true }).click();
  await expect(drawer).toBeHidden();
  for (const heading of ["View file-llm", "Kind-specific", "Catalog metadata", "Request overrides"]) {
    await expect(page.getByText(heading, { exact: true })).toHaveCount(0);
  }
  await page.locator("#config-nav").getByRole("button", { name: "Providers", exact: true }).click();

  // Create a provider so a record row exists.
  await page.getByRole("button", { name: "New provider", exact: true }).click();
  await drawer.locator("#cfg-drawer-kind").selectOption("ollama");
  await setTextField(drawer, "provider:id", "drawer-leak-provider");
  await drawer.getByRole("button", { name: "Save", exact: true }).click();
  await expect(drawer).toBeHidden();

  // A clean drawer (and its provider-specific sections) closes on page switch.
  // Kind-specific fields only exist for vertex/bedrock/google/anthropic kinds,
  // so an ollama drawer hides that section entirely; Catalog metadata stays.
  await page.locator("#config-main tbody tr", { hasText: "drawer-leak-provider" }).getByRole("button", { name: "Edit", exact: true }).click();
  await expect(drawer.locator(".cfg-drawer-title")).toHaveText("Edit drawer-leak-provider");
  await expect(drawer.getByText("Kind-specific", { exact: true })).toBeHidden();
  await expect(drawer.getByText("Catalog metadata", { exact: true })).toBeVisible();
  await page.locator("#config-nav").getByRole("button", { name: "Triggers", exact: true }).click();
  await expect(drawer).toBeHidden();
  await expect(page.locator(".cfg-dialog")).toHaveCount(0);
  await expect(page.locator("#config-nav button.cfg-active")).toHaveText("Triggers");

  // A dirty drawer holds the switch behind a discard confirmation.
  await page.locator("#config-nav").getByRole("button", { name: "Providers", exact: true }).click();
  await page.getByRole("button", { name: "New provider", exact: true }).click();
  await setTextField(drawer, "provider:id", "dirty-provider");
  await page.click(".tab[data-tab='overview']");
  await expect(drawer).toBeHidden();
  await openConfigTab(page);
  await expect(drawer).toBeVisible();
  await expect(drawer.locator('[data-field-id="provider:id"] input')).toHaveValue("dirty-provider");
  await page.locator("#config-nav").getByRole("button", { name: "Triggers", exact: true }).click();
  const dialog = page.locator(".cfg-dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText("Discard unsaved changes?");
  // Cancel keeps the current page and the draft.
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(page.locator(".cfg-dialog")).toHaveCount(0);
  await expect(drawer.locator(".cfg-drawer-title")).toHaveText("New provider");
  await expect(page.locator("#config-nav button.cfg-active")).toHaveText("Providers");
  // Discard closes the drawer and lands on the requested page.
  await page.locator("#config-nav").getByRole("button", { name: "Triggers", exact: true }).click();
  await page.locator(".cfg-dialog").getByRole("button", { name: "Discard", exact: true }).click();
  await expect(drawer).toBeHidden();
  await expect(page.locator("#config-nav button.cfg-active")).toHaveText("Triggers");
});

test("Agent page offers only the built-in Agent", async ({ page }) => {
  await login(page);
  await openConfigTab(page, "Agent");
  const row = await ensureFieldVisible(page, "agent:default");
  await row.getByRole("button", { name: "Set value" }).click();
  const select = row.locator("select");
  await expect(select.locator('option[value="native-llm"]')).toHaveCount(0);
  await select.selectOption("builtin");
  await expect(select).toHaveValue("builtin");
});

test("Agent page browses Pi packages on demand and shows scoped package details", async ({ page }) => {
  const requests: URL[] = [];
  await page.route("**/api/admin/pi/**", async route => {
    const url = new URL(route.request().url());
    requests.push(url);
    if (url.pathname.endsWith("/package")) {
      await route.fulfill({ json: { stale: false, value: { latest: "1.2.3", description: "Fixture review extension" } } });
      return;
    }
    await route.fulfill({ json: { stale: url.searchParams.get("page") === "2", value: {
      packages: [{ name: "@scope/review" }], hasNextPage: url.searchParams.get("page") === "1",
    } } });
  });
  await login(page);
  await openConfigTab(page, "Agent");
  const pinned = page.getByLabel("Version for pi-web-access", { exact: true });
  await expect(pinned).toHaveValue("0.48.0");
  await expect(pinned).toHaveAttribute("readonly", "");
  await expect(pinned.locator("xpath=..").getByLabel("Automatically update movable versions", { exact: false })).toBeDisabled();
  const catalog = page.locator("section", { has: page.getByRole("heading", { name: "Pi package catalog", exact: true }) });
  await expect(catalog).toBeVisible();
  expect(requests).toHaveLength(0);
  await catalog.getByLabel("Package name", { exact: true }).fill("review");
  await catalog.getByRole("button", { name: "Search Pi packages" }).click();
  await expect(catalog.getByRole("link", { name: "@scope/review" })).toBeVisible();
  await catalog.getByRole("button", { name: "Details for @scope/review" }).click();
  await expect(catalog.getByRole("heading", { name: "@scope/review 1.2.3" })).toBeVisible();
  await expect(catalog.getByText("Fixture review extension")).toBeVisible();
  await catalog.getByRole("button", { name: "Next page" }).click();
  await expect(catalog.getByRole("status")).toContainText("last successful results");
  expect(requests.map(url => [url.pathname, url.searchParams.get("name"), url.searchParams.get("page")])).toEqual([
    ["/api/admin/pi/catalog", "review", "1"], ["/api/admin/pi/catalog/package", "@scope/review", null], ["/api/admin/pi/catalog", "review", "2"],
  ]);
});

test("Pi package controls use the version owner's scope and the displayed runtime revision", async ({ page }) => {
  const name = "@fixture/pi-rollback-review";
  const changes: Array<{ action: string; name: string; owner: string; expectedVersion: number; operationId: string }> = [];
  let preparation: Record<string, unknown> = {
    status: "prepared", preparedVersion: "1.2.4", retryVersion: 5, rollbackVersion: 5, previousVersion: "1.2.3",
  };
  await page.route(/\/api\/admin\/config\/pi-package-policies\?/u, async route => {
    const response = await route.fetch();
    const view = await response.json();
    view.policies.push({ name, owner: "global", version: "~1.2.0", autoUpdate: true, enabled: true, preparation });
    await route.fulfill({ response, json: view });
  });
  await page.route(/\/api\/admin\/config\/pi-package-(?:retry|rollback|resume)$/u, async route => {
    const action = new URL(route.request().url()).pathname.split("-").at(-1)!;
    changes.push({ action, ...route.request().postDataJSON() });
    if (action === "retry") preparation = { status: "prepared", preparedVersion: "1.2.4", rollbackVersion: 6, previousVersion: "1.2.3" };
    if (action === "rollback") preparation = { status: "prepared", preparedVersion: "1.2.3", rollbackPinned: true, resumeVersion: 7 };
    if (action === "resume") preparation = { status: "prepared", preparedVersion: "1.2.3" };
    await route.fulfill({ status: action === "rollback" ? 200 : 202, json: { state: action === "rollback" ? "pinned" : "queued" } });
  });
  await login(page);
  await openConfigTab(page, "Agent");
  const scope = page.getByLabel("Pi package scope");
  const retry = page.getByRole("button", { name: `Retry preparation for ${name}` });
  const rollback = page.getByRole("button", { name: `Roll back ${name} to 1.2.3` });
  const resume = page.getByRole("button", { name: `Resume updates for ${name}` });
  await expect(retry).toBeVisible();
  await scope.selectOption("workspace:default-project");
  await expect(page.getByLabel(`Version for ${name}`)).toHaveValue("~1.2.0");
  await expect(retry).toHaveCount(0);
  await scope.selectOption("global");
  await retry.click();
  await expect(retry).toHaveCount(0);
  await rollback.click();
  await expect(page.getByText("Automatic updates are paused after rollback.")).toBeVisible();
  await resume.click();
  await expect(resume).toHaveCount(0);
  expect(changes.map(({ action, name, owner, expectedVersion }) => [action, name, owner, expectedVersion])).toEqual([
    ["retry", name, "global", 5], ["rollback", name, "global", 6], ["resume", name, "global", 7],
  ]);
  expect(new Set(changes.map(change => change.operationId)).size).toBe(3);
});

test("Pi catalog adds and resets a workspace-only package policy", async ({ page }) => {
  await page.route("**/api/admin/pi/**", async route => {
    const url = new URL(route.request().url());
    await route.fulfill({ json: url.pathname.endsWith("/package")
      ? { stale: false, value: { latest: "1.2.3", description: "Scoped fixture" } }
      : { stale: false, value: { packages: [{ name: "@fixture/pi-code-review" }], hasNextPage: false } } });
  });
  await login(page);
  await openConfigTab(page, "Agent");
  const catalog = page.locator("section", { has: page.getByRole("heading", { name: "Pi package catalog", exact: true }) });
  const scope = catalog.getByLabel("Pi package scope");
  await expect(scope.locator('option[value="workspace:default-project"]')).toHaveCount(1);
  await scope.selectOption("workspace:default-project");
  await expect(catalog.getByRole("heading", { name: "Desired package policies" })).toBeVisible();
  await catalog.getByRole("button", { name: "Search Pi packages" }).click();
  await catalog.getByRole("button", { name: "Details for @fixture/pi-code-review" }).click();
  await catalog.getByRole("button", { name: "Add @fixture/pi-code-review to selected scope" }).click();
  const version = catalog.getByRole("textbox", { name: "Version for @fixture/pi-code-review" });
  await expect(version).toHaveValue("1.2.3");
  const row = catalog.locator(".cfg-field", { has: page.getByRole("textbox", { name: "Version for @fixture/pi-code-review" }) });
  await version.fill("~1.2.3");
  await row.getByRole("checkbox", { name: "Automatically update movable versions" }).check();
  await Promise.all([
    page.waitForResponse(response => response.url().endsWith("/api/admin/config/changesets") && response.ok()),
    row.getByRole("button", { name: "Save policy for @fixture/pi-code-review" }).click(),
  ]);
  await expect(catalog.getByRole("heading", { name: "Desired package policies" })).toBeVisible();
  await expect(version).toHaveValue("~1.2.3");
  await scope.selectOption("global");
  await expect(catalog.getByRole("heading", { name: "Desired package policies" })).toBeVisible();
  await expect(version).toHaveCount(0);
  await scope.selectOption("workspace:default-project");
  await expect(row.getByRole("checkbox", { name: "Automatically update movable versions" })).toBeChecked();
  await Promise.all([
    page.waitForResponse(response => response.url().endsWith("/api/admin/config/changesets") && response.ok()),
    row.getByRole("button", { name: "Reset database override for @fixture/pi-code-review" }).click(),
  ]);
  await expect(catalog.getByRole("heading", { name: "Desired package policies" })).toBeVisible();
  await expect(version).toHaveCount(0);
});

test("search credentials can be edited as masked literals and removed", async ({ page, request }) => {
  const token = await apiLogin(request);
  const before = await apiView(request, token);
  const seeded = await request.post("/api/admin/config/changesets", { headers: { Authorization: `Bearer ${token}` }, data: {
    baseRevision: before.head?.activeRevision ?? null, fileDigest: before.fileDigest, operationId: "search-literal-seed",
    operations: [{ op: "set", path: ["agent", "web_search", "credentials"], value: { exa: { value: "browser-search-secret" } } }],
  } });
  expect(seeded.status()).toBe(200);
  await login(page);
  await openConfigTab(page, "Agent");
  const field = page.locator('[data-field-id="agent:web_search.credentials.*"]');
  await field.evaluate(node => { for (let parent = node.parentElement; parent; parent = parent.parentElement) if (parent instanceof HTMLDetailsElement) parent.open = true; });
  await expect(field.locator('input[type="password"]')).toHaveValue("");
  await field.locator('input[type="password"]').fill("replacement-search-secret");
  await page.getByRole("button", { name: "Save page changes", exact: true }).click();
  await expect(page.locator("#config-status")).toContainText("Saved as revision");
  await page.reload();
  await openConfigTab(page, "Agent");
  await field.evaluate(node => { for (let parent = node.parentElement; parent; parent = parent.parentElement) if (parent instanceof HTMLDetailsElement) parent.open = true; });
  await expect(field.locator('input[type="password"]')).toHaveValue("");
  await field.getByRole("button", { name: "Remove entry", exact: true }).click();
  await page.getByRole("button", { name: "Save page changes", exact: true }).click();
  await expect(page.locator("#config-status")).toContainText("Saved as revision");
  const search = await apiGlobals(request, token, "agent.web_search") as { credentials?: unknown };
  expect(search.credentials).toEqual({});
});

test("literal provider keys survive unrelated edits and can be replaced or removed", async ({ page, request }) => {
  await login(page);
  await openConfigTab(page);
  const drawer = page.locator("#config-editor");
  const secret = drawer.locator('[data-field-id="provider:api_key"]');
  await page.getByRole("button", { name: "New provider", exact: true }).click();
  await setTextField(drawer, "provider:id", "literal-provider");
  await setTextField(drawer, "provider:api_key", "browser-literal-key");
  await expect(secret.locator("input")).toHaveAttribute("type", "password");
  await drawer.getByRole("button", { name: "Save", exact: true }).click();
  await expect(drawer).toBeHidden();
  const edit = async () => {
    await page.locator("#config-main tbody tr", { hasText: "literal-provider" }).getByRole("button", { name: "Edit", exact: true }).click();
    await expect(secret.locator("input")).toHaveValue("");
    await expect(secret.locator("input")).toHaveAttribute("placeholder", "(set — never displayed)");
  };
  await edit();
  await setTextField(drawer, "provider:base_url", "http://127.0.0.1:9/v1");
  await drawer.getByRole("button", { name: "Save", exact: true }).click();
  await expect(drawer).toBeHidden();
  await edit();
  await secret.locator("input").fill("replacement-literal-key");
  await drawer.getByRole("button", { name: "Save", exact: true }).click();
  await expect(drawer).toBeHidden();
  await edit();
  await secret.getByRole("button", { name: "Clear stored value", exact: true }).click();
  await expect(secret).toContainText("Empty after editing removes the stored value.");
  await drawer.getByRole("button", { name: "Save", exact: true }).click();
  await expect(drawer).toBeHidden();
  const providers = await apiCollection(request, await bearerToken(page), "provider");
  const record = providers.find((entry) => entry.name === "literal-provider");
  expect(record?.value).not.toHaveProperty("api_key");
  expect(JSON.stringify(providers)).not.toContain("browser-literal-key");
  expect(JSON.stringify(providers)).not.toContain("replacement-literal-key");
});

test("P6 regression: staged provider and model group publish atomically and row edits persist", async ({ page, request }) => {
  await login(page);
  await openConfigTab(page);
  const token = await bearerToken(page);
  const before = await apiView(request, token);
  const drawer = page.locator("#config-editor");
  await page.getByRole("button", { name: "New provider", exact: true }).click();
  await drawer.locator("#cfg-drawer-kind").selectOption("ollama");
  await setTextField(drawer, "provider:id", "staged-ollama");
  await drawer.getByRole("button", { name: "Stage changes", exact: true }).click();
  expect((await apiView(request, token)).head).toEqual(before.head);
  await page.locator("#config-nav").getByRole("button", { name: "Model groups", exact: true }).click();
  await page.getByRole("button", { name: "New model group", exact: true }).click();
  await setTextField(drawer, "model_group:$name", "staged-group");
  await drawer.getByRole("button", { name: "Add Model entries row", exact: true }).click();
  await drawer.locator('[data-field-id="model_group:entries[].provider"] select').selectOption("staged-ollama");
  await setTextField(drawer, "model_group:entries[].model", "model-one");
  await drawer.locator('[data-field-id="model_group:entries[].role"] select').selectOption("any");
  await setTextField(drawer, "model_group:entries[].overrides.seed", "7");
  await drawer.getByRole("button", { name: "Stage changes", exact: true }).click();
  expect((await apiView(request, token)).head).toEqual(before.head);
  await page.getByRole("button", { name: "Publish staged changes", exact: true }).click();
  await expect.poll(async () => (await apiView(request, token)).head?.activeRevision).toBe((before.head?.activeRevision ?? 0) + 1);
  await page.locator("#config-main tbody tr", { hasText: "staged-group" }).getByRole("button", { name: "Edit", exact: true }).click();
  await expect(drawer.locator('[data-field-id="model_group:entries[].model"] input')).toHaveValue("model-one");
  await expect(drawer.locator('[data-field-id="model_group:entries[].overrides.seed"] input')).toHaveValue("7");
  const modelGroups = await apiCollection(request, token, "model_group");
  expect(modelGroups.find((record) => record.name === "staged-group")?.value)
    .toEqual([{ provider: "staged-ollama", model: "model-one", role: "any", overrides: { seed: 7 } }]);
});

test("P6 regression: repeated staging preserves entity edits and one atomic publication", async ({ page, request }) => {
  const token = await apiLogin(request);
  const initial = await apiView(request, token);
  const created = await request.post("/api/admin/config/changesets", { headers: { Authorization: `Bearer ${token}` }, data: {
    baseRevision: initial.head?.activeRevision ?? null, fileDigest: initial.fileDigest, operationId: "stage-repeat-create",
    operations: [{ op: "create", collection: "providers", record: { id: "stage-repeat", name: "stage-repeat", enabled: true,
      value: { id: "stage-repeat", kind: "ollama", timeout_ms: 1000 } } }],
  } });
  expect(created.status()).toBe(200);
  await login(page);
  await openConfigTab(page);
  const before = await apiView(request, token);
  const drawer = page.locator("#config-editor");
  const edit = () => page.locator("#config-main tbody tr", { hasText: "stage-repeat" })
    .getByRole("button", { name: "Edit", exact: true }).click();
  await edit();
  await setTextField(drawer, "provider:timeout_ms", "24000");
  await drawer.getByRole("button", { name: "Stage changes", exact: true }).click();
  await edit();
  await setTextField(drawer, "provider:max_retries", "3");
  await drawer.getByRole("button", { name: "Stage changes", exact: true }).click();
  expect((await apiView(request, token)).head).toEqual(before.head);
  await page.getByRole("button", { name: "Publish staged changes", exact: true }).click();
  await expect(page.locator("#config-status")).toContainText("Saved as revision");
  const after = await apiView(request, token);
  expect(after.head?.activeRevision).toBe(before.head!.activeRevision + 1);
  expect((await apiCollection(request, token, "provider")).find((record) => record.id === "stage-repeat")?.value)
    .toMatchObject({ timeout_ms: 24000, max_retries: 3 });
});

test("P6 regression: restaging globals can revert a field and discard the remaining draft", async ({ page, request }) => {
  const token = await apiLogin(request);
  const initial = await apiView(request, token);
  const seeded = await request.post("/api/admin/config/changesets", { headers: { Authorization: `Bearer ${token}` }, data: {
    baseRevision: initial.head?.activeRevision ?? null, fileDigest: initial.fileDigest, operationId: "stage-globals-seed",
    operations: [{ op: "set", path: ["review", "max_files"], value: 55 },
      { op: "set", path: ["review", "output_language"], value: "en-US" }],
  } });
  expect(seeded.status()).toBe(200);
  await login(page);
  await openConfigTab(page, "Review");
  const before = await apiView(request, token);
  const main = page.locator("#config-main");
  const stage = () => main.getByRole("button", { name: "Stage page changes", exact: true }).click();
  await ensureFieldVisible(page, "review:max_files");
  await setTextField(main, "review:max_files", "56");
  await stage();
  await main.locator('[data-field-id="review:output_language"] select').selectOption("zh-CN");
  await stage();
  await setTextField(main, "review:max_files", "55");
  await stage();
  expect((await apiView(request, token)).head).toEqual(before.head);
  await page.getByRole("button", { name: "Publish staged changes", exact: true }).click();
  await expect(page.locator("#config-status")).toContainText("Saved as revision");
  const published = await apiView(request, token);
  expect(published.head?.activeRevision).toBe(before.head!.activeRevision + 1);
  expect(await apiGlobals(request, token, "review")).toMatchObject({ max_files: 55, output_language: "zh-CN" });
  await setTextField(main, "review:max_files", "57");
  await stage();
  await page.getByRole("button", { name: "Discard staged changes", exact: true }).click();
  await expect(main.locator('[data-field-id="review:max_files"] input')).toHaveValue("55");
  expect((await apiView(request, token)).head?.activeRevision).toBe(published.head?.activeRevision);
});

test("P6 regression: nested weekly windows and multiple weekdays survive consecutive edits", async ({ page, request }) => {
  await login(page);
  await openConfigTab(page, "Review");
  const rules = await ensureFieldVisible(page, "review:pull_request.schedule.rules");
  await rules.getByRole("button", { name: "Set value", exact: true }).click();
  await rules.getByRole("button", { name: "Add Rules row", exact: true }).click();
  const days = rules.locator('[data-field-id="review:pull_request.schedule.rules[].days"]');
  await days.getByRole("button", { name: "Set value", exact: true }).click();
  await days.getByRole("checkbox", { name: "mon", exact: true }).check();
  await days.getByRole("checkbox", { name: "tue", exact: true }).check();
  const windows = rules.locator('[data-field-id="review:pull_request.schedule.rules[].windows"]');
  await windows.getByRole("button", { name: "Set value", exact: true }).click();
  await windows.getByRole("button", { name: "Add Windows row", exact: true }).click();
  await setTextField(windows, "review:pull_request.schedule.rules[].windows[].start", "09:00");
  await setTextField(windows, "review:pull_request.schedule.rules[].windows[].end", "10:00");
  await windows.getByRole("button", { name: "Add Windows row", exact: true }).click();
  const rows = windows.locator(":scope > .cfg-field-head ~ .cfg-olist > ol > li");
  // Scope the second window independently; editing it must retain the first.
  const second = rows.nth(1);
  await setTextField(second, "review:pull_request.schedule.rules[].windows[].start", "14:00");
  await setTextField(second, "review:pull_request.schedule.rules[].windows[].end", "15:00");
  await page.locator("#config-main").getByRole("button", { name: "Save page changes", exact: true }).click();
  await expect(page.locator("#config-status")).toContainText("Saved as revision");
  const token = await bearerToken(page);
  expect(await apiGlobals(request, token, "review.pull_request.schedule.rules")).toEqual([
    { days: ["mon", "tue"], windows: [{ start: "09:00", end: "10:00" }, { start: "14:00", end: "15:00" }] },
  ]);
});

test("P6 regression: free-form include patterns can be entered and saved", async ({ page }) => {
  await login(page);
  await openConfigTab(page, "Review");
  const include = await ensureFieldVisible(page, "review:include");
  const set = include.getByRole("button", { name: "Set value", exact: true });
  if (await set.count()) await set.click();
  await include.locator("textarea").fill("src/**/*.ts\nlib/**/*.js");
  await page.locator("#config-main").getByRole("button", { name: "Save page changes", exact: true }).click();
  await expect(include.locator("textarea")).toHaveValue("src/**/*.ts\nlib/**/*.js");
  await expect(page.locator("#config-status")).toContainText("Saved as revision");
});

test("P6 regression: activation pending disables another save and preserves its status", async ({ page }) => {
  await login(page);
  await openConfigTab(page, "Review");
  await page.route("**/api/admin/config/changesets", route => route.fulfill({ status: 202, json: { status: "committed_activating", revision: { revision: 999 } } }));
  const row = await ensureFieldVisible(page, "review:max_files");
  const set = row.getByRole("button", { name: "Set value", exact: true });
  if (await set.count()) await set.click();
  await row.locator("input").fill("47");
  const save = page.locator("#config-main").getByRole("button", { name: "Save page changes", exact: true });
  await save.click();
  await expect(page.locator("#config-main")).toContainText("Stored, activation pending");
  await expect(save).toBeDisabled();
  await expect(page.locator("#config-status")).not.toContainText("new tasks use it now");
});

test("P6 regression: invalid numeric input blocks a save until corrected", async ({ page }) => {
  await login(page);
  await openConfigTab(page, "Review");
  const row = await ensureFieldVisible(page, "review:max_files");
  await setTextField(page.locator("#config-main"), "review:max_files", "51");
  await row.locator("input").fill("invalid");
  let saves = 0;
  page.on("request", request => { if (request.url().endsWith("/changesets")) saves += 1; });
  await page.getByRole("button", { name: "Save page changes", exact: true }).click();
  await expect(page.locator("#config-main")).toContainText("Correct the invalid field values");
  expect(saves).toBe(0);
  await row.locator("input").fill("52");
  await page.getByRole("button", { name: "Save page changes", exact: true }).click();
  await expect(page.locator("#config-status")).toContainText("Saved as revision");
  expect(saves).toBe(1);
});

test("P6 regression: response loss retries exactly the original changeset", async ({ page }) => {
  await login(page);
  await openConfigTab(page, "Review");
  const payloads: unknown[] = [];
  await page.route("**/api/admin/config/changesets", async route => {
    payloads.push(route.request().postDataJSON());
    if (payloads.length === 1) await route.abort();
    else await route.continue();
  });
  await ensureFieldVisible(page, "review:max_files");
  await setTextField(page.locator("#config-main"), "review:max_files", "53");
  await page.getByRole("button", { name: "Save page changes", exact: true }).click();
  await expect(page.getByRole("button", { name: "Resubmit", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Resubmit", exact: true }).click();
  await expect(page.locator("#config-status")).toContainText("Saved as revision");
  expect(payloads).toHaveLength(2);
  expect(payloads[1]).toEqual(payloads[0]);
});

test("P6 regression: saving another page cannot advance a dirty draft's revision", async ({ page }) => {
  await login(page);
  await openConfigTab(page, "Review");
  await ensureFieldVisible(page, "review:max_files");
  await setTextField(page.locator("#config-main"), "review:max_files", "54");
  await page.locator("#config-nav").getByRole("button", { name: "Providers", exact: true }).click();
  await page.getByRole("button", { name: "New provider", exact: true }).click();
  const drawer = page.locator("#config-editor");
  await drawer.locator("#cfg-drawer-kind").selectOption("ollama");
  await setTextField(drawer, "provider:id", "cross-page-provider");
  await drawer.getByRole("button", { name: "Save", exact: true }).click();
  await expect(drawer).toBeHidden();
  await page.locator("#config-nav").getByRole("button", { name: "Review", exact: true }).click();
  await page.getByRole("button", { name: "Save page changes", exact: true }).click();
  await expect(page.locator(".cfg-panel-conflict")).toContainText("Revision conflict");
  await expect(page.locator('[data-field-id="review:max_files"] input')).toHaveValue("54");
});

test("P6 regression: a lost restore response retries the same request and refreshes history", async ({ page }) => {
  await login(page);
  await openConfigTab(page);
  await page.getByRole("button", { name: "New provider", exact: true }).click();
  const drawer = page.locator("#config-editor");
  await drawer.locator("#cfg-drawer-kind").selectOption("ollama");
  await setTextField(drawer, "provider:id", "restore-retry-provider");
  await drawer.getByRole("button", { name: "Save", exact: true }).click();
  await expect(drawer).toBeHidden();
  const payloads: { baseRevision: number }[] = [];
  await page.route("**/api/admin/config/revisions/*/restore", async route => {
    payloads.push(route.request().postDataJSON());
    if (payloads.length === 1) await route.abort();
    else await route.continue();
  });
  await page.locator("#config-nav").getByRole("button", { name: "Versions", exact: true }).click();
  await page.locator("#config-main tbody tr").first().getByRole("button", { name: "Restore", exact: true }).click();
  await page.locator(".cfg-dialog").getByRole("button", { name: "Restore", exact: true }).click();
  await page.getByRole("button", { name: "Resubmit", exact: true }).click();
  await expect(page.locator("#config-status")).toContainText("Saved as revision");
  expect(payloads).toHaveLength(2);
  expect(payloads[1]).toEqual(payloads[0]);
  await expect(page.locator("#config-main tbody tr").first().locator("td").first()).toHaveText(String(payloads[0]!.baseRevision + 1));
});

test("P6 regression: template completion and staged routing preview use runtime semantics without publishing", async ({ page, request }) => {
  await login(page);
  await openConfigTab(page, "Workspaces");
  const token = await bearerToken(page);
  const before = await apiView(request, token);
  const drawer = page.locator("#config-editor");
  await page.getByRole("button", { name: "New workspace", exact: true }).click();
  await setTextField(drawer, "workspace:$name", "preview-workspace");
  await drawer.locator('[data-field-id="workspace:work_path"]').getByRole("button", { name: "Override", exact: true }).click();
  await setTextField(drawer, "workspace:work_path", "{{git.rep");
  await drawer.getByRole("option").filter({ hasText: "git.repository" }).click();
  await expect(drawer.locator('[data-field-id="workspace:work_path"] input')).toHaveValue("{{segment git.repository}}");
  const match = drawer.locator('[data-field-id="workspace:match"]');
  const matchSection = drawer.locator('details:has([data-field-id="workspace:match"])');
  if (await matchSection.getAttribute("open") === null) await matchSection.locator("summary").click();
  await match.getByRole("button", { name: "Override", exact: true }).click();
  await match.getByRole("button", { name: "Add Match row", exact: true }).click();
  const triggers = match.locator('[data-field-id="workspace:match[].triggers"]');
  await triggers.getByRole("button", { name: "Set value", exact: true }).click();
  await triggers.getByRole("checkbox", { name: "git-preview", exact: true }).check();
  await drawer.getByRole("button", { name: "Stage changes", exact: true }).click();
  await page.locator("#config-nav").getByRole("button", { name: "Routing", exact: true }).click();
  await page.getByRole("button", { name: "New route", exact: true }).click();
  await setTextField(drawer, "route:id", "preview-route");
  const workspace = drawer.locator('[data-field-id="route:workspace"]');
  await workspace.locator("select").selectOption("preview-workspace");
  await drawer.getByRole("button", { name: "Stage changes", exact: true }).click();
  await page.locator("#cfg-preview-repo-ref").fill("acme/app");
  await page.locator("#cfg-preview-trigger").selectOption("git-preview");
  const previewRequest = page.waitForRequest(request => request.url().endsWith("/preview-route"));
  await page.getByRole("button", { name: "Preview", exact: true }).click();
  expect((await previewRequest).postDataJSON().draft.operations[0]).toMatchObject({ record: { value: {
    match: [{ triggers: ["git-preview"] }], work_path: "{{segment git.repository}}",
  } } });
  await expect(page.locator(".cfg-preview-result")).toContainText("preview-workspace");
  await expect(page.locator(".cfg-preview-result")).toContainText("preview-route");
  expect((await apiView(request, token)).head).toEqual(before.head);
});

async function apiView(request: APIRequestContext, token: string): Promise<ConfigView> {
  const response = await request.get("/api/admin/config", { headers: { Authorization: `Bearer ${token}` } });
  expect(response.status()).toBe(200);
  return (await response.json()) as ConfigView;
}

/** Effective-globals subtree at a dotted prefix (lazy config view split). */
async function apiGlobals(request: APIRequestContext, token: string, prefix: string): Promise<unknown> {
  const response = await request.get(`/api/admin/config/globals?prefix=${prefix}`, { headers: { Authorization: `Bearer ${token}` } });
  expect(response.status()).toBe(200);
  return ((await response.json()) as { value: unknown }).value;
}

/** One entity collection's records (lazy config view split). */
async function apiCollection(request: APIRequestContext, token: string, kind: string): Promise<
  { id: string; name?: string; value?: unknown; source?: string; readonly?: boolean }[]
> {
  const response = await request.get(`/api/admin/config/collections/${kind}`, { headers: { Authorization: `Bearer ${token}` } });
  expect(response.status()).toBe(200);
  const body = (await response.json()) as { collections: Record<string, { records: never[] }> };
  return body.collections[kind]?.records ?? [];
}

async function apiStatusRevision(request: APIRequestContext, token: string): Promise<number | null> {
  const response = await request.get("/api/admin/config/status", { headers: { Authorization: `Bearer ${token}` } });
  expect(response.status()).toBe(200);
  const body = (await response.json()) as { manager?: { databaseRevision?: number | null } };
  return body.manager?.databaseRevision ?? null;
}

/** Fill a drawer/globals field, opening the "Set value" absent state first. */
async function setTextField(host: Locator, fieldId: string, value: string): Promise<void> {
  const row = host.locator(`[data-field-id="${fieldId}"]`);
  const control = row.locator("input,textarea").first();
  if ((await control.count()) === 0 || !(await control.isVisible())) {
    await row.getByRole("button", { name: "Set value" }).click();
  }
  await row.locator("input,textarea").first().fill(value);
}

/** Expand the collapsible <details> section containing a field (spec sections may start collapsed). */
async function ensureFieldVisible(page: Page, fieldId: string): Promise<Locator> {
  const row = page.locator(`#config-main [data-field-id="${fieldId}"]`);
  await row.waitFor({ state: "attached" });
  const section = page.locator(`#config-main details:has([data-field-id="${fieldId}"])`).first();
  if ((await section.count()) > 0 && (await section.getAttribute("open")) === null) {
    await section.locator("summary").first().click();
  }
  return row;
}

async function saveDrawerAndWaitRevision(page: Page, request: APIRequestContext, previousHead: number | null): Promise<number> {
  const drawer = page.locator("#config-editor");
  await drawer.getByRole("button", { name: "Save", exact: true }).click();
  const token = await bearerToken(page);
  await expect
    .poll(async () => apiStatusRevision(request, token), { message: "published revision should reach the runtime manager" })
    .toBe((previousHead ?? 0) + 1);
  await expect(drawer).toBeHidden();
  return (previousHead ?? 0) + 1;
}

/** Cancel a drawer; a dirty draft raises the discard confirmation first. */
async function cancelDrawerAndDiscard(page: Page): Promise<void> {
  const drawer = page.locator("#config-editor");
  await drawer.getByRole("button", { name: "Cancel", exact: true }).click();
  const dialog = page.locator(".cfg-dialog");
  if ((await dialog.count()) > 0) {
    await dialog.getByRole("button", { name: "Discard", exact: true }).click();
  }
  await expect(drawer).toBeHidden();
}

test.describe.serial("config management UI (P6 browser gate)", () => {
  test("config tab loads with page navigation and the revision status bar", async ({ page }) => {
    await login(page);
    await openConfigTab(page);
    const nav = page.locator("#config-nav");
    for (const label of ["Providers", "Model groups", "Triggers", "Channels", "Routing", "Agent", "Review", "Workspaces", "Queue", "Advanced", "Versions"]) {
      await expect(nav.getByRole("button", { name: label, exact: true })).toBeVisible();
    }
    const status = page.locator("#config-status");
    await expect(status).toContainText("namespace browser-test");
    await expect(status).toContainText("file ");
    // Providers page: the file-owned record shows source/state badges.
    const row = page.locator("#config-main tbody tr", { hasText: "file-llm" });
    await expect(row).toContainText("file");
    await expect(row).toContainText("enabled");
    await expect(row).toContainText("readonly");
  });

  test("file-owned provider is read-only with provenance and copy-as-new flow", async ({ page }) => {
    await login(page);
    await openConfigTab(page);
    const drawer = page.locator("#config-editor");
    await page.locator("#config-main tbody tr", { hasText: "file-llm" }).getByRole("button", { name: "View" }).click();
    await expect(drawer.locator(".cfg-drawer-title")).toHaveText("View file-llm");
    // U16: file source renders the record read-only — every control disabled.
    const controls = drawer.locator("[data-field-id] input, [data-field-id] select, [data-field-id] textarea");
    expect(await controls.count()).toBeGreaterThan(0);
    for (const control of await controls.all()) {
      await expect(control).toBeDisabled();
    }
    await expect(drawer.getByRole("button", { name: "Save" })).toHaveCount(0);
    // D-contract: copy as new database config → editable create draft.
    await drawer.getByRole("button", { name: "Copy as new database config" }).click();
    await expect(drawer.locator(".cfg-drawer-title")).toHaveText("New database config (copied from file-llm)");
    const idInput = drawer.locator('[data-field-id="provider:id"] input');
    await expect(idInput).toBeEnabled();
    await expect(idInput).toHaveValue("");
    // The copied base URL is prefilled but the new id must be chosen explicitly.
    await drawer.getByRole("button", { name: "Cancel" }).click();
    // Dirty drafts confirm before discarding.
    const discard = page.locator(".cfg-dialog", { hasText: "Discard unsaved changes?" });
    await expect(discard).toBeVisible();
    await discard.getByRole("button", { name: "Discard" }).click();
    await expect(drawer).toBeHidden();
  });

  test("publishes and clears compaction overrides on a file-owned workspace", async ({ page }) => {
    await login(page);
    await openConfigTab(page, "Workspaces");
    const drawer = page.locator("#config-editor");
    const openWorkspace = () => page.locator("#config-main tbody tr", { hasText: "default-project" })
      .getByRole("button", { name: "View", exact: true }).click();
    await openWorkspace();
    const threshold = drawer.getByLabel("Context threshold (%)", { exact: true });
    await threshold.fill("67");
    await drawer.getByRole("button", { name: "Save Context threshold (%)", exact: true }).click();
    await expect(drawer).toBeHidden();
    await openWorkspace();
    await expect(threshold).toHaveValue("67");
    await expect(drawer.getByRole("heading", { name: "Workspace compaction overrides" })).toBeVisible();
    const sourceRepo = drawer.locator('[data-field-id="workspace:source_repo.repo"] input');
    await expect(sourceRepo).toBeDisabled();
    await drawer.getByRole("button", { name: "Clear override for Context threshold (%)", exact: true }).click();
    await expect(drawer).toBeHidden();
    await openWorkspace();
    await expect(drawer.getByRole("button", { name: "Clear override for Context threshold (%)", exact: true })).toHaveCount(0);
    const tokenLimit = drawer.getByLabel("Context threshold (tokens)", { exact: true });
    await tokenLimit.fill("90000");
    await drawer.getByRole("button", { name: "Save Context threshold (tokens)", exact: true }).click();
    await expect(drawer).toBeHidden();
    await openWorkspace();
    await expect(tokenLimit).toHaveValue("90000");
    await drawer.getByRole("button", { name: "Clear override for Context threshold (tokens)", exact: true }).click();
    await expect(drawer).toBeHidden();
  });

  test("saves, masks, and clears a file workspace search key", async ({ page, request }) => {
    await login(page);
    await openConfigTab(page, "Workspaces");
    const drawer = page.locator("#config-editor");
    const openWorkspace = () => page.locator("#config-main tbody tr", { hasText: "default-project" })
      .getByRole("button", { name: "View", exact: true }).click();
    await openWorkspace();
    const providers = drawer.getByLabel("Search providers (comma separated)", { exact: true });
    await providers.fill("brave, tavily");
    await drawer.getByRole("button", { name: "Save Search providers (comma separated)", exact: true }).click();
    await expect(drawer).toBeHidden();
    await openWorkspace();
    await expect(providers).toHaveValue("brave, tavily");
    await drawer.getByLabel("Search key provider", { exact: true }).selectOption("exa");
    await drawer.getByLabel("Search key mode", { exact: true }).selectOption("literal");
    const key = drawer.getByLabel("Search key or environment variable", { exact: true });
    await expect(key).toHaveAttribute("type", "password");
    await key.fill("workspace-browser-search-fixture");
    await drawer.getByRole("button", { name: "Save search key override", exact: true }).click();
    await expect(drawer).toBeHidden();
    await openWorkspace();
    await drawer.getByLabel("Search key provider", { exact: true }).selectOption("exa");
    await expect(key).toHaveValue("");
    await expect(key).toHaveAttribute("type", "password");
    await expect(drawer.getByText("Database override · Key set", { exact: true })).toBeVisible();
    const records = await apiCollection(request, await bearerToken(page), "workspace");
    expect(JSON.stringify(records)).not.toContain("workspace-browser-search-fixture");
    await drawer.getByRole("button", { name: "Clear search key override", exact: true }).click();
    await expect(drawer).toBeHidden();
    await openWorkspace();
    await drawer.getByLabel("Search key provider", { exact: true }).selectOption("exa");
    await expect(drawer.getByRole("button", { name: "Clear search key override", exact: true })).toBeHidden();
    await drawer.getByRole("button", { name: "Clear override for Search providers (comma separated)", exact: true }).click();
    await expect(drawer).toBeHidden();
  });

  test("configures a file workspace SearXNG endpoint and token from Admin", async ({ page, request }) => {
    await login(page);
    await openConfigTab(page, "Workspaces");
    const drawer = page.locator("#config-editor");
    const openWorkspace = () => page.locator("#config-main tbody tr", { hasText: "default-project" })
      .getByRole("button", { name: "View", exact: true }).click();
    const save = async (label: string) => {
      await drawer.getByRole("button", { name: label, exact: true }).click();
      await expect(drawer).toBeHidden();
      await openWorkspace();
    };
    await openWorkspace();
    const providers = drawer.getByLabel("Search providers (comma separated)", { exact: true });
    await providers.fill("searxng");
    await save("Save Search providers (comma separated)");
    const endpoint = drawer.getByLabel("SearXNG endpoint", { exact: true });
    await endpoint.fill("https://workspace-search.invalid/aicr");
    await save("Save SearXNG endpoint");
    await expect(endpoint).toHaveValue("https://workspace-search.invalid/aicr");
    const keyProvider = drawer.getByLabel("Search key provider", { exact: true });
    await keyProvider.selectOption("searxng_token");
    await drawer.getByLabel("Search key mode", { exact: true }).selectOption("literal");
    const key = drawer.getByLabel("Search key or environment variable", { exact: true });
    const secret = "browser-searxng-token-fixture";
    await key.fill(secret);
    await save("Save search key override");
    await keyProvider.selectOption("searxng_token");
    await expect(key).toHaveValue("");
    await expect(drawer.getByText("Database override · Key set", { exact: true })).toBeVisible();
    const records = await apiCollection(request, await bearerToken(page), "workspace");
    expect(JSON.stringify(records)).not.toContain(secret);
    await save("Clear search key override");
    await save("Clear override for SearXNG endpoint");
    await expect(endpoint).toHaveValue("");
    await save("Clear override for Search providers (comma separated)");
  });

  test("publishes and clears code search diagnostics sampling", async ({ page, request }) => {
    await login(page);
    await openConfigTab(page, "Review");
    const path = "observability.review_metrics.query_plan_sample_rate";
    const retention = "observability.review_metrics.retention_days";
    const field = await ensureFieldVisible(page, "observability:review_metrics.query_plan_sample_rate");
    const retentionField = await ensureFieldVisible(page, "observability:review_metrics.retention_days");
    const token = await bearerToken(page);
    const initial = await apiGlobals(request, token, path);
    const initialRetention = await apiGlobals(request, token, retention);
    const set = field.getByRole("button", { name: "Set value", exact: true });
    if (await set.count()) await set.click();
    const setRetention = retentionField.getByRole("button", { name: "Set value", exact: true });
    if (await setRetention.count()) await setRetention.click();
    await field.locator("input").fill("0.375");
    await retentionField.locator("input").fill("14");
    const save = async () => {
      const [response] = await Promise.all([
        page.waitForResponse(res => res.url().endsWith("/config/changesets") && res.request().method() === "POST"),
        page.getByRole("button", { name: "Save page changes", exact: true }).click(),
      ]);
      expect(response.ok()).toBe(true);
    };
    await save();
    await expect(field.locator("input")).toHaveValue("0.375");
    expect(await apiGlobals(request, token, path)).toBe(0.375);
    expect(await apiGlobals(request, token, retention)).toBe(14);
    await field.getByRole("button", { name: "Clear (use default)", exact: true }).click();
    await retentionField.getByRole("button", { name: "Clear (use default)", exact: true }).click();
    await save();
    expect(await apiGlobals(request, token, path)).toEqual(initial);
    expect(await apiGlobals(request, token, retention)).toEqual(initialRetention);
  });

  test("edits metrics export settings and tests the active Collector connection", async ({ page, request }) => {
    const received: { body: Buffer; credential: string | undefined }[] = [];
    const collector = createServer(async (req, res) => {
      const body: Buffer[] = [];
      for await (const chunk of req) body.push(Buffer.from(chunk));
      received.push({ body: Buffer.concat(body), credential: req.headers.authorization });
      res.writeHead(200, { "content-type": "application/x-protobuf" }).end();
    });
    collector.listen(0, "127.0.0.1");
    try {
      await once(collector, "listening");
      const address = collector.address();
      if (!address || typeof address === "string") throw new Error("Expected a loopback HTTP address.");
      const endpoint = `http://127.0.0.1:${address.port}/v1/metrics`;
      await login(page);
      await openConfigTab(page, "Review");
      const endpointField = await ensureFieldVisible(page, "observability:review_metrics.otlp.endpoint");
      const enabledField = await ensureFieldVisible(page, "observability:review_metrics.otlp.enabled");
      const headersField = await ensureFieldVisible(page, "observability:review_metrics.otlp.headers");
      const activateField = async (field: Locator) => {
        const activate = field.getByRole("button", { name: "Set value", exact: true });
        if (await activate.count()) await activate.click();
      };
      const fields = [endpointField, enabledField, headersField];
      for (const field of fields) await activateField(field);
      await endpointField.locator("input").fill(endpoint);
      await enabledField.getByRole("checkbox").check();
      await headersField.getByRole("button", { name: /Add .* entry/ }).click();
      await headersField.locator(".cfg-map-key input").fill("Authorization");
      const value = headersField.locator('[data-field-id$="headers.*.value"]');
      const bound = headersField.locator('[data-field-id$="headers.*.bound_endpoint"]');
      await activateField(value);
      await activateField(bound);
      await value.locator('input[type="password"]').fill("Bearer browser-fixture-only");
      await bound.locator("input").fill(endpoint);
      const save = async () => {
        const [response] = await Promise.all([
          page.waitForResponse(res => res.url().endsWith("/config/changesets") && res.request().method() === "POST"),
          page.getByRole("button", { name: "Save page changes", exact: true }).click(),
        ]);
        expect(response.ok(), await response.text()).toBe(true);
      };
      await save();
      const token = await bearerToken(page);
      expect(await apiGlobals(request, token, "observability.review_metrics.otlp.endpoint")).toBe(endpoint);
      const trigger = page.getByRole("button", { name: "Test OTLP connection", exact: true });
      await expect(trigger).toBeEnabled();
      await trigger.click();
      await expect(page.getByText("Collector accepted the test metric", { exact: true })).toBeVisible();
      expect(received.some(item => item.body.includes("aicr_review_metrics_connection_test") && item.credential === "Bearer browser-fixture-only")).toBe(true);
      await expect(value.locator('input[type="password"]')).toHaveValue("");
      await headersField.getByRole("button", { name: "Remove entry", exact: true }).click();
      await save();
      await expect(headersField.locator(".cfg-map-key input")).toHaveCount(0);
      await expect.poll(() => received.some(item => item.credential === undefined)).toBe(true);
      for (const field of fields) await field.getByRole("button", { name: "Clear (use default)", exact: true }).last().click();
      await save();
      await expect(trigger).toBeDisabled();
    } finally {
      collector.closeAllConnections();
      await new Promise<void>(resolve => { collector.close(() => resolve()); });
    }
  });

  test("publishes and clears tiered review settings for a file workspace", async ({ page }) => {
    await login(page);
    await openConfigTab(page, "Workspaces");
    const drawer = page.locator("#config-editor");
    const openWorkspace = () => page.locator("#config-main tbody tr", { hasText: "default-project" })
      .getByRole("button", { name: "View", exact: true }).click();
    const save = async (label: string) => {
      await drawer.getByRole("button", { name: label, exact: true }).click();
      await expect(drawer).toBeHidden();
      await openWorkspace();
    };
    await openWorkspace();
    await expect(drawer.getByRole("heading", { name: "Workspace review routing" })).toBeVisible();
    for (const [label, name] of [["Review routing strategy", "证据选路"], ["Task planning strategy", "分档规划"]]) {
      const field = drawer.getByLabel(label, { exact: true });
      await field.fill(name);
      await save(`Save ${label}`);
      await expect(field).toHaveValue(name);
      await save(`Clear override for ${label}`);
      await expect(field).toHaveValue("");
    }
    await drawer.getByLabel("Classifier model group", { exact: true }).selectOption("default");
    await save("Save Classifier model group");
    await drawer.getByLabel("Simple review model group", { exact: true }).selectOption("default");
    await save("Save Simple review model group");
    await drawer.getByLabel("Tiered review", { exact: true }).selectOption("true");
    await save("Save Tiered review");
    await expect(drawer.getByLabel("Tiered review", { exact: true })).toHaveValue("true");
    await expect(drawer.getByLabel("Classifier model group", { exact: true })).toHaveValue("default");
    const sampleRate = drawer.getByLabel("Evaluation sampling rate (0–1)", { exact: true });
    await expect(sampleRate).toHaveValue("1");
    await sampleRate.fill("0.25");
    await save("Save Evaluation sampling rate (0–1)");
    await expect(sampleRate).toHaveValue("0.25");
    await expect(drawer.getByLabel("Simple shadow sampling rate", { exact: true })).toHaveValue("0.25");
    await save("Clear override for Evaluation sampling rate (0–1)");
    await expect(sampleRate).toHaveValue("1");
    await drawer.getByLabel("Simple shadow sampling rate", { exact: true }).fill("0.375");
    await save("Save Simple shadow sampling rate");
    await expect(drawer.getByLabel("Simple shadow sampling rate", { exact: true })).toHaveValue("0.375");
    const evaluation = drawer.getByLabel("Routing quality evaluation", { exact: true });
    await expect(evaluation).toHaveValue("true");
    await evaluation.selectOption("false");
    await save("Save Routing quality evaluation");
    await expect(evaluation).toHaveValue("false");
    const minimumRoutingSamples = drawer.getByLabel("Minimum effective routing samples per tier", { exact: true });
    await expect(minimumRoutingSamples).toHaveValue("30");
    await minimumRoutingSamples.fill("42");
    await save("Save Minimum effective routing samples per tier");
    await expect(minimumRoutingSamples).toHaveValue("42");
    await save("Clear override for Minimum effective routing samples per tier");
    await expect(minimumRoutingSamples).toHaveValue("30");
    const candidateLabel = "Daily candidate verification budget (USD, 0 disables verification)";
    const candidateBudget = drawer.getByLabel(candidateLabel, { exact: true });
    await expect(candidateBudget).toHaveValue("0");
    await candidateBudget.fill("0.5");
    await save(`Save ${candidateLabel}`);
    await expect(candidateBudget).toHaveValue("0.5");
    await save(`Clear override for ${candidateLabel}`);
    await expect(candidateBudget).toHaveValue("0");
    const blindGroup = drawer.getByLabel("AI audit model group", { exact: true });
    await expect(blindGroup).toHaveValue("");
    await blindGroup.selectOption("default");
    await save("Save AI audit model group");
    await expect(blindGroup).toHaveValue("default");
    await save("Clear override for AI audit model group");
    await expect(blindGroup).toHaveValue("");
    const specialistLabel = "Daily specialist review budget (USD, 0 disables review)";
    const specialistBudget = drawer.getByLabel(specialistLabel, { exact: true });
    await expect(specialistBudget).toHaveValue("0");
    await specialistBudget.fill("1.25");
    await save(`Save ${specialistLabel}`);
    await expect(specialistBudget).toHaveValue("1.25");
    await specialistBudget.fill("unlimited");
    await save(`Save ${specialistLabel}`);
    await expect(specialistBudget).toHaveValue("unlimited");
    await save(`Clear override for ${specialistLabel}`);
    await expect(specialistBudget).toHaveValue("0");
    const dataPaths = drawer.getByLabel("Additional data paths (one per line)", { exact: true });
    await expect(drawer.getByLabel("AI audit sampling rate", { exact: true })).toHaveValue("0.1");
    await expect(drawer.getByLabel("Independent AI audit", { exact: true })).toHaveValue("false");
    const timeout = drawer.getByLabel("Specialist timeout (seconds)", { exact: true });
    await expect(timeout).toHaveValue("");
    await timeout.fill("1200");
    await save("Save Specialist timeout (seconds)");
    await expect(timeout).toHaveValue("1200");
    await save("Clear override for Specialist timeout (seconds)");
    await expect(timeout).toHaveValue("");
    const maxRoles = drawer.getByLabel("Maximum specialist roles per batch", { exact: true });
    await expect(maxRoles).toHaveValue("4");
    await maxRoles.fill("6");
    await save("Save Maximum specialist roles per batch");
    await expect(maxRoles).toHaveValue("6");
    await save("Clear override for Maximum specialist roles per batch");
    await expect(maxRoles).toHaveValue("4");
    const expanded = drawer.getByLabel("Additional specialist reviews", { exact: true });
    await expect(drawer.getByLabel("Reuse cited lines for verification", { exact: true })).toHaveValue("false");
    await expect(expanded).toHaveValue("false");
    await expanded.selectOption("true");
    await save("Save Additional specialist reviews");
    await expect(expanded).toHaveValue("true");
    await save("Clear override for Additional specialist reviews");
    await expect(expanded).toHaveValue("false");
    await expect(dataPaths).toHaveValue("");
    await dataPaths.fill("db/ledger\n\nsrc/payments.ts");
    await save("Save Additional data paths (one per line)");
    await expect(dataPaths).toHaveValue("db/ledger\nsrc/payments.ts");
    await save("Clear override for Additional data paths (one per line)");
    await expect(dataPaths).toHaveValue("");
    const shadowBudget = drawer.getByLabel("Daily shadow budget (USD; 0 disables background comparisons)", { exact: true });
    await expect(shadowBudget).toHaveValue("0");
    await shadowBudget.fill("2.5");
    await save("Save Daily shadow budget (USD; 0 disables background comparisons)");
    await expect(shadowBudget).toHaveValue("2.5");
    const shadowConcurrency = drawer.getByLabel("Maximum concurrent shadow jobs", { exact: true });
    await expect(shadowConcurrency).toHaveValue("1");
    await shadowConcurrency.fill("2");
    await save("Save Maximum concurrent shadow jobs");
    await expect(shadowConcurrency).toHaveValue("2");
    await save("Clear override for Maximum concurrent shadow jobs");
    await expect(shadowConcurrency).toHaveValue("1");
    await save("Clear override for Daily shadow budget (USD; 0 disables background comparisons)");
    await expect(shadowBudget).toHaveValue("0");
    await save("Clear override for Simple shadow sampling rate");
    await expect(drawer.getByLabel("Simple shadow sampling rate", { exact: true })).toHaveValue("1");
    await save("Clear override for Routing quality evaluation");
    await expect(evaluation).toHaveValue("true");
    await save("Clear override for Tiered review");
    await expect(drawer.getByLabel("Tiered review", { exact: true })).toHaveValue("false");
    await save("Clear override for Classifier model group");
    await save("Clear override for Simple review model group");
    await expect(drawer.getByLabel("Long task routing", { exact: true })).toHaveCount(0);
  });

  test("manages machine review API credentials globally and in a file workspace", async ({ page, request }) => {
    await login(page);
    await openConfigTab(page, "Advanced");
    const globalPanel = page.locator("#config-main").getByRole("heading", { name: "Machine review API" });
    await expect(globalPanel).toBeVisible();
    const globalTokens = page.locator("#cfg-global-review-api-tokens");
    const globalSecret = Buffer.alloc(32, 17).toString("base64url");
    await globalTokens.fill(JSON.stringify([{ id: "browser-ops", principal: "ops", scopes: ["review:read"],
      workspaces: ["default-project"], secret: { value: globalSecret } }]));
    await page.getByRole("button", { name: "Save review API settings", exact: true }).click();
    await expect(globalTokens).toHaveValue(/"id": "browser-ops"[\s\S]*"secret": "<redacted>"/u);
    await expect(globalTokens).not.toHaveValue(new RegExp(globalSecret, "u"));
    await openConfigTab(page, "Workspaces");
    const drawer = page.locator("#config-editor");
    const openWorkspace = () => page.locator("#config-main tbody tr", { hasText: "default-project" })
      .getByRole("button", { name: "View", exact: true }).click();
    await openWorkspace();
    const workspaceSecret = Buffer.alloc(32, 19).toString("base64url");
    const workspaceTokens = drawer.getByLabel("Review API tokens (JSON)", { exact: true });
    await workspaceTokens.fill(JSON.stringify([{ id: "browser-workspace", principal: "ci", scopes: ["review:create"],
      secret: { value: workspaceSecret } }]));
    await drawer.getByRole("button", { name: "Save review API settings", exact: true }).click();
    await expect(drawer).toBeHidden();
    await openWorkspace();
    await expect(workspaceTokens).toHaveValue(/"id": "browser-workspace"[\s\S]*"secret": "<redacted>"/u);
    expect(JSON.stringify(await apiCollection(request, await bearerToken(page), "workspace"))).not.toContain(workspaceSecret);
    await drawer.getByRole("button", { name: "Clear review API token override", exact: true }).click();
    await expect(drawer).toBeHidden();
    await openWorkspace();
    const aliases = drawer.getByLabel("SVN and Perforce branch aliases (JSON)");
    await aliases.fill(JSON.stringify({ stable: { svn_path: "branches/stable" }, main: { p4_depot: "//depot/main/..." } }));
    await drawer.getByRole("button", { name: "Save branch aliases", exact: true }).click();
    await expect(drawer).toBeHidden();
    await openWorkspace();
    await expect(aliases).toHaveValue(/branches\/stable/u);
    await expect(aliases).toHaveValue(/\/\/depot\/main\/\.\.\./u);
    await drawer.getByRole("button", { name: "Clear branch alias override", exact: true }).click();
    await expect(drawer).toBeHidden();
    await openConfigTab(page, "Advanced");
    await globalTokens.fill("[]");
    const [saved, refreshed] = await Promise.all([
      page.waitForResponse(response => response.url().endsWith("/config/changesets") && response.request().method() === "POST"),
      page.waitForResponse(response => {
        const url = new URL(response.url());
        return url.pathname.endsWith("/config/globals") && url.searchParams.get("prefix") === "review_api";
      }),
      page.getByRole("button", { name: "Save review API settings", exact: true }).click(),
    ]);
    expect(saved.ok()).toBe(true);
    expect(await refreshed.json()).toMatchObject({ value: { tokens: [] } });
    await expect(globalTokens).toHaveValue("[]");
  });

  test("E03: copy-as-new of a file-owned provider saves as a database record", async ({ page, request }) => {
    await login(page);
    await openConfigTab(page);
    const drawer = page.locator("#config-editor");
    await page.locator("#config-main tbody tr", { hasText: "file-llm" }).getByRole("button", { name: "View" }).click();
    await expect(drawer.locator(".cfg-drawer-title")).toHaveText("View file-llm");
    await drawer.getByRole("button", { name: "Copy as new database config" }).click();
    await expect(drawer.locator(".cfg-drawer-title")).toHaveText("New database config (copied from file-llm)");
    // The id must be chosen explicitly; base URL and env reference carry over.
    const idInput = drawer.locator('[data-field-id="provider:id"] input');
    await expect(idInput).toBeEnabled();
    await expect(idInput).toHaveValue("");
    await expect(drawer.locator('[data-field-id="provider:base_url"] input')).toHaveValue("http://127.0.0.1:9/v1");
    await expect(drawer.locator('[data-field-id="provider:api_key_env"] input')).toHaveValue("AICR_BROWSER_LLM_KEY");
    await idInput.fill("copied-llm");
    await drawer.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.locator("#config-status")).toContainText("Saved as revision");
    await expect(drawer).toBeHidden();
    // The copy landed as a database-sourced record (fail-closed grant in the fixture).
    const token = await bearerToken(page);
    const copied = (await apiCollection(request, token, "provider")).find((record) => record.name === "copied-llm");
    expect(copied).toMatchObject({ source: "database", readonly: false });
    expect(copied?.value).toMatchObject({
      id: "copied-llm", kind: "openai_compatible",
      base_url: "http://127.0.0.1:9/v1", api_key_env: "AICR_BROWSER_LLM_KEY",
    });
    // The file-owned original is untouched: badges and the read-only View drawer.
    const row = page.locator("#config-main tbody tr", { hasText: "file-llm" });
    await expect(row).toContainText("file");
    await expect(row).toContainText("readonly");
    await row.getByRole("button", { name: "View" }).click();
    await expect(drawer.locator(".cfg-drawer-title")).toHaveText("View file-llm");
    const controls = drawer.locator("[data-field-id] input, [data-field-id] select, [data-field-id] textarea");
    expect(await controls.count()).toBeGreaterThan(0);
    for (const control of await controls.all()) {
      await expect(control).toBeDisabled();
    }
    await drawer.getByRole("button", { name: "Close" }).click();
    await expect(drawer).toBeHidden();
  });

  test("provider CRUD publishes revisions that take effect immediately", async ({ page, request }) => {
    await login(page);
    await openConfigTab(page);
    const drawer = page.locator("#config-editor");
    const token = await bearerToken(page);
    const headBefore = await apiStatusRevision(request, token);

    // Create (the fixture declares a fail-closed secret_refs grant for exactly
    // this id/destination pair).
    await page.getByRole("button", { name: "New provider" }).click();
    await expect(drawer.locator(".cfg-drawer-title")).toHaveText("New provider");
    // Create drafts start enabled with the first kind preselected (U14).
    await expect(drawer.locator("#cfg-drawer-kind")).toHaveValue("openai_compatible");
    await setTextField(drawer, "provider:id", "db-provider");
    await setTextField(drawer, "provider:base_url", "http://127.0.0.1:9/v1");
    await setTextField(drawer, "provider:api_key_env", "AICR_BROWSER_LLM_KEY");
    const rev1 = await saveDrawerAndWaitRevision(page, request, headBefore);
    const row = page.locator("#config-main tbody tr", { hasText: "db-provider" });
    await expect(row).toContainText("database");

    // Edit: set a numeric timeout (not a destination field → grant unaffected).
    await row.getByRole("button", { name: "Edit" }).click();
    await expect(drawer.locator(".cfg-drawer-title")).toHaveText("Edit db-provider");
    await setTextField(drawer, "provider:timeout_ms", "45000");
    const rev2 = await saveDrawerAndWaitRevision(page, request, rev1);
    void rev2;

    // Disable / enable are one-changeset immediate actions.
    await row.getByRole("button", { name: "Disable" }).click();
    await expect(row).toContainText("disabled");
    await row.getByRole("button", { name: "Enable" }).click();
    await expect(row).not.toContainText("disabled");

    // Delete with explicit confirmation.
    page.once("dialog", (dialog) => void dialog.accept());
    await row.getByRole("button", { name: "Delete" }).click();
    const confirm = page.locator(".cfg-dialog, [role='dialog'], .cfg-panel", { hasText: "Delete db-provider" });
    await confirm.getByRole("button", { name: "Delete" }).click();
    await expect(page.locator("#config-main tbody tr", { hasText: "db-provider" })).toHaveCount(0);
  });

  test("revision conflict keeps the draft and rebase-retry publishes it", async ({ page, request, browser }) => {
    await login(page);
    await openConfigTab(page);
    const drawer = page.locator("#config-editor");
    // Arrange: a database provider to edit.
    await page.getByRole("button", { name: "New provider" }).click();
    await setTextField(drawer, "provider:id", "db-provider");
    await setTextField(drawer, "provider:base_url", "http://127.0.0.1:9/v1");
    await setTextField(drawer, "provider:api_key_env", "AICR_BROWSER_LLM_KEY");
    const token = await bearerToken(page);
    const head0 = await apiStatusRevision(request, token);
    const rev1 = await saveDrawerAndWaitRevision(page, request, head0);

    // Open the edit drawer (captures baseRevision = rev1 in the draft).
    await page.locator("#config-main tbody tr", { hasText: "db-provider" }).getByRole("button", { name: "Edit" }).click();
    await expect(drawer.locator(".cfg-drawer-title")).toHaveText("Edit db-provider");
    await setTextField(drawer, "provider:timeout_ms", "30000");

    // Concurrent writer moves the head via the API (second client).
    const token2 = await apiLogin(request);
    const view = await apiView(request, token2);
    const concurrent = await request.post("/api/admin/config/changesets", {
      headers: { Authorization: `Bearer ${token2}` },
      data: {
        baseRevision: rev1,
        fileDigest: view.fileDigest,
        operationId: `conflict-${Date.now()}`,
        operations: [
          { op: "update", collection: "providers", recordId: "db-provider", value: { id: "db-provider", kind: "openai_compatible", base_url: "http://127.0.0.1:9/v1", api_key_env: "AICR_BROWSER_LLM_KEY", timeout_ms: 99000 } },
        ],
      },
    });
    expect(concurrent.status()).toBe(200);

    // The stale drawer save conflicts: the draft is preserved with a diff.
    await drawer.getByRole("button", { name: "Save", exact: true }).click();
    const conflict = drawer.locator(".cfg-panel-conflict");
    await expect(conflict).toBeVisible();
    await expect(conflict).toContainText("Revision conflict");
    await expect(conflict).toContainText("Your draft is preserved");
    await expect(drawer.locator(".cfg-drawer-title")).toHaveText("Edit db-provider");

    // Rebase-and-retry with the same operation id publishes the draft.
    await conflict.getByRole("button", { name: "Keep my changes and retry" }).click();
    await expect.poll(async () => apiStatusRevision(request, token)).toBe(rev1 + 2);
    await expect(drawer).toBeHidden();

    // Cleanup.
    page.once("dialog", (dialog) => void dialog.accept());
    await page.locator("#config-main tbody tr", { hasText: "db-provider" }).getByRole("button", { name: "Delete" }).click();
    const confirm = page.locator(".cfg-dialog, [role='dialog'], .cfg-panel", { hasText: "Delete db-provider" });
    await confirm.getByRole("button", { name: "Delete" }).click();
    await expect(page.locator("#config-main tbody tr", { hasText: "db-provider" })).toHaveCount(0);
    void browser;
  });

  test("provider preset prefills a new provider draft and stays editable", async ({ page, request }) => {
    await login(page);
    await openConfigTab(page);
    const drawer = page.locator("#config-editor");

    await page.getByRole("button", { name: "New provider" }).click();
    await expect(drawer.locator(".cfg-drawer-title")).toHaveText("New provider");
    const picker = drawer.locator("#cfg-provider-preset");
    await expect(picker).toBeVisible();
    await expect(picker.locator("option", { hasText: "Anthropic-compatible" }).first()).toBeAttached();
    const token = await bearerToken(page);
    const headBefore = await apiStatusRevision(request, token);
    await picker.selectOption("deepseek");
    await expect(drawer.locator('[data-field-id="provider:id"] input')).toHaveValue("");
    await drawer.getByRole("button", { name: "Apply preset" }).click();
    await expect(drawer.locator("#cfg-drawer-kind")).toHaveValue("openai_compatible");

    // Anthropic-compatible preset switches the kind and prefills the endpoint.
    await picker.selectOption("kimi-for-coding-anthropic");
    await expect(drawer.locator("[data-role='preset-note']")).toContainText("https://api.kimi.com/coding");
    await drawer.getByRole("button", { name: "Apply preset" }).click();
    await expect(drawer.locator("#cfg-drawer-kind")).toHaveValue("anthropic");
    await expect(drawer.locator('[data-field-id="provider:id"] input')).toHaveValue("kimi-for-coding-anthropic");
    await expect(drawer.locator('[data-field-id="provider:base_url"] input')).toHaveValue("https://api.kimi.com/coding");
    await expect(drawer.locator('[data-field-id="provider:api_key_env"] input')).toHaveValue("KIMI_API_KEY");
    await expect(drawer.locator('[data-field-id="provider:catalog_provider"] input')).toHaveValue("kimi-code-plan-cn");

    // Prefilled drafts remain editable: point the env reference at the fixture
    // secret so publish validation accepts it, then save.
    await setTextField(drawer, "provider:api_key_env", "AICR_BROWSER_LLM_KEY");
    expect(await apiStatusRevision(request, token)).toBe(headBefore);
    await saveDrawerAndWaitRevision(page, request, headBefore);
    const row = page.locator("#config-main tbody tr", { hasText: "kimi-for-coding-anthropic" });
    await expect(row).toContainText("database");

    // Edit drawers of existing records do not offer the preset picker.
    await row.getByRole("button", { name: "Edit" }).click();
    await expect(drawer.locator(".cfg-drawer-title")).toHaveText("Edit kimi-for-coding-anthropic");
    await expect(drawer.locator("#cfg-provider-preset")).toHaveCount(0);
    await expect(drawer.locator("#cfg-drawer-kind")).toHaveValue("anthropic");
    await expect(drawer.locator('[data-field-id="provider:base_url"] input')).toHaveValue("https://api.kimi.com/coding");
    await expect(drawer.locator('[data-field-id="provider:catalog_provider"] input')).toHaveValue("kimi-code-plan-cn");
    await drawer.getByRole("button", { name: "Cancel", exact: true }).click();

    // Cleanup.
    page.once("dialog", (dialog) => void dialog.accept());
    await page.locator("#config-main tbody tr", { hasText: "kimi-for-coding-anthropic" }).getByRole("button", { name: "Delete" }).click();
    const confirmDelete = page.locator(".cfg-dialog, [role='dialog'], .cfg-panel", { hasText: "Delete kimi-for-coding-anthropic" });
    await confirmDelete.getByRole("button", { name: "Delete" }).click();
    await expect(page.locator("#config-main tbody tr", { hasText: "kimi-for-coding-anthropic" })).toHaveCount(0);
  });

  test("provider preset preserves a literal key without adding a conflicting env reference", async ({ page }) => {
    await login(page);
    await openConfigTab(page);
    const drawer = page.locator("#config-editor");
    await page.getByRole("button", { name: "New provider", exact: true }).click();
    await drawer.locator("#cfg-provider-preset").selectOption("deepseek");
    await drawer.getByRole("button", { name: "Apply preset" }).click();
    await setTextField(drawer, "provider:api_key", "preset-literal-key");
    await drawer.locator("#cfg-provider-preset").selectOption("kimi-for-coding-anthropic");
    await drawer.getByRole("button", { name: "Apply preset" }).click();
    await expect(drawer.locator('[data-field-id="provider:api_key"] input')).toHaveValue("preset-literal-key");
    await expect(drawer.locator('[data-field-id="provider:api_key_env"] input')).toHaveCount(0);
    await setTextField(drawer, "provider:id", "preset-literal-provider");
    await drawer.getByRole("button", { name: "Save", exact: true }).click();
    await expect(drawer).toBeHidden();
    const row = page.locator("#config-main tbody tr", { hasText: "preset-literal-provider" });
    await row.getByRole("button", { name: "Edit", exact: true }).click();
    await expect(drawer.locator('[data-field-id="provider:api_key_env"] input')).toHaveCount(0);
    await expect(drawer.locator('[data-field-id="provider:api_key"]')).toContainText("A value is stored");
    await drawer.getByRole("button", { name: "Cancel", exact: true }).click();
    await row.getByRole("button", { name: "Delete", exact: true }).click();
    await page.locator(".cfg-dialog").getByRole("button", { name: "Delete", exact: true }).click();
    await expect(row).toHaveCount(0);
  });

  test("workspace defaults support explicit inherit/override round-trips", async ({ page }) => {
    await login(page);
    await openConfigTab(page, "Workspaces");
    const main = page.locator("#config-main");
    const row = await ensureFieldVisible(page, "workspaces:defaults.review.max_files");
    // Override the inherited/default value, save, then return to inherit.
    // Note: input values never appear in textContent — assert control state.
    await row.getByRole("button", { name: "Override" }).click();
    await row.locator("input").first().fill("42");
    await main.getByRole("button", { name: "Save page changes" }).click();
    await expect(page.locator("#config-status")).toContainText("Saved as revision");
    await expect(row.locator("input").first()).toHaveValue("42");
    await expect(row.getByRole("button", { name: "Override" })).toHaveAttribute("aria-pressed", "true");
    await row.getByRole("button", { name: "Inherit" }).click();
    await main.getByRole("button", { name: "Save page changes" }).click();
    await expect(page.locator("#config-status")).toContainText("Saved as revision");
    await expect(row.getByRole("button", { name: "Inherit" })).toHaveAttribute("aria-pressed", "true");
  });
  test("configuration content renders as inert text (no HTML injection)", async ({ page }) => {
    await login(page);
    await openConfigTab(page, "Review");
    const main = page.locator("#config-main");
    const payload = '<img src=x onerror="window.__xss=(window.__xss||0)+1">';
    const row = await ensureFieldVisible(page, "review:labels.auto_tag");
    await row.getByRole("button", { name: "Set value" }).click();
    await row.locator("input").first().fill(payload);
    await main.getByRole("button", { name: "Save page changes" }).click();
    await expect(page.locator("#config-status")).toContainText("Saved as revision");
    // The saved value re-renders as inert text/data, never as markup.
    const rendered = await ensureFieldVisible(page, "review:labels.auto_tag");
    await expect(rendered.locator("input").first()).toHaveValue(payload);
    expect(await page.evaluate(() => (window as unknown as { __xss?: number }).__xss)).toBeUndefined();
    expect(await rendered.locator("img").count()).toBe(0);
  });

  test("narrow viewport keeps navigation, tables and the editor usable", async ({ page }) => {
    await page.setViewportSize({ width: 480, height: 900 });
    await login(page);
    await openConfigTab(page);
    // Collapsed layout: the nav switches to a horizontal strip.
    await expect(page.locator("#config-nav")).toHaveCSS("flex-direction", "row");
    await expect(page.locator("#config-nav button", { hasText: "Providers" })).toBeVisible();
    // Entity tables live in a horizontal scroll container.
    await expect(page.locator("#config-main .table-scroll")).toBeVisible();
    // The drawer still opens and closes.
    await page.locator("#config-main tbody tr", { hasText: "file-llm" }).getByRole("button", { name: "View" }).click();
    const drawer = page.locator("#config-editor");
    await expect(drawer.locator(".cfg-drawer-title")).toHaveText("View file-llm");
    await drawer.getByRole("button", { name: "Close" }).click();
    await expect(drawer).toBeHidden();
    await page.getByRole("button", { name: "New provider", exact: true }).click();
    const preset = drawer.locator(".cfg-provider-preset");
    await expect(preset).toBeVisible();
    expect(await preset.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    await drawer.getByRole("button", { name: "Cancel", exact: true }).click();
  });

  test("ordered-list rows move with keyboard (Alt+Arrow)", async ({ page }) => {
    await login(page);
    await openConfigTab(page, "Model groups");
    await page.getByRole("button", { name: "New model group" }).click();
    const drawer = page.locator("#config-editor");
    await expect(drawer.locator(".cfg-drawer-title")).toHaveText("New model group");
    await setTextField(drawer, "model_group:$name", "kb-group");
    const list = drawer.locator('[data-field-id="model_group:entries"]');
    // Two rows with distinct models.
    for (const model of ["model-a", "model-b"]) {
      await list.getByRole("button", { name: "Add Model entries row" }).click();
      const rowItem = list.locator("ol li, .cfg-olist-row").last();
      await rowItem.locator("select").first().selectOption("file-llm");
      await rowItem.locator("input").first().fill(model);
    }
    const firstRow = list.locator("ol li, .cfg-olist-row").first();
    await expect(firstRow.locator("input").first()).toHaveValue("model-a");
    // Keyboard move: focus the first row, Alt+ArrowDown swaps the order.
    await firstRow.focus();
    await page.keyboard.press("Alt+ArrowDown");
    await expect(list.locator("ol li, .cfg-olist-row").first().locator("input").first()).toHaveValue("model-b");
    await drawer.getByRole("button", { name: "Cancel" }).click();
  });

  test("route preview evaluates a sample event against published routing", async ({ page }) => {
    await login(page);
    await openConfigTab(page, "Routing");
    const main = page.locator("#config-main");
    await main.locator("#cfg-preview-repo-ref").fill("acme/app");
    await main.getByRole("button", { name: "Preview" }).click();
    // The fixture workspace binds trigger git-main + repo acme/app → match.
    await expect(main).toContainText("default-project");
  });

  test("versions page lists revisions and restore publishes a new head", async ({ page, request }) => {
    await login(page);
    await openConfigTab(page);
    const drawer = page.locator("#config-editor");
    // Arrange two revisions: create then edit a provider.
    await page.getByRole("button", { name: "New provider" }).click();
    await setTextField(drawer, "provider:id", "db-provider");
    await setTextField(drawer, "provider:base_url", "http://127.0.0.1:9/v1");
    await setTextField(drawer, "provider:api_key_env", "AICR_BROWSER_LLM_KEY");
    const token = await bearerToken(page);
    const head0 = await apiStatusRevision(request, token);
    const rev1 = await saveDrawerAndWaitRevision(page, request, head0);
    await page.locator("#config-main tbody tr", { hasText: "db-provider" }).getByRole("button", { name: "Edit" }).click();
    await setTextField(drawer, "provider:timeout_ms", "12345");
    await saveDrawerAndWaitRevision(page, request, rev1);

    await openConfigTab(page, "Versions");
    const main = page.locator("#config-main");
    await expect(main).toContainText("Head revision");
    const rows = main.locator("tbody tr");
    // The namespace accumulates revisions from earlier tests; the newest head is listed first.
    await expect(rows.first().locator("td").first()).toHaveText(String(rev1 + 1));
    // View shows the redacted audit detail (entity ids per S06); Restore publishes a new head.
    await rows.first().getByRole("button", { name: "View" }).click();
    await expect(main.locator("[data-role=revision-detail]")).toContainText("db-provider");
    await rows.first().getByRole("button", { name: "Restore" }).click();
    const confirm = page.locator(".cfg-dialog, [role='dialog'], .cfg-panel");
    await confirm.getByRole("button", { name: /Restore/ }).click();
    await expect.poll(async () => apiStatusRevision(request, token)).toBe(rev1 + 2);
  });

  test("database-priority prefixes stay editable and reset to file/default values", async ({ page, request }) => {
    const token = await apiLogin(request);
    const initial = await apiView(request, token);
    const seeded = await request.post("/api/admin/config/changesets", {
      headers: { Authorization: `Bearer ${token}` },
      data: {
        baseRevision: initial.head?.activeRevision ?? null,
        fileDigest: initial.fileDigest,
        operationId: "db-priority-reset-seed",
        operations: [{ op: "set", path: ["review", "max_files"], value: 61 }],
      },
    });
    expect(seeded.status()).toBe(200);

    await login(page);

    // §3.15 exception: agent is a database-priority prefix, so the fixture's
    // file-owned agent.sandbox.kind stays editable instead of locking.
    await openConfigTab(page, "Agent");
    const sandboxKind = page.locator('#config-main [data-field-id="agent:sandbox.kind"] select');
    await expect(sandboxKind).toBeVisible();
    await expect(sandboxKind).toBeEnabled();
    await expect(sandboxKind).toHaveValue("native");

    // Review shows the seeded database value; the reset button clears every
    // database override under the page's database-priority prefixes.
    await openConfigTab(page, "Review");
    const maxFiles = await ensureFieldVisible(page, "review:max_files");
    await expect(maxFiles.locator("input")).toHaveValue("61");
    // A second editor changes the head after this page froze its revision.
    const concurrent = await apiView(request, token);
    const changed = await request.post("/api/admin/config/changesets", {
      headers: { Authorization: `Bearer ${token}` },
      data: { baseRevision: concurrent.head?.activeRevision ?? null, fileDigest: concurrent.fileDigest,
        operationId: "db-priority-reset-conflict", operations: [{ op: "set", path: ["review", "max_files"], value: 75 }] },
    });
    expect(changed.status()).toBe(200);
    await page.locator("#config-main").getByRole("button", { name: "Reset database overrides", exact: true }).click();
    await page.locator(".cfg-dialog").getByRole("button", { name: "Reset", exact: true }).click();
    const conflict = page.locator("#config-main .cfg-panel-conflict");
    await expect(conflict).toContainText("75");
    expect(await apiGlobals(request, token, "review.max_files")).toBe(75);
    await conflict.getByRole("button", { name: "Keep my changes and retry", exact: true }).click();
    await expect(page.locator("#config-status")).toContainText("Saved as revision");
    // Resetting the override restores the review limit from the file fixture.
    expect(await apiGlobals(request, token, "review.max_files")).toBe(2000);

    // Nothing left to reset: the button warns instead of publishing.
    await page.locator("#config-main").getByRole("button", { name: "Reset database overrides", exact: true }).click();
    await expect(page.locator("#config-status")).toContainText("No database overrides to reset");
  });

  test("history retention overrides YAML and resets to YAML or defaults", async ({ page, request }) => {
    const token = await apiLogin(request);
    const initial = await apiView(request, token);
    const sections = ["recent_runs", "events", "queue"];
    const response = await request.post("/api/admin/config/changesets", {
      headers: { Authorization: `Bearer ${token}` },
      data: { baseRevision: initial.head?.activeRevision ?? null, fileDigest: initial.fileDigest,
        operationId: "history-retention-browser", operations: sections.flatMap(section => [
          { op: "set", path: ["storage", "retention", section, "max_count"], value: 1200 },
          { op: "set", path: ["storage", "retention", section, "max_age_months"], value: 9 },
        ]) },
    });
    expect(response.status()).toBe(200);
    await login(page);
    await openConfigTab(page, "Advanced");
    for (const section of sections) {
      for (const [field, value] of [["max_count", "1200"], ["max_age_months", "9"]]) {
        const row = await ensureFieldVisible(page, `storage:retention.${section}.${field}`);
        await expect(row.locator("input")).toBeEnabled();
        await expect(row.locator("input")).toHaveValue(value!);
      }
    }
    await expect(page.locator('#config-main [data-field-id="storage:database.kind"] select')).toBeDisabled();
    const editableCount = await ensureFieldVisible(page, "storage:retention.events.max_count");
    await editableCount.locator("input").fill("1300");
    await page.locator("#config-main").getByRole("button", { name: "Save page changes", exact: true }).click();
    await expect(page.locator("#config-status")).toContainText("Saved as revision");
    await page.reload();
    await openConfigTab(page, "Advanced");
    await expect((await ensureFieldVisible(page, "storage:retention.events.max_count")).locator("input")).toHaveValue("1300");
    await page.locator("#config-main").getByRole("button", { name: "Reset database overrides", exact: true }).click();
    await page.locator(".cfg-dialog").getByRole("button", { name: "Reset", exact: true }).click();
    await expect(page.locator("#config-status")).toContainText("Saved as revision");
    for (const [section, count, months] of [["recent_runs", "2000", "6"], ["events", "1500", "3"], ["queue", "1000", "6"]]) {
      const countRow = await ensureFieldVisible(page, `storage:retention.${section}.max_count`);
      if (section !== "events") {
        // Optional parents remain absent after reset, preserving old snapshot
        // canonicalization. The editor offers the consumer default on Set value.
        await expect(countRow).toContainText("Not set");
        await countRow.getByRole("button", { name: "Set value", exact: true }).click();
      }
      await expect(countRow.locator("input")).toHaveValue(count!);
      const ageRow = await ensureFieldVisible(page, `storage:retention.${section}.max_age_months`);
      if (section !== "events") await ageRow.getByRole("button", { name: "Set value", exact: true }).click();
      await expect(ageRow.locator("input")).toHaveValue(months!);
    }
    // The default previews above were never saved as database overrides.
    await page.reload();
  });

  test("templates and prompts pages manage documents and copy built-in assets", async ({ page, request }) => {
    const token = await apiLogin(request);
    await login(page);
    const drawer = page.locator("#config-editor");

    // Templates: create a markdown document with frontmatter metadata.
    await openConfigTab(page, "Templates");
    await page.getByRole("button", { name: "New template", exact: true }).click();
    await setTextField(drawer, "template:$name", "browser-summary");
    await setTextField(drawer, "template:*", "---\nname: 浏览器汇总\n---\nSummary {{run.id}}\n");
    await drawer.getByRole("button", { name: "Save", exact: true }).click();
    await expect(drawer).toBeHidden();

    // Roundtrip: the document loads back verbatim.
    await page.locator("#config-main tbody tr", { hasText: "browser-summary" }).getByRole("button", { name: "Edit", exact: true }).click();
    await expect(drawer.locator('[data-field-id="template:*"] textarea')).toHaveValue("---\nname: 浏览器汇总\n---\nSummary {{run.id}}\n");
    await cancelDrawerAndDiscard(page);

    // Built-in templates are read-only copy sources; copying prefills a create draft.
    const builtinTemplate = page.locator("#config-main .cfg-builtin-asset", { hasText: "gitea_pr_review/summary" });
    await expect(builtinTemplate).toBeVisible();
    await builtinTemplate.getByRole("button", { name: "Copy as new database config", exact: true }).click();
    await expect(drawer.locator(".cfg-drawer-title")).toContainText("copied from gitea_pr_review/summary");
    await expect(drawer.locator('[data-field-id="template:*"] textarea')).toHaveValue(/AI Code Review Summary/);
    await setTextField(drawer, "template:$name", "browser-builtin-copy");
    await drawer.getByRole("button", { name: "Save", exact: true }).click();
    await expect(drawer).toBeHidden();
    await expect(page.locator("#config-main tbody tr", { hasText: "browser-builtin-copy" })).toBeVisible();

    // Prompts: create + roundtrip; the built-in base prompt ships as a copy source.
    await openConfigTab(page, "Prompts");
    await page.getByRole("button", { name: "New prompt", exact: true }).click();
    await setTextField(drawer, "prompt:$name", "team-extra");
    await setTextField(drawer, "prompt:*", "Extra review rules for the team.\n");
    await drawer.getByRole("button", { name: "Save", exact: true }).click();
    await expect(drawer).toBeHidden();
    await page.locator("#config-main tbody tr", { hasText: "team-extra" }).getByRole("button", { name: "Edit", exact: true }).click();
    await expect(drawer.locator('[data-field-id="prompt:*"] textarea')).toHaveValue("Extra review rules for the team.\n");
    await cancelDrawerAndDiscard(page);
    const builtinPrompt = page.locator("#config-main .cfg-builtin-asset", { hasText: "code-reviewer" });
    await expect(builtinPrompt).toBeVisible();
    await builtinPrompt.getByRole("button", { name: "Copy as new database config", exact: true }).click();
    await expect(drawer.locator('[data-field-id="prompt:*"] textarea')).not.toHaveValue("");
    await cancelDrawerAndDiscard(page);

    // Named references: options endpoints serve the created entities.
    const templateOptions = await (await request.get("/api/admin/config/options/templates", { headers: { Authorization: `Bearer ${token}` } })).json();
    expect(templateOptions.options.map((option: { value: string }) => option.value)).toContain("browser-summary");
    const promptOptions = await (await request.get("/api/admin/config/options/prompts", { headers: { Authorization: `Bearer ${token}` } })).json();
    expect(promptOptions.options.map((option: { value: string }) => option.value)).toContain("team-extra");

    // Channel drawer: templates.problem select lists the created template.
    await openConfigTab(page, "Channels");
    await page.getByRole("button", { name: "New channel", exact: true }).click();
    await drawer.locator("#cfg-drawer-kind").selectOption("gitea_issue");
    const templateSection = drawer.locator("details", { has: page.locator('[data-field-id="channel:templates.problem"]') }).first();
    if ((await templateSection.getAttribute("open")) === null) await templateSection.locator("summary").first().click();
    const problemField = drawer.locator('[data-field-id="channel:templates.problem"]');
    await problemField.getByRole("button", { name: "Set value" }).click();
    await expect(problemField.locator("select option", { hasText: "browser-summary" })).toHaveCount(1);
    await cancelDrawerAndDiscard(page);

    // Workspace drawer: prompt.system_prompt select lists the created prompt.
    // Instance fields use the Inherit/Override segment instead of "Set value".
    await openConfigTab(page, "Workspaces");
    await page.getByRole("button", { name: "New workspace", exact: true }).click();
    const systemPromptField = drawer.locator('[data-field-id="workspace:prompt.system_prompt"]');
    await expect(systemPromptField.locator("select option", { hasText: "team-extra" })).toHaveCount(1);
    await systemPromptField.getByRole("button", { name: "Override", exact: true }).click();
    await systemPromptField.locator("select").selectOption("team-extra");
    await expect(systemPromptField.locator("select")).toHaveValue("team-extra");
    await cancelDrawerAndDiscard(page);
  });
});

test("social Bot identity and secret fields follow kind selection and publish through the form", async ({ page, request }) => {
  await login(page); await openConfigTab(page, "IM connections");
  const token = await bearerToken(page); const before = await apiView(request, token);
  const drawer = page.locator("#config-editor");
  await page.getByRole("button", { name: "New im connection", exact: true }).click();
  await drawer.locator("#cfg-drawer-kind").selectOption("slack_app");
  await expect(drawer.locator('[data-field-id="im_connection:team_id"]')).toBeVisible();
  await expect(drawer.locator('[data-field-id="im_connection:token"]')).toBeVisible();
  await expect(drawer.locator('[data-field-id="im_connection:corp_id"]')).toBeHidden();
  await drawer.locator("#cfg-drawer-kind").selectOption("discord_bot");
  await expect(drawer.locator('[data-field-id="im_connection:application_id"]')).toBeVisible();
  await expect(drawer.locator('[data-field-id="im_connection:team_id"]')).toBeHidden();
  await drawer.locator("#cfg-drawer-kind").selectOption("telegram_bot");
  await expect(drawer.locator('[data-field-id="im_connection:bot_id"]')).toBeVisible();
  await setTextField(drawer, "im_connection:$name", "social-ui");
  await setTextField(drawer, "im_connection:bot_id", "123");
  await setTextField(drawer, "im_connection:token", "123:browser-social-secret");
  await drawer.getByRole("button", { name: "Stage changes", exact: true }).click();
  await page.getByRole("button", { name: "Publish staged changes", exact: true }).click();
  await expect.poll(async () => (await apiView(request, token)).head?.activeRevision).toBe((before.head?.activeRevision ?? 0) + 1);
  const connections = await apiCollection(request, token, "im_connection");
  expect(connections.find(entry => entry.name === "social-ui")?.value).toMatchObject({ kind: "telegram_bot", bot_id: "123" });
  expect(JSON.stringify(connections)).not.toContain("browser-social-secret");
});

test("IM connections page edits kind-scoped fields, stages and publishes a WeCom connection (IM-03: C08)", async ({ page, request }) => {
  await login(page);
  await openConfigTab(page, "IM connections");
  const token = await bearerToken(page);
  const before = await apiView(request, token);
  const drawer = page.locator("#config-editor");

  await page.getByRole("button", { name: "New im connection", exact: true }).click();
  // Kind scoping: protocol fields follow the selected connection kind.
  await drawer.locator("#cfg-drawer-kind").selectOption("feishu_app");
  await expect(drawer.locator('[data-field-id="im_connection:app_id"]')).toBeVisible();
  await expect(drawer.locator('[data-field-id="im_connection:corp_id"]')).toBeHidden();
  await drawer.locator("#cfg-drawer-kind").selectOption("wecom_app");
  await expect(drawer.locator('[data-field-id="im_connection:app_id"]')).toBeHidden();
  await expect(drawer.locator('[data-field-id="im_connection:corp_id"]')).toBeVisible();

  await setTextField(drawer, "im_connection:$name", "corp-review");
  await setTextField(drawer, "im_connection:corp_id", "ww_example");
  await setTextField(drawer, "im_connection:agent_id", "1000002");
  await setTextField(drawer, "im_connection:app_secret", "browser-im-secret");
  await drawer.getByRole("button", { name: "Stage changes", exact: true }).click();
  expect((await apiView(request, token)).head).toEqual(before.head);
  await page.getByRole("button", { name: "Publish staged changes", exact: true }).click();
  await expect.poll(async () => (await apiView(request, token)).head?.activeRevision).toBe((before.head?.activeRevision ?? 0) + 1);

  await page.locator("#config-main tbody tr", { hasText: "corp-review" }).getByRole("button", { name: "Edit", exact: true }).click();
  await expect(drawer.locator('[data-field-id="im_connection:app_secret"] input')).toHaveAttribute("placeholder", "(set — never displayed)");
  await drawer.getByRole("button", { name: "Cancel", exact: true }).click();

  const connections = await apiCollection(request, token, "im_connection");
  const record = connections.find((entry) => entry.name === "corp-review");
  expect(record?.value).toMatchObject({ kind: "wecom_app", corp_id: "ww_example", agent_id: 1000002 });
  expect(JSON.stringify(connections)).not.toContain("browser-im-secret");

  // Deleting the referenced connection through the UI/API surface stays atomic:
  // seed a binding draft first, then the delete must fail with invalid_reference.
  const viewNow = await apiView(request, token);
  const seeded = await request.post("/api/admin/config/changesets", {
    headers: { Authorization: `Bearer ${token}` },
    data: {
      baseRevision: viewNow.head?.activeRevision ?? null,
      fileDigest: viewNow.fileDigest,
      operationId: "im-browser-binding-seed",
      operations: [{
        op: "create",
        collection: "im_command_bindings",
        record: {
          id: "rec-reviewers",
          name: "reviewers",
          enabled: true,
          value: { connection: "corp-review", actors: [{ type: "wecom_userid", id: "alice" }], conversations: [{ kind: "app_direct" }], commands: ["status"] },
        },
      }],
    },
  });
  expect(seeded.status()).toBe(200);
  const afterSeed = await apiView(request, token);
  const rejected = await request.post("/api/admin/config/changesets", {
    headers: { Authorization: `Bearer ${token}` },
    data: {
      baseRevision: afterSeed.head?.activeRevision ?? null,
      fileDigest: afterSeed.fileDigest,
      operationId: "im-browser-delete-ref",
      operations: [{ op: "delete", collection: "im_connections", recordId: (connections.find((entry) => entry.name === "corp-review")?.id ?? "rec-corp") }],
    },
  });
  expect(rejected.status()).toBeGreaterThanOrEqual(400);
  expect(((await rejected.json()) as { error: string }).error).toBe("invalid_reference");
});

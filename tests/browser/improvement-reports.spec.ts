import { expect, test } from "@playwright/test";

const LIBRARY_ID = "a".repeat(64);
const ISSUE_ID = "b".repeat(64);
const TASK_ID = "11111111-2222-4333-8444-555555555555";
const RUN_ID = "22222222-3333-4444-8555-666666666666";

function makeReportsPayload(overrides: { edition?: number; status?: "open" | "resolved" | "closed"; withdrawn?: boolean } = {}) {
  const edition = overrides.edition ?? 4;
  const status = overrides.status ?? "open";
  const withdrawn = overrides.withdrawn ?? false;
  const items = withdrawn ? [] : [{
    libraryId: LIBRARY_ID,
    libraryLabel: "payments (acme/payments)",
    libraryLabelSource: "active_config",
    workspaceIds: ["payments"],
    repoRefs: ["acme/payments"],
    edition,
    id: ISSUE_ID,
    status,
    component: "model",
    stage: "request",
    code: "rejected_http_429",
    count: 5,
    firstAt: Date.parse("2026-12-01T08:00:00.000Z"),
    lastAt: Date.parse("2026-12-07T12:00:00.000Z"),
    firstRunId: RUN_ID,
    lastRunId: RUN_ID,
    analysis: "Rate limit hit <img src=x onerror=alert(1)> before fallback.",
    check: "Check provider quota & fallback chain.",
    evidence: "primary: rejected_http_429 (model abc123).",
    sampleCount: 2,
    noteCount: 1,
    resolution: status === "resolved" ? { at: Date.parse("2026-12-08T01:00:00.000Z"), fix: "PR-900", verification: "Replayed cleanly." } : null,
    reopenedAt: null,
    actionTask: { taskId: TASK_ID, workspaceId: "payments" },
    actionUnavailableReason: null,
  }];
  return {
    config: { enabled: true, modelChain: "diagnostic", knowledgeDirConfigured: true, maxKnowledgeMib: 256 },
    quota: { librariesUsed: 1, librariesLimit: 128, usedBytes: 4096, maxBytes: 256 * 1024 * 1024 },
    summary: {
      cards: {
        total: items.length,
        open: status === "open" && !withdrawn ? 1 : 0,
        reopened: 0,
        resolved: status === "resolved" && !withdrawn ? 1 : 0,
        closed: status === "closed" && !withdrawn ? 1 : 0,
        withdrawn: withdrawn ? 1 : 0,
        overflow: 0,
        reviewNeeded: 0,
      },
      jobs: {
        nowMs: Date.parse("2026-12-08T02:00:00.000Z"),
        scannedRuns: 2,
        truncated: false,
        total: 2,
        backlogCount: 1,
        oldestBacklogAt: Date.parse("2026-12-08T01:55:00.000Z"),
        oldestBacklogAgeMs: 300_000,
        statusCounts: { pending: 0, applied: 1, exported: 1, no_issue: 0, insufficient_evidence: 0, failed: 0, skipped: 0, preview: 1 },
        reasonCounts: { retry_wait: 1 },
      },
    },
    libraries: [{
      libraryId: LIBRARY_ID,
      label: "payments (acme/payments)",
      labelSource: "active_config",
      workspaceIds: ["payments"],
      repoRefs: ["acme/payments"],
      edition,
      bytes: 4096,
      cardCounts: {
        total: items.length,
        open: status === "open" && !withdrawn ? 1 : 0,
        reopened: 0,
        resolved: status === "resolved" && !withdrawn ? 1 : 0,
        closed: status === "closed" && !withdrawn ? 1 : 0,
      },
      withdrawnCount: withdrawn ? 1 : 0,
      overflow: 0,
      reviewNeeded: 0,
      latestRunAt: Date.parse("2026-12-08T01:50:00.000Z"),
      pendingExport: true,
      actionTask: { taskId: TASK_ID, workspaceId: "payments" },
      actionUnavailableReason: null,
    }],
    items,
    total: items.length,
    page: 1,
    limit: 20,
    hasMore: false,
    recentJobs: [
      {
        taskId: TASK_ID,
        runId: RUN_ID,
        workspaceId: "payments",
        libraryId: LIBRARY_ID,
        libraryLabel: "payments (acme/payments)",
        entryOwner: "review_run",
        mode: "execute",
        runStatus: "succeeded",
        stopReason: null,
        jobStatus: "applied",
        jobReason: "retry_wait",
        requests: 2,
        createdAt: Date.parse("2026-12-08T01:45:00.000Z"),
        finishedAt: Date.parse("2026-12-08T01:50:00.000Z"),
        readyAt: Date.parse("2026-12-08T02:02:00.000Z"),
        previewCount: 0,
        preview: [],
        repoRef: "acme/payments",
      },
      {
        taskId: "33333333-4444-4555-8666-777777777777",
        runId: "44444444-5555-4666-8777-888888888888",
        workspaceId: "payments",
        libraryId: LIBRARY_ID,
        libraryLabel: "payments (acme/payments)",
        entryOwner: "orchestration",
        mode: "shadow",
        runStatus: "failed",
        stopReason: "plan_not_submitted",
        jobStatus: "preview",
        jobReason: null,
        requests: 1,
        createdAt: Date.parse("2026-12-08T01:30:00.000Z"),
        finishedAt: Date.parse("2026-12-08T01:31:00.000Z"),
        readyAt: null,
        previewCount: 1,
        preview: [{ id: ISSUE_ID, component: "agent", stage: "task", code: "plan_not_submitted", analysis: "Missing plan", check: "Check prompt", evidence: "No submit_plan" }],
        repoRef: "acme/payments",
      },
    ],
  };
}

test("improvement status badges stay on one line in the Chinese narrow viewport", async ({ page }) => {
  await page.setViewportSize({ width: 420, height: 800 });
  const report = makeReportsPayload({ status: "resolved" });
  const closed = makeReportsPayload({ status: "closed" });
  report.items.push({ ...closed.items[0]!, id: "c".repeat(64), code: "interrupted" });
  report.total = report.summary.cards.total = 2;
  report.summary.cards.closed = 1;
  await page.route("**/api/admin/improvement/reports*", route => route.fulfill({ json: report }));

  await page.goto("/dashboard");
  await page.fill("#username", "admin");
  await page.fill("#password", "browser-test-password");
  await page.click("#login-form button[type=submit]");
  await page.locator("#dashboard-language").selectOption("zh-CN");
  await page.click(".tab[data-tab='improvement']");
  const issues = page.locator("#improvement-table");
  await expect(issues.locator("tr")).toHaveCount(2);
  await page.locator("#improvement-recent-jobs summary").click();

  const jobs = page.locator("#improvement-jobs-table");
  for (const badge of [issues.getByText("已解决", { exact: true }), issues.getByText("已关闭", { exact: true }),
    jobs.getByText("等待导出", { exact: true })]) {
    await expect(badge).toBeVisible();
    const lines = await badge.evaluate(element => {
      const text = document.createRange();
      text.selectNodeContents(element);
      return new Set(Array.from(text.getClientRects(), rect => rect.top)).size;
    });
    expect(lines).toBe(1);
  }
  const canScroll = await issues.evaluate(element => {
    const wrapper = element.closest(".table-scroll")!;
    return wrapper.scrollWidth > wrapper.clientWidth;
  });
  expect(canScroll).toBe(true);
});

test("a closure requires evidence gaps and the current library edition, independently of a fix", async ({ page }) => {
  await page.setViewportSize({ width: 420, height: 800 });
  const reason = "旧收据缺少中断原因";
  let edition = 4;
  let closed = false;
  let attempts = 0;
  const report = () => makeReportsPayload({ edition, status: closed ? "closed" : "open" });
  await page.route("**/api/admin/improvement/reports*", route => route.fulfill({ json: report() }));
  const path = `**/api/admin/improvement/libraries/${LIBRARY_ID}/issues/${ISSUE_ID}`;
  await page.route(path, route => {
    const item = report().items[0]!;
    return route.fulfill({ json: {
      library: { ...item, label: item.libraryLabel, labelSource: "active_config", bytes: 4096, pendingExport: false },
      issue: { ...item, samples: [], notes: [], ...(closed ? { closureReason: reason,
        resolution: { at: Date.now(), fix: "maintenance:closed_insufficient_evidence", verification: reason } } : {}) },
    } });
  });
  await page.route(path + "/close", route => {
    expect(route.request().method()).toBe("POST");
    expect(route.request().postDataJSON()).toEqual({ expected_edition: edition, reason });
    edition++;
    if (++attempts === 1) return route.fulfill({ status: 409, json: { error: "edition_conflict" } });
    closed = true;
    return route.fulfill({ status: 202, json: { edition } });
  });
  await page.goto("/dashboard");
  await page.fill("#username", "admin");
  await page.fill("#password", "browser-test-password");
  await page.click("#login-form button[type=submit]");
  await page.locator("#dashboard-language").selectOption("zh-CN");
  await page.click(".tab[data-tab='improvement']");
  await page.locator("#improvement-table").getByRole("button", { name: "详情" }).click();
  const dialog = page.locator("#improvement-detail-dialog");
  const toggle = dialog.locator("summary").filter({ hasText: "因证据不足关闭" });
  const submit = dialog.locator("#improvement-close-submit");
  const field = dialog.locator("#improvement-close-reason");
  await toggle.click();
  await field.fill("<secret>");
  await submit.click();
  await expect(dialog.locator("#improvement-action-status")).toContainText("256");
  await field.fill(reason);
  page.once("dialog", prompt => prompt.dismiss());
  await submit.click();
  expect(attempts).toBe(0);
  page.on("dialog", prompt => { void prompt.accept(); });
  await submit.click();
  await expect(dialog.locator("#improvement-action-status")).toContainText("冲突");
  await toggle.click();
  await expect(field).toHaveValue("");
  await field.fill(reason);
  await submit.click();
  await expect(dialog.locator("#improvement-action-status")).toContainText("已因证据不足关闭");
  await expect(dialog).toContainText(reason);
  await expect(dialog).not.toContainText("maintenance:closed_insufficient_evidence");
  await expect(toggle).toHaveCount(0);
  await expect(page.locator("#improvement-table")).toContainText("已关闭");
  expect(attempts).toBe(2);
});

test("operators browse improvement issue reports, escape text, resolve with conflict reload, withdraw, and switch language", async ({ page }) => {
  let edition = 4;
  let status: "open" | "resolved" = "open";
  let withdrawn = false;
  let resolveAttempts = 0;
  const queryUrls: string[] = [];
  page.on("dialog", dialog => { void dialog.accept(); });

  await page.route("**/api/admin/improvement/reports*", route => {
    queryUrls.push(route.request().url());
    return route.fulfill({ json: makeReportsPayload({ edition, status, withdrawn }) });
  });
  await page.route(`**/api/admin/improvement/libraries/${LIBRARY_ID}/issues/${ISSUE_ID}`, route => {
    if (withdrawn) return route.fulfill({ status: 404, json: { error: "not_found", withdrawn: true } });
    return route.fulfill({
      json: {
        library: {
          libraryId: LIBRARY_ID,
          label: "payments (acme/payments)",
          labelSource: "active_config",
          workspaceIds: ["payments"],
          repoRefs: ["acme/payments"],
          edition,
          bytes: 4096,
          overflow: 0,
          reviewNeeded: 0,
          withdrawnCount: 0,
          pendingExport: false,
          actionTask: { taskId: TASK_ID, workspaceId: "payments" },
          actionUnavailableReason: null,
        },
        issue: {
          id: ISSUE_ID,
          status,
          component: "model",
          stage: "request",
          code: "rejected_http_429",
          count: 5,
          firstAt: Date.parse("2026-12-01T08:00:00.000Z"),
          lastAt: Date.parse("2026-12-07T12:00:00.000Z"),
          firstRunId: RUN_ID,
          lastRunId: RUN_ID,
          evidence: "primary: rejected_http_429 (model abc123).",
          samples: ["primary: rejected_http_429 (model abc123).", "follow_up: <script>alert(1)</script>"],
          analysis: "Rate limit hit <img src=x onerror=alert(1)> before fallback.",
          check: "Check provider quota & fallback chain.",
          notes: [{ analysis: "Burst release window.", check: "Check peak concurrency." }],
          resolution: status === "resolved" ? { at: Date.parse("2026-12-08T01:00:00.000Z"), fix: "PR-900", verification: "Replayed cleanly." } : null,
          reopenedAt: null,
        },
      },
    });
  });
  await page.route(`**/api/admin/review-long-tasks/v2/${TASK_ID}/improvement/issues/${ISSUE_ID}/resolve*`, async route => {
    resolveAttempts++;
    const body = route.request().postDataJSON() as { expected_edition: number; fix: string; verification: string };
    if (resolveAttempts === 1) {
      edition = 5;
      return route.fulfill({ status: 409, json: { error: "conflict" } });
    }
    expect(body).toEqual({ expected_edition: 5, fix: "PR-900", verification: "Replayed cleanly." });
    edition = 6;
    status = "resolved";
    return route.fulfill({ status: 202, json: { edition } });
  });
  await page.route(`**/api/admin/review-long-tasks/v2/${TASK_ID}/improvement/issues/${ISSUE_ID}/withdraw*`, async route => {
    const body = route.request().postDataJSON() as { expected_edition: number };
    expect(body).toEqual({ expected_edition: 6 });
    edition = 7;
    withdrawn = true;
    return route.fulfill({ status: 202, json: { edition } });
  });

  await page.goto("/dashboard");
  await page.fill("#username", "admin");
  await page.fill("#password", "browser-test-password");
  await page.click("#login-form button[type=submit]");

  await page.click(".tab[data-tab='improvement']");
  const tab = page.locator("#tab-improvement");
  await expect(tab.locator("#improvement-table tr")).toHaveCount(1);
  await expect(tab).toContainText("rejected_http_429");
  await expect(tab).toContainText("Rate limit hit <img src=x onerror=alert(1)> before fallback.");
  await expect(tab.locator("img")).toHaveCount(0);

  // Expand recent diagnostic jobs and verify waiting export + shadow preview display.
  await tab.locator("#improvement-recent-jobs summary").click();
  await expect(tab.locator("#improvement-jobs-table tr")).toHaveCount(2);
  await expect(tab.locator("#improvement-jobs-table")).toContainText("Waiting export");
  await expect(tab.locator("#improvement-jobs-table")).toContainText("plan_not_submitted");

  // Search query passes to backend.
  await tab.locator("#improvement-search").fill("429");
  await tab.locator("#improvement-search-btn").click();
  await expect.poll(() => queryUrls.some(url => url.includes("q=429"))).toBe(true);

  await expect(tab.locator("#improvement-jobs-table")).toBeVisible();
  // Open detail dialog, verify XSS escaping, trigger 409 conflict reload, then succeed on retry.
  await tab.getByRole("button", { name: "Details", exact: true }).click();
  const dialog = page.locator("#improvement-detail-dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText("follow_up: <script>alert(1)</script>");
  await expect(dialog.locator("img")).toHaveCount(0);
  await expect(dialog.locator("script")).toHaveCount(0);

  await dialog.locator("#improvement-resolve-fix").fill("PR-900");
  await dialog.locator("#improvement-resolve-verification").fill("Replayed cleanly.");
  await dialog.locator("#improvement-resolve-submit").click();
  await expect(dialog.locator("#improvement-action-status")).toContainText("version conflict");
  await expect(dialog).toContainText("Edition 5");

  await dialog.locator("#improvement-resolve-fix").fill("PR-900");
  await dialog.locator("#improvement-resolve-verification").fill("Replayed cleanly.");
  await dialog.locator("#improvement-resolve-submit").click();
  await expect(dialog.locator("#improvement-action-status")).toContainText("edition 6");
  await expect(dialog).toContainText("PR-900");

  // Switch language live to zh-CN and verify tab & dialog localize cleanly.
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await page.locator("#dashboard-language").selectOption("zh-CN");
  await expect(page.locator(".tab[data-tab='improvement']")).toHaveText("自循环改进");
  await expect(tab).toContainText("知识库配额");
  await expect(tab).toContainText("已解决");

  // Reopen detail in zh-CN and withdraw the issue.
  await tab.getByRole("button", { name: "详情", exact: true }).click();
  await dialog.locator("#improvement-withdraw-btn").click();
  await expect(dialog).toContainText("问题卡已撤下");
  await dialog.getByRole("button", { name: "关闭", exact: true }).click();
  await expect(tab.locator("#improvement-table")).toContainText("没有符合当前筛选条件的问题报告。");
});

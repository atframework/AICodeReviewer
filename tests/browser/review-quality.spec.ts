import { expect, test } from "@playwright/test";

test("overview scopes costly reviews and opens the corresponding audit at narrow viewport", async ({ page }) => {
  const recentRuns = [
    { id: "first", workspaceId: "west", providerModel: "m1", targetKind: "push", requestCount: 68,
      channels: [{ name: "Feishu", phase: "summary", confirmed: 3, diagrams: { embedded: 1, upload_rejected: 1, label_too_long: 1 } }],
      delivery: "publication_partial", specialistAgents: { assigned: ["recovery"], completed: [], executed: [], valid: [], findings: [],
        confirmed: [], failed: [], uncovered: [], inconclusive: [], duplicates: [], refuted: [],
        requests: 1, verificationRequests: 0, tokens: null, costMicros: null, durationMs: null, queueMs: 1000,
        timings: [{ role: "recovery", dispatchMs: 2, headersMs: 10, firstByteMs: 25, elapsedMs: 200, reasoningTokens: 4, completionTokens: 9 }] },
      llmUsage: { tokensTotal: 5010, tokensIn: 5000, tokensOut: 10, cachedTokens: 4000 }, status: "skipped", skipReason: "lgtm" },
    { id: "second", workspaceId: "east", providerModel: "m2", targetKind: "pull_request", requestCount: 89,
      llmUsage: { tokensTotal: 240, tokensIn: 120, tokensOut: 120 }, status: "timeout" },
  ];
  await page.route("**/api/admin/stats", route => route.fulfill({ json: {
    today: { reviewCount: 2, failureCount: 0, skipCount: 1, timeoutCount: 1, cleanSkipCount: 1, avgDurationMs: 2312 }, recentRuns,
  } }));
  await page.route("**/api/admin/quality*", route => {
    const params = new URL(route.request().url()).searchParams;
    return route.fulfill({ json: params.has("view")
      ? { summary: { audited: 0 }, rows: [{ id: "clean-" + params.get("workspace"), finished: 1, reported: 0 }] }
      : { workspaces: [], auditWorkspaces: ["west", "east"] } });
  });
  await page.goto("/dashboard");
  await page.fill("#username", "admin");
  await page.fill("#password", "browser-test-password");
  await page.click("#login-form button[type=submit]");
  const signals = page.locator("#recent-signals");
  await expect(signals).toContainText("Runs with assignments · 50.0% (1 / 2)");
  await expect(page.locator("#overview-stats")).toContainText("Clean reviews without publication 1");
  await expect(page.locator("#overview-stats")).toContainText("2.3s");
  await expect(page.locator("#recent-audits")).toHaveCSS("display", "block");
  await signals.getByRole("button", { name: /Requests/u }).click();
  await expect(page.locator("#overview-recent tr").first()).toContainText("east");
  await page.locator("#recent-model").selectOption("m1");
  await expect(page.locator("#overview-recent tr")).toHaveCount(1);
  await expect(page.locator("#overview-recent")).toContainText("west");
  await expect(page.locator("#overview-recent")).toContainText("Channel delivery");
  await page.locator("#overview-recent summary").filter({ hasText: "Channel delivery" }).click();
  await expect(page.locator("#overview-recent")).toContainText("Feishu · summary · confirmed 3 · Image in card · Diagram label too long · Image upload rejected");
  await expect(page.locator("#overview-recent")).toContainText("publication_partial");
  await expect(page.locator("#overview-recent")).toContainText("Queue to first request");
  await expect(page.locator("#overview-recent")).toContainText("4 / 9");
  await page.locator("#recent-model").selectOption("");
  await page.locator("#recent-workspace").selectOption("east");
  await expect(page.locator("#recent-audits")).toContainText("east");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.locator("#recent-audits").click();
  await expect(page.locator("#quality-root").getByLabel("Workspace")).toHaveValue("east");
  await expect(page.locator("#quality-root")).toContainText("clean-east");
});

test("sample recall includes zero-finding runs without a feedback channel at narrow viewport", async ({ page }) => {
  let revision = 0;
  let counts = null;
  await page.route("**/api/admin/quality*", async route => {
    const request = route.request();
    const query = new URL(request.url()).searchParams;
    if (!query.has("view")) return route.fulfill({ json: { workspaces: [], auditWorkspaces: ["project"] } });
    expect(query.get("workspace")).toBe("project");
    if (request.method() === "POST") {
      const body = request.postDataJSON();
      expect(body).toEqual({ id: "empty", evidence: "abc", revision,
        counts: revision === 0 ? { confirmed: 0, falsePositive: 0, missed: 2 } : null });
      counts = body.counts;
      return route.fulfill({ json: { revision: ++revision } });
    }
    return route.fulfill({ json: { rows: [{ id: "empty", finished: 1, reported: 0, revision, evidence: "abc", counts, specialist: true,
      blindAudit: { state: "reviewed", modelChain: "alternate-review", additional: 1, locations: [{ fileNumber: 1, line: 12, category: "correctness", additional: true }] },
      replyFindings: 0, userFalsePositive: 0, model: "demo" }],
      until: Date.now(),
      incidents: [{ id: "incident", status: "failed", reason: "timeout", finished: Date.now(), model: "demo" },
        { id: "older", status: "failed", reason: "agent_exit", finished: Date.now() - 10 * 86400000, model: "demo" }],
      summary: { audited: counts ? 1 : 0, confirmed: 0, falsePositive: 0, missed: counts ? 2 : 0 } } });
  });
  await page.goto("/dashboard");
  await page.fill("#username", "admin");
  await page.fill("#password", "browser-test-password");
  await page.click("#login-form button[type=submit]");
  await page.locator("#dashboard-language").selectOption("en");
  await page.click(".tab[data-tab='quality']");
  const view = page.locator("#quality-root");
  await expect(view.locator(".quality-overview")).toContainText("Reviews 1 · No findings 1 · Reported findings 0");
  await expect(view).toContainText("Independent AI audit");
  await expect(view).toContainText("alternate-review");
  await expect(view).toContainText("#1 L12");
  await expect(view.getByLabel("Verified misses")).toBeHidden();
  await view.locator("summary").filter({ hasText: "Audited runs · 0 / 1" }).click();
  const recall = view.locator(".stat-card").filter({ hasText: "Sample recall" });
  await expect(recall).toContainText("—");
  await expect(recall).toContainText("Confirmed / (confirmed + missed)");
  await expect(view.getByRole("button", { name: "Not audited (optional) · 1" })).toBeVisible();
  await expect(view.locator("summary").filter({ hasText: "Failures and timeouts" })).toContainText("Last 7 days 1");
  await view.getByRole("button", { name: "Check reported findings" }).click();
  await expect(view.getByRole("status")).toContainText("review_feedback");
  await view.getByRole("button", { name: "Review sample audits" }).click();
  await view.getByLabel("Confirmed defect").fill("0");
  await view.getByLabel("False positive").fill("0");
  await view.getByLabel("Verified misses").fill("2");
  await view.getByRole("button", { name: "Save" }).click();
  await expect(recall).toContainText("0.0%");
  await expect(recall).toContainText("0 / 2");
  await expect(view.locator(".stat-card").filter({ hasText: "Miss rate" })).toContainText("100.0%");
  await view.getByText(/Failures and timeouts/u).click();
  await expect(view.getByText("incident", { exact: true })).toBeVisible();
  await expect(view.getByText("Timed out", { exact: true })).toBeVisible();
  await expect(view.getByText("Agent exited", { exact: true })).toBeVisible();
  await view.getByLabel("Model", { exact: true }).selectOption("demo");
  await view.getByRole("button", { name: "Risk flagged for specialist review · 1" }).click();
  const download = page.waitForEvent("download");
  await view.getByRole("button", { name: "Export summary" }).click();
  const snapshot = await (await download).createReadStream();
  let json = "";
  for await (const chunk of snapshot) json += chunk;
  expect(JSON.parse(json)).toMatchObject({ runs: 1, summary: { audited: 1, missed: 2 }, filteredByModel: true });
  expect(json).not.toMatch(/abc|demo|incident|project/u);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await view.getByRole("button", { name: "Verified misses · 1" }).click();
  await expect(view.getByLabel("Verified misses")).toHaveValue("2");
  await view.getByRole("button", { name: "Withdraw audit" }).click();
  await expect(view.locator(".stat-card").filter({ hasText: "Audited runs" })).toContainText("0 / 1");
});

test("review quality separates reports, manual decisions and paired comparisons", async ({ page }) => {
  const row = { reference: "F-1234567890ABCDEF", pull: 11, at: Date.now(), revision: 0, evidence: "1".repeat(64),
    version: "2".repeat(64), statements: ["confirmed", "false_positive"], disputed: true, userFalsePositive: true, im: 1, messages: 2, suggested: [] };
  const old = { ...row, reference: "F-ABCDEF1234567890", version: "3".repeat(64), disputed: false, userFalsePositive: false, statements: [], im: 0, messages: 0,
    at: row.at - 5000, publication: { kind: null, revision: 0 } };
  let publicationRevision = 0;
  let revision = 0;
  let conflict = true;
  let paired = false;
  await page.route("**/api/admin/quality*", async route => {
    const request = route.request();
    const query = new URL(request.url()).searchParams;
    if (request.method() === "POST") {
      const body = request.postDataJSON();
      if (body.kind) {
        expect(body).toMatchObject({ workspace: "ws", pull: 11, reference: row.reference, version: row.version,
          revision: publicationRevision, kind: publicationRevision ? "withdraw" : "duplicate" });
        if (!publicationRevision) expect(body).toMatchObject({ previous: old.reference, pairRevision: 1 });
        else expect(body).not.toHaveProperty("previous");
        return route.fulfill({ json: { revision: ++publicationRevision } });
      }
      if (body.relation) {
        expect(body).toMatchObject({ workspace: "ws", pull: 11, previous: old.reference, current: row.reference, relation: "same" });
        paired = true;
        return route.fulfill({ json: { revision: 1 } });
      }
      expect(body).toMatchObject({ reference: row.reference, revision, evidence: row.evidence,
        verdict: revision ? "withdraw" : "confirmed", suggestion: "unverified" });
      if (conflict) {
        conflict = false;
        return route.fulfill({ status: 409, json: {} });
      }
      return route.fulfill({ json: { revision: ++revision } });
    }
    if (!query.has("workspace")) return route.fulfill({ json: { workspaces: ["ws", "empty"] } });
    if (query.has("previous")) return route.fulfill({ json: {
      pair: { revision: paired ? 1 : 0, verdict: paired ? "same" : "unknown" },
      sameHead: false, unavailable: { previous: [], current: [] },
      matches: [], rewrites: [{ previous: old.reference, current: row.reference }],
    } });
    const empty = query.get("workspace") === "empty";
    const duplicate = !empty && publicationRevision === 1 ? 1 : 0;
    const publications = { classified: duplicate, announced: duplicate, duplicate, recurrence: 0, retained: 0, mirror: 0 };
    const summary = { decided: revision === 1 ? 1 : 0, findings: empty ? 0 : 2, confirmed: revision === 1 ? 1 : 0,
      userFalsePositive: empty ? 0 : 1, falsePositive: 0, harmful: 0, suggestions: 0, withFeedback: empty ? 0 : 1, publications };
    if (query.get("format") === "summary") {
      expect(query.get("workspace")).toBe("ws");
      return route.fulfill({ json: { summary, trend: [], truncated: false } });
    }
    return route.fulfill({ json: { workspace: "ws", summary, trend: [{ ...summary, date: "2026-01-01" }],
      rounds: { distinctHeads: empty ? 0 : 2, repeatedHeadReports: 0, missing: 0 },
      costs: { jobs: 1, knownMicros: 0, unknown: 1, partial: 1, refuted: 0, specialistConfirmed: 0 },
      ci: { passed: 0, failed: 1, unavailable: 0, incomplete: 0 },
      rows: empty ? [] : [{ ...row, revision, ci: "failed", specialist: "partial", verdict: revision === 1 ? "confirmed" : null,
        prior: { previous: old.reference, kind: "rewrite" }, publication: { revision: publicationRevision,
          ...(duplicate ? { kind: "duplicate", previous: old.reference } : {}) } }, old] } });
  });
  await page.goto("/dashboard");
  await page.fill("#username", "admin");
  await page.fill("#password", "browser-test-password");
  await page.click("#login-form button[type=submit]");
  await page.locator("#dashboard-language").selectOption("en");
  await page.click(".tab[data-tab='quality']");
  const view = page.locator("#quality-root");
  const entry = view.locator("tr").filter({ hasText: row.reference });
  await expect(entry).toBeVisible();
  await expect(view.locator(".stat-card").filter({ hasText: "User-reported false positives" })).toContainText("50.0%");
  await view.getByRole("button", { name: "User-reported false positives · 1" }).click();
  await expect(view.locator("tbody tr:visible")).toHaveCount(1);
  await view.getByRole("button", { name: "Disputed · 1" }).click();
  await expect(view.locator("tbody tr:visible")).toHaveCount(1);
  await view.getByRole("button", { name: "All statuses · 2" }).click();
  await expect(view.locator("tbody tr:visible")).toHaveCount(2);
  await expect(entry).toContainText("CI failed");
  await expect(entry).toContainText("Check specialist coverage");
  const rate = view.locator(".stat-card").filter({ hasText: "Cross-round duplicate rate" });
  await expect(rate).toContainText("—");
  await entry.getByRole("button", { name: "Possible rewrite" }).click();
  const pair = view.locator("details").last();
  await expect(pair).toContainText("Possible rewrite");
  await expect(pair.getByLabel("Publication type")).toHaveCount(0);
  await pair.getByRole("button", { name: "Compare findings" }).click();
  await expect(pair).toContainText("Possible rewrite");
  await pair.getByLabel("Manual decision").selectOption("same");
  await pair.getByRole("button", { name: "Save" }).click();
  await expect(pair).toContainText("v1");
  await pair.getByLabel("Publication type").selectOption("duplicate");
  await page.locator("#dashboard-language").selectOption("zh-CN");
  await expect(entry).toContainText("CI 检查失败");
  await expect(view.locator(".stat-card").filter({ hasText: "用户反馈误判率" })).toContainText("1 / 2");
  await expect(entry).toContainText("请核对专项检查的覆盖范围");
  await expect(view.locator(".stat-card").filter({ hasText: "跨轮重复率" })).toContainText("—");
  await expect(pair.getByLabel("发布类型")).toHaveValue("duplicate");
  await expect(pair.getByLabel("发布类型").locator("option:checked")).toHaveText("无新证据的重复报告");
  await expect(pair).toContainText(old.reference);
  await page.locator("#dashboard-language").selectOption("en");
  await expect(pair.getByLabel("Publication type")).toHaveValue("duplicate");
  await pair.getByRole("button", { name: "Classify" }).click();
  await expect(rate).toContainText("100.0%");
  await expect(entry).toContainText("Repeat without new evidence");
  await entry.getByLabel("Defect verdict").selectOption("confirmed");
  await entry.getByRole("button", { name: "Save" }).click();
  await expect(view).toContainText("Review changed");
  await entry.getByRole("button", { name: "Save" }).click();
  await expect(view.locator(".stat-card").first()).toContainText("50.0%");
  const download = page.waitForEvent("download");
  await view.getByRole("button", { name: "Export summary" }).click();
  const file = await download;
  expect(file.suggestedFilename()).toBe("review-quality.json");
  const chunks: Buffer[] = [];
  for await (const chunk of await file.createReadStream()) chunks.push(chunk);
  const snapshot = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  expect(snapshot.summary).toMatchObject({ findings: 2, confirmed: 1, publications: { duplicate: 1 } });
  expect(snapshot).not.toHaveProperty("rows");
  await view.locator("summary").first().click();
  await expect(view.locator("details").first()).toContainText("2026-01-01");
  await page.setViewportSize({ width: 390, height: 844 });
  await entry.getByLabel("Publication type").selectOption("withdraw");
  await entry.getByRole("button", { name: "Classify" }).click();
  await expect(rate).toContainText("—");
  await entry.getByRole("button", { name: "Withdraw verdict" }).click();
  await expect(entry).toContainText("v2");
  await view.getByLabel("Workspace").selectOption("empty");
  await expect(view.getByRole("status")).toContainText("No data");
  await expect(view.locator(".stat-card").first()).toContainText("—");
});

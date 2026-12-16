import { expect, test } from "@playwright/test";

test("sample recall includes zero-finding runs without a feedback channel", async ({ page }) => {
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
    return route.fulfill({ json: { rows: [{ id: "empty", finished: 1, reported: 0, revision, evidence: "abc", counts }],
      summary: { audited: counts ? 1 : 0, confirmed: 0, falsePositive: 0, missed: counts ? 2 : 0 } } });
  });
  await page.goto("/dashboard");
  await page.fill("#username", "admin");
  await page.fill("#password", "browser-test-password");
  await page.click("#login-form button[type=submit]");
  await page.locator("#dashboard-language").selectOption("en");
  await page.click(".tab[data-tab='quality']");
  const view = page.locator("#quality-root");
  await expect(view).toContainText("Sample recall —");
  await view.getByLabel("Confirmed defect").fill("0");
  await view.getByLabel("False positive").fill("0");
  await view.getByLabel("Verified misses").fill("2");
  await view.getByRole("button", { name: "Save" }).click();
  await expect(view).toContainText("Sample recall 0.0% · 0 / 2");
  await view.getByRole("button", { name: "Withdraw audit" }).click();
  await expect(view).toContainText("Audited runs 0 / 1");
});

test("review quality separates reports, manual decisions and paired comparisons", async ({ page }) => {
  const row = { reference: "F-1234567890ABCDEF", pull: 11, at: Date.now(), revision: 0, evidence: "1".repeat(64),
    version: "2".repeat(64), statements: ["confirmed", "false_positive"], disputed: true, im: 1, messages: 2, suggested: [] };
  const old = { ...row, reference: "F-ABCDEF1234567890", version: "3".repeat(64), disputed: false, statements: [],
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
      falsePositive: 0, harmful: 0, suggestions: 0, withFeedback: empty ? 0 : 1, publications };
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

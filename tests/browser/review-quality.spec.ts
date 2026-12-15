import { expect, test } from "@playwright/test";

test("review quality separates reports, manual decisions and paired comparisons", async ({ page }) => {
  const row = { reference: "F-1234567890ABCDEF", pull: 11, at: Date.now(), revision: 0, evidence: "1".repeat(64),
    version: "2".repeat(64), statements: ["confirmed", "false_positive"], disputed: true, im: 1, messages: 2, suggested: [] };
  const old = { ...row, reference: "F-ABCDEF1234567890", version: "3".repeat(64), disputed: false, statements: [] };
  let revision = 0;
  let conflict = true;
  let paired = false;
  await page.route("**/api/admin/quality*", async route => {
    const request = route.request();
    const query = new URL(request.url()).searchParams;
    if (request.method() === "POST") {
      const body = request.postDataJSON();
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
      matches: [], rewrites: [{ previous: old.reference, current: row.reference }],
    } });
    const empty = query.get("workspace") === "empty";
    const summary = { decided: revision === 1 ? 1 : 0, findings: empty ? 0 : 2, confirmed: revision === 1 ? 1 : 0,
      falsePositive: 0, harmful: 0, suggestions: 0, withFeedback: empty ? 0 : 1 };
    if (query.get("format") === "summary") {
      expect(query.get("workspace")).toBe("ws");
      return route.fulfill({ json: { summary, trend: [], truncated: false } });
    }
    return route.fulfill({ json: { workspace: "ws", summary, trend: [{ ...summary, date: "2026-01-01" }],
      costs: { jobs: 1, knownMicros: 0, unknown: 1, partial: 1, refuted: 0, specialistConfirmed: 0 },
      rows: empty ? [] : [{ ...row, revision, verdict: revision === 1 ? "confirmed" : null }, old] } });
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
  await view.locator("summary").last().click();
  const pair = view.locator("details").last();
  await pair.getByRole("button", { name: "Compare findings" }).click();
  await expect(pair).toContainText("Possible rewrite");
  await pair.getByLabel("Manual decision").selectOption("same");
  await pair.getByRole("button", { name: "Save" }).click();
  await expect(pair).toContainText("v1");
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
  expect(snapshot.summary).toMatchObject({ findings: 2, confirmed: 1 });
  expect(snapshot).not.toHaveProperty("rows");
  await view.locator("summary").first().click();
  await expect(view.locator("details").first()).toContainText("2026-01-01");
  await page.setViewportSize({ width: 390, height: 844 });
  await entry.getByRole("button", { name: "Withdraw verdict" }).click();
  await expect(entry).toContainText("v2");
  await view.getByLabel("Workspace").selectOption("empty");
  await expect(view.getByRole("status")).toContainText("No data");
  await expect(view.locator(".stat-card").first()).toContainText("—");
});

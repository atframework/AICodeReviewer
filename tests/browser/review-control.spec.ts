import { test, expect } from "@playwright/test";

test("operators can re-review, terminate, close and requeue from the dashboard", async ({ page }) => {
  const actions: string[] = [];
  page.on("dialog", dialog => { void dialog.accept(); });
  await page.route("**/api/admin/runs?*", route => route.fulfill({ json: { page: 1, hasMore: false, items: [
    { id: "finished-run", workspaceId: "ws", status: "succeeded", targetKind: "pull_request", headSha: "abc", startedAt: new Date().toISOString(),
      specialistAgents: { assigned: ["migration", "recovery"], completed: ["migration"], executed: ["migration"],
        valid: [], findings: [], confirmed: [], failed: ["migration"], uncovered: ["performance"], inconclusive: [],
        requests: 1, verificationRequests: 0, tokens: 330, costMicros: null, durationMs: 50 } },
    { id: "active-run", workspaceId: "ws", status: "analyzing", targetKind: "push", headSha: "def", startedAt: new Date().toISOString() },
  ] } }));
  await page.route("**/api/admin/auto-commit/batches?*", route => route.fulfill({ json: { page: 1, hasMore: false, items: [
    { batchId: "queued-batch", workspaceId: "ws", status: "queued", base: "abc", head: "def", attempt: 0, maxAttempts: 2 },
  ] } }));
  await page.route("**/api/admin/runs/live", route => route.fulfill({ json: { serverTime: new Date().toISOString(), runs: [
    { runId: "active-run", workspaceId: "ws", phase: "analyzing", startedAt: new Date().toISOString(), metrics: {} },
  ] } }));
  for (const path of ["runs/finished-run/rereview", "runs/active-run/cancel", "auto-commit/batches/queued-batch/cancel", "auto-commit/batches/queued-batch/requeue"]) {
    await page.route(`**/api/admin/${path}`, route => {
      actions.push(path);
      return route.fulfill({ status: path.endsWith("rereview") ? 202 : 200, json: { ok: true, status: "accepted", runId: "fresh-run" } });
    });
  }
  await page.goto("/dashboard");
  await page.fill("#username", "admin");
  await page.fill("#password", "browser-test-password");
  await page.click("#login-form button[type=submit]");
  await page.click(".tab[data-tab='runs']");
  await expect(page.locator("#runs-table tr")).toHaveCount(2);
  const cells = page.locator("#runs-table tr").first().locator("td");
  await expect(cells).toHaveCount(13);
  await expect(cells.nth(7).getByText("Assigned · recovery", { exact: true })).toBeVisible();
  await expect(cells.nth(7).getByText("Model request completed · migration", { exact: true })).toBeVisible();
  await expect(page.locator("#runs-table tr").last().locator("td").nth(7)).toHaveText("No assignment recorded");
  await cells.nth(7).locator("summary").click();
  await expect(cells.nth(7)).toContainText("Failed · migration");
  await expect(cells.nth(7)).toContainText("Uncovered roles · performance");
  await expect(cells.nth(7)).not.toContainText("Valid checks");
  await page.locator("#runs-table").getByRole("button", { name: "Re-review", exact: true }).click();
  await expect.poll(() => actions).toContain("runs/finished-run/rereview");
  await page.locator("#runs-table").getByRole("button", { name: "Terminate", exact: true }).click();
  await expect.poll(() => actions).toContain("runs/active-run/cancel");
  await page.click(".tab[data-tab='live']");
  await page.locator("#live-table").getByRole("button", { name: "Terminate", exact: true }).click();
  await expect.poll(() => actions.filter(action => action === "runs/active-run/cancel").length).toBe(2);
  await page.click(".tab[data-tab='queue']");
  await page.locator("#queue-table").getByRole("button", { name: "Cancel", exact: true }).click();
  await expect.poll(() => actions).toContain("auto-commit/batches/queued-batch/cancel");
  await page.locator("#queue-table").getByRole("button", { name: "Requeue", exact: true }).click();
  await expect.poll(() => actions).toContain("auto-commit/batches/queued-batch/requeue");
});

test("operators send input to the active execution and retry an unconfirmed delivery with the same ID", async ({ page }) => {
  const executionId = "b1e73a2d-caba-416a-a9d8-861d1e970037";
  const requests: Array<{ action: string; text: string; operationId: string }> = [];
  await page.route("**/api/admin/runs/live", route => route.fulfill({ json: { serverTime: new Date().toISOString(), runs: [
    { executionId, runId: "live-input", workspaceId: "ws", phase: "analyzing", workerId: 1, agentKind: "builtin",
      sessionInputAvailable: true, startedAt: new Date().toISOString(), metrics: {} },
    { runId: "ordinary-run", workspaceId: "ws", phase: "analyzing", workerId: 2, agentKind: "native-llm",
      startedAt: new Date().toISOString(), metrics: {} },
  ] } }));
  await page.route(`**/api/admin/runs/live/${executionId}/input`, async route => {
    requests.push(route.request().postDataJSON());
    await route.fulfill(requests.length === 1 ? { status: 503, json: { state: "unknown" } }
      : { status: 202, json: { state: "queued" } });
  });
  await page.goto("/dashboard");
  await page.fill("#username", "admin");
  await page.fill("#password", "browser-test-password");
  await page.click("#login-form button[type=submit]");
  await page.click(".tab[data-tab='live']");
  const sendInput = page.locator("#live-table").getByRole("button", { name: "Send input" });
  await expect(sendInput).toHaveCount(1);
  await sendInput.click();
  const dialog = page.getByRole("dialog", { name: "Send session input" });
  await dialog.getByLabel("Delivery").selectOption("follow_up");
  await dialog.getByLabel("Message").fill("Verify the evidence already in scope.");
  await dialog.getByRole("button", { name: "Send", exact: true }).click();
  await expect(dialog.getByRole("status")).toContainText("Delivery is unconfirmed");
  await dialog.getByRole("button", { name: "Send", exact: true }).click();
  await expect(dialog.getByRole("status")).toHaveText("Message queued.");
  expect(requests).toHaveLength(2);
  expect(requests[1]).toEqual(requests[0]);
  expect(requests[0]).toMatchObject({ action: "follow_up", text: "Verify the evidence already in scope." });
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await expect(dialog).toBeHidden();
});

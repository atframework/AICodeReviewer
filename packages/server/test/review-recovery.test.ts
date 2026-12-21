import { randomBytes } from "node:crypto";
import { createConfigSecretSealing } from "@aicr/core";
import { githubFailureDetails, githubRetryDelay } from "@aicr/outputs";
import { createReviewModelRequestStore, createStoreDb, closeStoreDb } from "@aicr/store";
import { it, expect, vi } from "vitest";
import { resumeAnalysis, taskBudget } from "../src/review-recovery.js";

const model = { providerId: "local", providerKind: "openai_compatible", modelId: "model" } as const;
it("reuses only sealed, matching, valid summaries and returns prior reads as unverified hints", async () => {
  const sealing = createConfigSecretSealing(randomBytes(32));
  let previous = "";
  const authorize = vi.fn(async () => {});
  const storage = { sealing, authorize, async save(value: string) { previous = value; } };
  const first = await resumeAnalysis(storage, ["revision", "configuration"]);
  const input = { model, messages: [{ role: "user" as const, content: "diff" }] };
  const complete = vi.fn(async () => ({ ...model, raw: {}, content: JSON.stringify({ desc: "saved summary" }) }));
  await first.summary(input, complete);
  await first.checkpoint([{ path: "a.ts", first: 1, last: 2 }], [{ file: "a.ts", line: 2, message: "check this" }]);
  expect(previous).not.toContain("saved summary");
  expect(previous).not.toContain("check this");
  const same = await resumeAnalysis({ ...storage, previous }, ["revision", "configuration"]);
  expect(JSON.parse(same.hints!)).toMatchObject({ unverifiedLeads: [{ line: 2 }], previouslyRead: [{ path: "a.ts" }] });
  expect(await same.summary(input, complete)).toMatchObject({ content: JSON.stringify({ desc: "saved summary" }) });
  expect(complete).toHaveBeenCalledTimes(1);
  const stale = await resumeAnalysis({ ...storage, previous }, ["other", "configuration"]);
  expect(stale.hints).toBeUndefined();
  await stale.summary(input, complete);
  await same.summary({ ...input, messages: [] }, complete);
  expect(complete).toHaveBeenCalledTimes(3);
  authorize.mockRejectedValueOnce(new Error("lease lost"));
  await expect(same.summary(input, complete)).rejects.toThrow("lease lost");
});

it("counts physical requests and reported usage across automatic recovery without double charging cached work", async () => {
  const db = createStoreDb(":memory:");
  try {
    const ledger = createReviewModelRequestStore(db, "fixture");
    const key = { workspaceId: "ws", runId: "id" };
    expect(await ledger.firstRequestAt(key)).toBeUndefined();
    const first = taskBudget({ max_task_requests: 1 }, [], Date.now());
    const journal = first.wrap(ledger.journal(key));
    const finish = await journal.begin(1, "diff_summary", model);
    await finish({ state: "completed", usage: { promptTokens: 7, completionTokens: 3 } });
    await expect(journal.begin(2, "primary", model)).rejects.toThrow("exhausted");
    const previous = await ledger.readRun(key);
    const started = (await ledger.firstRequestAt(key))!;
    expect(Number.isSafeInteger(started)).toBe(true);
    expect(taskBudget({ max_task_tokens: 10 }, previous, started).check).toThrow("exhausted");
    expect(taskBudget({ max_task_tokens: 11 }, previous, started).check).not.toThrow();
    expect(taskBudget({ max_task_requests: 1 }, previous, started).check).toThrow("exhausted");
    expect(taskBudget({ max_task_seconds: 1 }, previous, Date.now() - 2000).check).toThrow("exhausted");
    expect(previous).toHaveLength(1);
  } finally { await closeStoreDb(db); }
});

it("classifies explicit publication evidence without retaining arbitrary text", () => {
  const failure = (message: string, headers: Record<string, string> = {}) => githubFailureDetails(
    new Response("", { status: 403, headers }), "create", JSON.stringify({ message }), { labels: ["private"] });
  const detail = failure("Resource not accessible by integration", { "x-accepted-github-permissions": "issues=write",
    "x-github-request-id": "ABC:12345" });
  expect(detail).toMatchObject({ reason: "permission", requestId: "ABC:12345", acceptedPermissions: "issues=write", labels: true });
  expect(githubRetryDelay(403, failure("Resource not accessible by integration"))).toBeUndefined();
  expect(githubRetryDelay(403, failure("denied", { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "120" }), 10_000)).toBe(110_000);
  expect(githubRetryDelay(403, failure("secondary rate limit"))).toBe(60_000);
  expect(failure("denied", { "x-ratelimit-remaining": "0" }).reason).toBe("rate_limit");
  expect(failure("secondary rate limit", { "retry-after": "20" })).toMatchObject({ reason: "secondary_rate_limit", retryAfter: 20 });
  const redacted = failure("private", { "x-github-request-id": "private", "x-accepted-github-permissions": "private" });
  expect(redacted.reason).toBe("unknown");
  expect(JSON.stringify(redacted)).not.toContain("private");
});

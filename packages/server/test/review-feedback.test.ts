import { createHmac } from "node:crypto";
import { expect, it, vi } from "vitest";
import { createServerApp, parseFeedbackText, projectReviewFeedback, type ReviewFeedbackEvent } from "../src/index.js";

const message = { id: 12, user: { id: 2 }, body: "@aicr F-7K3M9Q false_positive", updated_at: "2026-01-01T00:00:00Z" };
const original = { action: "created", repository: { id: 4, full_name: "org/example" }, sender: { id: 2 },
  issue: { number: 11, pull_request: { url: "https://example.test/pulls/11" } }, comment: message };

function setup(provider: "gitea" | "github", webhookSecret = "test-webhook") {
  const events: ReviewFeedbackEvent[] = [];
  const authorize = vi.fn(async () => true);
  const binding = { namespace: "n", instance: "test", repositoryId: "4", botId: "9", botLogin: "aicr", authorize,
    receive: async (event: ReviewFeedbackEvent) => { events.push(event); } };
  const app = createServerApp({ [provider]: { workspaceId: "project", triggerName: "test", repoRef: "org/example",
    webhookSecret, feedback: binding } });
  const deliver = (payload: unknown, name = "issue_comment", key = webhookSecret, type = name) => {
    const body = JSON.stringify(payload);
    const signature = createHmac("sha256", key).update(body).digest("hex");
    const headers = provider === "github" ? { "x-github-event": name, "x-hub-signature-256": "sha256=" + signature }
      : { "x-gitea-event": name, "x-gitea-event-type": type, "x-gitea-signature": signature };
    return app.request("/webhooks/" + provider, { method: "POST", body, headers: { ...headers, "content-type": "application/json" } });
  };
  return { events, authorize, deliver };
}

it.each(["gitea", "github"] as const)("isolates signed %s feedback from commands and resolves only the referenced report version", async provider => {
  const { deliver, events, authorize } = setup(provider);
  expect((await deliver(original, "issue_comment", "wrong")).status).toBe(401);
  await deliver({ ...original, repository: { ...original.repository, id: 8 } });
  await deliver({ ...original, sender: { id: 9 } });
  await deliver({ ...original, comment: { ...message, body: "> @aicr /review" } });
  await deliver({ ...original, comment: { ...message, body: "aicr feedback F-7K3M9Q fixed" } });
  expect(authorize).not.toHaveBeenCalled();
  authorize.mockResolvedValueOnce(false);
  await deliver(original);
  expect(events).toHaveLength(0);
  for (let i = 0; i < 2; i++) {
    const reply = await deliver(original);
    expect(reply.status).toBe(202);
    expect(await reply.json()).not.toHaveProperty("reviewEvent");
  }
  expect(events[0]).toMatchObject({ statement: "false_positive", references: ["F-7K3M9Q"] });
  expect(JSON.stringify(events)).not.toContain("@aicr");
  const receipt = { scope: events[0]!.scope, remoteId: "42", version: "1", findingId: "a", reference: "F-7K3M9Q", confirmed: true };
  const reports = [receipt, { ...receipt, version: "2", reference: "F-ABCDEF", findingId: "b" },
    { ...receipt, scope: "other" }, { ...receipt, confirmed: false }];
  expect(projectReviewFeedback(events, reports)).toMatchObject([{ findingId: "a", reportVersion: "1" }]);
  expect(projectReviewFeedback(events, [...reports, { ...receipt, version: "3" }])[0]).not.toHaveProperty("findingId");
  await deliver({ ...original, action: "edited", comment: { ...message, body: "@aicr F-7K3M9Q confirmed",
    updated_at: "2026-01-02T00:00:00Z" } });
  await deliver(original);
  expect(projectReviewFeedback(events, reports)).toMatchObject([{ event: { statement: "confirmed" } }]);
  await deliver({ ...original, action: "deleted" });
  await deliver(original);
  expect(projectReviewFeedback(events, reports)).toEqual([]);
  expect(projectReviewFeedback([...events].reverse(), reports)).toEqual([]);
  const mixed = await deliver({ ...original, comment: { ...message, body: "@aicr issue\n/aicr review" } });
  expect(await mixed.json()).toHaveProperty("reviewEvent");
  expect(events).toHaveLength(6);
  await deliver({ ...original, action: "edited", comment: { ...message, body: "/review" } });
  expect(events.at(-1)?.operation).toBe("withdraw");
  expect(projectReviewFeedback([events[0]!, events.at(-1)!], reports)).toEqual([]);
});

it("checks review bodies, parent receipts, conflicting references and missing signatures", async () => {
  const disabled = setup("github", "");
  await disabled.deliver(original);
  expect(disabled.events).toEqual([]);
  const { deliver, events } = setup("github");
  const pr = { repository: original.repository, sender: original.sender, pull_request: { number: 11 } };
  await deliver({ ...pr, action: "submitted", review: message }, "pull_request_review");
  await deliver({ ...pr, action: "created", comment: { ...message, in_reply_to_id: 42, body: "不是误报" } },
    "pull_request_review_comment");
  expect(events).toHaveLength(2);
  expect(events[1]).toMatchObject({ parent: "42", statement: "needs_review" });
  const receipt = { scope: events[1]!.scope, remoteId: "42", version: "1", findingId: "a", reference: "F-ABCDEF", confirmed: true };
  expect(projectReviewFeedback(events, [receipt])[1]?.findingId).toBe("a");
  expect(projectReviewFeedback([{ ...events[1]!, references: ["F-7K3M9Q"] }], [receipt])[0]?.findingId).toBeUndefined();
});

it("keeps Gitea review-request headers separate from issue feedback", async () => {
  const { deliver, events } = setup("gitea");
  await deliver(original, "issue_comment", "test-webhook", "pull_request_review_request");
  expect(events).toEqual([]);
  await deliver(original, "issue_comment", "test-webhook", "issue_comment_created");
  expect(events).toHaveLength(1);
});

it("handles explicit IM statements and ignores quoted, hidden and unrelated mentions", () => {
  expect(parseFeedbackText("aicr feedback F-7K3M9Q fixed", "aicr")).toMatchObject({ statement: "fixed" });
  for (const text of ["@aicr-team", "user@aicr", "<!-- @aicr -->", "`@aicr`", "~~~md\n@aicr\n/review\n~~~"]) {
    expect(parseFeedbackText(text, "aicr").kind).toBe("ignore");
  }
  expect(parseFeedbackText("@aicr 不是误报", "aicr")).toMatchObject({ statement: "needs_review" });
});

it("requires a separate explicit VCS label for a single quoted short code and keeps conflicts unbound", () => {
  const code = "F-0123456789ABCDEF";
  const parse = (text: string) => parseFeedbackText(text, "aicr", false, "vcs");
  for (const label of ["误判", "誤判", "误报", "誤報", "false_positive"]) {
    expect(parse("@aicr " + code + " " + label)).toMatchObject({ references: [code], statement: "false_positive" });
  }
  for (const prose of ["不是误判", "误判吗", "可能是误报", "误报 confirmed"]) {
    expect(parse("@aicr " + code + " " + prose)).toMatchObject({ statement: "needs_review" });
  }
  const line = "> 1. previous summary " + code;
  expect(parse(line + "\r\n\r\n@aicr fixed")).toMatchObject({ references: [code], statement: "fixed" });
  expect(parse(line + "\n@aicr F-1111111111111111 confirmed")).toMatchObject({
    references: ["F-1111111111111111", code], statement: "needs_review" });
  for (const quote of [line + " " + code, line + "\n" + line, "> " + line, line + " trailing"]) {
    expect(parse(quote + "\n@aicr fixed")).toMatchObject({ references: [] });
  }
  expect(parse("> <!-- " + code + "\n@aicr fixed").kind).toBe("ignore");
  expect(parse(line + "\n@aicr explain this")).toMatchObject({ references: [] });
  expect(parse(line + "\n> @aicr fixed").kind).toBe("ignore");
  expect(parseFeedbackText(line + "\n@aicr fixed", "aicr")).toMatchObject({ references: [] });
});

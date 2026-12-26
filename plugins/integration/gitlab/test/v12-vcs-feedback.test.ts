import { createHash, createHmac, randomBytes } from "node:crypto";
import { Webhook } from "standardwebhooks";
import { describe, expect, it } from "vitest";

import { createGithubIntegration } from "@aicr/plugin-integration-github";
import { createGiteaIntegration } from "@aicr/plugin-integration-gitea";
import { createGitlabIntegration } from "@aicr/plugin-integration-gitlab";
import { ErrorCode } from "@aicr/plugin-sdk";
import type { Envelope } from "@aicr/plugin-sdk/contracts/ingress";
import { createTestCall } from "@aicr/plugin-sdk/testing";

const call = createTestCall();
const secret = randomBytes(32);
const webhookSecret = secret.toString("base64");
const signingToken = "whsec_" + webhookSecret;
const applicationId = "review-bot";
const repositoryId = "owner/project";
const sender = { id: 19, type: "User" };
const comment = {
  id: 78, body: "@review-bot This is a false positive", user: sender, updated_at: "2026-07-17T11:42:35Z",
};
const payload = {
  action: "created", comment, repository: { full_name: repositoryId }, sender, issue: { number: 15, pull_request: {} },
};
type Forge = "github" | "gitea" | "gitlab";

function request(provider: Forge, value: unknown, event = "issue_comment") {
  const raw = Buffer.from(JSON.stringify(value));
  const now = new Date();
  const digest = createHmac("sha256", webhookSecret).update(raw).digest("hex");
  const headers: Record<string, string> = {
    "x-aicr-actor": "forged", "x-aicr-feedback-action": "confirm", "x-aicr-feedback-text": "forged",
    "x-aicr-external-id": "forged",
  };
  if (provider === "github") {
    headers["x-hub-signature-256"] = "sha256=" + digest;
    headers["x-github-event"] = event;
  } else if (provider === "gitea") {
    headers["x-gitea-signature"] = digest;
    headers["x-gitea-event"] = "issue_comment";
    headers["x-gitea-event-type"] = event;
  } else {
    headers["x-gitlab-event"] = "Note Hook";
    headers["webhook-id"] = "delivery-id";
    headers["webhook-timestamp"] = String(Math.floor(now.getTime() / 1000));
    headers["webhook-signature"] = new Webhook(signingToken).sign("delivery-id", now, raw);
  }
  const config = { readEnvelopeBody: () => raw, webhookSecret };
  const bundle = provider === "github" ? createGithubIntegration(config)
    : provider === "gitea" ? createGiteaIntegration(config) : createGitlabIntegration({ ...config, signingToken });
  const bodyRef = {
    id: "raw", kind: "http_request_body", scope: "workspace:team", byteLength: raw.length,
    digest: createHash("sha256").update(raw).digest("hex"), mediaType: "application/json",
  };
  const envelope: Envelope = { headers, bodyRef, method: "POST", sourceInstanceId: provider, receivedAt: now.getTime(), path: "/" };
  const verify = () => bundle.verifier.verifyRaw!({ headers, bodyRef, at: now.getTime() }, call);
  async function normalize() {
    const principal = await verify();
    expect(await bundle.trigger.normalize({ envelope, principal }, call)).toEqual([]);
    return bundle.feedback.normalizeInbound!({ envelope, principal, applicationId }, call);
  }
  return { raw, verify, normalize, envelope, bundle };
}

describe("v1.2 forge feedback", () => {
  it.each(["github", "gitea", "gitlab"] as const)("rejects mutated %s bytes and header-only feedback", async (provider) => {
    const { raw, verify, bundle, envelope } = request(provider, payload);
    raw[5] = raw[5]! ^ 1;
    await expect(verify()).rejects.toMatchObject({ code: ErrorCode.Denied });
    await expect(bundle.feedback.normalize(envelope, call)).rejects.toMatchObject({ code: ErrorCode.Denied });
  });

  it.each(["github", "gitea"] as const)("normalizes %s comments, edits, removed mentions and deletion", async (provider) => {
    const first = await request(provider, payload).normalize();
    expect(first).toMatchObject({
      actor: { domain: provider, externalId: "19", authStrength: "signature" }, action: "comment",
      text: "This is a false positive", repositoryId, targetKind: "pull_request", targetId: "15", messageId: "78",
    });
    expect(await request(provider, payload).normalize()).toEqual(first);
    const edited = { ...payload, action: "edited", changes: { body: { from: comment.body } } };
    const edit = await request(provider, { ...edited, comment: { ...comment, body: "@Review-Bot I reproduced it" } }).normalize();
    expect(edit).toMatchObject({ messageId: "78", action: "edit", text: "I reproduced it" });
    expect(edit?.sourceEventId).not.toEqual(first?.sourceEventId);
    expect(await request(provider, { ...edited, comment: { ...comment, body: "Removed" } }).normalize())
      .toMatchObject({ messageId: "78", action: "withdraw", mentionRemoved: true });
    const deleted = await request(provider, { ...payload, action: "deleted" }).normalize();
    expect(deleted).toMatchObject({ messageId: "78", action: "withdraw" });
    expect(deleted?.mentionRemoved).toBeUndefined();
    expect(await request(provider, { ...payload, sender: { id: 20 } }).normalize()).toBeNull();
  });

  it.each(["x@review-bot", "@review-bot-staging", "> @review-bot", "`@review-bot`", "~~~\n@review-bot\n~~~"])(
    "ignores incidental or quoted mentions in %s", async (prefix) => {
      expect(await request("github", { ...payload, comment: { ...comment, body: prefix + " bad result" } }).normalize()).toBeNull();
    },
  );

  it("preserves GitHub inline reply anchors and Gitea timeline PR IDs", async () => {
    const inline = { ...payload, pull_request: { number: 81 }, comment: { ...comment, commit_id: "sha", in_reply_to_id: 8 } };
    expect(await request("github", inline, "pull_request_review_comment").normalize()).toMatchObject({
      targetKind: "pull_request", targetId: "81", revision: "sha", replyToId: "8",
    });
    expect(await request("gitea", { ...payload, issue: { number: 99 }, is_pull: true }, "pull_request_comment").normalize())
      .toMatchObject({ targetKind: "pull_request", targetId: "99" });
  });

  it("accepts signed GitLab MR notes and updates, excludes system, internal and confidential notes", async () => {
    const note = {
      object_kind: "note", project: { path_with_namespace: repositoryId }, user: sender,
      merge_request: { iid: 15, last_commit: { id: "sha" } },
      object_attributes: { action: "create", noteable_type: "MergeRequest", note: comment.body, author_id: 19, id: 78 },
    };
    expect(await request("gitlab", note).normalize()).toMatchObject({
      actor: { externalId: "19" }, action: "comment", targetId: "15", revision: "sha", text: "This is a false positive",
    });
    const update = { ...note, object_attributes: { ...note.object_attributes, action: "update", note: "@review-bot confirmed" } };
    expect(await request("gitlab", update).normalize()).toMatchObject({ action: "edit", text: "confirmed", messageId: "78" });
    for (const forbidden of ["system", "internal", "confidential"]) {
      expect(await request("gitlab", { ...note, object_attributes: { ...note.object_attributes, [forbidden]: true } }).normalize()).toBeNull();
    }
    expect(await request("gitlab", { ...note, event_type: "confidential_note" }).normalize()).toBeNull();
    const issue = { ...note, issue: { iid: 42 }, event_type: "note",
      object_attributes: { ...note.object_attributes, noteable_type: "Issue" } };
    expect(await request("gitlab", issue).normalize()).toMatchObject({ targetKind: "issue", targetId: "42" });
    expect(await request("gitlab", { ...issue, event_type: "confidential_note" }).normalize()).toBeNull();
    expect(await request("gitlab", { ...issue, issue: { iid: 42, confidential: true } }).normalize()).toBeNull();
  });
});

import { describe, expect, it } from "vitest";

import { createReviewEvent, reviewEventSchema } from "../src/review-event.js";

const baseEvent = {
  triggerName: "gitea-internal",
  provider: "gitea" as const,
  workspaceId: "gitea-internal-owent-example",
  targetKind: "pull_request" as const,
  repoRef: "owent/example",
  baseSha: "base-sha",
  headSha: "head-sha",
  author: { username: "owent", email: "owent@example.com" },
  url: "https://gitea.internal.corp/owent/example/pulls/42",
  reason: "gitea:opened",
  rawEventName: "pull_request",
};

describe("createReviewEvent", () => {
  it("returns the parsed event for a fully populated payload", () => {
    const event = createReviewEvent(baseEvent);

    expect(event.provider).toBe("gitea");
    expect(event.author.username).toBe("owent");
  });

  it("supports the forgejo provider alias", () => {
    const event = createReviewEvent({ ...baseEvent, provider: "forgejo" });
    expect(event.provider).toBe("forgejo");
  });

  it("rejects an unknown provider", () => {
    const result = reviewEventSchema.safeParse({ ...baseEvent, provider: "bitbucket" });
    expect(result.success).toBe(false);
  });

  it("rejects empty triggerName", () => {
    const result = reviewEventSchema.safeParse({ ...baseEvent, triggerName: "" });
    expect(result.success).toBe(false);
  });

  it("rejects malformed url", () => {
    const result = reviewEventSchema.safeParse({ ...baseEvent, url: "not-a-url" });
    expect(result.success).toBe(false);
  });

  it("rejects unknown extra fields (strict schema)", () => {
    const result = reviewEventSchema.safeParse({ ...baseEvent, extra: "nope" });
    expect(result.success).toBe(false);
  });

  it("rejects changedFiles entries that are empty strings", () => {
    const result = reviewEventSchema.safeParse({
      ...baseEvent,
      changedFiles: ["src/index.ts", ""],
    });
    expect(result.success).toBe(false);
  });

  it("allows extra fields inside author (passthrough schema)", () => {
    const result = reviewEventSchema.safeParse({
      ...baseEvent,
      author: { username: "owent", role: "admin" },
    });
    expect(result.success).toBe(true);
  });

  it("allows omitting optional sha fields for manual or scheduled triggers", () => {
    const event = createReviewEvent({
      triggerName: "cron-nightly",
      provider: "scheduled",
      workspaceId: "ws",
      targetKind: "scheduled",
      repoRef: "owent/example",
      author: {},
      reason: "scheduled:cron",
    });

    expect(event.baseSha).toBeUndefined();
    expect(event.headSha).toBeUndefined();
  });

  it("rejects an empty workspaceId", () => {
    const result = reviewEventSchema.safeParse({ ...baseEvent, workspaceId: "" });
    expect(result.success).toBe(false);
  });

  it("rejects an empty repoRef", () => {
    const result = reviewEventSchema.safeParse({ ...baseEvent, repoRef: "" });
    expect(result.success).toBe(false);
  });

  it("rejects an empty reason", () => {
    const result = reviewEventSchema.safeParse({ ...baseEvent, reason: "" });
    expect(result.success).toBe(false);
  });

  it("allows empty changedFiles array", () => {
    const event = createReviewEvent({ ...baseEvent, changedFiles: [] });
    expect(event.changedFiles).toEqual([]);
  });

  it("allows author with only email", () => {
    const event = createReviewEvent({
      ...baseEvent,
      author: { email: "test@example.com" },
    });
    expect(event.author.email).toBe("test@example.com");
  });

  it("accepts non-standard email strings in author", () => {
    const result = reviewEventSchema.safeParse({
      ...baseEvent,
      author: { email: "owent@noreply" },
    });
    expect(result.success).toBe(true);
  });

  it("accepts an im_command requestOrigin without changing the VCS provider or author", () => {
    const event = createReviewEvent({
      ...baseEvent,
      targetKind: "commit",
      requestOrigin: {
        kind: "im_command",
        requestId: "req-1",
        connectionIdentity: "{\"corpId\":\"ww_example\",\"kind\":\"wecom_app\",\"namespace\":\"default\",\"platformId\":\"1000002\",\"tenantKey\":null}",
        requestedBy: { type: "wecom_userid", id: "alice_zhang" },
      },
    });

    expect(event.provider).toBe("gitea");
    expect(event.author.username).toBe("owent");
    expect(event.requestOrigin).toMatchObject({ kind: "im_command", requestedBy: { id: "alice_zhang" } });
  });

  it("rejects malformed requestOrigin provenance", () => {
    const origin = {
      kind: "im_command",
      requestId: "req-1",
      connectionIdentity: "identity-key",
      requestedBy: { type: "wecom_userid", id: "alice_zhang" },
    };
    expect(reviewEventSchema.safeParse({ ...baseEvent, requestOrigin: { ...origin, kind: "im_card" } }).success).toBe(false);
    expect(reviewEventSchema.safeParse({ ...baseEvent, requestOrigin: { ...origin, requestId: "" } }).success).toBe(false);
    expect(reviewEventSchema.safeParse({ ...baseEvent, requestOrigin: { ...origin, requestedBy: { type: "vcs_login", id: "x" } } }).success).toBe(false);
    expect(reviewEventSchema.safeParse({ ...baseEvent, requestOrigin: { ...origin, extra: true } }).success).toBe(false);
  });
});

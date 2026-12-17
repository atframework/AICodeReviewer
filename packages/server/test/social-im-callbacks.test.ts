import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { SocialImClient } from "@aicr/outputs";
import {
  closeStoreDb,
  createStoreDb,
  findImReviewRequest,
  claimDueImReplyNotifications,
  imReviewRequests,
  type SqliteStoreDb,
} from "@aicr/store";
import { registerImCallbackRoutes } from "../src/im/callback-routes.js";
import { createReviewFeedbackStore } from "@aicr/store";
import { contentHashOf, createReviewEvent, parseEffectiveConfig } from "@aicr/core";
import { computeProblemFingerprint } from "@aicr/outputs";
import { createOutputPublisherFromConfig } from "../src/bootstrap.js";
import { bindReviewFeedback, targetScope } from "../src/review-feedback.js";
import { createImFeedbackReceiver, feedbackProject, imFeedbackAccess } from "../src/im/feedback.js";
import { ImReplyService } from "../src/im/reply-service.js";
import {
  platforms,
  apiFixture,
  fixture,
  readyClient,
  callbackRequest,
  NOW,
  SHA,
} from "./social-im-fixtures.js";
let dir: string;
let store: SqliteStoreDb;
it.each(platforms)(
  "refuses authenticated %s commands while metadata is cold without any callback network call",
  async (platform) => {
    const { config, connection } = fixture(platform);
    const fetch = vi.fn(() => {
      throw new Error("callback must remain offline");
    });
    const client = new SocialImClient(connection, connection.token!, { fetch });
    const app = new Hono();
    registerImCallbackRoutes(app, {
      store,
      namespace: "social",
      getConfig: () => config,
      getConfigGeneration: () => ({
        config,
        snapshotId: "snapshot",
        fileDigest: "d",
      }),
      socialClient: () => client,
      reviewReady: () => true,
      env: () => undefined,
      now: () => NOW,
    });
    expect(
      (await app.fetch(callbackRequest(platform, "review demo " + SHA))).status,
    ).toBe(503);
    expect(store.db.select().from(imReviewRequests).all()).toHaveLength(0);
    expect(fetch).not.toHaveBeenCalled();
  },
);
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "aicr-social-callback-"));
  store = createStoreDb(join(dir, "store.db"));
});
afterEach(async () => {
  vi.useRealTimers();
  await closeStoreDb(store);
  rmSync(dir, { recursive: true, force: true });
});
it("uses signed Slack channel receipts for edits and terminal deletions without entering commands", async () => {
  const { connection, actor, conversation } = fixture("slack");
  const config = parseEffectiveConfig({
    triggers: [{ name: "git", kind: "github", webhook_secret: "test", review_feedback: {
      enabled: true, repository_id: "1", bot_id: "2", bot_login: "test", allowed_user_ids: ["3"] } }],
    workspaces: { instances: { ws: { source_repo: { trigger: "git", repo: "org/demo" } } } },
    im: { connections: { bot: { ...connection, feedback_messages: true } }, command_bindings: { team: {
      enabled: true, connection: "bot", actors: [actor, { type: "slack_user_id", id: "U456" }],
      conversations: [conversation], commands: ["feedback", "review"],
      repositories: { demo: { workspace: "ws", source_trigger: "git", repo_ref: "org/demo" } },
    } } },
  });
  const client = await readyClient("slack");
  let ready = false;
  const ledger = createReviewFeedbackStore(store, "social");
  const app = new Hono();
  registerImCallbackRoutes(app, { store, namespace: "social", getConfig: () => config, env: () => undefined,
    now: () => NOW, socialClient: () => ready ? client : undefined, receiveFeedback: createImFeedbackReceiver(ledger, async () => config) });
  const scope = "1".repeat(64), version = "2".repeat(64), reference = "F-0123456789ABCDEF";
  const project = feedbackProject("social", "ws", config.triggers[0]!, "org/demo");
  await ledger.reserve(scope, version, [{ reference, findingId: "3".repeat(64), fingerprint: "4".repeat(64) }]);
  await ledger.confirm(scope, version, "777", project);
  const send = (event: object, extra: object = {}, bad = false) => {
    const raw = JSON.stringify({ type: "event_callback", event_id: "Ev123", api_app_id: "A123", team_id: "T123",
      event: { type: "message", channel: "C123", ...event }, ...extra });
    const time = String(NOW / 1000);
    const sig = createHmac("sha256", bad ? "bad" : "signing-secret").update("v0:" + time + ":" + raw).digest("hex");
    return app.fetch(new Request(callbackRequest("slack", "help").url, { method: "POST", body: raw,
      headers: { "content-type": "application/json", "x-slack-signature": "v0=" + sig, "x-slack-request-timestamp": time } }));
  };
  const original = { user: "U234", text: "aicr feedback " + reference + " confirmed", ts: "1759000000.000001" };
  const edit = (label: string, revision: string, user = original.user) => send({ subtype: "message_changed", message: {
    ...original, user, text: "aicr feedback " + reference + " " + label, edited: { user, ts: "1759000001." + revision },
  } });
  const remove = (ts: string, channel = "C123") => send({ subtype: "message_deleted", deleted_ts: ts, channel });
  expect((await send({}, { type: "url_verification", challenge: "probe" }, true)).status).toBe(401);
  expect(await (await send({}, { type: "url_verification", challenge: "probe" })).text()).toBe("probe");
  expect((await send(original, { team_id: "T987" })).status).toBe(401);
  expect((await send(original)).status).toBe(503);
  expect(await ledger.events(scope)).toEqual([]);
  ready = true;
  await send({ ...original, bot_id: "B88" });
  await send({ ...original, text: "aicr review demo " + SHA });
  await edit("fixed", "000002");
  expect(await ledger.events(scope)).toEqual([]);
  await send(original);
  await send(original);
  await edit("missed", "000001");
  await edit("missed", "000003", "U456");
  await remove(original.ts, "C989");
  expect(await ledger.events(scope)).toMatchObject([{ statement: "fixed", references: [reference] }]);
  await edit("false_positive", "000004");
  expect(await ledger.events(scope)).toMatchObject([{ statement: "false_positive" }]);
  await remove(original.ts);
  await edit("fixed", "000005");
  await send(original);
  const early = "1759000003.000002";
  await remove(early);
  await send({ ...original, ts: early });
  expect(await ledger.events(scope)).toEqual([]);
  expect(store.db.select().from(imReviewRequests).all()).toHaveLength(0);
  expect(store.sqlite.prepare("SELECT count(*) AS n FROM im_reply_outbox").get()).toEqual({ n: 0 });
});

it.each(platforms)("records one authorized %s statement without creating a review or reply", async platform => {
  const { connection, actor, conversation } = fixture(platform);
  const config = parseEffectiveConfig({
    triggers: [{ name: "git", kind: "github", webhook_secret: "test", review_feedback: {
      enabled: true, repository_id: "1", bot_id: "2", bot_login: "test", allowed_user_ids: ["3"] } }],
    workspaces: { instances: { ws: { source_repo: { trigger: "git", repo: "org/demo" } } } },
    im: { connections: { bot: connection }, command_bindings: { team: {
      enabled: true, connection: "bot", actors: [actor], conversations: [conversation], commands: ["feedback"],
      repositories: { demo: { workspace: "ws", source_trigger: "git", repo_ref: "org/demo" } },
    } } },
  });
  const client = await readyClient(platform);
  const ledger = createReviewFeedbackStore(store, "social");
  const app = new Hono();
  let current = config;
  const receiver = createImFeedbackReceiver(ledger, async () => current);
  registerImCallbackRoutes(app, { store, namespace: "social", getConfig: () => config, env: () => undefined,
    now: () => NOW, socialClient: () => client, receiveFeedback: receiver });
  const scope = "1".repeat(64);
  const version = "2".repeat(64);
  const reference = "F-0123456789ABCDEF";
  const project = feedbackProject("social", "ws", config.triggers[0]!, "org/demo");
  await ledger.reserve(scope, version, [{ reference, findingId: "3".repeat(64), fingerprint: "4".repeat(64) }]);
  const send = (id: number) => app.fetch(callbackRequest(platform, "feedback " + reference + " fixed", id, undefined, "id-" + id));
  await send(900);
  expect(await ledger.events(scope)).toEqual([]);
  await ledger.confirm(scope, version, "777", project);
  current = { ...config, im: { ...config.im, command_bindings: {} } };
  await send(901);
  expect(await ledger.events(scope)).toEqual([]);
  const revoked = current;
  current = config;
  if (platform === "telegram") {
    const forwarded = callbackRequest(platform, "feedback " + reference + " confirmed", 999);
    const data = await forwarded.json() as { message: Record<string, unknown> };
    data.message.forward_origin = { type: "user" };
    await app.fetch(new Request(forwarded.url, { method: "POST", headers: forwarded.headers, body: JSON.stringify(data) }));
    expect(await ledger.events(scope)).toEqual([]);
  }
  for (let i = 0; i < 2; i++) {
    const response = await send(902);
    expect(response.status).toBe(200);
    expect(await response.text()).not.toContain(reference);
  }
  const events = await ledger.events(scope);
  expect(events).toMatchObject([{ statement: "fixed", references: [reference] }]);
  expect(events.filter(imFeedbackAccess(config, "social", project, scope))).toHaveLength(1);
  expect(events.filter(imFeedbackAccess(revoked, "social", project, scope))).toHaveLength(0);
  expect(store.db.select().from(imReviewRequests).all()).toEqual([]);
  expect(await claimDueImReplyNotifications(store, { now: new Date(), owner: "check", limit: 2 })).toEqual([]);
});

it("binds Telegram replies to the sender's original receipt and edits one immutable message without dispatch", async () => {
  const { connection, actor, conversation } = fixture("telegram");
  const config = parseEffectiveConfig({
    outputs: { channels: [{ name: "tg", kind: "telegram_bot", connection: "bot", chat_id: "-1001234567890" }] },
    triggers: [{ name: "git", kind: "github", webhook_secret: "test", review_feedback: {
      enabled: true, repository_id: "1", bot_id: "2", bot_login: "test", allowed_user_ids: ["3"] } }],
    workspaces: { instances: { ws: { source_repo: { trigger: "git", repo: "org/demo" } } } },
    im: { connections: { bot: connection }, command_bindings: { team: {
      enabled: true, connection: "bot", actors: [actor, { ...actor, id: "234567899" }], conversations: [conversation],
      commands: ["feedback", "review"], repositories: { demo: { workspace: "ws", source_trigger: "git", repo_ref: "org/demo" } },
    } } },
  });
  const client = await readyClient("telegram");
  const ledger = createReviewFeedbackStore(store, "social");
  const app = new Hono();
  let current = config;
  registerImCallbackRoutes(app, { store, namespace: "social", getConfig: () => config, env: () => undefined,
    now: () => NOW, socialClient: () => client, receiveFeedback: createImFeedbackReceiver(ledger, async () => current) });
  const scope = "1".repeat(64);
  const version = "2".repeat(64);
  const reference = "F-0123456789ABCDEF";
  const other = "F-1111111111111111";
  const project = feedbackProject("social", "ws", config.triggers[0]!, "org/demo");
  await ledger.reserve(scope, version, [reference, other].map(code =>
    ({ reference: code, findingId: "3".repeat(64), fingerprint: "4".repeat(64) })));
  await ledger.confirm(scope, version, "777", project);
  const template = callbackRequest("telegram", "help", 900);
  const sample = (await template.json() as { message: { from: { id: number }; chat: { id: number } } }).message;
  const parent = { ...sample, message_id: 10, text: "untrusted " + other };
  const send = async (update: number, id: number, text: string, edit?: number, extra: object = {}, valid = true) => {
    const message = { ...sample, message_id: id, text: "/aicr@TestBot " + text,
      ...(edit ? { edit_date: edit } : {}), ...extra };
    const result = await app.fetch(new Request(template.url, {
      method: "POST", headers: valid ? template.headers : {}, body: JSON.stringify({
        update_id: update, [edit ? "edited_message" : "message"]: message,
      }),
    }));
    expect(result.status).toBe(valid ? 200 : 401);
    if (valid) expect(await result.json()).toEqual({});
  };
  const labels = async () => (await ledger.events(scope)).map(event => event.statement).sort();
  const record = "feedback " + reference + " confirmed";
  await send(1, 10, record);
  await send(1, 10, record);
  await send(2, 10, "feedback " + other + " missed");
  await send(3, 11, "feedback fixed", undefined, { reply_to_message: { ...parent, chat: { ...sample.chat, id: -11 } } });
  await send(4, 12, "feedback fixed", undefined, { reply_to_message: parent, external_reply: {} });
  await send(5, 13, "feedback fixed", undefined, { reply_to_message: parent, from: { ...sample.from, id: 234567899 } });
  await send(6, 14, "feedback fixed", undefined, { reply_to_message: { ...parent, forward_origin: {} } });
  expect(await labels()).toEqual(["confirmed"]);
  await send(7, 15, "feedback fixed", undefined, { reply_to_message: parent });
  expect(await labels()).toEqual(["confirmed", "fixed"]);
  expect((await ledger.events(scope)).every(event => event.references[0] === reference)).toBe(true);
  const changed = "feedback " + reference + " false_positive";
  await send(8, 10, changed, 100, {}, false);
  await send(9, 10, changed, 100, { from: { ...sample.from, id: 234567899 } });
  await send(10, 16, changed, 100);
  current = { ...config, im: { ...config.im, command_bindings: {} } };
  await send(11, 10, changed, 100);
  current = config;
  expect(await labels()).toEqual(["confirmed", "fixed"]);
  await send(12, 10, changed, 100);
  const edited = await ledger.events(scope);
  await send(12, 10, changed, 100);
  await send(11, 10, record, 100);
  await send(13, 10, record, 99);
  await send(1, 10, record);
  expect(await ledger.events(scope)).toEqual(edited);
  expect(await labels()).toEqual(["false_positive", "fixed"]);
  await send(14, 15, "feedback missed", 101, { reply_to_message: parent });
  expect(await labels()).toEqual(["false_positive", "missed"]);
  await send(15, 10, "feedback " + other + " confirmed", 102);
  await send(16, 17, "feedback confirmed", undefined, { reply_to_message: parent });
  expect(await labels()).toEqual(["missed"]);
  await send(17, 10, record, 103);
  await send(18, 15, "review demo " + SHA, 104);
  expect(await labels()).toEqual(["confirmed"]);
  await send(19, 10, "", 105, { text: "private replacement", entities: undefined });
  expect(await labels()).toEqual([]);
  await send(20, 10, record, 106);
  await send(21, 18, "feedback withdraw", undefined, { reply_to_message: parent });
  await send(22, 10, changed, 107);
  await send(23, 19, "feedback fixed", undefined, { reply_to_message: parent });
  expect(await labels()).toEqual([]);
  const raw = store.sqlite.prepare("SELECT * FROM review_feedback_events").all();
  expect(raw).toHaveLength(3);
  expect(JSON.stringify(raw)).not.toMatch(/private replacement|234567891|1001234567890|untrusted|TestBot/u);
  // Webhook workers can receive a correction before the original, including a same-second older edit.
  await send(27, 30, changed, 110);
  await send(26, 30, record, 110);
  await send(28, 31, "review demo " + SHA, 111);
  await send(29, 32, "feedback " + other + " fixed", 112);
  expect(await labels()).toEqual([]);
  await send(24, 30, record);
  await send(25, 31, record);
  await send(23, 32, record);
  expect(await labels()).toEqual(["false_positive"]);
  await send(24, 30, record);
  await send(30, 30, record, 109);
  expect(await labels()).toEqual(["false_positive"]);
  await send(33, 34, "feedback missed", 113, { reply_to_message: { ...parent, message_id: 30 } });
  await send(32, 34, "feedback fixed", undefined, { reply_to_message: { ...parent, message_id: 30 } });
  // Unrelated edits cannot monopolize the 1024 deferred correction slots.
  for (let n = 0; n < 70; n++) await send(500 + n, 500 + n, "help", 110);
  const markers = store.sqlite.prepare("SELECT COUNT(*) AS n FROM review_feedback_im_edits WHERE statement IS NULL").get();
  expect(markers?.n).toBe(64);
  expect(await labels()).toEqual(["false_positive", "missed"]);
  const trigger = config.triggers[0]!;
  const target = { triggerName: "git", workspaceId: "ws", repositoryId: "1", pullNumber: 17 };
  const webhook = bindReviewFeedback(trigger, { ...target, webhookSecret: "test", repoRef: "org/demo" }, ledger);
  const ownScope = targetScope(trigger, webhook, target)!;
  const finding = { file: "a.ts", line: 1, category: "logic", severity: "warning" as const, message: "example" };
  const event = createReviewEvent({ triggerName: "git", provider: "github", workspaceId: "ws",
    targetKind: "pull_request", repoRef: "org/demo", headSha: SHA, author: {}, reason: "review" });
  const publisher = createOutputPublisherFromConfig(config, "tg", 17, "ws", event, dir, undefined, undefined, undefined,
    undefined, { store: ledger, runId: "one", payload: { repository: { id: 1, full_name: "org/demo" } } });
  vi.stubGlobal("fetch", apiFixture("telegram"));
  try {
    expect(await publisher!.publishSummary!("Summary", [finding])).toMatchObject({ status: "published", externalId: "123" });
  } finally { vi.unstubAllGlobals(); }
  const report = { ...parent, message_id: 123, from: { id: 123456789, is_bot: true } };
  await send(35, 50, "feedback fixed", undefined, { reply_to_message: report });
  const code = "F-0123456789ABCDE0";
  await ledger.reserve(ownScope, version, [{ reference: code, findingId: version,
    fingerprint: contentHashOf(computeProblemFingerprint(finding)) }], undefined, { pull: 17, run: "one" });
  await ledger.confirm(ownScope, version, "321", project);
  await send(36, 51, "feedback missed", undefined, { reply_to_message: { ...report, from: { ...report.from, id: 999 } } });
  await send(37, 52, "feedback fixed", undefined, { reply_to_message: { ...report, forward_origin: {} } });
  expect(await ledger.events(ownScope)).toEqual([]);
  await send(38, 53, "feedback fixed", undefined, { reply_to_message: report });
  await send(39, 53, "feedback missed", 150, { reply_to_message: report });
  expect(await ledger.events(ownScope)).toMatchObject([{ statement: "missed", references: [code] }]);
  expect(store.db.select().from(imReviewRequests).all()).toEqual([]);
  expect(await claimDueImReplyNotifications(store, { now: new Date(), owner: "check", limit: 2 })).toEqual([]);
});

it.each(
  platforms.flatMap((platform) => [
    [platform, "generation"] as const,
    [platform, "config"] as const,
  ]),
)(
  "includes blocked %s %s capture in the HTTP admission deadline",
  async (platform, source) => {
    const { config } = fixture(platform);
    const client = await readyClient(platform);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const captured = vi.fn();
    const app = new Hono();
    registerImCallbackRoutes(app, {
      store,
      namespace: "social",
      env: () => undefined,
      now: () => NOW,
      getConfig: async () => {
        captured();
        await gate;
        return config;
      },
      ...(source === "generation"
        ? {
            getConfigGeneration: async () => {
              captured();
              await gate;
              return { config, snapshotId: "snapshot", fileDigest: "digest" };
            },
          }
        : {}),
      socialClient: () => client,
      reviewReady: () => true,
    });
    vi.useFakeTimers();
    let received: Response | undefined;
    const pending = app
      .fetch(
        callbackRequest(
          platform,
          source === "generation" ? "review demo " + SHA : "help",
        ),
      )
      .then((value) => {
        received = value;
        return value;
      });
    try {
      await vi.advanceTimersByTimeAsync(1001);
      expect(captured).toHaveBeenCalledOnce();
      expect(received?.status).toBe(503);
    } finally {
      release();
      await pending;
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(store.db.select().from(imReviewRequests).all()).toHaveLength(0);
    expect(
      store.sqlite.prepare("SELECT COUNT(*) AS count FROM im_inbox").get(),
    ).toEqual({ count: 0 });
  },
);

it.each(platforms)(
  "returns a sanitized 503 when %s config capture rejects",
  async (platform) => {
    const { config } = fixture(platform);
    const app = new Hono();
    registerImCallbackRoutes(app, {
      store,
      namespace: "social",
      env: () => undefined,
      getConfig: () => config,
      getConfigGeneration: async () => {
        throw new Error("private connection details");
      },
    });
    const response = await app.fetch(callbackRequest(platform, "help"));
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "admission_unavailable" });
    expect(
      store.sqlite.prepare("SELECT COUNT(*) AS count FROM im_inbox").get(),
    ).toEqual({ count: 0 });
  },
);

it("does not reset the HTTP deadline after a slow generation capture", async () => {
  const { config } = fixture("telegram");
  const app = new Hono();
  const client = await readyClient("telegram");
  const cancel = vi.fn();
  registerImCallbackRoutes(app, {
    store,
    namespace: "social",
    env: () => undefined,
    now: () => NOW,
    getConfig: () => config,
    getConfigGeneration: async () => {
      await new Promise((resolve) => setTimeout(resolve, 750));
      return { config, snapshotId: "snapshot", fileDigest: "digest" };
    },
    socialClient: () => client,
  });
  vi.useFakeTimers();
  let received: Response | undefined;
  const pending = app
    .fetch(
      new Request("http://localhost/callbacks/im/bot", {
        method: "POST",
        body: new ReadableStream<Uint8Array>({ cancel }),
        duplex: "half",
      } as RequestInit),
    )
    .then((value) => {
      received = value;
      return value;
    });
  try {
    await vi.advanceTimersByTimeAsync(1001);
    expect(received?.status).toBe(503);
    expect(cancel).toHaveBeenCalledOnce();
  } finally {
    await vi.advanceTimersByTimeAsync(1000);
    await pending;
  }
});
it.each(platforms)(
  "authenticates, persists and deduplicates %s without waiting for outbound work",
  async (platform) => {
    const { config } = fixture(platform);
    const client = await readyClient(platform);
    const app = new Hono();
    const socialClient = vi.fn(() => client);
    registerImCallbackRoutes(app, {
      store,
      namespace: "social",
      getConfig: () => config,
      getConfigGeneration: () => ({
        config,
        snapshotId: "snapshot",
        fileDigest: "digest",
      }),
      socialClient,
      reviewReady: () => true,
      env: () => undefined,
      now: () => NOW,
    });
    const first = callbackRequest(platform, "review demo " + SHA);
    const second = first.clone();
    const response = await app.fetch(first);
    expect(response.status).toBe(200);
    const body = JSON.stringify(await response.json());
    const replay = await app.fetch(second);
    expect(replay.status).toBe(200);
    const rows = store.db.select().from(imReviewRequests).all();
    expect(rows).toHaveLength(1);
    const request = await findImReviewRequest(
      store,
      "social",
      rows[0]!.requestId,
    );
    expect(request).toMatchObject({
      state: "accepted",
      configSnapshotId: "snapshot",
      requestedRevision: SHA,
      bindingId: "reviewers",
    });
    expect(request!.configVersionJson).toContain("reviewers");
    if (platform !== "telegram") {
      expect(body).toContain(request!.requestId);
      expect(body).not.toContain("org/demo");
      expect(body).not.toContain(SHA);
    }
    const replies = await claimDueImReplyNotifications(store, {
      owner: "test",
      limit: 10,
      now: new Date(NOW),
    });
    expect(replies).toHaveLength(platform === "telegram" ? 1 : 0);
    if (platform === "telegram") {
      expect(replies[0]!.payloadJson).toContain(request!.requestId);
      expect(replies[0]!.payloadJson).not.toContain(SHA);
    }
  },
);
it.each(platforms)(
  "returns 409 for a %s delivery-key conflict without admitting new work",
  async (platform) => {
    const { config } = fixture(platform);
    const client = await readyClient(platform);
    const app = new Hono();
    registerImCallbackRoutes(app, {
      store,
      namespace: "social",
      getConfig: () => config,
      getConfigGeneration: () => ({ config, snapshotId: "snapshot", fileDigest: "digest" }),
      socialClient: () => client,
      reviewReady: () => true,
      env: () => undefined,
      now: () => NOW,
    });
    const first = await app.fetch(callbackRequest(platform, "review demo " + SHA, 900, undefined, "trigger-900"));
    expect(first.status).toBe(200);
    const conflict = await app.fetch(callbackRequest(platform, "help", 900, undefined, "trigger-900"));
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toEqual({ error: "delivery_conflict" });
    expect(store.db.select().from(imReviewRequests).all()).toHaveLength(1);
    const replies = await claimDueImReplyNotifications(store, { owner: "test", limit: 10, now: new Date(NOW) });
    expect(replies).toHaveLength(platform === "telegram" ? 1 : 0);
  },
);
it("delivers Telegram private-chat replies to the actor chat ID", async () => {
  const { config, connection, actor } = fixture("telegram");
  config.im!.command_bindings!.reviewers!.conversations = [{ kind: "bot_direct" }];
  const sends: Record<string, unknown>[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith("getMe")) {
      return Response.json({ ok: true, result: { id: 123456789, is_bot: true, username: "TestBot" } });
    }
    if (url.endsWith("getChat")) {
      return Response.json({ ok: true, result: { id: Number(actor.id), type: "private" } });
    }
    if (url.endsWith("sendMessage")) {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      sends.push(body);
      return Response.json({ ok: true, result: { message_id: 1, chat: { id: Number(actor.id) } } });
    }
    throw new Error(`Unexpected ${url}`);
  };
  const client = new SocialImClient(connection, connection.token!, { fetch, now: () => NOW });
  expect(await client.refreshReadiness(actor.id)).toBe(true);
  const app = new Hono();
  registerImCallbackRoutes(app, {
    store,
    namespace: "social",
    getConfig: () => config,
    getConfigGeneration: () => ({ config, snapshotId: "snapshot", fileDigest: "digest" }),
    socialClient: () => client,
    reviewReady: () => true,
    env: () => undefined,
    now: () => NOW,
  });
  const template = callbackRequest("telegram", "review demo " + SHA, 901);
  const raw = JSON.parse(await template.text());
  raw.message.chat = { id: Number(actor.id), type: "private" };
  raw.message.text = `/aicr review demo ${SHA}`;
  raw.message.entities = [{ type: "bot_command", offset: 0, length: 5 }];
  const response = await app.fetch(new Request(template.url, {
    method: "POST", headers: template.headers, body: JSON.stringify(raw),
  }));
  expect(response.status).toBe(200);
  const service = new ImReplyService({ store, getConfig: () => config, env: () => undefined, fetch, now: () => new Date(NOW) });
  await service.scan();
  await service.stop();
  expect(store.db.select().from(imReviewRequests).all()).toHaveLength(1);
  expect(sends).toHaveLength(1);
  expect(sends[0]?.chat_id).toBe(actor.id);
  const outbox = store.sqlite.prepare("SELECT state, payload_json FROM im_reply_outbox").get() as { state: string; payload_json: string };
  expect(outbox.state).toBe("delivered");
  expect(JSON.parse(outbox.payload_json)).toMatchObject({
    conversation: { kind: "bot_direct" }, actor: { id: actor.id },
  });
});
it.each(platforms)(
  "refuses %s review in file-only mode and readiness failure",
  async (platform) => {
    const { config } = fixture(platform);
    const client = await readyClient(platform);
    const app = new Hono();
    registerImCallbackRoutes(app, {
      store,
      namespace: "social",
      getConfig: () => config,
      getConfigGeneration: () => ({
        config,
        snapshotId: null,
        fileDigest: "digest",
      }),
      socialClient: () => client,
      reviewReady: () => false,
      env: () => undefined,
      now: () => NOW,
    });
    expect(
      (await app.fetch(callbackRequest(platform, "review demo " + SHA))).status,
    ).toBe(503);
    expect(store.db.select().from(imReviewRequests).all()).toHaveLength(0);
    expect((await app.fetch(callbackRequest(platform, "help"))).status).toBe(
      200,
    );
  },
);
it.each(platforms)(
  "admits two authenticated %s users under the shared conversation policy", async platform => {
    const { config } = fixture(platform);
    config.im!.command_bindings!.reviewers!.actors = [{ kind: "conversation_users" }];
    const client = await readyClient(platform);
    const app = new Hono();
    registerImCallbackRoutes(app, { store, namespace: "social", getConfig: () => config, getConfigGeneration: () => ({ config, snapshotId: "snapshot", fileDigest: "digest" }), socialClient: () => client, reviewReady: () => true, env: () => undefined, now: () => NOW });
    for (const [index, actor] of [platform === "slack" ? "U234" : platform === "discord" ? "123456789012345681" : "234567891", platform === "slack" ? "U999" : "999"].entries()) {
      const response = await app.fetch(callbackRequest(platform, "review demo " + (index === 0 ? SHA : "1".repeat(40)), 900 + index, actor));
      expect(response.status).toBe(200);
    }
    expect(store.db.select().from(imReviewRequests).all()).toHaveLength(2);
  },
);
it.each(platforms)(
  "rejects forged %s requests before admission",
  async (platform) => {
    const { config } = fixture(platform);
    config.im!.command_bindings!.reviewers!.actors = [{ kind: "conversation_users" }];
    const client = await readyClient(platform);
    const app = new Hono();
    registerImCallbackRoutes(app, {
      store,
      namespace: "social",
      getConfig: () => config,
      socialClient: () => client,
      env: () => undefined,
      now: () => NOW,
    });
    const request = callbackRequest(platform, "help");
    request.headers.set(
      platform === "slack"
        ? "x-slack-signature"
        : platform === "discord"
          ? "x-signature-ed25519"
          : "x-telegram-bot-api-secret-token",
      "bad",
    );
    expect((await app.fetch(request)).status).toBe(401);
    expect(
      await claimDueImReplyNotifications(store, {
        owner: "test",
        limit: 10,
        now: new Date(NOW),
      }),
    ).toHaveLength(0);
  },
);
it("bounds SQLite writer contention before the local ACK deadline and rolls back admission", async () => {
  const { config } = fixture("telegram");
  const client = await readyClient("telegram");
  const app = new Hono();
  registerImCallbackRoutes(app, {
    store,
    namespace: "social",
    getConfig: () => config,
    getConfigGeneration: () => ({
      config,
      snapshotId: "snapshot",
      fileDigest: "d",
    }),
    socialClient: () => client,
    reviewReady: () => true,
    env: () => undefined,
    now: () => NOW,
  });
  const lock = createStoreDb(join(dir, "store.db"));
  lock.sqlite.exec("BEGIN IMMEDIATE");
  const started = performance.now();
  try {
    expect(
      (await app.fetch(callbackRequest("telegram", "review demo " + SHA)))
        .status,
    ).toBe(503);
    expect(performance.now() - started).toBeLessThan(1000);
    expect(store.db.select().from(imReviewRequests).all()).toHaveLength(0);
  } finally {
    lock.sqlite.exec("ROLLBACK");
    await closeStoreDb(lock);
  }
});
it("rejects oversized bodies and cancels a stalled chunked body without admission", async () => {
  const { config } = fixture("telegram");
  const client = await readyClient("telegram");
  const app = new Hono();
  registerImCallbackRoutes(app, {
    store,
    namespace: "social",
    getConfig: () => config,
    socialClient: () => client,
    env: () => undefined,
    now: () => NOW,
  });
  expect(
    (
      await app.fetch(
        new Request("http://localhost/callbacks/im/bot", {
          method: "POST",
          body: "x".repeat(256 * 1024 + 1),
        }),
      )
    ).status,
  ).toBe(413);
  const cancel = vi.fn();
  const body = new ReadableStream<Uint8Array>({ cancel });
  const request = new Request("http://localhost/callbacks/im/bot", {
    method: "POST",
    body,
    duplex: "half",
  } as RequestInit);
  const started = performance.now();
  expect((await app.fetch(request)).status).toBe(503);
  expect(performance.now() - started).toBeLessThan(1500);
  expect(cancel).toHaveBeenCalled();
  expect(store.db.select().from(imReviewRequests).all()).toHaveLength(0);
});

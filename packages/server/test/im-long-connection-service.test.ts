import { describe, expect, it } from "vitest";

import { appConfigSchema, brandVerifiedImEvent, type AppConfig } from "@aicr/core";

import { ImLongConnectionService } from "../src/im/long-connection-service.js";
import { buildFeishuEvent } from "../src/im/protocol-feishu.js";
import { WecomAibotLongConnection } from "../src/im/wecom-long-connection.js";

function config(secret: string, enabled = true): AppConfig {
  return appConfigSchema.parse({
    im: { connections: { bot: { kind: "wecom_aibot", corp_id: "ww", aibot_id: "bot-1", secret, enabled } } },
    outputs: { channels: [] },
  });
}

describe("IM long-connection reconciliation", () => {
  it("passes the direct Feishu reply identity without inferring a parent from the thread", async () => {
    const app = appConfigSchema.parse({ im: { connections: {
      bot: { kind: "feishu_app", app_id: "cli_test", app_secret: "test-only", tenant_key: "t" },
    } }, outputs: { channels: [] } });
    const received: (string | undefined)[] = [];
    let push: ((parent?: string) => Promise<void>) | undefined;
    const service = new ImLongConnectionService({
      getConfig: () => app, env: () => undefined, namespace: "test",
      receiveFeedback: async (_, message) => { received.push(message.parentMessageId); return true; },
      onAdmitMessage: async () => { throw new Error("Unexpected review command"); },
      createFeishu: options => {
        push = parent => options.onMessage(buildFeishuEvent({
          header: { event_type: "im.message.receive_v1" },
          event: { sender: { sender_type: "user", sender_id: { open_id: "user" } },
            message: { message_id: "child", parent_id: parent, root_id: "thread", chat_type: "group", chat_id: "chat",
              message_type: "text", content: JSON.stringify({ text: "aicr feedback fixed" }) } },
        }, { name: "bot", identity: { kind: "feishu_app", namespace: "test", platformId: "cli_test",
          corpId: undefined, tenantKey: "t" } }), async () => { throw new Error("Unexpected reply"); });
        return { connect: async () => undefined, dispose: () => undefined };
      },
    });
    try {
      await service.reconcile();
      await push!("parent");
      await push!();
      expect(received).toEqual(["parent", undefined]);
    } finally { service.dispose(); }
  });

  it("forwards owner recalls only on the current Feishu connection and never runs a command", async () => {
    const app = appConfigSchema.parse({ im: { connections: {
      bot: { kind: "feishu_app", app_id: "cli_test", app_secret: "test-only", tenant_key: "t" },
    } }, outputs: { channels: [] } });
    let current = app;
    const received: unknown[] = [];
    let push!: (type: string, time?: string) => Promise<void>;
    const service = new ImLongConnectionService({
      getConfig: () => current, env: () => undefined, namespace: "test",
      receiveFeedback: async (_, message) => { received.push(message); return true; },
      onAdmitMessage: async () => { throw new Error("Unexpected review command"); },
      createFeishu: options => {
        push = (type, time = "1777777777000") => options.onMessage(buildFeishuEvent({
          header: { event_type: "im.message.recalled_v1", event_id: "event" },
          event: { message_id: "child", chat_id: "chat", recall_time: time, recall_type: type,
            message: { content: JSON.stringify({ text: "aicr review example HEAD" }) } },
        }, { name: "bot", identity: { kind: "feishu_app", namespace: "test", platformId: "cli_test",
          corpId: undefined, tenantKey: "t" } }), async () => { throw new Error("Unexpected reply"); });
        return { connect: async () => undefined, dispose: () => undefined };
      },
    });
    try {
      await service.reconcile();
      await push("message_owner");
      await push("group_owner");
      await push("message_owner", "bad");
      current = appConfigSchema.parse({ outputs: { channels: [] } });
      await push("message_owner");
      expect(received).toEqual([{ connectionName: "bot", text: "", deliveryKey: "child", actor: undefined,
        feishuRecallTime: 1777777777000, conversation: { kind: "group", id: "chat" } }]);
    } finally { service.dispose(); }
  });

  it("fails proactive delivery while disconnected so the outbox can retry", async () => {
    const client = new WecomAibotLongConnection({
      botId: "bot-1", secret: "secret", connectionName: "bot", namespace: "test",
      onMessage: async () => undefined,
    });
    await expect(client.sendProactive("chat-1", "reply", true)).rejects.toThrow("not connected");
    client.dispose();
  });

  it("waits for the platform send acknowledgement before reporting delivery", async () => {
    const client = new WecomAibotLongConnection({
      botId: "bot-1", secret: "secret", connectionName: "bot", namespace: "test",
      onMessage: async () => undefined,
    });
    const frames: { headers: { req_id: string }; body: Record<string, unknown> }[] = [];
    const internal = client as unknown as {
      ws: { readyState: number; send: (text: string) => void; close: () => void };
      handleMessage: (text: string) => void;
    };
    internal.ws = { readyState: 1, send: text => { frames.push(JSON.parse(text) as typeof frames[number]); }, close: () => undefined };
    try {
      const delivered = client.sendProactive("chat-1", "reply", true);
      expect(frames[0]?.body).toMatchObject({ chatid: "chat-1", msgtype: "markdown" });
      internal.handleMessage(JSON.stringify({ headers: { req_id: frames[0]!.headers.req_id }, errcode: 0 }));
      await expect(delivered).resolves.toBeUndefined();

      const rejected = client.sendProactive("chat-1", "reply", true);
      internal.handleMessage(JSON.stringify({ headers: { req_id: frames[1]!.headers.req_id }, errcode: 40001 }));
      await expect(rejected).rejects.toThrow("40001");

      const malformed = client.sendProactive("chat-1", "reply", true);
      internal.handleMessage(JSON.stringify({ headers: { req_id: frames[2]!.headers.req_id } }));
      await expect(malformed).rejects.toThrow("NaN");
    } finally {
      client.dispose();
    }
  });
  it("keeps unchanged connections and reconnects only after credential rotation or removal", async () => {
    let current = config("first");
    const opened: string[] = [];
    const closed: string[] = [];
    const service = new ImLongConnectionService({
      getConfig: () => current,
      env: () => undefined,
      namespace: "test",
      onAdmitMessage: async () => undefined,
      createWecom: options => ({
        connect: async () => { opened.push(options.secret); },
        dispose: () => { closed.push(options.secret); },
      }),
    });
    try {
      await service.reconcile();
      await service.reconcile();
      expect(opened).toEqual(["first"]);
      expect(closed).toEqual([]);
      current = config("rotated");
      await service.reconcile();
      expect(opened).toEqual(["first", "rotated"]);
      expect(closed).toEqual(["first"]);
      current = config("rotated", false);
      await service.reconcile();
      expect(closed).toEqual(["first", "rotated"]);
    } finally {
      service.dispose();
    }
  });

  it("isolates feedback from ordinary replies and drops messages from a replaced connection", async () => {
    const received: string[] = [];
    let push: (() => Promise<void>) | undefined;
    let current = config("first");
    const service = new ImLongConnectionService({
      getConfig: () => current, env: () => undefined, namespace: "test",
      receiveFeedback: async (_, message) => { received.push(message.deliveryKey); return true; },
      onAdmitMessage: async () => { throw new Error("Unexpected command"); },
      createWecom: options => {
        push = () => options.onMessage(brandVerifiedImEvent({
          connectionIdentity: { kind: "wecom_aibot", namespace: "test", corpId: "ww", platformId: "bot-1", tenantKey: undefined },
          connectionName: "bot", protocol: "wecom_aibot", deliveryKind: "message",
          deliveryKey: "feedback-1", payloadDigest: "sha256:body-1",
          actor: { type: "wecom_userid", id: "alice" }, conversation: { kind: "bot_direct" },
          occurredAt: 1, messageId: "feedback-1", eventId: undefined, actionId: undefined,
          content: { kind: "message", text: "aicr feedback F-0123456789ABCDEF fixed" },
        }), async () => { throw new Error("Unexpected reply"); });
        return { connect: async () => undefined, dispose: () => undefined };
      },
    });
    try {
      await service.reconcile();
      await push!();
      current = config("second");
      await push!();
      expect(received).toEqual(["feedback-1"]);
    } finally { service.dispose(); }
  });

  it("forwards the platform delivery identity for retry deduplication", async () => {
    const received: string[] = [];
    let push: (() => Promise<void>) | undefined;
    const service = new ImLongConnectionService({
      getConfig: () => config("secret"),
      env: () => undefined,
      namespace: "test",
      onAdmitMessage: async message => { received.push(`${message.deliveryKey}:${message.payloadDigest}`); },
      createWecom: options => {
        push = () => options.onMessage(brandVerifiedImEvent({
          connectionIdentity: { kind: "wecom_aibot", namespace: "test", corpId: "ww", platformId: "bot-1", tenantKey: undefined },
          connectionName: "bot", protocol: "wecom_aibot", deliveryKind: "message",
          deliveryKey: "platform-msg-1", payloadDigest: "sha256:body-1",
          actor: { type: "wecom_userid", id: "alice" }, conversation: { kind: "bot_direct" },
          occurredAt: 1, messageId: "platform-msg-1", eventId: undefined, actionId: undefined,
          content: { kind: "message", text: "aicr review svc deadbeef" },
        }), async () => undefined);
        return { connect: async () => undefined, dispose: () => undefined };
      },
    });
    try {
      await service.reconcile();
      await push!();
      await push!();
      expect(received).toEqual(["platform-msg-1:sha256:body-1", "platform-msg-1:sha256:body-1"]);
    } finally {
      service.dispose();
    }
  });

  it("does not turn an event without a verified actor into an any-actor command", async () => {
    let push: (() => Promise<void>) | undefined;
    let admitted = 0;
    const service = new ImLongConnectionService({
      getConfig: () => config("secret"), env: () => undefined, namespace: "test",
      onAdmitMessage: async () => { admitted++; },
      createWecom: options => {
        push = () => options.onMessage(brandVerifiedImEvent({
          connectionIdentity: { kind: "wecom_aibot", namespace: "test", corpId: "ww", platformId: "bot-1", tenantKey: undefined },
          connectionName: "bot", protocol: "wecom_aibot", deliveryKind: "message",
          deliveryKey: "msg-unknown", payloadDigest: "sha256:unknown", actor: undefined,
          conversation: { kind: "bot_direct" }, occurredAt: 1, messageId: "msg-unknown",
          eventId: undefined, actionId: undefined, content: { kind: "message", text: "aicr review svc deadbeef" },
        }), async () => undefined);
        return { connect: async () => undefined, dispose: () => undefined };
      },
    });
    try {
      await service.reconcile();
      await push!();
      expect(admitted).toBe(0);
    } finally {
      service.dispose();
    }
  });
});

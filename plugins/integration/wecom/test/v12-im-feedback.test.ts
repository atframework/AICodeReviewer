import { createCipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";

import { createFeishuIntegration } from "@aicr/plugin-integration-feishu";
import { createWeComIntegration } from "@aicr/plugin-integration-wecom";
import { ErrorCode, type Receipt } from "@aicr/plugin-sdk";
import type { Envelope } from "@aicr/plugin-sdk/contracts/ingress";
import { createTestCall } from "@aicr/plugin-sdk/testing";

const app = "app-test";
const token = randomUUID();
const key = randomBytes(32);
const encryptKey = key.toString("base64").replace(/=+$/u, "");
const now = Date.now();
const timestamp = String(Math.floor(now / 1000));
const nonce = randomUUID();
const receipt: Receipt = { operationId: "accept", id: "id", at: now, digest: "digest", state: "confirmed" };
const botMessage = {
  msgtype: "text", aibotid: app, msgid: "msg-31", chatid: "team", create_time: Number(timestamp),
  from: { userid: "alice" }, text: { content: "review finding is confirmed" },
  quote: { text: { content: "Report AICR-aabbcc123456" } },
};
const feishuEvent = {
  header: { event_type: "im.message.receive_v1", app_id: app, event_id: "delivery-88", token },
  event: {
    sender: { sender_type: "user", sender_id: { open_id: "ou_alice" } },
    message: { message_type: "text", message_id: "msg-2", chat_id: "group", parent_id: "msg-1", root_id: "msg-0",
      content: JSON.stringify({ text: "review 指出的问题已修复" }) },
  },
};

function fixtures() {
  const bodies = new Map<string, Buffer>();
  const readEnvelopeBody = (id: string) => bodies.get(id);
  const feishu = createFeishuIntegration({ verificationToken: token, encryptKey, readEnvelopeBody });
  const wecom = createWeComIntegration({ callbackToken: token, encryptKey, receiverId: app, readEnvelopeBody });

  function request(provider: "feishu" | "wecom", data: string, headers: Record<string, string>, method = "POST") {
    const bundle = provider === "feishu" ? feishu : wecom;
    const id = randomUUID();
    const raw = Buffer.from(data);
    bodies.set(id, raw);
    const bodyRef = {
      id, kind: "http_request_body", scope: "workspace:team", byteLength: raw.length,
      digest: createHash("sha256").update(raw).digest("hex"), mediaType: "application/json",
    };
    const envelope: Envelope = { method, path: "/", receivedAt: now, bodyRef, headers, sourceInstanceId: provider };
    const call = createTestCall();
    const verify = () => bundle.verifier.verifyRaw!({ bodyRef, headers, at: now }, call);
    async function normalize() {
      const principal = await verify();
      expect(await bundle.trigger.normalize({ envelope, principal }, call)).toEqual([]);
      return bundle.feedback.normalizeInbound!({ principal, envelope, applicationId: app }, call);
    }
    return { normalize, verify, headers, raw, ack: () => bundle.trigger.ack(receipt, call) };
  }

  function lark(value: unknown, signed = true) {
    const iv = randomBytes(16);
    const cipher = createCipheriv("aes-256-cbc", createHash("sha256").update(encryptKey).digest(), iv);
    const encrypt = Buffer.concat([iv, cipher.update(JSON.stringify(value)), cipher.final()]).toString("base64");
    const body = JSON.stringify({ encrypt });
    const digest = createHash("sha256").update(timestamp + nonce + encryptKey + body).digest("hex");
    return request("feishu", body, signed ? {
      "x-lark-request-timestamp": timestamp, "x-lark-request-nonce": nonce, "x-lark-signature": digest,
      "x-aicr-actor": "mallory", "x-aicr-feedback-text": "forged",
    } : {});
  }

  function wx(value: string | Record<string, unknown>, options: { echo?: boolean; receiver?: string; xml?: boolean } = {}) {
    const message = Buffer.from(typeof value === "string" ? value : JSON.stringify(value));
    const length = Buffer.alloc(4);
    length.writeUInt32BE(message.length);
    const input = Buffer.concat([randomBytes(16), length, message, Buffer.from(options.receiver ?? "")]);
    const size = 32 - input.length % 32;
    const cipher = createCipheriv("aes-256-cbc", key, key.subarray(0, 16));
    cipher.setAutoPadding(false);
    const encrypted = Buffer.concat([cipher.update(input), cipher.update(Buffer.alloc(size, size)), cipher.final()]).toString("base64");
    const signature = createHash("sha1").update([token, timestamp, nonce, encrypted].sort().join("")).digest("hex");
    const query = new URLSearchParams({ timestamp, nonce, msg_signature: signature });
    if (options.echo) query.set("echostr", encrypted);
    const body = options.xml ? "<xml><Encrypt><![CDATA[" + encrypted + "]]></Encrypt></xml>" : JSON.stringify({ encrypt: encrypted });
    return request("wecom", options.echo ? "" : body, { "x-aicr-query": query.toString() }, options.echo ? "GET" : "POST");
  }
  return { lark, wx };
}

describe("v1.2 IM callback feedback", () => {
  it("isolates concurrent signed URL verification responses, replying in the provider's required encoding", async () => {
    const { lark, wx } = fixtures();
    const a = lark({ type: "url_verification", token, challenge: "one" }, false);
    const b = lark({ type: "url_verification", token, challenge: "two" }, false);
    const c = wx("plain echo", { echo: true, receiver: app });
    const d = wx("another echo", { echo: true });
    expect(await Promise.all([a.normalize(), b.normalize(), c.normalize(), d.normalize()])).toEqual([null, null, null, null]);
    expect(await b.ack()).toEqual({ status: 200, body: { challenge: "two" } });
    expect(await a.ack()).toEqual({ status: 200, body: { challenge: "one" } });
    expect(await d.ack()).toMatchObject({ status: 200, body: "another echo" });
    expect(await c.ack()).toEqual({ status: 200, headers: { "content-type": "text/plain; charset=utf-8" }, body: "plain echo" });
  });

  it("authenticates Feishu encrypted event bytes and binds a human reply to the direct parent", async () => {
    const { lark } = fixtures();
    const event = lark(feishuEvent);
    expect(await event.normalize()).toMatchObject({
      sourceEventId: "delivery-88", actor: { domain: "feishu", externalId: "ou_alice" },
      messageId: "msg-2", replyToId: "msg-1", chatId: "group", text: "review 指出的问题已修复", action: "comment",
    });
    expect((await event.ack()).status).toBe(200);
    expect(await lark({ ...feishuEvent, header: { ...feishuEvent.header, app_id: "other" } }).normalize()).toBeNull();
    expect(await lark({ ...feishuEvent, event: { ...feishuEvent.event,
      message: { ...feishuEvent.event.message, parent_id: "", root_id: "msg-1" } } }).normalize()).toBeNull();
    expect(await lark({ ...feishuEvent, event: { ...feishuEvent.event, sender: { sender_type: "app" } } }).normalize()).toBeNull();
    await expect(lark(feishuEvent, false).verify()).rejects.toMatchObject({ code: ErrorCode.Denied });
    const wrong = lark(feishuEvent);
    wrong.headers["x-lark-signature"] = "invalid";
    await expect(wrong.verify()).rejects.toMatchObject({ code: ErrorCode.Denied });
    await expect(lark({ type: "url_verification", token: "other", challenge: "forged" }, false).verify())
      .rejects.toMatchObject({ code: ErrorCode.Denied });
  });

  it("flags Feishu recalls for original author resolution instead of trusting client-supplied identity", async () => {
    const { lark } = fixtures();
    const event = await lark({
      header: { ...feishuEvent.header, event_type: "im.message.recalled_v1", event_id: "recall" },
      event: { message_id: "msg-2", chat_id: "group", recall_time: String(now) },
    }).normalize();
    expect(event).toMatchObject({ action: "withdraw", actorFromOriginal: true, messageId: "msg-2", chatId: "group", at: now });
    expect(event?.actor.externalId).not.toBe("mallory");
  });

  it("requires a direct WeCom reply and never converts a visible report anchor to a parent ID", async () => {
    const { wx } = fixtures();
    const event = wx(botMessage);
    const normalized = await event.normalize();
    expect(normalized).toMatchObject({
      action: "comment", sourceEventId: botMessage.msgid, messageId: botMessage.msgid,
      actor: { externalId: "alice", domain: "wecom" }, chatId: "team",
    });
    expect(normalized?.replyToId).toBeUndefined();
    expect(await wx({ ...botMessage, quote: undefined, text: { content: "AICR-aabbcc123456 #1 fixed" } }).normalize()).toBeNull();
    expect(await event.ack()).toMatchObject({ status: 200, body: "" });
    expect(await wx({ ...botMessage, quote: { msgid: "original" } }).normalize()).toMatchObject({ replyToId: "original" });
    expect(await wx({ ...botMessage, quote: { text: { content: "unrelated" } } }).normalize()).toBeNull();
    await expect(wx({ ...botMessage, aibotid: "another" }).verify()).rejects.toMatchObject({ code: ErrorCode.Denied });
    await expect(wx(botMessage, { receiver: "other" }).verify()).rejects.toMatchObject({ code: ErrorCode.Denied });
    const invalid = wx(botMessage);
    invalid.headers["x-aicr-query"] = "timestamp=0&nonce=fake";
    await expect(invalid.verify()).rejects.toMatchObject({ code: ErrorCode.Denied });
  });

  it("parses WeCom app XML without treating CDATA text as an actor or another tag", async () => {
    const { wx } = fixtures();
    const xml = "<xml><ToUserName><![CDATA[app-test]]></ToUserName><MsgType>text</MsgType><MsgId>123</MsgId>" +
      "<Content><![CDATA[AICR-aabbcc123456 <FromUserName>mallory</FromUserName>]]></Content>" +
      "<FromUserName>alice</FromUserName></xml>";
    expect(await wx(xml, { receiver: app, xml: true }).normalize()).toBeNull();
  });
});

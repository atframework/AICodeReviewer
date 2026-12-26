import { createDecipheriv, createHash, timingSafeEqual } from "node:crypto";

import { createSdkError, ErrorCode } from "@aicr/plugin-sdk";
import type { InboundFeedbackEvent, InboundFeedbackInput } from "@aicr/plugin-sdk/contracts/feedback";

export interface FeishuPayload extends Record<string, unknown> {
  token?: string;
  type?: string;
  challenge?: string;
  header?: { token?: string; event_type?: string; app_id?: string; event_id?: string; create_time?: string; tenant_key?: string };
  event?: {
    sender?: { sender_type?: string; sender_id?: { open_id?: string } };
    message?: {
      message_id?: string; parent_id?: string; root_id?: string;
      content?: string; message_type?: string; chat_id?: string; create_time?: string;
    };
    message_id?: string; chat_id?: string; recall_time?: string;
  };
}

function same(value: unknown, expected: string): boolean {
  return typeof value === "string" && Buffer.byteLength(value) === Buffer.byteLength(expected) &&
    timingSafeEqual(Buffer.from(value), Buffer.from(expected));
}

export function verifyFeishuPayload(
  raw: Buffer, headers: Readonly<Record<string, string>>, at: number, token: string, encryptKey?: string,
): FeishuPayload {
  try {
    let value = JSON.parse(raw.toString("utf8"));
    if (encryptKey) {
      const timestamp = headers["x-lark-request-timestamp"];
      const nonce = headers["x-lark-request-nonce"];
      const signature = headers["x-lark-signature"];
      // URL verification does not carry the event signature. Only an encrypted
      // challenge with the configured verification token can use this exception.
      if (signature !== undefined) {
        if (!timestamp || !nonce || !/^\d+$/u.test(timestamp) || Math.abs(at - Number(timestamp) * 1000) > 300_000) throw new Error();
        const digest = createHash("sha256").update(timestamp + nonce + encryptKey).update(raw).digest("hex");
        if (!same(signature, digest)) throw new Error();
      }
      if (typeof value?.encrypt !== "string") throw new Error();
      const encrypted = Buffer.from(value.encrypt, "base64");
      const key = createHash("sha256").update(encryptKey).digest();
      const decipher = createDecipheriv("aes-256-cbc", key, encrypted.subarray(0, 16));
      value = JSON.parse(Buffer.concat([decipher.update(encrypted.subarray(16)), decipher.final()]).toString("utf8"));
      if (!signature && (value?.type !== "url_verification" || typeof value.challenge !== "string")) throw new Error();
    }
    if (!same(value?.header?.token ?? value?.token, token)) throw new Error();
    return value;
  } catch {
    throw createSdkError(ErrorCode.Denied, "errors.feishu_invalid_verification_token");
  }
}

export function feishuText(content: unknown): string {
  if (typeof content !== "string") return "";
  try {
    const text = JSON.parse(content)?.text;
    return typeof text === "string" ? text.trim() : "";
  } catch {
    return "";
  }
}

export function feishuFeedback(input: InboundFeedbackInput, payload: FeishuPayload): InboundFeedbackEvent | null {
  const { header, event } = payload;
  if (payload.type === "url_verification" || header?.app_id !== input.applicationId || !event ||
      typeof header.event_id !== "string" || !header.event_id) return null;
  const sourceEventId = header.event_id;
  const tenant = typeof header.tenant_key === "string" && header.tenant_key ? { tenantId: header.tenant_key } : {};
  if (header.event_type === "im.message.recalled_v1") {
    const { message_id: messageId, chat_id: chatId } = event;
    if (!messageId || typeof messageId !== "string" || !chatId || typeof chatId !== "string") return null;
    // The recall event has no actor or parent ID. The host must resolve both
    // from the original record within this workspace and chat.
    return {
      ...tenant, sourceEventId, messageId, chatId, externalObjectId: messageId, actorFromOriginal: true,
      actor: input.principal, action: "withdraw", at: Number(event.recall_time) || input.envelope.receivedAt,
    };
  }
  if (header.event_type !== "im.message.receive_v1" || event.sender?.sender_type !== "user") return null;
  const { message } = event;
  const externalId = event.sender.sender_id?.open_id;
  const messageId = message?.message_id;
  const replyToId = message?.parent_id;
  const chatId = message?.chat_id;
  if (message?.message_type !== "text" || ![externalId, messageId, replyToId, chatId].every((id) => typeof id === "string" && id)) return null;
  const text = feishuText(message.content);
  if (!text || text.length > 65_536) return null;
  return {
    ...tenant, sourceEventId, chatId: chatId!, messageId: messageId!, replyToId: replyToId!, externalObjectId: replyToId!,
    actor: { domain: "feishu", externalId: externalId!, authStrength: input.principal.authStrength, scopes: ["feedback:write"] },
    action: "comment", text, at: Number(message.create_time ?? header.create_time) || input.envelope.receivedAt,
  };
}

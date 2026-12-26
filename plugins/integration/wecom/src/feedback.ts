import { createDecipheriv, createHash, timingSafeEqual } from "node:crypto";

import { createSdkError, ErrorCode } from "@aicr/plugin-sdk";
import type { InboundFeedbackEvent, InboundFeedbackInput } from "@aicr/plugin-sdk/contracts/feedback";

interface WeComMessage extends Record<string, unknown> {
  aibotid?: string;
  msgid?: string;
  msgtype?: string;
  chatid?: string;
  create_time?: number;
  from?: { userid?: string; corpid?: string };
  text?: { content?: string };
  quote?: { msgid?: string; text?: { content?: string } };
}

// The application callback uses flat XML, while smart bots use JSON. Parse
// fields in order so a fake sender tag inside user-supplied CDATA stays text.
function fields(xml: string): Record<string, string> {
  const body = xml.trim();
  if (!body.startsWith("<xml>") || !body.endsWith("</xml>")) throw new Error();
  const values: Record<string, string> = Object.create(null);
  const content = body.slice(5, -6).trim();
  const field = /<(\w+)>(?:<!\[CDATA\[([\s\S]*?)\]\]>|([^<]*))<\/\1>\s*/uy;
  while (field.lastIndex < content.length) {
    const entry = field.exec(content);
    if (!entry || Object.hasOwn(values, entry[1]!)) throw new Error();
    values[entry[1]!] = entry[2] ?? entry[3]!;
  }
  return values;
}

function message(data: string, receiverId: string | undefined): WeComMessage {
  if (data.trimStart().startsWith("<")) {
    const xml = fields(data);
    if (!receiverId || xml.ToUserName !== receiverId) throw new Error();
    return {
      aibotid: receiverId, msgid: xml.MsgId ?? "", msgtype: xml.MsgType ?? "",
      create_time: Number(xml.CreateTime), text: { content: xml.Content ?? "" }, from: { userid: xml.FromUserName ?? "" },
    };
  }
  const payload = JSON.parse(data) as WeComMessage;
  if (!payload || (receiverId && payload.aibotid !== receiverId)) throw new Error();
  return payload;
}

export function verifyWeComPayload(
  raw: Buffer, headers: Readonly<Record<string, string>>, at: number,
  token: string, encryptKey: string, receiverId?: string,
): { echo: string } | { payload: WeComMessage } {
  try {
    const query = new URLSearchParams(headers["x-aicr-query"]);
    const timestamp = query.get("timestamp");
    const nonce = query.get("nonce");
    const signature = query.get("msg_signature");
    const echo = query.get("echostr");
    if (!timestamp || !/^\d+$/u.test(timestamp) || Math.abs(at - Number(timestamp) * 1000) > 300_000 ||
        !nonce || !signature || !/^[a-f0-9]{40}$/u.test(signature)) throw new Error();
    const outer = raw.toString("utf8").trim();
    if (echo !== null && outer) throw new Error();
    const encrypted = echo ?? (outer.startsWith("<") ? fields(outer).Encrypt : JSON.parse(outer)?.encrypt);
    if (typeof encrypted !== "string" || !encrypted) throw new Error();
    const expected = createHash("sha1").update([token, timestamp, nonce, encrypted].sort().join("")).digest();
    if (!timingSafeEqual(Buffer.from(signature, "hex"), expected)) throw new Error();

    const key = Buffer.from(encryptKey, "base64");
    const ciphertext = Buffer.from(encrypted, "base64");
    if (key.length !== 32 || !ciphertext.length || ciphertext.length % 32 !== 0) throw new Error();
    const decipher = createDecipheriv("aes-256-cbc", key, key.subarray(0, 16));
    // WeCom pads to a multiple of 32, rather than OpenSSL's AES block length.
    decipher.setAutoPadding(false);
    const data = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    const pad = data[data.length - 1]!;
    if (pad < 1 || pad > 32 || !data.subarray(-pad).equals(Buffer.alloc(pad, pad))) throw new Error();
    const end = 20 + data.readUInt32BE(16);
    if (end > data.length - pad) throw new Error();
    const receiver = data.subarray(end, -pad).toString("utf8");
    // The smart-bot suffix can be empty. Its authenticated aibotid is checked
    // in the message body instead. App callbacks carry the enterprise ID.
    if (receiver && receiver !== receiverId) throw new Error();
    const content = data.subarray(20, end).toString("utf8");
    return echo === null ? { payload: message(content, receiverId) } : { echo: content };
  } catch {
    throw createSdkError(ErrorCode.Denied, "errors.wecom_invalid_signature");
  }
}

export function wecomFeedback(input: InboundFeedbackInput, payload: WeComMessage): InboundFeedbackEvent | null {
  const { msgid: messageId, msgtype, quote } = payload;
  const user = payload.from?.userid;
  if (payload.aibotid !== input.applicationId || msgtype !== "text" || typeof user !== "string" || !user ||
      typeof messageId !== "string" || !messageId || typeof payload.text?.content !== "string") return null;
  const text = payload.text.content.trim();
  if (!text || text.length > 65_536) return null;
  // A copied report number and a quoted text preview cannot authenticate
  // the immediate parent. Keep incomplete quoted replies for diagnostics.
  const replyToId = typeof quote?.msgid === "string" && quote.msgid ? quote.msgid : undefined;
  if (!replyToId && !(typeof quote?.text?.content === "string" && /\bAICR-[a-f0-9]{12}\b/iu.test(quote.text.content))) return null;
  return {
    sourceEventId: messageId, messageId, ...(replyToId ? { replyToId } : {}), externalObjectId: replyToId ?? messageId,
    chatId: typeof payload.chatid === "string" && payload.chatid ? payload.chatid : user,
    // Single-corporation bots may omit corpid. Their signed receiver ID is
    // then the namespace, never an arbitrary tenant supplied by the sender.
    tenantId: payload.from?.corpid || input.applicationId,
    actor: { domain: "wecom", externalId: user, authStrength: "signature", scopes: ["feedback:write"] },
    action: "comment", text, at: Number(payload.create_time) * 1000 || input.envelope.receivedAt,
  };
}

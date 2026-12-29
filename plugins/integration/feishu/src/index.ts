import { createHmac, randomUUID } from "node:crypto";

import { renderImSummaryMessage } from "@aicr/plugin-output-im-render";
import {
  createSdkError,
  definePlugin,
  digestStructured,
  ErrorCode,
  Port,
  type BodyRef,
  type Call,
  type ContributionId,
  type Receipt,
} from "@aicr/plugin-sdk";
import { verifiedFeedback, type Feedback, type FeedbackEvent } from "@aicr/plugin-sdk/contracts/feedback";
import type {
  Principal,
  ProtocolReply,
  RequestVerifier,
  ReviewIntent,
  Route,
  Trigger,
} from "@aicr/plugin-sdk/contracts/ingress";
import { formatDeliveryNotice, imReceiptReference, type Delivery, type DeliveryNotice, type Intent, type StoredIntent } from "@aicr/plugin-sdk/contracts/output";
import type { StateStore } from "@aicr/plugin-sdk/contracts/storage";
import { validateBilingualParity } from "@aicr/plugin-sdk/resources";
import { feishuFeedback, feishuText, verifyFeishuPayload, type FeishuPayload } from "./feedback.js";

export type FeishuChannelKind = "feishu_webhook" | "feishu_app";

export const FEISHU_LOCALES = {
  "zh-CN": {
    "feishu.card.title": "AICR 代码评审卡片",
    "feishu.command.accepted": "已受理飞书评审指令",
  },
  en: {
    "feishu.card.title": "AICR Code Review Card",
    "feishu.command.accepted": "Feishu review command accepted",
  },
} as const;

export interface FeishuReportData extends DeliveryNotice {
  readonly runId: string;
  readonly repo: string;
  readonly revision: string;
  readonly locale?: "zh-CN" | "en";
  readonly summary: string;
  readonly findings: readonly { readonly fingerprint: string; readonly file: string; readonly line: number; readonly title: string; readonly severity: string }[];
  readonly committerEmail?: string;
}

export interface FeishuMemberEntry {
  readonly email: string;
  readonly openId: string;
}

export interface FeishuBinding {
  readonly channelKind: FeishuChannelKind;
  readonly endpointUrl: string;
  readonly authHeader?: string;
  readonly noProblemPolicy?: "skip" | "comment";
}

export interface FeishuPluginConfig {
  readonly callbackPath?: string;
  readonly verificationToken?: string;
  readonly encryptKey?: string;
  readonly defaultWorkspaceId?: string;
  readonly readEnvelopeBody: (bodyRefId: string) => Buffer | undefined;
  readonly stateStore?: StateStore;
  readonly bindings?: ReadonlyMap<string, FeishuBinding>;
  readonly resolveReport?: (resultRef: string) => Promise<FeishuReportData>;
  readonly directory?: readonly FeishuMemberEntry[];
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
}

const CORRELATION_COLLECTION = "feishu_external_correlation";
const FEEDBACK_COLLECTION = "feishu_feedback_events";
// Even a fully JSON-escaped notice must fit alongside the envelope and signature.
const FEISHU_WEBHOOK_TEXT_LIMIT = 3000;
export const FEISHU_CARD_BYTES = 20_000;

export function isFeishuImageKey(key: unknown): key is string {
  return typeof key === "string" && /^img_[A-Za-z0-9_-]{1,250}$/u.test(key);
}

/** Only host-created plain text and an acknowledged upload may enter the card. */
export function feishuDiagramCard(text: string, imageKey: string, alt: string) {
  if (!isFeishuImageKey(imageKey)) throw createSdkError(ErrorCode.Denied, "errors.feishu_invalid_image_key");
  const plain = (value: string) => ({ tag: "plain_text", content: value.replaceAll("<", "＜").replaceAll(">", "＞") });
  const body = plain(text);
  const message = {
    msg_type: "interactive",
    card: { schema: "2.0", body: { elements: [
      { tag: "div", text: body },
      { tag: "img", img_key: imageKey, alt: plain(alt) },
    ] } },
  };
  // Reserve the signature before upload. The egress checks actual bytes again after signing.
  if (Buffer.byteLength(body.content) > FEISHU_WEBHOOK_TEXT_LIMIT ||
      Buffer.byteLength(JSON.stringify(message)) + 96 > FEISHU_CARD_BYTES) {
    throw createSdkError(ErrorCode.Denied, "errors.output_budget_exceeded");
  }
  return message;
}

type FeishuResponse = {
  readonly code?: unknown;
  readonly StatusCode?: unknown;
  readonly StatusMessage?: unknown;
  readonly data?: {
    message_id?: unknown; chat_id?: unknown; app_id?: unknown; sender?: { sender_type?: unknown; id?: unknown };
  };
};

function verifyFeishuResponse(status: number, body: string, kind: FeishuChannelKind) {
  if (status !== 200) return undefined;
  let result: FeishuResponse | null;
  try {
    result = JSON.parse(body) as FeishuResponse | null;
  } catch {
    return { unverified: true, reasonCode: "feishu_invalid_json" } as const;
  }
  // The custom bot API may return both current and legacy fields. A
  // contradictory response cannot prove either a send or a rejection.
  const code = result?.code;
  const legacy = kind === "feishu_webhook" ? result?.StatusCode : undefined;
  if (code === undefined && legacy === undefined) return undefined;
  if (code !== undefined && legacy !== undefined && code !== legacy) {
    return { unverified: true, reasonCode: "feishu_conflicting_codes" } as const;
  }
  const value = code === undefined ? legacy : code;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > 99_999_999) {
    return { unverified: true, reasonCode: "feishu_invalid_code" } as const;
  }
  if (value !== 0) return { rejected: true, reasonCode: "feishu_code_" + value } as const;
  if (code === undefined && result?.StatusMessage !== "success") return undefined;
  const data = result?.data;
  const sender = data?.sender;
  const app = sender?.sender_type === "app" ? sender.id : data?.app_id;
  const proof = imReceiptReference("feishu", data?.message_id, app, data?.chat_id);
  // A custom bot can acknowledge a post without returning a message ID.
  // The application message API must identify the sent message.
  return kind === "feishu_app" && !proof.remoteRef ? undefined : proof;
}

export function confirmFeishuApp(status: number, body: string, appId: string, chatId: string) {
  const proof = verifyFeishuResponse(status, body, "feishu_app");
  if (!proof || !("remoteRef" in proof)) return proof;
  const { data } = JSON.parse(body) as FeishuResponse;
  if (data?.chat_id !== chatId || (data.app_id !== undefined && data.app_id !== appId) ||
      (data.sender && (data.sender.sender_type !== "app" || data.sender.id !== appId))) {
    return { unverified: true, reasonCode: "feishu_destination_mismatch" } as const;
  }
  return proof;
}

export const feishuIncomingWebhook = {
  maxBodyBytes: FEISHU_WEBHOOK_TEXT_LIMIT,
  payload(text: string, notice?: DeliveryNotice) {
    return { msg_type: "text", content: {
      text: formatDeliveryNotice(text, FEISHU_WEBHOOK_TEXT_LIMIT, notice, (value) => value.replaceAll("<", "＜").replaceAll(">", "＞")),
    } };
  },
  sign(body: string, secret: string, now: number): string {
    const timestamp = String(Math.floor(now / 1000));
    const sign = createHmac("sha256", `${timestamp}\n${secret}`).digest("base64");
    return JSON.stringify({ ...(JSON.parse(body) as Record<string, unknown>), timestamp, sign });
  },
  confirm(status: number, body: string) {
    return verifyFeishuResponse(status, body, "feishu_webhook");
  },
} as const;

export function verifyFeishuLocales(): { readonly ok: boolean; readonly missing: readonly string[] } {
  const res = validateBilingualParity(FEISHU_LOCALES["zh-CN"], FEISHU_LOCALES.en);
  return { ok: res.ok, missing: [...res.missingInEn, ...res.missingInZhCn] };
}

export function createFeishuIntegration(config: FeishuPluginConfig): {
  readonly trigger: Trigger;
  readonly verifier: RequestVerifier;
  readonly delivery: Delivery;
  readonly feedback: Feedback;
} {
  const callbackPath = config.callbackPath ?? "/callbacks/im/feishu/:connection";
  const defaultWs = config.defaultWorkspaceId ?? "default";
  const fetchImpl = config.fetchImpl ?? globalThis.fetch;
  const now = config.now ?? Date.now;
  const prepared = new Map<string, { readonly binding: FeishuBinding; readonly report: FeishuReportData; readonly body: Record<string, unknown>; readonly skip: boolean }>();

  const verified = new WeakMap<BodyRef, FeishuPayload>();
  const challenges = new WeakMap<Call, string>();
  const verifier: RequestVerifier = {
    async verifyRaw({ bodyRef, headers, at }): Promise<Principal> {
      const token = config.verificationToken;
      const raw = config.readEnvelopeBody(bodyRef.id);
      if (!token || !raw) throw createSdkError(ErrorCode.Denied, "errors.feishu_invalid_verification_token");
      verified.set(bodyRef, verifyFeishuPayload(raw, headers, at, token, config.encryptKey));
      return { domain: "feishu", externalId: "feishu-callback", authStrength: config.encryptKey ? "signature" : "token", scopes: ["trigger:invoke"] };
    },
    async replayKey(envelope) {
      return { key: `feishu:${envelope.eventId ?? envelope.bodyRef.digest}`, expiresAt: now() + 86_400_000 };
    },
  };

  const trigger: Trigger = {
    async routes(): Promise<readonly Route[]> {
      return [
        {
          method: "POST",
          path: callbackPath,
          contentTypes: ["application/json"],
          maxBodyBytes: 2 * 1024 * 1024,
          authMode: config.verificationToken || config.encryptKey ? "signature" : "none",
          timeoutMs: 10_000,
        },
      ];
    },
    async normalize({ envelope, principal }, call): Promise<readonly ReviewIntent[]> {
      let payload = verified.get(envelope.bodyRef);
      if (!payload) {
        // Embedded hosts may verify a signed command before invoking the
        // trigger. This path cannot satisfy feedback or URL verification.
        if (config.verificationToken || config.encryptKey || principal.authStrength !== "signature" ||
            !principal.scopes.includes("ingress:webhook")) return [];
        const raw = config.readEnvelopeBody(envelope.bodyRef.id);
        if (!raw?.length) return [];
        payload = JSON.parse(raw.toString("utf8")) as FeishuPayload;
        if (!payload || payload.type === "url_verification") return [];
      }
      if (payload["type"] === "url_verification" && typeof payload["challenge"] === "string") {
        challenges.set(call, payload["challenge"]);
        return [];
      }
      if (payload.event?.message?.parent_id || payload.event?.message?.root_id ||
          payload.header?.event_type === "im.message.recalled_v1") return [];
      const event = (payload["event"] as Record<string, unknown> | undefined) ?? payload;
      const text = typeof event["text"] === "string" ? event["text"].trim() : feishuText(payload.event?.message?.content);
      const eventId = String((payload["header"] as { readonly event_id?: string } | undefined)?.event_id ?? envelope.bodyRef.digest);
      const workspaceId = String(event["workspaceId"] ?? envelope.headers["x-aicr-workspace"] ?? defaultWs);
      const repo = String(event["repositoryId"] ?? "default/repo");
      const targetId = String(event["targetId"] ?? "HEAD");

      if (/^\/?(?:aicr\s+)?cancel\b/iu.test(text)) {
        return [
          {
            sourceInstanceId: envelope.sourceInstanceId,
            sourceEventId: eventId,
            workspaceId,
            repositoryId: repo,
            targetKind: "manual",
            targetId,
            headRef: targetId,
            action: "cancel",
            operator: principal,
            payloadDigest: envelope.bodyRef.digest,
          },
        ];
      }
      if (/^\/?(?:aicr\s+)?review\b/iu.test(text)) {
        return [
          {
            sourceInstanceId: envelope.sourceInstanceId,
            sourceEventId: eventId,
            operationId: `feishu-cmd:${eventId}`,
            workspaceId,
            repositoryId: repo,
            targetKind: "manual",
            targetId,
            headRef: String(event["headRef"] ?? targetId),
            action: "rereview",
            operator: principal,
            payloadDigest: envelope.bodyRef.digest,
          },
        ];
      }
      return [];
    },
    async ack(receipt: Receipt, call): Promise<ProtocolReply> {
      const challenge = challenges.get(call);
      if (challenge !== undefined) {
        challenges.delete(call);
        return { status: 200, body: { challenge } };
      }
      return {
        status: 200,
        body: { accepted: true, provider: "feishu", receiptId: receipt.id, state: receipt.state },
      };
    },
  };

  function buildPayload(binding: FeishuBinding, report: FeishuReportData, uuid: string): Record<string, unknown> {
    const member = report.committerEmail
      ? config.directory?.find((m) => m.email.toLowerCase() === report.committerEmail!.toLowerCase())
      : undefined;
    const text = formatDeliveryNotice(renderImSummaryMessage({
      locale: report.locale ?? "zh-CN",
      repo: report.repo,
      revision: report.revision,
      findingCount: report.findings.length,
      incomplete: !!report.uncoveredNodes?.length,
      summary: report.summary,
      ...(member ? { mentions: [`<at user_id="${member.openId}"></at>`] } : {}),
    }), FEISHU_WEBHOOK_TEXT_LIMIT, report);
    return {
      msg_type: binding.channelKind === "feishu_app" ? "interactive" : "text",
      uuid,
      content: { text },
      channel_kind: binding.channelKind,
    };
  }

  const delivery: Delivery = {
    async prepare(input, call): Promise<Intent> {
      const binding = config.bindings?.get(input.target);
      if (!binding) throw createSdkError(ErrorCode.NotFound, "errors.feishu_binding_not_found");
      if (!config.resolveReport) throw createSdkError(ErrorCode.InvalidContract, "errors.feishu_report_resolver_missing");
      const report = await config.resolveReport(input.resultRef);
      const skip = !report.uncoveredNodes?.length && report.findings.length === 0 && (binding.noProblemPolicy ?? "comment") === "skip";
      const id = `fs-${randomUUID()}`;
      const body = buildPayload(binding, report, id);
      const digest = digestStructured({ target: input.target, kind: binding.channelKind, body, skip });
      prepared.set(id, { binding, report, body, skip });
      return {
        id,
        instanceId: call.scope.instanceId,
        destination: input.target,
        targetObject: input.resultRef,
        action: skip ? "skip_no_problems" : input.action,
        contentVersion: input.resultVersion,
        idempotencyKey: `${input.resultRef}:${binding.channelKind}:${digest.slice(0, 16)}`,
        credentialPurpose: "feishu.publish",
        digest,
      };
    },
    async send(intent: StoredIntent, call): Promise<Receipt> {
      const saved = prepared.get(intent.id);
      const binding = saved?.binding ?? config.bindings?.get(intent.destination);
      if (!binding) throw createSdkError(ErrorCode.NotFound, "errors.feishu_binding_not_found");
      if (saved?.skip) {
        return { id: `rcpt-fs-skip-${intent.id}`, operationId: call.operationId, state: "confirmed", at: now(), digest: intent.digest, reasonCode: "skipped_no_problems" };
      }
      const report = saved?.report ?? (await config.resolveReport!(intent.targetObject));
      const body = saved?.body ?? buildPayload(binding, report, intent.id);
      try {
        const resp = await fetchImpl(binding.endpointUrl, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "idempotency-key": intent.idempotencyKey,
            ...(binding.authHeader ? { authorization: binding.authHeader } : {}),
          },
          body: JSON.stringify(body),
          signal: call.signal,
        });
        if (resp.status >= 200 && resp.status < 300) {
          const proof = verifyFeishuResponse(resp.status, await resp.text(), binding.channelKind);
          const receipt = { id: `rcpt-fs-${intent.id}`, operationId: call.operationId, at: now(), digest: intent.digest };
          if (proof && "rejected" in proof) return { ...receipt, state: "rejected", reasonCode: proof.reasonCode };
          if (!proof || "unverified" in proof) {
            return { ...receipt, state: "unknown", reasonCode: proof?.reasonCode ?? "response_unverified" };
          }
          const externalId = proof.remoteRef;
          if (config.stateStore && externalId) {
            await config.stateStore.commit(
              {
                preconditions: [],
                mutations: [{ collection: CORRELATION_COLLECTION, op: "put", key: externalId, value: { externalObjectId: externalId, resultRef: intent.targetObject, runId: report.runId } }],
              },
              call,
            );
          }
          return { ...receipt, state: "confirmed", ...(externalId ? { remoteRef: externalId } : {}) };
        }
        return {
          id: `rcpt-fs-err-${intent.id}`,
          operationId: call.operationId,
          state: resp.status >= 400 && resp.status < 500 && resp.status !== 408 ? "rejected" : "unknown",
          at: now(),
          digest: intent.digest,
          reasonCode: `http_${resp.status}`,
        };
      } catch {
        return { id: `rcpt-fs-net-${intent.id}`, operationId: call.operationId, state: "unknown", at: now(), digest: intent.digest, reasonCode: "network_error_uncertain" };
      }
    },
  };

  const feedback: Feedback = {
    ...verifiedFeedback("feishu", (input) => {
      const payload = verified.get(input.envelope.bodyRef);
      return payload ? feishuFeedback(input, payload) : null;
    }),
    async correlate(externalObjectId, call) {
      if (!config.stateStore) return null;
      const row = await config.stateStore.read<{ readonly resultRef: string; readonly runId: string }>({ collection: CORRELATION_COLLECTION, key: externalObjectId }, call);
      return row ? { resultRef: row.value.resultRef, runId: row.value.runId } : null;
    },
    async apply(change, call): Promise<Receipt> {
      if (!config.stateStore) return { id: `fs-fb-${change.operationId}`, operationId: call.operationId, state: "confirmed", at: now(), digest: change.inputDigest };
      const ev = change.payload;
      const key = `${ev.externalObjectId}:${ev.sourceEventId}`;
      const existing = await config.stateStore.read<FeedbackEvent>({ collection: FEEDBACK_COLLECTION, key }, call);
      if (existing) return { id: `fs-fb-dup-${key}`, operationId: call.operationId, state: "confirmed", at: now(), digest: change.inputDigest, reasonCode: "deduplicated" };
      await config.stateStore.commit(
        { preconditions: [{ collection: FEEDBACK_COLLECTION, key, expectedVersion: null }], mutations: [{ collection: FEEDBACK_COLLECTION, op: "put", key, value: ev }] },
        call,
      );
      return { id: `fs-fb-${key}`, operationId: call.operationId, state: "confirmed", at: now(), digest: change.inputDigest };
    },
  };

  return { trigger, verifier, delivery, feedback };
}

export default definePlugin<FeishuPluginConfig>({
  async activate(ctx) {
    const bundle = createFeishuIntegration(ctx.config);
    ctx.provide(Port.Trigger, "feishu" as ContributionId, bundle.trigger);
    ctx.provide(Port.RequestVerifier, "feishu" as ContributionId, bundle.verifier);
    ctx.provide(Port.Output, "feishu" as ContributionId, bundle.delivery);
    ctx.provide(Port.Feedback, "feishu" as ContributionId, bundle.feedback);
  },
});

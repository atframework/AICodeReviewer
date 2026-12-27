import { randomUUID, timingSafeEqual } from "node:crypto";

import { renderImSummaryMessage } from "@aicr/plugin-output-im-render";
import {
  createSdkError,
  definePlugin,
  digestStructured,
  ErrorCode,
  Port,
  type ContributionId,
  type Receipt,
} from "@aicr/plugin-sdk";
import type { Feedback, FeedbackEvent } from "@aicr/plugin-sdk/contracts/feedback";
import type { Principal, ProtocolReply, RequestVerifier, ReviewIntent, Route, Trigger } from "@aicr/plugin-sdk/contracts/ingress";
import { formatDeliveryNotice, type Delivery, type DeliveryNotice, type Intent, type StoredIntent } from "@aicr/plugin-sdk/contracts/output";
import type { StateStore } from "@aicr/plugin-sdk/contracts/storage";
import { validateBilingualParity } from "@aicr/plugin-sdk/resources";

export const TELEGRAM_LOCALES = {
  "zh-CN": { "telegram.command.accepted": "已受理 Telegram 评审指令" },
  en: { "telegram.command.accepted": "Telegram review command accepted" },
} as const;

export interface TelegramReportData extends DeliveryNotice {
  readonly runId: string;
  readonly repo: string;
  readonly revision: string;
  readonly locale?: "zh-CN" | "en";
  readonly summary: string;
  readonly findings: readonly { readonly fingerprint: string; readonly file: string; readonly line: number; readonly title: string; readonly severity: string }[];
  readonly committerEmail?: string;
}

export interface TelegramBinding {
  readonly endpointUrl: string;
  readonly authHeader?: string;
  readonly noProblemPolicy?: "skip" | "comment";
}

export interface TelegramPluginConfig {
  readonly callbackPath?: string;
  readonly secretToken?: string;
  readonly defaultWorkspaceId?: string;
  readonly readEnvelopeBody: (bodyRefId: string) => Buffer | undefined;
  readonly stateStore?: StateStore;
  readonly bindings?: ReadonlyMap<string, TelegramBinding>;
  readonly resolveReport?: (resultRef: string) => Promise<TelegramReportData>;
  readonly directory?: readonly { readonly email: string; readonly telegramUsername: string }[];
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
}

const CORRELATION_COLLECTION = "telegram_external_correlation";
const FEEDBACK_COLLECTION = "telegram_feedback_events";
const TELEGRAM_TEXT_CHARS = 4096;

export function telegramBotOutput(chatId: string) {
  return {
    maxBodyBytes: TELEGRAM_TEXT_CHARS,
    payload(text: string, notice?: DeliveryNotice) {
      // Plain text can still turn an @username into a mention.
      const safeText = formatDeliveryNotice(text, TELEGRAM_TEXT_CHARS, notice, (value) => value.replace(/@(?=[a-z][a-z0-9_]{4,}\b)/giu, "＠"));
      return { chat_id: chatId, text: safeText, link_preview_options: { is_disabled: true } };
    },
    confirm(status: number, body: string) {
      if (status !== 200) return undefined;
      const reply = JSON.parse(body) as { readonly ok?: unknown; readonly result?: {
        readonly message_id?: unknown; readonly chat?: { readonly id?: unknown };
      } } | null;
      const messageId = reply?.result?.message_id;
      if (reply?.ok !== true || reply.result?.chat?.id !== Number(chatId) ||
          typeof messageId !== "number" || !Number.isSafeInteger(messageId) || messageId <= 0) return undefined;
      return { remoteRef: chatId + ":" + messageId };
    },
  };
}

export function verifyTelegramLocales(): { readonly ok: boolean; readonly missing: readonly string[] } {
  const res = validateBilingualParity(TELEGRAM_LOCALES["zh-CN"], TELEGRAM_LOCALES.en);
  return { ok: res.ok, missing: [...res.missingInEn, ...res.missingInZhCn] };
}

/**
 * Standalone Telegram Integration Plugin (`@aicr/plugin-integration-telegram`).
 * Supports secret-token callback auth, out-of-order `edited_message` feedback ordering,
 * and `@aicr/plugin-output-im-render` with ZERO WeCom coupling.
 */
export function createTelegramIntegration(config: TelegramPluginConfig): {
  readonly trigger: Trigger;
  readonly verifier: RequestVerifier;
  readonly delivery: Delivery;
  readonly feedback: Feedback;
} {
  const callbackPath = config.callbackPath ?? "/callbacks/im/telegram/:connection";
  const defaultWs = config.defaultWorkspaceId ?? "default";
  const fetchImpl = config.fetchImpl ?? globalThis.fetch;
  const now = config.now ?? Date.now;
  const prepared = new Map<string, { readonly binding: TelegramBinding; readonly report: TelegramReportData; readonly body: Record<string, unknown>; readonly skip: boolean }>();

  const verifier: RequestVerifier = {
    async verifyRaw({ headers }): Promise<Principal> {
      const secret = config.secretToken;
      if (secret) {
        const provided = headers["x-telegram-bot-api-secret-token"] ?? "";
        if (provided.length !== secret.length || !timingSafeEqual(Buffer.from(provided), Buffer.from(secret))) {
          throw createSdkError(ErrorCode.Denied, "errors.telegram_invalid_secret_token");
        }
      }
      return { domain: "telegram", externalId: "telegram-bot", authStrength: "signature", scopes: ["trigger:invoke"] };
    },
    async replayKey(envelope) {
      return { key: `telegram:${envelope.eventId ?? envelope.bodyRef.digest}`, expiresAt: now() + 86_400_000 };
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
          authMode: config.secretToken ? "signature" : "none",
          timeoutMs: 10_000,
        },
      ];
    },
    async normalize({ envelope, principal }): Promise<readonly ReviewIntent[]> {
      const raw = config.readEnvelopeBody(envelope.bodyRef.id);
      const payload = raw ? (JSON.parse(raw.toString("utf8")) as Record<string, unknown>) : {};
      const msg = (payload["message"] ?? payload["edited_message"] ?? payload) as Record<string, unknown>;
      const text = String(msg["text"] ?? "").trim();
      const eventId = String(payload["update_id"] ?? msg["message_id"] ?? envelope.bodyRef.digest);
      const workspaceId = String(payload["workspaceId"] ?? envelope.headers["x-aicr-workspace"] ?? defaultWs);
      const repo = String(payload["repositoryId"] ?? "default/repo");
      const targetId = String(payload["targetId"] ?? "HEAD");

      if (/^\/?(?:aicr\s+)?cancel\b/iu.test(text)) {
        return [{ sourceInstanceId: envelope.sourceInstanceId, sourceEventId: eventId, workspaceId, repositoryId: repo, targetKind: "manual", targetId, headRef: targetId, action: "cancel", operator: principal, payloadDigest: envelope.bodyRef.digest }];
      }
      if (/^\/?(?:aicr\s+)?review\b/iu.test(text)) {
        return [{ sourceInstanceId: envelope.sourceInstanceId, sourceEventId: eventId, operationId: `tg-cmd:${eventId}`, workspaceId, repositoryId: repo, targetKind: "manual", targetId, headRef: String(payload["headRef"] ?? targetId), action: "rereview", operator: principal, payloadDigest: envelope.bodyRef.digest }];
      }
      return [];
    },
    async ack(receipt: Receipt): Promise<ProtocolReply> {
      return { status: receipt.reasonCode === "deduplicated" ? 200 : 202, body: { ok: true, provider: "telegram", receiptId: receipt.id } };
    },
  };

  function buildPayload(report: TelegramReportData): Record<string, unknown> {
    const member = report.committerEmail ? config.directory?.find((m) => m.email.toLowerCase() === report.committerEmail!.toLowerCase()) : undefined;
    const text = formatDeliveryNotice(renderImSummaryMessage({
      locale: report.locale ?? "zh-CN",
      repo: report.repo,
      revision: report.revision,
      findingCount: report.findings.length,
      incomplete: !!report.uncoveredNodes?.length,
      summary: report.summary,
      ...(member ? { mentions: [`@${member.telegramUsername}`] } : {}),
    }), TELEGRAM_TEXT_CHARS, report);
    return { text, parse_mode: "Markdown", channel_kind: "telegram_bot" };
  }

  const delivery: Delivery = {
    async prepare(input, call): Promise<Intent> {
      const binding = config.bindings?.get(input.target);
      if (!binding) throw createSdkError(ErrorCode.NotFound, "errors.telegram_binding_not_found");
      const report = await config.resolveReport!(input.resultRef);
      const skip = !report.uncoveredNodes?.length && report.findings.length === 0 && (binding.noProblemPolicy ?? "comment") === "skip";
      const body = buildPayload(report);
      const digest = digestStructured({ target: input.target, body, skip });
      const id = `tg-${randomUUID()}`;
      prepared.set(id, { binding, report, body, skip });
      return {
        id,
        instanceId: call.scope.instanceId,
        destination: input.target,
        targetObject: input.resultRef,
        action: skip ? "skip_no_problems" : input.action,
        contentVersion: input.resultVersion,
        idempotencyKey: `${input.resultRef}:telegram_bot:${digest.slice(0, 16)}`,
        credentialPurpose: "telegram.publish",
        digest,
      };
    },
    async send(intent: StoredIntent, call): Promise<Receipt> {
      const saved = prepared.get(intent.id);
      const binding = saved?.binding ?? config.bindings?.get(intent.destination);
      if (!binding) throw createSdkError(ErrorCode.NotFound, "errors.telegram_binding_not_found");
      if (saved?.skip) return { id: `rcpt-tg-skip-${intent.id}`, operationId: call.operationId, state: "confirmed", at: now(), digest: intent.digest, reasonCode: "skipped_no_problems" };
      const report = saved?.report ?? (await config.resolveReport!(intent.targetObject));
      const body = saved?.body ?? buildPayload(report);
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
          let externalId = `tg-ext-${intent.id}`;
          try {
            const j = (await resp.json()) as { readonly result?: { readonly message_id?: number }; readonly id?: string | number };
            if (j.result?.message_id !== undefined) externalId = String(j.result.message_id);
            else if (j.id !== undefined) externalId = String(j.id);
          } catch {
            // ok
          }
          if (config.stateStore) {
            await config.stateStore.commit(
              { preconditions: [], mutations: [{ collection: CORRELATION_COLLECTION, op: "put", key: externalId, value: { externalObjectId: externalId, resultRef: intent.targetObject, runId: report.runId } }] },
              call,
            );
          }
          return { id: `rcpt-tg-${intent.id}`, operationId: call.operationId, state: "confirmed", at: now(), digest: intent.digest, remoteRef: externalId };
        }
        return { id: `rcpt-tg-err-${intent.id}`, operationId: call.operationId, state: resp.status >= 400 && resp.status < 500 && resp.status !== 408 ? "rejected" : "unknown", at: now(), digest: intent.digest, reasonCode: `http_${resp.status}` };
      } catch {
        return { id: `rcpt-tg-net-${intent.id}`, operationId: call.operationId, state: "unknown", at: now(), digest: intent.digest, reasonCode: "network_error_uncertain" };
      }
    },
  };

  const feedback: Feedback = {
    async normalize(envelope): Promise<FeedbackEvent> {
      return {
        sourceEventId: envelope.eventId ?? envelope.bodyRef.digest,
        externalObjectId: envelope.headers["x-aicr-external-id"] ?? "unknown",
        actor: { domain: "telegram", externalId: envelope.headers["x-aicr-actor"] ?? "user", authStrength: "signature", scopes: ["feedback:write"] },
        action: (envelope.headers["x-aicr-feedback-action"] ?? "comment") as FeedbackEvent["action"],
        ...(envelope.headers["x-aicr-feedback-text"] ? { text: envelope.headers["x-aicr-feedback-text"] } : {}),
        at: envelope.receivedAt,
      };
    },
    async correlate(externalObjectId, call) {
      if (!config.stateStore) return null;
      const row = await config.stateStore.read<{ readonly resultRef: string; readonly runId: string }>({ collection: CORRELATION_COLLECTION, key: externalObjectId }, call);
      return row ? { resultRef: row.value.resultRef, runId: row.value.runId } : null;
    },
    async apply(change, call): Promise<Receipt> {
      if (!config.stateStore) return { id: `tg-fb-${change.operationId}`, operationId: call.operationId, state: "confirmed", at: now(), digest: change.inputDigest };
      const ev = change.payload;
      // Guard against out-of-order edited_message overwriting a newer edit on the same externalObjectId!
      const latestKey = `latest:${ev.externalObjectId}`;
      const latestRow = await config.stateStore.read<{ readonly at: number }>({ collection: FEEDBACK_COLLECTION, key: latestKey }, call);
      if (latestRow && ev.at < latestRow.value.at) {
        return { id: `tg-fb-stale-${ev.sourceEventId}`, operationId: call.operationId, state: "confirmed", at: now(), digest: change.inputDigest, reasonCode: "stale_out_of_order_ignored" };
      }
      const key = `${ev.externalObjectId}:${ev.sourceEventId}`;
      const existing = await config.stateStore.read<FeedbackEvent>({ collection: FEEDBACK_COLLECTION, key }, call);
      if (existing) return { id: `tg-fb-dup-${key}`, operationId: call.operationId, state: "confirmed", at: now(), digest: change.inputDigest, reasonCode: "deduplicated" };
      await config.stateStore.commit(
        {
          preconditions: [{ collection: FEEDBACK_COLLECTION, key, expectedVersion: null }],
          mutations: [
            { collection: FEEDBACK_COLLECTION, op: "put", key, value: ev },
            { collection: FEEDBACK_COLLECTION, op: "put", key: latestKey, value: { at: ev.at, sourceEventId: ev.sourceEventId } },
          ],
        },
        call,
      );
      return { id: `tg-fb-${key}`, operationId: call.operationId, state: "confirmed", at: now(), digest: change.inputDigest };
    },
  };

  return { trigger, verifier, delivery, feedback };
}

export default definePlugin<TelegramPluginConfig>({
  async activate(ctx) {
    const bundle = createTelegramIntegration(ctx.config);
    ctx.provide(Port.Trigger, "telegram" as ContributionId, bundle.trigger);
    ctx.provide(Port.RequestVerifier, "telegram" as ContributionId, bundle.verifier);
    ctx.provide(Port.Output, "telegram" as ContributionId, bundle.delivery);
    ctx.provide(Port.Feedback, "telegram" as ContributionId, bundle.feedback);
  },
});

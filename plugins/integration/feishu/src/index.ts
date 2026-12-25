import { createHmac, randomUUID } from "node:crypto";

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
import type {
  Envelope,
  Principal,
  ProtocolReply,
  RequestVerifier,
  ReviewIntent,
  Route,
  Trigger,
} from "@aicr/plugin-sdk/contracts/ingress";
import type { Delivery, Intent, StoredIntent } from "@aicr/plugin-sdk/contracts/output";
import type { StateStore } from "@aicr/plugin-sdk/contracts/storage";
import { validateBilingualParity } from "@aicr/plugin-sdk/resources";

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

export interface FeishuReportData {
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
// Reserve space for the JSON envelope and a signature below Feishu's 20 KiB body limit.
const FEISHU_WEBHOOK_TEXT_LIMIT = 3000;

export const feishuIncomingWebhook = {
  payload(text: string) {
    return { msg_type: "text", content: {
      text: text.replaceAll("<", "＜").replaceAll(">", "＞").slice(0, FEISHU_WEBHOOK_TEXT_LIMIT).replace(/[\uD800-\uDBFF]$/u, ""),
    } };
  },
  sign(body: string, secret: string, now: number): string {
    const timestamp = String(Math.floor(now / 1000));
    const sign = createHmac("sha256", `${timestamp}\n${secret}`).digest("base64");
    return JSON.stringify({ ...(JSON.parse(body) as Record<string, unknown>), timestamp, sign });
  },
  confirm(status: number, body: string) {
    if (status !== 200) return undefined;
    const result = JSON.parse(body) as { readonly code?: unknown } | null;
    return result?.code === 0 ? {} : undefined;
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

  const verifier: RequestVerifier = {
    async verifyRaw({ bodyRef }): Promise<Principal> {
      const token = config.verificationToken;
      if (token) {
        const raw = config.readEnvelopeBody(bodyRef.id);
        const json = raw ? (JSON.parse(raw.toString("utf8")) as { readonly token?: string; readonly header?: { readonly token?: string } }) : {};
        const provided = json.header?.token ?? json.token ?? "";
        if (provided !== token) {
          throw createSdkError(ErrorCode.Denied, "errors.feishu_invalid_verification_token");
        }
      }
      return { domain: "feishu", externalId: "feishu-callback", authStrength: "signature", scopes: ["trigger:invoke"] };
    },
    async replayKey(envelope) {
      return { key: `feishu:${envelope.eventId ?? envelope.bodyRef.digest}`, expiresAt: now() + 86_400_000 };
    },
  };

  let lastChallenge: string | undefined;

  const trigger: Trigger = {
    async routes(): Promise<readonly Route[]> {
      return [
        {
          method: "POST",
          path: callbackPath,
          contentTypes: ["application/json"],
          maxBodyBytes: 2 * 1024 * 1024,
          authMode: config.verificationToken ? "signature" : "none",
          timeoutMs: 10_000,
        },
      ];
    },
    async normalize({ envelope, principal }): Promise<readonly ReviewIntent[]> {
      lastChallenge = undefined;
      const raw = config.readEnvelopeBody(envelope.bodyRef.id);
      const payload = raw ? (JSON.parse(raw.toString("utf8")) as Record<string, unknown>) : {};
      if (payload["type"] === "url_verification" && typeof payload["challenge"] === "string") {
        lastChallenge = payload["challenge"];
        return [];
      }
      const event = (payload["event"] as Record<string, unknown> | undefined) ?? payload;
      const text = String(event["text"] ?? (event["message"] as { readonly content?: string } | undefined)?.content ?? "").trim();
      const eventId = String((payload["header"] as { readonly event_id?: string } | undefined)?.event_id ?? envelope.bodyRef.digest);
      const workspaceId = String(event["workspaceId"] ?? envelope.headers["x-aicr-workspace"] ?? defaultWs);
      const repo = String(event["repositoryId"] ?? "default/repo");
      const targetId = String(event["targetId"] ?? "HEAD");

      if (/\/?(?:aicr\s+)?cancel\b/iu.test(text)) {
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
      if (/\/?(?:aicr\s+)?review\b/iu.test(text)) {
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
    async ack(receipt: Receipt): Promise<ProtocolReply> {
      if (lastChallenge) {
        const challenge = lastChallenge;
        lastChallenge = undefined;
        return { status: 200, body: { challenge } };
      }
      return {
        status: receipt.reasonCode === "deduplicated" ? 200 : 202,
        body: { accepted: true, provider: "feishu", receiptId: receipt.id, state: receipt.state },
      };
    },
  };

  function buildPayload(binding: FeishuBinding, report: FeishuReportData, uuid: string): Record<string, unknown> {
    const member = report.committerEmail
      ? config.directory?.find((m) => m.email.toLowerCase() === report.committerEmail!.toLowerCase())
      : undefined;
    const text = renderImSummaryMessage({
      locale: report.locale ?? "zh-CN",
      repo: report.repo,
      revision: report.revision,
      findingCount: report.findings.length,
      summary: report.summary,
      ...(member ? { mentions: [`<at user_id="${member.openId}"></at>`] } : {}),
    });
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
      const skip = report.findings.length === 0 && (binding.noProblemPolicy ?? "comment") === "skip";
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
          let externalId = `fs-ext-${intent.id}`;
          try {
            const j = (await resp.json()) as { readonly data?: { readonly message_id?: string }; readonly id?: string };
            if (j.data?.message_id) externalId = j.data.message_id;
            else if (j.id) externalId = j.id;
          } catch {
            // ok
          }
          if (config.stateStore) {
            await config.stateStore.commit(
              {
                preconditions: [],
                mutations: [{ collection: CORRELATION_COLLECTION, op: "put", key: externalId, value: { externalObjectId: externalId, resultRef: intent.targetObject, runId: report.runId } }],
              },
              call,
            );
          }
          return { id: `rcpt-fs-${intent.id}`, operationId: call.operationId, state: "confirmed", at: now(), digest: intent.digest, remoteRef: externalId };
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
    async normalize(envelope: Envelope): Promise<FeedbackEvent> {
      return {
        sourceEventId: envelope.eventId ?? envelope.bodyRef.digest,
        externalObjectId: envelope.headers["x-aicr-external-id"] ?? "unknown",
        actor: { domain: "feishu", externalId: envelope.headers["x-aicr-actor"] ?? "user", authStrength: "signature", scopes: ["feedback:write"] },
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

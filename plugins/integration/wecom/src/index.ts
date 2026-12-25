import { createHash, randomUUID } from "node:crypto";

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
  Subscription,
  Trigger,
} from "@aicr/plugin-sdk/contracts/ingress";
import type { Delivery, Intent, StoredIntent } from "@aicr/plugin-sdk/contracts/output";
import type { StateStore } from "@aicr/plugin-sdk/contracts/storage";
import { validateBilingualParity } from "@aicr/plugin-sdk/resources";

export type WeComChannelKind = "wecom_webhook" | "wecom_app";

export const WECOM_LOCALES = {
  "zh-CN": {
    "wecom.command.accepted": "已受理企业微信评审指令",
    "wecom.reminder.prefix": "手机提醒",
  },
  en: {
    "wecom.command.accepted": "WeCom review command accepted",
    "wecom.reminder.prefix": "Mobile reminder",
  },
} as const;

export interface WeComReportData {
  readonly runId: string;
  readonly repo: string;
  readonly revision: string;
  readonly locale?: "zh-CN" | "en";
  readonly summary: string;
  readonly findings: readonly { readonly fingerprint: string; readonly file: string; readonly line: number; readonly title: string; readonly severity: string }[];
  readonly committerEmail?: string;
}

export interface WeComMemberEntry {
  readonly email: string;
  readonly wecomUserId: string;
  readonly departments?: readonly string[];
  readonly tags?: readonly string[];
}

export interface WeComBinding {
  readonly channelKind: WeComChannelKind;
  readonly endpointUrl: string;
  readonly authHeader?: string;
  readonly sendMobileReminder?: boolean;
  readonly noProblemPolicy?: "skip" | "comment";
}

export interface WeComPluginConfig {
  readonly callbackPath?: string;
  readonly callbackToken?: string;
  readonly defaultWorkspaceId?: string;
  readonly readEnvelopeBody: (bodyRefId: string) => Buffer | undefined;
  readonly stateStore?: StateStore;
  readonly bindings?: ReadonlyMap<string, WeComBinding>;
  readonly resolveReport?: (resultRef: string) => Promise<WeComReportData>;
  readonly directory?: readonly WeComMemberEntry[];
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
}

const CORRELATION_COLLECTION = "wecom_external_correlation";
const FEEDBACK_COLLECTION = "wecom_feedback_events";
const WECOM_WEBHOOK_TEXT_BYTES = 2048;

export const wecomIncomingWebhook = {
  payload(text: string) {
    const bytes = Buffer.from(text, "utf8");
    // A streaming decode discards a partial final UTF-8 character at the limit.
    const content = new TextDecoder().decode(bytes.subarray(0, WECOM_WEBHOOK_TEXT_BYTES), { stream: true });
    return { msgtype: "text", text: { content } };
  },
  confirm(status: number, body: string) {
    if (status !== 200) return undefined;
    const result = JSON.parse(body) as { readonly errcode?: unknown } | null;
    return result?.errcode === 0 ? {} : undefined;
  },
} as const;

export function verifyWeComLocales(): { readonly ok: boolean; readonly missing: readonly string[] } {
  const res = validateBilingualParity(WECOM_LOCALES["zh-CN"], WECOM_LOCALES.en);
  return { ok: res.ok, missing: [...res.missingInEn, ...res.missingInZhCn] };
}

export function createWeComIntegration(config: WeComPluginConfig): {
  readonly trigger: Trigger;
  readonly verifier: RequestVerifier;
  readonly subscription: Subscription;
  readonly delivery: Delivery;
  readonly feedback: Feedback;
  pushLongConnectionFrame(envelope: Envelope): void;
} {
  const callbackPath = config.callbackPath ?? "/callbacks/im/wecom/:connection";
  const defaultWs = config.defaultWorkspaceId ?? "default";
  const fetchImpl = config.fetchImpl ?? globalThis.fetch;
  const now = config.now ?? Date.now;
  const prepared = new Map<string, { readonly binding: WeComBinding; readonly report: WeComReportData; readonly body: Record<string, unknown>; readonly skip: boolean }>();
  const wsQueue: Envelope[] = [];
  let wsWaiter: (() => void) | undefined;
  let wsClosed = false;
  let ackOffset = 0;

  const verifier: RequestVerifier = {
    async verifyRaw({ headers }): Promise<Principal> {
      const token = config.callbackToken;
      if (!token) {
        return { domain: "wecom", externalId: "wecom-callback", authStrength: "signature", scopes: ["trigger:invoke"] };
      }
      const query = new URLSearchParams(headers["x-aicr-query"] ?? "");
      const msgSig = query.get("msg_signature") ?? headers["x-wecom-signature"] ?? "";
      const timestamp = query.get("timestamp") ?? "";
      const nonce = query.get("nonce") ?? "";
      const echostr = query.get("echostr") ?? "";
      const expected = createHash("sha1").update([token, timestamp, nonce, echostr].sort().join("")).digest("hex");
      if (msgSig !== expected) {
        throw createSdkError(ErrorCode.Denied, "errors.wecom_invalid_signature");
      }
      return { domain: "wecom", externalId: "wecom-callback", authStrength: "signature", scopes: ["trigger:invoke"] };
    },
    async replayKey(envelope) {
      return { key: `wecom:${envelope.eventId ?? envelope.bodyRef.digest}`, expiresAt: now() + 86_400_000 };
    },
  };

  const trigger: Trigger = {
    async routes(): Promise<readonly Route[]> {
      const authMode = config.callbackToken ? "signature" : "none";
      return [
        { method: "GET", path: callbackPath, contentTypes: ["*/*"], maxBodyBytes: 64 * 1024, authMode, timeoutMs: 5_000 },
        { method: "POST", path: callbackPath, contentTypes: ["application/json", "application/xml", "text/xml"], maxBodyBytes: 2 * 1024 * 1024, authMode, timeoutMs: 10_000 },
      ];
    },
    async normalize({ envelope, principal }): Promise<readonly ReviewIntent[]> {
      if (envelope.method === "GET") return [];
      const raw = config.readEnvelopeBody(envelope.bodyRef.id);
      if (!raw || raw.byteLength === 0) return [];
      let payload: Record<string, unknown>;
      try {
        payload = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
      } catch {
        return [];
      }
      const text = String(payload["text"] ?? payload["content"] ?? "").trim();
      const eventId = String(payload["msgid"] ?? payload["eventId"] ?? envelope.bodyRef.digest);
      const workspaceId = String(payload["workspaceId"] ?? envelope.headers["x-aicr-workspace"] ?? defaultWs);
      const repo = String(payload["repositoryId"] ?? "default/repo");
      const targetId = String(payload["targetId"] ?? "HEAD");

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
            operationId: `wecom-cmd:${eventId}`,
            workspaceId,
            repositoryId: repo,
            targetKind: "manual",
            targetId,
            headRef: String(payload["headRef"] ?? targetId),
            action: "rereview",
            operator: principal,
            payloadDigest: envelope.bodyRef.digest,
          },
        ];
      }
      return [];
    },
    async ack(receipt: Receipt): Promise<ProtocolReply> {
      return {
        status: receipt.reasonCode === "deduplicated" ? 200 : 202,
        body: { accepted: true, provider: "wecom", receiptId: receipt.id, state: receipt.state },
      };
    },
  };

  const subscription: Subscription = {
    async *open(_input, call): AsyncIterable<Envelope> {
      wsClosed = false;
      while (!wsClosed && !call.signal.aborted) {
        if (wsQueue.length > 0) {
          yield wsQueue.shift()!;
        } else {
          await new Promise<void>((resolveWait) => {
            wsWaiter = resolveWait;
            call.signal.addEventListener("abort", () => resolveWait(), { once: true });
          });
        }
      }
    },
    async ack() {
      ackOffset += 1;
      return { offset: String(ackOffset) };
    },
    async close(reason, call): Promise<Receipt> {
      wsClosed = true;
      wsWaiter?.();
      return { id: `wecom-ws-close-${now()}`, operationId: call.operationId, state: "confirmed", at: now(), digest: digestStructured({ reason }) };
    },
  };

  function buildPayload(binding: WeComBinding, report: WeComReportData): Record<string, unknown> {
    const member = report.committerEmail
      ? config.directory?.find((m) => m.email.toLowerCase() === report.committerEmail!.toLowerCase())
      : undefined;
    const text = renderImSummaryMessage({
      locale: report.locale ?? "zh-CN",
      repo: report.repo,
      revision: report.revision,
      findingCount: report.findings.length,
      summary: report.summary,
      ...(member ? { mentions: [`@${member.wecomUserId}`] } : {}),
    });
    return {
      msgtype: "markdown",
      markdown: { content: text },
      channel_kind: binding.channelKind,
      ...(binding.sendMobileReminder && member ? { mobile_reminder_userid: member.wecomUserId } : {}),
    };
  }

  const delivery: Delivery = {
    async prepare(input, call): Promise<Intent> {
      const binding = config.bindings?.get(input.target);
      if (!binding) throw createSdkError(ErrorCode.NotFound, "errors.wecom_binding_not_found");
      if (!config.resolveReport) throw createSdkError(ErrorCode.InvalidContract, "errors.wecom_report_resolver_missing");
      const report = await config.resolveReport(input.resultRef);
      const skip = report.findings.length === 0 && (binding.noProblemPolicy ?? "comment") === "skip";
      const body = buildPayload(binding, report);
      const digest = digestStructured({ target: input.target, kind: binding.channelKind, body, skip });
      const id = `wc-${randomUUID()}`;
      prepared.set(id, { binding, report, body, skip });
      return {
        id,
        instanceId: call.scope.instanceId,
        destination: input.target,
        targetObject: input.resultRef,
        action: skip ? "skip_no_problems" : input.action,
        contentVersion: input.resultVersion,
        idempotencyKey: `${input.resultRef}:${binding.channelKind}:${digest.slice(0, 16)}`,
        credentialPurpose: "wecom.publish",
        digest,
      };
    },
    async send(intent: StoredIntent, call): Promise<Receipt> {
      const saved = prepared.get(intent.id);
      const binding = saved?.binding ?? config.bindings?.get(intent.destination);
      if (!binding) throw createSdkError(ErrorCode.NotFound, "errors.wecom_binding_not_found");
      if (saved?.skip) {
        return { id: `rcpt-wc-skip-${intent.id}`, operationId: call.operationId, state: "confirmed", at: now(), digest: intent.digest, reasonCode: "skipped_no_problems" };
      }
      const report = saved?.report ?? (await config.resolveReport!(intent.targetObject));
      const body = saved?.body ?? buildPayload(binding, report);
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
          let externalId = `wc-ext-${intent.id}`;
          try {
            const j = (await resp.json()) as { readonly msgid?: string; readonly id?: string };
            if (j.msgid) externalId = j.msgid;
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
          return { id: `rcpt-wc-${intent.id}`, operationId: call.operationId, state: "confirmed", at: now(), digest: intent.digest, remoteRef: externalId };
        }
        return {
          id: `rcpt-wc-err-${intent.id}`,
          operationId: call.operationId,
          state: resp.status >= 400 && resp.status < 500 && resp.status !== 408 ? "rejected" : "unknown",
          at: now(),
          digest: intent.digest,
          reasonCode: `http_${resp.status}`,
        };
      } catch {
        return { id: `rcpt-wc-net-${intent.id}`, operationId: call.operationId, state: "unknown", at: now(), digest: intent.digest, reasonCode: "network_error_uncertain" };
      }
    },
  };

  const feedback: Feedback = {
    async normalize(envelope): Promise<FeedbackEvent> {
      return {
        sourceEventId: envelope.eventId ?? envelope.bodyRef.digest,
        externalObjectId: envelope.headers["x-aicr-external-id"] ?? "unknown",
        actor: { domain: "wecom", externalId: envelope.headers["x-aicr-actor"] ?? "user", authStrength: "signature", scopes: ["feedback:write"] },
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
      if (!config.stateStore) return { id: `wc-fb-${change.operationId}`, operationId: call.operationId, state: "confirmed", at: now(), digest: change.inputDigest };
      const ev = change.payload;
      const key = `${ev.externalObjectId}:${ev.sourceEventId}`;
      const existing = await config.stateStore.read<FeedbackEvent>({ collection: FEEDBACK_COLLECTION, key }, call);
      if (existing) return { id: `wc-fb-dup-${key}`, operationId: call.operationId, state: "confirmed", at: now(), digest: change.inputDigest, reasonCode: "deduplicated" };
      await config.stateStore.commit(
        { preconditions: [{ collection: FEEDBACK_COLLECTION, key, expectedVersion: null }], mutations: [{ collection: FEEDBACK_COLLECTION, op: "put", key, value: ev }] },
        call,
      );
      return { id: `wc-fb-${key}`, operationId: call.operationId, state: "confirmed", at: now(), digest: change.inputDigest };
    },
  };

  return {
    trigger,
    verifier,
    subscription,
    delivery,
    feedback,
    pushLongConnectionFrame(envelope: Envelope): void {
      wsQueue.push(envelope);
      wsWaiter?.();
      wsWaiter = undefined;
    },
  };
}

export default definePlugin<WeComPluginConfig>({
  async activate(ctx) {
    const bundle = createWeComIntegration(ctx.config);
    ctx.provide(Port.Trigger, "wecom" as ContributionId, bundle.trigger);
    ctx.provide(Port.RequestVerifier, "wecom" as ContributionId, bundle.verifier);
    ctx.provide(Port.Subscription, "wecom-ws" as ContributionId, bundle.subscription);
    ctx.provide(Port.Output, "wecom" as ContributionId, bundle.delivery);
    ctx.provide(Port.Feedback, "wecom" as ContributionId, bundle.feedback);
  },
});

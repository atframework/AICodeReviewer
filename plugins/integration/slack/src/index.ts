import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";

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
import { formatDeliveryNotice, type Delivery, type DeliveryNotice, type Intent, type StoredIntent } from "@aicr/plugin-sdk/contracts/output";
import type { StateStore } from "@aicr/plugin-sdk/contracts/storage";
import { validateBilingualParity } from "@aicr/plugin-sdk/resources";

export const SLACK_LOCALES = {
  "zh-CN": { "slack.command.accepted": "已受理 Slack 评审指令" },
  en: { "slack.command.accepted": "Slack review command accepted" },
} as const;

export interface SlackReportData extends DeliveryNotice {
  readonly runId: string;
  readonly repo: string;
  readonly revision: string;
  readonly locale?: "zh-CN" | "en";
  readonly summary: string;
  readonly findings: readonly { readonly fingerprint: string; readonly file: string; readonly line: number; readonly title: string; readonly severity: string }[];
  readonly committerEmail?: string;
}

export interface SlackBinding {
  readonly endpointUrl: string;
  readonly authHeader?: string;
  readonly noProblemPolicy?: "skip" | "comment";
}

export interface SlackPluginConfig {
  readonly callbackPath?: string;
  readonly signingSecret?: string;
  readonly defaultWorkspaceId?: string;
  readonly readEnvelopeBody: (bodyRefId: string) => Buffer | undefined;
  readonly stateStore?: StateStore;
  readonly bindings?: ReadonlyMap<string, SlackBinding>;
  readonly resolveReport?: (resultRef: string) => Promise<SlackReportData>;
  readonly directory?: readonly { readonly email: string; readonly slackUserId: string }[];
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
}

const CORRELATION_COLLECTION = "slack_external_correlation";
const FEEDBACK_COLLECTION = "slack_feedback_events";
const SLACK_WEBHOOK_TEXT_LIMIT = 4000;

export const slackIncomingWebhook = {
  maxBodyBytes: SLACK_WEBHOOK_TEXT_LIMIT,
  payload(text: string, notice?: DeliveryNotice) {
    const safe = formatDeliveryNotice(text, SLACK_WEBHOOK_TEXT_LIMIT, notice,
      (value) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;"));
    return { text: safe,
      mrkdwn: false, unfurl_links: false, unfurl_media: false };
  },
  confirm(status: number, body: string) {
    return status === 200 && body.trim() === "ok" ? {} : undefined;
  },
} as const;

export function verifySlackLocales(): { readonly ok: boolean; readonly missing: readonly string[] } {
  const res = validateBilingualParity(SLACK_LOCALES["zh-CN"], SLACK_LOCALES.en);
  return { ok: res.ok, missing: [...res.missingInEn, ...res.missingInZhCn] };
}

/**
 * Standalone Slack Integration Plugin (`@aicr/plugin-integration-slack`).
 * Renders summaries via `@aicr/plugin-output-im-render` with ZERO dependency on WeCom.
 */
export function createSlackIntegration(config: SlackPluginConfig): {
  readonly trigger: Trigger;
  readonly verifier: RequestVerifier;
  readonly subscription: Subscription;
  readonly delivery: Delivery;
  readonly feedback: Feedback;
  pushSocketEnvelope(envelope: Envelope): void;
} {
  const callbackPath = config.callbackPath ?? "/callbacks/im/slack/:connection";
  const defaultWs = config.defaultWorkspaceId ?? "default";
  const fetchImpl = config.fetchImpl ?? globalThis.fetch;
  const now = config.now ?? Date.now;
  const prepared = new Map<string, { readonly binding: SlackBinding; readonly report: SlackReportData; readonly body: Record<string, unknown>; readonly skip: boolean }>();
  const socketQueue: Envelope[] = [];
  let waiter: (() => void) | undefined;
  let closed = false;
  let offset = 0;
  let lastChallenge: string | undefined;

  const verifier: RequestVerifier = {
    async verifyRaw({ bodyRef, headers }): Promise<Principal> {
      const secret = config.signingSecret;
      if (secret) {
        const ts = headers["x-slack-request-timestamp"] ?? "";
        const sig = headers["x-slack-signature"] ?? "";
        const raw = config.readEnvelopeBody(bodyRef.id) ?? Buffer.alloc(0);
        const expected = `v0=${createHmac("sha256", secret).update(`v0:${ts}:${raw.toString("utf8")}`).digest("hex")}`;
        if (sig.length !== expected.length || !timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) {
          throw createSdkError(ErrorCode.Denied, "errors.slack_invalid_signature");
        }
      }
      return { domain: "slack", externalId: "slack-callback", authStrength: "signature", scopes: ["trigger:invoke"] };
    },
    async replayKey(envelope) {
      return { key: `slack:${envelope.eventId ?? envelope.bodyRef.digest}`, expiresAt: now() + 86_400_000 };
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
          authMode: config.signingSecret ? "signature" : "none",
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
      const ev = (payload["event"] as Record<string, unknown> | undefined) ?? payload;
      const text = String(ev["text"] ?? "").trim();
      const eventId = String(payload["event_id"] ?? envelope.bodyRef.digest);
      const workspaceId = String(ev["workspaceId"] ?? envelope.headers["x-aicr-workspace"] ?? defaultWs);
      const repo = String(ev["repositoryId"] ?? "default/repo");
      const targetId = String(ev["targetId"] ?? "HEAD");

      if (/\bcancel\b/iu.test(text)) {
        return [{ sourceInstanceId: envelope.sourceInstanceId, sourceEventId: eventId, workspaceId, repositoryId: repo, targetKind: "manual", targetId, headRef: targetId, action: "cancel", operator: principal, payloadDigest: envelope.bodyRef.digest }];
      }
      if (/\breview\b/iu.test(text)) {
        return [{
          sourceInstanceId: envelope.sourceInstanceId,
          sourceEventId: eventId,
          operationId: `slack-cmd:${eventId}`,
          workspaceId,
          repositoryId: repo,
          targetKind: "manual",
          targetId,
          ...(typeof ev["baseRef"] === "string" ? { baseRef: ev["baseRef"] } : {}),
          headRef: String(ev["headRef"] ?? targetId),
          action: "rereview",
          operator: principal,
          payloadDigest: envelope.bodyRef.digest,
        }];
      }
      return [];
    },
    async ack(receipt: Receipt): Promise<ProtocolReply> {
      if (lastChallenge) {
        const challenge = lastChallenge;
        lastChallenge = undefined;
        return { status: 200, body: { challenge } };
      }
      return { status: receipt.reasonCode === "deduplicated" ? 200 : 202, body: { ok: true, provider: "slack", receiptId: receipt.id } };
    },
  };

  const subscription: Subscription = {
    async *open(_input, call): AsyncIterable<Envelope> {
      closed = false;
      while (!closed && !call.signal.aborted) {
        if (socketQueue.length > 0) yield socketQueue.shift()!;
        else {
          await new Promise<void>((r) => {
            waiter = r;
            call.signal.addEventListener("abort", () => r(), { once: true });
          });
        }
      }
    },
    async ack() {
      offset += 1;
      return { offset: String(offset) };
    },
    async close(reason, call) {
      closed = true;
      waiter?.();
      return { id: `slack-ws-close-${now()}`, operationId: call.operationId, state: "confirmed", at: now(), digest: digestStructured({ reason }) };
    },
  };

  function buildPayload(report: SlackReportData): Record<string, unknown> {
    const member = report.committerEmail ? config.directory?.find((m) => m.email.toLowerCase() === report.committerEmail!.toLowerCase()) : undefined;
    const text = formatDeliveryNotice(renderImSummaryMessage({
      locale: report.locale ?? "zh-CN",
      repo: report.repo,
      revision: report.revision,
      findingCount: report.findings.length,
      incomplete: !!report.uncoveredNodes?.length,
      summary: report.summary,
      ...(member ? { mentions: [`<@${member.slackUserId}>`] } : {}),
    }), SLACK_WEBHOOK_TEXT_LIMIT, report);
    return { text, channel_kind: "slack_app" };
  }

  const delivery: Delivery = {
    async prepare(input, call): Promise<Intent> {
      const binding = config.bindings?.get(input.target);
      if (!binding) throw createSdkError(ErrorCode.NotFound, "errors.slack_binding_not_found");
      const report = await config.resolveReport!(input.resultRef);
      const skip = !report.uncoveredNodes?.length && report.findings.length === 0 && (binding.noProblemPolicy ?? "comment") === "skip";
      const body = buildPayload(report);
      const digest = digestStructured({ target: input.target, body, skip });
      const id = `slk-${randomUUID()}`;
      prepared.set(id, { binding, report, body, skip });
      return {
        id,
        instanceId: call.scope.instanceId,
        destination: input.target,
        targetObject: input.resultRef,
        action: skip ? "skip_no_problems" : input.action,
        contentVersion: input.resultVersion,
        idempotencyKey: `${input.resultRef}:slack_app:${digest.slice(0, 16)}`,
        credentialPurpose: "slack.publish",
        digest,
      };
    },
    async send(intent: StoredIntent, call): Promise<Receipt> {
      const saved = prepared.get(intent.id);
      const binding = saved?.binding ?? config.bindings?.get(intent.destination);
      if (!binding) throw createSdkError(ErrorCode.NotFound, "errors.slack_binding_not_found");
      if (saved?.skip) return { id: `rcpt-slk-skip-${intent.id}`, operationId: call.operationId, state: "confirmed", at: now(), digest: intent.digest, reasonCode: "skipped_no_problems" };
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
          let externalId = `slk-ext-${intent.id}`;
          try {
            const j = (await resp.json()) as { readonly ts?: string; readonly id?: string };
            if (j.ts) externalId = j.ts;
            else if (j.id) externalId = j.id;
          } catch {
            // ok
          }
          if (config.stateStore) {
            await config.stateStore.commit(
              { preconditions: [], mutations: [{ collection: CORRELATION_COLLECTION, op: "put", key: externalId, value: { externalObjectId: externalId, resultRef: intent.targetObject, runId: report.runId } }] },
              call,
            );
          }
          return { id: `rcpt-slk-${intent.id}`, operationId: call.operationId, state: "confirmed", at: now(), digest: intent.digest, remoteRef: externalId };
        }
        return { id: `rcpt-slk-err-${intent.id}`, operationId: call.operationId, state: resp.status >= 400 && resp.status < 500 && resp.status !== 408 ? "rejected" : "unknown", at: now(), digest: intent.digest, reasonCode: `http_${resp.status}` };
      } catch {
        return { id: `rcpt-slk-net-${intent.id}`, operationId: call.operationId, state: "unknown", at: now(), digest: intent.digest, reasonCode: "network_error_uncertain" };
      }
    },
  };

  const feedback: Feedback = {
    async normalize(envelope): Promise<FeedbackEvent> {
      return {
        sourceEventId: envelope.eventId ?? envelope.bodyRef.digest,
        externalObjectId: envelope.headers["x-aicr-external-id"] ?? "unknown",
        actor: { domain: "slack", externalId: envelope.headers["x-aicr-actor"] ?? "user", authStrength: "signature", scopes: ["feedback:write"] },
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
      if (!config.stateStore) return { id: `slk-fb-${change.operationId}`, operationId: call.operationId, state: "confirmed", at: now(), digest: change.inputDigest };
      const ev = change.payload;
      const key = `${ev.externalObjectId}:${ev.sourceEventId}`;
      const existing = await config.stateStore.read<FeedbackEvent>({ collection: FEEDBACK_COLLECTION, key }, call);
      if (existing) return { id: `slk-fb-dup-${key}`, operationId: call.operationId, state: "confirmed", at: now(), digest: change.inputDigest, reasonCode: "deduplicated" };
      await config.stateStore.commit(
        { preconditions: [{ collection: FEEDBACK_COLLECTION, key, expectedVersion: null }], mutations: [{ collection: FEEDBACK_COLLECTION, op: "put", key, value: ev }] },
        call,
      );
      return { id: `slk-fb-${key}`, operationId: call.operationId, state: "confirmed", at: now(), digest: change.inputDigest };
    },
  };

  return {
    trigger,
    verifier,
    subscription,
    delivery,
    feedback,
    pushSocketEnvelope(envelope: Envelope): void {
      socketQueue.push(envelope);
      waiter?.();
      waiter = undefined;
    },
  };
}

export default definePlugin<SlackPluginConfig>({
  async activate(ctx) {
    const bundle = createSlackIntegration(ctx.config);
    ctx.provide(Port.Trigger, "slack" as ContributionId, bundle.trigger);
    ctx.provide(Port.RequestVerifier, "slack" as ContributionId, bundle.verifier);
    ctx.provide(Port.Subscription, "slack-socket" as ContributionId, bundle.subscription);
    ctx.provide(Port.Output, "slack" as ContributionId, bundle.delivery);
    ctx.provide(Port.Feedback, "slack" as ContributionId, bundle.feedback);
  },
});

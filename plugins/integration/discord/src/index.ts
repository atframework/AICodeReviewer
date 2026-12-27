import { randomUUID } from "node:crypto";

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
import type { ProtocolReply, ReviewIntent, Route, Trigger } from "@aicr/plugin-sdk/contracts/ingress";
import { formatDeliveryNotice, type Delivery, type DeliveryNotice, type Intent, type StoredIntent } from "@aicr/plugin-sdk/contracts/output";
import type { StateStore } from "@aicr/plugin-sdk/contracts/storage";
import { validateBilingualParity } from "@aicr/plugin-sdk/resources";

export const DISCORD_LOCALES = {
  "zh-CN": { "discord.command.accepted": "已受理 Discord 评审指令" },
  en: { "discord.command.accepted": "Discord review command accepted" },
} as const;

export interface DiscordReportData extends DeliveryNotice {
  readonly runId: string;
  readonly repo: string;
  readonly revision: string;
  readonly locale?: "zh-CN" | "en";
  readonly summary: string;
  readonly findings: readonly { readonly fingerprint: string; readonly file: string; readonly line: number; readonly title: string; readonly severity: string }[];
  readonly committerEmail?: string;
}

export interface DiscordBinding {
  readonly endpointUrl: string;
  readonly authHeader?: string;
  readonly noProblemPolicy?: "skip" | "comment";
}

export interface DiscordPluginConfig {
  readonly callbackPath?: string;
  readonly defaultWorkspaceId?: string;
  readonly readEnvelopeBody: (bodyRefId: string) => Buffer | undefined;
  readonly stateStore?: StateStore;
  readonly bindings?: ReadonlyMap<string, DiscordBinding>;
  readonly resolveReport?: (resultRef: string) => Promise<DiscordReportData>;
  readonly directory?: readonly { readonly email: string; readonly discordUserId: string }[];
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
}

const CORRELATION_COLLECTION = "discord_external_correlation";
const FEEDBACK_COLLECTION = "discord_feedback_events";
const DISCORD_WEBHOOK_TEXT_LIMIT = 2000;
const DISCORD_SUPPRESS_EMBEDS = 1 << 2;

export const discordIncomingWebhook = {
  maxBodyBytes: DISCORD_WEBHOOK_TEXT_LIMIT,
  payload(text: string, notice?: DeliveryNotice) {
    return { content: formatDeliveryNotice(text, DISCORD_WEBHOOK_TEXT_LIMIT, notice),
      allowed_mentions: { parse: [] }, flags: DISCORD_SUPPRESS_EMBEDS };
  },
  confirm(status: number, body: string) {
    if (status !== 200) return undefined;
    try {
      const result = JSON.parse(body) as { readonly id?: unknown } | null;
      return typeof result?.id === "string" && /^[1-9][0-9]{0,19}$/u.test(result.id) ? { remoteRef: result.id } : undefined;
    } catch {
      return undefined;
    }
  },
} as const;

export function verifyDiscordLocales(): { readonly ok: boolean; readonly missing: readonly string[] } {
  const res = validateBilingualParity(DISCORD_LOCALES["zh-CN"], DISCORD_LOCALES.en);
  return { ok: res.ok, missing: [...res.missingInEn, ...res.missingInZhCn] };
}

/**
 * Standalone Discord Integration Plugin (`@aicr/plugin-integration-discord`).
 * Uses `@aicr/plugin-output-im-render` directly — ZERO WeCom coupling.
 */
export function createDiscordIntegration(config: DiscordPluginConfig): {
  readonly trigger: Trigger;
  readonly delivery: Delivery;
  readonly feedback: Feedback;
} {
  const callbackPath = config.callbackPath ?? "/callbacks/im/discord/:connection";
  const defaultWs = config.defaultWorkspaceId ?? "default";
  const fetchImpl = config.fetchImpl ?? globalThis.fetch;
  const now = config.now ?? Date.now;
  const prepared = new Map<string, { readonly binding: DiscordBinding; readonly report: DiscordReportData; readonly body: Record<string, unknown>; readonly skip: boolean }>();
  let isPing = false;

  const trigger: Trigger = {
    async routes(): Promise<readonly Route[]> {
      return [{ method: "POST", path: callbackPath, contentTypes: ["application/json"], maxBodyBytes: 2 * 1024 * 1024, authMode: "none", timeoutMs: 10_000 }];
    },
    async normalize({ envelope, principal }): Promise<readonly ReviewIntent[]> {
      isPing = false;
      const raw = config.readEnvelopeBody(envelope.bodyRef.id);
      const payload = raw ? (JSON.parse(raw.toString("utf8")) as Record<string, unknown>) : {};
      if (payload["type"] === 1) {
        isPing = true;
        return [];
      }
      const text = String(payload["content"] ?? (payload["data"] as { readonly name?: string } | undefined)?.name ?? "").trim();
      const eventId = String(payload["id"] ?? envelope.bodyRef.digest);
      const workspaceId = String(payload["workspaceId"] ?? envelope.headers["x-aicr-workspace"] ?? defaultWs);
      const repo = String(payload["repositoryId"] ?? "default/repo");
      const targetId = String(payload["targetId"] ?? "HEAD");

      if (/\bcancel\b/iu.test(text)) {
        return [{ sourceInstanceId: envelope.sourceInstanceId, sourceEventId: eventId, workspaceId, repositoryId: repo, targetKind: "manual", targetId, headRef: targetId, action: "cancel", operator: principal, payloadDigest: envelope.bodyRef.digest }];
      }
      if (/\breview\b/iu.test(text)) {
        return [{ sourceInstanceId: envelope.sourceInstanceId, sourceEventId: eventId, operationId: `discord-cmd:${eventId}`, workspaceId, repositoryId: repo, targetKind: "manual", targetId, headRef: String(payload["headRef"] ?? targetId), action: "rereview", operator: principal, payloadDigest: envelope.bodyRef.digest }];
      }
      return [];
    },
    async ack(receipt: Receipt): Promise<ProtocolReply> {
      if (isPing) {
        isPing = false;
        return { status: 200, body: { type: 1 } };
      }
      return { status: receipt.reasonCode === "deduplicated" ? 200 : 202, body: { accepted: true, provider: "discord", receiptId: receipt.id } };
    },
  };

  function buildPayload(report: DiscordReportData): Record<string, unknown> {
    const member = report.committerEmail ? config.directory?.find((m) => m.email.toLowerCase() === report.committerEmail!.toLowerCase()) : undefined;
    const text = formatDeliveryNotice(renderImSummaryMessage({
      locale: report.locale ?? "zh-CN",
      repo: report.repo,
      revision: report.revision,
      findingCount: report.findings.length,
      incomplete: !!report.uncoveredNodes?.length,
      summary: report.summary,
      ...(member ? { mentions: [`<@${member.discordUserId}>`] } : {}),
    }), DISCORD_WEBHOOK_TEXT_LIMIT, report);
    return { content: text, channel_kind: "discord_bot" };
  }

  const delivery: Delivery = {
    async prepare(input, call): Promise<Intent> {
      const binding = config.bindings?.get(input.target);
      if (!binding) throw createSdkError(ErrorCode.NotFound, "errors.discord_binding_not_found");
      const report = await config.resolveReport!(input.resultRef);
      const skip = !report.uncoveredNodes?.length && report.findings.length === 0 && (binding.noProblemPolicy ?? "comment") === "skip";
      const body = buildPayload(report);
      const digest = digestStructured({ target: input.target, body, skip });
      const id = `dsc-${randomUUID()}`;
      prepared.set(id, { binding, report, body, skip });
      return {
        id,
        instanceId: call.scope.instanceId,
        destination: input.target,
        targetObject: input.resultRef,
        action: skip ? "skip_no_problems" : input.action,
        contentVersion: input.resultVersion,
        idempotencyKey: `${input.resultRef}:discord_bot:${digest.slice(0, 16)}`,
        credentialPurpose: "discord.publish",
        digest,
      };
    },
    async send(intent: StoredIntent, call): Promise<Receipt> {
      const saved = prepared.get(intent.id);
      const binding = saved?.binding ?? config.bindings?.get(intent.destination);
      if (!binding) throw createSdkError(ErrorCode.NotFound, "errors.discord_binding_not_found");
      if (saved?.skip) return { id: `rcpt-dsc-skip-${intent.id}`, operationId: call.operationId, state: "confirmed", at: now(), digest: intent.digest, reasonCode: "skipped_no_problems" };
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
          let externalId = `dsc-ext-${intent.id}`;
          try {
            const j = (await resp.json()) as { readonly id?: string };
            if (j.id) externalId = j.id;
          } catch {
            // ok
          }
          if (config.stateStore) {
            await config.stateStore.commit(
              { preconditions: [], mutations: [{ collection: CORRELATION_COLLECTION, op: "put", key: externalId, value: { externalObjectId: externalId, resultRef: intent.targetObject, runId: report.runId } }] },
              call,
            );
          }
          return { id: `rcpt-dsc-${intent.id}`, operationId: call.operationId, state: "confirmed", at: now(), digest: intent.digest, remoteRef: externalId };
        }
        return { id: `rcpt-dsc-err-${intent.id}`, operationId: call.operationId, state: resp.status >= 400 && resp.status < 500 && resp.status !== 408 ? "rejected" : "unknown", at: now(), digest: intent.digest, reasonCode: `http_${resp.status}` };
      } catch {
        return { id: `rcpt-dsc-net-${intent.id}`, operationId: call.operationId, state: "unknown", at: now(), digest: intent.digest, reasonCode: "network_error_uncertain" };
      }
    },
  };

  const feedback: Feedback = {
    async normalize(envelope): Promise<FeedbackEvent> {
      return {
        sourceEventId: envelope.eventId ?? envelope.bodyRef.digest,
        externalObjectId: envelope.headers["x-aicr-external-id"] ?? "unknown",
        actor: { domain: "discord", externalId: envelope.headers["x-aicr-actor"] ?? "user", authStrength: "signature", scopes: ["feedback:write"] },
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
      if (!config.stateStore) return { id: `dsc-fb-${change.operationId}`, operationId: call.operationId, state: "confirmed", at: now(), digest: change.inputDigest };
      const ev = change.payload;
      const key = `${ev.externalObjectId}:${ev.sourceEventId}`;
      const existing = await config.stateStore.read<FeedbackEvent>({ collection: FEEDBACK_COLLECTION, key }, call);
      if (existing) return { id: `dsc-fb-dup-${key}`, operationId: call.operationId, state: "confirmed", at: now(), digest: change.inputDigest, reasonCode: "deduplicated" };
      await config.stateStore.commit(
        { preconditions: [{ collection: FEEDBACK_COLLECTION, key, expectedVersion: null }], mutations: [{ collection: FEEDBACK_COLLECTION, op: "put", key, value: ev }] },
        call,
      );
      return { id: `dsc-fb-${key}`, operationId: call.operationId, state: "confirmed", at: now(), digest: change.inputDigest };
    },
  };

  return { trigger, delivery, feedback };
}

export default definePlugin<DiscordPluginConfig>({
  async activate(ctx) {
    const bundle = createDiscordIntegration(ctx.config);
    ctx.provide(Port.Trigger, "discord" as ContributionId, bundle.trigger);
    ctx.provide(Port.Output, "discord" as ContributionId, bundle.delivery);
    ctx.provide(Port.Feedback, "discord" as ContributionId, bundle.feedback);
  },
});

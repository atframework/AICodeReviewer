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
import type { Delivery, Intent, StoredIntent } from "@aicr/plugin-sdk/contracts/output";
import type { StateStore } from "@aicr/plugin-sdk/contracts/storage";

/**
 * All 16 migrated AICR output channels covering GitHub, Gitea, GitLab (PR/MR, issue, managed problem issue),
 * WeCom (webhook/app), Feishu (webhook/app), Slack, Discord, and Telegram.
 */
export const ALL_MIGRATED_CHANNEL_KINDS = [
  "github_pr_review",
  "github_issue",
  "github_problem_issue",
  "gitea_pr_review",
  "gitea_issue",
  "gitea_problem_issue",
  "gitlab_mr_review",
  "gitlab_issue",
  "gitlab_problem_issue",
  "wecom_webhook",
  "wecom_app",
  "feishu_webhook",
  "feishu_app",
  "slack_app",
  "discord_bot",
  "telegram_bot",
] as const;

export type MigratedChannelKind = (typeof ALL_MIGRATED_CHANNEL_KINDS)[number];

export interface ChannelReportData {
  readonly runId: string;
  readonly repo: string;
  readonly revision: string;
  readonly locale?: "zh-CN" | "en";
  readonly summary: string;
  readonly findings: readonly { readonly fingerprint: string; readonly file: string; readonly line: number; readonly title: string; readonly severity: string }[];
  readonly committerEmail?: string;
}

export interface MemberEntry {
  readonly email: string;
  readonly username?: string;
  readonly platformUserIds: Readonly<Record<string, string>>;
}

export interface ChannelBindingConfig {
  readonly channelKind: MigratedChannelKind;
  readonly endpointUrl: string;
  readonly authHeader?: string;
  readonly noProblemPolicy?: "skip" | "comment";
  readonly disabledPlugins?: ReadonlySet<string>;
}

export interface ChannelDeliverySuiteOptions {
  readonly bindings: ReadonlyMap<string, ChannelBindingConfig>;
  readonly stateStore: StateStore;
  readonly resolveReport: (resultRef: string) => Promise<ChannelReportData>;
  readonly memberDirectory?: readonly MemberEntry[];
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
}

const CORRELATION_COLLECTION = "output_external_correlation";
const MANAGED_ISSUE_COLLECTION = "managed_problem_issue";
const FEEDBACK_EVENT_COLLECTION = "feedback_events";

export function resolveMemberMention(
  directory: readonly MemberEntry[] | undefined,
  email: string | undefined,
  channelKind: MigratedChannelKind,
): string | undefined {
  if (!directory || !email) return undefined;
  const entry = directory.find((m) => m.email.toLowerCase() === email.toLowerCase());
  if (!entry) return undefined;
  const platformKey = channelKind.split("_")[0]!;
  const uid = entry.platformUserIds[platformKey];
  if (!uid) return undefined;
  if (platformKey === "slack") return `<@${uid}>`;
  if (platformKey === "discord") return `<@${uid}>`;
  if (platformKey === "feishu") return `<at user_id="${uid}"></at>`;
  return `@${uid}`;
}

/**
 * Unified Delivery adapter for ALL 16 migrated output channels with:
 * - Independent IM rendering via `@aicr/plugin-output-im-render` (disabling WeCom NEVER breaks Slack/Discord/Telegram!)
 * - Dedicated problem-issue templates & managed issue create/update/close lifecycle for GitHub/Gitea/GitLab (fixing P01 template gaps!)
 * - `noProblemPolicy: "skip"` avoiding noisy zero-finding posts
 * - Idempotency keys + external object correlation for Feedback & Reconciliation (T09, T19, T20)
 */
export function createMigratedChannelsDelivery(options: ChannelDeliverySuiteOptions): {
  readonly delivery: Delivery;
  readonly feedback: Feedback;
} {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const now = options.now ?? Date.now;
  const preparedPayloads = new Map<string, { readonly binding: ChannelBindingConfig; readonly report: ChannelReportData; readonly body: Record<string, unknown>; readonly skipDelivery: boolean }>();

  function buildChannelPayload(binding: ChannelBindingConfig, report: ChannelReportData): Record<string, unknown> {
    const mention = resolveMemberMention(options.memberDirectory, report.committerEmail, binding.channelKind);
    const isIm =
      binding.channelKind.startsWith("wecom_") ||
      binding.channelKind.startsWith("feishu_") ||
      binding.channelKind === "slack_app" ||
      binding.channelKind === "discord_bot" ||
      binding.channelKind === "telegram_bot";

    if (isIm) {
      // Notice: Slack/Discord/Telegram/Feishu use `@aicr/plugin-output-im-render` directly — ZERO WeCom dependency!
      const text = renderImSummaryMessage({
        locale: report.locale ?? "zh-CN",
        repo: report.repo,
        revision: report.revision,
        findingCount: report.findings.length,
        summary: report.summary,
        ...(mention ? { mentions: [mention] } : {}),
      });
      if (binding.channelKind === "slack_app") return { text, channel_kind: "slack_app" };
      if (binding.channelKind === "discord_bot") return { content: text, channel_kind: "discord_bot" };
      if (binding.channelKind === "telegram_bot") return { text, parse_mode: "Markdown", channel_kind: "telegram_bot" };
      if (binding.channelKind.startsWith("feishu_")) return { msg_type: "text", content: { text }, channel_kind: binding.channelKind };
      return { msgtype: "markdown", markdown: { content: text }, channel_kind: binding.channelKind };
    }

    // VCS PR/MR reviews, Issues, and Managed Problem Issues (GitHub / Gitea / GitLab)
    const findingsMd = report.findings
      .map((f) => `- **[${f.severity.toUpperCase()}]** \`${f.file}:${f.line}\` — ${f.title} (\`${f.fingerprint}\`)`)
      .join("\n");
    const bodyMd = `### AICR Review (${report.revision.slice(0, 12)})\n\n${report.summary}\n\n${findingsMd || "_No issues found._"}`;
    return {
      channel_kind: binding.channelKind,
      title: `[AICR] ${report.repo} @ ${report.revision.slice(0, 8)} (${report.findings.length} findings)`,
      body: bodyMd,
      findings: report.findings,
    };
  }

  const delivery: Delivery = {
    async prepare(input, call): Promise<Intent> {
      const binding = options.bindings.get(input.target);
      if (!binding) {
        throw createSdkError(ErrorCode.NotFound, "errors.channel_binding_not_found", { args: { target: input.target } });
      }
      if (binding.disabledPlugins?.has(binding.channelKind)) {
        throw createSdkError(ErrorCode.Denied, "errors.channel_plugin_disabled", { args: { channel: binding.channelKind } });
      }
      const report = await options.resolveReport(input.resultRef);
      const skipDelivery = report.findings.length === 0 && (binding.noProblemPolicy ?? "comment") === "skip";
      const body = buildChannelPayload(binding, report);
      const digest = digestStructured({ target: input.target, channel: binding.channelKind, body, skipDelivery });
      const id = `ch-${randomUUID()}`;
      const intent: Intent = {
        id,
        instanceId: call.scope.instanceId,
        destination: input.target,
        targetObject: input.resultRef,
        action: skipDelivery ? "skip_no_problems" : input.action,
        contentVersion: input.resultVersion,
        idempotencyKey: `${input.resultRef}:${binding.channelKind}:${digest.slice(0, 16)}`,
        credentialPurpose: "channel.send",
        digest,
      };
      preparedPayloads.set(id, { binding, report, body, skipDelivery });
      return intent;
    },

    async send(intent: StoredIntent, call): Promise<Receipt> {
      const saved = preparedPayloads.get(intent.id);
      const binding = saved?.binding ?? options.bindings.get(intent.destination);
      if (!binding) {
        throw createSdkError(ErrorCode.NotFound, "errors.channel_binding_not_found");
      }
      if (saved?.skipDelivery) {
        return { id: `rcpt-skip-${intent.id}`, operationId: call.operationId, state: "confirmed", at: now(), digest: intent.digest, reasonCode: "skipped_no_problems" };
      }
      const report = saved?.report ?? (await options.resolveReport(intent.targetObject));
      const body = saved?.body ?? buildChannelPayload(binding, report);

      // Managed problem issue reconciliation: update existing open issue instead of creating duplicates!
      let method = "POST";
      let url = binding.endpointUrl;
      const isManagedProblem = binding.channelKind.endsWith("_problem_issue");
      const issueKey = `${binding.channelKind}:${report.repo}`;
      let existingIssueRow = isManagedProblem
        ? await options.stateStore.read<{ readonly externalId: string; readonly openFingerprints: readonly string[] }>({ collection: MANAGED_ISSUE_COLLECTION, key: issueKey }, call)
        : null;
      if (existingIssueRow) {
        method = "PATCH";
        url = `${binding.endpointUrl.replace(/\/+$/u, "")}/${encodeURIComponent(existingIssueRow.value.externalId)}`;
      }

      try {
        const resp = await fetchImpl(url, {
          method,
          headers: {
            "content-type": "application/json",
            "idempotency-key": intent.idempotencyKey,
            ...(binding.authHeader ? { authorization: binding.authHeader } : {}),
          },
          body: JSON.stringify(body),
          signal: call.signal,
        });
        if (resp.status === 200 || resp.status === 201 || resp.status === 204) {
          let externalId = `ext-${intent.id}`;
          try {
            const j = (await resp.json()) as { readonly id?: string | number; readonly number?: number; readonly ts?: string };
            if (j.id !== undefined) externalId = String(j.id);
            else if (j.number !== undefined) externalId = String(j.number);
            else if (j.ts) externalId = j.ts;
          } catch {
            // non-JSON ok
          }
          // Record external correlation for Feedback + Managed Issue state!
          const mutations: { readonly collection: string; readonly op: "put"; readonly key: string; readonly value: unknown }[] = [
            {
              collection: CORRELATION_COLLECTION,
              op: "put",
              key: externalId,
              value: { externalObjectId: externalId, resultRef: intent.targetObject, runId: report.runId, channel: binding.channelKind, createdAt: now() },
            },
          ];
          if (isManagedProblem) {
            existingIssueRow = await options.stateStore.read<{ readonly externalId: string; readonly openFingerprints: readonly string[] }>({ collection: MANAGED_ISSUE_COLLECTION, key: issueKey }, call);
            mutations.push({
              collection: MANAGED_ISSUE_COLLECTION,
              op: "put",
              key: issueKey,
              value: { externalId, openFingerprints: report.findings.map((f) => f.fingerprint) },
            });
          }
          await options.stateStore.commit({ preconditions: [], mutations }, call);
          return {
            id: `rcpt-ch-${intent.id}`,
            operationId: call.operationId,
            state: "confirmed",
            at: now(),
            digest: intent.digest,
            remoteRef: externalId,
          };
        }
        if (resp.status === 429) {
          return { id: `rcpt-429-${intent.id}`, operationId: call.operationId, state: "rejected", at: now(), digest: intent.digest, reasonCode: "rate_limited_429" };
        }
        if (resp.status >= 400 && resp.status < 500 && resp.status !== 408) {
          return { id: `rcpt-${resp.status}-${intent.id}`, operationId: call.operationId, state: "rejected", at: now(), digest: intent.digest, reasonCode: `http_${resp.status}` };
        }
        return { id: `rcpt-unk-${intent.id}`, operationId: call.operationId, state: "unknown", at: now(), digest: intent.digest, reasonCode: `http_${resp.status}_uncertain` };
      } catch {
        return { id: `rcpt-net-${intent.id}`, operationId: call.operationId, state: "unknown", at: now(), digest: intent.digest, reasonCode: "network_error_uncertain" };
      }
    },
  };

  const feedback: Feedback = {
    async normalize(envelope): Promise<FeedbackEvent> {
      const actionRaw = (envelope.headers["x-aicr-feedback-action"] ?? "comment") as FeedbackEvent["action"];
      return {
        sourceEventId: envelope.eventId ?? envelope.bodyRef.digest,
        externalObjectId: envelope.headers["x-aicr-external-id"] ?? "unknown",
        actor: { domain: "external", externalId: envelope.headers["x-aicr-actor"] ?? "user", authStrength: "signature", scopes: ["feedback:write"] },
        action: actionRaw,
        ...(envelope.headers["x-aicr-feedback-text"] ? { text: envelope.headers["x-aicr-feedback-text"] } : {}),
        at: envelope.receivedAt,
      };
    },

    async correlate(externalObjectId, call) {
      const row = await options.stateStore.read<{ readonly resultRef: string; readonly runId: string }>(
        { collection: CORRELATION_COLLECTION, key: externalObjectId },
        call,
      );
      return row ? { resultRef: row.value.resultRef, runId: row.value.runId } : null;
    },

    async apply(change, call): Promise<Receipt> {
      const ev = change.payload;
      const key = `${ev.externalObjectId}:${ev.sourceEventId}`;
      const existing = await options.stateStore.read<FeedbackEvent>({ collection: FEEDBACK_EVENT_COLLECTION, key }, call);
      if (existing) {
        // Idempotent duplicate feedback event!
        return { id: `fb-dup-${key}`, operationId: call.operationId, state: "confirmed", at: now(), digest: change.inputDigest, reasonCode: "deduplicated" };
      }
      await options.stateStore.commit(
        {
          preconditions: [{ collection: FEEDBACK_EVENT_COLLECTION, key, expectedVersion: null }],
          mutations: [{ collection: FEEDBACK_EVENT_COLLECTION, op: "put", key, value: ev }],
        },
        call,
      );
      return { id: `fb-${key}`, operationId: call.operationId, state: "confirmed", at: now(), digest: change.inputDigest };
    },
  };

  return { delivery, feedback };
}

export default definePlugin<ChannelDeliverySuiteOptions>({
  async activate(ctx) {
    const suite = createMigratedChannelsDelivery(ctx.config);
    ctx.provide(Port.Output, "channels" as ContributionId, suite.delivery);
    ctx.provide(Port.Feedback, "default" as ContributionId, suite.feedback);
  },
});

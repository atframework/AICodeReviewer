import { randomUUID, timingSafeEqual } from "node:crypto";

import {
  createSdkError,
  definePlugin,
  digestStructured,
  ErrorCode,
  Port,
  type ContributionId,
  type Receipt,
} from "@aicr/plugin-sdk";
import { verifiedFeedback, type Feedback, type FeedbackEvent } from "@aicr/plugin-sdk/contracts/feedback";
import type {
  Envelope,
  Principal,
  ProtocolReply,
  RequestVerifier,
  ReviewIntent,
  Route,
  Trigger,
} from "@aicr/plugin-sdk/contracts/ingress";
import { formatDeliveryNotice, REVIEW_COMMENT_BYTES, type Delivery, type DeliveryNotice, type Intent, type StoredIntent } from "@aicr/plugin-sdk/contracts/output";
import type { StateStore } from "@aicr/plugin-sdk/contracts/storage";
import { validateBilingualParity } from "@aicr/plugin-sdk/resources";
import { gitlabFeedback } from "./feedback.js";
export { gitlabFeedbackPermission } from "./feedback.js";
import { Webhook } from "standardwebhooks";

export type GitlabChannelKind = "gitlab_mr_review" | "gitlab_issue" | "gitlab_problem_issue";

export const GITLAB_LOCALES = {
  "zh-CN": {
    "gitlab.review.header": "AICR GitLab 评审报告",
    "gitlab.issue.header": "AICR GitLab 工单分析",
    "gitlab.review.no_issues": "本次变更未发现问题。",
  },
  en: {
    "gitlab.review.header": "AICR GitLab Review Report",
    "gitlab.issue.header": "AICR GitLab Issue Analysis",
    "gitlab.review.no_issues": "No issues found in this change.",
  },
} as const;

export interface GitlabReportData extends DeliveryNotice {
  readonly runId: string;
  readonly repo: string;
  readonly revision: string;
  readonly locale?: "zh-CN" | "en";
  readonly summary: string;
  readonly issueTriage?: true;
  readonly findings: readonly {
    readonly fingerprint: string;
    readonly file: string;
    readonly line: number;
    readonly title: string;
    readonly severity: string;
  }[];
}

export interface GitlabChannelBinding {
  readonly channelKind: GitlabChannelKind;
  readonly endpointUrl: string;
  readonly authHeader?: string;
  readonly noProblemPolicy?: "skip" | "comment";
}

export interface GitlabPluginConfig {
  readonly webhookPath?: string;
  readonly webhookToken?: string;
  readonly signingToken?: string;
  readonly defaultWorkspaceId?: string;
  readonly readEnvelopeBody: (bodyRefId: string) => Buffer | undefined;
  readonly stateStore?: StateStore;
  readonly bindings?: ReadonlyMap<string, GitlabChannelBinding>;
  readonly resolveReport?: (resultRef: string) => Promise<GitlabReportData>;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
}

const CORRELATION_COLLECTION = "gitlab_external_correlation";
const MANAGED_ISSUE_COLLECTION = "gitlab_managed_problem_issue";
const FEEDBACK_COLLECTION = "gitlab_feedback_events";
const WEBHOOK_ID = "webhook-id";
const EVENT_UUID = "x-gitlab-event-uuid";
const GITLAB_WEBHOOK_PRINCIPAL = { domain: "gitlab", externalId: "gitlab-webhook", scopes: ["trigger:invoke"] } as const;

export function renderGitlabReviewNote(report: Omit<DeliveryNotice, "findings"> & Pick<GitlabReportData, "locale" | "revision" | "summary" | "findings" | "issueTriage">): string {
  const loc = GITLAB_LOCALES[report.locale ?? "zh-CN"];
  const findings = report.findings
    .map((finding) => `- **[${finding.severity.toUpperCase()}]** \`${finding.file}:${finding.line}\` — ${finding.title} (\`${finding.fingerprint}\`)`)
    .join("\n");
  const heading = report.issueTriage ? loc["gitlab.issue.header"] : loc["gitlab.review.header"];
  const details = findings || (report.issueTriage ? "" : (report.uncoveredNodes?.length ? "" : loc["gitlab.review.no_issues"]));
  const body = [`### ${heading} (${report.revision.slice(0, 12)})`, report.summary, details].filter(Boolean).join("\n\n")
    // GitLab treats slash lines in notes as commands. Review text must stay text.
    .replace(/(^|\r?\n)([\t ]*)\//gu, "$1$2\\/");
  return formatDeliveryNotice(body, REVIEW_COMMENT_BYTES, report);
}

export function verifyGitlabLocales(): { readonly ok: boolean; readonly missing: readonly string[] } {
  const res = validateBilingualParity(GITLAB_LOCALES["zh-CN"], GITLAB_LOCALES.en);
  return { ok: res.ok, missing: [...res.missingInEn, ...res.missingInZhCn] };
}

export function createGitlabIntegration(config: GitlabPluginConfig): {
  readonly trigger: Trigger;
  readonly verifier: RequestVerifier;
  readonly delivery: Delivery;
  readonly feedback: Feedback;
} {
  const defaultWs = config.defaultWorkspaceId ?? "default";
  const webhookPath = config.webhookPath ?? "/webhooks/gitlab";
  const fetchImpl = config.fetchImpl ?? globalThis.fetch;
  const now = config.now ?? Date.now;
  const signed = config.signingToken ? new Webhook(config.signingToken) : undefined;
  const deliveryId = (envelope: Envelope) => (signed ? envelope.headers[WEBHOOK_ID] : envelope.headers[EVENT_UUID]) ??
    envelope.eventId ?? envelope.bodyRef.digest;
  const prepared = new Map<
    string,
    { readonly binding: GitlabChannelBinding; readonly report: GitlabReportData; readonly body: Record<string, unknown>; readonly skip: boolean }
  >();

  const verifier: RequestVerifier = {
    ...(signed ? {
      async verifyRaw({ bodyRef, headers }: Parameters<NonNullable<RequestVerifier["verifyRaw"]>>[0]): Promise<Principal> {
        const raw = config.readEnvelopeBody(bodyRef.id);
        if (!raw) throw createSdkError(ErrorCode.Denied, "errors.gitlab_body_unavailable");
        try {
          signed.verify(raw, { ...headers }, { jsonParse: false });
        } catch (cause) {
          throw createSdkError(ErrorCode.Denied, "errors.gitlab_invalid_signature", { cause });
        }
        return { ...GITLAB_WEBHOOK_PRINCIPAL, authStrength: "signature" };
      },
    } : {}),
    async verifyToken({ tokenHandle }): Promise<Principal> {
      const expected = config.webhookToken;
      const supplied = Buffer.from(tokenHandle, "utf8");
      const credential = Buffer.from(expected ?? "", "utf8");
      if (!expected || supplied.byteLength !== credential.byteLength || !timingSafeEqual(supplied, credential)) {
        throw createSdkError(ErrorCode.Denied, "errors.gitlab_invalid_token");
      }
      return { ...GITLAB_WEBHOOK_PRINCIPAL, authStrength: "token" };
    },
    async replayKey(envelope) {
      const uuid = deliveryId(envelope);
      return { key: `gitlab:${uuid}`, expiresAt: now() + 86_400_000 };
    },
  };

  const trigger: Trigger = {
    async routes(): Promise<readonly Route[]> {
      return [
        {
          method: "POST",
          path: webhookPath,
          contentTypes: ["application/json"],
          maxBodyBytes: 4 * 1024 * 1024,
          authMode: signed ? "signature" : config.webhookToken ? "token" : "none",
          timeoutMs: 10_000,
        },
      ];
    },
    async normalize({ envelope, principal }): Promise<readonly ReviewIntent[]> {
      const event = (envelope.headers["x-gitlab-event"] ?? "").toLowerCase();
      const delivery = deliveryId(envelope);
      const raw = config.readEnvelopeBody(envelope.bodyRef.id);
      const payload = raw ? (JSON.parse(raw.toString("utf8")) as Record<string, unknown>) : {};
      const project = payload["project"] as { readonly id?: number; readonly path_with_namespace?: string } | undefined;
      const repo = project?.path_with_namespace ?? (project?.id !== undefined ? String(project.id) : "unknown/repo");
      const workspaceId = envelope.headers["x-aicr-workspace"] ?? defaultWs;

      if (payload["object_kind"] === "issue") {
        const issue = payload["object_attributes"] as {
          readonly iid?: number; readonly type?: string; readonly action?: string;
          readonly confidential?: boolean; readonly title?: unknown; readonly description?: unknown;
        } | undefined;
        // Confidential issues need an issue-level grant. A project webhook grant is insufficient.
        if (!issue || issue.confidential !== false || (issue.type !== undefined && issue.type !== "Issue") ||
            (issue.action !== "open" && issue.action !== "reopen") || !issue.iid || !Number.isSafeInteger(issue.iid) || issue.iid <= 0 ||
            typeof issue.title !== "string" || !issue.title.trim()) return [];
        return [{
          sourceInstanceId: envelope.sourceInstanceId,
          sourceEventId: delivery,
          workspaceId,
          repositoryId: repo,
          targetKind: "issue",
          targetId: String(issue.iid),
          headRef: `issue/${issue.iid}`,
          action: "triage",
          issue: { title: issue.title, body: typeof issue.description === "string" ? issue.description : "" },
          operationId: `triage:${delivery}`,
          operator: principal,
          payloadDigest: envelope.bodyRef.digest,
        }];
      }

      if (event === "merge request hook" || payload["object_kind"] === "merge_request") {
        const attrs = payload["object_attributes"] as
          | {
              readonly iid?: number;
              readonly action?: string;
              readonly source_branch?: string;
              readonly target_branch?: string;
              readonly source_project_id?: number;
              readonly target_project_id?: number;
              readonly last_commit?: { readonly id?: string };
            }
          | undefined;
        const headSha = attrs?.last_commit?.id;
        if (!headSha || !attrs?.action || !["open", "reopen", "update"].includes(attrs.action)) return [];
        const isFork =
          attrs.source_project_id !== undefined &&
          attrs.target_project_id !== undefined &&
          attrs.source_project_id !== attrs.target_project_id;
        return [
          {
            sourceInstanceId: envelope.sourceInstanceId,
            sourceEventId: delivery,
            workspaceId,
            repositoryId: repo,
            targetKind: "pull_request",
            targetId: String(attrs.iid ?? 0),
            changeOpenSeq: attrs.action === "reopen" ? 2 : 1,
            headRef: headSha,
            ...(attrs.source_branch ? { branch: attrs.source_branch } : {}),
            ...(attrs.target_branch ? { targetBranch: attrs.target_branch } : {}),
            action: "review",
            operator: principal,
            isFork,
            payloadDigest: envelope.bodyRef.digest,
          },
        ];
      }

      if (event === "push hook" || payload["object_kind"] === "push") {
        const after = String(payload["after"] ?? "");
        const before = String(payload["before"] ?? "");
        const ref = String(payload["ref"] ?? "");
        if (!after || /^0+$/u.test(after)) return [];
        return [
          {
            sourceInstanceId: envelope.sourceInstanceId,
            sourceEventId: delivery,
            workspaceId,
            repositoryId: repo,
            targetKind: "push",
            targetId: after,
            ...(before && !/^0+$/u.test(before) ? { baseRef: before } : {}),
            headRef: after,
            branch: ref.replace(/^refs\/heads\//u, ""),
            action: "review",
            operator: principal,
            payloadDigest: envelope.bodyRef.digest,
          },
        ];
      }

      if (event === "note hook" || payload["object_kind"] === "note") {
        const attrs = payload["object_attributes"] as { action?: string } | undefined;
        if (attrs?.action && attrs.action !== "create") return [];
        const note = String((payload["object_attributes"] as { readonly note?: string } | undefined)?.note ?? "").trim();
        const mr = payload["merge_request"] as { readonly iid?: number; readonly last_commit?: { readonly id?: string } } | undefined;
        if (!mr?.iid || !/^\/(?:aicr|review)\b/iu.test(note)) return [];
        return [
          {
            sourceInstanceId: envelope.sourceInstanceId,
            sourceEventId: delivery,
            operationId: `cmd:${delivery}`,
            workspaceId,
            repositoryId: repo,
            targetKind: "pull_request",
            targetId: String(mr.iid),
            headRef: mr.last_commit?.id ?? `refs/merge-requests/${mr.iid}/head`,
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
        body: { accepted: true, provider: "gitlab", receiptId: receipt.id, state: receipt.state },
      };
    },
  };

  function buildPayload(binding: GitlabChannelBinding, report: GitlabReportData): Record<string, unknown> {
    return {
      channel_kind: binding.channelKind,
      title: `[AICR] ${report.repo} @ ${report.revision.slice(0, 8)} (${report.findings.length})`,
      body: renderGitlabReviewNote(report),
      findings: report.findings,
    };
  }

  const delivery: Delivery = {
    async prepare(input, call): Promise<Intent> {
      const binding = config.bindings?.get(input.target);
      if (!binding) throw createSdkError(ErrorCode.NotFound, "errors.gitlab_binding_not_found");
      if (!config.resolveReport) throw createSdkError(ErrorCode.InvalidContract, "errors.gitlab_report_resolver_missing");
      const report = await config.resolveReport(input.resultRef);
      const skip = !report.uncoveredNodes?.length && report.findings.length === 0 && (binding.noProblemPolicy ?? "comment") === "skip";
      const body = buildPayload(binding, report);
      const digest = digestStructured({ target: input.target, kind: binding.channelKind, body, skip });
      const id = `gl-${randomUUID()}`;
      prepared.set(id, { binding, report, body, skip });
      return {
        id,
        instanceId: call.scope.instanceId,
        destination: input.target,
        targetObject: input.resultRef,
        action: skip ? "skip_no_problems" : input.action,
        contentVersion: input.resultVersion,
        idempotencyKey: `${input.resultRef}:${binding.channelKind}:${digest.slice(0, 16)}`,
        credentialPurpose: "gitlab.publish",
        digest,
      };
    },
    async send(intent: StoredIntent, call): Promise<Receipt> {
      const saved = prepared.get(intent.id);
      const binding = saved?.binding ?? config.bindings?.get(intent.destination);
      if (!binding) throw createSdkError(ErrorCode.NotFound, "errors.gitlab_binding_not_found");
      if (saved?.skip) {
        return { id: `rcpt-gl-skip-${intent.id}`, operationId: call.operationId, state: "confirmed", at: now(), digest: intent.digest, reasonCode: "skipped_no_problems" };
      }
      const report = saved?.report ?? (await config.resolveReport!(intent.targetObject));
      const body = saved?.body ?? buildPayload(binding, report);

      let method = "POST";
      let url = binding.endpointUrl;
      const isManaged = binding.channelKind === "gitlab_problem_issue";
      const issueKey = `${binding.channelKind}:${report.repo}`;
      if (isManaged && config.stateStore) {
        const existing = await config.stateStore.read<{ readonly externalId: string }>(
          { collection: MANAGED_ISSUE_COLLECTION, key: issueKey },
          call,
        );
        if (existing) {
          method = "PUT";
          url = `${binding.endpointUrl.replace(/\/+$/u, "")}/${encodeURIComponent(existing.value.externalId)}`;
        }
      }

      try {
        const resp = await fetchImpl(url, {
          method,
          headers: {
            "content-type": "application/json",
            "idempotency-key": intent.idempotencyKey,
            ...(binding.authHeader ? { "private-token": binding.authHeader.replace(/^Bearer\s+/iu, "") } : {}),
          },
          body: JSON.stringify(body),
          signal: call.signal,
        });
        if (resp.status === 200 || resp.status === 201 || resp.status === 204) {
          let externalId = `gl-ext-${intent.id}`;
          try {
            const j = (await resp.json()) as { readonly id?: string | number; readonly iid?: number };
            if (j.iid !== undefined) externalId = String(j.iid);
            else if (j.id !== undefined) externalId = String(j.id);
          } catch {
            // ok
          }
          if (config.stateStore) {
            const mutations: { readonly collection: string; readonly op: "put"; readonly key: string; readonly value: unknown }[] = [
              { collection: CORRELATION_COLLECTION, op: "put", key: externalId, value: { externalObjectId: externalId, resultRef: intent.targetObject, runId: report.runId, channel: binding.channelKind } },
            ];
            if (isManaged) {
              mutations.push({
                collection: MANAGED_ISSUE_COLLECTION,
                op: "put",
                key: issueKey,
                value: { externalId, openFingerprints: report.findings.map((f) => f.fingerprint) },
              });
            }
            await config.stateStore.commit({ preconditions: [], mutations }, call);
          }
          return { id: `rcpt-gl-${intent.id}`, operationId: call.operationId, state: "confirmed", at: now(), digest: intent.digest, remoteRef: externalId };
        }
        if (resp.status >= 400 && resp.status < 500 && resp.status !== 408) {
          return { id: `rcpt-gl-${resp.status}-${intent.id}`, operationId: call.operationId, state: "rejected", at: now(), digest: intent.digest, reasonCode: `http_${resp.status}` };
        }
        return { id: `rcpt-gl-unk-${intent.id}`, operationId: call.operationId, state: "unknown", at: now(), digest: intent.digest, reasonCode: `http_${resp.status}_uncertain` };
      } catch {
        return { id: `rcpt-gl-net-${intent.id}`, operationId: call.operationId, state: "unknown", at: now(), digest: intent.digest, reasonCode: "network_error_uncertain" };
      }
    },
  };

  const feedback: Feedback = {
    ...verifiedFeedback("gitlab", (input) => {
      if (signed ? input.principal.authStrength !== "signature" : !config.webhookToken || input.principal.authStrength !== "token") return null;
      const raw = config.readEnvelopeBody(input.envelope.bodyRef.id);
      return raw ? gitlabFeedback(input, raw) : null;
    }),
    async correlate(externalObjectId, call) {
      if (!config.stateStore) return null;
      const row = await config.stateStore.read<{ readonly resultRef: string; readonly runId: string }>(
        { collection: CORRELATION_COLLECTION, key: externalObjectId },
        call,
      );
      return row ? { resultRef: row.value.resultRef, runId: row.value.runId } : null;
    },
    async apply(change, call): Promise<Receipt> {
      if (!config.stateStore) return { id: `gl-fb-${change.operationId}`, operationId: call.operationId, state: "confirmed", at: now(), digest: change.inputDigest };
      const ev = change.payload;
      const key = `${ev.externalObjectId}:${ev.sourceEventId}`;
      const existing = await config.stateStore.read<FeedbackEvent>({ collection: FEEDBACK_COLLECTION, key }, call);
      if (existing) return { id: `gl-fb-dup-${key}`, operationId: call.operationId, state: "confirmed", at: now(), digest: change.inputDigest, reasonCode: "deduplicated" };
      await config.stateStore.commit(
        { preconditions: [{ collection: FEEDBACK_COLLECTION, key, expectedVersion: null }], mutations: [{ collection: FEEDBACK_COLLECTION, op: "put", key, value: ev }] },
        call,
      );
      return { id: `gl-fb-${key}`, operationId: call.operationId, state: "confirmed", at: now(), digest: change.inputDigest };
    },
  };

  return { trigger, verifier, delivery, feedback };
}

export default definePlugin<GitlabPluginConfig>({
  async activate(ctx) {
    const bundle = createGitlabIntegration(ctx.config);
    ctx.provide(Port.Trigger, "gitlab" as ContributionId, bundle.trigger);
    ctx.provide(Port.RequestVerifier, "gitlab" as ContributionId, bundle.verifier);
    ctx.provide(Port.Output, "gitlab" as ContributionId, bundle.delivery);
    ctx.provide(Port.Feedback, "gitlab" as ContributionId, bundle.feedback);
  },
});

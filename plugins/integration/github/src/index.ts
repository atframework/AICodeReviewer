import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";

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
import { githubFeedback } from "./feedback.js";
export { githubFeedbackPermission } from "./feedback.js";

export {
  decodePrivateKey,
  GithubAppTokenService,
  resolveGithubApiBaseUrl,
  resolvePrivateKey,
  type GithubAppTokenServiceOptions,
} from "./github-app-token.js";

export type GithubChannelKind = "github_pr_review" | "github_issue" | "github_problem_issue";

export const GITHUB_LOCALES = {
  "zh-CN": {
    "github.review.header": "AICR 评审报告",
    "github.review.no_issues": "本次变更未发现问题。",
    "github.webhook.accepted": "已受理 GitHub 事件",
  },
  en: {
    "github.review.header": "AICR Review Report",
    "github.review.no_issues": "No issues found in this change.",
    "github.webhook.accepted": "GitHub event accepted",
  },
} as const;

export interface GithubReportData extends DeliveryNotice {
  readonly runId: string;
  readonly repo: string;
  readonly revision: string;
  readonly locale?: "zh-CN" | "en";
  readonly summary: string;
  readonly findings: readonly {
    readonly fingerprint: string;
    readonly file: string;
    readonly line: number;
    readonly title: string;
    readonly severity: string;
  }[];
  readonly committerEmail?: string;
}

export interface GithubChannelBinding {
  readonly channelKind: GithubChannelKind;
  readonly endpointUrl: string;
  readonly authHeader?: string;
  readonly noProblemPolicy?: "skip" | "comment";
}

export interface GithubPluginConfig {
  readonly webhookPath?: string;
  readonly webhookSecret?: string;
  readonly defaultWorkspaceId?: string;
  readonly readEnvelopeBody: (bodyRefId: string) => Buffer | undefined;
  readonly stateStore?: StateStore;
  readonly bindings?: ReadonlyMap<string, GithubChannelBinding>;
  readonly resolveReport?: (resultRef: string) => Promise<GithubReportData>;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
}

const CORRELATION_COLLECTION = "github_external_correlation";
const MANAGED_ISSUE_COLLECTION = "github_managed_problem_issue";
const FEEDBACK_COLLECTION = "github_feedback_events";

export function renderGithubReviewComment(report: Omit<DeliveryNotice, "findings"> & Pick<GithubReportData, "locale" | "revision" | "summary" | "findings">): string {
  const loc = GITHUB_LOCALES[report.locale ?? "zh-CN"];
  const findings = report.findings
    .map((finding) => `- **[${finding.severity.toUpperCase()}]** \`${finding.file}:${finding.line}\` — ${finding.title} (\`${finding.fingerprint}\`)`)
    .join("\n");
  return formatDeliveryNotice(`### ${loc["github.review.header"]} (${report.revision.slice(0, 12)})\n\n${report.summary}\n\n${findings || (report.uncoveredNodes?.length ? "" : loc["github.review.no_issues"])}`, REVIEW_COMMENT_BYTES, report);
}

export function verifyGithubLocales(): { readonly ok: boolean; readonly missing: readonly string[] } {
  const res = validateBilingualParity(GITHUB_LOCALES["zh-CN"], GITHUB_LOCALES.en);
  return { ok: res.ok, missing: [...res.missingInEn, ...res.missingInZhCn] };
}

export function createGithubIntegration(config: GithubPluginConfig): {
  readonly trigger: Trigger;
  readonly verifier: RequestVerifier;
  readonly delivery: Delivery;
  readonly feedback: Feedback;
} {
  const defaultWs = config.defaultWorkspaceId ?? "default";
  const webhookPath = config.webhookPath ?? "/webhooks/github";
  const fetchImpl = config.fetchImpl ?? globalThis.fetch;
  const now = config.now ?? Date.now;
  const prepared = new Map<
    string,
    { readonly binding: GithubChannelBinding; readonly report: GithubReportData; readonly body: Record<string, unknown>; readonly skip: boolean }
  >();

  const verifier: RequestVerifier = {
    async verifyRaw({ bodyRef, headers }): Promise<Principal> {
      const secret = config.webhookSecret;
      if (!secret) {
        return { domain: "github", externalId: "github-webhook", authStrength: "signature", scopes: ["trigger:invoke"] };
      }
      const raw = config.readEnvelopeBody(bodyRef.id);
      if (!raw) throw createSdkError(ErrorCode.Denied, "errors.github_body_unavailable");
      const sig = headers["x-hub-signature-256"] ?? "";
      const expected = `sha256=${createHmac("sha256", secret).update(raw).digest("hex")}`;
      if (Buffer.byteLength(sig) !== expected.length || !timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) {
        throw createSdkError(ErrorCode.Denied, "errors.github_invalid_signature");
      }
      return { domain: "github", externalId: "github-webhook", authStrength: "signature", scopes: ["trigger:invoke"] };
    },
    async replayKey(envelope) {
      const delivery = envelope.headers["x-github-delivery"] ?? envelope.bodyRef.digest;
      return { key: `github:${delivery}`, expiresAt: now() + 86_400_000 };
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
          authMode: config.webhookSecret ? "signature" : "none",
          timeoutMs: 10_000,
        },
      ];
    },
    async normalize({ envelope, principal }): Promise<readonly ReviewIntent[]> {
      const event = (envelope.headers["x-github-event"] ?? "").toLowerCase();
      const delivery = envelope.headers["x-github-delivery"] ?? envelope.eventId ?? envelope.bodyRef.digest;
      const raw = config.readEnvelopeBody(envelope.bodyRef.id);
      const payload = raw ? (JSON.parse(raw.toString("utf8")) as Record<string, unknown>) : {};
      const repo = (payload["repository"] as { readonly full_name?: string } | undefined)?.full_name ?? "unknown/repo";
      const workspaceId = envelope.headers["x-aicr-workspace"] ?? defaultWs;

      if (event === "pull_request") {
        const action = String(payload["action"] ?? "");
        const pr = payload["pull_request"] as
          | {
              readonly number?: number;
              readonly head?: { readonly sha?: string; readonly ref?: string; readonly repo?: { readonly full_name?: string } };
              readonly base?: { readonly sha?: string; readonly ref?: string };
            }
          | undefined;
        if (!pr?.head?.sha || !["opened", "reopened", "synchronize", "review_requested"].includes(action)) return [];
        const sourceRepo = pr.head.repo?.full_name ?? repo;
        return [
          {
            sourceInstanceId: envelope.sourceInstanceId,
            sourceEventId: delivery,
            ...(action === "review_requested" ? { operationId: `rereview:${delivery}` } : {}),
            workspaceId,
            repositoryId: repo,
            sourceRepositoryId: sourceRepo,
            targetKind: "pull_request",
            targetId: String(pr.number ?? 0),
            changeOpenSeq: action === "reopened" ? 2 : 1,
            ...(pr.base?.sha ? { baseRef: pr.base.sha } : {}),
            headRef: pr.head.sha,
            ...(pr.head.ref ? { branch: pr.head.ref } : {}),
            ...(pr.base?.ref ? { targetBranch: pr.base.ref } : {}),
            action: action === "review_requested" ? "rereview" : "review",
            operator: principal,
            isFork: sourceRepo !== repo,
            payloadDigest: envelope.bodyRef.digest,
          },
        ];
      }

      if (event === "issue_comment") {
        if (payload["action"] && payload["action"] !== "created") return [];
        const commentBody = String((payload["comment"] as { readonly body?: string } | undefined)?.body ?? "").trim();
        const issue = payload["issue"] as { readonly number?: number; readonly pull_request?: unknown } | undefined;
        if (!issue?.pull_request || !/^\/(?:aicr|review)\b/iu.test(commentBody)) return [];
        return [
          {
            sourceInstanceId: envelope.sourceInstanceId,
            sourceEventId: delivery,
            operationId: `cmd:${delivery}`,
            workspaceId,
            repositoryId: repo,
            targetKind: "pull_request",
            targetId: String(issue.number ?? 0),
            headRef: `refs/pull/${issue.number}/head`,
            action: "rereview",
            operator: principal,
            payloadDigest: envelope.bodyRef.digest,
          },
        ];
      }

      if (event === "push") {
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

      return [];
    },
    async ack(receipt: Receipt): Promise<ProtocolReply> {
      return {
        status: receipt.reasonCode === "deduplicated" ? 200 : 202,
        body: {
          accepted: true,
          provider: "github",
          receiptId: receipt.id,
          state: receipt.state,
          ...(receipt.reasonCode ? { reasonCode: receipt.reasonCode } : {}),
        },
      };
    },
  };

  function buildPayload(binding: GithubChannelBinding, report: GithubReportData): Record<string, unknown> {
    return {
      channel_kind: binding.channelKind,
      title: `[AICR] ${report.repo} @ ${report.revision.slice(0, 8)} (${report.findings.length})`,
      body: renderGithubReviewComment(report),
      findings: report.findings,
    };
  }

  const delivery: Delivery = {
    async prepare(input, call): Promise<Intent> {
      const binding = config.bindings?.get(input.target);
      if (!binding) throw createSdkError(ErrorCode.NotFound, "errors.github_binding_not_found");
      if (!config.resolveReport) throw createSdkError(ErrorCode.InvalidContract, "errors.github_report_resolver_missing");
      const report = await config.resolveReport(input.resultRef);
      const skip = !report.uncoveredNodes?.length && report.findings.length === 0 && (binding.noProblemPolicy ?? "comment") === "skip";
      const body = buildPayload(binding, report);
      const digest = digestStructured({ target: input.target, kind: binding.channelKind, body, skip });
      const id = `gh-${randomUUID()}`;
      prepared.set(id, { binding, report, body, skip });
      return {
        id,
        instanceId: call.scope.instanceId,
        destination: input.target,
        targetObject: input.resultRef,
        action: skip ? "skip_no_problems" : input.action,
        contentVersion: input.resultVersion,
        idempotencyKey: `${input.resultRef}:${binding.channelKind}:${digest.slice(0, 16)}`,
        credentialPurpose: "github.publish",
        digest,
      };
    },
    async send(intent: StoredIntent, call): Promise<Receipt> {
      const saved = prepared.get(intent.id);
      const binding = saved?.binding ?? config.bindings?.get(intent.destination);
      if (!binding) throw createSdkError(ErrorCode.NotFound, "errors.github_binding_not_found");
      if (saved?.skip) {
        return { id: `rcpt-gh-skip-${intent.id}`, operationId: call.operationId, state: "confirmed", at: now(), digest: intent.digest, reasonCode: "skipped_no_problems" };
      }
      const report = saved?.report ?? (await config.resolveReport!(intent.targetObject));
      const body = saved?.body ?? buildPayload(binding, report);

      let method = "POST";
      let url = binding.endpointUrl;
      const isManaged = binding.channelKind === "github_problem_issue";
      const issueKey = `${binding.channelKind}:${report.repo}`;
      if (isManaged && config.stateStore) {
        const existing = await config.stateStore.read<{ readonly externalId: string; readonly openFingerprints: readonly string[] }>(
          { collection: MANAGED_ISSUE_COLLECTION, key: issueKey },
          call,
        );
        if (existing) {
          method = "PATCH";
          url = `${binding.endpointUrl.replace(/\/+$/u, "")}/${encodeURIComponent(existing.value.externalId)}`;
        }
      }

      try {
        const resp = await fetchImpl(url, {
          method,
          headers: {
            "content-type": "application/json",
            accept: "application/vnd.github+json",
            "idempotency-key": intent.idempotencyKey,
            ...(binding.authHeader ? { authorization: binding.authHeader } : {}),
          },
          body: JSON.stringify(body),
          signal: call.signal,
        });
        if (resp.status === 200 || resp.status === 201 || resp.status === 204) {
          let externalId = `gh-ext-${intent.id}`;
          try {
            const j = (await resp.json()) as { readonly id?: string | number; readonly number?: number };
            if (j.id !== undefined) externalId = String(j.id);
            else if (j.number !== undefined) externalId = String(j.number);
          } catch {
            // empty 204 ok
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
          return { id: `rcpt-gh-${intent.id}`, operationId: call.operationId, state: "confirmed", at: now(), digest: intent.digest, remoteRef: externalId };
        }
        if (resp.status >= 400 && resp.status < 500 && resp.status !== 408) {
          return { id: `rcpt-gh-${resp.status}-${intent.id}`, operationId: call.operationId, state: "rejected", at: now(), digest: intent.digest, reasonCode: `http_${resp.status}` };
        }
        return { id: `rcpt-gh-unk-${intent.id}`, operationId: call.operationId, state: "unknown", at: now(), digest: intent.digest, reasonCode: `http_${resp.status}_uncertain` };
      } catch {
        return { id: `rcpt-gh-net-${intent.id}`, operationId: call.operationId, state: "unknown", at: now(), digest: intent.digest, reasonCode: "network_error_uncertain" };
      }
    },
  };

  const feedback: Feedback = {
    ...verifiedFeedback("github", (input) => {
      if (!config.webhookSecret || input.principal.authStrength !== "signature") return null;
      const raw = config.readEnvelopeBody(input.envelope.bodyRef.id);
      return raw ? githubFeedback(input, raw) : null;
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
      if (!config.stateStore) {
        return { id: `gh-fb-${change.operationId}`, operationId: call.operationId, state: "confirmed", at: now(), digest: change.inputDigest };
      }
      const ev = change.payload;
      const key = `${ev.externalObjectId}:${ev.sourceEventId}`;
      const existing = await config.stateStore.read<FeedbackEvent>({ collection: FEEDBACK_COLLECTION, key }, call);
      if (existing) {
        return { id: `gh-fb-dup-${key}`, operationId: call.operationId, state: "confirmed", at: now(), digest: change.inputDigest, reasonCode: "deduplicated" };
      }
      await config.stateStore.commit(
        {
          preconditions: [{ collection: FEEDBACK_COLLECTION, key, expectedVersion: null }],
          mutations: [{ collection: FEEDBACK_COLLECTION, op: "put", key, value: ev }],
        },
        call,
      );
      return { id: `gh-fb-${key}`, operationId: call.operationId, state: "confirmed", at: now(), digest: change.inputDigest };
    },
  };

  return { trigger, verifier, delivery, feedback };
}

export default definePlugin<GithubPluginConfig>({
  async activate(ctx) {
    const bundle = createGithubIntegration(ctx.config);
    ctx.provide(Port.Trigger, "github" as ContributionId, bundle.trigger);
    ctx.provide(Port.RequestVerifier, "github" as ContributionId, bundle.verifier);
    ctx.provide(Port.Output, "github" as ContributionId, bundle.delivery);
    ctx.provide(Port.Feedback, "github" as ContributionId, bundle.feedback);
  },
});

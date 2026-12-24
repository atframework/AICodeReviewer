import {
  definePlugin,
  digestStructured,
  Port,
  type ContributionId,
  type Receipt,
} from "@aicr/plugin-sdk";
import type {
  Envelope,
  ProtocolReply,
  ReviewIntent,
  Route,
  Trigger,
} from "@aicr/plugin-sdk/contracts/ingress";

export interface TriggerDecodeConfig {
  readonly readEnvelopeBody: (bodyRefId: string) => Buffer | undefined;
  readonly defaultWorkspaceId?: string;
}

function parseEnvelopeJson(envelope: Envelope, readBody: (id: string) => Buffer | undefined): Record<string, unknown> {
  const raw = readBody(envelope.bodyRef.id);
  if (!raw) return {};
  return JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
}

function standardAck(receipt: Receipt): ProtocolReply {
  return {
    status: receipt.reasonCode === "deduplicated" ? 200 : 202,
    body: { accepted: true, receiptId: receipt.id, state: receipt.state, ...(receipt.reasonCode ? { reasonCode: receipt.reasonCode } : {}) },
  };
}

/**
 * GitHub Webhook Trigger (`pull_request`, `push`, `issue_comment` `/review`).
 * Accurately detects fork PRs (`isFork`), reopen cycles (`changeOpenSeq`), and explicit `/review` commands.
 */
export function createGitHubTrigger(config: TriggerDecodeConfig): Trigger {
  const defaultWs = config.defaultWorkspaceId ?? "default";
  return {
    async routes(): Promise<readonly Route[]> {
      return [{ method: "POST", path: "/webhooks/github", contentTypes: ["application/json"], maxBodyBytes: 4 * 1024 * 1024, authMode: "signature", timeoutMs: 10_000 }];
    },
    async normalize({ envelope, principal }): Promise<readonly ReviewIntent[]> {
      const event = (envelope.headers["x-github-event"] ?? "").toLowerCase();
      const delivery = envelope.headers["x-github-delivery"] ?? envelope.eventId ?? envelope.bodyRef.digest;
      const payload = parseEnvelopeJson(envelope, config.readEnvelopeBody);
      const repo = (payload["repository"] as { readonly full_name?: string } | undefined)?.full_name ?? "unknown/repo";
      const workspaceId = envelope.headers["x-aicr-workspace"] ?? defaultWs;

      if (event === "pull_request") {
        const action = String(payload["action"] ?? "");
        const pr = payload["pull_request"] as {
          readonly number?: number;
          readonly head?: { readonly sha?: string; readonly ref?: string; readonly repo?: { readonly full_name?: string } };
          readonly base?: { readonly sha?: string; readonly ref?: string; readonly repo?: { readonly full_name?: string } };
        } | undefined;
        if (!pr?.head?.sha || !["opened", "reopened", "synchronize"].includes(action)) return [];
        const sourceRepo = pr.head.repo?.full_name ?? repo;
        const isFork = sourceRepo !== repo;
        return [
          {
            sourceInstanceId: envelope.sourceInstanceId,
            sourceEventId: delivery,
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
            action: "review",
            operator: principal,
            isFork,
            payloadDigest: envelope.bodyRef.digest,
          },
        ];
      }

      if (event === "issue_comment") {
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
    async ack(receipt) {
      return standardAck(receipt);
    },
  };
}

/** Gitea / Forgejo Webhook Trigger. */
export function createGiteaTrigger(config: TriggerDecodeConfig): Trigger {
  const gh = createGitHubTrigger(config);
  return {
    async routes(): Promise<readonly Route[]> {
      return [{ method: "POST", path: "/webhooks/gitea", contentTypes: ["application/json"], maxBodyBytes: 4 * 1024 * 1024, authMode: "signature", timeoutMs: 10_000 }];
    },
    async normalize({ envelope, principal }, call) {
      const normalizedHeaders: Record<string, string> = {
        ...envelope.headers,
        "x-github-event": envelope.headers["x-gitea-event"] ?? envelope.headers["x-github-event"] ?? "",
        "x-github-delivery": envelope.headers["x-gitea-delivery"] ?? envelope.headers["x-github-delivery"] ?? envelope.bodyRef.digest,
      };
      return gh.normalize({ envelope: { ...envelope, headers: normalizedHeaders }, principal }, call);
    },
    async ack(receipt) {
      return standardAck(receipt);
    },
  };
}

/** GitLab Webhook Trigger (`Merge Request Hook`, `Push Hook`, `Note Hook`). */
export function createGitLabTrigger(config: TriggerDecodeConfig): Trigger {
  const defaultWs = config.defaultWorkspaceId ?? "default";
  return {
    async routes(): Promise<readonly Route[]> {
      return [{ method: "POST", path: "/webhooks/gitlab", contentTypes: ["application/json"], maxBodyBytes: 4 * 1024 * 1024, authMode: "token", timeoutMs: 10_000 }];
    },
    async normalize({ envelope, principal }): Promise<readonly ReviewIntent[]> {
      const kind = String(envelope.headers["x-gitlab-event"] ?? "").toLowerCase();
      const delivery = envelope.headers["x-gitlab-event-uuid"] ?? envelope.eventId ?? envelope.bodyRef.digest;
      const payload = parseEnvelopeJson(envelope, config.readEnvelopeBody);
      const repo = String((payload["project"] as { readonly path_with_namespace?: string } | undefined)?.path_with_namespace ?? "unknown/repo");
      const workspaceId = envelope.headers["x-aicr-workspace"] ?? defaultWs;

      if (kind.includes("merge request")) {
        const attrs = payload["object_attributes"] as {
          readonly iid?: number;
          readonly action?: string;
          readonly source_branch?: string;
          readonly target_branch?: string;
          readonly last_commit?: { readonly id?: string };
          readonly source_project_id?: number;
          readonly target_project_id?: number;
        } | undefined;
        if (!attrs?.last_commit?.id || !["open", "reopen", "update"].includes(attrs.action ?? "")) return [];
        return [
          {
            sourceInstanceId: envelope.sourceInstanceId,
            sourceEventId: delivery,
            workspaceId,
            repositoryId: repo,
            targetKind: "pull_request",
            targetId: String(attrs.iid ?? 0),
            changeOpenSeq: attrs.action === "reopen" ? 2 : 1,
            headRef: attrs.last_commit.id,
            ...(attrs.source_branch ? { branch: attrs.source_branch } : {}),
            ...(attrs.target_branch ? { targetBranch: attrs.target_branch } : {}),
            action: "review",
            operator: principal,
            isFork: attrs.source_project_id !== undefined && attrs.target_project_id !== undefined && attrs.source_project_id !== attrs.target_project_id,
            payloadDigest: envelope.bodyRef.digest,
          },
        ];
      }
      return [];
    },
    async ack(receipt) {
      return standardAck(receipt);
    },
  };
}

/** SVN post-commit & Perforce change-commit/shelve HTTP hook trigger. */
export function createVcsHookTrigger(config: TriggerDecodeConfig): Trigger {
  const defaultWs = config.defaultWorkspaceId ?? "default";
  return {
    async routes(): Promise<readonly Route[]> {
      return [
        { method: "POST", path: "/webhooks/svn", contentTypes: ["application/json"], maxBodyBytes: 1024 * 1024, authMode: "token", timeoutMs: 10_000 },
        { method: "POST", path: "/webhooks/p4", contentTypes: ["application/json"], maxBodyBytes: 1024 * 1024, authMode: "token", timeoutMs: 10_000 },
      ];
    },
    async normalize({ envelope, principal }): Promise<readonly ReviewIntent[]> {
      const payload = parseEnvelopeJson(envelope, config.readEnvelopeBody);
      const repo = String(payload["repositoryId"] ?? payload["repo"] ?? "");
      const revision = String(payload["revision"] ?? payload["changelist"] ?? "");
      if (!repo || !revision) return [];
      const eventId = envelope.eventId ?? digestStructured({ repo, revision, shelved: Boolean(payload["shelved"]) });
      return [
        {
          sourceInstanceId: envelope.sourceInstanceId,
          sourceEventId: eventId,
          workspaceId: envelope.headers["x-aicr-workspace"] ?? defaultWs,
          repositoryId: repo,
          targetKind: "commit",
          targetId: revision,
          ...(typeof payload["baseRevision"] === "string" ? { baseRef: payload["baseRevision"] } : {}),
          headRef: payload["shelved"] ? `@=${revision}` : revision,
          ...(typeof payload["branch"] === "string" ? { branch: payload["branch"] } : {}),
          action: "review",
          operator: principal,
          payloadDigest: envelope.bodyRef.digest,
        },
      ];
    },
    async ack(receipt) {
      return standardAck(receipt);
    },
  };
}

/** IM command trigger (WeCom, Feishu, Slack, Discord, Telegram `@aicr review <repo> <rev>`). */
export function createImCommandTrigger(config: TriggerDecodeConfig): Trigger {
  const defaultWs = config.defaultWorkspaceId ?? "default";
  return {
    async routes(): Promise<readonly Route[]> {
      return [{ method: "POST", path: "/webhooks/im/command", contentTypes: ["application/json"], maxBodyBytes: 512 * 1024, authMode: "signature", timeoutMs: 10_000 }];
    },
    async normalize({ envelope, principal }): Promise<readonly ReviewIntent[]> {
      const payload = parseEnvelopeJson(envelope, config.readEnvelopeBody);
      const text = String(payload["text"] ?? "").trim();
      const match = /^(?:@\S+\s+)?(?:\/)?(?:review|rereview)\s+(\S+)\s+(\S+)/iu.exec(text);
      if (!match) return [];
      const isRereview = /rereview/iu.test(text);
      const msgId = String(payload["messageId"] ?? envelope.eventId ?? envelope.bodyRef.digest);
      return [
        {
          sourceInstanceId: envelope.sourceInstanceId,
          sourceEventId: msgId,
          ...(isRereview ? { operationId: `im:${msgId}` } : {}),
          workspaceId: String(payload["workspaceId"] ?? defaultWs),
          repositoryId: match[1]!,
          targetKind: "manual",
          targetId: match[2]!,
          headRef: match[2]!,
          action: isRereview ? "rereview" : "review",
          operator: principal,
          payloadDigest: envelope.bodyRef.digest,
        },
      ];
    },
    async ack(receipt) {
      return standardAck(receipt);
    },
  };
}

export default definePlugin<TriggerDecodeConfig>({
  async activate(ctx) {
    ctx.provide(Port.Trigger, "github" as ContributionId, createGitHubTrigger(ctx.config));
    ctx.provide(Port.Trigger, "gitea" as ContributionId, createGiteaTrigger(ctx.config));
    ctx.provide(Port.Trigger, "gitlab" as ContributionId, createGitLabTrigger(ctx.config));
    ctx.provide(Port.Trigger, "vcs-hook" as ContributionId, createVcsHookTrigger(ctx.config));
    ctx.provide(Port.Trigger, "im-command" as ContributionId, createImCommandTrigger(ctx.config));
  },
});

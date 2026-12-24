import type { ProtocolReply, ReviewIntent, Route, Trigger } from "@aicr/plugin-sdk/contracts/ingress";

export interface SvnHookTriggerConfig {
  readonly hookPath?: string;
  readonly defaultWorkspaceId?: string;
  readonly readEnvelopeBody: (bodyRefId: string) => Buffer | undefined;
}

/**
 * SVN post-commit HTTP hook trigger (`POST /triggers/svn`), owned directly by `@aicr/plugin-vcs-svn`.
 */
export function createSvnHookTrigger(config: SvnHookTriggerConfig): Trigger {
  const defaultWs = config.defaultWorkspaceId ?? "default";
  const hookPath = config.hookPath ?? "/triggers/svn";
  return {
    async routes(): Promise<readonly Route[]> {
      return [
        {
          method: "POST",
          path: hookPath,
          contentTypes: ["application/json"],
          maxBodyBytes: 2 * 1024 * 1024,
          authMode: "token",
          timeoutMs: 10_000,
        },
      ];
    },
    async normalize({ envelope, principal }): Promise<readonly ReviewIntent[]> {
      const raw = config.readEnvelopeBody(envelope.bodyRef.id);
      const payload = raw ? (JSON.parse(raw.toString("utf8")) as Record<string, unknown>) : {};
      const rev = String(payload["revision"] ?? "");
      if (!rev) return [];
      const revNum = Number(rev);
      const baseRef = Number.isInteger(revNum) && revNum > 1 ? String(revNum - 1) : undefined;
      return [
        {
          sourceInstanceId: envelope.sourceInstanceId,
          sourceEventId: `svn:${rev}:${payload["repository"] ?? "default"}`,
          workspaceId: String(payload["workspaceId"] ?? envelope.headers["x-aicr-workspace"] ?? defaultWs),
          repositoryId: String(payload["repository"] ?? "svn/default"),
          targetKind: "commit",
          targetId: rev,
          ...(baseRef ? { baseRef } : {}),
          headRef: rev,
          action: "review",
          ...(typeof payload["author"] === "string" ? { committer: { username: payload["author"] } } : {}),
          operator: principal,
          payloadDigest: envelope.bodyRef.digest,
        },
      ];
    },
    async ack(receipt): Promise<ProtocolReply> {
      return {
        status: receipt.reasonCode === "deduplicated" ? 200 : 202,
        body: { accepted: true, provider: "svn", receiptId: receipt.id, state: receipt.state },
      };
    },
  };
}

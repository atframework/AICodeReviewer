import type { ProtocolReply, ReviewIntent, Route, Trigger } from "@aicr/plugin-sdk/contracts/ingress";

export interface P4HookTriggerConfig {
  readonly hookPath?: string;
  readonly defaultWorkspaceId?: string;
  readonly readEnvelopeBody: (bodyRefId: string) => Buffer | undefined;
}

/**
 * Perforce change-commit / shelve HTTP hook trigger (`POST /triggers/p4`), owned directly by `@aicr/plugin-vcs-p4`.
 */
export function createP4HookTrigger(config: P4HookTriggerConfig): Trigger {
  const defaultWs = config.defaultWorkspaceId ?? "default";
  const hookPath = config.hookPath ?? "/triggers/p4";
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
      const cl = String(payload["changelist"] ?? payload["change"] ?? payload["cl"] ?? "");
      if (!cl) return [];
      const shelved = Boolean(payload["shelved"]);
      return [
        {
          sourceInstanceId: envelope.sourceInstanceId,
          sourceEventId: `p4:${cl}:${shelved ? "shelved" : "committed"}`,
          workspaceId: String(payload["workspaceId"] ?? envelope.headers["x-aicr-workspace"] ?? defaultWs),
          repositoryId: String(payload["stream"] ?? payload["depot"] ?? "//depot/main"),
          targetKind: "commit",
          targetId: cl,
          ...(typeof payload["baseCl"] === "string" ? { baseRef: payload["baseCl"] } : {}),
          headRef: shelved ? `@=${cl}` : `@${cl}`,
          action: "review",
          ...(typeof payload["user"] === "string" ? { committer: { username: payload["user"] } } : {}),
          operator: principal,
          payloadDigest: envelope.bodyRef.digest,
        },
      ];
    },
    async ack(receipt): Promise<ProtocolReply> {
      return {
        status: receipt.reasonCode === "deduplicated" ? 200 : 202,
        body: { accepted: true, provider: "p4", receiptId: receipt.id, state: receipt.state },
      };
    },
  };
}

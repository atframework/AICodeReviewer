import { createSdkError, ErrorCode } from "@aicr/plugin-sdk";
import type { ProtocolReply, ReviewIntent, Route, Trigger } from "@aicr/plugin-sdk/contracts/ingress";

export interface P4HookTriggerConfig {
  readonly hookPath?: string;
  readonly defaultWorkspaceId?: string;
  readonly repositories?: readonly {
    readonly workspace: string; readonly id: string; readonly stream: string; readonly depot: string;
  }[];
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
      const workspace = payload["workspaceId"] ?? envelope.headers["x-aicr-workspace"];
      const stream = payload["stream"] ?? payload["depot"];
      const depot = payload["depot_path"];
      // The shipped change-commit script normally sends no repository. Only
      // infer one when the configured route has exactly one matching binding.
      const matches = config.repositories?.filter((repo) =>
        (workspace === undefined || workspace === repo.workspace) &&
        [stream, depot, payload["depot"]].every((hint) =>
          hint === undefined || hint === repo.id || hint === repo.stream || hint === repo.depot));
      if (matches && matches.length !== 1) throw createSdkError(ErrorCode.Denied, "errors.webhook_repository_not_authorized");
      const binding = matches?.[0];
      return [
        {
          sourceInstanceId: envelope.sourceInstanceId,
          sourceEventId: `p4:${cl}:${shelved ? "shelved" : "committed"}`,
          workspaceId: binding?.workspace ?? String(workspace ?? defaultWs),
          repositoryId: binding?.id ?? String(stream ?? depot ?? "//depot/main"),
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
      if (receipt.reasonCode === "p4_outside_view") {
        return { status: 200, body: { accepted: false, provider: "p4", state: "ignored", reasonCode: receipt.reasonCode } };
      }
      return {
        status: receipt.reasonCode === "deduplicated" ? 200 : 202,
        body: { accepted: true, provider: "p4", receiptId: receipt.id, state: receipt.state },
      };
    },
  };
}

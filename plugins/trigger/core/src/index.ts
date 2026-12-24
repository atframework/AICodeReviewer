import {
  definePlugin,
  Port,
  type ContributionId,
  type Receipt,
} from "@aicr/plugin-sdk";
import type { ProtocolReply, ReviewIntent, Route, Trigger } from "@aicr/plugin-sdk/contracts/ingress";

export interface CoreTriggerConfig {
  readonly readEnvelopeBody: (bodyRefId: string) => Buffer | undefined;
  readonly defaultWorkspaceId?: string;
}

function standardAck(provider: string, receipt: Receipt): ProtocolReply {
  return {
    status: receipt.reasonCode === "deduplicated" ? 200 : 202,
    body: { accepted: true, provider, receiptId: receipt.id, state: receipt.state },
  };
}

/**
 * Manual & Scheduled Trigger Plugin (`POST /triggers/manual`, `POST /triggers/schedule`).
 * Moves manual/cron review submission completely onto `Port.Trigger` dynamic routing.
 */
export function createManualTrigger(config: CoreTriggerConfig): Trigger {
  const defaultWs = config.defaultWorkspaceId ?? "default";
  return {
    async routes(): Promise<readonly Route[]> {
      return [{ method: "POST", path: "/triggers/manual", contentTypes: ["application/json"], maxBodyBytes: 1024 * 1024, authMode: "token", timeoutMs: 10_000 }];
    },
    async normalize({ envelope, principal }): Promise<readonly ReviewIntent[]> {
      const raw = config.readEnvelopeBody(envelope.bodyRef.id);
      const payload = raw ? (JSON.parse(raw.toString("utf8")) as Record<string, unknown>) : {};
      const headRef = String(payload["headRef"] ?? payload["revision"] ?? "");
      if (!headRef) return [];
      const eventId = String(payload["eventId"] ?? envelope.eventId ?? envelope.bodyRef.digest);
      return [
        {
          sourceInstanceId: envelope.sourceInstanceId,
          sourceEventId: eventId,
          operationId: String(payload["operationId"] ?? `manual:${eventId}`),
          workspaceId: String(payload["workspaceId"] ?? envelope.headers["x-aicr-workspace"] ?? defaultWs),
          repositoryId: String(payload["repositoryId"] ?? "default/repo"),
          targetKind: "manual",
          targetId: headRef,
          ...(typeof payload["baseRef"] === "string" ? { baseRef: payload["baseRef"] } : {}),
          headRef,
          action: payload["rereview"] ? "rereview" : "review",
          operator: principal,
          payloadDigest: envelope.bodyRef.digest,
        },
      ];
    },
    async ack(receipt) {
      return standardAck("manual", receipt);
    },
  };
}

export function createScheduleTrigger(config: CoreTriggerConfig): Trigger {
  const defaultWs = config.defaultWorkspaceId ?? "default";
  return {
    async routes(): Promise<readonly Route[]> {
      return [{ method: "POST", path: "/triggers/schedule", contentTypes: ["application/json"], maxBodyBytes: 1024 * 1024, authMode: "token", timeoutMs: 10_000 }];
    },
    async normalize({ envelope, principal }): Promise<readonly ReviewIntent[]> {
      const raw = config.readEnvelopeBody(envelope.bodyRef.id);
      const payload = raw ? (JSON.parse(raw.toString("utf8")) as Record<string, unknown>) : {};
      const headRef = String(payload["headRef"] ?? payload["revision"] ?? "HEAD");
      const eventId = String(payload["scheduleRunId"] ?? envelope.eventId ?? envelope.bodyRef.digest);
      return [
        {
          sourceInstanceId: envelope.sourceInstanceId,
          sourceEventId: eventId,
          workspaceId: String(payload["workspaceId"] ?? envelope.headers["x-aicr-workspace"] ?? defaultWs),
          repositoryId: String(payload["repositoryId"] ?? "default/repo"),
          targetKind: "scheduled",
          targetId: headRef,
          ...(typeof payload["baseRef"] === "string" ? { baseRef: payload["baseRef"] } : {}),
          headRef,
          action: "review",
          operator: principal,
          payloadDigest: envelope.bodyRef.digest,
        },
      ];
    },
    async ack(receipt) {
      return standardAck("schedule", receipt);
    },
  };
}

export default definePlugin<CoreTriggerConfig>({
  async activate(ctx) {
    ctx.provide(Port.Trigger, "manual" as ContributionId, createManualTrigger(ctx.config));
    ctx.provide(Port.Trigger, "schedule" as ContributionId, createScheduleTrigger(ctx.config));
  },
});

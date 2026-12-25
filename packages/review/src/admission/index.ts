import {
  createSdkError,
  digestStructured,
  ErrorCode,
  type WorkspaceUid,
} from "@aicr/plugin-sdk";
import type { ReviewIntent } from "@aicr/plugin-sdk/contracts/ingress";
import type { RevisionSet } from "@aicr/plugin-sdk/contracts/source";

export interface AdmissionKeys {
  readonly sourceEventKey: string;
  readonly businessDedupKey: string;
}

export function computeSourceEventKey(workspaceUid: WorkspaceUid, intent: ReviewIntent): string {
  return digestStructured([workspaceUid, intent.sourceInstanceId, intent.sourceEventId]);
}

/**
 * Compute deterministic admission & deduplication keys per docs/design/plugin-platform/operations.md:
 * - sourceEventKey isolates by workspaceUid + sourceInstanceId + sourceEventId (detects redelivery & 409 conflicts).
 * - businessDedupKey isolates by workspaceUid, authScope, target/source repo & view, change identity + openSeq,
 *   pinned base/head revisions, action, outputPolicy, and explicit rereview operationId.
 */
export function computeAdmissionKeys(input: {
  readonly workspaceUid: WorkspaceUid;
  readonly authScopeDigest: string;
  readonly intent: ReviewIntent;
  readonly revisions: RevisionSet;
  readonly outputScopeDigest?: string;
}): AdmissionKeys {
  const { workspaceUid, authScopeDigest, intent, revisions } = input;
  const sourceEventKey = computeSourceEventKey(workspaceUid, intent);
  const isExplicitRereview = intent.action === "rereview" || Boolean(intent.operationId);

  const businessDedupKey = digestStructured({
    workspaceUid,
    authScopeDigest,
    targetRepo: intent.repositoryId,
    sourceRepo: intent.sourceRepositoryId ?? intent.repositoryId,
    viewDigest: revisions.viewDigest,
    targetKind: intent.targetKind,
    targetId: intent.targetId,
    changeOpenSeq: intent.changeOpenSeq ?? 1,
    baseRevision: revisions.baseRevision ?? "",
    headRevision: revisions.headRevision,
    action: intent.action,
    outputPolicy: intent.outputPolicy ?? "default",
    outputScopeDigest: input.outputScopeDigest,
    ...(isExplicitRereview ? { operationId: intent.operationId ?? intent.sourceEventId } : {}),
  });

  return { sourceEventKey, businessDedupKey };
}

export interface SourceEventAdmissionRecord {
  readonly sourceEventKey: string;
  readonly payloadDigest: string;
  readonly runId: string;
  readonly acceptedAt: number;
}

export function checkSourceEventConflict(
  existing: SourceEventAdmissionRecord,
  incomingPayloadDigest: string,
): void {
  if (existing.payloadDigest !== incomingPayloadDigest) {
    throw createSdkError(ErrorCode.Conflict, "errors.source_event_payload_conflict", {
      args: { sourceEventKey: existing.sourceEventKey },
    });
  }
}

import {
  createSdkError,
  digestStructured,
  ErrorCode,
  type Call,
  type WorkspaceUid,
} from "@aicr/plugin-sdk";
import type { ReviewIntent } from "@aicr/plugin-sdk/contracts/ingress";
import type { StateStore } from "@aicr/plugin-sdk/contracts/storage";
import type { RevisionSet } from "@aicr/plugin-sdk/contracts/source";

export interface AdmissionKeys {
  readonly sourceEventKey: string;
  readonly businessDedupKey: string;
}

export function computeSourceEventKey(workspaceUid: WorkspaceUid, intent: ReviewIntent): string {
  const key = [workspaceUid, intent.sourceInstanceId, intent.sourceEventId];
  // A submitted changelist can legitimately touch two configured projects.
  if (intent.sourceInstanceId === "p4-hook") key.push(intent.repositoryId);
  return digestStructured(key);
}

export async function readSourceAdmission(store: StateStore, workspace: WorkspaceUid, intent: ReviewIntent,
  call: Call) {
  const collection = "admission_source_event";
  const current = await store.read<SourceEventAdmissionRecord>({ collection, key: computeSourceEventKey(workspace, intent) }, call);
  if (current || intent.sourceInstanceId !== "p4-hook") return current;
  // Pre-upgrade P4 receipts omitted the repository. Retain their payload
  // conflict checks for the original project, without blocking a second one.
  const key = digestStructured([workspace, intent.sourceInstanceId, intent.sourceEventId]);
  const legacy = await store.read<SourceEventAdmissionRecord>({ collection, key }, call);
  if (!legacy) return null;
  const run = await store.read<{ intent: ReviewIntent }>({ collection: "review_run", key: legacy.value.runId }, call);
  return run && run.value.intent.repositoryId !== intent.repositoryId ? null : legacy;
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
  /** Only signed automatic Git pushes can share a resolved commit across refs. */
  readonly pushScope?: string;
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
    // A signed tag's targetId can be the annotated tag object. Resolve it
    // before comparing changes. Independent delivery IDs retain their own receipts.
    targetId: input.pushScope && !isExplicitRereview && revisions.kind === "git" &&
      intent.targetKind === "push" && intent.action === "review" && !intent.isFork && !revisions.isFork
      ? { pushScope: input.pushScope } : intent.targetId,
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
  readonly pushRef?: string;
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

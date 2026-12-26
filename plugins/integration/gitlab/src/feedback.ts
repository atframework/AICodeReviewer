import { mentionFeedback, type InboundFeedbackInput } from "@aicr/plugin-sdk/contracts/feedback";

export function gitlabFeedback(input: InboundFeedbackInput, raw: Buffer) {
  const payload = JSON.parse(raw.toString("utf8")) as {
    object_kind?: string; event_type?: string;
    project?: { path_with_namespace?: string };
    user?: { id?: number; bot?: boolean };
    object_attributes?: {
      action?: string; id?: number; note?: string; noteable_type?: string;
      author_id?: number; created_at?: string; updated_at?: string;
      system?: boolean; internal?: boolean; confidential?: boolean;
    };
    changes?: { note?: { previous?: string } };
    issue?: { iid?: number; confidential?: boolean };
    merge_request?: { iid?: number; last_commit?: { id?: string } };
    commit?: { id?: string };
  };
  const note = payload?.object_attributes;
  if (!note || payload.object_kind !== "note" || payload.event_type === "confidential_note" ||
      payload.user?.bot || note.system || note.internal || note.confidential || payload.issue?.confidential) return null;
  const kind = note.noteable_type;
  if (kind !== "MergeRequest" && kind !== "Issue" && kind !== "Commit") return null;
  if (kind === "Issue" && payload.issue?.confidential !== false) return null;
  const action = note.action === "update" ? "edited" : note.action === "create" ? "created" : undefined;
  return mentionFeedback(input, {
    repositoryId: payload.project?.path_with_namespace, action,
    targetKind: kind === "Commit" ? "commit" : kind === "MergeRequest" ? "pull_request" : "issue",
    targetId: kind === "Commit" ? payload.commit?.id : kind === "MergeRequest" ? payload.merge_request?.iid : payload.issue?.iid,
    revision: payload.commit?.id ?? payload.merge_request?.last_commit?.id,
    messageId: note.id, body: note.note, previousBody: payload.changes?.note?.previous,
    actorId: payload.user?.id, authorId: note.author_id, timestamp: note.updated_at ?? note.created_at,
  });
}

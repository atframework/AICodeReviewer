import { mentionFeedback, type FeedbackPermissionReader, type InboundFeedbackInput } from "@aicr/plugin-sdk/contracts/feedback";

export const gitlabFeedbackPermission: FeedbackPermissionReader = async (repository, id, get) => {
  const result = await get("projects/" + encodeURIComponent(repository) + "/members/all/" + id);
  if (result.status !== 200) return result.status === 404 ? "none" : "unknown";
  const member = result.body as { id?: number; state?: string; membership_state?: string; bot?: boolean;
    expires_at?: string; access_level?: number } | null;
  if (member?.id !== Number(id) || member.state !== "active" || member.bot ||
      (member.membership_state && member.membership_state !== "active") ||
      (member.expires_at && !(Date.parse(member.expires_at) > Date.now()))) return "none";
  // members/all resolves inherited access but usually omits bot status.
  // Check the account independently before treating a project token as a person.
  const level = member.access_level ?? 0;
  if (![20, 25, 30, 40, 50].includes(level)) return "none";
  const account = await get("users/" + id);
  if (account.status !== 200) return account.status === 404 ? "none" : "unknown";
  const user = account.body as { id?: number; state?: string; locked?: boolean; bot?: boolean } | null;
  if (user?.id !== Number(id) || user.state !== "active" || user.locked || user.bot) return "none";
  if (user.bot !== false) return "unknown";
  return level >= 30 ? "write" : "read";
};

export function gitlabFeedback(input: InboundFeedbackInput, raw: Buffer) {
  const payload = JSON.parse(raw.toString("utf8")) as {
    object_kind?: string; event_type?: string;
    project?: { path_with_namespace?: string; web_url?: string };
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
  if (kind === "Issue" && payload.issue?.confidential !== false && payload.event_type !== "note") return null;
  const action = note.action === "update" ? "edited" : note.action === "create" ? "created" : undefined;
  return mentionFeedback(input, {
    repositoryId: payload.project?.path_with_namespace, repositoryUrl: payload.project?.web_url, action,
    targetKind: kind === "Commit" ? "commit" : kind === "MergeRequest" ? "pull_request" : "issue",
    targetId: kind === "Commit" ? payload.commit?.id : kind === "MergeRequest" ? payload.merge_request?.iid : payload.issue?.iid,
    revision: payload.commit?.id ?? payload.merge_request?.last_commit?.id,
    messageId: note.id, body: note.note, previousBody: payload.changes?.note?.previous,
    actorId: payload.user?.id, authorId: note.author_id, timestamp: note.updated_at ?? note.created_at,
  });
}

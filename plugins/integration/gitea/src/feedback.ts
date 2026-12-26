import { mentionFeedback, type FeedbackPermissionReader, type InboundFeedbackInput } from "@aicr/plugin-sdk/contracts/feedback";

export const giteaFeedbackPermission: FeedbackPermissionReader = async (repository, id, get) => {
  const account = await get("users/search?uid=" + id);
  if (account.status !== 200) return account.status === 404 ? "none" : "unknown";
  const users = account.body as { data?: { id?: number; login?: string; active?: boolean; login_name?: string;
    prohibit_login?: boolean; is_bot?: boolean }[] } | null;
  const user = users?.data?.find((entry) => entry.id === Number(id));
  // Gitea 1.25 serializes a zero-valued active field for non-admin callers
  // without access to private profile fields (services/convert/user.go).
  if (!user?.login || user.prohibit_login || (user.login_name && user.active === false) ||
      user.is_bot || !/^[\w.-]+$/u.test(user.login) || /^\.{1,2}$/u.test(user.login)) return "none";
  const path = "repos/" + repository.split("/").map(encodeURIComponent).join("/") + "/collaborators/" + user.login;
  const result = await get(path + "/permission");
  if (result.status !== 200) return result.status === 404 ? "none" : "unknown";
  const access = result.body as { permission?: string; user?: { id?: number } } | null;
  if (access?.user?.id !== Number(id)) return "none";
  if (["admin", "owner", "write"].includes(access.permission ?? "")) return "write";
  if (access.permission !== "read") return "none";
  const membership = await get(path);
  return membership.status === 204 ? "read" : membership.status === 404 ? "none" : "unknown";
};

export function giteaFeedback(input: InboundFeedbackInput, raw: Buffer) {
  const { headers } = input.envelope;
  const kind = headers["x-gitea-event-type"] ?? headers["x-forgejo-event-type"] ?? headers["x-gitea-event"] ?? headers["x-forgejo-event"];
  if (kind !== "issue_comment" && kind !== "pull_request_comment" && kind !== "pull_request_review_comment") return null;
  const payload = JSON.parse(raw.toString("utf8")) as {
    action?: string; is_pull?: boolean;
    sender?: { id?: number; is_bot?: boolean };
    repository?: { full_name?: string; html_url?: string };
    issue?: { number?: number; pull_request?: unknown };
    pull_request?: { number?: number; head?: { sha?: string } };
    comment?: { id?: number; user?: { id?: number }; body?: string; created_at?: string; updated_at?: string };
    review?: { id?: number; content?: string; commit_id?: string };
    changes?: { body?: { from?: string } };
  };
  if (!payload || payload.sender?.is_bot) return null;
  const { comment, review, action, sender } = payload;
  const reviewed = action === "reviewed" && kind === "pull_request_review_comment" && review;
  if (!comment && !reviewed) return null;
  const pr = payload.is_pull || payload.pull_request || payload.issue?.pull_request;
  return mentionFeedback(input, {
    repositoryId: payload.repository?.full_name, repositoryUrl: payload.repository?.html_url, action: reviewed ? "created" : action,
    targetKind: pr ? "pull_request" : "issue", targetId: payload.pull_request?.number ?? payload.issue?.number,
    revision: review?.commit_id ?? payload.pull_request?.head?.sha,
    messageId: reviewed ? review.id : comment?.id, body: reviewed ? review.content : comment?.body,
    actorId: sender?.id, authorId: reviewed ? sender?.id : comment?.user?.id,
    timestamp: comment?.updated_at ?? comment?.created_at, previousBody: payload.changes?.body?.from,
  });
}

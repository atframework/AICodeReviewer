import { mentionFeedback, type FeedbackPermissionReader, type InboundFeedbackInput } from "@aicr/plugin-sdk/contracts/feedback";

export const githubFeedbackPermission: FeedbackPermissionReader = async (repository, id, get) => {
  const account = await get("user/" + id);
  if (account.status !== 200) return account.status === 404 ? "none" : "unknown";
  const user = account.body as { id?: number; login?: string; type?: string } | null;
  if (user?.id !== Number(id) || user.type !== "User" || !user.login || !/^[\w-]+$/u.test(user.login)) return "none";
  const path = "repos/" + repository.split("/").map(encodeURIComponent).join("/") + "/collaborators/" + user.login;
  const result = await get(path + "/permission");
  if (result.status !== 200) return result.status === 404 ? "none" : "unknown";
  const access = result.body as { permission?: string; user?: { id?: number; permissions?: { push?: boolean } } } | null;
  if (access?.user?.id !== user.id) return "none";
  if (access.user.permissions?.push === true || ["admin", "maintain", "write"].includes(access.permission ?? "")) return "write";
  if (!["read", "triage", "pull"].includes(access.permission ?? "")) return "none";
  // A publicly readable repository alone does not establish membership.
  const membership = await get(path);
  return membership.status === 204 ? "read" : membership.status === 404 ? "none" : "unknown";
};

export function githubFeedback(input: InboundFeedbackInput, raw: Buffer) {
  const kind = input.envelope.headers["x-github-event"];
  if (kind !== "issue_comment" && kind !== "pull_request_review_comment" && kind !== "commit_comment") return null;
  const payload = JSON.parse(raw.toString("utf8")) as {
    action?: string;
    sender?: { id?: number; type?: string };
    repository?: { full_name?: string; url?: string };
    issue?: { number?: number; pull_request?: unknown };
    pull_request?: { number?: number; head?: { sha?: string } };
    comment?: {
      id?: number; user?: { id?: number }; body?: string;
      created_at?: string; updated_at?: string; commit_id?: string; in_reply_to_id?: number;
    };
    changes?: { body?: { from?: string } };
  };
  const comment = payload?.comment;
  if (!comment || payload.sender?.type === "Bot") return null;
  const commit = kind === "commit_comment";
  const pr = kind === "pull_request_review_comment" || payload.issue?.pull_request;
  return mentionFeedback(input, {
    repositoryId: payload.repository?.full_name, repositoryUrl: payload.repository?.url, action: payload.action,
    targetKind: commit ? "commit" : pr ? "pull_request" : "issue",
    targetId: commit ? comment.commit_id : payload.pull_request?.number ?? payload.issue?.number,
    revision: comment.commit_id ?? payload.pull_request?.head?.sha,
    messageId: comment.id, replyToId: comment.in_reply_to_id, body: comment.body, previousBody: payload.changes?.body?.from,
    actorId: payload.sender?.id, authorId: comment.user?.id, timestamp: comment.updated_at ?? comment.created_at,
  });
}

import { mentionFeedback, type InboundFeedbackInput } from "@aicr/plugin-sdk/contracts/feedback";

export function githubFeedback(input: InboundFeedbackInput, raw: Buffer) {
  const kind = input.envelope.headers["x-github-event"];
  if (kind !== "issue_comment" && kind !== "pull_request_review_comment" && kind !== "commit_comment") return null;
  const payload = JSON.parse(raw.toString("utf8")) as {
    action?: string;
    sender?: { id?: number; type?: string };
    repository?: { full_name?: string };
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
    repositoryId: payload.repository?.full_name, action: payload.action,
    targetKind: commit ? "commit" : pr ? "pull_request" : "issue",
    targetId: commit ? comment.commit_id : payload.pull_request?.number ?? payload.issue?.number,
    revision: comment.commit_id ?? payload.pull_request?.head?.sha,
    messageId: comment.id, replyToId: comment.in_reply_to_id, body: comment.body, previousBody: payload.changes?.body?.from,
    actorId: payload.sender?.id, authorId: comment.user?.id, timestamp: comment.updated_at ?? comment.created_at,
  });
}

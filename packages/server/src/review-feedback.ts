import { contentHashOf, scrubText, type AppConfig, type ReviewEvent } from "@aicr/core";
import { computeProblemFingerprint, type ManagedIssueFeedback, type ManagedReviewFeedback, type ReviewProblem } from "@aicr/outputs";
import { explicitFeedbackLabel, type feedbackLabels, type ReviewFeedbackEvent, type ReviewFeedbackStore } from "@aicr/store";
export type { ReviewFeedbackEvent } from "@aicr/store";
import type { ParsedDiff } from "@aicr/vcs";
import { compareFindings, snapshotFindings } from "./finding-continuity.js";
import { z } from "zod";
import { containsReviewCommand, type VcsWebhookConfig } from "./webhook-common.js";
import { feedbackProject, imFeedbackAccess, imReportKey } from "./im/feedback.js";
import { storedConnectionIdentity } from "./im/social-identity.js";

const positiveId = z.union([z.int().positive(), z.string().regex(/^[1-9]\d{0,19}$/u)]).transform(String);
const author = z.object({ id: positiveId, type: z.string().optional(), login: z.string().optional() });
const message = z.object({
  id: positiveId, body: z.string().max(65536).nullish(), user: author,
  created_at: z.iso.datetime({ offset: true }).optional(), updated_at: z.iso.datetime({ offset: true }).optional(),
  submitted_at: z.iso.datetime({ offset: true }).optional(), in_reply_to_id: positiveId.optional(),
});
const target = z.object({ number: positiveId });
const envelope = z.object({
  repository: z.object({ id: positiveId, full_name: z.string() }), sender: author, action: z.string(),
  issue: target.extend({ id: positiveId.optional(), pull_request: z.object({}).nullish() }).optional(), pull_request: target.optional(), comment: message.optional(), review: message.optional(),
});
type Statement = typeof feedbackLabels[number];

/** The durable receipt excludes text. A separate opt-in callback accepts eligible excerpts only. */
export interface ReviewFeedbackBinding {
  readonly namespace: string;
  readonly instance: string;
  readonly repositoryId: string;
  readonly botId: string;
  readonly botLogin: string;
  readonly authorize: (input: {
    actor: string; author: string; target: string; workspace: string; scope: string; parent?: string;
  }) => Promise<boolean>;
  readonly issueTarget?: (number: string, id: string, reference?: string) => Promise<{ scope: string; pull: number } | undefined>;
  readonly receive: (event: ReviewFeedbackEvent) => Promise<void | boolean>;
  /** Optional, separately authorized analysis of a new single-reference mention. */
  readonly analyze?: (target: ReviewFeedbackTarget, event: ReviewFeedbackEvent, text: string) => Promise<void>;
}

type Trigger = AppConfig["triggers"][number];

export interface ReviewFeedbackTarget {
  readonly triggerName: string;
  readonly workspaceId: string;
  readonly repositoryId: string;
  readonly pullNumber: number;
}

function feedbackScope(binding: ReviewFeedbackBinding, config: VcsWebhookConfig, provider: string, targetId: string) {
  return contentHashOf([binding.namespace, config.workspaceId, config.triggerName, provider,
    binding.instance, binding.repositoryId, targetId]);
}

export function bindReviewFeedback(trigger: Trigger, config: VcsWebhookConfig, store: ReviewFeedbackStore,
  current: () => boolean | Promise<boolean> = () => true, analyze?: ReviewFeedbackBinding["analyze"]): VcsWebhookConfig {
  const policy = trigger.review_feedback;
  if (!policy?.enabled || !config.webhookSecret?.trim() || !config.repoRef || config.resolveWorkspace ||
      config.repoMappings?.length || trigger.name !== config.triggerName || trigger.enabled === false ||
      config.isWorkspaceEnabled?.(config.workspaceId) === false) return config;
  const allowed = new Set(policy.allowed_user_ids);
  const project = feedbackProject(store.namespace, config.workspaceId, trigger, config.repoRef);
  return { ...config, feedback: {
    namespace: store.namespace, instance: contentHashOf([config.baseUrl ?? "https://github.com", policy.bot_id]),
    repositoryId: policy.repository_id, botId: policy.bot_id, botLogin: policy.bot_login,
    authorize: async ({ actor, author }) => (!allowed.size || (allowed.has(actor) && allowed.has(author))) && await current(),
    receive: store.receive,
    issueTarget: (number, id, reference) => store.issueTarget(issueAddress(project, number, id), reference),
    ...(analyze && policy.analysis?.mode === "shadow" ? { analyze } : {}),
  } };
}

const receipt = z.object({ id: positiveId, user: author, body: z.string() });
const source = z.object({ repository: z.object({ id: positiveId, full_name: z.string() }) });
const gitlabProject = z.object({ id: positiveId, path_with_namespace: z.string().min(1) });
const gitlabTarget = z.object({ iid: positiveId, target_project_id: positiveId });
const gitlabSource = z.object({ project: gitlabProject, object_kind: z.enum(["merge_request", "note"]),
  merge_request: gitlabTarget.optional(), object_attributes: z.unknown() });

function reportIdentity(store: ReviewFeedbackStore, config: VcsWebhookConfig, event: ReviewEvent,
  payload: unknown, runId: string, pullNumber: number, trigger: Trigger) {
  const binding = config.feedback;
  let origin = payload;
  if (event.provider === "gitlab") {
    const hook = gitlabSource.safeParse(payload);
    if (!hook.success) return;
    const { project, object_kind, object_attributes, merge_request } = hook.data;
    const mr = object_kind === "merge_request" ? gitlabTarget.safeParse(object_attributes).data : merge_request;
    if (!mr || mr.iid !== String(pullNumber) || mr.target_project_id !== project.id) return;
    origin = { repository: { id: project.id, full_name: project.path_with_namespace } };
  }
  const parsed = source.safeParse(origin);
  if (!binding || !runId || !parsed.success || parsed.data.repository.id !== binding.repositoryId ||
      parsed.data.repository.full_name !== config.repoRef || !Number.isSafeInteger(pullNumber) || pullNumber <= 0 ||
      event.targetKind !== "pull_request" || event.repoRef !== config.repoRef || event.triggerName !== config.triggerName ||
      event.workspaceId !== config.workspaceId || (event.targetRepoRef && event.targetRepoRef !== event.repoRef)) return;
  const scope = feedbackScope(binding, config, event.provider, String(pullNumber));
  const project = feedbackProject(store.namespace, event.workspaceId, trigger, event.repoRef);
  return { binding, scope, project };
}

function issueAddress(project: string, number: string, id: string) {
  return contentHashOf(["review-issue", project, number, id]);
}

export function managedIssueReceipts(store: ReviewFeedbackStore, config: VcsWebhookConfig, event: ReviewEvent,
  payload: unknown, runId: string, pullNumber: number, trigger: Trigger, channel: string, reopen: boolean) {
  const report = reportIdentity(store, config, event, payload, runId, pullNumber, trigger);
  if (!report) return {};
  if (event.provider !== "gitlab") {
    const pull = z.object({ pull_request: z.object({ number: positiveId }) }).safeParse(payload);
    if (pull.data?.pull_request.number !== String(pullNumber)) return {};
  }
  const { project, scope, binding } = report;
  const issueFeedback: ManagedIssueFeedback = {
    botId: binding.botId,
    ticket(problems, perProblem) {
      const fingerprints = problems.map(p => contentHashOf(p.fingerprint ?? computeProblemFingerprint(p)));
      const version = contentHashOf(["issue", scope, runId, channel, event.headSha, perProblem ? fingerprints[0] : null]);
      const entries = problems.map((p, i) => {
        const findingId = contentHashOf([scope, event.sourceRepoRef ?? version, p.file, p.line, p.category, p.message]);
        return { findingId, fingerprint: fingerprints[i]!,
          reference: "F-" + contentHashOf([version, findingId, i]).slice(0, 16).toUpperCase() };
      });
      return {
        references: entries.map(e => e.reference),
        async state() {
          const saved = await store.reportState(scope, version);
          if (!saved) return "absent";
          if (contentHashOf(saved.entries) !== contentHashOf(entries)) throw new Error("Issue feedback changed during retry");
          return saved.remoteId ? "confirmed" : "pending";
        },
        async reserve() {
          // Issue receipts have an independent address. They must not duplicate a summary in quality or IM joins.
          if (await store.reserve(scope, version, entries, undefined, { pull: pullNumber }) !== "reserved") {
            throw new Error("Concurrent issue feedback publication");
          }
        },
        async confirm(number, id) {
          if (!await store.confirm(scope, version, id, issueAddress(project, String(number), id))) {
            throw new Error("Issue feedback publication needs reconciliation");
          }
        },
      };
    },
  };
  return { issueFeedback, ...(reopen ? { closureReceipts: store.issueClosures(
    contentHashOf([project, scope, channel]), binding.botId) } : {}) };
}

/** Only a confirmed single-finding summary can become a reply target. The PR receipt is checked again on read. */
export function imReportRecorder(config: AppConfig, store: ReviewFeedbackStore, webhook: VcsWebhookConfig,
  event: ReviewEvent, payload: unknown, runId: string, pullNumber: number, trigger: Trigger,
  channel: AppConfig["outputs"]["channels"][number]) {
  const report = reportIdentity(store, webhook, event, payload, runId, pullNumber, trigger);
  if (!report) return;
  const destination = channel.kind === "telegram_bot" ? channel.chat_id :
    channel.kind === "feishu_app" && (channel.receive_id_type ?? "chat_id") === "chat_id" ? channel.receive_id : undefined;
  if (!destination) return;
  const matches = Object.entries(config.im?.connections ?? {}).filter(([name, connection]) =>
    connection.enabled !== false && ((channel.kind === "telegram_bot" && connection.kind === "telegram_bot" &&
      name === channel.connection) || (channel.kind === "feishu_app" && connection.kind === "feishu_app" &&
      channel.app_id === connection.app_id)) &&
    Object.values(config.im?.command_bindings ?? {}).some(binding =>
      binding.enabled && binding.connection === name && binding.commands.includes("feedback") &&
      binding.conversations.some(chat => ("id" in chat && chat.id === destination) ||
        (chat.kind === "bot_direct" && connection.kind === "telegram_bot" &&
          binding.actors.some(actor => "id" in actor && actor.id === destination))) &&
      Object.values(binding.repositories ?? {}).some(repo => repo.workspace === event.workspaceId &&
        repo.source_trigger === trigger.name && repo.repo_ref === event.repoRef)));
  if (matches.length !== 1) return;
  const identity = storedConnectionIdentity(matches[0]![1], store.namespace);
  return async (id: string, problems: readonly ReviewProblem[]) => {
    if (!id || id.length > 256 || problems.length !== 1) return;
    const problem = problems[0]!;
    try {
      await store.confirmImReport(imReportKey(identity, destination, id), report.project, report.scope, runId,
        contentHashOf(problem.fingerprint ?? computeProblemFingerprint(problem)));
    } catch {
      // The message has already been delivered. Never retry a send to repair a missing local mapping.
      console.warn("[feedback] IM receipt unavailable for direct replies");
    }
  };
}

export function managedReviewFeedback(store: ReviewFeedbackStore, config: VcsWebhookConfig, event: ReviewEvent,
  payload: unknown, runId: string, channel: string, pullNumber: number, trigger: Trigger, diff?: ParsedDiff): ManagedReviewFeedback | undefined {
  const report = reportIdentity(store, config, event, payload, runId, pullNumber, trigger);
  if (!report) return;
  const { binding, scope, project } = report;
  let ordinal = 0;
  return {
    botId: binding.botId, botLogin: binding.botLogin, repositoryId: binding.repositoryId,
    async publish(problems, send, lookup, placement) {
      const line = placement === "line" ? problems[0] : undefined;
      if (placement === "line" && (!line || problems.length !== 1)) throw new Error("Expected a single line finding");
      // Retry order can change after a checkpoint. Never consume a summary ordinal for an inline note.
      const version = contentHashOf([scope, runId, channel, event.headSha, line
        ? ["line", line.file, line.line, line.category, line.message, line.fingerprint] : ordinal++]);
      const entries = problems.map((problem, index) => {
        // A missing source cannot establish continuity across runs.
        const findingId = contentHashOf([scope, event.sourceRepoRef ?? version,
          problem.file, problem.line, problem.category, problem.message]);
        const reference = "F-" + contentHashOf([version, findingId, index]).slice(0, 16).toUpperCase();
        return { findingId, reference, fingerprint: contentHashOf(problem.fingerprint ?? computeProblemFingerprint(problem)) };
      });
      // Only the summary represents a review round for comparisons and quality denominators.
      const snapshot = !line && diff ? snapshotFindings(event, channel, diff, problems) : undefined;
      const reservation = await store.reserve(scope, version, entries, snapshot, line ? undefined : { pull: pullNumber, run: runId });
      const hasReferences = (body: string) => {
        if (line) return body.trimEnd().endsWith("\n\n" + entries[0]!.reference);
        const lines = new Set(body.split(/\r?\n/u).filter(line => line.includes('<span id="aicr-open-'))
          .map(line => line.trimEnd().split(" ").at(-1)));
        return entries.every(entry => lines.has(entry.reference));
      };
      if (reservation === "pending") {
        // The earlier writer may still be running. Never issue a second POST or PATCH here.
        const matches = (await lookup()).filter(comment => comment.scope === channel && hasReferences(comment.body));
        const id = matches.length === 1 ? String(matches[0]!.id) : undefined;
        if (!id || !await store.confirm(scope, version, id, project)) throw new Error("Review feedback publication needs reconciliation");
        return { channel, status: "published", externalId: id };
      }
      if (reservation !== "reserved") return { channel, status: "published", externalId: reservation.remoteId };
      const result = await send(entries.map(entry => entry.reference));
      const raw = z.object({ action: z.literal("updated"), comment: receipt }).safeParse(result.raw);
      const confirmed = raw.success ? raw.data.comment : receipt.safeParse(result.raw).data;
      if (result.status !== "published" || !confirmed || confirmed.id !== result.externalId ||
          confirmed.user.id !== binding.botId || !hasReferences(confirmed.body) ||
          !await store.confirm(scope, version, confirmed.id, project)) {
        throw new Error("Review feedback publication lacks a verified receipt");
      }
      return result;
    },
  };
}

function visibleText(body: string): string {
  return body.replace(/<!--[\s\S]*?(?:-->|$)/gu, " ")
    .replace(/^[ \t]*(```+|~~~+)[^\n]*\n[\s\S]*?(?:^[ \t]*\1[ \t]*$|(?![\s\S]))/gmu, " ")
    .replace(/^(?:\s*>| {4}|\t).*$/gmu, " ").replace(/`+[^`]*`+/gu, " ").trim();
}

/** Explicit statements are claims from the author, never correctness labels. */
export function parseFeedbackText(body: string, login: string, reply = false, channel: "im" | "vcs" = "im") {
  if (body.length > 65536) return { kind: "ignore" } as const;
  const text = visibleText(body);
  if (containsReviewCommand(text)) return { kind: "command" } as const;
  const names = [...text.matchAll(/(?:^|[^\p{L}\p{N}_.+@-])@([\w.-]+(?:\[bot\])?)(?![\p{L}\p{N}_-])/gu)];
  const mentioned = names.some(match => match[1]!.toLowerCase() === login.toLowerCase());
  const explicit = channel === "im" && /^aicr\s+feedback\s+/iu.test(text);
  if (!text || (!mentioned && !reply && !explicit)) return { kind: "ignore" } as const;
  const references = [...new Set(text.match(/\bF-[A-Z0-9]{6,16}\b/gu) ?? [])];
  const tokens = text.split(/\s+/u);
  if (explicit) tokens.splice(0, 2);
  else if (tokens[0]?.toLowerCase() === "@" + login.toLowerCase()) tokens.shift();
  if (references.length === 1 && tokens[0] === references[0]) tokens.shift();
  const statement: Statement = tokens.length === 1 && references.length <= 1
    ? explicitFeedbackLabel(tokens[0]) ?? "needs_review" : "needs_review";
  // A copied summary line supplies only a short code. The signed actor must state the label
  // outside the quote. Matching still requires a unique confirmed receipt for this exact PR.
  if (channel === "vcs" && !reply && mentioned && statement !== "needs_review") {
    const quoted = /^ {0,3}>[ \t]+([^> \t\r\n][^\r\n]*)\r?\n(?:[ \t]*\r?\n)?([^\r\n]+)$/u.exec(body.trimEnd());
    if (quoted && quoted[2]!.trim() === text && text.toLowerCase().startsWith("@" + login.toLowerCase() + " ")) {
      const line = quoted[1]!.trimEnd();
      const codes = line.match(/\bF-[A-Z0-9]{6,16}\b/gu) ?? [];
      if (codes.length === 1 && /^F-[A-F0-9]{16}$/u.test(codes[0]!) && line.endsWith(codes[0]!) &&
          !/<!--|-->|~~~|```/u.test(line)) {
        const combined = [...new Set([...references, codes[0]!])];
        return { kind: "feedback", references: combined,
          statement: combined.length === 1 ? statement : "needs_review" } as const;
      }
    }
  }
  return { kind: "feedback", references, statement } as const;
}

function analysisText(body: string, login: string, reference: string) {
  const line = body.trim();
  if (line !== visibleText(body) || /[\r\n]/u.test(line)) return undefined;
  const match = /^(\S+)\s+(\S+)\s+(.+)$/u.exec(line);
  if (!match || match[1]!.toLowerCase() !== "@" + login.toLowerCase() || match[2] !== reference) return undefined;
  const text = match[3]!;
  if (explicitFeedbackLabel(text) || /@|https?:\/\/|\bF-[A-Z0-9]{6,16}\b/iu.test(text) ||
      !/\p{L}/u.test(text) || /^(?:thanks?|thank you|谢谢|多谢|收到|ok|lgtm)[\s\p{P}]*$/iu.test(text) ||
      Buffer.byteLength(text) > 4096 || scrubText(text).matches.length) return undefined;
  return text;
}

const gitlabNote = z.object({
  object_kind: z.literal("note"), project: gitlabProject, project_id: positiveId.optional(),
  merge_request: gitlabTarget.extend({ id: positiveId }).optional(),
  issue: z.object({ id: positiveId, iid: positiveId, project_id: positiveId, confidential: z.literal(false).optional() }).optional(),
  user: z.object({ id: positiveId, username: z.string(), bot: z.literal(false).optional() }),
  object_attributes: z.object({
    id: positiveId, noteable_type: z.enum(["MergeRequest", "Issue"]), noteable_id: positiveId,
    project_id: positiveId, author_id: positiveId, action: z.enum(["create", "update"]),
    system: z.literal(false), internal: z.literal(false).optional(), confidential: z.literal(false).optional(),
    note: z.string().max(65536), updated_at: z.iso.datetime({ offset: true }),
  }),
});

/** A discussion id does not establish a parent note. Require a mention and resolve only verified short codes. */
function gitlabComment(payload: unknown) {
  const parsed = gitlabNote.safeParse(payload);
  if (!parsed.success) return;
  const { project, project_id, merge_request: mr, issue, object_attributes: note, user } = parsed.data;
  if ((project_id && project_id !== project.id) || note.project_id !== project.id || !!mr === !!issue) return;
  if (note.noteable_type === "MergeRequest"
    ? !mr || mr.target_project_id !== project.id || mr.id !== note.noteable_id
    : !issue || issue.project_id !== project.id || issue.id !== note.noteable_id) return;
  return { action: note.action === "create" ? "created" : "edited",
    repository: { id: project.id, full_name: project.path_with_namespace }, issue: issue ? { number: issue.iid, id: issue.id } : { number: mr!.iid, pull_request: {} },
    sender: { id: user.id, login: user.username },
    comment: { id: note.id, user: { id: note.author_id }, body: note.note, updated_at: note.updated_at } };
}

/** Called only after the HTTP entrypoint has checked the original request authentication. */
export async function interceptReviewFeedback(provider: string, name: string, payload: unknown,
  config: VcsWebhookConfig): Promise<boolean> {
  const binding = config.feedback;
  if (!binding && !config.receiveReportReply) return false;
  if (provider === "gitlab") {
    if (name !== "Note Hook" && name !== "note") return false;
    payload = gitlabComment(payload);
    name = "issue_comment";
  } else if ((provider !== "github" && provider !== "gitea" && provider !== "forgejo") ||
      !["issue_comment", "pull_request_review_comment", "pull_request_review"].includes(name)) return false;
  const result = envelope.safeParse(payload);
  if (!binding) {
    if (!result.success || !config.webhookSecret?.trim() || name !== "issue_comment") return false;
    const { action, repository, issue, comment, sender, pull_request } = result.data;
    const number = issue?.number ?? pull_request?.number;
    const time = Date.parse(comment?.updated_at ?? comment?.created_at ?? "");
    if (!comment || !number || !Number.isFinite(time) || sender.id !== comment.user.id ||
        sender.type?.toLowerCase() === "bot" || comment.user.type?.toLowerCase() === "bot" ||
        (action !== "created" && action !== "edited" && action !== "deleted")) return false;
    return config.receiveReportReply!({ repo: repository.full_name, repositoryId: repository.id, number,
      ...(!pull_request && !issue?.pull_request && issue?.id ? { issueId: issue.id } : {}),
      actor: sender.id, id: comment.id, body: comment.body ?? "", time, action });
  }
  if (!result.success || !config.webhookSecret || !config.repoRef || !binding.namespace || !binding.instance ||
    !binding.botId || !binding.botLogin || !config.workspaceId || config.resolveWorkspace || config.repoMappings?.length ||
    config.isWorkspaceEnabled?.(config.workspaceId) === false) return true;
  const row = result.data;
  const item = name === "pull_request_review" ? row.review : row.comment;
  let targetId = (name === "issue_comment" ? row.issue : row.pull_request)?.number;
  if (!item || !targetId || row.repository.id !== binding.repositoryId || row.repository.full_name !== config.repoRef ||
    [row.sender, item.user].some(actor => actor.id === binding.botId || actor.type?.toLowerCase() === "bot" ||
      actor.login?.toLowerCase() === binding.botLogin.toLowerCase())) return true;
  const deleted = row.action === "deleted" || row.action === "dismissed";
  const created = row.action === "created" || row.action === "submitted";
  if (!deleted && !created && row.action !== "edited") return true;
  let text = parseFeedbackText(item.body ?? "", binding.botLogin, !!item.in_reply_to_id, "vcs");
  if (created && text.kind === "command" && name === "issue_comment") return false;
  if (created && text.kind !== "feedback") return true;
  const issue = name === "issue_comment" && !row.issue?.pull_request && !row.pull_request ? row.issue : undefined;
  if (issue?.id) {
    // Ordinary issues and merge requests can have the same IID. Resolve via the authenticated publication only.
    const address = await binding.issueTarget?.(targetId, issue.id);
    if (!address || !Number.isSafeInteger(address.pull) || address.pull < 1 ||
        feedbackScope(binding, config, provider, String(address.pull)) !== address.scope) return true;
    if (!deleted && text.kind === "feedback") {
      const match = text.references.length === 1 && !item.in_reply_to_id
        ? await binding.issueTarget?.(targetId, issue.id, text.references[0]) : undefined;
      if (match?.scope !== address.scope) {
        if (created) return true;
        text = { kind: "ignore" };
      }
    }
    targetId = String(address.pull);
  }
  const timestamp = item.updated_at ?? item.submitted_at ?? item.created_at;
  const scope = feedbackScope(binding, config, provider, targetId);
  if (!timestamp || !Number.isFinite(Date.parse(timestamp)) || !await binding.authorize({
    actor: row.sender.id, author: item.user.id, target: targetId, workspace: config.workspaceId, scope,
    ...(item.in_reply_to_id ? { parent: item.in_reply_to_id } : {}),
  })) return true;
  const common = { scope, messageKey: contentHashOf(issue?.id ? [scope, "issue", issue.id, item.id] : [scope, name, item.id]), version: Date.parse(timestamp) };
  if (deleted || text.kind !== "feedback") {
    await binding.receive({ ...common, operation: deleted ? "delete" : "withdraw", references: [] });
    return true;
  }
  const excerpt = binding.analyze && text.statement === "needs_review" && text.references.length === 1 && !item.in_reply_to_id
    ? analysisText(item.body ?? "", binding.botLogin, text.references[0]!) : undefined;
  const event: ReviewFeedbackEvent = { ...common, operation: "record", statement: text.statement, references: text.references,
    principals: [row.sender.id, item.user.id].map(id => contentHashOf([scope, id])),
    ...(excerpt ? { analysisDigest: contentHashOf([common, excerpt]) } : {}),
    ...(item.in_reply_to_id ? { parent: item.in_reply_to_id } : {}) };
  const changed = await binding.receive(event);
  if (changed === true && excerpt && binding.analyze) {
    try {
      await binding.analyze({ triggerName: config.triggerName, workspaceId: config.workspaceId,
        repositoryId: binding.repositoryId, pullNumber: Number(targetId) }, event, excerpt);
    } catch {
      console.warn(JSON.stringify({ level: "warn", msg: "Could not queue feedback analysis." }));
    }
  }
  return true;
}

/** Fold normalized receipts in any delivery order. Deletions are terminal for immutable message IDs. */
export function projectReviewFeedback(events: readonly ReviewFeedbackEvent[], reports: readonly {
  scope: string; remoteId: string; version: string; reference: string; findingId: string; confirmed: boolean;
  kind?: "issue_comment" | "review_comment";
}[]) {
  const latest = new Map<string, ReviewFeedbackEvent>();
  for (const event of events) {
    const key = contentHashOf([event.scope, event.messageKey]);
    const old = latest.get(key);
    if (old?.operation === "delete") continue;
    if (old && event.operation !== "delete") {
      if (event.version < old.version) continue;
      if (event.version === old.version && contentHashOf(event) !== contentHashOf(old)) {
        latest.set(key, { scope: event.scope, messageKey: event.messageKey, version: event.version,
          operation: "withdraw", references: [] });
        continue;
      }
    }
    latest.set(key, event);
  }
  return [...latest.values()].filter(event => event.operation === "record").map(event => {
    const candidates = reports.filter(report => report.confirmed && report.scope === event.scope &&
      (!event.parent || (report.kind !== "issue_comment" && report.remoteId === event.parent)) &&
      (event.references.length === 1 ? report.reference === event.references[0] :
        event.references.length === 0 && !!event.parent));
    const match = candidates.length === 1 ? candidates[0] : undefined;
    return { event, ...(match ? { findingId: match.findingId, reportVersion: match.version } : {}) };
  });
}

export function targetScope(trigger: Trigger, config: VcsWebhookConfig, target: ReviewFeedbackTarget) {
  const binding = config.feedback;
  if (!binding || !trigger.review_feedback?.enabled || target.triggerName !== config.triggerName ||
      target.workspaceId !== config.workspaceId || target.repositoryId !== binding.repositoryId ||
      !Number.isSafeInteger(target.pullNumber) || target.pullNumber < 1) return;
  return feedbackScope(binding, config, trigger.kind, String(target.pullNumber));
}

export async function readFindingComparison(store: ReviewFeedbackStore, trigger: Trigger, config: VcsWebhookConfig,
  target: ReviewFeedbackTarget, previous: string, current: string) {
  const scope = targetScope(trigger, config, target);
  if (!scope || !config.repoRef) return;
  const project = feedbackProject(store.namespace, config.workspaceId, trigger, config.repoRef);
  const read = async (reference: string) => {
    const hit = await store.lookup([project], reference);
    if (hit?.scope !== scope) return;
    const report = await store.occurrences(scope, hit.version);
    if (report?.entries.some(entry => entry.reference === reference)) return report;
  };
  const [before, after] = await Promise.all([read(previous), read(current)]);
  return before && after ? compareFindings(before, after) : undefined;
}

export async function readReviewFeedback(store: ReviewFeedbackStore, trigger: Trigger, config: VcsWebhookConfig,
  target: ReviewFeedbackTarget, active?: AppConfig) {
  const scope = targetScope(trigger, config, target);
  if (!scope || !trigger.review_feedback) return [];
  const allowed = new Set(trigger.review_feedback.allowed_user_ids.map(id => contentHashOf([scope, id])));
  const [events, reports] = await Promise.all([store.events(scope), store.reports(scope)]);
  const imAccess = active && config.repoRef ? imFeedbackAccess(active, store.namespace,
    feedbackProject(store.namespace, config.workspaceId, trigger, config.repoRef), scope) : undefined;
  const visible = events.filter(event => event.imGrant ? imAccess?.(event) :
    event.principals?.length === 2 && (!allowed.size || event.principals.every(key => allowed.has(key))));
  return projectReviewFeedback(visible, reports.map(report => ({ ...report, kind: "issue_comment" as const })));
}

/** Summarize an authorized projection without publishing actor IDs or turning claims into labels. */
export function summarizeReviewFeedback(rows: ReturnType<typeof projectReviewFeedback>) {
  const findings = new Map<string, { versions: Set<string>; statements: Set<Statement>; im: number; vcs: number }>();
  let unbound = 0;
  for (const { event, findingId, reportVersion } of rows) {
    if (!findingId || !reportVersion) { unbound++; continue; }
    const group = findings.get(findingId) ?? {
      versions: new Set<string>(), statements: new Set<Statement>(), im: 0, vcs: 0,
    };
    group.versions.add(reportVersion);
    group.statements.add(event.statement ?? "needs_review");
    if (event.imGrant) group.im++;
    else group.vcs++;
    findings.set(findingId, group);
  }
  return {
    messages: rows.length, unbound, distinctFindings: findings.size,
    findings: [...findings].map(([findingId, { versions, statements, im, vcs }]) => ({
      findingId, versions: [...versions].sort(), statements: [...statements].sort(), im, vcs,
      disputed: statements.has("false_positive") && statements.has("confirmed"),
    })),
  };
}

/** Build a fresh work list from authorized rows. Model output never determines the queue or the vote count. */
export function reviewFeedbackQueue(rows: ReturnType<typeof projectReviewFeedback>) {
  const disputed = new Set(summarizeReviewFeedback(rows).findings.filter(row => row.disputed).map(row => row.findingId));
  return rows.flatMap(({ event, findingId, reportVersion }) => {
    const reasons: string[] = [];
    if (!findingId || !reportVersion) reasons.push("unbound");
    else if (disputed.has(findingId)) reasons.push("disputed");
    if (event.statement !== "confirmed") reasons.push(event.statement ?? "needs_review");
    if (!reasons.length) return [];
    return [{ messageKey: event.messageKey, version: event.version, source: event.imGrant ? "im" : "vcs",
      findingId, reportVersion, reasons }];
  });
}

import { contentHashOf, reportReply, type AppConfig, type ReviewEvent } from "@aicr/core";
import { computeProblemFingerprint, type DispatchResult, type ReviewProblem } from "@aicr/outputs";
import { explicitFeedbackLabel, type ReviewFeedbackStore } from "@aicr/store";
import { z } from "zod";
import { storedConnectionIdentity } from "./im/social-identity.js";
import type { ImFeedbackMessage } from "./im/feedback.js";

type Trigger = AppConfig["triggers"][number];
type Channel = AppConfig["outputs"]["channels"][number];
type Context = { store: ReviewFeedbackStore; runId: string; payload: unknown };

function entries(ctx: Context, event: ReviewEvent, problems: readonly ReviewProblem[]) {
  return problems.map(problem => {
    const fingerprint = contentHashOf(problem.fingerprint ?? computeProblemFingerprint(problem));
    const findingId = contentHashOf([ctx.store.namespace, event.workspaceId, ctx.runId, fingerprint]);
    return { fingerprint, findingId, reference: "F-" + findingId.slice(0, 16).toUpperCase() };
  });
}

function imScope(identity: string, chat: string) {
  return contentHashOf(["report-reply-im", identity, chat]);
}

function vcsScope(namespace: string, trigger: Trigger, repo: string, kind: "pr" | "issue", number: string) {
  return contentHashOf(["report-reply-vcs", namespace, trigger.name, trigger.kind, trigger.base_url, repo, kind, number]);
}

export function replyHint(problems: readonly ReviewProblem[]) {
  const index = problems.findIndex(row => row.needsConfirmation);
  if (index < 0) return "";
  const example = problems.length === 1 ? "误判" : "#" + (index + 1) + " 误判";
  return "\n\n仅在误判时回复本消息" + (problems.length > 1 ? "，按报告中的问题序号填写" : "") + " `" + example + "`。";
}

const id = z.union([z.int().positive(), z.string().regex(/^[1-9]\d{0,19}$/u)]).transform(String);
const repository = z.object({ repository: z.object({ id, full_name: z.string() }) });
const project = z.object({ project: z.object({ id, path_with_namespace: z.string() }) });
const comment = z.object({ id, body: z.string() });
const issue = z.object({ action: z.enum(["created", "created_consolidated", "updated_consolidated"]),
  issue: z.object({ id, number: id.optional(), index: id.optional(), iid: id.optional(), body: z.string().optional(),
    description: z.string().optional() }) });

/** A reply can only label a finding delivered to that destination. It cannot invoke commands. */
export function reportReplies(config: AppConfig, ctx: Context | undefined, event: ReviewEvent | undefined,
  trigger: Trigger | undefined, channel: Channel, pull?: number, destination?: unknown) {
  if (!ctx?.runId || !event || !trigger || trigger.enabled === false || trigger.review_feedback !== undefined ||
      event.triggerName !== trigger.name || config.workspaces.instances[event.workspaceId]?.enabled === false) return;
  const { store, runId } = ctx;
  const remember = async (scope: string, address: string, problems: readonly ReviewProblem[]) => {
    try {
      await store.rememberReply(scope, address, event.workspaceId, runId, entries(ctx, event, problems));
    } catch {
      // The platform already accepted the message. Missing metadata must never cause a second send.
      console.warn("[feedback] Unable to record a report reply target");
    }
  };
  if (channel.kind === "feishu_app" || channel.kind === "telegram_bot") {
    const destination = channel.kind === "telegram_bot" ? channel.chat_id :
      (channel.receive_id_type ?? "chat_id") === "chat_id" ? channel.receive_id : undefined;
    if (!destination) return;
    const matches = Object.entries(config.im?.connections ?? {}).filter(([name, connection]) =>
      connection.enabled !== false && (channel.kind === "telegram_bot"
        ? connection.kind === "telegram_bot" && channel.connection === name
        : connection.kind === "feishu_app" && channel.app_id === connection.app_id &&
          (!channel.tenant_key || channel.tenant_key === connection.tenant_key)));
    if (matches.length !== 1) return;
    const scope = imScope(storedConnectionIdentity(matches[0]![1], store.namespace), destination);
    return { async im(messageId: string, problems: readonly ReviewProblem[]) {
      if (messageId && messageId.length <= 256 && problems.length) {
        await remember(scope, contentHashOf([scope, messageId]), problems);
      }
    } };
  }
  if (trigger.kind !== event.provider || (!trigger.webhook_secret && !trigger.webhook_secret_env) ||
      (event.targetRepoRef && event.targetRepoRef !== event.repoRef)) return;
  const repo = repository.safeParse(ctx.payload).data?.repository;
  const gitlab = project.safeParse(ctx.payload).data?.project;
  const repoId = trigger.kind === "gitlab"
    ? (gitlab?.path_with_namespace === event.repoRef ? gitlab.id : undefined)
    : (repo?.full_name === event.repoRef ? repo.id : undefined);
  // Numeric GitLab destinations require both the project ID and the path from the authenticated event.
  if (destination !== event.repoRef && !(trigger.kind === "gitlab" && repoId && String(destination) === repoId)) return;
  return {
    references(problems: readonly ReviewProblem[]) {
      return repoId && pull ? entries(ctx, event, problems).map(row => row.reference) : undefined;
    },
    async summary(result: DispatchResult, problems: readonly ReviewProblem[]) {
      const raw = z.object({ comment }).safeParse(result.raw).data?.comment ?? comment.safeParse(result.raw).data;
      if (result.status !== "published" || !repoId || !pull || !raw || raw.id !== result.externalId) return result;
      const scope = vcsScope(store.namespace, trigger, event.repoRef, "pr", String(pull));
      const refs = entries(ctx, event, problems);
      const linked = problems.filter((_, index) => raw.body.includes(refs[index]!.reference));
      if (linked.length) await remember(scope, contentHashOf([scope, repoId]), linked);
      return result;
    },
    async issues(results: readonly DispatchResult[], problems: readonly ReviewProblem[]) {
      for (const result of results) {
        const data = issue.safeParse(result.raw).data;
        if (!data || result.status !== "published") continue;
        const number = data.issue.number ?? data.issue.iid ?? data.issue.index;
        const body = data.issue.body ?? data.issue.description;
        if (!number || !body?.startsWith("<!-- aicr:managed=problem-issue -->")) continue;
        // Consolidated Issues group by severity and can retain older findings. Never renumber a subset.
        const header = body.split(/\r?\n\r?\n/u, 1)[0]!;
        const single = /^<!-- aicr:fingerprint=(\S+) -->$/mu.exec(header)?.[1];
        const open = /^<!-- aicr:open_problems=(\S+) -->$/mu.exec(header)?.[1]?.split(",");
        const keys = single ? [single] : [...body.matchAll(/<!-- aicr:fp=(\S+) -->$/gmu)].map(match => match[1]!);
        if (!keys.length || new Set(keys).size !== keys.length ||
            (!single && (keys.length !== open?.length || !keys.every(key => open.includes(key))))) continue;
        const byKey = new Map(problems.map(p => [p.fingerprint ?? computeProblemFingerprint(p), p]));
        if (!keys.every(key => byKey.has(key))) continue;
        const linked = keys.map(key => byKey.get(key)!);
        const scope = vcsScope(store.namespace, trigger, event.repoRef, "issue", number);
        await remember(scope, contentHashOf([scope, data.issue.id]), linked);
      }
      return results;
    },
  };
}

export type SignedReply = {
  repo: string; repositoryId: string; number: string; issueId?: string; actor: string;
  id: string; body: string; time: number; action: "created" | "edited" | "deleted";
};

export async function receiveVcsReply(store: ReviewFeedbackStore, trigger: Trigger, item: SignedReply) {
  const scope = vcsScope(store.namespace, trigger, item.repo, item.issueId ? "issue" : "pr", item.number);
  const address = contentHashOf([scope, item.issueId ?? item.repositoryId]);
  const messageKey = contentHashOf([address, item.id, item.actor]);
  const lines = item.body.split(/\r?\n/u);
  const quoted = lines.filter(line => /^ {0,3}>/u.test(line));
  const codes = [...new Set(quoted.join("\n").match(/\bF-[A-F0-9]{16}\b/gu) ?? [])];
  const text = lines.filter(line => !/^ {0,3}>/u.test(line)).join("\n").trim();
  const reply = reportReply(text);
  const label = explicitFeedbackLabel(reply?.token);
  const reference = label && (item.issueId ? !codes.length : codes.length === 1 && !reply?.ordinal)
    ? await store.resolveReply(scope, address, codes[0], reply?.ordinal) : undefined;
  if (!reference && item.action === "created") return false;
  if (!reference && !(await store.hasReplyMessage(scope, messageKey))) return false;
  await store.receive({ scope, messageKey, version: item.time,
    operation: item.action === "deleted" ? "delete" : reference ? "record" : "withdraw",
    ...(reference && label ? { statement: label } : {}), references: reference ? [reference] : [] });
  return true;
}

export async function receiveImReply(store: ReviewFeedbackStore, config: AppConfig, input: ImFeedbackMessage,
  current: () => Promise<AppConfig>) {
  const { actor, conversation, deliveryKey, parentMessageId, connectionName } = input;
  const connection = config.im?.connections?.[connectionName];
  if (!connection || connection.enabled === false || !deliveryKey || deliveryKey.length > 256 ||
      (connection.kind !== "feishu_app" && connection.kind !== "telegram_bot")) return false;
  const chat = conversation?.kind === "group" ? conversation.id :
    conversation?.kind === "bot_direct" && connection.kind === "telegram_bot" ? actor?.id : undefined;
  if (!chat || !config.outputs.channels.some(channel => connection.kind === "telegram_bot"
    ? channel.kind === "telegram_bot" && channel.connection === connectionName && channel.chat_id === chat
    : channel.kind === "feishu_app" && channel.app_id === connection.app_id &&
      (!channel.tenant_key || channel.tenant_key === connection.tenant_key) &&
      (channel.receive_id_type ?? "chat_id") === "chat_id" && channel.receive_id === chat)) return false;
  const scope = imScope(storedConnectionIdentity(connection, store.namespace), chat);
  const messageKey = contentHashOf([scope, input.telegramMessageId ?? deliveryKey]);
  const recall = input.feishuRecallTime !== undefined;
  if (recall || (input.editDate !== undefined && !reportReply(input.text))) {
    if (await store.hasReplyMessage(scope, messageKey) && config === await current()) {
      await store.receive({ scope, messageKey, version: input.feishuRecallTime ?? input.editDate!, operation: "delete", references: [] });
    }
    return false;
  }
  const reply = reportReply(input.text);
  if (!reply || !parentMessageId || !actor?.id || input.signal?.aborted ||
      (connection.kind === "feishu_app" ? actor.type !== "feishu_open_id" || deliveryKey === parentMessageId :
        actor.type !== "telegram_user_id" || !input.telegramMessageId || input.parentBotId !== connection.bot_id)) return false;
  const reference = await store.resolveReply(scope, contentHashOf([scope, parentMessageId]), undefined, reply.ordinal);
  const statement = explicitFeedbackLabel(reply.token);
  if (!reference || !statement || config !== await current() || input.signal?.aborted) return false;
  await store.receive({ scope, messageKey, version: input.editDate ?? 0, operation: "record", statement, references: [reference] });
  return true;
}

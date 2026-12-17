import { contentHashOf, imGroupFeedbackText, isImFeedbackText, type AppConfig, type ImCommandBindingConfig, type ImConversation, type ImPrincipal } from "@aicr/core";
import { explicitFeedbackLabel, type ReviewFeedbackEvent, type ReviewFeedbackStore } from "@aicr/store";
import { receiveImReply } from "../report-replies.js";
import { authorizeImCommand } from "./command-service.js";
import { storedConnectionIdentity } from "./social-identity.js";

type Trigger = AppConfig["triggers"][number];

export function feedbackProject(namespace: string, workspace: string, trigger: Trigger, repo: string) {
  return contentHashOf([namespace, workspace, trigger.name, trigger.kind, trigger.base_url ?? "https://github.com",
    trigger.review_feedback?.bot_id, trigger.review_feedback?.repository_id, repo]);
}

function projects(config: AppConfig, namespace: string, binding: ImCommandBindingConfig) {
  const aliases = Object.values(binding.repositories ?? {});
  if (binding.allow_all_repositories || aliases.length > 32) return [];
  return aliases.flatMap(({ workspace, source_trigger, repo_ref }) => {
    const instance = config.workspaces.instances[workspace];
    const trigger = config.triggers.find(row => row.name === source_trigger);
    if (!trigger?.review_feedback?.enabled || trigger.enabled === false || instance?.enabled === false ||
        instance?.source_repo?.trigger !== source_trigger || instance.source_repo.repo !== repo_ref) return [];
    return [feedbackProject(namespace, workspace, trigger, repo_ref)];
  });
}

function grant(namespace: string, config: AppConfig, bindingName: string, binding: ImCommandBindingConfig) {
  const connection = config.im?.connections?.[binding.connection];
  if (!connection || connection.enabled === false || !binding.enabled || !binding.commands.includes("feedback") ||
      binding.actors.some(actor => "kind" in actor)) return;
  return contentHashOf([bindingName, binding.connection, storedConnectionIdentity(connection, namespace)]);
}

export interface ImFeedbackMessage {
  readonly connectionName: string;
  readonly text: string;
  readonly deliveryKey: string;
  readonly parentMessageId?: string;
  readonly parentBotId?: string;
  readonly telegramMessageId?: string;
  readonly editDate?: number;
  readonly feishuRecallTime?: number;
  readonly slackMessage?: boolean;
  readonly slackPreviousFeedback?: boolean;
  readonly slackDeleted?: boolean;
  readonly destinationReady?: () => boolean;
  readonly actor: ImPrincipal | undefined;
  readonly conversation: ImConversation | undefined;
  readonly signal?: AbortSignal;
  readonly deadlineAt?: number;
}

export type ImFeedbackReceiver = (config: AppConfig, input: ImFeedbackMessage) => Promise<boolean>;

export function imReportKey(identity: string, chat: string, message: string) {
  return contentHashOf(["im-report", identity, chat, message]);
}

// Both platforms can omit the sender on deletion. Recheck the recorded author's grant.
function channelSource(identity: string, chat: string, message: string, slack: boolean) {
  return contentHashOf([slack ? "slack-channel-message" : "feishu-group-message", identity, chat, message]);
}

async function recallMessage(store: ReviewFeedbackStore, config: AppConfig, input: ImFeedbackMessage,
  current: () => Promise<AppConfig>, time: number) {
  const { connectionName, conversation, deliveryKey } = input;
  const connection = config.im?.connections?.[connectionName];
  const slack = input.slackDeleted === true;
  if (!connection || connection.enabled === false || !conversation || !("id" in conversation) ||
      (slack ? connection.kind !== "slack_app" || !connection.feedback_messages || conversation.kind !== "channel"
        : connection.kind !== "feishu_app" || conversation.kind !== "group") ||
      !deliveryKey || !conversation.id || !Number.isSafeInteger(time) || time <= 0) return;
  const identity = storedConnectionIdentity(connection, store.namespace);
  const source = channelSource(identity, conversation.id, deliveryKey, slack);
  const key = contentHashOf(["im", identity, deliveryKey]);
  let row = await store.imSource(source);
  for (const [name, binding] of Object.entries(config.im?.command_bindings ?? {})) {
    if (binding.connection !== connectionName ||
        !binding.conversations.some(chat => chat.kind === conversation.kind && chat.id === conversation.id)) continue;
    const imGrant = grant(store.namespace, config, name, binding);
    if (!imGrant) continue;
    const permitted = projects(config, store.namespace, binding).sort();
    if (!permitted.length || config !== await current()) continue;
    const pendingKey = contentHashOf(["pending-edit", source, imGrant, permitted]);
    if (!row) {
      await store.deferImEdit(pendingKey, { date: time, update: 0, target: source });
      row = await store.imSource(source);
    }
    if (!row || (!slack && !row.active) || row.grant !== imGrant || row.key !== key || !row.reference ||
        !row.principals || row.principals[1] !== contentHashOf([row.scope, conversation])) continue;
    const author = row.principals[0];
    const { scope } = row;
    if (!binding.actors.some(actor => !("kind" in actor) && actor.type === (slack ? "slack_user_id" : "feishu_open_id") &&
        (!actor.expires_at || Date.parse(actor.expires_at) > Date.now()) &&
        contentHashOf([scope, actor.type, actor.id]) === author)) return;
    const report = await store.lookup(permitted, row.reference);
    if (report?.scope !== row.scope || config !== await current() || input.signal?.aborted) return;
    await store.reviseIm({ scope: row.scope, references: [row.reference], principals: row.principals,
      imGrant, messageKey: key, version: Date.now(), operation: "delete" }, source, time, 0);
    await store.clearImEdit(pendingKey, time, 0);
    return;
  }
}

/** Runs after platform verification. Never fall through to commands on an invalid feedback line. */
export function createImFeedbackReceiver(store: ReviewFeedbackStore, current: () => Promise<AppConfig>): ImFeedbackReceiver {
  return async (config, input) => {
    if (await receiveImReply(store, config, input, current)) return true;
    const { connectionName, deliveryKey, actor, conversation } = input;
    const platform = config.im?.connections?.[connectionName]?.kind;
    const text = conversation?.kind === "group" && (platform === "feishu_app" || platform === "wecom_aibot")
      ? imGroupFeedbackText(input.text) : input.text;
    if (input.slackDeleted || input.feishuRecallTime !== undefined) {
      // A deleted Slack message cannot be edited again, even if an earlier edit arrives late.
      await recallMessage(store, config, input, current, input.slackDeleted ? Number.MAX_SAFE_INTEGER : input.feishuRecallTime!);
      return true;
    }
    const editing = input.editDate !== undefined;
    if ((!editing && !isImFeedbackText(text)) ||
        !Object.values(config.im?.command_bindings ?? {}).some(b => b.enabled && b.connection === connectionName &&
          b.commands.includes("feedback"))) return false;
    if (!actor || !conversation || !deliveryKey || /^(?:sha256|payload|body):/u.test(deliveryKey)) return true;
    const match = text.length <= 128 && !/[\r\n\u2028\u2029]/u.test(text)
      ? /^aicr[ \t]+feedback[ \t]+(?:(F-[0-9A-F]{16})[ \t]+)?(\S+)$/u.exec(text.trim()) : null;
    const label = explicitFeedbackLabel(match?.[2]);
    const statement = label === "needs_review" ? undefined : label;
    if (!editing && (!match || (!statement && match[2] !== "withdraw"))) return true;
    const request = { config, connectionName, actor, conversation, command: { kind: "feedback" as const } };
    const auth = authorizeImCommand(request);
    if (auth.kind !== "authorized") return true;
    const binding = Object.entries(config.im?.command_bindings ?? {}).find(([, row]) => row === auth.binding);
    if (!binding) return true;
    const imGrant = grant(store.namespace, config, binding[0], auth.binding);
    if (!imGrant) return true;
    const connection = config.im!.connections![connectionName]!;
    const identity = storedConnectionIdentity(connection, store.namespace);
    const sourceKey = (id: string | undefined) => connection.kind === "telegram_bot" && id && /^[1-9]\d*$/u.test(id)
      ? contentHashOf(["telegram-message", identity, actor, conversation, id]) : undefined;
    const slack = connection.kind === "slack_app" && connection.feedback_messages === true && input.slackMessage === true;
    const source = slack && conversation.kind === "channel" ? channelSource(identity, conversation.id, deliveryKey, true)
      : connection.kind === "feishu_app" && conversation.kind === "group"
        ? channelSource(identity, conversation.id, deliveryKey, false) : sourceKey(input.telegramMessageId);
    const editOrder = slack ? 0 : Number(deliveryKey);
    const targetHash = (value: string) => contentHashOf(slack ? [actor, value] : value);
    const permitted = projects(config, store.namespace, auth.binding);
    if (!permitted.length) return true;
    const parentId = !match?.[1] && input.parentMessageId;
    const botReply = parentId && ((connection.kind === "telegram_bot" && input.parentBotId === connection.bot_id) ||
      (connection.kind === "feishu_app" && conversation.kind === "group" && parentId !== deliveryKey));
    const reportKey = botReply ? imReportKey(identity, "id" in conversation ? conversation.id : actor.id, parentId) : undefined;
    const replySource = source && parentId ? (input.parentBotId ? reportKey : sourceKey(parentId)) : undefined;
    const pendingKey = source && contentHashOf(["pending-edit", source, imGrant, permitted.sort()]);
    const authorized = async () => {
      if (config !== await current()) return false;
      const latest = authorizeImCommand(request);
      if (latest.kind !== "authorized" || latest.binding !== auth.binding) return false;
      input.signal?.throwIfAborted();
      if (input.deadlineAt !== undefined && Date.now() >= input.deadlineAt) throw new Error("Feedback admission timed out");
      return true;
    };
    let original = editing && source ? await store.imSource(source) : undefined;
    if (editing && original && original.grant !== imGrant) return true;
    if (editing && input.destinationReady && !input.destinationReady()) throw new Error("Feedback destination unavailable");
    if (input.editDate !== undefined && !original && source && pendingKey) {
      if (slack && !input.slackPreviousFeedback && !isImFeedbackText(text)) return true;
      if (!await authorized()) return true;
      await store.deferImEdit(pendingKey, { date: input.editDate, update: editOrder,
        target: targetHash(match?.[1] ?? replySource ?? ""), statement });
      // If the original raced the insert, both workers reconcile using the same ordered revision.
      original = await store.imSource(source);
    }
    if (editing && (!original || original.grant !== imGrant)) return true;
    const replied = !editing && replySource ? await store.imSource(replySource) : undefined;
    const parentKey = !match?.[1] && connection.kind === "feishu_app" && input.parentMessageId &&
      input.parentMessageId !== deliveryKey ? contentHashOf(["im", identity, input.parentMessageId]) :
      replied?.active ? replied.key : undefined;
    const parent = parentKey ? await store.imParent(parentKey) : undefined;
    const bot = !editing && reportKey ? await store.imReport(reportKey, permitted) : undefined;
    if (bot && parent) return true;
    const reference = original?.reference ?? match?.[1] ?? parent?.reference ?? bot?.reference;
    if (!reference || (parent && parent.grant !== imGrant)) return true;
    const report = await store.lookup(permitted, reference);
    if (!report || (parent && report.scope !== parent.scope) || (original && original.scope !== report.scope) ||
        (bot && (bot.scope !== report.scope || bot.version !== report.version))) return true;
    const pending = pendingKey ? await store.deferredImEdit(pendingKey) : undefined;
    if (!await authorized()) return true;
    const { scope } = report;
    const subject = { scope, references: [reference], imGrant,
      principals: [contentHashOf([scope, actor.type, actor.id]), contentHashOf([scope, conversation])] };
    if (input.editDate !== undefined && original && source) {
      const same = match?.[1] === reference || (replySource && replySource === original.replySource);
      await store.reviseIm({ ...subject, messageKey: original.key, version: Date.now(),
        ...(same && statement ? { operation: "record", statement } : { operation: "delete" }) },
      source, input.editDate, editOrder);
    } else {
      const matches = pending && (pending.target === targetHash(reference) ||
        (replySource && pending.target === contentHashOf(replySource)));
      await store.receiveIm({
        ...subject, messageKey: contentHashOf(["im", identity, deliveryKey]), version: Date.now(),
        operation: statement ? "record" : "withdraw",
        ...(statement ? { statement } : {}),
      }, bot ? undefined : parentKey, source ? { source, ...(replySource ? { replySource } : {}), reportReply: !!bot,
        ...(pending ? { prior: { ...pending, statement: matches ? pending.statement : undefined } } : {}) } : undefined);
    }
    if (source && pendingKey) {
      const latest = await store.deferredImEdit(pendingKey);
      if (!latest) return true;
      const row = await store.imSource(source);
      if (row?.grant !== imGrant || row.scope !== scope || row.reference !== reference || !await authorized()) return true;
      const same = latest.target === targetHash(reference) || (row.replySource && latest.target === contentHashOf(row.replySource));
      await store.reviseIm({ ...subject, messageKey: row.key, version: Date.now(),
        ...(same && latest.statement ? { operation: "record", statement: latest.statement } : { operation: "delete" }) },
      source, latest.date, latest.update);
      await store.clearImEdit(pendingKey, latest.date, latest.update);
    }
    return true;
  };
}

/** Build current exact grants once per host read. No platform user IDs are stored with the claim. */
export function imFeedbackAccess(config: AppConfig, namespace: string, project: string, scope: string) {
  const grants = new Map<string, { actors: Set<string>; chats: Set<string> }>();
  for (const [name, binding] of Object.entries(config.im?.command_bindings ?? {})) {
    const key = grant(namespace, config, name, binding);
    if (!key || !projects(config, namespace, binding).includes(project)) continue;
    const actors = new Set(binding.actors.flatMap(actor => "kind" in actor ||
      (actor.expires_at && !(Date.parse(actor.expires_at) > Date.now())) ? [] : [contentHashOf([scope, actor.type, actor.id])]));
    const chats = new Set(binding.conversations.map(chat => contentHashOf([scope, chat])));
    grants.set(key, { actors, chats });
  }
  return (event: ReviewFeedbackEvent) => {
    const access = event.imGrant && grants.get(event.imGrant);
    return !!access && !!event.principals && access.actors.has(event.principals[0]!) && access.chats.has(event.principals[1]!);
  };
}

import { contentHashOf, isImFeedbackText, type AppConfig, type ImCommandBindingConfig, type ImConversation, type ImPrincipal } from "@aicr/core";
import { feedbackLabels, type ReviewFeedbackEvent, type ReviewFeedbackStore } from "@aicr/store";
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
  readonly telegramMessageId?: string;
  readonly editDate?: number;
  readonly destinationReady?: () => boolean;
  readonly actor: ImPrincipal | undefined;
  readonly conversation: ImConversation | undefined;
  readonly signal?: AbortSignal;
  readonly deadlineAt?: number;
}

export type ImFeedbackReceiver = (config: AppConfig, input: ImFeedbackMessage) => Promise<boolean>;

/** Runs after platform verification. Never fall through to commands on an invalid feedback line. */
export function createImFeedbackReceiver(store: ReviewFeedbackStore, current: () => Promise<AppConfig>): ImFeedbackReceiver {
  return async (config, input) => {
    const { connectionName, text, deliveryKey, actor, conversation } = input;
    const editing = input.editDate !== undefined;
    if ((!editing && !isImFeedbackText(text)) ||
        !Object.values(config.im?.command_bindings ?? {}).some(b => b.enabled && b.connection === connectionName &&
          b.commands.includes("feedback"))) return false;
    if (!actor || !conversation || !deliveryKey || /^(?:sha256|payload|body):/u.test(deliveryKey)) return true;
    const match = text.length <= 128 && !/[\r\n\u2028\u2029]/u.test(text)
      ? /^aicr[ \t]+feedback[ \t]+(?:(F-[0-9A-F]{16})[ \t]+)?([a-z_]+)$/u.exec(text.trim()) : null;
    const statement = feedbackLabels.find(label => label !== "needs_review" && label === match?.[2]);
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
    const source = sourceKey(input.telegramMessageId);
    const replySource = source && !match?.[1] ? sourceKey(input.parentMessageId) : undefined;
    const original = editing && source ? await store.imSource(source) : undefined;
    if (editing && (!original || original.grant !== imGrant)) return true;
    if (editing && input.destinationReady && !input.destinationReady()) throw new Error("Feedback destination unavailable");
    const replied = !editing && replySource ? await store.imSource(replySource) : undefined;
    const parentKey = !match?.[1] && connection.kind === "feishu_app" && input.parentMessageId &&
      input.parentMessageId !== deliveryKey ? contentHashOf(["im", identity, input.parentMessageId]) :
      replied?.active ? replied.key : undefined;
    const parent = parentKey ? await store.imParent(parentKey) : undefined;
    const reference = original?.reference ?? match?.[1] ?? parent?.reference;
    if (!reference || (parent && parent.grant !== imGrant)) return true;
    const report = await store.lookup(projects(config, store.namespace, auth.binding), reference);
    if (!report || (parent && report.scope !== parent.scope) || (original && original.scope !== report.scope) ||
        config !== await current()) return true;
    const latest = authorizeImCommand(request);
    if (latest.kind !== "authorized" || latest.binding !== auth.binding) return true;
    input.signal?.throwIfAborted();
    if (input.deadlineAt !== undefined && Date.now() >= input.deadlineAt) throw new Error("Feedback admission timed out");
    const { scope } = report;
    const subject = { scope, references: [reference], imGrant,
      principals: [contentHashOf([scope, actor.type, actor.id]), contentHashOf([scope, conversation])] };
    if (input.editDate !== undefined && original && source) {
      const same = match?.[1] === reference || (replySource && replySource === original.replySource);
      await store.reviseIm({ ...subject, messageKey: original.key, version: Date.now(),
        ...(same && statement ? { operation: "record", statement } : { operation: "delete" }) },
      source, input.editDate, Number(deliveryKey));
      return true;
    }
    await store.receiveIm({
      ...subject, messageKey: contentHashOf(["im", identity, deliveryKey]), version: Date.now(),
      operation: statement ? "record" : "withdraw",
      ...(statement ? { statement } : {}),
    }, parentKey, source ? { source, ...(replySource ? { replySource } : {}) } : undefined);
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

import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";

import type { RemotePublicationOperation } from "@aicr/core";
import type { FetchLike, ResponseLike } from "./index.js";
import { isSafeHttpUrl } from "./template-engine.js";

type Provider = "github" | "gitea" | "gitlab" | "feishu" | "wecom_app" | "wecom_bot" | "webhook" | "slack_app" | "discord_bot" | "telegram_bot";
type Operation = RemotePublicationOperation;
type Request = NonNullable<Parameters<FetchLike>[1]>;

export class PublicationReconciliationError extends Error {
  constructor(readonly reason: string) {
    super(`Remote publication reconciliation: ${reason}`);
    this.name = "PublicationReconciliationError";
  }
}

function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function hash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function marker(id: string): string { return `<!-- aicr:publication=${id} -->`; }

function compactResponse(raw: unknown): Record<string, string | number> {
  const result: Record<string, string | number> = {};
  for (const key of ["id", "number", "iid", "index", "html_url", "web_url", "url", "state", "message_id", "code", "errcode", "channel", "channel_id", "ts"]) {
    const value = object(raw)[key];
    if ((typeof value === "string" && value.length <= 2048) || (typeof value === "number" && Number.isFinite(value))) result[key] = value;
  }
  const messageId = object(object(raw).data).message_id;
  if (typeof messageId === "string" && messageId.length <= 2048) result.message_id = messageId;
  const telegram = object(object(raw).result);
  if (Number.isSafeInteger(telegram.message_id) && Number.isSafeInteger(object(telegram.chat).id)) {
    result.message_id = Number(telegram.message_id);
    result.chat_id = Number(object(telegram.chat).id);
  }
  return result;
}

function response(value: NonNullable<Operation["response"]>, provider: Provider): ResponseLike {
  const raw = provider === "feishu" ? { code: 0, data: { message_id: value.data.message_id } }
    : provider === "slack_app" ? { ok: true, ...value.data }
    : provider === "telegram_bot" ? { ok: true, result: { message_id: value.data.message_id, chat: { id: value.data.chat_id } } }
    : value.data;
  return { ok: true, status: value.status, statusText: "Reconciled", json: async () => raw, text: async () => JSON.stringify(raw) };
}

function withBody(sent: ResponseLike, raw: unknown): ResponseLike {
  return { ok: sent.ok, status: sent.status, statusText: sent.statusText, ...(sent.headers ? { headers: sent.headers } : {}), json: async () => raw, text: async () => JSON.stringify(raw) };
}

function gitScope(url: URL, provider: Provider): string | undefined {
  const pattern = provider === "gitlab" ? /^(.*\/api\/v4\/projects\/[^/]+)(?:\/|$)/u
    : provider === "gitea" ? /^(.*\/api\/v1\/repos\/[^/]+\/[^/]+)(?:\/|$)/u
    : provider === "github" ? /^(.*\/repos\/[^/]+\/[^/]+)(?:\/|$)/u : undefined;
  const path = pattern?.exec(url.pathname)?.[1];
  return path && !url.username && !url.password ? `${url.origin}${path}` : undefined;
}

const current = new AsyncLocalStorage<{ journal: PublicationJournal; channel: string; call: string }>();

export function hasPublicationJournal(): boolean { return current.getStore() !== undefined; }

/** Reuse an opaque action already recorded by this logical card publication. */
export function currentPublicationActionId(): string | undefined {
  const context = current.getStore();
  return context?.journal.actionId(context.channel, context.call);
}

/** Explicitly scoped by the composite publisher; unrelated HTTP/LLM traffic is untouched. */
export function publicationFetch(fetch: FetchLike, provider: Provider, identity?: string): FetchLike {
  return (url, init) => {
    const context = current.getStore();
    return context ? context.journal.fetch(context.channel, context.call, provider, fetch, url, init ?? {}, identity) : fetch(url, init);
  };
}

export function publicationMedia(digest: string, lifetime: number, upload: () => Promise<string | undefined>) {
  const context = current.getStore();
  return context ? context.journal.media(context.channel, context.call, digest, lifetime, upload) : upload();
}

export function validateRemotePublicationOperations(value: unknown): value is readonly Operation[] {
  if (!Array.isArray(value)) return false;
  const ids = new Set<string>();
  return value.every(raw => {
    const op = object(raw);
    if (typeof op.id !== "string" || !/^[a-f0-9]{64}$/u.test(op.id) || ids.has(op.id)) return false;
    ids.add(op.id);
    if (![op.channel, op.call].every(v => typeof v === "string" && v.length > 0)
      || (op.identity !== undefined && typeof op.identity !== "string")
      || !["marker", "state", "delete", "feishu_uuid", "unqueryable"].includes(String(op.strategy))
      || !["unknown", "confirmed", "rejected"].includes(String(op.status))
      || ![op.attempts, op.reconciliations].every(v => Number.isSafeInteger(v) && Number(v) >= 0)
      || ![op.firstAttemptAt, op.updatedAt].every(v => typeof v === "number" && Number.isFinite(v))) return false;
    if (["marker", "state", "delete"].includes(String(op.strategy))) {
      if (typeof op.target !== "string" || typeof op.scope !== "string") return false;
      try {
        const target = new URL(op.target);
        if (!["http:", "https:"].includes(target.protocol) || target.username || target.password || target.search || target.hash
          || !op.target.startsWith(`${op.scope}/`)) return false;
      } catch { return false; }
    } else if (op.target !== undefined || op.scope !== undefined) return false;
    if (op.collection !== undefined && typeof op.collection !== "boolean") return false;
    if (op.strategy === "state" && !["open", "closed"].includes(String(op.expectedState))) return false;
    if (op.response !== undefined) {
      const saved = object(op.response);
      if (!Number.isInteger(saved.status) || Number(saved.status) < 200 || Number(saved.status) >= 300
        || !saved.data || typeof saved.data !== "object" || Array.isArray(saved.data)
        || Object.values(saved.data).some(v => typeof v !== "string" && typeof v !== "number")) return false;
    }
    return op.status !== "confirmed" || op.response !== undefined;
  });
}

export class PublicationJournal {
  private readonly operations: Map<string, Operation>;
  private readonly restoredIds: ReadonlySet<string>;
  private readonly checked = new Set<string>();
  private failure: unknown;

  constructor(private readonly options: {
    readonly batchId: string;
    readonly operations?: readonly Operation[];
    readonly save: (operations: readonly Operation[]) => Promise<void>;
    readonly signal?: AbortSignal;
    readonly now?: () => number;
    readonly beforeWrite?: () => Promise<void>;
  }) {
    this.operations = new Map(options.operations?.map(op => [op.id, op]));
    this.restoredIds = new Set(this.operations.keys());
  }

  private now(): number { return (this.options.now ?? Date.now)(); }

  actionId(channel: string, call: string): string | undefined {
    for (const operation of this.operations.values()) {
      if (operation.channel !== channel || operation.call !== call) continue;
      const match = /:card:(ima-[0-9a-f-]{36})$/u.exec(operation.identity ?? "");
      if (match) return match[1];
    }
    return undefined;
  }

  publishedUrl(channel: string, call: string): string | undefined {
    for (const op of this.operations.values()) {
      if (op.channel !== channel || op.call !== call || op.status !== "confirmed") continue;
      for (const key of ["html_url", "web_url"]) {
        const value = op.response?.data[key];
        if (typeof value === "string" && value) return value;
      }
    }
    return undefined;
  }

  confirmedReport(channel: string, call: string, managedIssue: boolean): Readonly<Record<string, string | number>> | undefined {
    for (const op of this.operations.values()) {
      if (op.channel !== channel || op.call !== call || op.status !== "confirmed") continue;
      const data = op.response?.data;
      if (!data) continue;
      if (managedIssue && (
        data.state === "closed" || op.expectedState === "closed" || op.strategy === "delete" ||
        (op.target && !/\/issues(?:\/\d+)?$/u.test(new URL(op.target).pathname))
      )) continue;
      if (isSafeHttpUrl(data.html_url) || isSafeHttpUrl(data.web_url) || (!managedIssue && data.id !== undefined)) return data;
    }
    return undefined;
  }
  private guard(): void {
    this.options.signal?.throwIfAborted();
    if (this.failure) throw this.failure;
  }
  private async save(op: Operation): Promise<void> {
    this.guard();
    this.operations.set(op.id, op);
    try { await this.options.save([...this.operations.values()]); } catch (error) {
      this.failure = error;
      throw error;
    }
    this.guard();
  }

  async media(channel: string, call: string, digest: string, lifetime: number, upload: () => Promise<string | undefined>) {
    this.guard();
    const id = hash([this.options.batchId, channel, call, "media-v1", digest]);
    const previous = this.operations.get(id);
    if (previous?.status === "confirmed") {
      const key = previous.response?.data.media;
      if (typeof key !== "string" || this.now() < previous.updatedAt || this.now() - previous.updatedAt >= lifetime) {
        throw new PublicationReconciliationError("media_reference_expired");
      }
      return key;
    }
    if (previous?.status === "rejected") return undefined;
    if (previous || [...this.operations.values()].some(op => op.channel === channel && op.call === call &&
      (op.status === "unknown" || op.status === "confirmed"))) {
      throw new PublicationReconciliationError("image_upload_unknown");
    }
    const op: Operation = { id, channel, call, identity: "media-v1", strategy: "unqueryable", status: "unknown",
      attempts: 1, reconciliations: 0, updatedAt: this.now(), firstAttemptAt: this.now() };
    await this.options.beforeWrite?.();
    await this.save(op);
    await this.options.beforeWrite?.();
    const key = await upload();
    if (key) await this.save({ ...op, updatedAt: this.now(), status: "confirmed", response: { status: 200, data: { media: key } } });
    else await this.save({ ...op, updatedAt: this.now(), status: "rejected" });
    return key;
  }

  async run<T>(channel: string, call: string, work: () => Promise<T>): Promise<T> {
    this.guard();
    return current.run({ journal: this, channel, call }, async () => {
      const result = await work();
      this.guard();
      if ([...this.operations.values()].some(op => op.channel === channel && op.call === call && op.status === "unknown")) {
        throw new PublicationReconciliationError("unconfirmed_write");
      }
      return result;
    });
  }

  private async reconcile(op: Operation, provider: Provider, fetch: FetchLike, headers: Request["headers"]): Promise<void> {
    const checking = { ...op, reconciliations: op.reconciliations + 1, updatedAt: this.now() };
    await this.save(checking);
    const target = new URL(op.target!);
    const deadline = this.now() + 30_000;
    const timeout = AbortSignal.timeout(30_000);
    const signal = this.options.signal ? AbortSignal.any([this.options.signal, timeout]) : timeout;
    const matches: unknown[] = [];
    for (let page = 1; page <= (op.collection ? 20 : 1); page++) {
      this.guard();
      if (this.now() > deadline) throw new PublicationReconciliationError("query_limit");
      const url = new URL(target);
      if (op.collection) {
        url.searchParams.set(provider === "gitea" ? "limit" : "per_page", "100");
        url.searchParams.set("page", String(page));
        if (/\/issues$/u.test(url.pathname)) url.searchParams.set("state", "all");
      }
      const found = await fetch(url.href, { method: "GET", signal, redirect: "error", ...(headers ? { headers } : {}) });
      this.guard();
      if (op.strategy === "delete" && found.status === 404) {
        await this.save({ ...checking, status: "confirmed", response: { status: 204, data: {} } });
        return;
      }
      if (!found.ok) throw new PublicationReconciliationError(`query_http_${found.status}`);
      const raw = await found.json();
      if (op.collection && !Array.isArray(raw)) throw new PublicationReconciliationError("invalid_query_response");
      for (const item of op.collection ? raw as unknown[] : [raw]) {
        const data = object(item);
        const bodies = [data.body, data.description, ...(Array.isArray(data.notes) ? data.notes.map(n => object(n).body) : [])];
        if (op.strategy === "marker" ? bodies.some(body => typeof body === "string" && body.includes(marker(op.id)))
          : op.strategy === "state" && data.state === op.expectedState) matches.push(item);
      }
      const next = found.headers?.get("x-next-page");
      const link = found.headers?.get("link") ?? "";
      const hasNext = /rel=["']?next\b/u.test(link) || Boolean(next?.trim());
      // Never follow a server-supplied URL with credentials. Numeric pages stay on this resource.
      if (!op.collection || (!hasNext && (raw as unknown[]).length < 100)) break;
      if (page === 20) throw new PublicationReconciliationError("query_limit");
    }
    if (matches.length !== 1) throw new PublicationReconciliationError(matches.length ? "ambiguous_marker" : "remote_write_not_found");
    const data = compactResponse(matches[0]);
    if (op.strategy === "marker" && data.id === undefined) throw new PublicationReconciliationError("invalid_remote_identity");
    await this.save({ ...checking, status: "confirmed", response: { status: 200, data } });
  }

  private restoredIssueReport(channel: string, call: string, provider: Provider, scope: string, issue: URL):
    NonNullable<Operation["response"]> | undefined {
    const collection = `${scope}/issues`;
    if (!/^\d+$/u.test(issue.href.slice(collection.length + 1)) || !issue.href.startsWith(`${collection}/`)) return undefined;
    for (const op of this.operations.values()) {
      if (!this.restoredIds.has(op.id) || op.channel !== channel || op.call !== call || op.scope !== scope ||
          op.strategy !== "marker" || op.status !== "confirmed" || op.response?.data.state === "closed") continue;
      const id = op.response?.data[provider === "gitlab" ? "iid" : "number"];
      if (op.collection ? op.target === collection && issue.href === `${collection}/${id}` : op.target === issue.href) return op.response;
    }
    return undefined;
  }

  async fetch(channel: string, call: string, provider: Provider, fetch: FetchLike, input: string, init: Request, identity?: string): Promise<ResponseLike> {
    this.guard();
    const url = new URL(input);
    const scope = gitScope(url, provider);
    // WeCom carries its credential in the query; operation identity must stay
    // stable across token refreshes or a rotation would duplicate confirmed
    // sends. Everything else in the URL is part of the request identity.
    const hashInput = provider === "wecom_app" && url.searchParams.has("access_token")
      ? (() => { const normalized = new URL(input); normalized.searchParams.delete("access_token"); return normalized.href; })()
      : provider === "telegram_bot" ? input.replace(/\/bot[^/]+/u, "/bot") : input;
    // Query pending writes before a live list changes the dispatcher's create/update branch.
    for (const op of this.operations.values()) {
      if (op.channel === channel && op.call === call && op.status === "unknown" && op.scope === scope && scope && !this.checked.has(op.id)) {
        this.checked.add(op.id);
        await this.reconcile(op, provider, fetch, init.headers);
      }
    }
    const method = (init.method ?? "GET").toUpperCase();
    if (method === "GET" || method === "HEAD") return fetch(input, init);
    const body = init.body === undefined ? {} : object(JSON.parse(init.body));
    // Label updates use the same live write permission as reports.
    if (scope && (/\/labels(?:\/[^/]+)?$/u.test(url.pathname) || (method === "PUT" && url.searchParams.has("add_labels")))) {
      await this.options.beforeWrite?.();
      this.guard();
      return fetch(input, init);
    }
    const gitlabIssue = provider === "gitlab" && /\/issues(?:\/\d+)?$/u.test(url.pathname);
    const textField = gitlabIssue && typeof body.description === "string" ? "description" : "body";
    const updatesText = method === "PATCH" || (gitlabIssue && method === "PUT");
    const hasReportText = typeof body[textField] === "string";
    let strategy: Operation["strategy"] = "unqueryable";
    let collection = false;
    if (scope && !url.search && !url.hash) {
      if (updatesText && hasReportText && body.state === undefined && body.state_event === undefined) {
        const completed = this.restoredIssueReport(channel, call, provider, scope, url);
        if (completed) return response(completed, provider);
      }
      if ((method === "POST" || updatesText) && hasReportText) {
        strategy = "marker";
        collection = method === "POST";
      } else if (method === "PATCH" && ["open", "closed"].includes(String(body.state))) strategy = "state";
      else if (method === "DELETE") strategy = "delete";
    }
    if (provider === "feishu") strategy = "feishu_uuid";
    const { uuid: _uuid, timestamp: _timestamp, sign: _sign, ...stableBody } = body;
    const id = hash([this.options.batchId, channel, call, method, hashInput, stableBody, identity ?? null]);
    const existing = this.operations.get(id);
    if (existing?.status === "confirmed") return response(existing.response!, provider);
    const wecomImage = (provider === "wecom_app" || provider === "wecom_bot") && body.msgtype === "image";
    // A rejected image may already have been replaced with a text part.
    if (wecomImage && existing?.status === "rejected" && existing.response) return response(existing.response, provider);
    if (["slack_app", "discord_bot", "telegram_bot"].includes(provider)
      && [...this.operations.values()].some(op => op.channel === channel && op.call === call && op.status === "rejected")) {
      // A crash after an explicit rejection does not authorize another POST.
      // Timed reply retries have their own durable outbox due time.
      throw new PublicationReconciliationError("publisher_previously_rejected");
    }
    // One message per logical send: a confirmed write blocks changed bodies.
    // WeCom application parts and bot reminders have separate send identities;
    // only a changed body under the SAME identity blocks for these providers.
    // Feishu/webhook keep the strict one-message-per-call rule.
    const blocksConfirmed = (op: Operation): boolean => op.identity === "media-v1" ? false : provider === "wecom_app" || provider === "wecom_bot"
      ? (op.identity ?? undefined) === (identity ?? undefined)
      : true;
    if (["feishu", "webhook", "wecom_app", "wecom_bot", "slack_app", "discord_bot", "telegram_bot"].includes(provider)
      && [...this.operations.values()].some(op => op.channel === channel && op.call === call && op.status === "confirmed"
        && blocksConfirmed(op))) {
      throw new PublicationReconciliationError("request_changed_after_confirmed_write");
    }
    // A changed renderer/recipient must never turn an uncertain IM send into a new message.
    if ([...this.operations.values()].some(op => op.channel === channel && op.call === call && op.status === "unknown" && op.id !== id)) {
      throw new PublicationReconciliationError("request_changed_after_unknown_write");
    }
    if (existing?.status === "unknown") {
      if (strategy !== "feishu_uuid") throw new PublicationReconciliationError("publisher_cannot_reconcile");
      // Official UUID validity is one hour. Leave a minute for transport/clock margins.
      if (this.now() < existing.firstAttemptAt || this.now() - existing.firstAttemptAt >= 59 * 60_000) {
        throw new PublicationReconciliationError("idempotency_window_expired");
      }
    }
    const op: Operation = {
      id, channel, call, strategy, status: "unknown",
      ...(identity !== undefined ? { identity } : {}),
      ...(scope && strategy !== "unqueryable" ? { scope, target: `${url.origin}${url.pathname}`, collection } : {}),
      ...(strategy === "state" ? { expectedState: String(body.state) } : {}),
      attempts: (existing?.attempts ?? 0) + 1,
      reconciliations: (existing?.reconciliations ?? 0) + (existing?.status === "unknown" ? 1 : 0),
      firstAttemptAt: existing?.firstAttemptAt ?? this.now(), updatedAt: this.now(),
    };
    let outgoing = init;
    if (strategy === "marker") outgoing = { ...init, body: JSON.stringify({ ...body, [textField]: `${body[textField]}\n\n${marker(id)}` }) };
    if (strategy === "feishu_uuid") outgoing = { ...init, body: JSON.stringify({ ...body, uuid: id.slice(0, 48) }) };
    await this.options.beforeWrite?.();
    await this.save(op); // Write-ahead intent, fenced by the batch lease.
    this.checked.add(id);
    await this.options.beforeWrite?.();
    const signal = this.options.signal && outgoing.signal ? AbortSignal.any([this.options.signal, outgoing.signal]) : this.options.signal ?? outgoing.signal;
    const sent = await fetch(input, { ...outgoing, redirect: "error", ...(signal ? { signal } : {}) });
    this.guard();
    if (!sent.ok) {
      if (sent.status >= 400 && sent.status < 500 && sent.status !== 408) await this.save({ ...op, status: "rejected", updatedAt: this.now() });
      return sent;
    }
    const raw = sent.status === 204 ? {} : await sent.json();
    this.guard();
    if (strategy === "marker" && compactResponse(raw).id === undefined) throw new PublicationReconciliationError("invalid_write_response");
    if (provider === "feishu" && (object(raw).code !== 0 || typeof object(object(raw).data).message_id !== "string")) {
      // Only explicit token rejections authorize the client's token-refresh retry.
      if ([99991663, 99991671].includes(Number(object(raw).code))) await this.save({ ...op, status: "rejected", updatedAt: this.now() });
      return withBody(sent, raw);
    }
    if (strategy === "unqueryable") {
      const data = object(raw);
      if (provider === "slack_app" || provider === "telegram_bot" || provider === "discord_bot") {
        if ((provider === "slack_app" || provider === "telegram_bot") && data.ok === false) {
          const ambiguous = provider === "slack_app" ? ["internal_error", "fatal_error", "service_unavailable"].includes(String(data.error)) : Number(data.error_code) >= 500;
          if (!ambiguous) await this.save({ ...op, status: "rejected", updatedAt: this.now() });
          return withBody(sent, raw);
        }
        const target = provider === "telegram_bot" ? object(data.result) : data;
        const valid = provider === "slack_app" ? data.ok === true && typeof data.ts === "string" && /^\d+\.\d+$/u.test(data.ts) && data.channel === body.channel
          : provider === "discord_bot" ? typeof data.id === "string" && /^[1-9][0-9]*$/u.test(data.id) && data.channel_id === url.pathname.split("/").at(-2)
          : data.ok === true && Number.isSafeInteger(target.message_id) && Number(target.message_id) > 0 && Number.isSafeInteger(object(target.chat).id) && String(object(target.chat).id) === String(body.chat_id);
        if (!valid) throw new PublicationReconciliationError("invalid_write_response");
      }
      if (wecomImage) {
        if (!Number.isInteger(data.errcode)) throw new PublicationReconciliationError("invalid_write_response");
        const errcode = Number(data.errcode);
        if (errcode !== 0 && !(provider === "wecom_app" && [40014, 42001].includes(errcode))) {
          await this.save({ ...op, status: "rejected", updatedAt: this.now(), response: { status: sent.status, data: { errcode } } });
          return withBody(sent, raw);
        }
      }
      if ((data.code !== undefined && data.code !== 0) || (data.errcode !== undefined && data.errcode !== 0)) {
        // WeCom answers business rejections with HTTP 200; recording them as
        // rejected (like Feishu token codes) keeps later retries legal while
        // webhook providers stay fail-closed unknown.
        if (provider === "wecom_app") await this.save({ ...op, status: "rejected", updatedAt: this.now() });
        return withBody(sent, raw);
      }
    }
    await this.save({ ...op, status: "confirmed", updatedAt: this.now(), response: { status: sent.status, data: compactResponse(raw) } });
    return withBody(sent, raw);
  }
}

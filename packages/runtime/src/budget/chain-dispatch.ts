import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

import { createSdkError, digestStructured, ErrorCode, RetryClass, SdkError, type Call } from "@aicr/plugin-sdk";
import type { ModelReply, ModelRequest } from "@aicr/plugin-sdk/contracts/model";
import type { StateStore } from "@aicr/plugin-sdk/contracts/storage";

import type { ModelCandidate, PoolPolicies, ResolvedModelChain } from "../config/model-chains.js";
import { computeRetryDelayMs, SharedRetryBudget } from "../guard/loop-guard.js";
import { BACKGROUND_MODEL_DEFERRED } from "./background-budget.js";
import { admitRetry, cleanupBackgroundRetries, decodeReply, encodeReply, openDecision, replyKey } from "./model-retry.js";
import { SubscriptionPools, type PoolDemand } from "./subscription-pools.js";

export interface ChainDispatch {
  readonly chains: Readonly<Record<string, ResolvedModelChain>>;
  readonly pools: Readonly<Record<string, string>>;
  readonly policies: PoolPolicies;
  readonly maxAttempts: number;
  readonly guardAttempts: number;
}

export function poolKey(pool?: string) {
  return pool ? "model-gateway:pool:" + pool : "model-gateway:default";
}

interface Resume {
  logicalCallId: string;
  previousRequest?: ModelRequest;
  sendDeadlineMs?: number;
  runId?: string | undefined;
  readReply?: (key: string, call: Call) => Promise<string | undefined>;
  saveReply?: (key: string, body: string, call: Call) => Promise<void>;
  beforeReplay?: (call: Call) => Promise<void> | void;
}

/** Classifiers, selectors and background work use a single bounded retry
 * loop. Graph nodes share its journal and yield their slots during backoff. */
export async function dispatchChain(request: ModelRequest, call: Call, options: {
  config: ChainDispatch;
  demand: PoolDemand;
  stateStore: StateStore;
  now: () => number;
  gatewayPool?: (binding: string) => string | undefined;
  resume?: Resume;
  acquireSlot?: () => Promise<(() => Promise<void>) | undefined> | undefined;
  checkReply?: (reply: ModelReply) => void;
  send: (candidate: ModelCandidate, attempt: number, depth: number, correcting: boolean, sendId: string) => Promise<ModelReply>;
}): Promise<ModelReply> {
  const { config, demand, now, stateStore, resume } = options;
  const chain = config.chains[request.modelRef];
  const candidates = chain?.candidates ?? [{ binding: request.modelRef }];
  const limit = Math.min(config.guardAttempts, chain?.maxAttempts ?? config.maxAttempts);
  const subscription = new SubscriptionPools(stateStore, now);
  const retry = new SharedRetryBudget(stateStore, { now });
  const poolFor = (alias: string) => config.pools[alias] ?? options.gatewayPool?.(alias);
  const prefix = resume?.runId ? resume.runId + ":short:" : "";
  const logicalCallId = prefix + digestStructured([call.scope.workspaceUid ?? call.scope.workspaceId, resume?.logicalCallId]);
  if (resume && !resume.runId) await cleanupBackgroundRetries(stateStore, call, now());
  const fingerprint = (value: ModelRequest) => digestStructured([value, candidates, candidates.map(({ binding }) => poolFor(binding))]);
  const journal = resume ? await openDecision(stateStore, call, {
    logicalCallId, binding: fingerprint(request),
    turn: 1, maxAttempts: limit, deadlineMs: Math.min(call.deadlineMs, resume.sendDeadlineMs ?? Infinity),
  }, resume.runId ? undefined : now(), resume.previousRequest ? fingerprint(resume.previousRequest) : undefined) : undefined;
  // A background job lease can expire many times during one provider pause.
  // It limits this worker, never the durable decision's total attempts.
  const deadline = demand.background ? call.deadlineMs : journal?.deadlineMs ?? call.deadlineMs;
  const saved = journal?.saved;
  let attempts = saved?.attempt ?? 0;
  let poolWaits = saved?.poolWaits ?? 0;
  let depth = saved?.modelIndex ?? 0;
  let last: unknown;
  let correction = saved?.correction;
  const persist = (status: Parameters<NonNullable<typeof journal>["save"]>[0]["status"], notBeforeMs = 0,
    detail?: { sendId: string; sentAt: number } | { poolWaits: number }) =>
    journal?.save({ attempt: attempts, nodeSends: attempts, modelIndex: depth, status, notBeforeMs, ...(correction ? { correction } : {}), ...detail });
  const failed = () => createSdkError(ErrorCode.TransportError, "errors.review_model_decision_failed", { retryClass: RetryClass.Permanent });
  const deferred = () => createSdkError(ErrorCode.QuotaExceeded, BACKGROUND_MODEL_DEFERRED);
  const wait = async (until: number) => {
    if (demand.background && until >= deadline) throw deferred();
    if (until >= deadline) throw createSdkError(ErrorCode.Timeout, "errors.review_model_retry_unavailable");
    const remaining = until - now();
    if (remaining > 0) await delay(remaining, undefined, { signal: call.signal });
  };
  const backoff = (until: number) => Math.max(now(), until) +
    computeRetryDelayMs({ retryOrdinal: attempts, baseMs: 500, capMs: 15_000 });

  // Only a settled, verifiable result can be corrected. Keep the original
  // receipt and cumulative send count across retries and lease changes.
  const accepted = async (reply: ModelReply, sendId: string) => {
    if (!options.checkReply) return true;
    try {
      options.checkReply(reply);
      return true;
    } catch (error) {
      if (!(error instanceof SdkError) || error.code !== ErrorCode.InvalidContract ||
        !demand.background || correction || attempts >= limit || reply.toolCalls.length ||
        !["stop", "length"].includes(reply.finishReason)) throw error;
      if (reply.usage?.usageMissing || reply.usage?.costMicros === undefined) {
        throw createSdkError(ErrorCode.Conflict, "errors.model_cost_unconfirmed");
      }
      correction = { originalSendId: sendId, reason: error.messageKey };
      journal?.note({ status: "failed", attempt: attempts, modelIndex: depth, reason: error.messageKey });
      await persist("ready");
      return false;
    }
  };
  if (saved?.status === "failed") throw failed();
  if (saved?.status === "sending" || saved?.status === "settled") {
    call.signal.throwIfAborted();
    await resume?.beforeReplay?.(call);
    const prior = saved.sendId ? await resume?.readReply?.(replyKey(saved.sendId), call) : undefined;
    if (prior) {
      if (saved.status === "sending" && saved.sendId && saved.sentAt !== undefined) {
        await persist("settled", 0, { sendId: saved.sendId, sentAt: saved.sentAt });
      }
      const replay = decodeReply(prior);
      if (await accepted(replay, saved.sendId!)) return replay;
    } else {
      // A lost lease between provider completion and storing the body leaves
      // the charge uncertain. Retain the sending record so a late receipt
      // can still be reconciled by ID. Never spend a second correction here.
      if (saved.status === "sending" && demand.background) {
        throw createSdkError(ErrorCode.Conflict, "errors.model_cost_unconfirmed", { retryClass: RetryClass.Permanent });
      }
      if (saved.status === "settled") throw createSdkError(ErrorCode.NotFound, "errors.review_node_checkpoint_missing");
      journal!.note({ attempt: attempts, modelIndex: depth, status: "interrupted", reason: "lease_lost" });
      if (attempts >= limit) {
        await persist("failed");
        throw failed();
      }
      const permit = await retry.tryConsume(poolKey(poolFor(candidates[depth]!.binding)), call);
      const until = backoff(permit.notBeforeMs);
      if (!permit.allowed || (!demand.background && until >= deadline)) {
        await persist("failed", until);
        throw failed();
      }
      await persist("waiting_retry", until);
      await wait(until);
    }
  } else if (saved?.notBeforeMs) {
    if (demand.background && saved.status === "ready" && saved.notBeforeMs > now()) throw deferred();
    await wait(saved.notBeforeMs);
  }

  const advance = async (next: number, reason: string, skipCurrent: boolean) => {
    for (let index = depth + (skipCurrent ? 0 : 1); index < next; index++) {
      journal?.note({ status: "skipped", modelIndex: index, attempt: attempts, reason });
    }
    depth = next;
    await persist("ready");
  };
  while (depth < candidates.length && attempts < limit && now() < deadline) {
    call.signal.throwIfAborted();
    const candidate = candidates[depth]!;
    const pool = poolFor(candidate.binding);
    const key = poolKey(pool);
    const independent = candidates.findIndex(({ binding }, index) => index > depth && poolFor(binding) !== pool);
    const cooldown = await retry.cooldownUntil(key, call);
    if (cooldown > now()) {
      if (independent >= 0) {
        await advance(independent, "active_cooldown", true);
        continue;
      }
      if (cooldown >= deadline || demand.background) {
        journal?.note({ status: "skipped", modelIndex: depth, attempt: attempts, reason: "active_cooldown" });
        await persist(demand.background ? "ready" : "failed", cooldown);
        if (demand.background) throw deferred();
        throw createSdkError(ErrorCode.RateLimited, "errors.review_model_retry_unavailable");
      }
      await persist("waiting_retry", cooldown);
      await wait(cooldown);
      continue;
    }
    let ticket: Awaited<ReturnType<SubscriptionPools["acquire"]>> | undefined;
    let poolPausedUntil = 0;
    let failure: unknown;
    let release = await options.acquireSlot?.();
    try {
      if (release && await retry.cooldownUntil(key, call) > now()) continue;
      ticket = pool ? await subscription.acquire(pool, config.policies[pool], demand, call, async (pause) => {
        await release?.();
        release = undefined;
        await pause();
        release = await options.acquireSlot?.();
        return retry.cooldownUntil(key, call);
      }) : undefined;
      if (ticket?.blocked) {
        if (independent >= 0 && !(demand.background && ticket.reason === "pool_busy")) {
          await advance(independent, ticket.reason, true);
          continue;
        }
        if (!demand.background && ticket.reason === "pool_busy") {
          const until = SubscriptionPools.busyRetryAt(now(), ++poolWaits);
          if (until < deadline) {
            await release?.().catch(() => {});
            release = undefined;
            await persist("waiting_retry", until, { poolWaits });
            await wait(until);
            continue;
          }
        }
        if (!demand.background && ticket.until > now() && ticket.until < deadline &&
            (ticket.reason === "rate_limit" || ticket.reason === "concurrency_limit")) {
          await retry.rememberCooldown(key, call, ticket.until - now());
          continue;
        }
        journal?.note({ status: "skipped", modelIndex: depth, attempt: attempts, reason: ticket.reason });
        await persist(demand.background ? "ready" : "failed", ticket.until);
        if (demand.background) throw deferred();
        throw createSdkError(ErrorCode.RateLimited, "errors.review_model_retry_unavailable");
      }
      const send = { sendId: randomUUID(), sentAt: now() };
      if (now() >= deadline) throw createSdkError(ErrorCode.Timeout, "errors.review_model_retry_unavailable");
      if (resume?.runId && !demand.background && !await admitRetry(stateStore, call, resume.runId, logicalCallId, attempts + 1)) {
        await persist("failed");
        throw createSdkError(ErrorCode.QuotaExceeded, "errors.review_model_retry_unavailable");
      }
      attempts++;
      await persist("sending", 0, send);
      if (now() >= deadline || call.signal.aborted) {
        attempts--;
        await persist(demand.background ? "ready" : "failed");
        call.signal.throwIfAborted();
        if (demand.background) throw deferred();
        throw createSdkError(ErrorCode.Timeout, "errors.review_model_retry_unavailable");
      }
      let reply: ModelReply | undefined;
      try {
        reply = await options.send(candidate, attempts, depth, !!correction, send.sendId);
      } catch (error) {
        failure = last = error;
      }
      if (reply) {
        if (resume?.saveReply) await resume.saveReply(replyKey(send.sendId), encodeReply(reply), call);
        await persist("settled", 0, send);
        if (await accepted(reply, send.sendId)) return reply;
        continue;
      }
    } finally {
      await release?.().catch(() => {});
      if (ticket && !ticket.blocked) poolPausedUntil = await ticket.finish(failure);
    }
    call.signal.throwIfAborted();
    if (failure instanceof SdkError && failure.messageKey === "errors.model_cost_unconfirmed") throw failure;
    if (failure instanceof SdkError && failure.messageKey === BACKGROUND_MODEL_DEFERRED) {
      attempts--;
      await persist("ready");
      throw failure;
    }
    const reason = failure instanceof SdkError ? failure.args["reasonCode"] : undefined;
    const code = String(reason ?? (failure instanceof SdkError ? failure.code : ErrorCode.InternalError));
    journal?.note({ status: "failed", modelIndex: depth, attempt: attempts, reason: code });
    if (!(failure instanceof SdkError) || (failure.retryClass !== RetryClass.Transient && failure.retryClass !== RetryClass.Quota)) {
      await persist("failed");
      throw failure;
    }
    if (reason !== "model_unavailable") {
      await retry.rememberCooldown(key, call, Math.max(SubscriptionPools.retryDelay(failure), poolPausedUntil - now()));
    }
    if (attempts >= limit || correction) break;
    if (reason === "model_unavailable" || reason === "quota_exhausted" ||
        ((reason === "rate_limit" || reason === "concurrency_limit") && independent >= 0)) {
      const next = reason === "model_unavailable" ? depth + 1 : independent;
      if (next < 0 || next >= candidates.length) break;
      await advance(next, code, false);
      continue;
    }
    const permit = await retry.tryConsume(key, call);
    const until = backoff(permit.notBeforeMs);
    if (independent >= 0 && (!permit.allowed || until >= deadline ||
        (failure.code !== ErrorCode.RateLimited && limit - attempts === 1))) {
      await advance(independent, code, false);
      continue;
    }
    if (!permit.allowed || (until >= deadline && !demand.background)) break;
    await persist("waiting_retry", until);
    await wait(until);
  }
  if (demand.background && attempts < limit && last instanceof SdkError && last.args["reasonCode"] === "quota_exhausted") {
    await persist("ready");
    throw deferred();
  }
  await persist("failed");
  throw last ?? failed();
}

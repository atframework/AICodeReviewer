import { createSdkError, digestStructured, ErrorCode, SdkError, type Call } from "@aicr/plugin-sdk";
import type { ModelReply, ToolContinuation } from "@aicr/plugin-sdk/contracts/model";
import type { StateStore } from "@aicr/plugin-sdk/contracts/storage";

export const REVIEW_RETRY_COLLECTION = "review_model_retry";
const BACKGROUND_RETRY_COLLECTION = "background_model_retry";
const BACKGROUND_EXPIRY = "background_model_retry_expiry";
const RETAIN_MS = 7 * 86_400_000;
const MAX_RUN_EXTRA_SENDS = 48;

/** Retrying a node, changing the plan or acquiring a new lease must not
 * replenish the run-wide extra-send allowance. Skipped candidates cost zero. */
export async function admitRetry(store: StateStore, call: Call, runId: string, logicalCallId: string, attempt: number) {
  if (attempt <= 1) return true;
  const params = { collection: REVIEW_RETRY_COLLECTION, key: runId + ":extra_sends" };
  const operation = digestStructured([logicalCallId, attempt]);
  for (let tries = 1; ; tries++) {
    const row = await store.read<string[]>(params, call);
    const used = row?.value ?? [];
    if (used.includes(operation)) return true;
    if (used.length >= MAX_RUN_EXTRA_SENDS) return false;
    try {
      await store.commit({
        preconditions: [{ ...params, expectedVersion: row?.version ?? null }],
        mutations: [{ ...params, op: "put", value: [...used, operation] }],
      }, call);
      return true;
    } catch (error) {
      if (tries >= 8 || !(error instanceof SdkError) || error.code !== ErrorCode.Conflict) throw error;
    }
  }
}

/** A replan can leave an unchanged sibling parked in backoff. Only a new
 * verification of the revised join has a new execution window. */
export async function nodeWindow(store: StateStore, call: Call, key: string, planVersion: number, deadlineMs: number) {
  const params = { collection: REVIEW_RETRY_COLLECTION, key };
  const row = await store.read<{ deadlineMs: number; planVersion: number }>(params, call);
  if (row) return { planVersion: row.value.planVersion, deadlineMs: Math.min(row.value.deadlineMs, deadlineMs) };
  const value = { planVersion, deadlineMs };
  await store.commit({
    preconditions: [{ ...params, expectedVersion: null }],
    mutations: [{ ...params, op: "put", value }],
  }, call);
  return value;
}

interface AttemptEvent {
  readonly attempt: number;
  readonly modelIndex: number;
  readonly status: "failed" | "skipped" | "interrupted";
  readonly reason: string;
}

interface Decision {
  readonly logicalCallId: string;
  readonly binding: string;
  readonly deadlineMs: number;
  readonly turn: number;
  readonly maxAttempts: number;
}

interface DispatchState {
  readonly attempt: number;
  readonly nodeSends: number;
  readonly modelIndex: number;
  readonly notBeforeMs: number;
  readonly poolWaits?: number;
  readonly status: "ready" | "sending" | "waiting_retry" | "settled" | "failed";
  readonly sendId?: string;
  readonly sentAt?: number;
  readonly correction?: { readonly originalSendId: string; readonly reason: string };
}

type StoredDecision = Decision & DispatchState & { readonly history: readonly AttemptEvent[] };

interface Expiry {
  readonly expiresAt: number;
  readonly key: string;
}

// An expired private body and permission to charge again are independent.
// Keep only the deduplication key, send state and IDs for decisions with
// physical attempts. The retained state contains no prompt or reply body.
const RETAINED = "background_model_retry_retained";
export async function cleanupBackgroundRetries(store: StateStore, call: Call, nowMs: number): Promise<number> {
  const page = await store.scan<Expiry>({ collection: BACKGROUND_EXPIRY, limit: 32 }, call);
  let removed = 0;
  for (const entry of page.items) {
    if (entry.value.expiresAt > nowMs) break;
    const marker = { collection: BACKGROUND_EXPIRY, key: entry.key };
    const target = { collection: BACKGROUND_RETRY_COLLECTION, key: entry.value.key };
    const row = await store.read<StoredDecision>(target, call);
    const retained = { collection: RETAINED, key: target.key };
    const keep = !!row?.value.attempt;
    try {
      await store.commit({
        preconditions: [{ ...marker, expectedVersion: entry.version }, { ...target, expectedVersion: row?.version ?? null },
          ...(keep ? [{ ...retained, expectedVersion: null }] : [])],
        mutations: [{ ...marker, op: "delete" }, ...(row ? [{ ...target, op: "delete" as const }] : []),
          ...(keep ? [{ ...retained, op: "put" as const, value: { ...row!.value, history: [] } }] : [])],
      }, call);
      removed++;
    } catch (error) {
      if (!(error instanceof SdkError) || error.code !== ErrorCode.Conflict) throw error;
    }
  }
  return removed;
}

/** The queue lease fences every write. Claiming a send before the HTTP call
 * conservatively counts an interrupted in-flight request against the limit. */
export async function openDecision(store: StateStore, call: Call, decision: Decision, backgroundStartedAt?: number, priorBinding?: string) {
  const standalone = backgroundStartedAt !== undefined;
  let params = { collection: standalone ? BACKGROUND_RETRY_COLLECTION : REVIEW_RETRY_COLLECTION, key: decision.logicalCallId };
  let row = await store.read<StoredDecision>(params, call);
  if (standalone && !row) {
    const key = { ...params, collection: RETAINED };
    const retained = await store.read<StoredDecision>(key, call);
    if (retained) {
      row = retained;
      params = key;
    }
  }
  if (row && ((row.value.binding !== decision.binding && row.value.binding !== priorBinding) || row.value.maxAttempts !== decision.maxAttempts)) {
    throw createSdkError(ErrorCode.Conflict, "errors.review_node_checkpoint_binding_changed");
  }
  const history = [...(row?.value.history ?? [])];
  // A formal request may be waiting for admission before its first send.
  const deadlineMs = row && (!standalone || row.value.attempt > 0)
    ? Math.min(row.value.deadlineMs, decision.deadlineMs) : decision.deadlineMs;
  return {
    deadlineMs,
    saved: row?.value,
    note(event: AttemptEvent) { history.push(event); },
    async save(state: DispatchState) {
      const value: StoredDecision = { ...decision, deadlineMs,
        ...(row?.value.poolWaits ? { poolWaits: row.value.poolWaits } : {}), ...state, history: [...history] };
      const markers = [];
      if (!row && standalone) {
        const expiresAt = Math.max(deadlineMs, backgroundStartedAt + RETAIN_MS);
        markers.push({ collection: BACKGROUND_EXPIRY, op: "put" as const,
          key: String(expiresAt).padStart(16, "0") + ":" + params.key,
          value: { expiresAt, key: params.key } satisfies Expiry });
      }
      await store.commit({
        preconditions: [{ ...params, expectedVersion: row?.version ?? null },
          ...(!row && standalone ? [{ collection: RETAINED, key: params.key, expectedVersion: null }] : [])],
        mutations: [{ ...params, op: "put", value }, ...markers],
      }, call);
      row = await store.read<StoredDecision>(params, call);
      if (!row || row.fence !== undefined && row.fence !== call.fence) {
        throw createSdkError(ErrorCode.LostLease, "errors.review_lease_lost");
      }
    },
  };
}

export function replyKey(sendId: string) {
  return digestStructured(["private-model-reply", sendId]);
}

// Keep provider-only material inside the private checkpoint. Preserve the
// callback contract so it cannot leak into normal JSON transcripts on replay.
export function encodeReply(reply: ModelReply) {
  const { reasoning: _reasoning, toolContinuation, ...visible } = reply;
  return JSON.stringify({ visible, continuation: toolContinuation?.() });
}

export function decodeReply(body: string): ModelReply {
  const { visible, continuation } = JSON.parse(body) as { visible: ModelReply; continuation?: ToolContinuation };
  return continuation ? { ...visible, toolContinuation: () => continuation } : visible;
}

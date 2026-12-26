import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

import { createSdkError, digestStructured, ErrorCode, SdkError, type Call } from "@aicr/plugin-sdk";
import type { StateStore } from "@aicr/plugin-sdk/contracts/storage";

import type { PoolPolicies } from "../config/model-chains.js";

interface Ticket {
  id: string;
  expiresAt: number;
  priority: boolean;
  waiting: boolean;
  probe: boolean;
}

interface PoolState {
  tickets: Ticket[];
  pausedUntil: number;
  reason?: string;
  probeRequired?: boolean;
  deferrals: Record<string, number>;
}

export interface PoolDemand {
  purpose: string;
  role: string;
  complexity?: string | undefined;
  background?: boolean;
}

const PROBE_DELAY = 300_000;
const WAITER_TTL = 2_000;
const keyOf = (pool: string) => ({ collection: "model_subscription_pool", key: digestStructured(pool) });

/** One CAS row per deployment pool, shared by all workspaces. Expiring tickets
 * bound the impact of crashed workers. A late success cannot clear a newer pause. */
export class SubscriptionPools {
  /** Use one lower bound for pool admission and the retry journal so jitter
   * cannot wake a single-pool decision before its own ticket expires. */
  static retryDelay(failure: SdkError): number {
    const reason = failure.args["reasonCode"];
    return failure.retryAfterMs || (reason === "rate_limit" || reason === "concurrency_limit" ? 1_000 : 0);
  }

  constructor(private readonly store: StateStore, private readonly now: () => number = Date.now) {}

  private async update<T>(pool: string, call: Call, mutate: (state: PoolState, now: number) => T): Promise<T> {
    const key = keyOf(pool);
    for (let retry = 0; retry < 32; retry++) {
      call.signal.throwIfAborted();
      const row = await this.store.read<PoolState>(key, call);
      const now = this.now();
      const state: PoolState = row?.value ?? { tickets: [], pausedUntil: 0, deferrals: {} };
      state.tickets = state.tickets.filter((ticket) => ticket.expiresAt > now);
      const result = mutate(state, now);
      try {
        await this.store.commit({
          preconditions: [{ ...key, expectedVersion: row?.version ?? null }],
          mutations: [{ ...key, op: "put", value: state }],
        }, call);
        return result;
      } catch (error) {
        if (!(error instanceof SdkError && error.code === ErrorCode.Conflict)) throw error;
      }
    }
    throw createSdkError(ErrorCode.Conflict, "errors.model_pool_contention");
  }

  async snapshot(pool: string, call: Call) {
    const state = (await this.store.read<PoolState>(keyOf(pool), call))?.value;
    const now = this.now();
    const tickets = state?.tickets.filter(({ expiresAt }) => expiresAt > now) ?? [];
    const paused = !!state && (state.pausedUntil > now || !!state.probeRequired);
    return {
      active: tickets.filter((ticket) => !ticket.waiting).length,
      priorityWaiting: tickets.filter((ticket) => ticket.priority && ticket.waiting).length,
      quotaRemaining: null, paused, reason: paused ? state?.reason : undefined,
      probeRequired: !!state?.probeRequired, resumeAt: paused ? state?.pausedUntil : undefined,
      deferrals: state?.deferrals ?? {},
    };
  }

  async acquire(pool: string, policy: PoolPolicies[string] | undefined, demand: PoolDemand, call: Call) {
    const id = randomUUID();
    const preferred = policy?.priority;
    // Without an explicit capacity, a priority policy serializes this pool.
    // Otherwise a waiting priority request could never become visible to peers.
    const capacity = policy?.max_parallel ?? (preferred ? 1 : Infinity);
    const priority = !!preferred && !demand.background && preferred.purpose === demand.purpose &&
      preferred.role === demand.role && preferred.complexity === demand.complexity;
    while (this.now() < call.deadlineMs) {
      const decision = await this.update(pool, call, (state, now) => {
        state.tickets = state.tickets.filter((ticket) => ticket.id !== id);
        const full = state.tickets.filter((ticket) => !ticket.waiting).length >= capacity;
        const probe = !!state.probeRequired;
        const paused = state.pausedUntil > now || (probe && state.tickets.some((ticket) => ticket.probe));
        const otherPriority = !priority && state.tickets.some((ticket) => ticket.priority && ticket.waiting);
        if (paused || otherPriority || (full && !priority)) {
          state.deferrals[demand.purpose] = (state.deferrals[demand.purpose] ?? 0) + 1;
          return { blocked: true, reason: paused ? state.reason ?? "quota_exhausted" : "pool_busy", until: state.pausedUntil } as const;
        }
        state.tickets.push({ id, expiresAt: Math.min(call.deadlineMs, now + (full ? WAITER_TTL : 310_000)),
          priority, waiting: full, probe: probe && !full });
        return { blocked: false, waiting: full } as const;
      });
      if (decision.blocked) return decision;
      if (!decision.waiting) return {
        blocked: false as const,
        finish: async (failure?: unknown) => {
          const { queueLease: _lease, ...caller } = call;
          const signal = AbortSignal.timeout(10_000);
          const deadlineMs = Date.now() + 10_000;
          const cleanup = { ...caller, signal, deadlineMs, fence: 0, scope: { ...caller.scope, signal, deadlineMs } };
          await this.update(pool, cleanup, (state, now) => {
            const ticket = state.tickets.find((item) => item.id === id);
            state.tickets = state.tickets.filter((item) => item.id !== id);
            const reason = failure instanceof SdkError ? failure.args["reasonCode"] : undefined;
            const recovery = failure instanceof SdkError ? failure.retryAfterMs : undefined;
            if (reason === "quota_exhausted" || reason === "rate_limit" || reason === "concurrency_limit" ||
                (ticket?.probe && failure !== undefined)) {
              const quota = reason === "quota_exhausted" || ticket?.probe;
              const until = now + (quota ? recovery || PROBE_DELAY : SubscriptionPools.retryDelay(failure as SdkError));
              if (until >= state.pausedUntil || (quota && state.reason !== "quota_exhausted")) {
                state.pausedUntil = Math.max(until, state.pausedUntil);
                state.reason = quota ? "quota_exhausted" : String(reason);
                state.probeRequired = !!quota && !recovery;
              }
            } else if (ticket?.probe && !failure && state.pausedUntil <= now) {
              state.probeRequired = false;
            }
          });
        },
      };
      await delay(100, undefined, { signal: call.signal });
    }
    throw createSdkError(ErrorCode.Timeout, "errors.model_capacity_deadline");
  }
}

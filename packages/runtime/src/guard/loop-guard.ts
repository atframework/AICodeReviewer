import {
  createSdkError,
  digestStructured,
  ErrorCode,
  type Call,
} from "@aicr/plugin-sdk";
import type { StateStore } from "@aicr/plugin-sdk/contracts/storage";
import {
  computeHardLimitWithRedundancy,
  DEFAULT_LOOP_GUARD_CONFIG,
  type LoopGuardConfig,
} from "@aicr/plugin-sdk/contracts/telemetry";

export { parseRetryAfterMs } from "@aicr/plugin-sdk/contracts/model";

export type GuardDimension = "node_turns" | "run_model_sends" | "run_tool_intents" | "run_replans";

export interface DimensionCounter {
  readonly regularLimit: number;
  readonly reserveLimit: number;
  readonly regularUsed: number;
  readonly reserveUsed: number;
}

export interface RedundancyApprovalProof {
  readonly eligibleWork: "required_followup" | "required_replan" | "final_verification";
  readonly progressRef: string;
  readonly obligationId: string;
}

export interface GuardLedgerState {
  readonly runId: string;
  readonly config: LoopGuardConfig;
  readonly runModelSends: DimensionCounter;
  readonly runToolIntents: DimensionCounter;
  readonly runReplans: DimensionCounter;
  readonly nodes: Readonly<Record<string, {
    readonly turns: DimensionCounter;
    readonly stalledTurns: number;
    readonly finalizeConsumed: boolean;
    readonly lastOutcome?: { readonly turn: number; readonly action: TurnOutcome };
    readonly recentActions: readonly {
      readonly intentKey: string;
      readonly resultKey: string;
      readonly obligationId: string;
      readonly madeProgress: boolean;
    }[];
  }>>;
  readonly receipts: Readonly<Record<string, {
    readonly operationId: string;
    readonly dimension: GuardDimension;
    readonly regularCharged: number;
    readonly reserveCharged: number;
    readonly approved: boolean;
    readonly reasonCode: string;
  }>>;
}

type TurnOutcome = "continue" | "warn_stall" | "force_finalize" | "stop";

const GUARD_COLLECTION = "guard_state";
const RETRY_COLLECTION = "retry_window";

function makeCounter(regular: number, reserveRatio: number): DimensionCounter {
  const hard = computeHardLimitWithRedundancy(regular, reserveRatio);
  return {
    regularLimit: regular,
    reserveLimit: hard - regular,
    regularUsed: 0,
    reserveUsed: 0,
  };
}

function initialGuardState(runId: string, config: LoopGuardConfig): GuardLedgerState {
  return {
    runId,
    config,
    runModelSends: makeCounter(config.max_model_requests, config.redundancy_reserve_ratio),
    runToolIntents: makeCounter(config.max_tool_intents, config.redundancy_reserve_ratio),
    runReplans: makeCounter(config.max_replans, config.redundancy_reserve_ratio),
    nodes: {},
    receipts: {},
  };
}

/**
 * Full-jitter exponential backoff honoring Retry-After lower bound (loop-guard.md).
 */
export function computeRetryDelayMs(input: {
  readonly retryOrdinal: number;
  readonly baseMs: number;
  readonly capMs: number;
  readonly retryAfterMs?: number;
  readonly random?: () => number;
}): number {
  const rand = input.random ?? Math.random;
  const expWindow = Math.min(input.capMs, input.baseMs * Math.pow(2, Math.max(0, input.retryOrdinal - 1)));
  const jitter = Math.floor(rand() * expWindow);
  return (input.retryAfterMs ?? 0) + jitter;
}

/**
 * Detect periodic tool loop (period 1..maxPeriod) over the no-progress suffix
 * since the last action that produced real progress (T23).
 */
export function detectPeriodicToolLoop(
  recentActions: readonly {
    readonly intentKey: string;
    readonly resultKey: string;
    readonly obligationId: string;
    readonly madeProgress: boolean;
  }[],
  nextIntentKey: string,
  obligationId: string,
  maxPeriod = 4,
): { readonly loopDetected: boolean; readonly period?: number } {
  const scoped = recentActions.filter((a) => a.obligationId === obligationId);
  let lastProgressIdx = -1;
  for (let i = scoped.length - 1; i >= 0; i -= 1) {
    if (scoped[i]!.madeProgress) {
      lastProgressIdx = i;
      break;
    }
  }
  const suffix = scoped.slice(lastProgressIdx + 1);
  for (let period = 1; period <= maxPeriod; period += 1) {
    if (suffix.length < period * 2) continue;
    const segA = suffix.slice(suffix.length - period * 2, suffix.length - period);
    const segB = suffix.slice(suffix.length - period);
    const segmentsMatch = segA.every(
      (a, idx) => a.intentKey === segB[idx]!.intentKey && a.resultKey === segB[idx]!.resultKey,
    );
    if (segmentsMatch && segB[0]!.intentKey === nextIntentKey) {
      return { loopDetected: true, period };
    }
  }
  return { loopDetected: false };
}

/**
 * Persistent Loop Guard & Redundancy Reserve Ledger backed by StateStore CAS (T23, T24, T27, T29, T30).
 */
export class LoopGuardLedger {
  private readonly store: StateStore;

  constructor(store: StateStore) {
    this.store = store;
  }

  async getState(runId: string, call: Call, config: LoopGuardConfig = DEFAULT_LOOP_GUARD_CONFIG): Promise<GuardLedgerState> {
    const row = await this.store.read<GuardLedgerState>({ collection: GUARD_COLLECTION, key: runId }, call);
    return row?.value ?? initialGuardState(runId, config);
  }

  /**
   * Atomically reserve quota in one dimension (regular first; overflow into redundancy
   * ONLY if an explicit eligible RedundancyApprovalProof is provided). Whole-batch
   * all-or-nothing semantics; idempotent by operationId (T27, T30).
   */
  async charge(input: {
    readonly runId: string;
    readonly nodeId: string;
    readonly dimension: GuardDimension;
    readonly amount: number;
    readonly operationId: string;
    readonly config?: LoopGuardConfig;
    readonly roleNodeTurnHardCap?: number;
    readonly redundancyProof?: RedundancyApprovalProof;
  }, call: Call): Promise<{
    readonly approved: boolean;
    readonly regularCharged: number;
    readonly reserveCharged: number;
    readonly reasonCode: string;
    readonly state: GuardLedgerState;
  }> {
    const cfg = input.config ?? DEFAULT_LOOP_GUARD_CONFIG;
    if (input.amount <= 0) {
      throw createSdkError(ErrorCode.InvalidContract, "errors.guard_charge_non_positive");
    }

    for (let attempt = 0; attempt < 8; attempt += 1) {
      const existing = await this.store.read<GuardLedgerState>({ collection: GUARD_COLLECTION, key: input.runId }, call);
      const current = existing?.value ?? initialGuardState(input.runId, cfg);

      // Idempotent replay check
      const prevReceipt = current.receipts[input.operationId];
      if (prevReceipt) {
        return {
          approved: prevReceipt.approved,
          regularCharged: prevReceipt.regularCharged,
          reserveCharged: prevReceipt.reserveCharged,
          reasonCode: prevReceipt.reasonCode,
          state: current,
        };
      }

      const existingNode = current.nodes[input.nodeId];
      const baseTurnRegular = input.roleNodeTurnHardCap !== undefined
        ? Math.min(current.config.max_node_turns, input.roleNodeTurnHardCap)
        : current.config.max_node_turns;
      const baseTurnHard = input.roleNodeTurnHardCap !== undefined
        ? Math.min(computeHardLimitWithRedundancy(current.config.max_node_turns, current.config.redundancy_reserve_ratio), input.roleNodeTurnHardCap)
        : computeHardLimitWithRedundancy(current.config.max_node_turns, current.config.redundancy_reserve_ratio);

      const nodeState = existingNode ?? {
        turns: {
          regularLimit: baseTurnRegular,
          reserveLimit: Math.max(0, baseTurnHard - baseTurnRegular),
          regularUsed: 0,
          reserveUsed: 0,
        },
        stalledTurns: 0,
        finalizeConsumed: false,
        recentActions: [],
      };

      const counter: DimensionCounter =
        input.dimension === "node_turns"
          ? nodeState.turns
          : input.dimension === "run_model_sends"
            ? current.runModelSends
            : input.dimension === "run_tool_intents"
              ? current.runToolIntents
              : current.runReplans;

      const regularAvail = Math.max(0, counter.regularLimit - counter.regularUsed);
      const reserveAvail = Math.max(0, counter.reserveLimit - counter.reserveUsed);

      let regularCharged = 0;
      let reserveCharged = 0;
      let approved: boolean;
      let reasonCode = "approved_regular";

      if (input.amount <= regularAvail) {
        regularCharged = input.amount;
        approved = true;
      } else {
        const overflow = input.amount - regularAvail;
        if (!input.redundancyProof) {
          approved = false;
          reasonCode = "regular_quota_exhausted_redundancy_not_authorized";
        } else if (overflow > reserveAvail) {
          approved = false;
          reasonCode = "hard_limit_exhausted";
        } else {
          regularCharged = regularAvail;
          reserveCharged = overflow;
          approved = true;
          reasonCode = `approved_redundancy:${input.redundancyProof.eligibleWork}`;
        }
      }

      const updatedCounter: DimensionCounter = approved
        ? {
            ...counter,
            regularUsed: counter.regularUsed + regularCharged,
            reserveUsed: counter.reserveUsed + reserveCharged,
          }
        : counter;

      const nextNodeState =
        input.dimension === "node_turns"
          ? { ...nodeState, turns: updatedCounter }
          : nodeState;

      const nextState: GuardLedgerState = {
        ...current,
        runModelSends: input.dimension === "run_model_sends" ? updatedCounter : current.runModelSends,
        runToolIntents: input.dimension === "run_tool_intents" ? updatedCounter : current.runToolIntents,
        runReplans: input.dimension === "run_replans" ? updatedCounter : current.runReplans,
        nodes: {
          ...current.nodes,
          [input.nodeId]: nextNodeState,
        },
        receipts: {
          ...current.receipts,
          [input.operationId]: {
            operationId: input.operationId,
            dimension: input.dimension,
            regularCharged,
            reserveCharged,
            approved,
            reasonCode,
          },
        },
      };

      try {
        await this.store.commit(
          {
            preconditions: [{ collection: GUARD_COLLECTION, key: input.runId, expectedVersion: existing ? existing.version : null }],
            mutations: [{ collection: GUARD_COLLECTION, op: "put", key: input.runId, value: nextState }],
          },
          call,
        );
        return { approved, regularCharged, reserveCharged, reasonCode, state: nextState };
      } catch (error) {
        if (error instanceof Error && error.message.includes(ErrorCode.Conflict)) continue;
        throw error;
      }
    }
    throw createSdkError(ErrorCode.Conflict, "errors.guard_cas_exhausted");
  }

  /**
   * Record turn outcome for stall ladder (warn@3, force_finalize@5) and tool loop suffix history.
   */
  async recordTurnOutcome(input: {
    readonly runId: string;
    readonly nodeId: string;
    readonly madeProgress: boolean;
    readonly turn?: number;
    readonly toolAction?: { readonly intentKey: string; readonly resultKey: string; readonly obligationId: string };
    readonly config?: LoopGuardConfig;
  }, call: Call): Promise<{ readonly action: TurnOutcome; readonly stalledTurns: number }> {
    const cfg = input.config ?? DEFAULT_LOOP_GUARD_CONFIG;
    for (let attempt = 0; attempt < 8; attempt++) {
      const existing = await this.store.read<GuardLedgerState>({ collection: GUARD_COLLECTION, key: input.runId }, call);
      const current = existing?.value ?? initialGuardState(input.runId, cfg);
      const node = current.nodes[input.nodeId] ?? {
        turns: makeCounter(current.config.max_node_turns, current.config.redundancy_reserve_ratio),
        stalledTurns: 0,
        finalizeConsumed: false,
        recentActions: [],
      };
      if (input.turn !== undefined && node.lastOutcome) {
        if (input.turn === node.lastOutcome.turn) return { action: node.lastOutcome.action, stalledTurns: node.stalledTurns };
        if (input.turn < node.lastOutcome.turn) throw createSdkError(ErrorCode.Conflict, "errors.guard_turn_regressed");
      }

      const nextStalled = input.madeProgress ? 0 : node.stalledTurns + 1;
      const nextRecent = input.toolAction
        ? [...node.recentActions, { ...input.toolAction, madeProgress: input.madeProgress }].slice(-32)
        : node.recentActions;

      let action: TurnOutcome = "continue";
      let finalizeConsumed = node.finalizeConsumed;
      if (nextStalled >= current.config.stall_stop_turns) {
        if (!finalizeConsumed) {
          action = "force_finalize";
          finalizeConsumed = true;
        } else {
          action = "stop";
        }
      } else if (nextStalled >= current.config.stall_warn_turns) {
        action = "warn_stall";
      }

      const nextState: GuardLedgerState = {
        ...current,
        nodes: {
          ...current.nodes,
          [input.nodeId]: {
            ...node,
            stalledTurns: nextStalled,
            finalizeConsumed,
            recentActions: nextRecent,
            ...(input.turn !== undefined ? { lastOutcome: { turn: input.turn, action } } : {}),
          },
        },
      };

      try {
        await this.store.commit(
          {
            preconditions: [{ collection: GUARD_COLLECTION, key: input.runId, expectedVersion: existing ? existing.version : null }],
            mutations: [{ collection: GUARD_COLLECTION, op: "put", key: input.runId, value: nextState }],
          },
          call,
        );
        return { action, stalledTurns: nextStalled };
      } catch (error) {
        if (error instanceof Error && error.message.includes(ErrorCode.Conflict)) continue;
        throw error;
      }
    }
    throw createSdkError(ErrorCode.Conflict, "errors.guard_cas_exhausted");
  }
}

/**
 * Cross-replica shared retry cooldown & token bucket backed by StateStore (T25).
 */
export interface RetryBucketState {
  readonly tokens: number;
  readonly lastRefillMs: number;
  readonly cooldownUntilMs: number;
}

export class SharedRetryBudget {
  private readonly store: StateStore;
  private readonly burst: number;
  private readonly refillPerMinute: number;
  private readonly now: () => number;

  constructor(store: StateStore, options: { readonly burst?: number; readonly refillPerMinute?: number; readonly now?: () => number } = {}) {
    this.store = store;
    this.burst = options.burst ?? 10;
    this.refillPerMinute = options.refillPerMinute ?? 30;
    this.now = options.now ?? Date.now;
  }

  async cooldownUntil(scopeKey: string, call: Call): Promise<number> {
    const row = await this.store.read<RetryBucketState>({ collection: RETRY_COLLECTION, key: digestStructured({ scopeKey }) }, call);
    return row?.value.cooldownUntilMs ?? 0;
  }

  async tryConsume(scopeKey: string, call: Call, cooldownMs = 0): Promise<{ readonly allowed: boolean; readonly notBeforeMs: number }> {
    return this.update(scopeKey, call, cooldownMs, true);
  }

  async rememberCooldown(scopeKey: string, call: Call, cooldownMs: number): Promise<void> {
    if (cooldownMs > 0) await this.update(scopeKey, call, cooldownMs, false);
  }

  private async update(scopeKey: string, call: Call, cooldownMs: number, consume: boolean): Promise<{ readonly allowed: boolean; readonly notBeforeMs: number }> {
    const key = digestStructured({ scopeKey });
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const currentMs = this.now();
      const existing = await this.store.read<RetryBucketState>({ collection: RETRY_COLLECTION, key }, call);
      const prev: RetryBucketState = existing?.value ?? {
        tokens: this.burst,
        lastRefillMs: currentMs,
        cooldownUntilMs: 0,
      };
      const elapsedMs = Math.max(0, currentMs - prev.lastRefillMs);
      const refilled = (elapsedMs / 60_000) * this.refillPerMinute;
      const availableTokens = Math.min(this.burst, prev.tokens + refilled);
      const effectiveCooldown = Math.max(prev.cooldownUntilMs, cooldownMs > 0 ? currentMs + cooldownMs : 0);

      const allowed = !consume || availableTokens >= 1;
      const notBeforeMs = allowed ? effectiveCooldown : Math.max(effectiveCooldown, currentMs + Math.ceil(60_000 / this.refillPerMinute));
      if ((!consume || !allowed) && effectiveCooldown === prev.cooldownUntilMs) return { allowed, notBeforeMs };

      const nextState: RetryBucketState = {
        tokens: consume && allowed ? availableTokens - 1 : availableTokens,
        lastRefillMs: currentMs,
        cooldownUntilMs: effectiveCooldown,
      };
      try {
        await this.store.commit(
          {
            preconditions: [{ collection: RETRY_COLLECTION, key, expectedVersion: existing ? existing.version : null }],
            mutations: [{ collection: RETRY_COLLECTION, op: "put", key, value: nextState }],
          },
          call,
        );
        return { allowed, notBeforeMs };
      } catch (error) {
        if (error instanceof Error && error.message.includes(ErrorCode.Conflict)) continue;
        throw error;
      }
    }
    throw createSdkError(ErrorCode.Conflict, "errors.retry_bucket_cas_exhausted");
  }
}

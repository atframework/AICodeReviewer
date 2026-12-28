import {
  createSdkError,
  ErrorCode,
  SdkError,
  type Call,
  type WorkspaceUid,
} from "@aicr/plugin-sdk";
import type { StateCommit, StateStore } from "@aicr/plugin-sdk/contracts/storage";
import type { BackgroundBudgetConfig } from "@aicr/plugin-sdk/contracts/telemetry";

import { maxBackgroundSlots } from "./model-capacity.js";

export type BudgetPurpose = "formal" | "maintenance" | "evaluation" | "experiment";
export const BACKGROUND_MODEL_DEFERRED = "errors.background_model_deferred";
export const MODEL_REQUEST_TIMEOUT_MS = 300_000;

// Observation writes may outlast the deadline after an HTTP response has
// already arrived. Only a cancellation caused by the timer is a timeout.
export function isModelRequestTimeout(failure: unknown, signal: AbortSignal): boolean {
  return signal.aborted && signal.reason?.name === "TimeoutError" &&
    (failure === signal.reason || (failure instanceof SdkError && failure.code === ErrorCode.Cancelled) ||
      (failure instanceof Error && failure.name === "AbortError"));
}

// A malformed reply may share the error key of an HTTP rejection. Only a
// rejection before generation can clear the local pending charge. A 5xx
// remains uncertain even if its text mentions a model or quota failure.
export function rejectedBeforeGeneration(reason: string | undefined, status?: number): boolean {
  if (reason === ErrorCode.Timeout || reason === ErrorCode.Cancelled) return false;
  if (status !== undefined) return [400, 401, 402, 403, 404, 413, 422, 429].includes(status);
  return reason === ErrorCode.RateLimited || reason === "rate_limit" || reason === "concurrency_limit" ||
    reason === "model_unavailable" || reason === "quota_exhausted";
}

export function isModelRequestRejected(error: unknown): boolean {
  if (!(error instanceof SdkError) || error.code === ErrorCode.Cancelled || error.code === ErrorCode.Timeout) return false;
  const status = error.args["status"];
  return rejectedBeforeGeneration(String(error.args["reasonCode"] ?? error.code), status === undefined ? undefined : Number(status));
}

// A lease bounds takeover latency. An evaluation or maintenance attempt
// needs time for a full request, one correction and durable settlement.
export function backgroundModelJobWindow(now: number) {
  const durationMs = 2 * MODEL_REQUEST_TIMEOUT_MS + 30_000;
  return {
    deadlineMs: now + durationMs,
    signal: AbortSignal.timeout(durationMs),
    backgroundModelTimeoutMs: MODEL_REQUEST_TIMEOUT_MS,
  };
}

export interface BudgetLedgerEntry {
  readonly physicalCallId: string;
  readonly operationId?: string;
  readonly purpose: BudgetPurpose;
  readonly utcDate: string;
  readonly estimatedMicros: number;
  readonly settledMicros?: number;
  readonly unknownCost?: boolean;
  readonly state: "reserved" | "settled" | "released";
  readonly revision: number;
  readonly receiptRevision?: number;
}

interface FormalSettlement {
  readonly workspaceUid: WorkspaceUid;
  readonly physicalCallId: string;
  readonly actualMicros: number;
  readonly currency: string;
  readonly utcDate?: string;
  readonly unknownCost?: boolean;
  readonly receiptRevision?: number;
}

export interface DailyBudgetRecord {
  readonly workspaceUid: string;
  readonly utcDate: string;
  readonly currency: string;
  readonly formalSettledMicros: number;
  readonly formalSettledCalls?: number;
  readonly backgroundSettledByPurpose: {
    readonly maintenance: number;
    readonly evaluation: number;
    readonly experiment: number;
  };
  readonly backgroundReservedByPurpose: {
    readonly maintenance: number;
    readonly evaluation: number;
    readonly experiment: number;
  };
  readonly unknownCostCalls: number;
  readonly calls: Readonly<Record<string, BudgetLedgerEntry>>;
}

export interface BudgetSnapshot {
  readonly utcDate: string;
  readonly currency: string;
  readonly formalSettledMicros: number;
  readonly formalSettledCalls: number;
  readonly ratioAllowanceMicros: number;
  readonly maintenanceAllowanceMicros: number;
  readonly totalBackgroundLimitMicros: number;
  readonly evalAndExperimentLimitMicros: number;
  readonly backgroundSettledMicros: number;
  readonly backgroundReservedMicros: number;
  readonly carriedBackgroundReservedMicros: number;
  readonly availableForPurposeMicros: Readonly<Record<Exclude<BudgetPurpose, "formal">, number>>;
  readonly unknownCostCalls: number;
}

const countFormalSettlements = (record: DailyBudgetRecord) => record.formalSettledCalls ??
  Object.values(record.calls).filter(({ purpose, state }) => purpose === "formal" && state === "settled").length;
type PurposeTotals = DailyBudgetRecord["backgroundReservedByPurpose"];
type PendingReservations = Readonly<Record<string, { readonly utcDate: string; readonly purpose: keyof PurposeTotals; readonly estimatedMicros: number }>>;

function carriedReservations(pending: PendingReservations | undefined, utcDate: string): PurposeTotals {
  const total = { maintenance: 0, evaluation: 0, experiment: 0 };
  for (const hold of Object.values(pending ?? {})) {
    if (hold.utcDate < utcDate) total[hold.purpose] += hold.estimatedMicros;
  }
  return total;
}

function validateReceipt(revision: number, amount: number) {
  if (!Number.isSafeInteger(revision) || revision < 1 || !Number.isSafeInteger(amount) || amount < 0) {
    throw createSdkError(ErrorCode.InvalidContract, "errors.budget_receipt_invalid");
  }
}

function mayApplyReceipt(prior: BudgetLedgerEntry, revision: number, unknown: boolean): boolean {
  if (prior.state === "released") return false;
  if (prior.state === "reserved") return true;
  if (unknown) return false;
  const previous = prior.receiptRevision ?? 1;
  return revision > previous || (prior.unknownCost === true && revision === previous);
}

export function toUtcDateString(epochMs: number): string {
  return new Date(epochMs).toISOString().slice(0, 10);
}

function emptyDailyRecord(workspaceUid: string, utcDate: string, currency: string): DailyBudgetRecord {
  return {
    workspaceUid,
    utcDate,
    currency,
    formalSettledMicros: 0,
    formalSettledCalls: 0,
    backgroundSettledByPurpose: { maintenance: 0, evaluation: 0, experiment: 0 },
    backgroundReservedByPurpose: { maintenance: 0, evaluation: 0, experiment: 0 },
    unknownCostCalls: 0,
    calls: {},
  };
}

export function computeDailyBudgetLimits(
  record: DailyBudgetRecord,
  policy: BackgroundBudgetConfig,
  carried: PurposeTotals = { maintenance: 0, evaluation: 0, experiment: 0 },
): BudgetSnapshot {
  // R = floor(F * model_cost_ratio); M = maintenance allowance; A = optional daily_cap_micros
  // Total background <= max(R, M) (and <= A if set).
  // Eval + Experiment <= R (maintenance floor M NEVER stacks with R and NEVER grants budget to eval/experiment!).
  const R = Math.floor(record.formalSettledMicros * policy.model_cost_ratio);
  const M = policy.daily_maintenance_allowance_micros;
  const rawTotal = Math.max(R, M);
  const totalLimit = policy.daily_cap_micros !== undefined ? Math.min(rawTotal, policy.daily_cap_micros) : rawTotal;
  const evalExpLimit = policy.daily_cap_micros !== undefined ? Math.min(R, policy.daily_cap_micros) : R;

  const settledTotal =
    record.backgroundSettledByPurpose.maintenance +
    record.backgroundSettledByPurpose.evaluation +
    record.backgroundSettledByPurpose.experiment;
  const reservedTotal =
    record.backgroundReservedByPurpose.maintenance +
    record.backgroundReservedByPurpose.evaluation +
    record.backgroundReservedByPurpose.experiment;
  const carriedTotal = carried.maintenance + carried.evaluation + carried.experiment;

  const evalExpUsed =
    record.backgroundSettledByPurpose.evaluation +
    record.backgroundSettledByPurpose.experiment +
    record.backgroundReservedByPurpose.evaluation +
    record.backgroundReservedByPurpose.experiment + carried.evaluation + carried.experiment;

  const remainingTotal = Math.max(0, totalLimit - settledTotal - reservedTotal - carriedTotal);
  const remainingEvalExp = Math.min(remainingTotal, Math.max(0, evalExpLimit - evalExpUsed));

  return {
    utcDate: record.utcDate,
    currency: record.currency,
    formalSettledMicros: record.formalSettledMicros,
    formalSettledCalls: countFormalSettlements(record),
    ratioAllowanceMicros: R,
    maintenanceAllowanceMicros: M,
    totalBackgroundLimitMicros: totalLimit,
    evalAndExperimentLimitMicros: evalExpLimit,
    backgroundSettledMicros: settledTotal,
    backgroundReservedMicros: reservedTotal,
    carriedBackgroundReservedMicros: carriedTotal,
    availableForPurposeMicros: {
      maintenance: remainingTotal,
      evaluation: remainingEvalExp,
      experiment: remainingEvalExp,
    },
    unknownCostCalls: record.unknownCostCalls,
  };
}

/**
 * Concurrency arbiter shared across formal reviews and background jobs (T81).
 */
export class ConcurrencyArbiter {
  private readonly totalSlots: number;
  private activeFormal = 0;
  private waitingFormal = 0;
  private activeBackground = 0;

  constructor(totalSlots: number) {
    this.totalSlots = Math.max(1, totalSlots);
  }

  maxBackgroundSlots(concurrencyRatio: number): number {
    return maxBackgroundSlots(this.totalSlots, concurrencyRatio, this.activeFormal, this.waitingFormal);
  }

  tryAcquireFormal(): boolean {
    if (this.activeFormal + this.activeBackground < this.totalSlots) {
      this.activeFormal += 1;
      return true;
    }
    this.waitingFormal += 1;
    return false;
  }

  releaseFormalWaiting(): void {
    if (this.waitingFormal > 0) this.waitingFormal -= 1;
  }

  releaseFormal(): void {
    if (this.activeFormal > 0) this.activeFormal -= 1;
  }

  tryAcquireBackground(concurrencyRatio: number): { readonly acquired: boolean; readonly reasonCode?: string } {
    if (concurrencyRatio <= 0) {
      return { acquired: false, reasonCode: "background_concurrency_disabled" };
    }
    if (this.waitingFormal > 0) {
      return { acquired: false, reasonCode: "paused_for_formal_review_queue" };
    }
    const maxBg = this.maxBackgroundSlots(concurrencyRatio);
    if (this.activeBackground >= maxBg || this.activeFormal + this.activeBackground >= this.totalSlots) {
      return { acquired: false, reasonCode: "background_concurrency_full" };
    }
    this.activeBackground += 1;
    return { acquired: true };
  }

  releaseBackground(): void {
    if (this.activeBackground > 0) this.activeBackground -= 1;
  }

  stats(): { readonly totalSlots: number; readonly activeFormal: number; readonly waitingFormal: number; readonly activeBackground: number } {
    return {
      totalSlots: this.totalSlots,
      activeFormal: this.activeFormal,
      waitingFormal: this.waitingFormal,
      activeBackground: this.activeBackground,
    };
  }
}

/**
 * Atomic, CAS-backed Unified Background Budget Ledger (T80, T82, T93).
 */
export class BackgroundBudgetLedger {
  private readonly store: StateStore;
  private readonly now: () => number;

  constructor(store: StateStore, now: () => number = Date.now,
    private readonly collection: "background_budget" | "issue_diagnosis_budget" | "knowledge_budget" = "background_budget") {
    this.store = store;
    this.now = now;
  }

  // Select the account at the worker boundary, never from a model-supplied
  // purpose. Old holds remain in their original account when policy changes.
  forKnowledge(mode: "unlimited" | "shared"): BackgroundBudgetLedger {
    return mode === "unlimited" ? new BackgroundBudgetLedger(this.store, this.now, "knowledge_budget") : this;
  }

  private limits(record: DailyBudgetRecord, policy: BackgroundBudgetConfig, carried: PurposeTotals): BudgetSnapshot {
    const snapshot = computeDailyBudgetLimits(record, policy, carried);
    if (this.collection !== "knowledge_budget") return snapshot;
    // Infinity is local to admission. Persist only the finite usage and holds.
    return { ...snapshot, totalBackgroundLimitMicros: Infinity, evalAndExperimentLimitMicros: Infinity,
      availableForPurposeMicros: { maintenance: Infinity, evaluation: Infinity, experiment: Infinity } };
  }

  private rowKey(workspaceUid: WorkspaceUid, utcDate: string, currency: string): string {
    return `${workspaceUid}:${utcDate}:${currency}`;
  }

  private pendingKey(workspaceUid: WorkspaceUid, currency: string) {
    return { collection: this.collection + "_pending", key: `${workspaceUid}:${currency}` };
  }

  async getSnapshot(
    workspaceUid: WorkspaceUid,
    policy: BackgroundBudgetConfig,
    call: Call,
    utcDate = toUtcDateString(this.now()),
  ): Promise<BudgetSnapshot> {
    const key = this.rowKey(workspaceUid, utcDate, policy.currency);
    const [row, pending] = await Promise.all([
      this.store.read<DailyBudgetRecord>({ collection: this.collection, key }, call),
      this.store.read<PendingReservations>(this.pendingKey(workspaceUid, policy.currency), call),
    ]);
    const record = row?.value ?? emptyDailyRecord(workspaceUid, utcDate, policy.currency);
    return this.limits(record, policy, carriedReservations(pending?.value, utcDate));
  }

  /** Knowledge comparisons may have changed accounts since the dispatch checkpoint.
   * An ambiguous id must never grant permission for another send. */
  async comparisonReleased(input: {
    workspaceUid: WorkspaceUid; utcDate: string; currency: string; physicalCallId: string;
    purpose: Exclude<BudgetPurpose, "formal">; knowledge: boolean;
  }, call: Call): Promise<boolean> {
    const key = this.rowKey(input.workspaceUid, input.utcDate, input.currency);
    const accounts = input.knowledge ? ["background_budget", "knowledge_budget"] : [this.collection];
    let released = false;
    for (const collection of accounts) {
      const record = (await this.store.read<DailyBudgetRecord>({ collection, key }, call))?.value;
      if (!record) continue;
      if (record.workspaceUid !== input.workspaceUid || record.currency !== input.currency || record.utcDate !== input.utcDate) return false;
      const receipt = record.calls[input.physicalCallId];
      if (!receipt) continue;
      if (released || receipt.state !== "released" || receipt.physicalCallId !== input.physicalCallId ||
          receipt.purpose !== input.purpose || receipt.utcDate !== input.utcDate) return false;
      released = true;
    }
    return released;
  }

  /** Open holds can predate today. Once settled, the receipt stays with
   * the original UTC day and no longer appears in the pending index. */
  async listReservations(workspaceUid: WorkspaceUid, currency: string, call: Call,
    filter: { utcDate?: string; physicalCallId?: string; offset: number }) {
    const { utcDate, physicalCallId, offset } = filter;
    const limit = 50;
    const read = async (day: string) => {
      const key = this.rowKey(workspaceUid, day, currency);
      return (await this.store.read<DailyBudgetRecord>({ collection: this.collection, key }, call))?.value.calls ?? {};
    };
    const list = (entries: Readonly<Record<string, { utcDate: string; purpose: BudgetPurpose }>>) =>
      Object.entries(entries).filter(([id, entry]) => entry.purpose !== "formal" && (!physicalCallId || id === physicalCallId))
        .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    if (utcDate) {
      const records = await read(utcDate);
      const entries = list(records);
      return { total: entries.length, limit, items: entries.slice(offset, offset + limit).map(([id]) => records[id]!) };
    }
    const pending = await this.store.read<PendingReservations>(this.pendingKey(workspaceUid, currency), call);
    const entries = list(pending?.value ?? {});
    const page = entries.slice(offset, offset + limit);
    const days = new Map<string, DailyBudgetRecord["calls"]>();
    for (const [, entry] of page) {
      if (!days.has(entry.utcDate)) days.set(entry.utcDate, await read(entry.utcDate));
    }
    return { total: entries.length, limit, items: page.map(([id, entry]) =>
      days.get(entry.utcDate)?.[id] ?? { ...entry, physicalCallId: id, state: "unknown" }) };
  }

  async prepareFormalSettlement(input: FormalSettlement, call: Call): Promise<{
    readonly record: DailyBudgetRecord;
    readonly update?: StateCommit;
  }> {
    const utcDate = input.utcDate ?? toUtcDateString(this.now());
    const key = this.rowKey(input.workspaceUid, utcDate, input.currency);
    const receiptRevision = input.receiptRevision ?? 1;
    validateReceipt(receiptRevision, input.actualMicros);
    const existing = await this.store.read<DailyBudgetRecord>({ collection: this.collection, key }, call);
    const current = existing?.value ?? emptyDailyRecord(input.workspaceUid, utcDate, input.currency);
    const prevCall = current.calls[input.physicalCallId];
    if (prevCall?.purpose && prevCall.purpose !== "formal") throw createSdkError(ErrorCode.Conflict, "errors.budget_call_purpose_conflict");
    if (prevCall && !mayApplyReceipt(prevCall, receiptRevision, input.unknownCost === true)) return { record: current };
    const settled = input.unknownCost ? 0 : input.actualMicros;
    const nextCalls = {
      ...current.calls,
      [input.physicalCallId]: {
        physicalCallId: input.physicalCallId,
        purpose: "formal" as const,
        utcDate,
        estimatedMicros: input.actualMicros,
        settledMicros: settled,
        ...(input.unknownCost ? { unknownCost: true } : {}),
        state: "settled" as const,
        revision: (prevCall?.revision ?? 0) + 1,
        receiptRevision,
      },
    };
    const nextRecord: DailyBudgetRecord = {
      ...current,
      formalSettledMicros: current.formalSettledMicros + settled - (prevCall?.settledMicros ?? 0),
      formalSettledCalls: countFormalSettlements(current) + Number(!prevCall),
      unknownCostCalls: current.unknownCostCalls + Number(input.unknownCost === true) - Number(prevCall?.unknownCost === true),
      calls: nextCalls,
    };
    return {
      record: nextRecord,
      update: {
        preconditions: [{ collection: this.collection, key, expectedVersion: existing ? existing.version : null }],
        mutations: [{ collection: this.collection, op: "put", key, value: nextRecord }],
      },
    };
  }

  async recordFormalSettlement(input: FormalSettlement, call: Call): Promise<DailyBudgetRecord> {
    const receipt = { ...input, utcDate: input.utcDate ?? toUtcDateString(this.now()) };
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const { record, update } = await this.prepareFormalSettlement(receipt, call);
      if (!update) return record;
      try {
        await this.store.commit(update, call);
        return record;
      } catch (error) {
        if (error instanceof Error && error.message.includes(ErrorCode.Conflict)) continue;
        throw error;
      }
    }
    throw createSdkError(ErrorCode.Conflict, "errors.budget_cas_exhausted");
  }

  async reserveBackground(input: {
    readonly workspaceUid: WorkspaceUid;
    readonly physicalCallId: string;
    readonly purpose: Exclude<BudgetPurpose, "formal">;
    readonly estimatedMicros: number;
    readonly policy: BackgroundBudgetConfig;
    readonly utcDate?: string;
  }, call: Call, prepareCapacity?: () => Promise<Pick<StateCommit, "preconditions" | "mutations"> | undefined>): Promise<{
    readonly reserved: boolean; readonly remainingMicros: number; readonly reasonCode?: string;
  }> {
    if (input.estimatedMicros < 0) {
      throw createSdkError(ErrorCode.InvalidContract, "errors.negative_cost_estimate");
    }
    const utcDate = input.utcDate ?? toUtcDateString(this.now());
    const key = this.rowKey(input.workspaceUid, utcDate, input.policy.currency);
    const pendingKey = this.pendingKey(input.workspaceUid, input.policy.currency);

    for (let attempt = 0; attempt < 8; attempt += 1) {
      const existing = await this.store.read<DailyBudgetRecord>({ collection: this.collection, key }, call);
      const current = existing?.value ?? emptyDailyRecord(input.workspaceUid, utcDate, input.policy.currency);
      const pending = await this.store.read<PendingReservations>(pendingKey, call);
      const carried = carriedReservations(pending?.value, utcDate);
      const snap = this.limits(current, input.policy, carried);

      // Idempotent check for same physicalCallId
      const existingEntry = current.calls[input.physicalCallId];
      if (existingEntry) {
        return { reserved: existingEntry.state === "reserved", remainingMicros: snap.availableForPurposeMicros[input.purpose] };
      }
      if (pending?.value[input.physicalCallId]) {
        return { reserved: false, remainingMicros: snap.availableForPurposeMicros[input.purpose], reasonCode: "background_request_pending" };
      }

      // Free checks (0 cost) always pass budget gate (still subject to concurrency limits).
      const available = snap.availableForPurposeMicros[input.purpose];
      if (input.estimatedMicros > 0 && input.estimatedMicros > available) {
        return {
          reserved: false,
          remainingMicros: available,
          reasonCode: input.purpose === "maintenance" ? "maintenance_budget_exhausted" : "background_ratio_budget_exhausted",
        };
      }

      const capacity = await prepareCapacity?.();
      if (prepareCapacity && !capacity) return { reserved: false, remainingMicros: available, reasonCode: "background_concurrency_full" };

      const nextReserved = {
        ...current.backgroundReservedByPurpose,
        [input.purpose]: current.backgroundReservedByPurpose[input.purpose] + input.estimatedMicros,
      };
      const nextRecord: DailyBudgetRecord = {
        ...current,
        backgroundReservedByPurpose: nextReserved,
        calls: {
          ...current.calls,
          [input.physicalCallId]: {
            physicalCallId: input.physicalCallId,
            purpose: input.purpose,
            operationId: call.operationId,
            utcDate,
            estimatedMicros: input.estimatedMicros,
            state: "reserved",
            revision: 1,
          },
        },
      };
      const hold = {
        ...pending?.value,
        [input.physicalCallId]: { utcDate, purpose: input.purpose, estimatedMicros: input.estimatedMicros },
      };

      try {
        await this.store.commit(
          {
            preconditions: [{ collection: this.collection, key, expectedVersion: existing ? existing.version : null },
              { ...pendingKey, expectedVersion: pending?.version ?? null }, ...(capacity?.preconditions ?? [])],
            mutations: [{ collection: this.collection, op: "put", key, value: nextRecord },
              { ...pendingKey, op: "put", value: hold }, ...(capacity?.mutations ?? [])],
          },
          call,
        );
        const afterSnap = this.limits(nextRecord, input.policy, carried);
        return { reserved: true, remainingMicros: afterSnap.availableForPurposeMicros[input.purpose] };
      } catch (error) {
        if (error instanceof Error && error.message.includes(ErrorCode.Conflict)) continue;
        throw error;
      }
    }
    throw createSdkError(ErrorCode.Conflict, "errors.budget_cas_exhausted");
  }

  /**
   * Settle a previously reserved background call against its ORIGINAL UTC date
   * (cross-day late receipts correct the original day and never inflate today!).
   * Duplicate settlement receipts are idempotent.
   */
  async settleBackground(input: {
    readonly workspaceUid: WorkspaceUid;
    readonly physicalCallId: string;
    readonly utcDate: string;
    readonly currency: string;
    readonly actualMicros: number;
    readonly confirmedNotSent?: boolean;
    readonly unknownCost?: boolean;
    readonly receiptRevision?: number;
  }, call: Call): Promise<DailyBudgetRecord> {
    const key = this.rowKey(input.workspaceUid, input.utcDate, input.currency);
    const receiptRevision = input.receiptRevision ?? 1;
    validateReceipt(receiptRevision, input.actualMicros);
    const pendingKey = this.pendingKey(input.workspaceUid, input.currency);
    if (input.confirmedNotSent && input.unknownCost) throw createSdkError(ErrorCode.InvalidContract, "errors.budget_receipt_conflict");

    for (let attempt = 0; attempt < 8; attempt += 1) {
      const existing = await this.store.read<DailyBudgetRecord>({ collection: this.collection, key }, call);
      if (!existing) {
        throw createSdkError(ErrorCode.NotFound, "errors.budget_day_not_found", { args: { key } });
      }
      const current = existing.value;
      const entry = current.calls[input.physicalCallId];
      if (!entry || entry.purpose === "formal") {
        throw createSdkError(ErrorCode.NotFound, "errors.budget_call_not_found", {
          args: { physicalCallId: input.physicalCallId },
        });
      }
      if (entry.state === "settled" && !entry.unknownCost && input.confirmedNotSent) {
        throw createSdkError(ErrorCode.Conflict, "errors.budget_receipt_conflict");
      }
      if (!mayApplyReceipt(entry, receiptRevision, input.unknownCost === true)) return current;
      const pending = input.unknownCost ? null : await this.store.read<PendingReservations>(pendingKey, call);
      const removeHold = pending?.value[input.physicalCallId]?.utcDate === input.utcDate;
      const nextPending = removeHold ? { ...pending.value } : undefined;
      if (nextPending) delete nextPending[input.physicalCallId];
      const { unknownCost: priorUnknown, ...prior } = entry;
      const purpose = entry.purpose;
      const releasedReserve = !input.unknownCost && (entry.state === "reserved" || priorUnknown) ? entry.estimatedMicros : 0;
      const addedSettled = input.confirmedNotSent || input.unknownCost ? 0 : input.actualMicros;
      const nextRecord: DailyBudgetRecord = {
        ...current,
        backgroundReservedByPurpose: {
          ...current.backgroundReservedByPurpose,
          [purpose]: Math.max(0, current.backgroundReservedByPurpose[purpose] - releasedReserve),
        },
        backgroundSettledByPurpose: {
          ...current.backgroundSettledByPurpose,
          [purpose]: current.backgroundSettledByPurpose[purpose] + addedSettled - (entry.settledMicros ?? 0),
        },
        unknownCostCalls: current.unknownCostCalls + Number(input.unknownCost === true) - Number(priorUnknown === true),
        calls: {
          ...current.calls,
          [input.physicalCallId]: {
            ...prior,
            settledMicros: addedSettled,
            ...(input.unknownCost ? { unknownCost: true } : {}),
            state: input.confirmedNotSent ? "released" : "settled",
            revision: entry.revision + 1,
            receiptRevision,
          },
        },
      };
      try {
        await this.store.commit(
          {
            preconditions: [{ collection: this.collection, key, expectedVersion: existing.version },
              ...(removeHold ? [{ ...pendingKey, expectedVersion: pending.version }] : [])],
            mutations: [{ collection: this.collection, op: "put", key, value: nextRecord },
              ...(nextPending ? [{ ...pendingKey, op: "put" as const, value: nextPending }] : [])],
          },
          call,
        );
        return nextRecord;
      } catch (error) {
        if (error instanceof Error && error.message.includes(ErrorCode.Conflict)) continue;
        throw error;
      }
    }
    throw createSdkError(ErrorCode.Conflict, "errors.budget_cas_exhausted");
  }
}

import {
  createSdkError,
  ErrorCode,
  type Call,
  type WorkspaceUid,
} from "@aicr/plugin-sdk";
import type { StateStore } from "@aicr/plugin-sdk/contracts/storage";
import type { BackgroundBudgetConfig } from "@aicr/plugin-sdk/contracts/telemetry";

export type BudgetPurpose = "formal" | "maintenance" | "evaluation" | "experiment";

export interface BudgetLedgerEntry {
  readonly physicalCallId: string;
  readonly purpose: BudgetPurpose;
  readonly utcDate: string;
  readonly estimatedMicros: number;
  readonly settledMicros?: number;
  readonly unknownCost?: boolean;
  readonly state: "reserved" | "settled" | "released";
  readonly revision: number;
}

export interface DailyBudgetRecord {
  readonly workspaceUid: string;
  readonly utcDate: string;
  readonly currency: string;
  readonly formalSettledMicros: number;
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
  readonly ratioAllowanceMicros: number;
  readonly maintenanceAllowanceMicros: number;
  readonly totalBackgroundLimitMicros: number;
  readonly evalAndExperimentLimitMicros: number;
  readonly backgroundSettledMicros: number;
  readonly backgroundReservedMicros: number;
  readonly availableForPurposeMicros: Readonly<Record<Exclude<BudgetPurpose, "formal">, number>>;
  readonly unknownCostCalls: number;
}

const COLLECTION = "background_budget";

export function toUtcDateString(epochMs: number): string {
  return new Date(epochMs).toISOString().slice(0, 10);
}

function emptyDailyRecord(workspaceUid: string, utcDate: string, currency: string): DailyBudgetRecord {
  return {
    workspaceUid,
    utcDate,
    currency,
    formalSettledMicros: 0,
    backgroundSettledByPurpose: { maintenance: 0, evaluation: 0, experiment: 0 },
    backgroundReservedByPurpose: { maintenance: 0, evaluation: 0, experiment: 0 },
    unknownCostCalls: 0,
    calls: {},
  };
}

export function computeDailyBudgetLimits(
  record: DailyBudgetRecord,
  policy: BackgroundBudgetConfig,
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

  const evalExpUsed =
    record.backgroundSettledByPurpose.evaluation +
    record.backgroundSettledByPurpose.experiment +
    record.backgroundReservedByPurpose.evaluation +
    record.backgroundReservedByPurpose.experiment;

  const remainingTotal = Math.max(0, totalLimit - settledTotal - reservedTotal);
  const remainingEvalExp = Math.min(remainingTotal, Math.max(0, evalExpLimit - evalExpUsed));

  return {
    utcDate: record.utcDate,
    currency: record.currency,
    formalSettledMicros: record.formalSettledMicros,
    ratioAllowanceMicros: R,
    maintenanceAllowanceMicros: M,
    totalBackgroundLimitMicros: totalLimit,
    evalAndExperimentLimitMicros: evalExpLimit,
    backgroundSettledMicros: settledTotal,
    backgroundReservedMicros: reservedTotal,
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
    if (concurrencyRatio <= 0) return 0;
    const computed = Math.floor(this.totalSlots * concurrencyRatio);
    if (computed > 0) return computed;
    // When ratio > 0 yields < 1 slot (e.g. single-slot workspace), allow 1 background
    // call ONLY when formal queue is completely idle (no active & no waiting formal).
    return this.activeFormal === 0 && this.waitingFormal === 0 ? 1 : 0;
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

  constructor(store: StateStore, now: () => number = Date.now) {
    this.store = store;
    this.now = now;
  }

  private rowKey(workspaceUid: WorkspaceUid, utcDate: string, currency: string): string {
    return `${workspaceUid}:${utcDate}:${currency}`;
  }

  async getSnapshot(
    workspaceUid: WorkspaceUid,
    policy: BackgroundBudgetConfig,
    call: Call,
    utcDate = toUtcDateString(this.now()),
  ): Promise<BudgetSnapshot> {
    const key = this.rowKey(workspaceUid, utcDate, policy.currency);
    const row = await this.store.read<DailyBudgetRecord>({ collection: COLLECTION, key }, call);
    const record = row?.value ?? emptyDailyRecord(workspaceUid, utcDate, policy.currency);
    return computeDailyBudgetLimits(record, policy);
  }

  async recordFormalSettlement(input: {
    readonly workspaceUid: WorkspaceUid;
    readonly physicalCallId: string;
    readonly actualMicros: number;
    readonly currency: string;
    readonly utcDate?: string;
    readonly unknownCost?: boolean;
  }, call: Call): Promise<DailyBudgetRecord> {
    const utcDate = input.utcDate ?? toUtcDateString(this.now());
    const key = this.rowKey(input.workspaceUid, utcDate, input.currency);

    for (let attempt = 0; attempt < 8; attempt += 1) {
      const existing = await this.store.read<DailyBudgetRecord>({ collection: COLLECTION, key }, call);
      const current = existing?.value ?? emptyDailyRecord(input.workspaceUid, utcDate, input.currency);
      const prevCall = current.calls[input.physicalCallId];
      if (prevCall && prevCall.state === "settled") {
        // Idempotent duplicate settlement receipt: never double-count!
        return current;
      }
      const nextCalls = {
        ...current.calls,
        [input.physicalCallId]: {
          physicalCallId: input.physicalCallId,
          purpose: "formal" as const,
          utcDate,
          estimatedMicros: input.actualMicros,
          settledMicros: input.actualMicros,
          ...(input.unknownCost ? { unknownCost: true } : {}),
          state: "settled" as const,
          revision: 1,
        },
      };
      const nextRecord: DailyBudgetRecord = {
        ...current,
        formalSettledMicros: current.formalSettledMicros + (input.unknownCost ? 0 : input.actualMicros),
        unknownCostCalls: current.unknownCostCalls + (input.unknownCost ? 1 : 0),
        calls: nextCalls,
      };
      try {
        await this.store.commit(
          {
            preconditions: [{ collection: COLLECTION, key, expectedVersion: existing ? existing.version : null }],
            mutations: [{ collection: COLLECTION, op: "put", key, value: nextRecord }],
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

  async reserveBackground(input: {
    readonly workspaceUid: WorkspaceUid;
    readonly physicalCallId: string;
    readonly purpose: Exclude<BudgetPurpose, "formal">;
    readonly estimatedMicros: number;
    readonly policy: BackgroundBudgetConfig;
    readonly utcDate?: string;
  }, call: Call): Promise<{ readonly reserved: boolean; readonly remainingMicros: number; readonly reasonCode?: string }> {
    if (input.estimatedMicros < 0) {
      throw createSdkError(ErrorCode.InvalidContract, "errors.negative_cost_estimate");
    }
    const utcDate = input.utcDate ?? toUtcDateString(this.now());
    const key = this.rowKey(input.workspaceUid, utcDate, input.policy.currency);

    for (let attempt = 0; attempt < 8; attempt += 1) {
      const existing = await this.store.read<DailyBudgetRecord>({ collection: COLLECTION, key }, call);
      const current = existing?.value ?? emptyDailyRecord(input.workspaceUid, utcDate, input.policy.currency);

      // Idempotent check for same physicalCallId
      const existingEntry = current.calls[input.physicalCallId];
      if (existingEntry) {
        const snap = computeDailyBudgetLimits(current, input.policy);
        return { reserved: existingEntry.state !== "released", remainingMicros: snap.availableForPurposeMicros[input.purpose] };
      }

      // Free checks (0 cost) always pass budget gate (still subject to concurrency limits).
      const snap = computeDailyBudgetLimits(current, input.policy);
      const available = snap.availableForPurposeMicros[input.purpose];
      if (input.estimatedMicros > 0 && input.estimatedMicros > available) {
        return {
          reserved: false,
          remainingMicros: available,
          reasonCode: input.purpose === "maintenance" ? "maintenance_budget_exhausted" : "background_ratio_budget_exhausted",
        };
      }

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
            utcDate,
            estimatedMicros: input.estimatedMicros,
            state: "reserved",
            revision: 1,
          },
        },
      };

      try {
        await this.store.commit(
          {
            preconditions: [{ collection: COLLECTION, key, expectedVersion: existing ? existing.version : null }],
            mutations: [{ collection: COLLECTION, op: "put", key, value: nextRecord }],
          },
          call,
        );
        const afterSnap = computeDailyBudgetLimits(nextRecord, input.policy);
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
  }, call: Call): Promise<DailyBudgetRecord> {
    const key = this.rowKey(input.workspaceUid, input.utcDate, input.currency);

    for (let attempt = 0; attempt < 8; attempt += 1) {
      const existing = await this.store.read<DailyBudgetRecord>({ collection: COLLECTION, key }, call);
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
      if (entry.state === "settled" || entry.state === "released") {
        // Idempotent duplicate receipt
        return current;
      }
      const purpose = entry.purpose;
      const releasedReserve = input.unknownCost ? 0 : entry.estimatedMicros;
      const addedSettled = input.confirmedNotSent || input.unknownCost ? 0 : input.actualMicros;
      const nextRecord: DailyBudgetRecord = {
        ...current,
        backgroundReservedByPurpose: {
          ...current.backgroundReservedByPurpose,
          [purpose]: Math.max(0, current.backgroundReservedByPurpose[purpose] - releasedReserve),
        },
        backgroundSettledByPurpose: {
          ...current.backgroundSettledByPurpose,
          [purpose]: current.backgroundSettledByPurpose[purpose] + addedSettled,
        },
        unknownCostCalls: current.unknownCostCalls + (input.unknownCost ? 1 : 0),
        calls: {
          ...current.calls,
          [input.physicalCallId]: {
            ...entry,
            settledMicros: addedSettled,
            ...(input.unknownCost ? { unknownCost: true } : {}),
            state: input.confirmedNotSent ? "released" : "settled",
            revision: entry.revision + 1,
          },
        },
      };
      try {
        await this.store.commit(
          {
            preconditions: [{ collection: COLLECTION, key, expectedVersion: existing.version }],
            mutations: [{ collection: COLLECTION, op: "put", key, value: nextRecord }],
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

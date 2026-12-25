import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

import { createSdkError, ErrorCode, SdkError, type Call, type WorkspaceUid } from "@aicr/plugin-sdk";
import type { StateCommit, StateStore } from "@aicr/plugin-sdk/contracts/storage";

import type { BudgetPurpose } from "./background-budget.js";

const key = { collection: "model_capacity", key: "deployment" } as const;
const MAX_RETRIES = 12;
const WAIT_FOR_CAPACITY_MS = 200;
const WAITER_LEASE_MS = 2_000;
const RELEASE_TIMEOUT_MS = 10_000;

interface ModelSlot {
  readonly id: string;
  readonly workspaceUid: WorkspaceUid;
  readonly kind: "waiting" | "formal" | "background";
  readonly purpose?: Exclude<BudgetPurpose, "formal">;
  readonly expiresAt: number;
}

interface ModelCapacityPolicy {
  readonly workspaceSlots: number;
  readonly backgroundRatio: number;
}

export function maxBackgroundSlots(totalSlots: number, ratio: number, activeFormal: number, waitingFormal: number): number {
  const share = Math.floor(totalSlots * ratio);
  if (share > 0) return share;
  return ratio > 0 && activeFormal === 0 && waitingFormal === 0 ? 1 : 0;
}

/** Both storage adapters serialize changes to the same row. Slot lifetimes are independent of the UTC fee ledger. */
export class ModelCapacityLedger {
  constructor(private readonly store: StateStore, private readonly deploymentSlots: number, private readonly now: () => number = Date.now) {}

  private async read(call: Call) {
    const current = await this.store.read<readonly ModelSlot[]>(key, call);
    const now = this.now();
    return { slots: current?.value.filter(({ expiresAt }) => expiresAt > now) ?? [], version: current?.version ?? null };
  }

  private change(version: number | null, slots: readonly ModelSlot[]): StateCommit {
    return {
      preconditions: [{ ...key, expectedVersion: version }],
      mutations: [{ ...key, op: "put", value: slots }],
    };
  }

  async prepareBackground(input: {
    readonly id: string;
    readonly workspaceUid: WorkspaceUid;
    readonly policy: ModelCapacityPolicy;
    readonly purpose: Exclude<BudgetPurpose, "formal">;
    readonly expiresAt: number;
  }, call: Call): Promise<StateCommit | undefined> {
    call.signal.throwIfAborted();
    if (input.expiresAt <= this.now()) return undefined;
    const { slots, version } = await this.read(call);
    const active = slots.filter(({ kind }) => kind !== "waiting");
    const workspace = active.filter(({ workspaceUid }) => workspaceUid === input.workspaceUid);
    const background = workspace.filter(({ kind }) => kind === "background").length;
    const effectiveSlots = Math.min(this.deploymentSlots, input.policy.workspaceSlots);
    // A newly queued review can use any free deployment slot. Stop admitting
    // background calls on this shared pool while a formal request waits.
    if (active.length >= this.deploymentSlots || workspace.length >= effectiveSlots ||
        slots.some(({ kind }) => kind === "waiting") ||
        background >= maxBackgroundSlots(effectiveSlots, input.policy.backgroundRatio, workspace.length - background, 0)) return undefined;
    return this.change(version, [...slots, { id: input.id, workspaceUid: input.workspaceUid, kind: "background", purpose: input.purpose, expiresAt: input.expiresAt }]);
  }

  async getSnapshot(workspaceUid: WorkspaceUid, workspaceSlots: number, call: Call) {
    if (workspaceUid !== (call.scope.workspaceUid ?? call.scope.workspaceId)) throw createSdkError(ErrorCode.Denied, "errors.workspace_denied");
    const { slots } = await this.read(call);
    const workspace = slots.filter((slot) => slot.workspaceUid === workspaceUid);
    return {
      modelSlots: Math.min(workspaceSlots, this.deploymentSlots),
      formal: workspace.filter(({ kind }) => kind === "formal").length,
      waiting: workspace.filter(({ kind }) => kind === "waiting").length,
      maintenance: workspace.filter(({ purpose }) => purpose === "maintenance").length,
      evaluation: workspace.filter(({ purpose }) => purpose === "evaluation").length,
      experiment: workspace.filter(({ purpose }) => purpose === "experiment").length,
    };
  }

  async acquireFormal(input: {
    readonly workspaceUid: WorkspaceUid;
    readonly workspaceSlots: number;
    readonly maxActiveMs: number;
  }, call: Call): Promise<() => Promise<void>> {
    const id = randomUUID();
    let registered = false;
    try {
      while (this.now() < call.deadlineMs) {
        call.signal.throwIfAborted();
        const { slots, version } = await this.read(call);
        const active = slots.filter(({ kind }) => kind !== "waiting");
        const position = slots.findIndex((slot) => slot.id === id);
        const earlier = slots.slice(0, position < 0 ? slots.length : position);
        const workspaceActive = active.filter(({ workspaceUid }) => workspaceUid === input.workspaceUid);
        const canSend = active.length < this.deploymentSlots && workspaceActive.length < input.workspaceSlots &&
          !earlier.some(({ kind, workspaceUid }) => kind === "waiting" && workspaceUid === input.workspaceUid);
        if (canSend || position < 0 || slots[position]!.expiresAt - this.now() <= WAITER_LEASE_MS / 2) {
          const entry: ModelSlot = {
            id, workspaceUid: input.workspaceUid, kind: canSend ? "formal" : "waiting",
            expiresAt: Math.min(call.deadlineMs, this.now() + (canSend ? input.maxActiveMs : WAITER_LEASE_MS)),
          };
          if (entry.expiresAt <= this.now()) break;
          try {
            const next = position < 0 ? [...slots, entry] : slots.map((slot) => slot.id === id ? entry : slot);
            await this.store.commit(this.change(version, next), call);
            registered = true;
            if (canSend) return () => this.release(id, call);
          } catch (error) {
            if (!(error instanceof SdkError && error.code === ErrorCode.Conflict)) throw error;
          }
        }
        await delay(Math.min(WAIT_FOR_CAPACITY_MS, Math.max(0, call.deadlineMs - this.now())), undefined, { signal: call.signal });
      }
      throw createSdkError(ErrorCode.Timeout, "errors.model_capacity_deadline");
    } catch (error) {
      if (registered) await this.release(id, call).catch(() => {});
      throw error;
    }
  }

  async release(id: string, call: Call): Promise<void> {
    const { queueLease: _lease, ...caller } = call;
    const signal = AbortSignal.timeout(RELEASE_TIMEOUT_MS);
    const deadlineMs = Date.now() + RELEASE_TIMEOUT_MS;
    // A late reply can release its own slot after losing the queue lease.
    const cleanup = { ...caller, signal, deadlineMs, fence: 0, scope: { ...caller.scope, signal, deadlineMs } };
    for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
      const { slots, version } = await this.read(cleanup);
      const remaining = slots.filter((slot) => slot.id !== id);
      if (remaining.length === slots.length) return;
      try {
        await this.store.commit(this.change(version, remaining), cleanup);
        return;
      } catch (error) {
        if (!(error instanceof SdkError && error.code === ErrorCode.Conflict)) throw error;
      }
    }
    throw createSdkError(ErrorCode.Conflict, "errors.model_capacity_contention");
  }
}

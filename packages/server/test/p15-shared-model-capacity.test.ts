import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

import { expect, it } from "vitest";

import type { WorkspaceUid } from "@aicr/plugin-sdk";
import { DEFAULT_BACKGROUND_BUDGET_CONFIG } from "@aicr/plugin-sdk/contracts/telemetry";
import { createTestCall, createTestScope } from "@aicr/plugin-sdk/testing";
import { createPostgresStorageBundle } from "@aicr/plugin-storage-postgres";
import { createSqliteStorageBundle } from "@aicr/plugin-storage-sqlite";
import { BackgroundBudgetLedger, ModelCapacityLedger, type BudgetPurpose } from "@aicr/runtime";

async function verifySharedSlots(backend: "sqlite" | "postgres") {
  const root = resolve("build/tmp");
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, "p15-model-slots-"));
  const dbPath = join(dir, "capacity.sqlite");
  const open = () => {
    const connectionString = process.env["AICR_PG_TEST_URL"];
    return backend === "postgres" && connectionString
      ? createPostgresStorageBundle({ connectionString, namespace: dir.split(/[\\/]/u).at(-1)! })
      : createSqliteStorageBundle({ dbPath });
  };
  const one = open();
  const two = open();
  const now = Date.now();
  const workspaceUid = `slots-${randomUUID()}` as WorkspaceUid;
  const call = createTestCall({ scope: createTestScope({ workspaceUid, deadlineMs: now + 12_000 }), fence: 0 });
  const capacity = [one, two].map(({ stateStore }) => new ModelCapacityLedger(stateStore, 12));
  const budget = [one, two].map(({ stateStore }) => new BackgroundBudgetLedger(stateStore));
  const workspace = { workspaceUid, workspaceSlots: 12, maxActiveMs: 12_000 };
  const policy = DEFAULT_BACKGROUND_BUDGET_CONFIG;
  const holders: (() => Promise<void>)[] = [];
  const active = new Set<string>();
  const reserve = async (replica: number, id: string, purpose: Exclude<BudgetPurpose, "formal">,
    slots = capacity[replica]!, workspaceSlots = 12, ratio = 0.25) => {
    const result = await budget[replica]!.reserveBackground({ workspaceUid, physicalCallId: id, estimatedMicros: 100,
      policy, purpose }, call, () => slots.prepareBackground({ workspaceUid, id, purpose,
      policy: { workspaceSlots, backgroundRatio: ratio }, expiresAt: call.deadlineMs,
    }, call));
    if (result.reserved) active.add(id);
    return result;
  };
  try {
    if ("ensureSchema" in one) await one.ensureSchema();
    await budget[0]!.recordFormalSettlement({ workspaceUid, physicalCallId: "formal-cost", currency: "USD", actualMicros: 10_000 }, call);
    for (let i = 0; i < 9; i++) holders.push(await capacity[i % 2]!.acquireFormal(workspace, call));
    const pending = await Promise.all((["maintenance", "evaluation", "experiment", "maintenance"] as const)
      .map((purpose, i) => reserve(i % 2, `background-${i}`, purpose)));
    expect(pending.filter(({ reserved }) => reserved)).toHaveLength(3);
    expect(pending.filter(({ reserved }) => !reserved)).toEqual([expect.objectContaining({ reasonCode: "background_concurrency_full" })]);
    const live = await capacity[1]!.getSnapshot(workspaceUid, 12, call);
    expect(live).toMatchObject({ modelSlots: 12, formal: 9, waiting: 0 });
    expect(live.maintenance + live.evaluation + live.experiment).toBe(3);
    expect(await budget[1]!.getSnapshot(workspaceUid, policy, call)).toMatchObject({ formalSettledMicros: 10_000, backgroundReservedMicros: 300 });
    const waiting = capacity[1]!.acquireFormal(workspace, call);
    await expect.poll(async () => {
      const row = await one.stateStore.read<readonly { kind: string }[]>({ collection: "model_capacity", key: "deployment" }, call);
      return row?.value.filter(({ kind }) => kind === "waiting").length;
    }).toBe(1);
    const released = [...active][0]!;
    await capacity[0]!.release(released, call);
    active.delete(released);
    expect((await reserve(0, "cannot-overtake", "evaluation")).reasonCode).toBe("background_concurrency_full");
    holders.push(await waiting);
    expect((await budget[1]!.getSnapshot(workspaceUid, policy, call)).backgroundReservedMicros).toBe(300);
    for (const close of holders.splice(0)) await close();
    for (const id of active) await capacity[0]!.release(id, call);
    active.clear();

    const single = new ModelCapacityLedger(two.stateStore, 1);
    expect((await reserve(0, "off", "maintenance", single, 1, 0)).reserved).toBe(false);
    expect((await reserve(0, "borrow-when-idle", "maintenance", single, 1)).reserved).toBe(true);
    expect((await reserve(1, "borrow-during-activity", "experiment", single, 1)).reserved).toBe(false);
    await single.release("borrow-when-idle", call);
    active.clear();

    let clock = Date.now();
    const workerA = new ModelCapacityLedger(one.stateStore, 1, () => clock);
    const workerB = new ModelCapacityLedger(two.stateStore, 1, () => clock);
    const late = await workerA.acquireFormal({ ...workspace, workspaceSlots: 1, maxActiveMs: 500 }, call);
    clock += 500;
    const takeover = await workerB.acquireFormal({ ...workspace, workspaceSlots: 1 }, call);
    holders.push(takeover);
    await late();
    expect(await workerA.getSnapshot(workspaceUid, 1, call)).toMatchObject({ formal: 1 });

    // The charge remains on the day of the send even if the next worker receives it tomorrow.
    const oldDate = "2026-04-10";
    const nextDate = "2026-04-11";
    const nextPolicy = { ...policy, daily_maintenance_allowance_micros: 2_000 };
    const charge = { workspaceUid, physicalCallId: "late-receipt", currency: "USD", utcDate: oldDate };
    expect((await budget[0]!.reserveBackground({ ...charge, purpose: "maintenance", estimatedMicros: 1_900, policy: nextPolicy }, call)).reserved).toBe(true);
    await budget[0]!.settleBackground({ ...charge, actualMicros: 0, unknownCost: true }, call);
    const nextDayPending = await budget[1]!.getSnapshot(workspaceUid, nextPolicy, call, nextDate);
    expect(nextDayPending).toMatchObject({ carriedBackgroundReservedMicros: 1_900, backgroundSettledMicros: 0, backgroundReservedMicros: 0 });
    expect((await budget[1]!.reserveBackground({ ...charge, utcDate: nextDate, purpose: "maintenance", estimatedMicros: 100, policy: nextPolicy }, call)).reserved).toBe(false);
    await budget[1]!.settleBackground({ ...charge, actualMicros: 1_200 }, call);
    await budget[0]!.settleBackground({ ...charge, actualMicros: 1_500, receiptRevision: 2 }, call);
    await budget[1]!.settleBackground({ ...charge, actualMicros: 1_200, receiptRevision: 1 }, call);
    expect(await budget[1]!.getSnapshot(workspaceUid, nextPolicy, call, oldDate)).toMatchObject({
      backgroundSettledMicros: 1_500, backgroundReservedMicros: 0, unknownCostCalls: 0,
    });
    expect(await budget[0]!.getSnapshot(workspaceUid, nextPolicy, call, nextDate)).toMatchObject({
      carriedBackgroundReservedMicros: 0, backgroundSettledMicros: 0, formalSettledMicros: 0,
    });
    const formal = { ...charge, physicalCallId: "late-formal" };
    await budget[1]!.recordFormalSettlement({ ...formal, actualMicros: 0, unknownCost: true }, call);
    await budget[0]!.recordFormalSettlement({ ...formal, actualMicros: 2_000 }, call);
    await budget[1]!.recordFormalSettlement({ ...formal, actualMicros: 0, unknownCost: true }, call);
    expect(await budget[1]!.getSnapshot(workspaceUid, nextPolicy, call, oldDate)).toMatchObject({ formalSettledMicros: 2_000, unknownCostCalls: 0 });
  } finally {
    await Promise.allSettled(holders.map((release) => release()));
    for (const id of active) await capacity[0]!.release(id, call);
    await Promise.all([one.close(), two.close()]);
    rmSync(dir, { recursive: true, force: true });
  }
}

it("T80–T82 SQLite: shares slots across connections and reconciles receipts on their original day", () => verifySharedSlots("sqlite"));
it.skipIf(!process.env["AICR_PG_TEST_URL"])("T80–T82 PostgreSQL: shares slots across pools and reconciles receipts on their original day",
  () => verifySharedSlots("postgres"));

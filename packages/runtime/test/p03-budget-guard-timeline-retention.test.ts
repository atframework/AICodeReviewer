import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  digestStructured,
  ErrorCode,
  type Call,
  type InstanceId,
  type WorkspaceUid,
} from "@aicr/plugin-sdk";
import type { DataMigration } from "@aicr/plugin-sdk/contracts/storage";
import { DEFAULT_LOOP_GUARD_CONFIG, type BackgroundBudgetConfig } from "@aicr/plugin-sdk/contracts/telemetry";
import { FakeClock } from "@aicr/plugin-sdk/testing";
import { createFilesystemBlobStore } from "@aicr/plugin-storage-filesystem";
import { createPostgresStorageBundle } from "@aicr/plugin-storage-postgres";
import { createSqliteStorageBundle } from "@aicr/plugin-storage-sqlite";

import { BackgroundBudgetLedger, ConcurrencyArbiter } from "../src/budget/background-budget.js";
import {
  computeRetryDelayMs,
  detectPeriodicToolLoop,
  LoopGuardLedger,
  parseRetryAfterMs,
  SharedRetryBudget,
} from "../src/guard/loop-guard.js";
import {
  assertStorageEligibleForPrivateContent,
  PluginDataManager,
  type PurgeBackendAdapter,
} from "../src/retention/plugin-data-manager.js";
import { StreamingChunkRedactor, TimelineStore } from "../src/timeline/timeline-store.js";

const TMP_ROOT = resolve("build/tmp/p03-budget-guard-timeline");
const ONE_USD = 1_000_000;

function makeCall(overrides: Partial<Call> = {}): Call {
  return {
    operationId: `op-${Math.random().toString(36).slice(2, 10)}`,
    traceId: "trace-p03-rt",
    scope: {
      workspaceUid: "ws-payments" as WorkspaceUid,
      instanceId: "inst-1" as InstanceId,
      generation: "gen-1",
    },
    fence: 1,
    signal: new AbortController().signal,
    ...overrides,
  };
}

describe("P03 — Background Budget, Loop Guard, Timeline Retention & Plugin Data Lifecycle", () => {
  let testDir: string;

  beforeEach(() => {
    testDir = join(TMP_ROOT, `run-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    mkdirSync(testDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(testDir, { recursive: true, force: true });
  });

  it("Unified Background Budget (T80, T81, T82, T93): exact CAS race, concurrency preemption, non-stacking floor & cross-day settlement", async () => {
    const clock = new FakeClock(Date.parse("2026-04-10T23:55:00Z"));
    const bundle = createSqliteStorageBundle({ dbPath: join(testDir, "budget.sqlite"), now: () => clock.now() });
    const call = makeCall();
    const ws = "ws-payments" as WorkspaceUid;

    try {
      const ledger = new BackgroundBudgetLedger(bundle.stateStore, () => clock.now());

      // T80: $100 formal, ratio 30%, daily_cap $20 -> limit = min(30, 20) = $20.
      const policyT80: BackgroundBudgetConfig = {
        model_cost_ratio: 0.3,
        concurrency_ratio: 0.25,
        daily_maintenance_allowance_micros: 0,
        daily_cap_micros: 20 * ONE_USD,
        currency: "USD",
      };
      await ledger.recordFormalSettlement(
        { workspaceUid: ws, physicalCallId: "formal-1", actualMicros: 100 * ONE_USD, currency: "USD" },
        call,
      );
      // Duplicate formal receipt must NOT inflate formal settled!
      await ledger.recordFormalSettlement(
        { workspaceUid: ws, physicalCallId: "formal-1", actualMicros: 100 * ONE_USD, currency: "USD" },
        call,
      );

      // Spend $12 settled + $5 reserved -> $3 remaining
      await ledger.reserveBackground({ workspaceUid: ws, physicalCallId: "bg-1", purpose: "maintenance", estimatedMicros: 12 * ONE_USD, policy: policyT80 }, call);
      await ledger.settleBackground({ workspaceUid: ws, physicalCallId: "bg-1", utcDate: "2026-04-10", currency: "USD", actualMicros: 12 * ONE_USD }, call);
      await ledger.reserveBackground({ workspaceUid: ws, physicalCallId: "bg-2", purpose: "evaluation", estimatedMicros: 5 * ONE_USD, policy: policyT80 }, call);

      // Two workers concurrently request $3 -> only ONE succeeds!
      const [w1, w2] = await Promise.all([
        ledger.reserveBackground({ workspaceUid: ws, physicalCallId: "bg-race-1", purpose: "evaluation", estimatedMicros: 3 * ONE_USD, policy: policyT80 }, call),
        ledger.reserveBackground({ workspaceUid: ws, physicalCallId: "bg-race-2", purpose: "experiment", estimatedMicros: 3 * ONE_USD, policy: policyT80 }, call),
      ]);
      expect([w1.reserved, w2.reserved].filter(Boolean)).toHaveLength(1);
      const winnerId = w1.reserved ? "bg-race-1" : "bg-race-2";

      // Settle winner at $2 -> releases $1 unused reserve
      await ledger.settleBackground({ workspaceUid: ws, physicalCallId: winnerId, utcDate: "2026-04-10", currency: "USD", actualMicros: 2 * ONE_USD }, call);
      // Duplicate settlement receipt is idempotent
      await ledger.settleBackground({ workspaceUid: ws, physicalCallId: winnerId, utcDate: "2026-04-10", currency: "USD", actualMicros: 2 * ONE_USD }, call);
      const snapAfter = await ledger.getSnapshot(ws, policyT80, call, "2026-04-10");
      expect(snapAfter.formalSettledCalls).toBe(1);
      expect(snapAfter.backgroundSettledMicros).toBe(14 * ONE_USD);
      expect(snapAfter.backgroundReservedMicros).toBe(5 * ONE_USD);
      expect(snapAfter.availableForPurposeMicros.evaluation).toBe(1 * ONE_USD);

      // T93: Clock crosses UTC midnight -> late receipt for bg-2 settles against 2026-04-10, NOT 2026-04-11!
      clock.advance(10 * 60_000); // 2026-04-11T00:05:00Z
      expect(await ledger.listReservations(ws, "USD", call, { offset: 0 })).toMatchObject({
        total: 1, items: [{ utcDate: "2026-04-10", physicalCallId: "bg-2", purpose: "evaluation",
          operationId: call.operationId, state: "reserved", estimatedMicros: 5 * ONE_USD }],
      });
      expect((await ledger.listReservations("other" as WorkspaceUid, "USD", call, { offset: 0 })).items).toEqual([]);
      await ledger.settleBackground({ workspaceUid: ws, physicalCallId: "bg-2", utcDate: "2026-04-10", currency: "USD", actualMicros: 4 * ONE_USD }, call);
      expect(await ledger.listReservations(ws, "USD", call, { offset: 0 })).toMatchObject({ total: 0, items: [] });
      expect(await ledger.listReservations(ws, "USD", call, { offset: 0, physicalCallId: "bg-2", utcDate: "2026-04-10" }))
        .toMatchObject({ total: 1, items: [{ state: "settled", receiptRevision: 1, settledMicros: 4 * ONE_USD }] });
      const day10 = await ledger.getSnapshot(ws, policyT80, call, "2026-04-10");
      const day11 = await ledger.getSnapshot(ws, policyT80, call, "2026-04-11");
      expect(day10.backgroundSettledMicros).toBe(18 * ONE_USD);
      expect(day10.backgroundReservedMicros).toBe(0);
      expect(day11.backgroundSettledMicros).toBe(0);
      expect(day11.formalSettledCalls).toBe(0);

      // T82: No formal spend on day 11 -> default floor=0 allows free checks (0 cost), blocks paid maintenance/eval;
      // with $2 maintenance allowance, maintenance gets $2 while eval/experiment stays $0;
      // once formal reaches $10 (R=$3 > M=$2), total limit is $3 (NOT $5 — non-stacking!).
      const zeroFloorPolicy: BackgroundBudgetConfig = {
        model_cost_ratio: 0.3,
        concurrency_ratio: 0.25,
        daily_maintenance_allowance_micros: 0,
        currency: "USD",
      };
      expect((await ledger.reserveBackground({ workspaceUid: ws, physicalCallId: "free-chk", purpose: "maintenance", estimatedMicros: 0, policy: zeroFloorPolicy }, call)).reserved).toBe(true);
      expect((await ledger.reserveBackground({ workspaceUid: ws, physicalCallId: "paid-m-0", purpose: "maintenance", estimatedMicros: 100_000, policy: zeroFloorPolicy }, call)).reserved).toBe(false);

      const twoUsdFloor: BackgroundBudgetConfig = { ...zeroFloorPolicy, daily_maintenance_allowance_micros: 2 * ONE_USD };
      expect((await ledger.reserveBackground({ workspaceUid: ws, physicalCallId: "eval-blocked", purpose: "evaluation", estimatedMicros: 100_000, policy: twoUsdFloor }, call)).reserved).toBe(false);
      expect((await ledger.reserveBackground({ workspaceUid: ws, physicalCallId: "maint-floor-ok", purpose: "maintenance", estimatedMicros: 1 * ONE_USD, policy: twoUsdFloor }, call)).reserved).toBe(true);

      await ledger.recordFormalSettlement({ workspaceUid: ws, physicalCallId: "formal-day11", actualMicros: 10 * ONE_USD, currency: "USD" }, call);
      const snapNonStacking = await ledger.getSnapshot(ws, twoUsdFloor, call, "2026-04-11");
      expect(snapNonStacking.totalBackgroundLimitMicros).toBe(3 * ONE_USD); // max(3, 2) = 3, NOT 3+2!

      // T81: ConcurrencyArbiter (12 slots @ 25% = 3, preemption when formal waiting, single-slot idle borrow, 0% disables)
      const arbiter = new ConcurrencyArbiter(12);
      expect(arbiter.tryAcquireBackground(0.25).acquired).toBe(true);
      expect(arbiter.tryAcquireBackground(0.25).acquired).toBe(true);
      expect(arbiter.tryAcquireBackground(0.25).acquired).toBe(true);
      expect(arbiter.tryAcquireBackground(0.25).acquired).toBe(false); // capped at 3
      expect(arbiter.tryAcquireBackground(0).acquired).toBe(false);

      // Single-slot workspace borrows 1 slot ONLY when idle; pauses when formal arrives
      const single = new ConcurrencyArbiter(1);
      expect(single.tryAcquireBackground(0.25).acquired).toBe(true);
      expect(single.tryAcquireFormal()).toBe(false); // now waitingFormal=1
      single.releaseBackground();
      expect(single.tryAcquireBackground(0.25).reasonCode).toBe("paused_for_formal_review_queue");
    } finally {
      bundle.close();
    }
  });

  it("LoopGuardLedger & SharedRetryBudget (T23-T25, T27, T29, T30): 20% redundancy proof, whole-batch charge, periodic loop, stall ladder & RFC 9110 Retry-After", async () => {
    const clock = new FakeClock(1_700_000_000_000);
    const bundle = createSqliteStorageBundle({ dbPath: join(testDir, "guard.sqlite"), now: () => clock.now() });
    const call = makeCall();

    try {
      const guard = new LoopGuardLedger(bundle.stateStore);
      const init = await guard.getState("run-g1", call, DEFAULT_LOOP_GUARD_CONFIG);
      // Verify exact default regular & +20% ceil redundancy limits: 512->615, 2048->2458, 8192->9831, 24->29
      expect(init.runModelSends.regularLimit).toBe(2048);
      expect(init.runModelSends.regularLimit + init.runModelSends.reserveLimit).toBe(2458);
      expect(init.runToolIntents.regularLimit).toBe(8192);
      expect(init.runToolIntents.regularLimit + init.runToolIntents.reserveLimit).toBe(9831);
      expect(init.runReplans.regularLimit).toBe(24);
      expect(init.runReplans.regularLimit + init.runReplans.reserveLimit).toBe(29);

      // Consume all 24 regular replans
      const r1 = await guard.charge({ runId: "run-g1", nodeId: "planner", dimension: "run_replans", amount: 24, operationId: "op-replan-1" }, call);
      expect(r1.approved).toBe(true);
      expect(r1.regularCharged).toBe(24);

      // Idempotent replay does NOT double charge
      const r1Replay = await guard.charge({ runId: "run-g1", nodeId: "planner", dimension: "run_replans", amount: 24, operationId: "op-replan-1" }, call);
      expect(r1Replay.regularCharged).toBe(24);
      expect(r1Replay.state.runReplans.regularUsed).toBe(24);

      // Without redundancy proof -> refused!
      const r2Denied = await guard.charge({ runId: "run-g1", nodeId: "planner", dimension: "run_replans", amount: 1, operationId: "op-replan-2" }, call);
      expect(r2Denied.approved).toBe(false);
      expect(r2Denied.reasonCode).toBe("regular_quota_exhausted_redundancy_not_authorized");

      // With eligible proof -> consumes from +5 redundancy reserve (24..29)
      const r3Approved = await guard.charge(
        {
          runId: "run-g1",
          nodeId: "planner",
          dimension: "run_replans",
          amount: 5,
          operationId: "op-replan-3",
          redundancyProof: { eligibleWork: "required_replan", progressRef: "ev-5", obligationId: "ob-1" },
        },
        call,
      );
      expect(r3Approved.approved).toBe(true);
      expect(r3Approved.reserveCharged).toBe(5);

      // Exceeding hard limit 29 -> refused even WITH proof!
      const r4HardStop = await guard.charge(
        {
          runId: "run-g1",
          nodeId: "planner",
          dimension: "run_replans",
          amount: 1,
          operationId: "op-replan-4",
          redundancyProof: { eligibleWork: "required_replan", progressRef: "ev-6", obligationId: "ob-1" },
        },
        call,
      );
      expect(r4HardStop.approved).toBe(false);
      expect(r4HardStop.reasonCode).toBe("hard_limit_exhausted");

      // Periodic tool loop detection (period 2: A->B->A->B -> next A triggers loop; real progress resets suffix)
      const actions = [
        { intentKey: "read:a.ts", resultKey: "h1", obligationId: "ob-1", madeProgress: false },
        { intentKey: "search:foo", resultKey: "h2", obligationId: "ob-1", madeProgress: false },
        { intentKey: "read:a.ts", resultKey: "h1", obligationId: "ob-1", madeProgress: false },
        { intentKey: "search:foo", resultKey: "h2", obligationId: "ob-1", madeProgress: false },
      ];
      expect(detectPeriodicToolLoop(actions, "read:a.ts", "ob-1")).toEqual({ loopDetected: true, period: 2 });
      expect(detectPeriodicToolLoop([...actions, { intentKey: "read:b.ts", resultKey: "h3", obligationId: "ob-1", madeProgress: true }], "read:a.ts", "ob-1")).toEqual({ loopDetected: false });

      // Stall ladder: 1,2 continue -> 3,4 warn_stall -> 5 force_finalize -> 6 stop
      const outcomes: string[] = [];
      for (let i = 0; i < 6; i += 1) {
        const out = await guard.recordTurnOutcome({ runId: "run-g1", nodeId: "spec-1", madeProgress: false }, call);
        outcomes.push(out.action);
      }
      expect(outcomes).toEqual(["continue", "continue", "warn_stall", "warn_stall", "force_finalize", "stop"]);

      // RFC 9110 Retry-After (seconds + HTTP-date) & SharedRetryBudget token bucket
      expect(parseRetryAfterMs("12", clock.now())).toBe(12_000);
      const httpDate = new Date(clock.now() + 8_000).toUTCString();
      expect(parseRetryAfterMs(httpDate, clock.now())).toBe(8_000);
      expect(computeRetryDelayMs({ retryOrdinal: 2, baseMs: 500, capMs: 10_000, retryAfterMs: 3_000, random: () => 0.5 })).toBe(3_500);

      const retryBucket = new SharedRetryBudget(bundle.stateStore, { burst: 2, refillPerMinute: 6, now: () => clock.now() });
      expect((await retryBucket.tryConsume("openai:main", call)).allowed).toBe(true);
      expect((await retryBucket.tryConsume("openai:main", call)).allowed).toBe(true);
      expect((await retryBucket.tryConsume("openai:main", call)).allowed).toBe(false);
    } finally {
      bundle.close();
    }
  });

  it("TimelineStore (T04, T94): monotonic seq, dedup, cross-chunk secret redaction, 7-day retention frozen at analysisFinishedAt & audit log", async () => {
    const clock = new FakeClock(Date.parse("2026-04-10T10:00:00Z"));
    const bundle = createSqliteStorageBundle({ dbPath: join(testDir, "timeline.sqlite"), now: () => clock.now() });
    const { blobStore, keyService } = createFilesystemBlobStore({
      rootDir: join(testDir, "timeline-blobs"),
      now: () => clock.now(),
    });
    const call = makeCall();
    const ws = "ws-payments" as WorkspaceUid;

    try {
      // Cross-chunk secret redactor catches a GitHub token split across two chunks!
      const streamRedactor = new StreamingChunkRedactor(64);
      const partA = streamRedactor.push("header text ghp_1234567890");
      const partB = streamRedactor.push("abcdefghij1234567890 trailing text");
      const tail = streamRedactor.flush();
      const combined = partA + partB + tail;
      expect(combined).not.toContain("ghp_1234567890abcdefghij1234567890");
      expect(combined).toContain("[REDACTED:github_token]");

      const timeline = new TimelineStore({
        stateStore: bundle.stateStore,
        blobStore,
        now: () => clock.now(),
        onSetRunScopeExpiry: (scope, exp) => keyService.shortenScopeExpiry(scope, exp),
        onDestroyRunScope: (scope) => keyService.revokeAndDestroyScopeKey(scope),
      });

      await timeline.initRun({ runId: "run-t1", workspaceUid: ws, retentionDays: 7 }, call);
      const ev1 = await timeline.appendEvent(
        {
          runId: "run-t1",
          workspaceUid: ws,
          producerId: "worker-1",
          localSeq: 1,
          executionId: "exec-1",
          attemptId: "att-1",
          nodeId: "spec-sec",
          type: "model.output",
          content: "Found leaked key sk-proj1234567890abcdefghij in config",
        },
        call,
      );
      // Duplicate producer (worker-1, localSeq 1) deduplicated
      const ev1Dup = await timeline.appendEvent(
        {
          runId: "run-t1",
          workspaceUid: ws,
          producerId: "worker-1",
          localSeq: 1,
          executionId: "exec-1",
          attemptId: "att-1",
          nodeId: "spec-sec",
          type: "model.output",
          content: "ignored",
        },
        call,
      );
      expect(ev1Dup.seq).toBe(1);
      expect(ev1.redactions).toContain("openai_key");

      // Stored content is redacted and audited on read
      const content = await timeline.readContent({ runId: "run-t1", workspaceUid: ws, actor: "alice", bodyRef: ev1.bodyRef! }, call);
      expect(content).toContain("[REDACTED:openai_key]");
      expect(content).not.toContain("sk-proj1234567890");

      // Cross-workspace read denied and audited
      await expect(
        timeline.readTimeline({ runId: "run-t1", workspaceUid: "ws-game" as WorkspaceUid, actor: "eve" }, call),
      ).rejects.toThrow(ErrorCode.NotFound);

      // Freeze retention at analysisFinishedAt; later calls or views NEVER extend expiresAt (T94)
      const finished = await timeline.markAnalysisFinished("run-t1", call);
      const expectedExpiry = finished.analysisFinishedAt! + 7 * 86_400_000;
      expect(finished.expiresAt).toBe(expectedExpiry);
      clock.advance(3 * 86_400_000);
      await timeline.readTimeline({ runId: "run-t1", workspaceUid: ws, actor: "alice" }, call);
      const reMarked = await timeline.markAnalysisFinished("run-t1", call);
      expect(reMarked.expiresAt).toBe(expectedExpiry);

      // Advance past 7 days -> immediate 410 Expired, then purge removes blobs & events while keeping audit trail
      clock.advance(4 * 86_400_000 + 1_000);
      await expect(
        timeline.readTimeline({ runId: "run-t1", workspaceUid: ws, actor: "alice" }, call),
      ).rejects.toThrow(ErrorCode.Expired);
      const purged = await timeline.purgeExpired(call);
      expect(purged.purgedRunIds).toEqual(["run-t1"]);
      const audits = await timeline.listAuditEvents("run-t1", call);
      expect(audits.length).toBeGreaterThanOrEqual(4);
      expect(audits.some((a) => a.actor === "eve" && !a.allowed)).toBe(true);
    } finally {
      bundle.close();
    }
  });

  it("T57/T64: an evaluation artifact can commit while the formal review finishes", async () => {
    const clock = new FakeClock(Date.parse("2026-04-10T12:00:00Z"));
    const bundle = createSqliteStorageBundle({ dbPath: join(testDir, "concurrent-timeline.sqlite"), now: () => clock.now() });
    const call = makeCall();
    const workspaceUid = call.scope.workspaceUid!;
    const { blobStore } = createFilesystemBlobStore({ rootDir: join(testDir, "concurrent-timeline-blobs"), now: () => clock.now() });
    let uploads = 0;
    const original = new TimelineStore({ stateStore: bundle.stateStore, blobStore, now: () => clock.now() });
    const runId = "formal-with-evaluation";
    let finished = false;
    const concurrent = new TimelineStore({
      blobStore: { ...blobStore, async begin(input, scope) { uploads++; return blobStore.begin(input, scope); } },
      stateStore: { ...bundle.stateStore, async commit(plan, scope) {
        if (!finished) {
          finished = true;
          await original.markAnalysisFinished(runId, scope);
        }
        return bundle.stateStore.commit(plan, scope);
      } }, now: () => clock.now(),
    });
    try {
      await original.initRun({ runId, workspaceUid }, call);
      await concurrent.savePrivateArtifact(runId, "check-evidence", "verified review evidence", call, { allowFinished: true });
      expect(finished).toBe(true);
      expect(uploads).toBe(1);
      expect(await concurrent.readPrivateArtifact(runId, "check-evidence", call)).toBe("verified review evidence");
      expect(await concurrent.retentionCutoff(runId, clock.now(), call)).toBe(clock.now() + 7 * 86_400_000);
    } finally {
      bundle.close();
    }
  });

  it("compacts only finished runs, backfills safe tool headers and resumes interrupted deletion", async () => {
    const clock = new FakeClock(Date.now());
    const sqlite = createSqliteStorageBundle({ dbPath: join(testDir, "old-tools.sqlite") });
    const { blobStore } = createFilesystemBlobStore({ rootDir: join(testDir, "old-tools") });
    const call = makeCall();
    const workspaceUid = "ws-payments" as WorkspaceUid;
    let interrupted = true;
    let enabled = false;
    const timeline = new TimelineStore({ stateStore: sqlite.stateStore, blobStore: { ...blobStore,
      async delete(version, ctx) {
        if (interrupted) { interrupted = false; throw new Error("offline"); }
        return blobStore.delete(version, ctx);
      },
    }, now: () => clock.now(), retentionDays: () => 1, compactFinished: ws => enabled && ws === workspaceUid,
    authorizeContentScope: async () => {} });
    const input = { runId: "legacy", workspaceUid, actor: "alice", producerId: "pi", executionId: "exe", attemptId: "att", nodeId: "primary" };
    try {
      await timeline.initRun(input, call);
      const checkpoint = digestStructured(["checkpoint"]);
      const other = digestStructured(["shadow-input"]);
      for (const key of [checkpoint, digestStructured(["node", checkpoint]), other]) {
        await timeline.savePrivateArtifact(input.runId, key, "private", call);
      }
      const refs: string[] = [];
      for (const [index, type] of ["tool.call", "tool.completed", "model.request", "plan.saved", "model.response", "tool.call"].entries()) {
        const event = await timeline.appendEvent({ ...input, type, localSeq: index + 1,
          ...(index === 5 && { bodyScope: "timeline:ws-payments:legacy:revocable" }),
          content: JSON.stringify({ name: "aicr.fetch_more_context", toolCallId: "abc", result: "hidden", ...(index === 1 && { failed: false }) }) }, call);
        refs.push(event.bodyRef!);
        const { summary: _summary, ...legacy } = event;
        await sqlite.stateStore.commit({ preconditions: [], mutations: [{ collection: "timeline_events",
          key: "legacy:" + String(index + 1).padStart(10, "0"), op: "put", value: legacy }] }, call);
      }
      enabled = true;
      expect(await timeline.compactFinishedRuns(call)).toEqual([]);
      const finished = await timeline.markAnalysisFinished(input.runId, call);
      enabled = false;
      expect(await timeline.compactFinishedRuns(call)).toEqual([]);
      enabled = true;
      await expect(timeline.compactFinishedRuns(call)).rejects.toThrow("offline");
      const late = await timeline.appendEvent({ ...input, localSeq: 7, type: "model.request", content: '{"inputTokens":100}' }, call);
      expect(late.bodyRef).toBeUndefined();
      expect(late.summary?.estimate).toBe(100);
      expect(await timeline.compactFinishedRuns(call)).toEqual(["legacy"]);
      expect(await timeline.compactFinishedRuns(call)).toEqual([]);
      expect((await timeline.retentionInfo(input.runId, clock.now(), call)).compact).toBe(true);
      const { events, expiresAt } = await timeline.readTimeline(input, call);
      expect(expiresAt).toBe(finished.expiresAt);
      expect(events.map(e => e.seq)).toEqual([1, 2, 3, 4, 5, 6, 7]);
      expect(events.filter(e => e.bodyRef).map(e => e.bodyRef)).toEqual(refs.slice(3, 5));
      expect(events[0]?.summary?.tool).toBe("aicr.fetch_more_context");
      expect(events[1]?.summary).toMatchObject({ tool: "aicr.fetch_more_context", failed: false, callKey: events[0]?.summary?.callKey });
      expect(events[5]?.summary).toBeUndefined();
      expect(JSON.stringify(events)).not.toContain("hidden");
      expect(await blobStore.head(refs[0]!, call)).toBeFalsy();
      expect(await timeline.readPrivateArtifact(input.runId, checkpoint, call)).toBeUndefined();
      expect(await timeline.readPrivateArtifact(input.runId, other, call)).toBe("private");
      clock.advance(86_400_000);
      expect((await timeline.purgeExpired(call)).purgedRunIds).toEqual(["legacy"]);
    } finally {
      sqlite.close();
    }
  });

  it("T04/T94: paginates large timelines and cleans expired details beyond the first page of runs", async () => {
    const clock = new FakeClock(100_000);
    const sqlite = createSqliteStorageBundle({ dbPath: join(testDir, "large-timeline.sqlite") });
    const { blobStore } = createFilesystemBlobStore({ rootDir: join(testDir, "large-blobs") });
    const call = makeCall();
    const workspaceUid = "ws-payments" as WorkspaceUid;
    const timeline = new TimelineStore({ stateStore: sqlite.stateStore, blobStore, now: () => clock.now(), retentionDays: () => 1 });
    const runId = "last-run";
    const earlyRuns = Array.from({ length: 1000 }, (_, i) => timeline.prepareNewRun({ runId: `first-${i}`, workspaceUid }));
    try {
      await sqlite.stateStore.commit({
        preconditions: earlyRuns.flatMap((run) => run.preconditions), mutations: earlyRuns.flatMap((run) => run.mutations),
      }, call);
      await timeline.initRun({ runId, workspaceUid }, call);
      const input = { runId, workspaceUid, producerId: "test", executionId: runId, attemptId: "1", nodeId: "primary", type: "tool.completed" };
      for (let localSeq = 1; localSeq <= 1001; localSeq++) await timeline.appendEvent({ ...input, localSeq }, call);
      expect(await timeline.appendEvent({ ...input, localSeq: 1001 }, call)).toMatchObject({ seq: 1001 });
      const { events } = await timeline.readTimeline({ runId, workspaceUid, actor: "test", afterSeq: 999 }, call);
      expect(events.map((event) => event.seq)).toEqual([1000, 1001]);
      const finished = await timeline.markAnalysisFinished(runId, call);
      expect(finished.expiresAt).toBe(clock.now() + 86_400_000);
      clock.advance(86_400_000);
      expect((await timeline.purgeExpired(call)).purgedRunIds).toEqual([runId]);
      expect((await sqlite.stateStore.scan({ collection: "timeline_events", prefix: `${runId}:` }, call)).items).toHaveLength(0);
      await expect(timeline.appendEvent({ ...input, localSeq: 1002 }, call)).rejects.toMatchObject({ code: ErrorCode.Expired });
    } finally {
      sqlite.close();
    }
  });

  async function verifyDataLifecycle(connectionString?: string) {
    const clock = new FakeClock(Date.parse("2026-04-10T00:00:00Z"));
    const bundle = connectionString
      ? createPostgresStorageBundle({ connectionString, namespace: `migration-${randomUUID()}`, now: () => clock.now() })
      : createSqliteStorageBundle({ dbPath: join(testDir, "pdata.sqlite"), now: () => clock.now() });
    const call = makeCall();
    const ws = "ws-payments" as WorkspaceUid;

    try {
      if ("ensureSchema" in bundle) await bundle.ensureSchema();
      // T95: storage capability gate rejects backend missing independent revocation/ledger
      expect(() =>
        assertStorageEligibleForPrivateContent({
          backendId: "plain-fs",
          independentRevocation: false,
          expiryDecryptionDenied: false,
          historyPurgeSupported: true,
          externalDeletionLedger: false,
          eligibleForPrivateContent: false,
          missingCapabilities: ["independentRevocation"],
        }),
      ).toThrow(ErrorCode.Denied);

      const destroyedKeys: string[] = [];
      const shortenedKeys: { readonly scope: string; readonly cutoff: number }[] = [];
      const mgr = new PluginDataManager({
        store: bundle.stateStore,
        now: () => clock.now(),
        onShortenKeyExpiry: (scope, cutoff) => shortenedKeys.push({ scope, cutoff }),
        onDestroyKey: (scope) => destroyedKeys.push(scope),
      });

      const owner = await mgr.registerDataset(
        {
          workspaceUid: ws,
          pluginId: "aicr.knowledge.llm-wiki",
          instanceId: "wiki-1",
          installationId: "inst-v1",
          datasetId: "pages",
          kind: "durable",
          schemaVersion: 1,
          storageLocations: ["sqlite://pages", "fs://blobs/wiki"],
        },
        call,
      );

      // T83: Resumable batch migration interrupted after 1 batch, then resumed to completion
      const sourceItems = ["p1", "p2", "p3", "p4", "p5"];
      const writtenBatches = new Map<string, Awaited<ReturnType<DataMigration["migrateBatch"]>>>();
      const migratedItems: string[] = [];
      let verificationReady = false;
      let attempts = 0;
      const migration: DataMigration = {
        async preflight() {
          return { supported: true, requiredBytes: 10 };
        },
        async migrateBatch(input) {
          attempts++;
          const prior = writtenBatches.get(input.batchId);
          if (prior) return prior;
          const start = input.cursor ? Number.parseInt(input.cursor, 10) : 0;
          const slice = sourceItems.slice(start, start + input.limit);
          migratedItems.push(...slice);
          const nextIdx = start + slice.length;
          const result = { written: slice.length, receiptRef: `written-${input.batchId}`,
            ...(nextIdx < sourceItems.length ? { next: String(nextIdx) } : {}) };
          writtenBatches.set(input.batchId, result);
          return result;
        },
        async verify() {
          return { passed: verificationReady && migratedItems.length === sourceItems.length, checksRef: "fixture-verification" };
        },
      };

      const interrupted = await mgr.upgradeDataset(
        { ownershipKey: owner.ownershipKey, targetSchemaVersion: 2, migration, batchSize: 2, operationId: "mig-1", maxBatchesBeforeInterrupt: 1 },
        call,
      );
      expect(interrupted.completed).toBe(false);
      expect(interrupted.totalWritten).toBe(2);

      const upgrade = { ownershipKey: owner.ownershipKey, targetSchemaVersion: 2, migration, batchSize: 2, operationId: "mig-1" };
      await expect(mgr.upgradeDataset(upgrade, call)).rejects.toThrow("errors.migration_verification_failed");
      expect(attempts).toBe(3);
      await expect(mgr.upgradeDataset({ ...upgrade, targetSchemaVersion: 3 }, call)).rejects.toThrow("errors.migration_operation_changed");
      verificationReady = true;
      const resumed = await mgr.upgradeDataset(upgrade, call);
      expect(resumed.completed).toBe(true);
      expect(resumed.totalWritten).toBe(5);
      expect(resumed.ownership.schemaVersion).toBe(2);
      expect(await mgr.upgradeDataset(upgrade, call)).toEqual(resumed);
      expect(attempts).toBe(3);

      const cycling: DataMigration = { ...migration, async migrateBatch({ cursor }) {
        return { written: 0, next: cursor === "first" ? "second" : "first", receiptRef: "cycle-fixture" };
      } };
      await expect(mgr.upgradeDataset({ ...upgrade, migration: cycling, targetSchemaVersion: 3, operationId: "cycle" }, call))
        .rejects.toThrow("errors.migration_cursor_cycle");

      const draft = { ...upgrade, targetSchemaVersion: 3, operationId: "changed-source", maxBatchesBeforeInterrupt: 1 };
      expect((await mgr.upgradeDataset(draft, call)).completed).toBe(false);
      await mgr.recordPostSwitchWrite(owner.ownershipKey, call);
      await expect(mgr.upgradeDataset(draft, call)).rejects.toThrow("errors.migration_source_changed");

      // T84: New write after pointer switch -> blind rollback MUST fail!
      await mgr.recordPostSwitchWrite(owner.ownershipKey, call);
      await expect(
        mgr.rollbackDataset(
          { ownershipKey: owner.ownershipKey, previousPointer: owner.activeDataPointer, previousSchemaVersion: 1, canPreservePostSwitchWrites: false },
          call,
        ),
      ).rejects.toThrow(ErrorCode.Conflict);

      // T85 & T95: Uninstall with 7-day retention -> shorten to 3 days (computed from original uninstalledAt!)
      const uninstalled = await mgr.uninstallDataset(
        { ownershipKey: owner.ownershipKey, retentionDays: 7, backendIds: ["sqlite", "filesystem"] },
        call,
      );
      expect(uninstalled.ownership.status).toBe("sealed");
      const origUninstalledAt = uninstalled.ownership.uninstalledAt!;

      clock.advance(2 * 86_400_000); // Day 2
      const shortened = await mgr.shortenRetention({ ownershipKey: owner.ownershipKey, newRetentionDays: 3 }, call);
      expect(shortened.purgeAt).toBe(origUninstalledAt + 3 * 86_400_000);
      expect(shortenedKeys.some((s) => s.cutoff === origUninstalledAt + 3 * 86_400_000)).toBe(true);

      // T86 & T87: Past day 3 -> recovery MUST fail; offline filesystem backend keeps purge in backlog until recovered!
      clock.advance(2 * 86_400_000); // Day 4
      await expect(
        mgr.recoverSealedDataset({ ownershipKey: owner.ownershipKey, newInstallationId: "inst-v2" }, call),
      ).rejects.toThrow(ErrorCode.Expired);

      let fsOnline = false;
      const sqliteAdapter: PurgeBackendAdapter = {
        backendId: "sqlite",
        deleteScope: async () => {},
        verifyPurged: async () => true,
      };
      const fsAdapter: PurgeBackendAdapter = {
        backendId: "filesystem",
        deleteScope: async () => {
          if (!fsOnline) throw new Error("filesystem backend temporarily offline");
        },
        verifyPurged: async () => fsOnline,
      };

      const sweep1 = await mgr.runUnattendedPurgeSweep([sqliteAdapter, fsAdapter], call);
      expect(sweep1.verifiedPurged).toHaveLength(0);
      expect(sweep1.pendingBacklog).toHaveLength(1);
      expect(destroyedKeys).toContain(owner.keyScope);

      // Filesystem comes back online -> second unattended sweep finishes verification!
      fsOnline = true;
      const sweep2 = await mgr.runUnattendedPurgeSweep([sqliteAdapter, fsAdapter], call);
      expect(sweep2.verifiedPurged).toHaveLength(1);
      expect(sweep2.pendingBacklog).toHaveLength(0);
      for (const collection of ["migration_step", "migration_batch"]) {
        expect((await bundle.stateStore.scan({ collection }, call)).items).toHaveLength(0);
      }
    } finally {
      await bundle.close();
    }
  }

  it("T83–T87 and T95: SQLite resumes migration verification and purges expired dataset state", () => verifyDataLifecycle());
  it.skipIf(!process.env["AICR_PG_TEST_URL"])("T83–T87 and T95: PostgreSQL uses the same migration and purge contract",
    () => verifyDataLifecycle(process.env["AICR_PG_TEST_URL"]));
});

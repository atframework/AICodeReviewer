import { describe, expect, it, onTestFinished, vi } from "vitest";

import { createSdkError, ErrorCode, RetryClass, type Call, type WorkspaceId, type WorkspaceUid } from "@aicr/plugin-sdk";
import { createTestCall, createTestScope } from "@aicr/plugin-sdk/testing";
import { createSqliteStorageBundle } from "@aicr/plugin-storage-sqlite";
import { ReviewPipeline, type ReviewPipelineOptions, type ReviewRunRecord } from "@aicr/review";
import { BACKGROUND_MODEL_DEFERRED } from "@aicr/runtime";

import { backgroundRetryAt } from "../src/workers/background-deferral.js";
import { configureReviewEvaluation } from "../src/workers/review-evaluation.js";

const unconfirmed = "errors.model_cost_unconfirmed";
const workspaceUid = "project" as WorkspaceUid;

it.each([
  ["stop", "{", "invalid_response"],
  ["stop", "{}", "invalid_response"],
  ["length", "{", "truncated"],
  ["stop", '{"complexity":"simple","risks":[],"reason":"local change"}', undefined],
] as const)("settles a routing shadow once for %s %s", async (finishReason, content, reason) => {
  const now = () => Date.UTC(2026, 2, 2, 12);
  const db = createSqliteStorageBundle({ dbPath: ":memory:", now });
  onTestFinished(() => db.close());
  const { queue, stateStore } = db;
  const call = createTestCall({ scope: createTestScope({ workspaceId: "project" as WorkspaceId, workspaceUid }) });
  const system = createTestCall({ scope: createTestScope({ workspaceId: "system" as WorkspaceId }) });
  const run = { runId: "r", workspaceUid, status: "completed", routing: { complexity: "simple" },
    report: { committedAt: now() } } as ReviewRunRecord;
  const send = vi.fn(async () => ({ content, finishReason, toolCalls: [] }));
  const worker = configureReviewEvaluation({
    stateStore, queue, now, skillDrafts: {}, readComparisonRun: async () => run,
    timeline: { readPrivateArtifact: async () => JSON.stringify({ request: {}, binding: "pinned" }) },
    routingModel: () => ({ complete: send }),
  } as unknown as Parameters<typeof configureReviewEvaluation>[0]);
  const entry = worker.scheduleRouting(run);
  await queue.enqueue(entry, call);
  await worker.processNext("worker", system);
  expect((await queue.inspect!({ workspaceUid }, call)).items).toMatchObject([{ status: "completed", attempts: 1 }]);
  expect(send).toHaveBeenCalledTimes(1);
  const row = await stateStore.read({ collection: "review_evaluation_receipt", key: entry.key }, call);
  expect(row?.value).toEqual({ date: "2026-03-02", ...(reason ? { unavailableReason: reason } : {}) });
});

it("gives a first budget deferral a short wait even after many unrelated claims", () => {
  expect(backgroundRetryAt({ attempts: 1095, lastReason: "review_finishing" }, 0)).toBe(60_000);
  expect(backgroundRetryAt({ attempts: 1095, lastReason: BACKGROUND_MODEL_DEFERRED }, 0)).toBe(30 * 60_000);
});

it.each(["restored", "expired"])("backs off the same evaluation until its input is %s", async (status) => {
  let time = Date.UTC(2026, 2, 2, 12);
  const now = () => time;
  const db = createSqliteStorageBundle({ dbPath: ":memory:", now });
  onTestFinished(() => db.close());
  const { queue, stateStore } = db;
  const call = createTestCall({ scope: createTestScope({ workspaceId: "project" as WorkspaceId, workspaceUid }) });
  const system = createTestCall({ scope: createTestScope({ workspaceId: "system" as WorkspaceId }) });
  const run = { runId: "r", workspaceUid, status: "completed", routing: { complexity: "simple" },
    report: { committedAt: now() } } as ReviewRunRecord;
  let funded = false;
  const send = vi.fn(async () => ({ content: '{"complexity":"simple","risks":[],"reason":"local change"}', finishReason: "stop" }));
  const worker = () => configureReviewEvaluation({
    stateStore, queue, now, skillDrafts: {}, readComparisonRun: async () => run,
    timeline: { readPrivateArtifact: async () => {
      if (funded && status === "expired") throw createSdkError(ErrorCode.Expired, "errors.content_expired");
      return JSON.stringify({ request: {}, binding: "pinned" });
    } },
    routingModel: () => ({ complete: async () => {
      if (!funded) throw createSdkError(ErrorCode.QuotaExceeded, BACKGROUND_MODEL_DEFERRED);
      return send();
    } }),
  } as unknown as Parameters<typeof configureReviewEvaluation>[0]);
  const entry = worker().scheduleRouting(run);
  await queue.enqueue(entry, call);
  const jobs = async () => (await queue.inspect!({ workspaceUid }, call)).items;
  const { jobId } = (await jobs())[0]!;
  for (const minutes of [1, 2, 4, 8, 16, 30, 30]) {
    expect(await worker().processNext("worker", system)).toEqual({ processed: true });
    const dueAt = now() + minutes * 60_000;
    expect(await jobs()).toMatchObject([{ jobId, dueAt, status: "retrying", lastReason: BACKGROUND_MODEL_DEFERRED }]);
    time = dueAt - 1;
    expect(await worker().processNext("worker", system)).toEqual({ processed: false });
    time = dueAt;
  }
  expect(send).not.toHaveBeenCalled();
  funded = true;
  expect(await worker().processNext("successor", system)).toEqual({ processed: true });
  expect(await jobs()).toMatchObject([{ jobId, status: "completed", attempts: 8 }]);
  expect(send).toHaveBeenCalledTimes(status === "expired" ? 0 : 1);
  expect((await stateStore.read({ collection: "review_evaluation_receipt", key: entry.key }, call))?.value)
    .toEqual({ date: "2026-03-02" });
});

describe.each(["maintenance", "evaluation"] as const)("%s queue", (kind) => {
  it.each(["first uncertain charge", "queued uncertain charge", "budget deferral"] as const)("%s", async (scenario) => {
    const now = () => Date.UTC(2026, 2, 2, 12);
    const db = createSqliteStorageBundle({ dbPath: ":memory:", now });
    onTestFinished(() => db.close());
    const { queue, stateStore } = db;
    const call = createTestCall({ scope: createTestScope({ workspaceId: "project" as WorkspaceId, workspaceUid }) });
    const system = createTestCall({ scope: createTestScope({ workspaceId: "system" as WorkspaceId }) });
    const run = { runId: "r", workspaceUid, status: "completed", routing: { complexity: "simple" },
      report: { committedAt: now() } } as ReviewRunRecord;
    const queued = scenario === "queued uncertain charge";
    const deferred = scenario === "budget deferral";
    const reason = !deferred ? unconfirmed : kind === "maintenance" ? "deferred_budget" : BACKGROUND_MODEL_DEFERRED;
    const send = vi.fn(async (_request: unknown, _scope: Call): Promise<never> => {
      if (deferred) throw createSdkError(ErrorCode.QuotaExceeded, BACKGROUND_MODEL_DEFERRED);
      throw createSdkError(ErrorCode.Conflict, unconfirmed, { retryClass: RetryClass.Permanent });
    });

    let processNext: () => Promise<{ readonly processed: boolean }>;
    if (kind === "maintenance") {
      await stateStore.commit({ preconditions: [], mutations: [
        { collection: "review_run", key: run.runId, op: "put", value: run },
      ] }, call);
      await queue.enqueue({ topic: "review.maintain_knowledge", key: run.runId, dueAt: now(),
        payload: { runId: run.runId, workspaceUid, changedPaths: ["a.ts"] } }, call);
      const options: Partial<ReviewPipelineOptions> = { stateStore, queue, now,
        maintainKnowledge: deferred ? async () => "deferred_budget" : send,
      };
      const pipeline = new ReviewPipeline(options as ReviewPipelineOptions);
      processNext = () => pipeline.processNextKnowledgeMaintenance("worker");
    } else {
      const worker = configureReviewEvaluation({
        stateStore, queue, now, skillDrafts: {}, readComparisonRun: async () => run,
        timeline: { readPrivateArtifact: async () => JSON.stringify({ request: {}, binding: "pinned" }) },
        routingModel: () => ({ complete: send }),
      } as unknown as Parameters<typeof configureReviewEvaluation>[0]);
      await queue.enqueue(worker.scheduleRouting(run), call);
      processNext = () => worker.processNext("worker", system);
    }

    // Recreate an older worker's retry via storage so the claim must carry the previous reason.
    if (queued || deferred) {
      const lease = (await queue.claim({ holderId: "old-worker", ttlMs: 90_000 }, call))!;
      await queue.retry({ leaseId: lease.leaseId, fence: lease.fence, reasonCode: reason, nextDueAt: now() }, call);
    }
    expect(await processNext()).toEqual({ processed: true });
    expect(send).toHaveBeenCalledTimes(queued || (deferred && kind === "maintenance") ? 0 : 1);
    const scope = send.mock.calls[0]?.[1];
    if (scope) {
      expect(scope.backgroundModelTimeoutMs).toBe(300_000);
      expect(scope.deadlineMs - now()).toBe(630_000);
      expect(scope.scope.signal).toBe(scope.signal);
      expect(scope.scope.deadlineMs).toBe(scope.deadlineMs);
    }
    const { items } = await queue.inspect!({ workspaceUid }, call);
    expect(items).toMatchObject([{ status: deferred ? "retrying" : "dead", lastReason: reason,
      attempts: queued || deferred ? 2 : 1 }]);
    expect(await processNext()).toEqual({ processed: false });
  });
});

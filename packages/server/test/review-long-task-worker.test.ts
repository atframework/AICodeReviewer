import { closeStoreDb, createReviewLongTaskStore, createStoreDb } from "@aicr/store";
import { describe, expect, it, vi } from "vitest";

import { createReviewLongTaskWorker } from "../src/review-long-task-worker.js";

describe("long task dispatch", () => {
  it("dispatches a classified task through its selected route, then recovers an interrupted classification without calling again", async () => {
    const database = createStoreDb(":memory:");
    const queue = createReviewLongTaskStore(database, "test");
    const route = { decisionId: "first-decision", tier: "simple" as const, modelChain: "cheap" };
    const recoverRoute = { decisionId: "interrupted-decision", tier: "complex" as const, modelChain: "advanced" };
    const calls: string[] = [];
    const classify = vi.fn(async () => ({ route, costMicros: 2 }));
    const worker = createReviewLongTaskWorker({ queue, async prepare() {
      return {
        classify, recoverRoute, classifierCeilingMicros: 15, authorize: async () => true,
        ceilingFor: () => 10,
        async execute({ step, beforeRequest, route, ordinal, prior }) {
          await beforeRequest();
          calls.push(route.modelChain);
          expect(prior).toHaveLength(ordinal);
          return { stepId: step.id, evidence: { inspected: step.instruction }, costMicros: 4, acceptance: { assessment: "answered" } };
        },
      };
    } });
    const admit = (taskId: string) => queue.submit({
      taskId, workspaceId: "fixture", runId: taskId, configSnapshot: "fixed", inputDigest: taskId,
      budgetMicros: 60, deadline: Date.now() + 60_000,
      plan: { objective: "Verify two locations.", source: { vcs: "git", head: "fixed" }, steps: [
        { id: "a", instruction: "Inspect A", successCriteria: "A is present.", effect: "read_only" },
        { id: "b", instruction: "Inspect B", successCriteria: "B is present.", effect: "read_only" },
      ] },
    });
    try {
      expect(await admit("normal")).toBe(true);
      expect(await worker.tick()).toBe(true);
      expect(await queue.read("normal", "fixture")).toMatchObject({ state: "succeeded", route, remainingMicros: 50 });
      expect(classify).toHaveBeenCalledTimes(1);
      expect(calls).toEqual(["cheap", "cheap"]);

      expect(await admit("interrupted")).toBe(true);
      const previous = await queue.claim(30_000);
      if (!previous?.fence) throw new Error("Expected an owned classification.");
      expect(await queue.reserveClassification({ taskId: previous.taskId, fence: previous.fence }, 15)).toBe(true);
      database.sqlite.prepare("UPDATE review_long_tasks SET lease_until = 0 WHERE task_id = ?").run("interrupted");
      expect(await worker.tick()).toBe(true);
      expect(await queue.read("interrupted", "fixture")).toMatchObject({
        state: "succeeded", route: recoverRoute, remainingMicros: 37,
      });
      expect(classify).toHaveBeenCalledTimes(1);
      expect(calls).toEqual(["cheap", "cheap", "advanced", "advanced"]);
    } finally {
      await worker.close();
      await closeStoreDb(database);
    }
  });
});

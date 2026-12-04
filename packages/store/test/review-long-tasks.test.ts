import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { closeStoreDb, createStoreDb } from "../src/database.js";
import { createReviewLongTaskStore, type ReviewLongTaskPlan } from "../src/review-long-tasks.js";

const pgUrl = process.env.AICR_PG_TEST_URL;
const plan: ReviewLongTaskPlan = {
  objective: "Verify the admitted fixture in two steps.",
  source: { vcs: "git", head: "fixed" },
  steps: [
    { id: "scan", instruction: "Read the pinned source.", successCriteria: "The expected markers are present.", effect: "read_only" },
    { id: "verify", instruction: "Check the cited locations.", successCriteria: "The evidence matches the original revision.", effect: "read_only" },
  ],
};

describe.each(["sqlite", "postgres"] as const)("review long tasks (%s)", backend => {
  it.skipIf(backend === "postgres" && !pgUrl)("resumes committed steps, fences an abandoned owner, and remembers ambiguous effects", async () => {
    const parent = resolve("build/tmp/long-task-store");
    await mkdir(parent, { recursive: true });
    const directory = await mkdtemp(join(parent, "fixture-"));
    const schema = `aicr_long_${randomUUID().replaceAll("-", "")}`;
    const open = () => backend === "sqlite" ? Promise.resolve(createStoreDb(join(directory, "long.sqlite")))
      : createStoreDb({ kind: "postgres", url: pgUrl!, schema });
    const primary = await open();
    const replica = await open();
    const queue = createReviewLongTaskStore(primary, "fixture");
    const peer = createReviewLongTaskStore(replica, "fixture");
    const input = (taskId: string, nextPlan = plan) => ({
      taskId, workspaceId: "a", runId: `run-${taskId}`, configSnapshot: "fixed-config",
      inputDigest: `fixed-${taskId}`, plan: nextPlan, deadline: Date.now() + 60_000, budgetMicros: 100,
    });
    const expire = async () => {
      if (primary.kind === "sqlite") primary.sqlite.prepare("UPDATE review_long_tasks SET lease_until = 0 WHERE state = 'running'").run();
      else await primary.pool.query("UPDATE review_long_tasks SET lease_until = 0 WHERE state = 'running'");
    };
    const route = { decisionId: "initial", tier: "simple" as const, modelChain: "cheap" };
    const required = async (source: typeof queue) => {
      const claim = await source.claim(15_000);
      if (!claim?.fence) throw new Error("Expected a claimed long task.");
      return { ...claim, fence: claim.fence };
    };
    try {
      expect(await queue.submit(input("verify"))).toBe(true);
      expect(await peer.submit(input("verify"))).toBe(false);
      expect(await peer.read("verify", "b")).toBeUndefined();
      expect(await peer.listActiveConfigSnapshotIds()).toEqual(["fixed-config"]);
      const first = await required(queue);
      expect(await peer.claim(15_000)).toBeUndefined();
      expect(await queue.beginStep(first, 0, 20)).toBe(false);
      expect(await queue.setRoute(first, route)).toBe(true);
      expect(await queue.beginStep(first, 0, 20)).toBe(true);
      expect(await peer.beginStep(first, 0, 20)).toBe(false);
      const receipt = { stepId: "scan", evidence: { line: 1 }, costMicros: 7, acceptance: { assessment: "answered" as const } };
      expect(await queue.settleStep(first, 0, receipt)).toBe(true);
      expect(await queue.beginStep(first, 1, 20)).toBe(true);
      await expire();
      const recovered = await required(peer);
      expect(recovered).toMatchObject({ configSnapshot: "fixed-config", inputDigest: "fixed-verify", route, nextStep: 1,
        completed: [receipt], remainingMicros: 73 });
      expect(recovered.fence).not.toBe(first.fence);
      expect(await queue.settleStep(first, 1, { stepId: "verify", evidence: {}, costMicros: 5 })).toBe(false);
      expect(await peer.setRoute(recovered, { ...route, modelChain: "other" })).toBe(false);
      expect(await peer.beginStep(recovered, 0, 10)).toBe(false);
      expect(await peer.beginStep(recovered, 1, 10)).toBe(true);
      expect(await peer.settleStep(recovered, 1, { ...receipt, stepId: "verify", evidence: { line: 2 }, costMicros: 9 })).toBe(true);
      expect(await peer.read("verify", "a")).toMatchObject({ state: "succeeded", remainingMicros: 64, nextStep: 2, fence: null });

      expect(await queue.submit(input("missing-evidence"))).toBe(true);
      const missing = await required(queue);
      expect(await queue.setRoute(missing, route)).toBe(true);
      expect(await queue.beginStep(missing, 0, 20)).toBe(true);
      expect(await queue.settleStep(missing, 0, { ...receipt, acceptance: {
        assessment: "inconclusive", gap: "Caller unavailable.",
      } })).toBe(true);
      expect(await peer.read("missing-evidence", "a")).toMatchObject({
        state: "failed", stopReason: "criterion_inconclusive", remainingMicros: 93, nextStep: 1, fence: null,
      });
      expect(await peer.claim(15_000)).toBeUndefined();

      const external: ReviewLongTaskPlan = { ...plan, steps: [{ ...plan.steps[0]!, id: "emit", effect: "external" }] };
      expect(await queue.submit(input("effect", external))).toBe(true);
      const lost = await required(queue);
      expect(await queue.setRoute(lost, route)).toBe(true);
      expect(await queue.beginStep(lost, 0, 20)).toBe(true);
      await expire();
      expect(await peer.claim(15_000)).toBeUndefined();
      expect(await peer.read("effect", "a")).toMatchObject({ state: "unknown", stopReason: "effect_receipt_missing", nextStep: 0 });
      expect(await queue.settleStep(lost, 0, { stepId: "emit", evidence: {}, costMicros: 5 })).toBe(false);

      expect(await queue.submit(input("cancel"))).toBe(true);
      const cancelled = await required(queue);
      expect(await peer.cancel("cancel", "b")).toBe(false);
      expect(await peer.cancel("cancel", "a")).toBe(true);
      expect(await queue.renew(cancelled, 15_000)).toBe(false);
      expect(await peer.read("cancel", "a")).toMatchObject({ state: "cancelled", stopReason: "cancelled" });
      expect(await peer.listActiveConfigSnapshotIds()).toEqual([]);
      expect(await peer.submit({ ...input("file"), configSnapshot: "file:fixture" })).toBe(true);
      expect(await peer.listActiveConfigSnapshotIds()).toEqual([]);
      await queue.purgeTerminalBefore(Date.now() + 1_000);
      expect(await peer.read("verify", "a")).toBeUndefined();
      expect(await peer.read("effect", "a")).toBeUndefined();
      expect(await peer.read("cancel", "a")).toBeUndefined();
      expect(await peer.read("file", "a")).toMatchObject({ state: "queued" });
    } finally {
      await closeStoreDb(replica);
      if (primary.kind === "postgres") await primary.pool.query(`DROP SCHEMA "${schema}" CASCADE`);
      await closeStoreDb(primary);
      await rm(directory, { recursive: true, force: true });
    }
  });
});

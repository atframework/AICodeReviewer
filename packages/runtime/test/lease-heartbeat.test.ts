import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { createSdkError, ErrorCode } from "@aicr/plugin-sdk";
import type { QueueLease } from "@aicr/plugin-sdk/contracts/storage";
import { createTestCall, createTestScope } from "@aicr/plugin-sdk/testing";
import { createSqliteStorageBundle } from "@aicr/plugin-storage-sqlite";

import { startLeaseHeartbeat, withLeaseHeartbeat } from "../src/jobs/queue-worker.js";

async function claim(ttlMs = 90_000) {
  vi.useFakeTimers();
  const origin = Date.now();
  const now = () => Date.now() - origin + 10_000;
  const db = createSqliteStorageBundle({ dbPath: ":memory:", now });
  onTestFinished(() => db.close());
  const queue = db.queue;
  const call = createTestCall({ scope: createTestScope({ deadlineMs: now() + 900_000 }) });
  await queue.enqueue({ topic: "job", key: "test", dueAt: now(), payload: {} }, call);
  const lease = (await queue.claim({ holderId: "worker", ttlMs }, call))!;
  const renew = vi.spyOn(queue, "renew");
  return { queue, lease, call, ttlMs, now, renew };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("lease heartbeat", () => {
  it("keeps the formal review controller alive through transient renewal and aborts on lease loss", async () => {
    const input = await claim();
    const controller = new AbortController();
    const call = { ...input.call, signal: controller.signal, scope: { ...input.call.scope, signal: controller.signal } };
    input.renew.mockRejectedValueOnce(new Error("transient"));
    const heartbeat = startLeaseHeartbeat({ ...input, call }, controller);
    await vi.advanceTimersByTimeAsync(31_000);
    expect(input.renew).toHaveBeenCalledTimes(2);
    expect(controller.signal.aborted).toBe(false);
    input.renew.mockRejectedValueOnce(createSdkError(ErrorCode.LostLease, "errors.queue_stale_lease"));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(controller.signal.reason).toMatchObject({ code: ErrorCode.LostLease });
    heartbeat.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([90_000, 300_000])("allows work across a renewed %i ms lease without extending the job deadline", async (ttlMs) => {
    const input = await claim(ttlMs);
    await withLeaseHeartbeat(input, async (call) => {
      await vi.advanceTimersByTimeAsync(360_000);
      expect(call.signal.aborted).toBe(false);
      expect(call.scope.signal).toBe(call.signal);
      expect(call.deadlineMs).toBe(input.call.deadlineMs);
      expect(call.scope.deadlineMs).toBe(input.call.scope.deadlineMs);
      expect(await input.queue.claim({ holderId: "other", ttlMs }, call)).toBeNull();
      await input.queue.ack(input.lease, call);
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("retries a transient error after one second and stops at the last confirmed expiry", async () => {
    const input = await claim();
    input.renew.mockRejectedValueOnce(new Error("temporary"));
    await withLeaseHeartbeat(input, async (call) => {
      await vi.advanceTimersByTimeAsync(30_999);
      expect(input.renew).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(input.renew).toHaveBeenCalledTimes(2);
      input.renew.mockRejectedValue(new Error("offline"));
      await vi.advanceTimersByTimeAsync(89_999);
      expect(call.signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(call.signal.reason).toMatchObject({ code: ErrorCode.LostLease });
      const next = await input.queue.claim({ holderId: "other", ttlMs: input.ttlMs }, input.call);
      expect(next!.fence).toBeGreaterThan(input.lease.fence);
      await expect(input.queue.ack(input.lease, call)).rejects.toMatchObject({ code: ErrorCode.LostLease });
    });
  });

  it("aborts a hung renewal at the original expiry and ignores a late success", async () => {
    const input = await claim();
    await vi.advanceTimersByTimeAsync(10_000);
    let finish!: (lease: QueueLease) => void;
    input.renew.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    await withLeaseHeartbeat(input, async (call) => {
      await vi.advanceTimersByTimeAsync(79_999);
      expect(call.signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(call.signal.reason).toMatchObject({ code: ErrorCode.LostLease });
      finish({ ...input.lease, expiresAt: input.now() + input.ttlMs });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(input.renew).toHaveBeenCalledTimes(1);
      expect(call.signal.aborted).toBe(true);
    });
  });

  it("rejects a success received past the logical expiry before the timer runs", async () => {
    const input = await claim();
    let shift = 0;
    input.renew.mockImplementation(async () => {
      shift = 60_000;
      return { ...input.lease, expiresAt: input.lease.expiresAt + 30_000 };
    });
    await withLeaseHeartbeat({ ...input, now: () => input.now() + shift }, async (call) => {
      await vi.advanceTimersByTimeAsync(30_000);
      expect(call.signal.reason).toMatchObject({ code: ErrorCode.LostLease });
    });
  });

  it("starts an already expired claim with an aborted signal and never renews it", async () => {
    const input = await claim();
    await vi.advanceTimersByTimeAsync(input.ttlMs);
    await withLeaseHeartbeat(input, async (call) => {
      expect(call.signal.reason).toMatchObject({ code: ErrorCode.LostLease });
      expect(input.renew).not.toHaveBeenCalled();
    });
  });

  it("does not inherit a replacement worker's lease", async () => {
    const input = await claim();
    input.renew.mockResolvedValue({ ...input.lease, holderId: "next" });
    await withLeaseHeartbeat(input, async (call) => {
      await vi.advanceTimersByTimeAsync(30_000);
      expect(call.signal.reason).toMatchObject({ code: ErrorCode.LostLease });
    });
  });

  it("ignores a renewal completing after the job has finished", async () => {
    const input = await claim();
    let finish!: (lease: QueueLease) => void;
    input.renew.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    await withLeaseHeartbeat(input, async () => { await vi.advanceTimersByTimeAsync(30_000); });
    finish({ ...input.lease, expiresAt: input.now() + input.ttlMs });
    await vi.advanceTimersByTimeAsync(100_000);
    expect(input.renew).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("propagates explicit lease loss immediately and does not retry", async () => {
    const input = await claim();
    const reason = createSdkError(ErrorCode.LostLease, "errors.queue_stale_lease");
    input.renew.mockRejectedValue(reason);
    await withLeaseHeartbeat(input, async (call) => {
      await vi.advanceTimersByTimeAsync(30_000);
      expect(call.signal.reason).toBe(reason);
      await vi.advanceTimersByTimeAsync(90_000);
      expect(input.renew).toHaveBeenCalledTimes(1);
    });
  });

  it("honors parent cancellation without issuing another renewal", async () => {
    const input = await claim();
    const parent = new AbortController();
    await withLeaseHeartbeat({ ...input, call: { ...input.call, signal: parent.signal } }, async (call) => {
      parent.abort(new Error("stopping"));
      expect(call.scope.signal.reason).toBe(parent.signal.reason);
      await vi.advanceTimersByTimeAsync(100_000);
      expect(input.renew).not.toHaveBeenCalled();
    });
    expect(vi.getTimerCount()).toBe(0);
  });
});

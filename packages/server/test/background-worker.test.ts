import { createTestCall } from "@aicr/plugin-sdk/testing";
import { expect, it, vi } from "vitest";

import { createBackgroundWorker, type BackgroundWorkerOptions } from "../src/workers/background-worker.js";

it.each(["VCS", "local"])("continues other sweeps while %s is slow and drains on shutdown", async blocked => {
  vi.useFakeTimers();
  const release = Promise.withResolvers<void>();
  const purgeExpired = vi.fn(async () => {
    if (blocked === "local") await release.promise;
    return { purgedRunIds: ["run"] };
  });
  const sweepTemporaryKnowledge = vi.fn(async () => {
    if (blocked === "VCS") await release.promise;
  });
  const worker = createBackgroundWorker({
    intervalMs: 100, makeSystemCall: () => createTestCall({}), purgeBackends: [],
    timelineStore: { purgeExpired } as unknown as BackgroundWorkerOptions["timelineStore"],
    pluginDataManager: { async runUnattendedPurgeSweep() { return { verifiedPurged: [] }; } } as unknown as BackgroundWorkerOptions["pluginDataManager"],
    blobStore: { sweep: vi.fn() } as unknown as BackgroundWorkerOptions["blobStore"],
    sweepTemporaryKnowledge,
  });
  try {
    worker.start();
    await vi.advanceTimersByTimeAsync(300);
    const pending = [worker.runOnce(), worker.runOnce()];
    const done = vi.fn();
    const stopped = worker.stop().then(done);
    await vi.advanceTimersByTimeAsync(300);
    expect(done).not.toHaveBeenCalled();
    expect(purgeExpired).toHaveBeenCalledTimes(blocked === "local" ? 1 : 4);
    expect(sweepTemporaryKnowledge).toHaveBeenCalledTimes(blocked === "VCS" ? 1 : 4);
    release.resolve();
    await stopped;
    expect(done).toHaveBeenCalledOnce();
    const counts = { timelinesSwept: 1, pluginDataSwept: 0 };
    expect(await Promise.all(pending)).toEqual([counts, counts]);
  } finally {
    release.resolve();
    await worker.stop();
    vi.useRealTimers();
  }
});

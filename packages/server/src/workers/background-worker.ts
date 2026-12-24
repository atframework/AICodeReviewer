import type { Call } from "@aicr/plugin-sdk";
import type { PluginDataManager, TimelineStore } from "@aicr/runtime";

export interface BackgroundWorkerOptions {
  readonly timelineStore: TimelineStore;
  readonly pluginDataManager: PluginDataManager;
  readonly makeSystemCall: () => Call;
  readonly intervalMs?: number;
  readonly now?: () => number;
}

export interface BackgroundWorkerHandle {
  start(): void;
  runOnce(): Promise<{ readonly timelinesSwept: number; readonly pluginDataSwept: number }>;
  stop(): Promise<void>;
}

/**
 * Lightweight background maintenance worker handling periodic timeline expiry
 * and plugin uninstall retention sweeps with graceful drain.
 */
export function createBackgroundWorker(options: BackgroundWorkerOptions): BackgroundWorkerHandle {
  const intervalMs = options.intervalMs ?? 60_000;
  let timer: ReturnType<typeof setInterval> | undefined;
  let inflight: Promise<{ readonly timelinesSwept: number; readonly pluginDataSwept: number }> | undefined;
  let stopped = false;

  async function runOnce(): Promise<{ readonly timelinesSwept: number; readonly pluginDataSwept: number }> {
    if (inflight) return inflight;
    inflight = (async () => {
      const call = options.makeSystemCall();
      let timelinesSwept = 0;
      let pluginDataSwept = 0;
      try {
        const res = await options.timelineStore.purgeExpired(call);
        timelinesSwept = res.purgedRunIds.length;
      } catch {
        // Non-fatal background sweep error; retry next cycle.
      }
      try {
        const due = await options.pluginDataManager.runUnattendedPurgeSweep([], call);
        pluginDataSwept = due.verifiedPurged.length;
      } catch {
        // Non-fatal background sweep error; retry next cycle.
      }
      return { timelinesSwept, pluginDataSwept };
    })().finally(() => {
      inflight = undefined;
    });
    return inflight;
  }

  return {
    start() {
      if (timer || stopped) return;
      timer = setInterval(() => {
        if (!stopped) void runOnce();
      }, intervalMs);
      timer.unref();
    },
    runOnce,
    async stop() {
      stopped = true;
      if (timer) {
        clearInterval(timer);
        timer = undefined;
      }
      if (inflight) {
        await inflight.catch(() => {});
      }
    },
  };
}

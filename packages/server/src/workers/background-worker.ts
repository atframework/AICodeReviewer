import type { Call } from "@aicr/plugin-sdk";
import type { BlobStore } from "@aicr/plugin-sdk/contracts/storage";
import type { PluginDataManager, PurgeBackendAdapter, TimelineStore } from "@aicr/runtime";

export interface BackgroundWorkerOptions {
  readonly timelineStore: TimelineStore;
  readonly pluginDataManager: PluginDataManager;
  readonly blobStore: BlobStore;
  readonly purgeBackends: readonly PurgeBackendAdapter[];
  readonly makeSystemCall: () => Call;
  readonly sweepSkills?: (call: Call) => Promise<void>;
  readonly sweepRepositorySearch?: () => Promise<void>;
  readonly sweepCodeGraph?: () => Promise<void>;
  readonly scheduleKnowledgeAudits?: (call: Call) => Promise<void>;
  readonly sweepTemporaryKnowledge?: (call: Call) => Promise<void>;
  readonly pollSources?: () => Promise<void>;
  readonly sweepPluginInstallations?: () => Promise<void>;
  readonly sweepAdminSessions?: (call: Call) => Promise<void>;
  readonly sweepIngressEvents?: (call: Call) => Promise<void>;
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
  let temporary: Promise<void> | undefined;
  let polling: Promise<void> | undefined;
  let stopped = false;

  // Reconciliation can wait on several VCS processes. A slow repository must
  // not postpone the next retention pass or create another reconciliation.
  function startSweeps() {
    const local = sweepLocal();
    if (options.sweepTemporaryKnowledge && !temporary) {
      temporary = sweepTemporary().finally(() => { temporary = undefined; });
    }
    if (options.pollSources && !polling) {
      polling = options.pollSources().catch(() => { console.error("source_poll_failed"); })
        .finally(() => { polling = undefined; });
    }
    return [local, temporary, polling] as const;
  }

  async function sweepTemporary() {
    try {
      await options.sweepTemporaryKnowledge?.(options.makeSystemCall());
    } catch {
      // Sealed scopes remain inaccessible while purge is retried.
    }
  }

  function sweepLocal() {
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
        const due = await options.pluginDataManager.runUnattendedPurgeSweep(options.purgeBackends, call);
        pluginDataSwept = due.verifiedPurged.length;
      } catch {
        // Non-fatal background sweep error; retry next cycle.
      }
      try {
        await options.blobStore.sweep((options.now ?? Date.now)(), call);
      } catch {
        // Non-fatal background sweep error; retry next cycle.
      }
      try {
        await options.sweepSkills?.(call);
      } catch {
        // An unfinished stage remains registered for the next sweep.
      }
      try {
        await options.sweepRepositorySearch?.();
      } catch {
        // Snapshot retirement is retried on the next sweep.
      }
      try {
        await options.sweepCodeGraph?.();
      } catch {
        // Superseded CodeGraph indexes are retried on the next sweep.
      }
      try {
        await options.scheduleKnowledgeAudits?.(call);
      } catch {
        // The next sweep checks the durable schedule again.
      }
      try {
        await options.sweepPluginInstallations?.();
      } catch {
        // Durable authorization still blocks revoked routes until reload succeeds.
      }
      try {
        await options.sweepAdminSessions?.(call);
      } catch {
        // Expired admin sessions are also rejected on read.
      }
      try {
        await options.sweepIngressEvents?.(call);
      } catch {
        // Ingress event retention sweep retries on next cycle.
      }
      try {
        await options.timelineStore.compactFinishedRuns(call, 15_000);
      } catch {
        // A pending batch and its cursor survive restarts.
        console.error("timeline_compaction_failed");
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
        if (!stopped) void startSweeps();
      }, intervalMs);
      timer.unref();
    },
    async runOnce() {
      const [result] = await Promise.all(startSweeps());
      return result;
    },
    async stop() {
      stopped = true;
      if (timer) {
        clearInterval(timer);
        timer = undefined;
      }
      await Promise.allSettled([inflight, temporary, polling]);
    },
  };
}

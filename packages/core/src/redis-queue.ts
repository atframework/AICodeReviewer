import { randomUUID } from "node:crypto";

import type {
  QueueBackoffConfig,
  QueueDequeueOptions,
  QueueEnqueueOptions,
  QueueJob,
  QueueJobStatus,
  QueueStats,
  ReviewQueue,
} from "./queue.js";

export interface RedisQueueOptions {
  readonly connection: {
    readonly url?: string;
    readonly host?: string;
    readonly port?: number;
    readonly password?: string;
    readonly db?: number;
    readonly tls?: boolean;
  };
  readonly keyPrefix?: string;
  readonly lockDurationMs?: number;
}

interface BullMqJobData {
  readonly workspaceId: string;
  readonly triggerName: string;
  readonly data: unknown;
  readonly maxAttempts: number;
  readonly backoff: QueueBackoffConfig;
  readonly enqueuedAt: number;
}

interface ActiveBullMqJob {
  readonly job: {
    readonly id: string | number;
    moveToCompleted(returnValue: unknown, token: string, fetchNext?: boolean): Promise<unknown>;
    moveToFailed(error: Error, token: string, fetchNext?: boolean): Promise<unknown>;
    moveToWait(token?: string): Promise<unknown>;
  };
  readonly token: string;
  lost?: boolean;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type BullMqModule = any;

async function loadBullMq(): Promise<BullMqModule> {
  try {
    return await import("bullmq");
  } catch (error) {
    throw new Error(
      `Could not load bullmq for the Redis queue. Check the optional dependency installation. Cause: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}

function buildRedisConnection(options: RedisQueueOptions["connection"]): Record<string, unknown> {
  if (options.url) {
    // BullMQ forwards url to ioredis, preserving TLS, ACL identity and URI decoding.
    return { url: options.url };
  }
  return {
    host: options.host ?? "localhost",
    port: options.port ?? 6379,
    ...(options.password ? { password: options.password } : {}),
    ...(options.db !== undefined ? { db: options.db } : {}),
    ...(options.tls ? { tls: {} } : {}),
  };
}

function convertBullMqStatus(status: string): QueueJobStatus {
  switch (status) {
    case "waiting":
    case "delayed":
      return "queued";
    case "active":
      return "running";
    case "completed":
      return "completed";
    case "failed":
      return "dead";
    default:
      return "queued";
  }
}

export async function createRedisQueue(options: RedisQueueOptions): Promise<ReviewQueue> {
  const bullMq = await loadBullMq();
  const connection = buildRedisConnection(options.connection);
  const keyPrefix = options.keyPrefix ?? "aicr:";
  const lockDuration = options.lockDurationMs ?? 30_000;

  const queue = new bullMq.Queue("review-jobs", {
    connection,
    prefix: keyPrefix,
    defaultJobOptions: {
      attempts: 3,
      backoff: {
        type: "exponential",
        delay: 2000,
      },
      removeOnComplete: { count: 1000 },
      removeOnFail: { count: 5000 },
    },
  });
  const worker = new bullMq.Worker("review-jobs", undefined, {
    connection,
    prefix: keyPrefix,
    autorun: false,
    lockDuration,
    stalledInterval: Math.min(lockDuration, 30_000),
  });
  const activeJobs = new Map<string, ActiveBullMqJob>();
  let fetching = 0;
  let closing: Promise<void> | undefined;
  let stalledCheck: Promise<void> | undefined;
  let renewalTimer: ReturnType<typeof setTimeout> | undefined;
  let renewing: Promise<void> | undefined;

  worker.on("error", () => console.warn(JSON.stringify({ msg: "redis_queue_worker_error" })));

  async function renewLocks() {
    const jobs = [...activeJobs].filter(([, active]) => !active.lost);
    if (!jobs.length) return;
    try {
      const failed = new Set<string>(await worker.extendJobLocks(jobs.map(([id]) => id), jobs.map(([, active]) => active.token), lockDuration));
      for (const [id, active] of jobs) {
        if (failed.has(id) && activeJobs.get(id) === active) active.lost = true;
      }
    } catch {
      console.warn(JSON.stringify({ msg: "redis_queue_lock_renewal_failed" }));
    }
  }

  function scheduleRenewal() {
    if (closing || renewalTimer || renewing || !activeJobs.size) return;
    renewalTimer = setTimeout(() => {
      renewalTimer = undefined;
      renewing = renewLocks().finally(() => {
        renewing = undefined;
        scheduleRenewal();
      });
    }, Math.max(1, Math.floor(lockDuration / 3)));
    renewalTimer.unref();
  }

  async function settle(jobId: string, complete: (active: ActiveBullMqJob) => Promise<unknown>) {
    const active = activeJobs.get(jobId);
    if (!active) return;
    try { await complete(active); }
    finally {
      if (activeJobs.get(jobId) === active) activeJobs.delete(jobId);
      if (!activeJobs.size && renewalTimer) {
        clearTimeout(renewalTimer);
        renewalTimer = undefined;
      }
    }
  }

  return {
    kind: "redis",

    close(): Promise<void> {
      if (activeJobs.size > 0 || fetching > 0) return Promise.reject(new Error("Redis queue still has active jobs; drain its worker before closing."));
      closing ??= (async () => {
        try { await worker.close(); } finally { await queue.close(); }
      })();
      return closing;
    },

    async enqueue<T>(data: T, opts: QueueEnqueueOptions): Promise<QueueJob<T>> {
      const backoffConfig = opts.backoff ?? { kind: "exponential", baseMs: 2000, maxMs: 60000, jitter: true };
      const jobData: BullMqJobData = {
        workspaceId: opts.workspaceId,
        triggerName: opts.triggerName,
        data,
        maxAttempts: opts.maxAttempts ?? 3,
        backoff: backoffConfig,
        enqueuedAt: Date.now(),
      };

      const bullJob = await queue.add("review", jobData, {
        ...(opts.id !== undefined ? { jobId: opts.id } : {}),
        attempts: opts.maxAttempts ?? 3,
        backoff: {
          type: backoffConfig.kind === "constant" ? "fixed" : backoffConfig.kind,
          delay: backoffConfig.baseMs,
        },
        // BullMQ `delay` guarantees not-before, not exact wake time.
        ...(opts.availableAt !== undefined
          ? { delay: Math.max(0, opts.availableAt - Date.now()) }
          : {}),
      });

      return {
        id: bullJob.id as string,
        workspaceId: opts.workspaceId,
        triggerName: opts.triggerName,
        data,
        attempt: 0,
        maxAttempts: opts.maxAttempts ?? 3,
        status: "queued",
        enqueuedAt: jobData.enqueuedAt,
      };
    },

    async dequeue(
      workerId: string,
      _concurrencyLimit?: number,
      options?: QueueDequeueOptions,
    ): Promise<QueueJob | undefined> {
      if (closing) throw new Error("Redis queue is closed.");
      fetching++;
      try {
        // A manually polled BullMQ worker does not start stalled recovery on its own.
        stalledCheck ??= worker.startStalledCheckTimer().catch((error: unknown) => {
          stalledCheck = undefined;
          throw error;
        });
        await stalledCheck;
        const token = `${workerId}-${randomUUID()}`;
        const bullJob = await worker.getNextJob(token, { block: false });
        if (!bullJob) return undefined;
        const id = String(bullJob.id);
        const jobData = bullJob.data as BullMqJobData;
        // A local executor may still be unwinding after losing its lease.
        if (activeJobs.has(id) || options?.excludedWorkspaceIds?.includes(jobData.workspaceId)) {
          await bullJob.moveToWait(token);
          return undefined;
        }
        // Match BullMQ's processor path when the stalled-retry limit has been exceeded.
        if (bullJob.deferredFailure) {
          await bullJob.moveToFailed(new bullMq.UnrecoverableError(bullJob.deferredFailure), token, false);
          return undefined;
        }

        activeJobs.set(id, { job: bullJob, token });
        scheduleRenewal();
        return {
          id,
          workspaceId: jobData.workspaceId,
          triggerName: jobData.triggerName,
          data: jobData.data,
          attempt: bullJob.attemptsMade + 1,
          maxAttempts: jobData.maxAttempts,
          status: "running",
          enqueuedAt: jobData.enqueuedAt,
          startedAt: Date.now(),
        };
      } finally {
        fetching--;
      }
    },

    async complete(jobId: string): Promise<void> {
      await settle(jobId, active => active.job.moveToCompleted(undefined, active.token, false));
    },

    async fail(jobId: string, error: Error): Promise<void> {
      await settle(jobId, active => active.job.moveToFailed(error, active.token, false));
    },

    async getStats(): Promise<QueueStats> {
      const counts = await queue.getJobCounts(
        "waiting",
        "active",
        "completed",
        "failed",
        "delayed",
      );

      return {
        queued: (counts.waiting ?? 0) + (counts.delayed ?? 0),
        running: counts.active ?? 0,
        completed: counts.completed ?? 0,
        failed: 0,
        dead: counts.failed ?? 0,
      };
    },

    async getJob(jobId: string): Promise<QueueJob | undefined> {
      const bullJob = await queue.getJob(jobId);
      if (!bullJob) return undefined;

      const jobData = bullJob.data as BullMqJobData;
      return {
        id: String(bullJob.id),
        workspaceId: jobData.workspaceId,
        triggerName: jobData.triggerName,
        data: jobData.data,
        attempt: bullJob.attemptsMade,
        maxAttempts: jobData.maxAttempts,
        status: convertBullMqStatus(await bullJob.getState()),
        enqueuedAt: jobData.enqueuedAt,
        ...(bullJob.timestamp ? { startedAt: bullJob.timestamp } : {}),
        ...(bullJob.failedReason ? { lastError: bullJob.failedReason } : {}),
      };
    },

    async getDeadJobs(): Promise<readonly QueueJob[]> {
      const failed = await queue.getFailed(0, -1);
      return failed.map((bullJob: { id: string | number; data: BullMqJobData; attemptsMade: number; failedReason?: string }) => {
        const jobData = bullJob.data;
        return {
          id: String(bullJob.id),
          workspaceId: jobData.workspaceId,
          triggerName: jobData.triggerName,
          data: jobData.data,
          attempt: bullJob.attemptsMade,
          maxAttempts: jobData.maxAttempts,
          status: "dead" as QueueJobStatus,
          enqueuedAt: jobData.enqueuedAt,
          ...(bullJob.failedReason ? { lastError: bullJob.failedReason } : {}),
        };
      });
    },

    async requeueDead(jobId: string): Promise<QueueJob | undefined> {
      const bullJob = await queue.getJob(jobId);
      if (!bullJob) return undefined;

      const state = await bullJob.getState();
      if (state !== "failed") return undefined;

      await bullJob.retry();

      const jobData = bullJob.data as BullMqJobData;
      return {
        id: String(bullJob.id),
        workspaceId: jobData.workspaceId,
        triggerName: jobData.triggerName,
        data: jobData.data,
        attempt: 0,
        maxAttempts: jobData.maxAttempts,
        status: "queued",
        enqueuedAt: jobData.enqueuedAt,
      };
    },

    async purgeDead(maxAgeMs?: number): Promise<number> {
      const failed = await queue.getFailed(0, -1);
      let purged = 0;
      const now = Date.now();

      for (const bullJob of failed) {
        const jobData = bullJob.data as BullMqJobData;
        if (maxAgeMs !== undefined && (now - jobData.enqueuedAt) <= maxAgeMs) continue;

        await bullJob.remove();
        purged++;
      }

      return purged;
    },
  };
}

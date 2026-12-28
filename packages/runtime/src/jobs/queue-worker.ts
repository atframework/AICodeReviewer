import { randomUUID } from "node:crypto";

import { createSdkError, ErrorCode, SdkError, type Call } from "@aicr/plugin-sdk";
import type { Queue, QueueLease } from "@aicr/plugin-sdk/contracts/storage";

interface HeartbeatOptions {
  readonly queue: Queue;
  readonly lease: QueueLease;
  readonly ttlMs: number;
  readonly call: Call;
  readonly intervalMs?: number;
  /** Use the queue's clock to enforce the last confirmed expiry across renewals. */
  readonly now?: () => number;
}

/** Share the same cancellation controller with long-lived formal reviews. */
export function startLeaseHeartbeat(input: HeartbeatOptions, controller: AbortController) {
  const forwardAbort = () => controller.abort(input.call.signal.reason);
  if (input.call.signal.aborted) {
    controller.abort(input.call.signal.reason);
  } else if (input.call.signal !== controller.signal) {
    input.call.signal.addEventListener("abort", forwardAbort, { once: true });
  }
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  let expiresAt = input.lease.expiresAt;
  const interval = input.intervalMs ?? Math.max(1_000, Math.floor(input.ttlMs / 3));

  const renewCall: Call = {
    ...input.call,
    signal: controller.signal,
    scope: { ...input.call.scope, signal: controller.signal },
  };

  function expire() {
    controller.abort(createSdkError(ErrorCode.LostLease, "errors.queue_stale_lease"));
  }

  function active() {
    if (stopped || controller.signal.aborted) return false;
    if (input.now && input.now() >= expiresAt) expire();
    return !controller.signal.aborted;
  }

  // Keep the old expiry armed while renew is pending. A late response must
  // never revive an expired worker, even if its timer has not run yet.
  function confirm(lease: QueueLease) {
    if (!input.now) return;
    clearTimeout(watchdog);
    expiresAt = lease.expiresAt;
    const remaining = Math.min(input.ttlMs, expiresAt - input.now());
    if (!Number.isFinite(expiresAt) || !(remaining > 0)) return expire();
    watchdog = setTimeout(expire, remaining).unref();
  }

  function scheduleRenew(delay = interval) {
    if (active()) timer = setTimeout(() => { void renew(); }, delay).unref();
  }

  async function renew() {
    if (!active()) return;
    try {
      const lease = await input.queue.renew(
        { leaseId: input.lease.leaseId, fence: input.lease.fence, ttlMs: input.ttlMs }, renewCall,
      );
      if (!active()) return;
      if (lease.leaseId !== input.lease.leaseId || lease.fence !== input.lease.fence ||
          lease.holderId !== input.lease.holderId || lease.job.jobId !== input.lease.job.jobId) return expire();
      confirm(lease);
      scheduleRenew();
    } catch (error) {
      if (stopped || controller.signal.aborted) return;
      if (error instanceof SdkError && error.code === ErrorCode.LostLease) {
        controller.abort(error);
        return;
      }
      scheduleRenew(Math.min(interval, 1_000));
    }
  }

  confirm(input.lease);
  scheduleRenew();
  function stop() {
    stopped = true;
    clearTimeout(timer);
    clearTimeout(watchdog);
    input.call.signal.removeEventListener("abort", forwardAbort);
  }
  return { call: renewCall, stop };
}

export async function withLeaseHeartbeat<T>(input: HeartbeatOptions, run: (scopedCall: Call) => Promise<T>): Promise<T> {
  const heartbeat = startLeaseHeartbeat(input, new AbortController());
  try {
    return await run(heartbeat.call);
  } finally {
    heartbeat.stop();
  }
}

/**
 * Run one claim at a time per consumer. A busy worker scans again immediately.
 * Idle scans remain necessary because a committed job may have no notification.
 */
export function createQueueWorker(
  processNext: (holderId: string) => Promise<{ readonly processed: boolean }>,
  onError: (error: unknown) => void,
) {
  const holderId = `worker-${randomUUID()}`;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let active: Promise<void> | undefined;
  let stopping = false;
  let idleDelay = 50;

  function schedule(delay: number) {
    if (stopping || timer || active) return;
    timer = setTimeout(() => {
      timer = undefined;
      active = processNext(holderId).then(({ processed }) => {
        idleDelay = processed ? 0 : Math.min(1000, Math.max(50, idleDelay * 2));
      }).catch((error: unknown) => {
        idleDelay = 1000;
        onError(error);
      }).finally(() => {
        active = undefined;
        schedule(idleDelay);
      });
    }, delay).unref();
  }

  return {
    start() { schedule(0); },
    async stop() {
      stopping = true;
      clearTimeout(timer);
      await active;
    },
  };
}

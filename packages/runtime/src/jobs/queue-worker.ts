import { randomUUID } from "node:crypto";

import { ErrorCode, SdkError, type Call } from "@aicr/plugin-sdk";
import type { Queue, QueueLease } from "@aicr/plugin-sdk/contracts/storage";

/**
 * Periodically renew a queue lease while a long-running background job executes.
 * Aborts the returned signal immediately if renewal fails with `LostLease`,
 * preventing an expired worker from issuing new writes or external calls.
 */
export async function withLeaseHeartbeat<T>(
  input: {
    readonly queue: Queue;
    readonly lease: QueueLease;
    readonly ttlMs: number;
    readonly call: Call;
    readonly intervalMs?: number;
  },
  run: (scopedCall: Call) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const forwardAbort = () => controller.abort(input.call.signal.reason);
  if (input.call.signal.aborted) {
    controller.abort(input.call.signal.reason);
  } else {
    input.call.signal.addEventListener("abort", forwardAbort, { once: true });
  }
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const interval = input.intervalMs ?? Math.max(1_000, Math.floor(input.ttlMs / 3));

  const renewCall: Call = {
    ...input.call,
    signal: controller.signal,
    scope: { ...input.call.scope, signal: controller.signal },
  };

  function scheduleRenew() {
    if (stopped || controller.signal.aborted) return;
    timer = setTimeout(() => {
      timer = undefined;
      if (stopped || controller.signal.aborted) return;
      void input.queue
        .renew({ leaseId: input.lease.leaseId, fence: input.lease.fence, ttlMs: input.ttlMs }, renewCall)
        .then(() => {
          if (stopped) return;
          scheduleRenew();
        })
        .catch((error: unknown) => {
          if (stopped) return;
          if (error instanceof SdkError && error.code === ErrorCode.LostLease) {
            controller.abort(error);
            return;
          }
          // Transient renewal error: retry sooner while lease still has margin.
          if (!controller.signal.aborted) {
            timer = setTimeout(scheduleRenew, Math.min(interval, 1_000)).unref();
          }
        });
    }, interval).unref();
  }

  scheduleRenew();
  try {
    return await run(renewCall);
  } finally {
    stopped = true;
    clearTimeout(timer);
    input.call.signal.removeEventListener("abort", forwardAbort);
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

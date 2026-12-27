import type { QueueJob } from "@aicr/plugin-sdk/contracts/storage";
import { BACKGROUND_MODEL_DEFERRED } from "@aicr/runtime";

export function backgroundRetryAt(job: Pick<QueueJob, "attempts" | "lastReason">, now: number, expiresAt = Infinity): number {
  // Claims also count waits for the formal review. Give the first deferral
  // after a different reason one minute, then use the durable claim count.
  const attempt = job.lastReason === BACKGROUND_MODEL_DEFERRED ? job.attempts : 1;
  const minutes = attempt >= 6 ? 30 : 2 ** (attempt - 1);
  return Math.min(expiresAt, now + minutes * 60_000);
}

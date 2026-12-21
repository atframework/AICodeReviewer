import type { createReviewRouteShadowStore, ReviewRouteShadowJob } from "@aicr/store";

export type ShadowOutcome = "authorization_revoked" | "unavailable_source" | "unavailable_config" | "disabled" | "same_model" |
  "unpriced_model" | "shadow_budget" | "shadow_timeout" | "shadow_failure";

interface ShadowAssessment {
  readonly assessment: object;
  readonly costMicros: number | null;
}

interface ShadowExecutable {
  readonly globalBudgetMicros?: number;
  readonly reservationMicros: number;
  readonly budgetMicros: number | "unlimited";
  readonly maxConcurrent: number;
  readonly execute: (signal: AbortSignal) => Promise<ShadowAssessment>;
}

function unknown(job: ReviewRouteShadowJob, reason: ShadowOutcome) {
  return { decisionId: job.decisionId, executionId: job.executionId, source: job.phase, assessment: { state: "unknown", reason } };
}

export function createReviewRouteShadowWorker(options: {
  readonly queue: Pick<ReturnType<typeof createReviewRouteShadowStore>, "claim" | "start" | "settle" | "expire">;
  readonly prepare: (job: ReviewRouteShadowJob, signal: AbortSignal) => Promise<ShadowExecutable | ShadowOutcome>;
  readonly log: (message: string) => void;
  readonly pollMs?: number;
}) {
  const { queue, prepare, log, pollMs = 5_000 } = options;
  const shutdown = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<void> | undefined;
  let reported = false;
  let delayMs = pollMs;

  async function dispatch(): Promise<boolean> {
    await queue.expire();
    const job = await queue.claim();
    if (!job) return false;
    const deadline = AbortSignal.timeout(Math.min(2_147_483_647, Math.max(1, job.remainingMs)));
    const signal = AbortSignal.any([shutdown.signal, deadline]);
    let started = false;
    try {
      const plan = await prepare(job, signal);
      signal.throwIfAborted();
      if (typeof plan === "string") {
        await queue.settle(job, unknown(job, plan), 0);
        return true;
      }
      const admission = await queue.start(job, { costMicros: plan.reservationMicros,
        ...(plan.globalBudgetMicros !== undefined ? { globalBudgetMicros: plan.globalBudgetMicros } : {}),
        dailyBudgetMicros: plan.budgetMicros, maxConcurrent: plan.maxConcurrent });
      if (admission === "busy") return true;
      started = admission === "started";
      if (!started) {
        await queue.settle(job, unknown(job, "shadow_budget"), 0);
        return true;
      }
      signal.throwIfAborted();
      const result = await plan.execute(signal);
      await queue.settle(job, result.assessment, result.costMicros);
    } catch {
      if (!shutdown.signal.aborted) {
        await queue.settle(job, unknown(job, deadline.aborted ? "shadow_timeout" : "shadow_failure"), started ? null : 0);
      }
    }
    return true;
  }

  function wake(): void {
    if (shutdown.signal.aborted || running) return;
    clearTimeout(timer);
    running = dispatch().then(found => {
      reported = false;
      delayMs = found ? pollMs : Math.min(60_000, delayMs * 2);
    }).catch(() => {
      if (!reported) log("Could not process the review shadow queue.");
      reported = true;
      delayMs = Math.min(60_000, delayMs * 2);
    }).finally(() => {
      running = undefined;
      if (!shutdown.signal.aborted) {
        timer = setTimeout(wake, delayMs);
        timer.unref();
      }
    });
  }

  return {
    wake,
    async close(): Promise<void> {
      shutdown.abort();
      clearTimeout(timer);
      await running;
    },
  };
}

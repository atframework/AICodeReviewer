import { LlmBudgetExceededError } from "@aicr/llm";
import type { createReviewLongTaskStore, ReviewLongTaskStep } from "@aicr/store";

type Queue = ReturnType<typeof createReviewLongTaskStore>;
type Claim = NonNullable<Awaited<ReturnType<Queue["claim"]>>>;
type Route = NonNullable<Claim["route"]>;
type Receipt = Parameters<Queue["settleStep"]>[2];

interface LongTaskExecution {
  readonly classifierCeilingMicros: number;
  readonly recoverRoute: Route;
  readonly authorize: () => Promise<boolean>;
  readonly classify: (signal: AbortSignal) => Promise<{ readonly route: Route; readonly costMicros: number }>;
  readonly ceilingFor: (step: ReviewLongTaskStep, route: Route) => number;
  readonly execute: (input: {
    readonly step: ReviewLongTaskStep;
    readonly ordinal: number;
    readonly route: Route;
    readonly prior: readonly Receipt[];
    readonly signal: AbortSignal;
    readonly beforeRequest: () => Promise<void>;
  }) => Promise<Receipt & Required<Pick<Receipt, "acceptance">>>;
}

export function createReviewLongTaskWorker(options: {
  readonly queue: Queue;
  readonly prepare: (claim: Claim, signal: AbortSignal) => Promise<LongTaskExecution | undefined>;
  readonly leaseMs?: number;
}) {
  const { queue, prepare, leaseMs = 45_000 } = options;
  const shutdown = new AbortController();
  let active: Promise<boolean> | undefined;

  async function run(): Promise<boolean> {
    const task = await queue.claim(leaseMs);
    if (!task?.fence) return false;
    const fence = { taskId: task.taskId, fence: task.fence };
    const abandoned = new AbortController();
    const deadline = AbortSignal.timeout(Math.max(1, task.deadline - Date.now()));
    const signal = AbortSignal.any([shutdown.signal, abandoned.signal, deadline]);
    let heartbeat: Promise<void> | undefined;
    const timer = setInterval(() => {
      if (signal.aborted || heartbeat) return;
      heartbeat = queue.renew(fence, leaseMs).then(renewed => {
        if (!renewed) abandoned.abort();
      }).catch(error => abandoned.abort(error)).finally(() => { heartbeat = undefined; });
    }, Math.max(1, Math.floor(leaseMs / 3)));
    timer.unref();
    let failure: Parameters<Queue["fail"]>[1] = "source_unavailable";
    try {
      signal.throwIfAborted();
      const work = await prepare(task, signal);
      if (!work || !await work.authorize()) {
        await queue.fail(fence, failure);
        return true;
      }
      const beforeRequest = async () => {
        signal.throwIfAborted();
        if (!await queue.renew(fence, leaseMs)) {
          abandoned.abort();
          throw signal.reason;
        }
        if (!await work.authorize()) throw new Error("Long task source is no longer authorized.");
        signal.throwIfAborted();
      };
      let route = task.route;
      if (!route) {
        failure = "classification_failed";
        if (task.classificationStarted) {
          route = work.recoverRoute;
          if (!await queue.setRoute(fence, route)) return true;
        } else {
          if (!await queue.reserveClassification(fence, work.classifierCeilingMicros)) {
            await queue.fail(fence, "budget");
            return true;
          }
          await beforeRequest();
          const classified = await work.classify(signal);
          route = classified.route;
          if (!await queue.setRoute(fence, route, classified.costMicros)) {
            await queue.fail(fence, failure);
            return true;
          }
        }
      }
      const prior = [...task.completed];
      if (prior.some(receipt => !receipt.acceptance)) {
        await queue.fail(fence, "criterion_unassessed");
        return true;
      }
      failure = "step_failed";
      for (let ordinal = task.nextStep; ordinal < task.plan.steps.length; ordinal++) {
        const step = task.plan.steps[ordinal]!;
        await beforeRequest();
        if (!await queue.beginStep(fence, ordinal, work.ceilingFor(step, route))) {
          await queue.fail(fence, "budget");
          return true;
        }
        const receipt = await work.execute({ step, ordinal, route, prior, signal, beforeRequest });
        await beforeRequest();
        if (!await queue.settleStep(fence, ordinal, receipt)) {
          await queue.fail(fence, failure);
          return true;
        }
        prior.push(receipt);
        if (receipt.acceptance.assessment !== "answered") return true;
      }
    } catch (error) {
      // Leave an interrupted lease for the owning store to retire or recover.
      if (!signal.aborted) await queue.fail(fence, error instanceof LlmBudgetExceededError ? "budget" : failure);
    } finally {
      clearInterval(timer);
      await heartbeat;
    }
    return true;
  }

  return {
    tick(): Promise<boolean> {
      if (shutdown.signal.aborted) return Promise.resolve(false);
      return active ??= run().finally(() => { active = undefined; });
    },
    async close(): Promise<void> {
      shutdown.abort();
      await active;
    },
  };
}

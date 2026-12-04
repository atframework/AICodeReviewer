import type { SendResult } from "./otlp-metrics-transport.js";

interface ExportConfig {
  readonly revision: string;
  readonly intervalMs: number;
}

export interface PushStatus {
  readonly state: "disabled" | "scheduled" | "sending" | SendResult["state"];
  readonly lastAttemptAt: number | null;
  readonly lastSuccessAt: number | null;
  readonly nextAttemptAt: number | null;
  readonly attempts: number;
  readonly failures: number;
  readonly rejectedPoints?: string;
}

export function createOtlpPushController<Settings extends ExportConfig>(options: {
  readonly send: (config: Settings, signal: AbortSignal) => Promise<SendResult>;
  readonly now?: () => number;
  readonly random?: () => number;
}) {
  const now = options.now ?? Date.now;
  const random = options.random ?? Math.random;
  let selected: Settings | undefined;
  let signal = new AbortController();
  let active: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let due = 0;
  let lastAttemptAt: number | null = null;
  let lastSuccessAt: number | null = null;
  let attempts = 0;
  let failures = 0;
  let consecutiveTransientFailures = 0;
  let lastResult: SendResult | undefined;

  function schedule(): void {
    if (!selected || stopped || active || timer) return;
    // Timer intervals are re-evaluated after wakeup if a platform timeout bound was reached.
    timer = setTimeout(() => {
      timer = undefined;
      void tick();
    }, Math.max(0, Math.min(due - now(), 2_147_483_647)));
    timer.unref();
  }

  function tick(): Promise<void> {
    if (active) return active;
    if (stopped || !selected || now() < due) {
      schedule();
      return Promise.resolve();
    }
    const current = selected;
    const currentSignal = signal.signal;
    lastAttemptAt = now();
    attempts++;
    active = Promise.resolve().then(() => options.send(current, currentSignal)).catch((): SendResult => ({ state: "transport_error" }))
      .then(result => {
        if (currentSignal.aborted) return;
        lastResult = result;
        const ended = now();
        if (result.state === "sent") lastSuccessAt = ended;
        else if (result.state !== "cancelled" && result.state !== "empty") failures++;
        const canRetry = result.state === "transport_error" || (result.state === "http_error" && result.retryable);
        consecutiveTransientFailures = canRetry ? Math.min(consecutiveTransientFailures + 1, 8) : 0;
        const backoff = canRetry ? Math.min(600_000, current.intervalMs * 2 ** consecutiveTransientFailures) * (1 + random() * 0.2) : 0;
        const wait = result.state === "http_error" && result.retryAfterMs !== undefined ? result.retryAfterMs : backoff;
        due = ended + Math.max(current.intervalMs, wait);
      }).finally(() => {
        active = undefined;
        schedule();
      });
    return active;
  }

  return {
    configure(config?: Settings): void {
      if (stopped || config?.revision === selected?.revision) return;
      signal.abort();
      signal = new AbortController();
      if (timer) clearTimeout(timer);
      timer = undefined;
      selected = config;
      lastResult = undefined;
      consecutiveTransientFailures = 0;
      lastAttemptAt = null;
      lastSuccessAt = null;
      due = now();
      schedule();
    },
    tick,
    status(): PushStatus {
      return {
        state: !selected || stopped ? "disabled" : active ? "sending" : lastResult?.state ?? "scheduled",
        lastAttemptAt, lastSuccessAt, nextAttemptAt: selected && !stopped && !active ? due : null,
        attempts, failures, ...(lastResult?.state === "partial" ? { rejectedPoints: lastResult.rejected } : {}),
      };
    },
    async stop(): Promise<void> {
      stopped = true;
      signal.abort();
      if (timer) clearTimeout(timer);
      timer = undefined;
      await active;
    },
  };
}

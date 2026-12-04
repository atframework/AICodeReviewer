import { SEARCH_OBSERVATION_BATCH_SIZE, type SearchObservation } from "@aicr/store";

const maxPending = 2048;
const flushIntervalMs = 250;

export function createSearchObservationCollector(write: (entries: readonly SearchObservation[]) => Promise<void>) {
  const pending: SearchObservation[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let writing: Promise<void> | undefined;
  let closing: Promise<void> | undefined;
  let closed = false;
  let dropped = 0;
  let unconfirmed = 0;
  let writeFailures = 0;

  function schedule(): void {
    if (closed || timer || writing || pending.length === 0) return;
    timer = setTimeout(() => {
      timer = undefined;
      void flush();
    }, flushIntervalMs);
    timer.unref();
  }

  function flush(): Promise<void> {
    if (writing) return writing;
    if (!pending.length) return Promise.resolve();
    const batch = pending.splice(0, SEARCH_OBSERVATION_BATCH_SIZE);
    writing = Promise.resolve().then(() => write(batch)).catch(() => {
      // A failed write may have committed before losing its response.
      unconfirmed += batch.length;
      writeFailures++;
      if (closed) dropped += pending.splice(0).length;
    }).finally(() => {
      writing = undefined;
      schedule();
    });
    return writing;
  }

  return {
    observe(entry: SearchObservation): void {
      if (closed || pending.length >= maxPending) {
        dropped++;
        return;
      }
      pending.push(entry);
      schedule();
    },
    status() {
      return { pending: pending.length, dropped, unconfirmed, writeFailures };
    },
    close(): Promise<void> {
      if (closing) return closing;
      closed = true;
      if (timer) clearTimeout(timer);
      closing = (async () => {
        await writing;
        while (pending.length) await flush();
      })();
      return closing;
    },
  };
}

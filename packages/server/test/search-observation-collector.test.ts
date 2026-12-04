import { describe, expect, it } from "vitest";

import type { SearchObservation } from "@aicr/store";
import { createSearchObservationCollector } from "../src/search-observation-collector.js";

describe("search observation collector", () => {
  const event: SearchObservation = { id: "event", workspace: "alpha", occurredAt: 1, kind: "lookup", outcome: "hit" };

  it("bounds the queue, serializes batches and drains successful writes", async () => {
    const batches: number[] = [];
    let inflight = 0;
    const collector = createSearchObservationCollector(async (batch) => {
      expect(++inflight).toBe(1);
      await Promise.resolve();
      batches.push(batch.length);
      inflight--;
    });
    for (let i = 0; i < 2050; i++) collector.observe({ ...event, id: String(i) });
    expect(collector.status()).toEqual({ pending: 2048, dropped: 2, unconfirmed: 0, writeFailures: 0 });
    await collector.close();
    expect(batches).toEqual(Array<number>(16).fill(128));
    expect(collector.status()).toEqual({ pending: 0, dropped: 2, unconfirmed: 0, writeFailures: 0 });
  });

  it("retains uncertainty for a failed shutdown write and drops the remaining unsent observations", async () => {
    let writes = 0;
    const collector = createSearchObservationCollector(async () => { writes++; throw new Error("unavailable"); });
    for (let i = 0; i < 256; i++) collector.observe({ ...event, id: String(i) });
    await collector.close();
    expect(writes).toBe(1);
    expect(collector.status()).toEqual({ pending: 0, dropped: 128, unconfirmed: 128, writeFailures: 1 });
  });
});

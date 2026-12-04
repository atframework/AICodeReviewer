import { setImmediate as nextTurn } from "node:timers/promises";

import * as reviewStore from "@aicr/store";
import { expect, it, vi } from "vitest";

import { closeServerApp } from "../src/index.js";
import { recordWebhookEvent } from "../src/webhook-events.js";

it("drains asynchronous webhook audit writes before closing the business store", async () => {
  const store = reviewStore.createStoreDb(":memory:");
  let release = () => {};
  const write = new Promise<void>(resolve => { release = resolve; });
  const insert = vi.spyOn(reviewStore, "insertWebhookEvent").mockReturnValue(write);
  try {
    recordWebhookEvent(store, { decision: "executed" });
    const closing = closeServerApp({ store });
    await nextTurn();
    expect(store.sqlite.open).toBe(true);
    release();
    await closing;
    expect(store.sqlite.open).toBe(false);
  } finally {
    release();
    insert.mockRestore();
    if (store.sqlite.open) await closeServerApp({ store });
  }
});

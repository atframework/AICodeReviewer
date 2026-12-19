import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { closeStoreDb, createStoreDb } from "../src/database.js";
import { createReviewModelRequestStore, type ReviewModelRequestReceipt } from "../src/review-model-requests.js";

const pgUrl = process.env.AICR_PG_TEST_URL;

describe.each(["sqlite", "postgres"] as const)("built-in model request receipts (%s)", backend => {
  it.skipIf(backend === "postgres" && !pgUrl)("settles once, tracks unresolved calls, and expires receipts by namespace", async () => {
    const fixture = resolve("build/tmp/model-request-receipts");
    await mkdir(fixture, { recursive: true });
    const directory = await mkdtemp(join(fixture, "ledger-"));
    const schema = `aicr_receipts_${randomUUID().replaceAll("-", "")}`;
    const open = () => backend === "postgres" ? createStoreDb({ kind: "postgres", url: pgUrl!, schema })
      : Promise.resolve(createStoreDb(join(directory, "receipts.sqlite")));
    const database = await open();
    try {
      const identity = { workspaceId: "workspace", runId: "fixed-run" };
      const model = { providerId: "fixture", modelId: "primary-model" };
      const store = createReviewModelRequestStore(database, "review");
      const journal = store.journal(identity);
      const receipt: ReviewModelRequestReceipt = { state: "completed", status: 200, finishReason: "length",
        usage: { promptTokens: 40, cachedPromptTokens: 5, completionTokens: 5, totalTokens: 45 },
        estimatedCostUsd: 0.00005, pricing: "catalog" };
      const settle = await journal.begin(1, "primary", model);
      await expect(journal.begin(1, "primary", model)).rejects.toThrow("already reserved");
      await settle(receipt);
      await settle(receipt);
      await expect(settle({ state: "rejected", status: 429 })).rejects.toThrow("no matching open receipt");
      await journal.begin(2, "compaction", model);
      const interrupted: ReviewModelRequestReceipt = { state: "interrupted", status: 200, interruptionReason: "response_limit", terminalEvent: "missing",
        stream: { elapsedMs: 3000, remainingMs: 90, bytes: 1000, headersMs: 9, firstByteMs: 15, lastByteMs: 2100 } };
      await (await journal.begin(3, "follow_up", model))(interrupted);
      const recovered = { state: "completed", status: 200, retryOfTurn: 3, terminalEvent: "observed" } as const;
      await (await journal.begin(4, "follow_up", model))(recovered);
      const peer = await open();
      try {
        const read = createReviewModelRequestStore(peer, "review");
        const retry = await read.journal(identity).begin(1, "follow_up", { ...model, modelId: "fallback-model" });
        await retry({ state: "rejected", status: 429, finishReason: "length", retryOfTurn: 4, terminalEvent: "observed", retryAfterSeconds: 17, stream: interrupted.stream! });
        const rows = await read.readRun(identity);
        expect(rows).toHaveLength(5);
        expect(rows).toEqual(expect.arrayContaining([
          expect.objectContaining({ phase: "primary", receipt }),
          expect.objectContaining({ phase: "compaction", receipt: null }),
          expect.objectContaining({ phase: "follow_up", modelId: "primary-model", receipt: interrupted }),
          expect.objectContaining({ phase: "follow_up", modelId: "primary-model", receipt: recovered }),
          expect.objectContaining({ phase: "follow_up", modelId: "fallback-model", receipt: { state: "rejected", status: 429, retryAfterSeconds: 17 } }),
        ]));
        expect(new Set(rows.map(row => row.invocationId)).size).toBe(2);
        expect(await read.readRun({ ...identity, workspaceId: "unrelated" })).toEqual([]);
        const separate = createReviewModelRequestStore(peer, "another");
        expect(await separate.readRun(identity)).toEqual([]);
        const notSent = await separate.journal(identity).begin(1, "primary", model);
        await notSent({ state: "not_sent" });
        await read.purgeBefore(Date.now() + 1_000);
        expect(await read.readRun(identity)).toEqual([]);
        expect(await separate.readRun(identity)).toEqual([expect.objectContaining({ receipt: { state: "not_sent" } })]);
      } finally {
        await closeStoreDb(peer);
      }
    } finally {
      if (database.kind === "postgres") await database.pool.query(`DROP SCHEMA "${schema}" CASCADE`);
      await closeStoreDb(database);
      await rm(directory, { recursive: true, force: true });
    }
  });
});

import { randomUUID } from "node:crypto";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import { expect, it } from "vitest";

import { appendSearchReceipt, readSearchReceipts } from "../src/search-receipts.js";

it("accepts one bounded structured receipt per query and discards partial frames", async () => {
  const fixture = resolve("build/tmp/search-receipts");
  await mkdir(fixture, { recursive: true });
  const root = await mkdtemp(join(fixture, "spool-"));
  try {
    const path = join(root, "queries.ndjson");
    await writeFile(path, "", { flag: "wx" });
    const queryId = randomUUID();
    const observation = { queryId, durationMs: 12, outcome: "matched" as const, truncated: false, pattern: "private fixture query" };
    await appendSearchReceipt(path, { observedAt: 100, observation });
    await appendSearchReceipt(path, { observedAt: 101, observation });
    await appendSearchReceipt(path, { observedAt: 99, observation: { ...observation, queryId: randomUUID() } });
    await appendFile(path, "{malformed}\n{\"observedAt\":");
    expect(await readSearchReceipts(path, 100, 101)).toEqual([{ observedAt: 100,
      observation: { queryId, durationMs: 12, outcome: "matched", truncated: false } }]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

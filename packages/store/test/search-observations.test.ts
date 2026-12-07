import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { closeStoreDb, createStoreDb } from "../src/database.js";
import { createSearchObservationStore, type SearchObservation } from "../src/search-observations.js";

const pgUrl = process.env.AICR_PG_TEST_URL;

describe.each(["sqlite", "postgres"] as const)("stored search observations (%s)", kind => {
  it.skipIf(kind === "postgres" && !pgUrl)("isolates scopes, deduplicates batches and reads through a fresh connection", async () => {
    const fixture = resolve("build/tmp/search-observations");
    await mkdir(fixture, { recursive: true });
    const directory = await mkdtemp(join(fixture, "store-"));
    const schema = `aicr_search_${randomUUID().replaceAll("-", "")}`;
    const open = () => kind === "sqlite" ? Promise.resolve(createStoreDb(join(directory, "search.sqlite"))) :
      createStoreDb({ kind: "postgres" as const, url: pgUrl!, schema });
    const primary = await open();
    const writer = createSearchObservationStore(primary, "primary");
    try {
      const events: SearchObservation[] = [
        { id: "hit", workspace: "alpha", occurredAt: 100, kind: "lookup", outcome: "hit", durationMs: 50 },
        { id: "miss", workspace: "beta", occurredAt: 105, kind: "lookup", outcome: "miss", durationMs: 50.1 },
        { id: "end", workspace: "alpha", occurredAt: 110, kind: "lookup", outcome: "hit" },
        { id: "updated", workspace: "alpha", occurredAt: 111, kind: "incremental", outcome: "published", durationMs: 230 },
        { id: "broken", workspace: "alpha", occurredAt: 112, kind: "validation", outcome: "lookup:content" },
      ];
      await writer.append(events);
      await writer.append(events);
      await writer.close();
      const replica = await open();
      const reader = createSearchObservationStore(replica, "primary");
      const separate = createSearchObservationStore(replica, "separate");
      try {
        await separate.append(events);
        const window = { from: 100, to: 110 };
        const rows = await reader.read(window);
        expect(rows.map(row => [row.outcome, Number(row.events), row.duration_bucket]).sort()).toEqual([["hit", 1, 1], ["miss", 1, 2]]);
        expect(await reader.workspaces(window)).toEqual({ ids: ["alpha", "beta"], truncated: false });
        expect(await reader.read({ ...window, workspace: "beta" })).toHaveLength(1);
        expect((await reader.read({ from: 111, to: 113, workspace: "alpha" }))
          .map(row => [row.kind, row.outcome, Number(row.events)]).sort()).toEqual([
          ["incremental", "published", 1], ["validation", "lookup:content", 1],
        ]);
        expect((await reader.readExportWindow(window.from, window.to, ["alpha"])).map(row => [row.workspace_id ?? "global", row.outcome]).sort())
          .toEqual([["alpha", "hit"], ["global", "hit"], ["global", "miss"]]);
        await reader.purgeBefore(105);
        expect((await reader.read(window)).map(row => row.outcome)).toEqual(["miss"]);
        expect(await separate.read(window)).toHaveLength(2);
        const peer = createSearchObservationStore(primary, "primary");
        try {
          const publishers = await Promise.all([reader.claimMetricsPublication(60_000), peer.claimMetricsPublication(60_000)]);
          expect(publishers.sort()).toEqual([false, true]);
          expect(await separate.claimMetricsPublication(60_000)).toBe(true);
          if (primary.kind === "sqlite") primary.sqlite.prepare("UPDATE review_metrics_publishers SET next_due=0 WHERE namespace=?").run("primary");
          else await primary.pool.query("UPDATE review_metrics_publishers SET next_due=0 WHERE namespace=$1", ["primary"]);
          expect(await peer.claimMetricsPublication(60_000)).toBe(true);
          const sample = { id: "shared-cache", workspace: "alpha", readySnapshots: 1, complete: true,
            bytes: { checkout: 9_007_199_254_740_993n, index: 25n, residual: 13n } };
          expect((await Promise.all([reader.recordCapacity(sample, 60_000), peer.recordCapacity(sample, 60_000)])).sort())
            .toEqual([false, true]);
          if (primary.kind === "sqlite") primary.sqlite.prepare("UPDATE review_search_capacity SET next_due=0 WHERE root_id=?").run(sample.id);
          else await primary.pool.query("UPDATE review_search_capacity SET next_due=0 WHERE root_id=$1", [sample.id]);
          expect(await reader.recordCapacity({ ...sample, workspace: "beta" }, 60_000)).toBe(false);
          expect(await reader.recordCapacity({ ...sample, complete: false, bytes: { ...sample.bytes, checkout: 1n } }, 60_000)).toBe(true);
          expect(await reader.currentCapacity(0, "alpha")).toMatchObject({ truncated: false,
            roots: [{ checkout_bytes: "9007199254740993", attempt_complete: 0 }] });
          expect(await reader.currentCapacity(0, "beta")).toEqual({ truncated: false, roots: [] });
          expect(await separate.currentCapacity(0)).toEqual({ truncated: false, roots: [] });
        } finally {
          await peer.close();
        }
      } finally {
        await reader.close();
        await separate.close();
        await closeStoreDb(replica);
      }
    } finally {
      await writer.close();
      if (primary.kind === "postgres") await primary.pool.query(`DROP SCHEMA "${schema}" CASCADE`);
      await closeStoreDb(primary);
      await rm(directory, { recursive: true, force: true });
    }
  });
});

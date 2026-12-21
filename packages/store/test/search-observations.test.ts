import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { closeStoreDb, createStoreDb } from "../src/database.js";
import { createSearchObservationStore, type SearchObservation } from "../src/search-observations.js";
import { readMetricRollups } from "../src/review-metric-rollups.js";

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
        { id: "compact", workspace: "alpha", occurredAt: 120, kind: "query", outcome: "matched", durationMs: 30,
          truncated: true, delivery: { bytes: 182, tokens: 57, retry: "literal", truncation: "rows" } },
        { id: "legacy", workspace: "beta", occurredAt: 120, kind: "query", outcome: "matched", durationMs: 30, truncated: false },
        { id: "compact:diagnostic", workspace: "alpha", occurredAt: 114, kind: "query_diagnostic",
          outcome: "literal:error:regex:2:literal:matched::0" },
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
        expect(await reader.read({ from: 114, to: 115 })).toMatchObject([
          { events: 1, kind: "query_diagnostic", outcome: "literal:error:regex:2:literal:matched::0" },
        ]);
        const window = { from: 100, to: 110 };
        expect(await reader.read({ from: 120, to: 121 })).toMatchObject([{ events: 2, measured: 1, retries: 1,
          output_bytes: 182, estimated_tokens: 57, row_limits: 1, byte_limits: 0 }]);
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

          const hour = 3_600_000;
          const start = Math.floor(Date.now() / hour) * hour - hour;
          const whole = { from: start, to: start + hour };
          const partial = { from: start + 59_999, to: start + 120_000, workspace: "alpha" };
          await peer.append([
            { id: "before", workspace: "alpha", occurredAt: partial.from - 1, kind: "lookup", outcome: "miss", durationMs: 15 },
            { id: "inside", workspace: "alpha", occurredAt: partial.from, kind: "lookup", outcome: "hit", durationMs: 20 },
            { id: "other", workspace: "beta", occurredAt: start + 70_000, kind: "lookup", outcome: "hit", durationMs: 20 },
            { id: "after", workspace: "alpha", occurredAt: partial.to, kind: "lookup", outcome: "hit", durationMs: 20 },
          ]);
          const getCache = async () => {
            const select = "SELECT hourly, minutely, revision FROM review_metric_rollups WHERE namespace = ";
            return primary.kind === "sqlite"
              ? primary.sqlite.prepare(select + "? AND family='search' AND hour_at=?").get("primary", start) as { revision: string } | undefined
              : (await primary.pool.query<{ revision: string }>(select + "$1 AND family='search' AND hour_at=$2", ["primary", start])).rows[0];
          };
          expect((await reader.read(partial)).map(row => [row.outcome, Number(row.events)])).toEqual([["hit", 1]]);
          expect((await reader.read(whole)).map(row => [row.outcome, Number(row.events)]).sort()).toEqual([["hit", 3], ["miss", 1]]);
          const before = await getCache();
          expect(before).toMatchObject({ hourly: expect.any(String), minutely: expect.any(String) });
          const late = { id: "late", workspace: "alpha", occurredAt: start + 65_000, kind: "lookup", outcome: "hit", durationMs: 20 } as const;
          await peer.append([late, late]);
          const invalidated = await getCache();
          expect(invalidated).toMatchObject({ hourly: null, minutely: null });
          expect(invalidated?.revision).not.toBe(before?.revision);
          const rollupRows = async <T extends object>(sql: string, params: (string | number)[]) => {
            if (primary.kind === "sqlite") return primary.sqlite.prepare(sql).all(...params) as T[];
            let index = 0;
            return (await primary.pool.query<T>(sql.replace(/\?/gu, () => `$${++index}`), params)).rows;
          };
          // A rebuild that was reading the old version cannot replace an invalidation from the peer.
          await readMetricRollups({ kind, query: rollupRows, namespace: "primary", family: "search", window: whole,
            readRaw: async () => {
              await peer.append([{ ...late, id: "racing", workspace: "beta" }]);
              return [{ workspace_id: "alpha", bucket_at: start }];
            } });
          expect(await getCache()).toMatchObject({ hourly: null, minutely: null });
          const fresh = createSearchObservationStore(replica, "primary");
          try {
            expect((await fresh.read(partial)).map(row => [row.outcome, Number(row.events)])).toEqual([["hit", 2]]);
            expect((await fresh.readExportWindow(whole.from, whole.to, ["alpha"])).map(row => [row.workspace_id, row.outcome, Number(row.events)]))
              .toEqual(expect.arrayContaining([[null, "hit", 5], ["alpha", "hit", 3], ["alpha", "miss", 1]]));
            expect(await getCache()).toMatchObject({ hourly: expect.any(String), minutely: expect.any(String) });
            const persisted = await readMetricRollups({ kind, query: rollupRows, namespace: "primary", family: "search", window: whole,
              readRaw: async () => { throw new Error("Expected a persisted hourly cache hit."); } });
            expect(persisted).toEqual(expect.arrayContaining([expect.objectContaining({ workspace_id: "alpha", outcome: "hit" })]));
            await fresh.purgeBefore(whole.to);
            expect(await getCache()).toBeUndefined();
            expect(await fresh.read(whole)).toEqual([]);
          } finally { await fresh.close(); }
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

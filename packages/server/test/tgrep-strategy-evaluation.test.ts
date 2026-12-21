import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { evaluateTgrepStrategy, loadTgrepStrategyEvaluation, type TgrepStrategyCase, type TgrepStrategyPair } from "../src/tgrep-strategy-evaluation.js";

function pair(full: number, incremental: number, queryEqual = true): TgrepStrategyPair {
  return { fullFirstMs: full, fullUpdateMs: full, incrementalFirstMs: incremental, incrementalUpdateMs: incremental,
    queryEqual, indexBytes: 1024 };
}
function evaluationCase(pairs: readonly TgrepStrategyPair[], generatedAt = "2026-12-09T00:00:00.000Z"): TgrepStrategyCase {
  return { generatedAt, repositoryHash: "a".repeat(64), revisionA: "b".repeat(40), revisionB: "c".repeat(40),
    entries: 100, blobBytes: 1024, fallbacks: 0, pairs };
}

describe("tgrep strategy evaluation", () => {
  it("requires consistent queries, enough samples and a material p50/p95 advantage", () => {
    const candidate = evaluationCase(Array.from({ length: 8 }, () => pair(100, 80)));
    expect(evaluateTgrepStrategy([candidate])).toMatchObject({ decision: "candidate_enable", reasons: [] });
    expect(evaluateTgrepStrategy([evaluationCase(Array.from({ length: 8 }, () => pair(100, 80, false)))]))
      .toMatchObject({ decision: "keep_disabled", reasons: ["query_mismatch"] });
    expect(evaluateTgrepStrategy([evaluationCase(Array.from({ length: 8 }, () => pair(100, 110)))]))
      .toMatchObject({ decision: "keep_disabled", reasons: ["incremental_update_regression", "tail_regression"] });
    expect(evaluateTgrepStrategy([evaluationCase(Array.from({ length: 7 }, () => pair(100, 80)))]))
      .toMatchObject({ decision: "inconclusive", reasons: ["insufficient_samples"] });
    expect(evaluateTgrepStrategy([{ ...evaluationCase(Array.from({ length: 8 }, () => pair(100, 85))), fallbacks: 1 }]))
      .toMatchObject({ decision: "inconclusive", reasons: ["fallback_observed"] });
  });

  it("loads bounded fresh reports and recomputes the decision", async () => {
    await mkdir("build/tmp", { recursive: true });
    const root = await mkdtemp(join("build/tmp", "tgrep-strategy-report-"));
    try {
      const directory = join(root, "evaluations", "tgrep");
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, "broken.json"), "{");
      await writeFile(join(directory, "invalid.json"), '{"schemaVersion":1,"case":{}}');
      await writeFile(join(directory, "huge.json"), " ".repeat(1024 * 1024 + 1));
      await mkdir(join(directory, "folder.json"));
      expect(await loadTgrepStrategyEvaluation(root)).toBeUndefined();
      const report = { schemaVersion: 1, case: evaluationCase(Array.from({ length: 8 }, () => pair(100, 80))) };
      await writeFile(join(directory, "candidate.json"), JSON.stringify(report));
      const stale = { schemaVersion: 1,
        case: evaluationCase(Array.from({ length: 8 }, () => pair(100, 80)), "2020-01-01T00:00:00.000Z") };
      await writeFile(join(directory, "stale.json"), JSON.stringify(stale));
      const loaded = await loadTgrepStrategyEvaluation(root, Date.parse("2026-12-09T00:00:00.000Z"));
      expect(loaded).toMatchObject({ decision: "candidate_enable" });
      expect(loaded?.cases).toHaveLength(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("isolates benchmark contexts and deduplicates identical reports independent of filename", async () => {
    const root = await mkdtemp(join("build/tmp", "tgrep-context-"));
    try {
      const directory = join(root, "evaluations", "tgrep");
      await mkdir(directory, { recursive: true });
      const context = { build: "d".repeat(64), tool: "tgrep 1.2.7", environment: "e".repeat(64), strategy: "f".repeat(64) };
      const item = evaluationCase(Array.from({ length: 8 }, () => pair(100, 120)));
      const scope = { ...context, repositoryHash: item.repositoryHash };
      const now = Date.parse(item.generatedAt);
      for (const file of ["a", "copy"]) {
        await writeFile(join(directory, file + ".json"), JSON.stringify({ schemaVersion: 2, context, case: item }));
      }
      const report = await loadTgrepStrategyEvaluation(root, now, scope);
      expect(report?.decision).toBe("keep_disabled");
      expect(report?.digests).toHaveLength(1);
      for (const key of Object.keys(scope)) {
        expect(await loadTgrepStrategyEvaluation(root, now, { ...scope, [key]: "0".repeat(64) })).toBeUndefined();
      }
      expect(await loadTgrepStrategyEvaluation(root, now)).toBeUndefined();
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});

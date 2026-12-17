import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { evaluateTgrepStrategy, loadTgrepStrategyEvaluation, type TgrepStrategyCase, type TgrepStrategyPair } from "../src/tgrep-strategy-evaluation.js";
import { withTgrepStrategyEvaluation } from "../src/agent-improvement-loop.js";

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

  it("adds only actionable evaluation evidence to the improvement loop", () => {
    const collected = { evidence: [], omitted: 0, requests: 0, completed_requests: 0 };
    const candidate = evaluateTgrepStrategy([evaluationCase(Array.from({ length: 8 }, () => pair(100, 80)))]);
    const enabledCandidate = withTgrepStrategyEvaluation(collected, candidate, true);
    expect(enabledCandidate.evidence).toHaveLength(0);
    const disabledCandidate = withTgrepStrategyEvaluation(collected, candidate, false);
    expect(disabledCandidate.evidence).toHaveLength(1);
    expect(disabledCandidate.evidence[0]).toMatchObject({ component: "tool", stage: "search_index", code: "search_incremental_candidate" });
    expect(disabledCandidate.evidence[0]?.evidence).toContain('"repositories":1');
    const regression = evaluateTgrepStrategy([evaluationCase(Array.from({ length: 8 }, () => pair(100, 110)))]);
    expect(withTgrepStrategyEvaluation(collected, regression, true).evidence[0]?.code).toBe("search_incremental_regression");
    expect(withTgrepStrategyEvaluation(collected, regression, false).evidence).toHaveLength(0);
  });
});

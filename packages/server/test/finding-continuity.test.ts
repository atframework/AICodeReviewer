import { contentHashOf, createReviewEvent } from "@aicr/core";
import type { ReviewProblem } from "@aicr/outputs";
import { parseUnifiedDiff } from "@aicr/vcs";
import { describe, expect, it } from "vitest";
import { compareFindings, snapshotFindings } from "../src/finding-continuity.js";
import { priorCandidates, publicationStats, reportRounds } from "../src/quality-publications.js";

const event = createReviewEvent({ triggerName: "git", provider: "github", workspaceId: "ws", targetKind: "pull_request",
  repoRef: "o/r", sourceRepoRef: "o/r", baseSha: "a".repeat(40), headSha: "b".repeat(40), author: {}, reason: "review" });
const problem = { file: "f.ts", line: 9, severity: "high", category: "logic", message: "loses queued writes" } as const;
const header = "diff --git a/f.ts b/f.ts\n--- a/f.ts\n+++ b/f.ts\n";
const prior = header + "@@ -8,0 +9 @@\n+save();\n";
const shifted = header + "@@ -8,0 +9,2 @@\n+note();\n+save();\n";
const moved = { ...problem, line: 10 };

function report(patch: string, problems: readonly ReviewProblem[], version = "new", head = "c") {
  const snapshot = snapshotFindings({ ...event, headSha: head.repeat(40) }, "pr", parseUnifiedDiff(patch), problems)!;
  const entries = problems.map(({ file, line, category, message }, index) => ({
    findingId: contentHashOf([file, line, category, message]), reference: version + index, fingerprint: "same-model-value",
  }));
  return { ...snapshot, version, entries };
}

describe("confirmed finding continuity", () => {
  const before = report(prior, [problem], "old", "b");
  it("keeps missing snapshots, tied reservations, different scopes and same-head replays out of shortcuts", () => {
    const row = (snapshot: typeof before | undefined, at: number, scope = "pr1") => ({
      scope, snapshot, at, pull: 1, version: snapshot?.version ?? "legacy", run: "run", entries: snapshot?.entries ?? [],
      candidate: { state: null, result: null, cost: null }, specialist: { state: null, result: null, cost: null },
    });
    const after = report(shifted, [moved]);
    const newer = row(after, 7);
    const reports = [newer, row(undefined, 6), row({ ...after, version: "rerun" }, 5), row(before, 4, "pr2"),
      row({ ...before, baseline: "different", version: "diff" }, 3), row(before, 2)];
    expect(reportRounds(reports)).toEqual({ reports: 6, distinctHeads: 3, missing: 1, repeatedHeadReports: 2 });
    expect([...priorCandidates(reports, newer)]).toEqual([["new0", { previous: "old0", kind: "moved" }]]);
    expect(priorCandidates([...reports, row({ ...before, version: "tied" }, 2)], newer).size).toBe(0);
    expect(priorCandidates(reports, row(undefined, 5)).size).toBe(0);
    const third = row(report(shifted, [moved], "third", "d"), 8);
    const history = [third, newer, row(before, 2)];
    expect(priorCandidates(history, third).get("third0")).toEqual({ previous: "new0", kind: "exact", threeHeads: true });
    for (const gap of [row(undefined, 5), row(before, 2), row(report(prior, [], "absent", "a"), 4),
      row(report(prior, [problem], "rerun", "d"), 4)]) {
      expect(priorCandidates([third, newer, gap, row(before, 2)], third).get("third0")?.threeHeads).toBeUndefined();
    }
    expect(priorCandidates(reports, row(report(shifted, [{ ...moved, message: "new wording" }]), 8)).get("new0"))
      .toEqual({ previous: "old0", kind: "rewrite" });
  });

  it("uses only classified announcements as the duplicate denominator", () => {
    const kinds = ["new", "duplicate", "recurrence", "mirror", "retained", "withdraw", null, "duplicate"] as const;
    const rows = kinds.map((kind, index) => ({ publication: { kind, stale: index === 7 } }));
    expect(publicationStats(rows)).toEqual({ classified: 5, coverage: 5 / 8, pending: 3, stale: 1,
      new: 1, duplicate: 1, recurrence: 1, retained: 1, mirror: 1, announced: 3, duplicateRate: 1 / 3 });
    expect(publicationStats(rows.slice(3))).toMatchObject({ announced: 0, duplicateRate: null });
    expect(publicationStats([])).toMatchObject({ duplicateRate: null, coverage: null });
  });
  it("separates exact same-head reviews from moved and renamed observations", () => {
    expect(compareFindings(before, report(prior, [problem], "repeat", "b"))).toMatchObject({
      sameHead: true, matches: [{ previous: "old0", current: "repeat0", kind: "exact" }],
    });
    expect(compareFindings(before, report(shifted, [moved]))?.matches).toEqual([
      { previous: "old0", current: "new0", kind: "moved" },
    ]);
    const rename = "diff --git a/f.ts b/g.ts\nsimilarity index 97%\nrename from f.ts\nrename to g.ts\n" +
      "--- a/f.ts\n+++ b/g.ts\n@@ -8,2 +8,4 @@\n keep();\n+note();\n+save();\n next();\n";
    expect(compareFindings(before, report(rename, [{ ...moved, file: "g.ts" }]))?.matches).toEqual([
      { previous: "old0", current: "new0", kind: "renamed" },
    ]);
    expect(compareFindings(before, report(shifted, [moved], "repeat", "b"))?.matches).toEqual([]);
  });

  it("maps context and full ranges across hunks, requiring every row and the same mechanism", () => {
    const context = header + "@@ -8,3 +8,3 @@\n-before();\n+after();\n save();\n commit();\n";
    const current = header + "@@ -1,0 +2 @@\n+note();\n@@ -8,3 +9,3 @@\n-before();\n+after();\n save();\n commit();\n";
    const left = report(context, [{ ...problem, endLine: 10 }], "left", "b");
    const right = [{ ...moved, endLine: 11 }];
    expect(compareFindings(left, report(current, right))?.matches).toHaveLength(1);
    expect(compareFindings(left, report(current.replace("commit()", "abort()"), right))?.matches).toEqual([]);
    expect(compareFindings(before, report(shifted, [{ ...moved, message: "another issue" }]))?.unmatched)
      .toEqual({ previous: ["old0"], current: ["new0"] });
    const rewritten = { ...moved, message: "another issue" };
    expect(compareFindings(before, report(shifted, [rewritten]))?.rewrites)
      .toEqual([{ previous: "old0", current: "new0" }]);
    expect(compareFindings(before, report(shifted, [rewritten, moved]))?.rewrites).toEqual([]);
    expect(compareFindings(before, report(shifted, [{ ...rewritten, category: "other" }]))?.rewrites).toEqual([]);
    expect(compareFindings(before, report(shifted.replace("-8,0 +9", "-9,0 +10"), [{ ...moved, line: 11 }]))?.matches).toEqual([]);
  });

  it("keeps duplicate code and split or merged claims ambiguous even if the displayed line is unchanged", () => {
    const repeated = shifted.replace("note()", "save()");
    expect(compareFindings(before, report(repeated, [problem]))?.ambiguous)
      .toEqual([{ previous: ["old0"], current: ["new0"] }]);
    const split = report(repeated, [problem, moved]);
    expect(compareFindings(before, split)?.ambiguous).toEqual([{ previous: ["old0"], current: ["new0", "new1"] }]);
    expect(compareFindings(split, before)?.ambiguous).toEqual([{ previous: ["new0", "new1"], current: ["old0"] }]);
    expect(compareFindings(before, report(shifted, [moved, { ...moved, category: "data" }]))?.matches)
      .toEqual([{ previous: "old0", current: "new0", kind: "moved" }]);
  });

  it("excludes changed baselines, forks, missing revisions, ambiguous files and incomplete evidence", () => {
    const diff = parseUnifiedDiff(prior);
    for (const override of [{ sourceRepoRef: "other/repo" }, { sourceRepoRef: undefined }, { headSha: "main" }]) {
      expect(snapshotFindings({ ...event, ...override }, "pr", diff, [problem])).toBeUndefined();
    }
    const otherChannel = snapshotFindings(event, "another", diff, [problem])!;
    const otherBase = snapshotFindings({ ...event, baseSha: "d".repeat(40) }, "pr", diff, [problem])!;
    for (const snapshot of [otherChannel, otherBase]) {
      expect(compareFindings(before, { ...report(shifted, [moved]), ...snapshot })).toBeUndefined();
    }
    for (const patch of [shifted + shifted, shifted.replace("+9,2", "+9,4"), shifted.replace("+9,2", "+10,2")]) {
      expect(compareFindings(before, report(patch, [moved]))?.unavailable).toEqual({ previous: [], current: ["new0"] });
    }
    expect(snapshotFindings(event, "pr", diff, [{ ...problem, endLine: 74 }])?.rows).toEqual([null]);
    expect(snapshotFindings(event, "pr", diff, Array(257).fill(problem))).toBeUndefined();
    expect(JSON.stringify(before)).not.toMatch(/save\(\)|f\.ts|queued writes|o\/r/u);
  });
});

import { describe, expect, it } from "vitest";
import { digestStructured } from "@aicr/plugin-sdk";

import type { FindingImpact } from "@aicr/plugin-sdk/contracts/tool";
import { parseFindingImpact } from "@aicr/plugin-sdk/contracts/tool";
import { selectDiagram, verifiedImpact, visibleDiff, visibleLine } from "../src/pipeline/review-diagram.js";
import type { ReviewFindingRecord, ReviewReportRecord } from "../src/index.js";

const revisions = { kind: "git", repositoryId: "repo", viewDigest: "v", headRevision: "new", baseRevision: "other", diffBaseRevision: "old" } as const;
const evidence = { file: "charge.ts", line: 3, side: "head" } as const;
const impact: FindingImpact = {
  nodes: [{ id: "a", kind: "function", label: "pay" }, { id: "b", kind: "data", label: "charges.order_id" }],
  edges: [{ id: "write", from: "a", to: "b", kind: "write", evidence }],
  risk: "write",
};
const finding: ReviewFindingRecord = { title: "duplicate", description: "two writes", file: evidence.file, line: 3, severity: "high", impact };
function choose(...findings: ReviewFindingRecord[]) {
  const report: ReviewReportRecord = {
    findings, runId: "run", reportId: "rpt-run", totalCostMicros: 0, totalInputTokens: 0, totalOutputTokens: 0,
    currency: "USD", summary: "summary", committedAt: 1, revision: "new",
  };
  return selectDiagram(report, findings, revisions, "workspace");
}

describe("review diagram evidence and selection", () => {
  it("retains complete lines before a long clipped diff tail", () => {
    const patch = "--- /dev/null\n+++ b/charge.ts\n@@ -0,0 +1,2 @@\n+pay();\r\n+" + "x".repeat(200_000);
    const rows = visibleDiff(patch, "new");
    expect(visibleLine(rows, "charge.ts", "new", 1)).toBe(digestStructured("pay();"));
    expect(visibleLine(rows, "charge.ts", "new", 2)).toBe(false);
  });

  it("requires an observed deletion before labeling an old-only relationship as removed", () => {
    const deleted = visibleDiff("--- a/charge.ts\n+++ /dev/null\n@@ -3 +0,0 @@\n-pay();\n", "new", "old");
    const previous = { ...finding, impact: { ...impact,
      edges: [{ ...impact.edges[0]!, evidence: { ...evidence, side: "base" as const } }] } };
    expect(choose(verifiedImpact(previous, revisions, () => true))).toBeUndefined();
    const candidate = verifiedImpact(previous, revisions, (...args) => visibleLine(deleted, ...args));
    expect(choose(candidate)?.panels[0]?.edges[0]?.version).toBe("removed");
    expect(choose(verifiedImpact(candidate, revisions, () => true))).toBeUndefined();
  });

  it("tracks visible complete diff lines on both sides of a rename, dropping the partial last line", () => {
    const diff = "--- a/old.ts\n+++ b/charge.ts\n@@ -6,1 +3,2 @@\n-removed\n+changed\n+partial";
    expect(visibleDiff(diff, "new", "old")).toEqual([
      { path: "old.ts", revision: "old", first: 6, last: 6, digests: [digestStructured("removed")] },
      { path: "charge.ts", revision: "new", first: 3, last: 3, digests: [digestStructured("changed")] },
    ]);
    expect(visibleDiff("partial", "new")).toEqual([]);
    const both = { ...finding, impact: { ...impact, edges: [
      ...impact.edges, { ...impact.edges[0]!, id: "old", evidence: { side: "base" as const, file: "old.ts", line: 6 } },
    ] } };
    const named = (base: string) => verifiedImpact(both, revisions, (path, revision, line) =>
      visibleDiff(diff, "new", base).some((row) => row.path === path && row.first === line && row.revision === revision));
    expect(choose(named("old"))?.panels[0]?.sources.map((e) => e.revision)).toEqual(["new", "old"]);
    expect(choose(named("other"))?.panels[0]?.edges).toHaveLength(1);
    expect(choose(verifiedImpact(both, revisions, () => false))).toBeUndefined();
  });

  it("keeps the top three grounded issues in separate panels and retains report numbers", () => {
    const sequence: FindingImpact = { risk: "ack", nodes: impact.nodes.map((node) => ({ ...node, kind: "participant" })),
      edges: [
        { id: "start", kind: "message", from: "a", to: "b", action: "send", evidence },
        { id: "ack", kind: "message", from: "b", to: "a", action: "ack", after: ["start"], evidence },
      ] };
    const state: FindingImpact = { risk: "reopen", nodes: impact.nodes.map((node) => ({ ...node, kind: "state" })),
      edges: [{ id: "reopen", kind: "transition", from: "a", to: "b", action: "reopen", object: "order", evidence }] };
    const chosen = choose({ ...finding, title: "missing", severity: "critical", impact: { ...impact, risk: "absent" } },
      { ...finding, title: "later", severity: "low" }, finding, { ...finding, title: "race", severity: "critical", impact: sequence },
      { ...finding, title: "state", impact: state });
    expect(chosen?.panels.map((p) => [p.kind, p.number])).toEqual([["sequence", 4], ["flow", 3], ["state", 5]]);
    expect(chosen?.panels[0]?.edges.map(({ step }) => step)).toEqual([1, 2]);
    expect(choose({ ...finding, impact: { ...sequence, edges: sequence.edges.map(({ after: _order, ...edge }) => edge) } })).toBeUndefined();
    expect(choose({ ...finding, impact: { ...state, nodes: impact.nodes } })).toBeUndefined();
  });

  it("discards disconnected, unanchored, oversized and executable diagram input", () => {
    expect(choose({ ...finding, line: 9 })).toBeUndefined();
    expect(choose({ ...finding, impact: { ...impact, nodes: [...impact.nodes, { id: "c", kind: "state", label: "unrelated" }] } })).toBeUndefined();
    expect(parseFindingImpact(impact)).toEqual(impact);
    expect(parseFindingImpact({ ...impact, mermaid: "click" })).toBeUndefined();
    expect(parseFindingImpact({ ...impact, nodes: [{ id: "a", kind: "entry", label: "<script>" }, impact.nodes[1]] })).toBeUndefined();
    expect(parseFindingImpact({ ...impact, edges: Array(15).fill(impact.edges[0]) })).toBeUndefined();
    expect(parseFindingImpact({ ...impact, value: "a".repeat(12_289) })).toBeUndefined();
  });
});

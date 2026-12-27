import { expect, it, vi } from "vitest";

import { withLegacyImpact, withoutLegacyDiagrams } from "../src/pipeline/legacy-review-diagram.js";
import { selectDiagram } from "../src/pipeline/review-diagram.js";
import type { ReviewFindingRecord } from "../src/pipeline/review-pipeline.js";

const finding: ReviewFindingRecord = {
  title: "Retry can charge twice", description: "Order::Load() calls Retry() after timeout and repeats Charge().",
  severity: "high", file: "orders.cc", line: 24,
};
const code = "```cpp\nptr->field = 42;\n```";
const chart = '```mermaid\nflowchart TD\nA["Order::Load"] -->|timeout| B[Retry]\nB --> C[Charge]\n```';
const digest = "ab".repeat(32);

it.each([chart, "Order::Load -> Retry -> Charge", "Order::Load() → Retry() → Charge()"])(
  "binds an isolated legacy flow to one visible finding and keeps the archived report unchanged, case %#", (block) => {
    const summary = ["Result", block, code].join("\n\n");
    const seen = vi.fn(() => digest);
    const candidates = withLegacyImpact(summary, [finding], "head-id", seen);
    expect(seen).toHaveBeenCalledWith("orders.cc", "head-id", 24);
    expect(finding.impact).toBeUndefined();
    const report = { runId: "r", reportId: "report", revision: "head-id", summary, findings: [finding] };
    const graph = selectDiagram(report, candidates, {
      kind: "git", repositoryId: "repo", headRevision: "head-id", viewDigest: "view",
    }, "workspace");
    expect(graph?.panels).toHaveLength(1);
    const panel = graph!.panels[0]!;
    expect(panel.nodes.find((node) => node.id === panel.risk)?.label).toBe("Retry");
    expect(panel.edges).toHaveLength(2);
    expect(panel.sources).toHaveLength(2);
    expect(JSON.stringify(panel.sources)).toContain(digest);
    expect(withoutLegacyDiagrams(report.summary).trim()).toContain(code);
    expect(withoutLegacyDiagrams(report.summary)).not.toContain("Order::Load");
    expect(report.summary).toContain(block);
  });

it("does not infer a path when the finding, risk or source cannot be uniquely identified", () => {
  for (const list of [[], [finding, { ...finding, line: 25 }], [{ ...finding, title: "Charge and Retry" }],
    [{ ...finding, title: "Duplicate" }], [{ ...finding, description: "Retry" }]]) {
    expect(withLegacyImpact(chart, list, "h", () => true)).toBe(list);
  }
  const findings = [finding];
  expect(withLegacyImpact(chart, findings, "h", () => false)).toBe(findings);
  const existing = withLegacyImpact(chart, findings, "h", () => digest);
  expect(withLegacyImpact(chart, existing, "h", () => true)).toBe(existing);
});

it("drops unsupported, oversized and duplicate diagram blocks from delivery without using them for evidence", () => {
  for (const block of [chart + "\n" + chart, chart.replace("TD", "TD\nclick A callback"),
    chart.replace("TD", "TD\n%%{init}%%"), chart.replace("flowchart TD", "sequenceDiagram"),
    chart.replace("Charge", "<svg/>"), chart.replace("timeout", "different"),
    chart.replace("TD", "TD" + " ".repeat(3072)), chart.slice(0, -3), "~~~mermaid\nunsafe\n~~~"]) {
    const seen = vi.fn(() => true);
    const findings = [finding];
    const summary = "Result\n" + block;
    expect(withLegacyImpact(summary, findings, "h", seen)).toBe(findings);
    expect(seen).not.toHaveBeenCalled();
    expect(withoutLegacyDiagrams(summary)).toBe("Result");
  }
});

it("keeps ordinary code, prose and inline examples byte-for-byte", () => {
  for (const summary of [code, "ptr->field", "ptr -> field", "if (ptr->field) return;",
    "`Order::Load -> Retry -> Charge`", "    Order::Load -> Retry -> Charge", "A -> B -> https://example.invalid",
    "Intro\nOrder::Load -> Retry -> Charge\nText", "Compare Order::Load -> Retry -> Charge here.",
    "```ts\r\nOrder::Load -> Retry -> Charge\r\n```\r\n", "````md\n" + chart + "\n````"]) {
    expect(withoutLegacyDiagrams(summary)).toBe(summary);
    expect(withLegacyImpact(summary, [finding], "head-id", () => true)[0]?.impact).toBeUndefined();
  }
});

it("never executes or infers evidence from a quoted, listed or annotated chart", () => {
  for (const block of [chart.split("\n").map((line) => "> " + line).join("\n"), "- " + chart,
    chart.replace("mermaid", "{.mermaid}"), chart.replace("mermaid", "MERMAID title")]) {
    const summary = "Before\n" + block + "\nAfter";
    expect(withoutLegacyDiagrams(summary)).toBe("Before\nAfter");
    expect(withLegacyImpact(summary, [finding], "h", () => true)[0]?.impact).toBeUndefined();
  }
});

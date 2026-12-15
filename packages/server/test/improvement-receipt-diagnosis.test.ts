import { contentHashOf } from "@aicr/core";
import { readFileSync } from "node:fs";
import type { AgentRun } from "@aicr/store";
import { expect, it } from "vitest";

import { collectSignals, diagnoseWithReceiptRules, parseFindings } from "../src/agent-improvement-loop.js";
import { createReviewDiagnosticEvidence } from "../src/review-diagnostic-evidence.js";
import { evaluateImprovementHoldout } from "../src/improvement-holdout.js";

const referenceRun: AgentRun = {
  runId: "run", taskId: "task", workspaceId: "fixture", snapshot: "fixed",
  source: { requestId: "request", runId: "run", revision: "fixed" }, digest: "input",
  status: "succeeded", mode: "execute", objective: "Review the fixed diff.", acceptance: [], budgetMicros: 10,
  deadline: 1000, maxParallel: 1, promptDigest: "prompt", stopReason: null, plans: [], activeVersion: 1, attempts: [],
  attemptsStarted: 1, claims: {}, completed: {}, spent: 0, unknown: 0, memoryPending: false,
  hostedReview: { owner: "review_run" },
};

it("separates a deadline from a failed upstream read on the same model, retaining the host check", () => {
  const rows = (["deadline", "upstream_read", "deadline", undefined] as const).map((reason, i) => ({
    invocationId: "review", turn: i + 1, phase: "primary" as const, providerId: "fixture", modelId: "fixture",
    receipt: { state: "interrupted" as const, status: 200, ...(reason ? { interruptionReason: reason } : {}) },
  }));
  const { evidence } = collectSignals(referenceRun, rows);
  expect(new Set(evidence.map(item => item.id)).size).toBe(3);
  expect(evidence.map(item => item.evidence)).toEqual([
    expect.stringContaining("interruption=deadline"), expect.stringContaining("interruption=upstream_read"),
    expect.stringContaining("interruption=unrecorded"),
  ]);
  const id = evidence[0]!.id;
  const finding = { id, analysis: "Check the invocation deadline." };
  expect(parseFindings(JSON.stringify({ outcome: "findings", findings: [finding] }), evidence))
    .toMatchObject({ findings: [{ id, check: evidence[0]!.check }] });
  expect(() => parseFindings(JSON.stringify({ outcome: "findings", findings: [finding, finding] }), evidence)).toThrow();
});

it.each([
  { label: "independent reads", repeated: false, expected: [], decision: "no_issue" },
  { label: "same range twice", repeated: true, expected: ["review_evidence_read_repeated"], decision: "model" },
])("distinguishes $label at equal request counts", async ({ repeated, expected, decision }) => {
  const observed = createReviewDiagnosticEvidence();
  for (const path of ["a", repeated ? "a" : "b"]) {
    await observed.read("context", [path, 1, 2], async () => "fixture source", value => Boolean(value));
  }
  const run = { ...referenceRun, hostedEvidence: [{ attemptId: "attempt", ...observed.snapshot()! }] };
  const requests = Array.from({ length: 2 }, (_, i) => ({
    invocationId: "review", turn: i + 1, phase: "primary" as const, providerId: "fixture", modelId: "fixture",
    receipt: { state: "completed" as const },
  }));
  const collected = collectSignals(run, requests);
  expect(collected.evidence.map(({ code }) => code)).toEqual(expected);
  expect(diagnoseWithReceiptRules(run, collected, collected.evidence.length > 0)).toBe(decision);
  expect(JSON.stringify(collected)).not.toContain("fixture source");
});

it("separates delivery rejection, ambiguous transport, and success across channels", () => {
  const observed = createReviewDiagnosticEvidence();
  observed.beginPublication();
  observed.dispatch("problem", [{ channel: "fixture-accepted", status: "buffered" }]);
  observed.dispatch("summary", [
    { channel: "fixture-accepted", status: "published", raw: {} },
    { channel: "fixture-rejected", status: "failed", raw: { status: 403, error: "external receipt detail" } },
    { channel: "fixture-unknown", status: "failed", raw: { error: "socket closed after send" } },
  ]);
  const snapshot = observed.snapshot()!;
  expect(snapshot.publication).toMatchObject([
    { channel: contentHashOf("fixture-accepted"), phase: "problem", buffered: 1 },
    { channel: contentHashOf("fixture-accepted"), phase: "summary", confirmed: 1 },
    { channel: contentHashOf("fixture-rejected"), phase: "summary", rejected: 1 },
    { channel: contentHashOf("fixture-unknown"), phase: "summary", unknown: 1 },
  ]);
  const run = { ...referenceRun, stopReason: "publication_partial", hostedEvidence: [{ attemptId: "attempt", ...snapshot }] };
  const collected = collectSignals(run, []);
  expect(collected.evidence).toEqual([expect.objectContaining({ code: "publication_partial", verifiedEvidence: true,
    check: expect.stringContaining("Pass: every intended delivery has a confirmed receipt") })]);
  expect(JSON.stringify(collected)).not.toMatch(/fixture-rejected|socket closed after send|external receipt detail/u);
});

it("replays the frozen improvement labels and checks model captures against the current evidence", () => {
  const fixtures: unknown = JSON.parse(readFileSync(new URL("../../../eval/improvement/holdout.json", import.meta.url), "utf8"));
  const replay = evaluateImprovementHoldout(fixtures);
  expect(replay).toMatchObject({ fixtures: 9, rules: { matches: 3, falsePositives: 2, misses: 0 }, model: null });
  expect(replay.cases.find(row => row.id === "missing-execution-record")?.decision).toBe("insufficient_evidence");
  const interruption = replay.cases.find(row => row.id === "recovered-stream")!;
  const response = { id: interruption.id, inputDigest: interruption.inputDigest, content: JSON.stringify({
    outcome: "findings", findings: [{ id: interruption.input.evidence[0]!.id, analysis: "The upstream read failed.", check: "Verify the linked retry." }],
  }) };
  expect(evaluateImprovementHoldout(fixtures, [response]).model).toEqual({ covered: 1, matches: 1, falsePositives: 0, misses: 0 });
  expect(() => evaluateImprovementHoldout(fixtures, [{ ...response, inputDigest: "0".repeat(64) }])).toThrow("fixture changed");
});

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

it("follows explicit retry chains within a model, preserving billing coverage and rate-limit hints", () => {
  const root = { invocationId: "i", phase: "primary" as const, modelId: "m", providerId: "p" };
  const fail = { state: "interrupted" as const, interruptionReason: "upstream_read" as const };
  const collected = collectSignals(referenceRun, [
    { ...root, turn: 2, receipt: { ...fail, retryOfTurn: 1 } },
    { ...root, turn: 1, receipt: fail },
    { ...root, turn: 3, receipt: { state: "completed", terminalEvent: "observed", retryOfTurn: 2, pricing: "catalog",
      estimatedCostUsd: 0.03, usage: { totalTokens: 110, promptTokens: 100, cachedPromptTokens: 60, cacheCreationTokens: 15, completionTokens: 10 } } },
    { ...root, turn: 4, receipt: fail },
    { ...root, turn: 5, modelId: "other", receipt: { state: "completed", retryOfTurn: 4 } },
    { ...root, turn: 6, receipt: { state: "rejected", status: 429, retryAfterSeconds: 13 } },
  ]);
  expect(collected.coverage.recoveredInterruptions).toBe(2);
  expect(collected.review_request_usage?.review_session).toMatchObject({
    completed: 2, with_token_usage: 1, reported_total_tokens: 110,
    breakdown: { samples: 1, cached: 60, written: 15, uncached: 25, output: 10 }, catalog: { samples: 1, estimate_usd: 0.03 },
  });
  expect(collected.evidence.find(row => row.code === "rejected_http_429")?.evidence).toContain("Max Retry-After: 13s");
});

it("separates a deadline from a failed upstream read on the same model, retaining the host check", () => {
  const rows = (["deadline", "upstream_read", "deadline", undefined] as const).map((reason, i) => ({
    invocationId: "review", turn: i + 1, phase: "primary" as const, providerId: "fixture", modelId: "fixture",
    receipt: { state: "interrupted" as const, status: 200, terminalEvent: "missing" as const, ...(reason ? { interruptionReason: reason } : {}) },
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

it("separates warm cache hits, repeated deliveries, unrelated reads and legacy attempts", async () => {
  const observed = createReviewDiagnosticEvidence();
  const cached = () => observed.read("context", "a", async hit => { hit(); return "source"; }, Boolean);
  await cached();
  await cached();
  await expect(observed.read("context", "a", async () => { throw new Error("denied"); }, Boolean)).rejects.toThrow("denied");
  const run = { ...referenceRun, hostedEvidence: [{ attemptId: "one", ...observed.snapshot()! }] };
  expect(run.hostedEvidence[0]?.reads?.context).toEqual({
    calls: 3, withEvidence: 2, repeatedEvidence: 1, cacheHits: 2, repeatedCacheHits: 1,
  });
  expect(collectSignals(run, []).evidence).toEqual([]);
  const requests = Array.from({ length: 65 }, (_, i) => ({
    invocationId: "review", turn: i + 1, phase: "primary" as const, providerId: "fixture", modelId: "fixture",
    receipt: { state: "completed" as const },
  }));
  const warm = collectSignals(run, requests);
  expect(warm.evidence).toEqual([]);
  expect(warm.review_request_usage?.review_session.completed).toBe(65);
  expect(diagnoseWithReceiptRules(run, warm, false)).toBe("no_issue");
  expect(diagnoseWithReceiptRules(referenceRun, collectSignals(referenceRun, requests), false)).toBe("insufficient_evidence");
  await observed.read("context", "a", async () => "source", Boolean);
  await observed.read("search", "a", async () => "found", Boolean);
  await observed.read("search", "a", async () => "found", Boolean);
  const mixed = { ...run, hostedEvidence: [{ attemptId: "one", ...observed.snapshot()! },
    { attemptId: "old", reads: { context: { calls: 3, withEvidence: 3, repeatedEvidence: 2 } } }] };
  expect(collectSignals(mixed, requests).evidence).toMatchObject([{ code: "review_request_count_high",
    evidence: expect.stringContaining("hit=1, miss=1, unknown=2") }]);
  const split = collectSignals(mixed, requests.map((row, i) => ({ ...row, invocationId: i < 40 ? "a" : "b" })));
  expect(split.review_attempts).toMatchObject({ count: 2, largest: 40, outside_largest: 25 });
  expect(split.evidence[0]?.code).toBe("review_evidence_read_repeated");
  const joined = collectSignals(mixed, requests.map((row, i) => ({ ...row, invocationId: i < 40 ? "a" : "b",
    attempt: { version: 1, nodeId: "review", attemptId: "same" } })));
  expect(joined.review_attempts).toMatchObject({ count: 1, largest: 65, outside_largest: 0 });
  expect(joined.evidence[0]?.code).toBe("review_request_count_high");
  const repeated = collectSignals(mixed, requests.map((row, i) => ({ ...row,
    attempt: { version: 1, nodeId: "review", attemptId: i < 40 ? "one" : "two" } })));
  expect(repeated.review_attempts).toMatchObject({ count: 2, largest: 40, outside_largest: 25 });
  expect(repeated.evidence[0]?.code).toBe("review_evidence_read_repeated");
  const recovered = collectSignals(referenceRun, [{ ...requests[0]!, receipt: { state: "interrupted", interruptionReason: "host_cancel" } },
    { ...requests[1]!, invocationId: "recovered" }]);
  expect(recovered.coverage).toMatchObject({ recoveredHostCancellations: 1 });
  expect(recovered.evidence).toEqual([]);
  const signal = collectSignals(mixed, []).evidence[0]!;
  expect(signal.code).toBe("review_evidence_read_repeated");
  expect(signal.evidence).toContain("Repeated successful reads: 5 (context, search)");
  expect(signal.evidence).toContain("hit=1, miss=1, unknown=2");
});

it.each(["graph_limit", "label_too_long", "unsupported_label"] as const)("reports %s without rejecting the text message", diagram => {
  const observed = createReviewDiagnosticEvidence();
  observed.beginPublication();
  observed.dispatch("summary", [{ channel: "feishu", status: "published", diagram }]);
  const attempt = { attemptId: "current", ...observed.snapshot()! };
  expect(collectSignals({ ...referenceRun, hostedEvidence: [attempt] }, []).evidence).toEqual([
    expect.objectContaining({ code: "report_image_" + diagram, verifiedEvidence: true }),
  ]);
});

it("keeps diagram outcomes separate from message delivery and diagnoses only the latest affected channel", () => {
  const observed = createReviewDiagnosticEvidence();
  observed.beginPublication();
  for (const diagram of ["embedded", "ascii_embedded", "linked_brief", "text_only", "upload_rejected", "upload_rejected"] as const) {
    observed.dispatch("summary", [{ channel: "private-channel", status: "published", diagram, raw: { key: "secret-media" } }]);
  }
  const attempt = { attemptId: "first", ...observed.snapshot()! };
  expect(attempt.publication).toMatchObject([{ confirmed: 6, rejected: 0, diagrams: { upload_rejected: 2, embedded: 1 } }]);
  expect(JSON.stringify(attempt)).not.toMatch(/private-channel|secret-media/u);
  const run = { ...referenceRun, hostedEvidence: [attempt] };
  expect(collectSignals(run, []).evidence).toEqual([expect.objectContaining({
    code: "report_image_upload_rejected", stage: "publishing", verifiedEvidence: true,
    check: expect.stringContaining("image permissions"),
  })]);
  const next = createReviewDiagnosticEvidence();
  next.beginPublication();
  next.dispatch("summary", [{ channel: "private-channel", status: "published", diagram: "embedded" },
    { channel: "other", status: "failed", diagram: "upload_unknown" }]);
  expect(collectSignals({ ...run, hostedEvidence: [attempt, { attemptId: "retry", ...next.snapshot()! }] }, []).evidence).toEqual([]);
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
  expect(replay).toMatchObject({ fixtures: 11, rules: { matches: 4, falsePositives: 0, misses: 0 }, model: null });
  expect(replay.cases.find(row => row.id === "large-diff-distinct-context")).toMatchObject({ decision: "no_issue", codes: [] });
  expect(replay.cases.find(row => row.id === "unclassified-legacy-stream")).toMatchObject({
    decision: "insufficient_evidence", codes: [], input: { coverage: { unclassifiedInterruptions: 1 } },
  });
  expect(replay.cases.find(row => row.id === "pinned-context-cache-only")?.decision).toBe("no_issue");
  expect(() => evaluateImprovementHoldout({ version: 1, cases: [{
    id: "invalid", project: "test", owner: "review_run", status: "succeeded", completed: 1, expected: [],
    read: { calls: 3, withEvidence: 2, repeatedEvidence: 1, cacheHits: 2, repeatedCacheHits: 0 },
  }] })).toThrow();
  expect(replay.cases.find(row => row.id === "missing-execution-record")?.decision).toBe("insufficient_evidence");
  const interruption = replay.cases.find(row => row.id === "recovered-stream")!;
  expect(interruption.input.coverage.recoveredInterruptions).toBe(1);
  const response = { id: interruption.id, inputDigest: interruption.inputDigest, content: JSON.stringify({
    outcome: "findings", findings: [{ id: interruption.input.evidence[0]!.id, analysis: "The upstream read failed.", check: "Verify the linked retry." }],
  }) };
  expect(evaluateImprovementHoldout(fixtures, [response]).model).toEqual({ covered: 1, matches: 1, falsePositives: 0, misses: 0 });
  expect(() => evaluateImprovementHoldout(fixtures, [{ ...response, inputDigest: "0".repeat(64) }])).toThrow("fixture changed");
});

it("keeps nine successful Git/P4 receipts clean and preserves the independent HTTP 500", () => {
  const replay = Array.from({ length: 10 }, (_, index) => {
    const run = { ...referenceRun, workspaceId: index < 4 ? "p4" : "git-" + index };
    const row = { invocationId: "i", phase: "primary" as const, modelId: "m", providerId: "p" };
    const collected = collectSignals(run, [
      { ...row, turn: 1, receipt: { state: "completed" } },
      ...(index === 9 ? [{ ...row, turn: 2, receipt: { state: "rejected" as const, status: 500 } }] : []),
    ]);
    return collected.evidence[0]?.code ?? diagnoseWithReceiptRules(run, collected, false);
  });
  expect(replay).toEqual([...Array(9).fill("no_issue"), "rejected_http_500"]);
  expect(() => parseFindings('{"outcome":"no_issue","outcome":"no_issue"}', [])).toThrow("Duplicate JSON key");
});

it("counts a confirmed line delivery separately from its unfinished channel and recovers a rejected summary", () => {
  const first = createReviewDiagnosticEvidence();
  first.beginPublication();
  first.dispatch("problem", [{ channel: "comments", status: "published", externalId: "line-1" }]);
  first.dispatch("summary", [{ channel: "issues", status: "failed", raw: {
    status: 403, github: { reason: "permission" }, error: "private detail",
  } }]);
  const snapshot = first.snapshot()!;
  expect(snapshot.publication).toMatchObject([
    { phase: "problem", confirmed: 1, unknown: 0 },
    { phase: "summary", rejected: 1, status: 403, githubReason: "permission" },
  ]);
  expect(JSON.stringify(snapshot)).not.toContain("private detail");
  const run = { ...referenceRun, hostedEvidence: [{ attemptId: "first", ...snapshot }] };
  expect(collectSignals(run, []).evidence.map(item => item.code)).toEqual(["publication_partial"]);
  const retry = createReviewDiagnosticEvidence();
  retry.beginPublication();
  retry.dispatch("summary", [{ channel: "issues", status: "published" }]);
  expect(collectSignals({ ...run, hostedEvidence: [...run.hostedEvidence, { attemptId: "retry", ...retry.snapshot()! }] }, []).evidence)
    .toEqual([]);
});

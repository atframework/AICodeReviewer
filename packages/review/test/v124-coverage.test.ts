import { expect, it } from "vitest";

import { createRootCauseJoiner } from "@aicr/plugin-policy-specialists";
import { createSdkError, ErrorCode } from "@aicr/plugin-sdk";
import { CONTEXT_SUMMARY_PURPOSE, DEFAULT_CONTEXT_EXECUTION_CONFIG } from "@aicr/plugin-sdk/context";
import type { ModelReply, ModelRequest } from "@aicr/plugin-sdk/contracts/model";
import type { ReviewPlan } from "@aicr/plugin-sdk/contracts/routing";
import { BuiltinTool } from "@aicr/plugin-sdk/contracts/tool";
import { createTestCall } from "@aicr/plugin-sdk/testing";

import { coverageNotice, describeCoverage, specialistFailure, verifyCandidates } from "../src/pipeline/review-coverage.js";
import { distinctFindingIds, findingFingerprint, groupReviewFindings, mergeStagedFindings, reportFindingId, sourceFindingId, stagedFindingKey } from "../src/pipeline/review-finding-join.js";
import type { ReviewFindingRecord } from "../src/pipeline/review-pipeline.js";
import { runSingleModelSpecialist } from "../src/pipeline/single-model-specialist.js";
import { offerSpecialists, takeSpecialists, type SpecialistChoice } from "../src/pipeline/specialist-selection.js";
import { reconcileManagedReport } from "../src/publication/managed-issue-lifecycle.js";

const plan: ReviewPlan = {
  planVersion: 1, skippedRoles: [],
  nodes: [
    { nodeId: "spec:deployment", kind: "specialist", roleId: "deployment", mode: "required", dependsOn: [] },
    { nodeId: "spec:compatibility", kind: "specialist", roleId: "compatibility", mode: "parallel", dependsOn: [] },
  ],
};

it("matches each joined root cause independently across a verifier checkpoint", async () => {
  const symptom: ReviewFindingRecord = {
    file: "entry", line: 5, title: "Handle rejection", description: "A request was lost", severity: "high",
  };
  const first = { ...symptom, cause: { file: "worker", line: 10, mechanism: "timeout" } };
  const second = { ...symptom, cause: { ...first.cause, line: 20 } };
  const third = { ...symptom, cause: { ...first.cause, mechanism: "cancellation" } };
  const fourth = { ...symptom, cause: { ...first.cause, file: "queue" } };
  const { findings } = await groupReviewFindings({
    joiner: createRootCauseJoiner(), revision: "head", changedFiles: new Set(["entry", "worker", "queue"]),
    sources: [
      { nodeId: "primary", roleId: "primary", findings: [first] },
      { nodeId: "spec:reliability", roleId: "reliability", findings: [second, third, fourth] },
    ],
  }, createTestCall());
  expect(findings).toEqual([first, second, third, fourth]);
  expect(verifyCandidates(findings, [first], () => true)).toEqual({
    findings: [first], verification: { candidates: 4, confirmed: 1, missingReads: 0, unconfirmed: 3 },
  });
  expect(verifyCandidates(findings, [symptom], () => true).findings).toEqual([]);
  expect(verifyCandidates([first, symptom], [symptom], () => true).findings).toEqual([]);
  const staged = mergeStagedFindings([first, second], [second, third, fourth]);
  expect(staged).toEqual(findings);
  expect(verifyCandidates(findings, staged, () => true).findings).toEqual(findings);
  expect(verifyCandidates(findings, staged, (file, line) => file !== "worker" || line !== 10).findings).toEqual([second, fourth]);
  expect(verifyCandidates([first], [symptom], () => true).findings).toEqual([first]);
  expect(verifyCandidates([first], [second], () => true).findings).toEqual([]);
});

it("keeps a unique symptom when a verifier reads and supplies one extra cause", () => {
  const symptom: ReviewFindingRecord = { file: "entry", line: 5, title: "Risk", description: "original", severity: "high" };
  const first = { ...symptom, cause: { file: "worker", line: 1, mechanism: "timeout" } };
  const second = { ...first, cause: { ...first.cause, line: 2 } };
  expect(verifyCandidates([symptom], [first, first], () => true).findings).toEqual([symptom]);
  expect(verifyCandidates([symptom], [first], (path) => path !== "worker").verification.missingReads).toBe(1);
  expect(verifyCandidates([symptom], [first, second], () => true).findings).toEqual([]);
  expect(verifyCandidates([symptom, first], [first], () => true).findings).toEqual([first]);
  const published = new Map([[stagedFindingKey(symptom), "joined"], [stagedFindingKey(first), "main"]]);
  expect(sourceFindingId(published, first, new Set(["entry"]))).toBe("main");
  expect(sourceFindingId(published, second, new Set(["entry", "worker"]))).toBeUndefined();
  expect(sourceFindingId(published, second, new Set(["entry"]))).toBe("joined");
});

it("matches a read confirmation after the joiner removed an out-of-diff cause", async () => {
  const symptom: ReviewFindingRecord = { file: "updated", line: 5, severity: "high", title: "Risk", description: "original" };
  const observed = { ...symptom, cause: { file: "unchanged", line: 9, mechanism: "timeout" } };
  const changedFiles = new Set(["updated"]);
  const { findings } = await groupReviewFindings({
    joiner: createRootCauseJoiner(), revision: "head", changedFiles,
    sources: [{ nodeId: "primary", roleId: "primary", findings: [observed] }],
  }, createTestCall());
  expect(findings).toEqual([symptom]);
  const verified = verifyCandidates(findings, [observed], () => true);
  expect(verified.findings).toEqual(findings);
  expect(verified.verification.unconfirmed).toBe(0);
  expect(sourceFindingId(new Map([[stagedFindingKey(symptom), "joined"]]), observed, changedFiles)).toBe("joined");
  expect(verifyCandidates(findings, [observed], (path) => changedFiles.has(path)).verification)
    .toMatchObject({ missingReads: 1, unconfirmed: 0 });
});

it("keeps managed issue history stable when a second cause appears and disappears", () => {
  const first: ReviewFindingRecord = { file: "entry", line: 1, title: "Risk", description: "original", severity: "high",
    cause: { file: "worker", line: 1, mechanism: "timeout" } };
  const second = { ...first, cause: { file: "worker", line: 2, mechanism: "timeout" } };
  const base = { previous: [], legacy: false, scopeKey: "repo", revision: "a", findings: [first] };
  const a = reconcileManagedReport(base);
  const b = reconcileManagedReport({ ...base, previous: a.entries, revision: "b", findings: [first, second] });
  const c = reconcileManagedReport({ ...base, previous: b.entries, revision: "c" });
  expect(b).toMatchObject({ persistentOpen: a.opened, resolved: [], reopened: [] });
  expect(b.opened).toHaveLength(1);
  expect(c).toMatchObject({ persistentOpen: a.opened, resolved: b.opened, reopened: [], opened: [] });
  expect(distinctFindingIds([first])).toBeUndefined();
  expect(distinctFindingIds([first, second])).toEqual([...a.opened, ...b.opened]);
  const findings = [first, second];
  const saved = JSON.parse(JSON.stringify({ findings, findingIds: distinctFindingIds(findings) }));
  expect(findings.map((_, i) => reportFindingId(saved, i))).toEqual([...a.opened, ...b.opened]);
  // A reader that only supports the legacy ID cannot distinguish the two.
  // Never let it reindex collision-bearing reports during rollback.
  expect(reportFindingId({ findings }, 0)).toBe(reportFindingId({ findings }, 1));
  const previous = [{ ...a.entries[0]!, fingerprint: findingFingerprint(first) }];
  const legacy = { ...base, legacy: true, previous, revision: "b" };
  expect(reconcileManagedReport(legacy)).toMatchObject({ persistentOpen: a.opened, opened: [], resolved: [],
    entries: [{ firstSeenRevision: "a", lastSeenRevision: "b" }] });
  expect(reconcileManagedReport({ ...legacy, findings: [first, second] }).persistentOpen).toEqual([]);
  expect(reconcileManagedReport({ ...legacy, previous: [...previous, ...a.entries] }).entries).toHaveLength(2);
  const absent = reconcileManagedReport({ ...legacy, findings: [] });
  expect(reconcileManagedReport({ ...base, previous: absent.entries, revision: "c" })).toMatchObject({
    reopened: a.opened, opened: [], entries: [{ firstSeenRevision: "a", reopenedCount: 1 }],
  });
  const newIssue = reconcileManagedReport({ ...base, previous, revision: "b" });
  expect(newIssue.opened).toEqual(a.opened);
});

it("only resolves missing managed findings after a complete review", () => {
  const first: ReviewFindingRecord = { file: "entry", line: 1, title: "Risk", description: "first", severity: "high" };
  const second = { ...first, line: 2 };
  const third = { ...first, line: 3 };
  const base = { previous: [], legacy: false, scopeKey: "repo", revision: "a", findings: [first, second] };
  const a = reconcileManagedReport(base);
  const b = reconcileManagedReport({ ...base, previous: a.entries, revision: "b", findings: [first] });
  const partial = { ...base, partial: true, previous: b.entries, revision: "c" };
  const empty = reconcileManagedReport({ ...partial, findings: [] });
  expect(empty).toMatchObject({ entries: b.entries, resolved: [], allResolved: false });
  const mixed = reconcileManagedReport({ ...partial, findings: [second, third] });
  expect(mixed).toMatchObject({ reopened: b.resolved, opened: [findingFingerprint(third)], resolved: [] });
  expect(mixed.entries).toContainEqual(b.entries[0]);
  const missed = reconcileManagedReport({ ...partial, previous: mixed.entries, revision: "d", findings: [] });
  expect(missed).toMatchObject({ entries: mixed.entries, resolved: [], allResolved: false });
  const complete = reconcileManagedReport({ ...base, previous: missed.entries, revision: "e", findings: [] });
  expect(complete.allResolved).toBe(true);
  expect(complete.resolved).toHaveLength(3);
  expect(complete.entries.every((entry) => entry.resolvedAtRevision === "e")).toBe(true);
});

it("counts candidates once and requires a matching submission and reads of both anchors", () => {
  const finding = (line: number): ReviewFindingRecord => ({ file: "code", line, title: "Risk", description: "source", severity: "high" });
  const cause = { file: "other", line: 1, mechanism: "race" };
  const candidates = [finding(1), finding(2), { ...finding(3), cause }, finding(4)];
  const staged = [{ ...finding(1), title: " risk ", description: "replacement" }, finding(1), finding(2), finding(3),
    { ...finding(4), title: "Different claim" }, finding(5)];
  const verified = verifyCandidates(candidates, staged, (file, line) => file === "code" && line !== 2);
  expect(verified).toEqual({ findings: [candidates[0]], verification: {
    candidates: 4, confirmed: 1, missingReads: 2, unconfirmed: 1,
  } });
  expect(verifyCandidates(candidates, candidates, () => true).verification).toEqual({
    candidates: 4, confirmed: 4, missingReads: 0, unconfirmed: 0,
  });
  const gaps = describeCoverage(["verify"], plan, new Map([["verify", { state: "succeeded", value: verified }]]));
  expect(gaps[0]?.verification).toEqual(verified.verification);
  expect(coverageNotice(gaps)).toContain("2 lacked a recorded read");
  expect(coverageNotice(gaps)).toContain("1 had all cited lines read but no matching confirmation");
  expect(coverageNotice(gaps, "zh-CN")).toContain("2 项缺少引用行或根因行的读取记录，1 项已读相关行但未获确认");
  expect(coverageNotice(gaps, "zh-CN")).not.toMatch(/失败|证伪|证据不足/u);
});

it("does not invent a count, verdict or failure for a reused verifier without counters", () => {
  const gaps = describeCoverage(["verify"], plan, new Map([["verify", { state: "succeeded", value: {} }]]));
  expect(gaps).toEqual([{ nodeId: "verify", reasonCode: "errors.review_verification_partial" }]);
  expect(coverageNotice(gaps)).toContain("excluded from findings");
  expect(coverageNotice(gaps)).not.toMatch(/\d|failed|refuted/u);
  expect(coverageNotice(gaps, "zh-CN")).not.toMatch(/\d|证伪|失败/u);
});

it("keeps failure reasons distinct from incomplete evidence and drops arbitrary SDK keys on reuse", () => {
  const ids = ["spec:deployment", "spec:compatibility", "spec:reliability", "spec:configuration", "replan_limit"];
  const gaps = describeCoverage(ids, plan, new Map([
    ["spec:deployment", { state: "failed", reason: "errors.specialist_invalid_response" }],
    ["spec:compatibility", { state: "failed", reason: "errors.review_model_retry_unavailable" }],
    ["spec:reliability", { state: "failed", reason: "errors.secret_from_upstream" }],
    ["spec:configuration", { state: "succeeded", value: {} }],
  ]));
  expect(gaps.map(({ reasonCode }) => reasonCode)).toEqual([
    "errors.specialist_invalid_response", "errors.review_model_retry_unavailable", "errors.specialist_failed",
    "errors.specialist_evidence_incomplete", "errors.review_replan_limit",
  ]);
  expect(gaps.filter((gap) => gap.required)).toEqual([gaps[0]]);
  expect(coverageNotice(gaps)).toContain("spec:deployment (required)");
  expect(coverageNotice(gaps, "zh-CN")).toContain("spec:deployment（必需）");
  expect(coverageNotice(gaps, "zh-CN")).toContain("当前无法继续重试模型请求");
  expect(JSON.stringify(gaps) + coverageNotice(gaps)).not.toContain("secret_from_upstream");
});

it("distinguishes model timeout, specialist deadline, interruption and unclassified faults without parsing private text", () => {
  const signal = new AbortController().signal;
  const failure = createSdkError(ErrorCode.Timeout, "errors.review_model_decision_failed");
  expect(specialistFailure(failure, signal)).toBe("errors.model_request_timeout");
  expect(specialistFailure(new Error("private"), AbortSignal.abort(new DOMException("private", "TimeoutError"))))
    .toBe("errors.specialist_timeout");
  expect(specialistFailure(new DOMException("private", "AbortError"), signal)).toBe("errors.specialist_interrupted");
  expect(specialistFailure(new Error("private timeout"), signal)).toBe("errors.specialist_failed");
  expect(specialistFailure(createSdkError(ErrorCode.InternalError, "errors.private"), signal)).toBe("errors.specialist_failed");
});

const request: ModelRequest = {
  modelRef: "test", purpose: "review", messages: [], limits: { currency: "USD" },
  tools: [{ name: BuiltinTool.PublishSummary, description: "stage", inputSchema: { properties: {} } }],
};
const selection = { roleId: "compatibility", reason: "review", evidence: "a:5" };
const reply: ModelReply = {
  requestId: "r", content: "", finishReason: "tool_calls",
  toolCalls: [{ id: "c", name: BuiltinTool.PublishSummary, args: { summary: "done", additionalSpecialists: [selection] } }],
};

it("accepts a private specialist selection only on a complete, explicitly offered summary tool call", () => {
  const selections = new Map<string, SpecialistChoice>();
  const offer = offerSpecialists(request, ["compatibility"], false);
  expect(offer.request.tools?.[0]?.inputSchema["properties"]).toHaveProperty("additionalSpecialists");
  for (const finishReason of ["stop", "length", "content_filter", "interrupted", "other"] as const) {
    takeSpecialists({ ...reply, finishReason }, offer.roles, selections);
    expect(selections.size).toBe(0);
  }
  const sanitized = takeSpecialists(reply, offer.roles, selections);
  expect(sanitized.toolCalls[0]?.args).toEqual({ summary: "done" });
  expect([...selections.values()]).toEqual([selection]);
});

it.each([
  { name: "compaction", request: { ...request, purpose: CONTEXT_SUMMARY_PURPOSE }, finalize: false },
  { name: "forced final answer", request, finalize: true },
  { name: "text continuation", request: { ...request, outputContinuation: true as const }, finalize: false },
  { name: "summary tool unavailable", request: { ...request, tools: [] }, finalize: false },
])("rejects injected specialist choices during $name", ({ request: input, finalize }) => {
  const selections = new Map<string, SpecialistChoice>();
  const offer = offerSpecialists(input, ["compatibility"], finalize);
  expect(offer.request.tools).toEqual([]);
  expect(takeSpecialists(reply, offer.roles, selections)).toBe(reply);
  expect(selections.size).toBe(0);
});

it("unwraps only one complete specialist JSON block and still validates the changed file", async () => {
  const run = (content: string) => runSingleModelSpecialist({
    roleId: "configuration", modelRef: "model", systemPrompt: "test", knowledge: "", revision: "head",
    changedFiles: new Set(["a"]), incompleteChanges: false, context: DEFAULT_CONTEXT_EXECUTION_CONFIG,
    limits: { currency: "USD" }, readDiff: async () => Buffer.from("diff"), emit: async () => {},
    model: { async complete() { return { content, finishReason: "stop", requestId: "reply", toolCalls: [] }; } },
  }, createTestCall());
  const answer = '\x60\x60\x60json\n{"summary":"checked","findings":[]}\n\x60\x60\x60';
  await expect(run(answer)).resolves.toMatchObject({ summary: "checked", findings: [] });
  for (const invalid of ["prefix " + answer, answer + answer, answer.slice(0, -1),
    answer.replace("[]", '[{"file":"other","line":1,"severity":"high","title":"t","description":"d"}]')]) {
    await expect(run(invalid)).rejects.toThrow(/specialist_invalid_response/u);
  }
});

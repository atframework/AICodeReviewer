import { contentHashOf } from "@aicr/core";
import type { AgentRun, ReviewModelRequestReceipt } from "@aicr/store";
import { z } from "zod";
import { collectSignals, diagnoseWithReceiptRules, parseFindings } from "./agent-improvement-loop.js";

const name = z.string().regex(/^[a-z0-9_-]{1,80}$/u);
const count = z.int().min(0).max(1000);
const reads = z.strictObject({ calls: count, withEvidence: count, repeatedEvidence: count });
const contextReads = z.union([reads, reads.extend({ cacheHits: count, repeatedCacheHits: count })]).refine(read =>
  read.repeatedEvidence <= read.withEvidence && read.withEvidence <= read.calls &&
  (!("cacheHits" in read) || read.repeatedCacheHits <= Math.min(read.cacheHits, read.repeatedEvidence) &&
    read.cacheHits - read.repeatedCacheHits <= read.withEvidence - read.repeatedEvidence));
const holdout = z.strictObject({ version: z.literal(1), cases: z.array(z.strictObject({
  id: name,
  project: name,
  owner: z.enum(["review_run", "review_api", "im_command", "auto_commit"]),
  status: z.enum(["succeeded", "failed", "cancelled"]),
  stopReason: name.optional(),
  completed: count,
  read: contextReads.optional(),
  transport: z.enum(["recovered", "legacy_interruption", "cancelled"]).optional(),
  publication: z.array(z.strictObject({ name, result: z.enum(["confirmed", "rejected", "unknown", "partial"]) })).max(8).optional(),
  expected: z.array(name).max(8),
})).min(1).max(128) });
const captures = z.array(z.strictObject({
  id: name, inputDigest: z.string().regex(/^[a-f0-9]{64}$/u), content: z.string().max(8192),
})).max(128);
type HoldoutCase = z.infer<typeof holdout>["cases"][number];

function requestRows(fixture: HoldoutCase) {
  const row = (turn: number, receipt: ReviewModelRequestReceipt) => ({
    invocationId: fixture.id, turn, phase: "primary" as const, providerId: "fixture", modelId: "fixture", receipt,
  });
  const requests = Array.from({ length: fixture.completed }, (_, index) => row(index + 1, { state: "completed" }));
  if (fixture.transport) {
    const turn = requests.length + 1;
    if (fixture.transport === "recovered") {
      requests.push(row(turn, { state: "interrupted", status: 200, interruptionReason: "upstream_read", terminalEvent: "missing" }),
        row(turn + 1, { state: "completed", status: 200, retryOfTurn: turn, terminalEvent: "observed" }));
    } else {
      requests.push(row(turn, { state: "interrupted", status: 200,
        ...(fixture.transport === "cancelled" ? { interruptionReason: "host_cancel" } : {}) }));
    }
  }
  return requests;
}

function fixtureRun(fixture: HoldoutCase): AgentRun {
  const { id, project, owner, status, stopReason, read, publication } = fixture;
  return {
    runId: id, taskId: id, workspaceId: project, snapshot: "fixture", digest: "fixture", status, stopReason: stopReason ?? null,
    source: { requestId: id, runId: id, revision: "fixture" }, mode: "execute", objective: "Review a synthetic fixture.", acceptance: [],
    budgetMicros: 0, deadline: 0, maxParallel: 1, promptDigest: "fixture", plans: [], activeVersion: 1, attempts: [],
    attemptsStarted: 1, claims: {}, completed: {}, spent: 0, unknown: 0, memoryPending: false, hostedReview: { owner },
    ...(read || publication ? { hostedEvidence: [{ attemptId: id, ...(read ? { reads: { context: read } } : {}),
      ...(publication ? { publication: publication.map(({ name, result }) => ({
        channel: contentHashOf(name), phase: "summary", buffered: 0, confirmed: Number(result === "confirmed"),
        rejected: Number(result === "rejected"), unknown: Number(result === "unknown"), partial: Number(result === "partial"),
      })) } : {}) }] } : {}),
  };
}

function score(expected: readonly string[], prediction: readonly string[]) {
  const want = new Set(expected);
  const found = new Set(prediction);
  return { matches: [...found].filter(code => want.has(code)).length, falsePositives: [...found].filter(code => !want.has(code)).length,
    misses: [...want].filter(code => !found.has(code)).length };
}

function total(scores: readonly ReturnType<typeof score>[]) {
  return scores.reduce((all, row) => ({
    matches: all.matches + row.matches, falsePositives: all.falsePositives + row.falsePositives, misses: all.misses + row.misses,
  }), { matches: 0, falsePositives: 0, misses: 0 });
}

/** Replay fixed, independently labeled synthetic cases without invoking a model or touching a knowledge library. */
export function evaluateImprovementHoldout(fixtures: unknown, recorded?: unknown) {
  const { cases } = holdout.parse(fixtures);
  const responses = recorded === undefined ? [] : captures.parse(recorded);
  const byId = new Map(responses.map(row => [row.id, row]));
  if (byId.size !== responses.length || new Set(cases.map(row => row.id)).size !== cases.length ||
    responses.some(row => !cases.some(fixture => fixture.id === row.id))) throw new Error("Duplicate or unknown improvement fixture ID.");
  const modelScores: ReturnType<typeof score>[] = [];
  const outcomes = cases.map(fixture => {
    const run = fixtureRun(fixture);
    const collected = collectSignals(run, requestRows(fixture));
    const decision = diagnoseWithReceiptRules(run, collected, collected.evidence.length > 0);
    const { evidence } = collected;
    const input = { ...collected, result: run.status, plans: run.activeVersion, attempts: run.attemptsStarted,
      evidence: evidence.map(({ id, component, stage, code, evidence, check }) => ({ id, component, stage, code, evidence, check })), candidates: [] };
    const inputDigest = contentHashOf(input);
    const response = byId.get(fixture.id);
    if (response) {
      if (response.inputDigest !== inputDigest) throw new Error(`Improvement fixture changed: ${fixture.id}.`);
      const outcome = parseFindings(response.content, evidence);
      modelScores.push(score(fixture.expected, outcome.outcome === "findings" ? outcome.findings.map(row => row.code) : []));
    }
    const codes = evidence.map(row => row.code);
    return { id: fixture.id, owner: fixture.owner, project: fixture.project, decision, expected: fixture.expected, codes,
      inputDigest, input, rules: score(fixture.expected, codes) };
  });
  return { fixtures: outcomes.length, rules: total(outcomes.map(row => row.rules)),
    model: recorded === undefined ? null : { covered: modelScores.length, ...total(modelScores) }, cases: outcomes };
}

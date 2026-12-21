import type { Dirent } from "node:fs";
import { lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { contentHashOf, scrubText } from "@aicr/core";
import { MAX_DIFF_SUMMARY_REQUESTS, type ChatCompletionResult, type LlmGatewayChatClient } from "@aicr/llm";
import { improvementCardStatus, IMPROVEMENT_CLOSED_WITHOUT_EVIDENCE, issueResolved, type AgentImprovementFinding, type AgentRun, type HostedReviewEvidence, type createAgentOrchestrationStore, type createReviewModelRequestStore, type ModelRequestPhase } from "@aicr/store";
import { z } from "zod";
import { DuplicateJsonField, parseUniqueJson } from "./unique-json.js";
import { budgetedTaskJournal, taskRequestCeiling, type TaskModelChain } from "./builtin-long-task-execution.js";
import {
  classifyStructuredOutputFailure,
  logStructuredOutputFailure,
  providerHttpStatus,
  type OutputParseStage,
} from "./structured-output-diagnostics.js";

type Queue = ReturnType<typeof createAgentOrchestrationStore>;
type Ledger = ReturnType<typeof createReviewModelRequestStore>;
type ModelRequests = Awaited<ReturnType<Ledger["readRun"]>>;
type Library = Awaited<ReturnType<Queue["readImprovementLibrary"]>>;
type Signal = Omit<AgentImprovementFinding, "analysis">;

const legacyModelPhases: readonly ModelRequestPhase[] = ["primary", "follow_up", "compaction", "diff_summary", "session_compaction", "classifier", "subagent",
  "long_task_step", "long_task_verify", "planner", "replan", "execute", "verify", "review", "summary", "memory_extraction"];

const maxRequests = 3;
const reviewRequestReference = 64;
const cardId = z.string().regex(/^[a-f0-9]{64}$/u);
const cardDate = z.int().min(0).max(8_640_000_000_000_000);
const cardText = z.string().max(512).refine(value => safeText(value) !== undefined);
const verificationScope = z.strictObject({ build: cardId, snapshot: z.string().regex(/^[a-zA-Z0-9_.:-]{1,128}$/u).optional() });
const fileCard = z.strictObject({
  id: cardId, component: z.enum(["agent", "model", "tool"]),
  stage: z.string().regex(/^[a-z0-9_]{1,40}$/u), code: z.string().regex(/^[a-z0-9_]{1,96}$/u),
  analysis: cardText, check: cardText, evidence: cardText, count: z.int().positive(),
  firstAt: cardDate, lastAt: cardDate, firstRunId: z.uuid(), lastRunId: z.uuid(),
  samples: z.array(cardText).max(6),
  notes: z.array(z.strictObject({ analysis: cardText, check: cardText })).max(3).optional(),
  resolution: z.strictObject({ at: cardDate, fix: cardText, verification: cardText, verifiedScope: verificationScope.optional() }).optional(),
  reopenedAt: cardDate.optional(),
}).refine(card => card.firstAt <= card.lastAt);
const fileLibrary = z.strictObject({
  version: z.literal(1), id: cardId, edition: z.int().positive(), publishedAt: cardDate,
  overflow: z.int().nonnegative(), cards: z.array(fileCard).max(256),
  reviewNeeded: z.int().nonnegative().optional(),
  withdrawn: z.array(cardId).max(256).optional(),
  files: z.record(z.string().regex(/^(INDEX\.md|issues\/[a-f0-9]{64}\.md)$/u), cardId),
});
const manifest = z.strictObject({ library: fileLibrary, digest: cardId });
const manifestName = "LIBRARY.json";
export const improvementLeaseMs = 120_000;
export const resolveImprovementIssueInput = z.strictObject({
  expected_edition: z.int().positive(),
  fix: z.string().regex(/^[a-zA-Z0-9._:-]{1,128}$/u).refine(value => value !== IMPROVEMENT_CLOSED_WITHOUT_EVIDENCE),
  verification: z.string().trim().min(1).max(256).refine(value => safeText(value) !== undefined),
  verified_scope: verificationScope.optional(),
});

export function improvementResolution({ fix, verification, verified_scope }: z.infer<typeof resolveImprovementIssueInput>) {
  return { fix, verification, ...(verified_scope ? { verifiedScope: { build: verified_scope.build,
    ...(verified_scope.snapshot !== undefined ? { snapshot: verified_scope.snapshot } : {}) } } : {}) };
}
export const withdrawImprovementIssueInput = resolveImprovementIssueInput.pick({ expected_edition: true });
export const closeImprovementIssueInput = resolveImprovementIssueInput.pick({ expected_edition: true }).extend({
  reason: resolveImprovementIssueInput.shape.verification,
});
const outcomeSchema = z.discriminatedUnion("outcome", [
  z.strictObject({ outcome: z.literal("no_issue") }),
  z.strictObject({ outcome: z.literal("insufficient_evidence") }),
  z.strictObject({ outcome: z.literal("findings"), findings: z.array(z.strictObject({
    id: cardId,
    analysis: z.string().trim().min(1).max(384),
    check: z.string().trim().min(1).max(256).optional(),
  })).min(1).max(4) }),
]);

function signalFor(component: Signal["component"], stage: string, code: string, evidence: string, check: string,
  variant?: string, verifiedEvidence = false): Signal {
  return { id: contentHashOf([1, component, stage, code, variant]), component, stage, code, evidence, check, verifiedEvidence };
}

function summarizeHostedEvidence(run: AgentRun) {
  const snapshots = run.hostedEvidence ?? [];
  const reads = snapshots.flatMap(attempt => Object.entries(attempt.reads ?? {}));
  const duplicates = reads.filter(([, counts]) => counts.repeatedEvidence > 0);
  let cacheHits = 0, cachedRepeats = 0, misses = 0, unknown = 0;
  for (const [kind, counts] of reads) {
    if (kind !== "context") continue;
    if (counts.repeatedCacheHits === undefined) {
      unknown += counts.repeatedEvidence;
      continue;
    }
    cacheHits += counts.cacheHits ?? 0;
    cachedRepeats += counts.repeatedCacheHits;
    misses += counts.repeatedEvidence - counts.repeatedCacheHits;
  }
  const cacheSummary = cacheHits + misses + unknown
    ? ` Observed context cache hits: ${cacheHits}. Context repeats by cache status: hit=${cachedRepeats}, miss=${misses}, unknown=${unknown}.`
    : "";
  const latest = new Map<string, NonNullable<HostedReviewEvidence["publication"]>[number]>();
  for (const attempt of snapshots) for (const item of attempt.publication ?? []) latest.set(item.channel + ":" + item.phase, item);
  const outcomes = [...latest.values()];
  const problemChannels = outcomes.filter(channel => channel.unknown || channel.rejected || channel.partial);
  const readCoverage = snapshots.some(attempt => attempt.reads) ?
    (run.hostedEvidenceTruncated || snapshots.some(attempt => attempt.readKeysTruncated) ? "bounded" : "observed") : "missing";
  const publicationCoverage = snapshots.some(attempt => attempt.publication) ?
    (run.hostedEvidenceTruncated || snapshots.some(attempt => attempt.publicationTruncated) ? "bounded" : "observed") : "missing";
  return { duplicates, cachedRepeats, cacheSummary, outcomes, problemChannels, readCoverage, publicationCoverage,
    confirmed: outcomes.some(channel => channel.confirmed > 0) };
}

function publicationSignal(code: string, channels: ReturnType<typeof summarizeHostedEvidence>["problemChannels"]) {
  const details = channels.slice(0, 2).map(item =>
    `${item.channel.slice(0, 10)}/${item.phase}: unknown=${item.unknown}, rejected=${item.rejected}, partial=${item.partial}`);
  return signalFor("tool", "publishing", code, `Publication signal ${code}. ${details.length
    ? `Affected channel receipts (${channels.length} observations): ${details.join("; ")}.` : "No affected channel receipt was retained."}`,
  `Missing: ${channels.length ? "recipient acceptance for affected deliveries" : "channel outcome receipt"}. Inspect: publication phase and confirmed/rejected/unknown/partial counts. Pass: every intended delivery has a confirmed receipt.`,
    undefined, channels.some(channel => channel.rejected || channel.partial));
}

function modelSignal(row: ModelRequests[number], retry: ModelRequests[number] | undefined, code: string, variant: string) {
  const receipt = row.receipt;
  const evidence = [`state=${receipt?.state ?? "unknown"}`, `http=${receipt?.status ?? "unrecorded"}`,
    `interruption=${receipt?.interruptionReason ?? "unrecorded"}`, `terminal=${receipt?.terminalEvent ?? "unrecorded"}`,
    `linked_retry=${retry?.receipt?.state ?? (retry ? "unknown" : "unrecorded")}`,
    ...(receipt?.stream ? [`headers_ms=${receipt.stream.headersMs ?? "none"}`,
      `first_byte_ms=${receipt.stream.firstByteMs ?? "none"}`, `last_byte_ms=${receipt.stream.lastByteMs ?? "none"}`,
      `bytes=${receipt.stream.bytes}`, `elapsed_ms=${receipt.stream.elapsedMs}`, `remaining_ms=${receipt.stream.remainingMs}`] : [])].join(", ");
  const missing = receipt?.interruptionReason ? "upstream or worker cause for the recorded event" : "transport interruption reason";
  // Keep unclassified interruptions separate from host-confirmed, distinct causes on the same model.
  const identity = receipt?.interruptionReason ? contentHashOf([variant, receipt.interruptionReason]) : variant;
  return signalFor("model", row.phase, code, `${row.phase} (model ${variant.slice(0, 12)}): ${evidence}.`,
    `Missing: ${missing}. Inspect: interruptionReason, terminalEvent and retryOfTurn. Pass: the repeat request reaches a terminal event and completes.`,
    identity, Boolean(receipt?.interruptionReason || receipt?.state === "rejected" && receipt.status !== undefined));
}

function summarizeHostedReviewRequests(requests: ModelRequests) {
  const empty = () => ({ completed: 0, with_token_usage: 0, reported_total_tokens: 0,
    breakdown: undefined as { samples: number; cached: number; written: number; uncached: number; output: number } | undefined,
    catalog: undefined as { samples: number; estimate_usd: number } | undefined });
  const phases = { diff_summary: empty(), review_session: empty(), session_compaction: empty(), legacy_compaction: empty() };
  const summaryPasses = new Map<string, number>();
  const attempts = new Map<string, number>();
  let largestSummaryPass = 0;
  for (const row of requests) {
    if (row.receipt?.state !== "completed") continue;
    const phase = row.phase === "primary" || row.phase === "follow_up" ? "review_session"
      : row.phase === "compaction" ? "legacy_compaction" : row.phase;
    if (phase !== "diff_summary" && phase !== "review_session" && phase !== "session_compaction" && phase !== "legacy_compaction") continue;
    const usage = phases[phase];
    if (phase === "review_session") {
      // Follow-ups may open a fresh journal within the same leased review attempt.
      const key = row.attempt ? JSON.stringify([row.attempt.version, row.attempt.nodeId, row.attempt.attemptId])
        : JSON.stringify([row.invocationId]);
      attempts.set(key, (attempts.get(key) ?? 0) + 1);
    }
    usage.completed++;
    if (row.receipt.usage?.totalTokens !== undefined) {
      usage.with_token_usage++;
      usage.reported_total_tokens += row.receipt.usage.totalTokens;
    }
    const bill = row.receipt.usage;
    if (bill?.promptTokens !== undefined && bill.completionTokens !== undefined && bill.cachedPromptTokens !== undefined &&
        bill.promptTokens >= bill.cachedPromptTokens + (bill.cacheCreationTokens ?? 0)) {
      const split = usage.breakdown ??= { samples: 0, cached: 0, written: 0, uncached: 0, output: 0 };
      split.samples++;
      split.cached += bill.cachedPromptTokens;
      split.written += bill.cacheCreationTokens ?? 0;
      split.uncached += bill.promptTokens - bill.cachedPromptTokens - (bill.cacheCreationTokens ?? 0);
      split.output += bill.completionTokens;
    }
    if (row.receipt.pricing === "catalog" && row.receipt.estimatedCostUsd !== undefined) {
      const cost = usage.catalog ??= { samples: 0, estimate_usd: 0 };
      cost.samples++;
      cost.estimate_usd += row.receipt.estimatedCostUsd;
    }
    if (phase === "diff_summary") {
      const count = (summaryPasses.get(row.invocationId) ?? 0) + 1;
      summaryPasses.set(row.invocationId, count);
      largestSummaryPass = Math.max(largestSummaryPass, count);
    }
  }
  const completed = [...attempts.values()];
  const largest = completed.reduce((max, n) => Math.max(max, n), 0);
  return { phases, largestSummaryPass, attempts: { count: completed.length, largest,
    outside_largest: phases.review_session.completed - largest, summary_passes: summaryPasses.size } };
}

export function collectSignals(run: AgentRun, requests: ModelRequests) {
  const signals = new Map<string, Signal>();
  const model429 = new Map<string, Set<ModelRequestPhase>>();
  const cooldowns = new Map<string, number>();
  const responseLimitPhases = new Set<ModelRequestPhase>();
  function add(signal: Signal) { signals.set(signal.id, signal); }
  const hosted = run.hostedReview && summarizeHostedEvidence(run);
  const affectedChannels = hosted ? hosted.problemChannels : [];
  if (run.stopReason && run.stopReason !== "cancelled") {
    const agent = ["plan_not_submitted", "no_progress", "replan_limit"].includes(run.stopReason);
    const code = run.stopReason;
    add(code.startsWith("publication_") ? publicationSignal(code, affectedChannels)
      : signalFor(agent ? "agent" : "tool", "task", code, `v2 reported ${code}.`,
        agent ? "Missing: accepted plan or node progress. Inspect: stopReason and the plan and node receipts. Pass: the task submits a valid plan and satisfies the acceptance checks."
          : "Missing: successful task receipt. Inspect: stopReason and the failed stage receipt. Pass: the same stage completes with an accepted receipt."));
  } else if (affectedChannels.some(channel => channel.rejected || channel.partial)) {
    const code = hosted && hosted.confirmed || affectedChannels.some(channel => channel.partial) ? "publication_partial" : "publication_rejected";
    add(publicationSignal(code, affectedChannels));
  }
  for (const channel of hosted?.outcomes ?? []) {
    for (const reason of ["missing_source", "graph_limit", "label_too_long", "unsupported_label",
      "unsupported_source", "unsupported_layout", "render_failed", "upload_rejected", "image_rejected"] as const) {
      const count = channel.diagrams?.[reason];
      if (!count) continue;
      const inspect = reason === "upload_rejected" || reason === "image_rejected"
        ? "application image permissions and platform limits"
        : "the summary tool instructions, report template and local flowchart renderer";
      add(signalFor("tool", "publishing", "report_image_" + reason,
        `Report diagram ${reason} on channel ${channel.channel.slice(0, 10)} (${count}).`,
        `Missing: image delivery. Inspect: ${inspect}. Pass: a full report confirms an embedded or separate image.`,
        channel.channel, reason !== "missing_source"));
    }
  }
  for (const [code, count] of Object.entries(run.diagnosticSignals ?? {})) {
    add(signalFor(code === "source_read_failed" ? "tool" : "agent", "execution", code, `${code} occurred ${count} time(s).`,
      "Missing: an accepted result for the affected operation. Inspect: the fixed diagnostic code and stage receipt. Pass: replay completes without the same diagnostic code."));
  }
  const execution = requests.filter(row => row.phase !== "improvement_loop");
  const review = run.hostedReview && summarizeHostedReviewRequests(execution);
  if (review) {
    if (review.largestSummaryPass > MAX_DIFF_SUMMARY_REQUESTS) {
      add(signalFor("tool", "diff_summary", "diff_summary_request_limit_exceeded",
        `A single diff-summary pass completed ${review.largestSummaryPass} requests. Limit: ${MAX_DIFF_SUMMARY_REQUESTS}, including retries and model switches.`,
        `Missing: a pass within budget. Inspect: diff_summary requests grouped by invocation. Pass: a pass uses at most ${MAX_DIFF_SUMMARY_REQUESTS} requests.`, undefined, true));
    }
    const count = review.phases.review_session.completed;
    const duplicates = hosted ? hosted.duplicates : [];
    const repeated = duplicates.reduce((sum, [, value]) => sum + value.repeatedEvidence, 0);
    // A delivery from the host cache spends budget but cannot by itself establish another source read.
    const needsReadCheck = repeated > (hosted ? hosted.cachedRepeats : 0);
    // Volume alone cannot distinguish a large change from repeated work.
    if (needsReadCheck) {
      const code = review.attempts.largest > reviewRequestReference ? "review_request_count_high" : "review_evidence_read_repeated";
      add(signalFor("agent", "review_session", code,
        `${count} completed review requests across ${review.attempts.count} attempt(s), maximum ${review.attempts.largest} (reference ${reviewRequestReference}). Repeated successful reads: ${repeated}${duplicates.length
          ? ` (${[...new Set(duplicates.map(([kind]) => kind))].join(", ")})` : ""}. Read coverage: ${hosted && hosted.readCoverage}.${hosted ? hosted.cacheSummary : ""}`,
        "Missing: proof of redundant work. Inspect: request and delivery counts, cache status and coverage. Pass: equivalent evidence with fewer redundant requests or source reads.", undefined, needsReadCheck));
    }
  }
  let unclassifiedInterruptions = 0;
  let recoveredInterruptions = 0;
  let recoveredHostCancellations = 0;
  const retries = new Map<string, ModelRequests[number]>();
  const retryKey = (row: ModelRequests[number], turn: number) =>
    JSON.stringify([row.invocationId, row.phase, row.providerId, row.modelId, turn]);
  const recovered = (row?: ModelRequests[number]) => row?.receipt?.state === "completed" && row.receipt.terminalEvent !== "missing";
  // Follow a chain once, from its newest receipt. Never infer retries from adjacent turns.
  for (const row of execution.filter(r => r.receipt?.retryOfTurn !== undefined).sort((a, b) => b.turn - a.turn)) {
    const turn = row.receipt!.retryOfTurn!;
    if (turn >= row.turn) continue;
    const key = retryKey(row, turn);
    const next = retries.get(retryKey(row, row.turn));
    if (!recovered(retries.get(key))) retries.set(key, recovered(next) ? next! : row);
  }
  for (const row of execution) {
    const state = row.receipt?.state ?? "unknown_receipt";
    if (state === "not_sent" || state === "completed" &&
      (row.receipt?.terminalEvent !== "missing" || !run.stopReason || run.stopReason === "cancelled")) continue;
    if (run.stopReason === "cancelled" && row.receipt?.interruptionReason === "host_cancel") continue;
    if (state === "interrupted" && row.receipt?.interruptionReason === "host_cancel" && run.hostedReview && run.status === "succeeded") {
      recoveredHostCancellations++;
      continue;
    }
    if (state === "interrupted" && row.receipt?.interruptionReason === "response_limit") {
      responseLimitPhases.add(row.phase);
      continue;
    }
    const http = row.receipt?.status;
    const code = state === "completed" ? "stream_terminal_missing" : http && http >= 400 ? `${state}_http_${http}` : state;
    const variant = contentHashOf([row.providerId, row.modelId]);
    if (state === "rejected" && http === 429) {
      const phases = model429.get(variant) ?? new Set<ModelRequestPhase>();
      phases.add(row.phase);
      model429.set(variant, phases);
      const seconds = row.receipt?.retryAfterSeconds;
      if (seconds !== undefined) cooldowns.set(variant, Math.max(seconds, cooldowns.get(variant) ?? 0));
      continue;
    }
    const retry = retries.get(retryKey(row, row.turn));
    if (state === "interrupted") {
      // A legacy HTTP success without a terminal marker, cause or retry cannot establish a transport failure.
      if (run.status === "succeeded" && !row.receipt?.interruptionReason && !row.receipt?.terminalEvent &&
          !retry && (http === undefined || (http >= 200 && http < 300))) {
        unclassifiedInterruptions++;
        continue;
      }
      if (recovered(retry)) recoveredInterruptions++;
    }
    const signal = modelSignal(row, retry, code, variant);
    if (!signals.get(signal.id)?.verifiedEvidence || signal.verifiedEvidence) add(signal);
  }
  if (responseLimitPhases.size) {
    const phases = [...responseLimitPhases].sort().join(", ");
    add(signalFor("tool", "request", "response_limit", `The built-in host reached its response byte limit in: ${phases}.`,
      "Missing: complete response within the host byte limit. Inspect: response_limit and the affected model window. Pass: replay reaches the terminal event within the limit.", undefined, true));
  }
  for (const [variant, phases] of model429) {
    const code = "rejected_http_429";
    const signal = signalFor("model", "request", code,
      `${[...phases].sort().join(", ")}: ${code} (model ${variant.slice(0, 12)}).` +
        (cooldowns.has(variant) ? ` Max Retry-After: ${cooldowns.get(variant)}s.` : ""),
      "Missing: the provider's limit or quota reason. Inspect: provider limit records for each recorded phase. Pass: requests complete at the expected concurrency and budget.", variant, true);
    add({ ...signal, relatedIds: legacyModelPhases.map(phase => contentHashOf([1, "model", phase, code, variant])) });
  }
  const ordered = [...signals.values()].sort((a, b) => Number(b.verifiedEvidence) - Number(a.verifiedEvidence));
  return { evidence: ordered.slice(0, 16), omitted: Math.max(0, signals.size - 16),
    requests: execution.length, completed_requests: execution.filter(row => row.receipt?.state === "completed").length,
    coverage: { missingModelReceipts: execution.filter(row => !row.receipt).length,
      ...(unclassifiedInterruptions ? { unclassifiedInterruptions } : {}),
      ...(recoveredInterruptions ? { recoveredInterruptions } : {}),
      ...(recoveredHostCancellations ? { recoveredHostCancellations } : {}),
      ...(hosted ? { reads: hosted.readCoverage, publication: hosted.publicationCoverage } : {}) },
    ...(review ? { review_request_usage: review.phases, review_attempts: review.attempts } : {}) };
}

export function diagnoseWithReceiptRules(run: AgentRun, collected: ReturnType<typeof collectSignals>, hasCandidates: boolean) {
  if (hasCandidates) return "model";
  if (collected.evidence.length || run.status === "skipped" || run.stopReason === "cancelled") return "no_issue";
  if (run.status !== "succeeded" || collected.coverage.unclassifiedInterruptions ||
      (collected.coverage.reads !== "observed" && (collected.completed_requests === 0 ||
        (collected.review_attempts?.largest ?? 0) > reviewRequestReference))) {
    return "insufficient_evidence";
  }
  return "no_issue";
}

function safeText(input: string) {
  if (scrubText(input).text !== input || /[\p{Cc}<>]|https?:\/\//u.test(input)) return undefined;
  return input;
}

class ImprovementOutputError extends Error {
  constructor(readonly stage: OutputParseStage, message: string) {
    super(message);
  }
}

export function parseFindings(content: string, evidence: readonly Signal[]) {
  if (Buffer.byteLength(content) > 8192) throw new ImprovementOutputError("size", "Improvement output exceeds its size limit.");
  let parsed: unknown;
  try {
    parsed = parseUniqueJson(content);
  } catch (error) {
    if (error instanceof DuplicateJsonField) throw new ImprovementOutputError("duplicate", "Duplicate JSON key.");
    throw new ImprovementOutputError("json", "Improvement output is not valid JSON.");
  }
  const checked = outcomeSchema.safeParse(parsed);
  if (!checked.success) throw new ImprovementOutputError("schema", "Improvement output failed schema validation.");
  const output = checked.data;
  if (output.outcome !== "findings") return output;
  const used = new Set<string>();
  const findings = output.findings.map(finding => {
    const signal = evidence.find(candidate => candidate.id === finding.id);
    const analysis = safeText(finding.analysis);
    // Legacy replies can echo the check. Only the host's verification procedure is ever published.
    const invalidCheck = finding.check !== undefined && (!safeText(finding.check) || Buffer.byteLength(finding.check) > 256);
    if (!signal || used.has(signal.id) || !analysis || invalidCheck || Buffer.byteLength(analysis) > 384) {
      throw new ImprovementOutputError("reference", "Invalid improvement evidence.");
    }
    used.add(signal.id);
    return { ...signal, analysis };
  });
  return { outcome: output.outcome, findings };
}

export class InvalidImprovementLibrary extends Error {
  constructor(readonly reason: "library_path_invalid" | "library_validation_failed") {
    super(reason);
  }
}

async function directory(path: string, create: boolean): Promise<boolean> {
  const parent = dirname(path);
  if (parent !== path && !await directory(parent, create)) return false;
  const stat = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (stat) {
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new InvalidImprovementLibrary("library_path_invalid");
    return true;
  }
  if (!create) return false;
  await mkdir(path, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EEXIST") throw error;
  });
  const created = await lstat(path);
  if (!created.isDirectory() || created.isSymbolicLink()) throw new InvalidImprovementLibrary("library_path_invalid");
  return true;
}

const editionName = (edition: number) => String(edition).padStart(10, "0");
const editionPattern = /^[0-9]{10}$/u;
const markdown = (value: string) => value.replace(/[\\`*_[\](){}!|#~&]/gu, "\\$&");

async function removeStaleExportStages(root: string, entries: readonly Dirent[]) {
  const expiredBefore = Date.now() - 86_400_000;
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^\.export-[a-zA-Z0-9]{6}$/u.test(entry.name)) continue;
    const path = join(root, entry.name);
    const info = await lstat(path).catch(() => undefined);
    if (info?.isDirectory() && info.mtimeMs < expiredBefore) await rm(path, { recursive: true, force: true });
  }
}

export async function cleanImprovementExports(root: string, libraryId: string) {
  if (!cardId.safeParse(libraryId).success) return;
  const folder = join(root, libraryId);
  if (await directory(folder, false)) await pruneImprovementExports(folder, libraryId);
}

async function readLibraryFile(folder: string, name: string, limit: number) {
  const path = join(folder, name);
  const entry = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") throw new InvalidImprovementLibrary("library_validation_failed");
    throw error;
  });
  if (entry.isSymbolicLink() || !entry.isFile() || entry.size > limit) throw new InvalidImprovementLibrary("library_validation_failed");
  return await readFile(path, "utf8");
}

async function readPublishedLibrary(root: string, libraryId: string, edition: string) {
  const folder = join(root, edition);
  if (!await directory(join(folder, "issues"), false)) throw new InvalidImprovementLibrary("library_validation_failed");
  const text = await readLibraryFile(folder, manifestName, 2_097_152);
  let decoded: unknown;
  try { decoded = JSON.parse(text); }
  catch { throw new InvalidImprovementLibrary("library_validation_failed"); }
  const parsed = manifest.safeParse(decoded);
  if (!parsed.success) throw new InvalidImprovementLibrary("library_validation_failed");
  const { library, digest } = parsed.data;
  const withdrawn = new Set(library.withdrawn);
  const expected = new Set(["INDEX.md", ...library.cards.map(card => `issues/${card.id}.md`)]);
  if (library.id !== libraryId || editionName(library.edition) !== edition || contentHashOf(library) !== digest ||
      expected.size !== library.cards.length + 1 || expected.size !== Object.keys(library.files).length ||
      withdrawn.size !== (library.withdrawn?.length ?? 0) || library.cards.some(card => withdrawn.has(card.id))) {
    throw new InvalidImprovementLibrary("library_validation_failed");
  }
  for (const name of expected) {
    if (contentHashOf(await readLibraryFile(folder, name, name === "INDEX.md" ? 131_072 : 8192)) !== library.files[name]) {
      throw new InvalidImprovementLibrary("library_validation_failed");
    }
  }
  return { library: { edition: library.edition, overflow: library.overflow, cards: library.cards as Library["cards"],
    ...(library.reviewNeeded !== undefined ? { reviewNeeded: library.reviewNeeded } : {}),
    ...(library.withdrawn ? { withdrawn: library.withdrawn } : {}) },
    publishedAt: library.publishedAt };
}

function publishedEditions(entries: readonly Dirent[]) {
  return entries.map(entry => entry.name).filter(name => editionPattern.test(name)).sort().reverse();
}

async function latestPublishedEdition(root: string) {
  return publishedEditions(await readdir(root, { withFileTypes: true }))[0];
}

async function readPublishedOrNewer(root: string, libraryId: string, edition: string) {
  for (;;) {
    try {
      return { ...await readPublishedLibrary(root, libraryId, edition), edition };
    } catch (error) {
      if (!(error instanceof InvalidImprovementLibrary) && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      // Another writer can replace the edition while its files are being read.
      const newer = await latestPublishedEdition(root);
      if (!newer || newer <= edition) throw error;
      edition = newer;
    }
  }
}

async function pruneImprovementExports(root: string, libraryId: string, verifiedEdition?: string) {
  const entries = await readdir(root, { withFileTypes: true });
  await removeStaleExportStages(root, entries);
  const editions = publishedEditions(entries);
  const newest = editions[0];
  if (!newest || editions.length === 1) return;
  const retained = newest === verifiedEdition ? newest : (await readPublishedOrNewer(root, libraryId, newest)).edition;
  for (const entry of entries) {
    if (entry.isDirectory() && editionPattern.test(entry.name) && entry.name < retained) {
      await rm(join(root, entry.name), { recursive: true, force: true });
    }
  }
}

async function publish(root: string, libraryId: string, library: Library, authorized: () => Promise<boolean>) {
  await directory(root, true);
  const edition = editionName(library.edition);
  const target = join(root, edition);
  async function verifyExisting() {
    const newest = await latestPublishedEdition(root);
    if (!newest || newest < edition) return undefined;
    const saved = await readPublishedOrNewer(root, libraryId, newest);
    if (saved.edition === edition && contentHashOf(saved.library) !== contentHashOf(library)) {
      throw new InvalidImprovementLibrary("library_validation_failed");
    }
    return saved.edition;
  }
  let verified = await verifyExisting();
  if (!verified) {
    const stage = await mkdtemp(join(root, ".export-"));
    try {
      await mkdir(join(stage, "issues"), { mode: 0o700 });
      const files: Record<string, string> = {};
      async function write(name: string, value: string) {
        files[name] = contentHashOf(value);
        await writeFile(join(stage, name), value, { flag: "wx", mode: 0o600 });
      }
      const cards = [...library.cards].sort((a, b) => Number(issueResolved(a)) - Number(issueResolved(b)) ||
        b.count - a.count || a.id.localeCompare(b.id));
      for (const card of cards) {
        const body = [
          `# ${markdown(card.code)}`, "", `Component: ${card.component} (${card.stage})`,
          `Affected tasks: ${card.count}`, `First seen: ${new Date(card.firstAt).toISOString()} (${card.firstRunId})`,
          `Last seen: ${new Date(card.lastAt).toISOString()} (${card.lastRunId})`, "",
          "## Observations", "", ...card.samples.map(sample => `- ${markdown(sample)}`), "",
          "## Possible cause", "", markdown(card.analysis), "", "## Suggested check", "", markdown(card.check), "",
        ];
        if (card.notes?.length) body.push("## Other explanations to verify", "",
          ...card.notes.map(note => `- ${markdown(note.analysis)} Check: ${markdown(note.check)}`), "");
        if (card.resolution) body.push(...(card.resolution.fix === IMPROVEMENT_CLOSED_WITHOUT_EVIDENCE
          ? ["## Closed with insufficient evidence", "", markdown(card.resolution.verification)]
          : ["## Resolution", "", `Fix: ${markdown(card.resolution.fix)}`, `Verified: ${markdown(card.resolution.verification)}`]),
        `Recorded: ${new Date(card.resolution.at).toISOString()}`, "",
          ...(card.resolution.verifiedScope ? [`Verified build: ${markdown(card.resolution.verifiedScope.build)}`,
            ...(card.resolution.verifiedScope.snapshot === undefined ? [] : [`Verified snapshot: ${markdown(card.resolution.verifiedScope.snapshot)}`]), ""] : []),
          ...(issueResolved(card) || !card.reopenedAt ? [] : [`Reopened: ${new Date(card.reopenedAt).toISOString()}`, ""]));
        await write(`issues/${card.id}.md`, body.join("\n"));
      }
      const index = ["# Agent Improvement Loop", "", `Edition: ${library.edition}`, `Findings above capacity: ${library.overflow}`,
        `Findings with more than one matching card: ${library.reviewNeeded ?? 0}`, "",
        ...cards.map(card => `- [${markdown(card.code)}](issues/${card.id}.md) · ${card.component}/${card.stage} · ${card.count} task(s) · ${improvementCardStatus(card)}`), ""];
      await write("INDEX.md", index.join("\n"));
      const payload = { version: 1, id: libraryId, ...library, files, publishedAt: Date.now() };
      await writeFile(join(stage, manifestName), JSON.stringify({ library: payload, digest: contentHashOf(payload) }),
        { flag: "wx", mode: 0o600 });
      if (!await authorized()) return false;
      try { await rename(stage, target); }
      catch (error) {
        verified = await verifyExisting();
        if (!verified) throw error;
      }
    } finally {
      await rm(stage, { recursive: true, force: true });
    }
    verified ??= await verifyExisting();
    if (!verified) throw new InvalidImprovementLibrary("library_validation_failed");
  }
  if (!await authorized()) return false;
  await pruneImprovementExports(root, libraryId, verified);
  return true;
}

export async function hasPublishedImprovementLibrary(root: string, libraryId: string) {
  if (!cardId.safeParse(libraryId).success) return false;
  const folder = join(root, libraryId);
  if (!await directory(folder, false)) return false;
  const edition = await latestPublishedEdition(folder);
  if (!edition) return false;
  await readPublishedOrNewer(folder, libraryId, edition);
  return true;
}

export async function publishImprovementLibrary(queue: Queue, libraryId: string, root: string, authorized: () => Promise<boolean>) {
  const library = await queue.readImprovementLibrary(libraryId);
  return await authorized() && await publish(join(root, libraryId), libraryId, library, authorized);
}

export async function executeAgentImprovement(options: {
  queue: Queue; ledger: Ledger; run: AgentRun; lease: string; root: string; prompt: string;
  chain: TaskModelChain & { gateway: LlmGatewayChatClient }; authorized: () => Promise<boolean>;
  capacityMib: () => Promise<number>;
  stopping: AbortSignal; budgetMicros?: number;
}) {
  const { queue, ledger, run, lease, chain, stopping } = options;
  const signal = AbortSignal.any([stopping, AbortSignal.timeout(60_000)]);
  const authorized = async () => !stopping.aborted && await options.authorized() && await queue.ownsImprovement(run, lease);
  const finish = (status: Parameters<Queue["finishImprovement"]>[2], reason?: string, preview?: readonly AgentImprovementFinding[]) =>
    queue.finishImprovement(run, lease, status, reason, preview);
  if (!await authorized()) {
    if (!stopping.aborted) await finish("skipped", "source_or_configuration_unavailable");
    return;
  }
  const libraryId = run.improvement!.library;
  const root = resolve(options.root, libraryId);
  if (run.improvementJob?.status !== "applied") {
    const hasLocalLibrary = await directory(root, false);
    // Operator benchmarks describe a pair of archives, never an execution receipt for this task.
    const collected = collectSignals(run, await ledger.readRun(run));
    const signalIds = ({ id, relatedIds }: Signal) => [id, ...relatedIds ?? []];
    const issueIds = collected.evidence.flatMap(signalIds);
    let matches = await queue.readImprovementMatches(libraryId, issueIds);
    if (matches.edition === 0 && run.mode === "execute" && !await queue.hasImprovementLibraryCapacity(libraryId, await options.capacityMib())) {
      await finish("skipped", "knowledge_capacity_reached");
      return;
    }
    if (matches.edition === 0 && hasLocalLibrary) {
      const existing = await latestPublishedEdition(root);
      if (existing) {
        const published = await readPublishedOrNewer(root, libraryId, existing);
        if (!run.finishedAt || run.finishedAt <= published.publishedAt || !await authorized()) {
          await finish("skipped", "outside_library_restore_window");
          return;
        }
        matches = published.library;
        if (run.mode === "execute") {
          const restored = await queue.restoreImprovementLibrary(libraryId, published.library, await options.capacityMib());
          if (!restored) {
            await finish("skipped", "knowledge_capacity_reached");
            return;
          }
          matches = restored;
        }
      }
    }
    const withdrawn = new Set(matches.withdrawn);
    const evidence = collected.evidence.filter(item => !signalIds(item).some(id => withdrawn.has(id)));
    const decision = diagnoseWithReceiptRules(run, collected, evidence.length > 0);
    if (decision !== "model") {
      await finish(decision, decision === "insufficient_evidence"
        ? collected.coverage.unclassifiedInterruptions ? "interruption_details_unavailable" : "execution_receipts_unavailable"
        : undefined);
      return;
    }
    const candidateIds = new Set(evidence.flatMap(signalIds));
    const candidates = matches.cards.filter(card => candidateIds.has(card.id)).slice(0, 5)
      .map(({ id, code, count, analysis }) => ({ id, code, count, analysis: analysis.slice(0, 96) }));
    const observations = evidence.map(({ id, component, stage, code, evidence, check }) => ({ id, component, stage, code, evidence, check }));
    const modelInput = { ...collected, result: run.status, plans: run.activeVersion, attempts: run.attemptsStarted,
      evidence: observations, candidates };
    let input = JSON.stringify(modelInput);
    while (Buffer.byteLength(input) > 8192 && observations.length > 1) {
      observations.pop();
      modelInput.omitted++;
      input = JSON.stringify(modelInput);
    }
    const model = chain.members[0];
    const ceiling = taskRequestCeiling(chain, maxRequests);
    if (!model || ceiling === undefined || Buffer.byteLength(input) > 8192) {
      await finish("failed", "request_limit_unavailable");
      return;
    }
    const priorRequests = run.improvementJob?.requests ?? 0;
    const capacity = Math.max(0, Math.min(ceiling, options.budgetMicros ?? ceiling) - priorRequests * (ceiling / maxRequests));
    const journal = budgetedTaskJournal(ledger, run, chain, capacity, maxRequests).open("improvement_loop");
    let output: ReturnType<typeof parseFindings>;
    let failure = "model_unavailable";
    let reply: ChatCompletionResult | undefined;
    try {
      reply = await chain.gateway.complete({
        model, signal, useModelRequestOverrides: false, preferJsonObject: true,
        messages: [{ role: "system", content: options.prompt }, { role: "user", content: input }],
        async beginModelRequest(candidate) {
          signal.throwIfAborted();
          if (!await authorized()) throw new Error("Improvement authorization changed.");
          const turn = await queue.reserveImprovementRequest(run, lease, maxRequests);
          if (!turn) throw new Error("Improvement request limit reached.");
          return journal.begin(turn, "improvement_loop", candidate);
        },
      });
      if ("budgetExceeded" in reply && reply.budgetExceeded) {
        failure = "model_budget_exceeded";
        throw new Error("Improvement budget exceeded.");
      }
      failure = "invalid_model_output";
      output = parseFindings(reply.content, evidence.slice(0, observations.length));
    } catch (error) {
      if (!stopping.aborted) {
        const outcome = signal.aborted ? "timeout" : failure;
        if (outcome === "invalid_model_output" && reply) {
          const stage = error instanceof ImprovementOutputError ? error.stage : "reference";
          const detail = classifyStructuredOutputFailure(reply, stage, 8192);
          logStructuredOutputFailure({
            component: "improvement_loop", outcome, detail,
            providerId: reply.providerId, modelId: reply.modelId,
            ...(reply.finishReason ? { finishReason: reply.finishReason } : {}), reply,
          });
        } else {
          const httpStatus = providerHttpStatus(error);
          logStructuredOutputFailure({
            component: "improvement_loop", outcome,
            providerId: model.providerId, modelId: model.modelId,
            ...(httpStatus !== undefined ? { httpStatus } : {}),
          });
        }
        await finish("failed", outcome);
      }
      return;
    }
    if (!await authorized()) {
      if (!stopping.aborted) await finish("skipped", "source_or_configuration_unavailable");
      return;
    }
    if (output.outcome !== "findings") {
      await finish(output.outcome);
      return;
    }
    if (run.mode === "shadow") {
      await finish("preview", undefined, output.findings);
      return;
    }
    const applied = await queue.applyImprovement(run, lease, output.findings, await options.capacityMib());
    if (applied === "capacity_reached") {
      await finish("skipped", "knowledge_capacity_reached");
      return;
    }
    if (!applied) return;
  }
  if (await publishImprovementLibrary(queue, libraryId, options.root, authorized)) {
    await finish("exported");
  } else if (!stopping.aborted) {
    await finish("skipped", "source_or_configuration_unavailable");
  }
}

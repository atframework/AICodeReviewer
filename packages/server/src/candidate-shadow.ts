import { DEFAULT_SPECIALIST_MAX_ROLES, contentHashOf, scrubText, type ConfigSecretSealing, type ReviewEvent } from "@aicr/core";
import type { ChatCompletionClient, DirectModelRequestReceipt, ModelSpec } from "@aicr/llm";
import type { createCandidateShadowStore, ReviewModelRequestJournal, ReviewRouteShadowJob } from "@aicr/store";
import type { ParsedDiff } from "@aicr/vcs";
import { blindAuditPromptDigest, runBlindAudit, selectBlindAudit, type BlindSample } from "./blind-audit.js";
import { candidatePromptDigest, patchRows, verifyReviewCandidates, type VerificationSample } from "./candidate-verification.js";
import { assessBusinessRisk } from "./review-business-risk.js";
import { executeSpecialists, specialistPromptDigest } from "./specialist-review.js";
import { readTrustedChecks, type TrustedReviewChecks } from "./trusted-review-checks.js";
import { maxModelRequestMicros } from "./review-route-shadow-runtime.js";

export interface CandidateSnapshot {
  readonly event: ReviewEvent;
  readonly runId: string;
  readonly snapshotId: string;
  readonly diff: ParsedDiff;
  readonly problems: VerificationSample["problems"];
  readonly citedReads?: readonly { path: string; first: number; lines: readonly string[] }[];
}

type Queue = ReturnType<typeof createCandidateShadowStore>;
type Kind = "candidate" | "specialist" | "blind";
interface BlindSource {
  modelChain?: string;
  event: ReviewEvent;
  sample: BlindSample;
  modelDigest: string;
  promptDigest: string;
}
interface SpecialistSource {
  event: ReviewEvent;
  sample: { diff: ParsedDiff; revision: string; sampled?: boolean; risk: ReturnType<typeof assessBusinessRisk> };
  modelDigest: string;
  promptDigest: string;
}
interface CandidateSource {
  event: ReviewEvent;
  candidate: number;
  sample: VerificationSample;
  modelDigest: string;
  promptDigest: string;
}

const priority = ["critical", "high", "medium", "low", "info"];
function modelDigest(model: ModelSpec) {
  return contentHashOf([model.providerKind, model.providerId, model.modelId, maxModelRequestMicros(model)]);
}
function field(kind: Kind, workspace: string, run: string, config: string, digest: string) {
  return JSON.stringify([`${kind}-shadow-v1`, workspace, run, config, digest]);
}

function eligible({ event, diff }: Omit<CandidateSnapshot, "problems">) {
  return event.headSha && event.baseSha && !event.requestOrigin && event.targetKind === "pull_request" &&
    (event.provider === "github" || event.provider === "gitea") && Buffer.byteLength(JSON.stringify(diff)) <= 65536;
}

function enqueue(queue: Queue, sealing: ConfigSecretSealing, runId: string, snapshotId: string,
  source: CandidateSource | SpecialistSource | BlindSource, executionMs = 0) {
  const serialized = JSON.stringify(source);
  if (Buffer.byteLength(serialized) > 128 * 1024) return false;
  const digest = contentHashOf(serialized);
  const kind = "candidate" in source ? "candidate" : "risk" in source.sample ? "specialist" : "blind";
  const workspace = source.event.workspaceId;
  const sealed = sealing.seal(serialized, field(kind, workspace, runId, snapshotId, digest));
  return queue.enqueue(runId, workspace, digest, snapshotId, sealed,
    "risk" in source.sample ? source.sample.risk.roles : undefined, executionMs);
}

export async function enqueueSpecialistShadow(
  queue: Queue, sealing: ConfigSecretSealing, model: ModelSpec, input: Omit<CandidateSnapshot, "problems">,
  dataPaths?: readonly string[], extended = false, maxRoles = DEFAULT_SPECIALIST_MAX_ROLES, timeoutMs = 1_800_000,
) {
  const { event, runId, snapshotId } = input;
  if (!event.headSha || !/^(?:[a-f0-9]{40}|[a-f0-9]{64}|[1-9]\d{0,15})$/iu.test(event.headSha) ||
      (event.requestOrigin?.kind === "api_request" && event.requestOrigin.dryRun)) return false;
  const assess = (diff: ParsedDiff) => assessBusinessRisk(diff, dataPaths, extended, maxRoles);
  const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
  let diff = input.diff;
  let risk = assess(diff);
  if (!risk.roles.length) return false;
  const sampled = risk.incomplete || bytes(diff) > 65536 || bytes(patchRows(diff)) > 60000;
  if (sampled) {
    // Keep whole risk-bearing hunks and their original coordinates. A sample can never establish full coverage.
    const files: ParsedDiff["files"][number][] = [];
    let remaining = 58000;
    for (const file of diff.files) {
      const hunks = [];
      for (const hunk of file.hunks) {
        const part = { files: [{ ...file, hunks: [hunk] }] };
        const size = bytes(part);
        if (size > remaining) continue;
        const local = assess(part);
        if (!local.roles.length || local.incomplete) continue;
        const cost = Math.max(size, bytes(patchRows(part)));
        if (cost > remaining) continue;
        hunks.push(hunk);
        remaining -= cost;
      }
      if (hunks.length) files.push({ ...file, hunks });
    }
    // Preserve an explicit unavailable_rows assessment for a small malformed patch.
    if (files.length || bytes(diff) > 65536) {
      diff = { files };
      risk = assess(diff);
    }
  }
  if (!risk.roles.length || scrubText(JSON.stringify(diff)).matches.length) return false;
  return enqueue(queue, sealing, runId, snapshotId, { event, sample: { diff, revision: event.headSha, risk, ...(sampled ? { sampled } : {}) },
    modelDigest: modelDigest(model), promptDigest: specialistPromptDigest }, (risk.roles.length + 1) * timeoutMs);
}

export async function enqueueBlindAudit(queue: Queue, sealing: ConfigSecretSealing, model: ModelSpec,
  input: CandidateSnapshot, sampleRate: number, timeoutMs: number, modelChain?: string) {
  const { event, runId, snapshotId, diff, problems } = input;
  if (!event.headSha || !/^(?:[a-f0-9]{40}|[a-f0-9]{64}|[1-9]\d{0,15})$/iu.test(event.headSha) ||
      (event.requestOrigin?.kind === "api_request" && event.requestOrigin.dryRun) ||
      !selectBlindAudit(event.workspaceId, runId, sampleRate)) return false;
  const serialized = JSON.stringify(diff);
  if (Buffer.byteLength(serialized) > 65536 || scrubText(serialized).matches.length) return false;
  const rows = patchRows(diff);
  if (!rows.length || Buffer.byteLength(JSON.stringify({ rows })) > 65536) return false;
  const reportedRows = rows.flatMap((row, id) => problems.some(p => p.file === row.file && p.line === row.newLine) ? [id] : []);
  return enqueue(queue, sealing, runId, snapshotId, { event, sample: {
    diff, revision: event.headSha, reportedRows, sampleRate,
  }, ...(modelChain ? { modelChain } : {}), modelDigest: modelDigest(model), promptDigest: blindAuditPromptDigest }, timeoutMs);
}

export function selectCitedLines(input: CandidateSnapshot, problem: CandidateSnapshot["problems"][number]) {
  const context = new Map<string, { file: string; newLine: number; content: string }>();
  for (const ref of problem.support?.references ?? []) {
    if (ref.revision !== input.event.headSha || ref.path.includes("\\") || ref.path.split("/").some(part =>
      !part || part === "." || part === "..") || ref.end_line - ref.start_line >= 64) return [];
    const reads = input.citedReads?.filter(read => read.path === ref.path && read.first <= ref.start_line &&
      read.first + read.lines.length > ref.end_line);
    if (!reads?.length) continue;
    for (let line = ref.start_line; line <= ref.end_line; line++) {
      const content = reads[0]!.lines[line - reads[0]!.first]!;
      if (reads.some(read => read.lines[line - read.first] !== content)) return [];
      context.set(JSON.stringify([ref.path, line]), { file: ref.path, newLine: line, content });
      if (context.size > 64) return [];
    }
  }
  const rows = [...context.values()];
  return Buffer.byteLength(JSON.stringify(rows)) <= 8192 ? rows : [];
}

export async function enqueueCandidateShadow(
  queue: Queue, sealing: ConfigSecretSealing, model: ModelSpec, input: CandidateSnapshot, allowContext = false,
) {
  const { event, runId, snapshotId, diff, problems } = input;
  if (!eligible(input) || !event.headSha) return false;
  const candidate = problems.map((problem, index) => ({ problem, index }))
    .sort((a, b) => priority.indexOf(a.problem.severity) - priority.indexOf(b.problem.severity))
    .find(({ problem }) => diff.files.some(file => file.newPath === problem.file &&
      file.hunks.some(hunk => hunk.lines.some(line => line.kind === "add" && line.newLine === problem.line))));
  if (!candidate) return false;
  const context = allowContext ? selectCitedLines(input, candidate.problem) : [];
  const sample = { diff, revision: event.headSha, problems: [candidate.problem], ...(context.length ? { context } : {}) };
  if (scrubText(JSON.stringify(sample)).matches.length || scrubText(candidate.problem.message).matches.length ||
      scrubText(candidate.problem.suggestion ?? "").matches.length) return false;
  return enqueue(queue, sealing, runId, snapshotId, { event, candidate: candidate.index, sample,
    modelDigest: modelDigest(model), promptDigest: candidatePromptDigest });
}

interface Admission {
  readonly timeoutMs?: number;
  readonly maxAttempts?: number;
  readonly blindRate?: number;
  readonly ci?: TrustedReviewChecks;
  readonly allowContext?: boolean;
  readonly extended?: boolean;
  readonly maxRoles?: number;
  readonly budgetMicros: number | "unlimited";
  readonly model: ModelSpec;
  readonly llm: ChatCompletionClient;
}

export async function preparePatchShadow(kind: Kind,
  job: ReviewRouteShadowJob, sealing: ConfigSecretSealing | undefined,
  journal: ReviewModelRequestJournal,
  authorize: (event: ReviewEvent, snapshot: string, auditChain?: string) => Promise<Admission | undefined>,
) {
  const sealed = "sealed" in job.source ? job.source.sealed : undefined;
  if (!sealing || !sealing.isSealed(sealed)) return "unavailable_source" as const;
  const { workspaceId, runId, configSnapshotId, decisionId } = job;
  const raw = sealing.open(sealed, field(kind, workspaceId, runId, configSnapshotId, decisionId));
  if (contentHashOf(raw) !== decisionId) return "unavailable_source" as const;
  // Queue-specific authenticated data prevents replay between queues.
  const source = JSON.parse(raw) as CandidateSource | SpecialistSource | BlindSource;
  if ((kind === "specialist") !== ("risk" in source.sample) || (kind === "blind") !== ("reportedRows" in source.sample)) return "unavailable_source" as const;
  const expected = kind === "specialist" ? specialistPromptDigest : kind === "blind" ? blindAuditPromptDigest : candidatePromptDigest;
  if (source.event.workspaceId !== workspaceId || source.event.headSha !== source.sample.revision ||
      source.promptDigest !== expected) return "unavailable_source" as const;
  const auditChain = kind === "blind" && "modelChain" in source ? source.modelChain : undefined;
  const active = await authorize(source.event, configSnapshotId, auditChain);
  const risk = "risk" in source.sample ? source.sample.risk : undefined;
  if (risk && (risk.rules !== "host-extended-v3" && risk.rules !== "host-integrity-v2")) return "unavailable_source" as const;
  const allowsRoles = (grant: Admission) => !risk ||
    ((risk.rules === "host-integrity-v2" || grant.extended) && risk.roles.length <= (grant.maxRoles ?? DEFAULT_SPECIALIST_MAX_ROLES));
  const blind = "reportedRows" in source.sample ? source.sample : undefined;
  const allowsAudit = (grant: Admission) => !blind || (grant.budgetMicros !== "unlimited" && grant.budgetMicros > 0 &&
    grant.blindRate === blind.sampleRate && selectBlindAudit(workspaceId, runId, blind.sampleRate));
  const hasContext = "candidate" in source && !!source.sample.context?.length;
  if (hasContext && !active?.allowContext) return "disabled" as const;
  if (!active || !allowsAudit(active) || !allowsRoles(active) || modelDigest(active.model) !== source.modelDigest) return "disabled" as const;
  const bound = maxModelRequestMicros(active.model);
  if (bound === undefined && active.budgetMicros !== "unlimited") return "unpriced_model" as const;
  const policy = { maxAttempts: risk ? active.maxAttempts ?? 1 : 1, timeoutMs: active.timeoutMs ?? 1_800_000 };
  const logical = risk ? risk.roles.length * 2 : 1;
  const limit = logical * policy.maxAttempts;
  const reservationMicros = Math.max(1, bound ?? 0) * limit;
  if (!Number.isSafeInteger(reservationMicros) || (active.budgetMicros !== "unlimited" && reservationMicros > active.budgetMicros)) return "shadow_budget" as const;
  return {
    reservationMicros, budgetMicros: active.budgetMicros, maxConcurrent: 1,
    async execute(signal: AbortSignal) {
      const costs = new Map<number, number | null>();
      const attempts = new Map<number, number>();
      function costMicros() {
        let total = 0;
        for (const cost of costs.values()) {
          if (cost === null) return null;
          total += cost;
        }
        return total;
      }
      const client = (turn: number, phase: Parameters<ReviewModelRequestJournal["begin"]>[1]): ChatCompletionClient => ({
        complete: input => active.llm.complete({
          ...input,
          ...(kind !== "candidate" ? { pinnedMaxAttempts: Math.min(input.pinnedMaxAttempts ?? policy.maxAttempts, policy.maxAttempts) } : {}),
          async beginModelRequest(model) {
            const current = await authorize(source.event, configSnapshotId, auditChain);
            signal.throwIfAborted();
            input.signal?.throwIfAborted();
            const previous = attempts.get(turn) ?? 0;
            if (!current || (hasContext && !current.allowContext) || !allowsRoles(current) || !allowsAudit(current) ||
                (current.budgetMicros !== "unlimited" && (bound === undefined || current.budgetMicros < reservationMicros)) ||
                previous >= policy.maxAttempts || costs.size >= limit ||
                modelDigest(current.model) !== source.modelDigest || modelDigest(model) !== source.modelDigest) {
              throw new Error("Patch review grant changed or request limit reached.");
            }
            // Reserve synchronously before awaiting the journal, including concurrent retries.
            const physical = turn + previous * logical;
            attempts.set(turn, previous + 1);
            costs.set(physical, null);
            const record = await input.beginModelRequest!(model);
            const settle = await journal.begin(physical, phase, model);
            return async (receipt: DirectModelRequestReceipt) => {
              await settle(previous ? { ...receipt, retryOfTurn: physical - logical } : receipt);
              await record(receipt);
              if (receipt.state === "completed" && receipt.pricing === "catalog" && receipt.estimatedCostUsd !== undefined &&
                  receipt.usage?.promptTokens !== undefined && receipt.usage.completionTokens !== undefined) {
                costs.set(physical, Math.ceil(receipt.estimatedCostUsd * 1_000_000));
              }
            };
          },
        }),
      });
      if (!("candidate" in source)) {
        const started = performance.now();
        if ("reportedRows" in source.sample) {
          const assessment = await runBlindAudit(source.sample, active.model, client(1, "blind_audit"), signal, policy.timeoutMs);
          return { assessment: { ...assessment, sampleRate: source.sample.sampleRate,
            ...(auditChain ? { modelChain: auditChain } : {}),
            model: [active.model.providerId, active.model.modelId].join("/"), rows: patchRows(source.sample.diff).length,
            durationMs: Math.round(performance.now() - started), requests: costs.size }, costMicros: costMicros() };
        }
        const ci = active.ci ? await readTrustedChecks(source.event, active.ci, signal) : undefined;
        const assessment = await executeSpecialists(source.sample, active.model, client, signal, policy, ci);
        return { assessment: { ...assessment, durationMs: Math.round(performance.now() - started), requests: costs.size }, costMicros: costMicros() };
      }
      const llm = client(1, "candidate_verify");
      const report = await verifyReviewCandidates([source.sample], { llm, model: active.model }, 1, signal);
      const result = report.results[0]!;
      const receipt = result.receipts[0];
      const assessment = {
        candidate: source.candidate, promptDigest: report.promptDigest, inputDigest: result.inputDigest,
        requests: report.requests, receipt, verdict: result.verdict, reason: result.reason,
        ...("detail" in result && result.detail ? { detail: result.detail } : {}),
        ...("sources" in result ? { sources: result.sources.map(row => row.id), suggestion: result.suggestion,
          suggestionSources: result.suggestionSources.map(row => row.id) } : {}),
      };
      return { assessment, costMicros: costMicros() };
    },
  };
}

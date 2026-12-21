import { createHash } from "node:crypto";

import { REVIEW_CLASSIFICATION_INCOMPLETE_REASONS, scrubText, type ReviewClassificationIncompleteReason } from "@aicr/core";
import {
  LlmBudgetExceededError,
  type ChatCompletionInput,
  type ChatCompletionUsage,
  type LlmGatewayCallResult,
  type LlmGatewayChatClient,
  type ModelSpec,
} from "@aicr/llm";
import type { ParsedDiff, ParsedDiffFile, ParsedDiffLine } from "@aicr/vcs";
import {
  classifyStructuredOutputFailure,
  logStructuredOutputFailure,
  providerHttpStatus,
  type OutputParseStage,
} from "./structured-output-diagnostics.js";

const INPUT_BYTES = 6_400;
const MAX_FILES = 64;
const MAX_LINE_BYTES = 800;
const CLASSIFICATION_TIMEOUT_MS = 15_000;
const documents = /\.(?:md|mdx|rst|adoc)$/iu;
const riskyPath = /(?:^|[/.\-_])(?:auth|authorization|security|migrations?|pricing|billing|schemas?|permissions?|transactions?)(?:[/.\-_]|$)/iu;
const riskyChange = /\b(?:authoriz\w*|permissions?|password|rate[-_ ]?limit\w*|concurrency|lease|transaction|migration|billing|currency)\b|retr(?:y|ies)\w*\b/iu;
const operationalChange = /(?:\b(?:kubectl|terraform)\s+(?:apply|delete)|\bchmod\s+0?777|\b(?:GRANT|REVOKE)\s+\w|\bDROP\s+(?:TABLE|DATABASE))/iu;

const simpleSignals = ["comments_only", "docs_only", "literal_only"] as const;
const complexSignals = [
  "business_rule", "contract", "concurrency", "security", "state", "cross_module", "external_effect",
] as const;
type Signal = typeof simpleSignals[number] | typeof complexSignals[number] | "insufficient_context";
const signals = new Set<string>([...simpleSignals, ...complexSignals, "insufficient_context"]);

interface ClassifierLabel {
  readonly tier: "simple" | "complex" | "uncertain";
  readonly signals: readonly Signal[];
}

interface ReviewClassificationInput {
  readonly content: string;
  readonly digest: string;
  readonly incomplete: boolean;
  readonly incompleteReasons: readonly ReviewClassificationIncompleteReason[];
  readonly highRisk: boolean;
  readonly onlyDocuments: boolean;
}

export interface ReviewClassification {
  readonly tier: "simple" | "complex";
  readonly label?: ClassifierLabel;
  readonly reason: "classified" | "uncertain" | "incomplete" | "host_guard" | "malformed" | "timeout" | "classifier_unavailable" | "budget_exceeded" | "interrupted";
  readonly incompleteReasons?: readonly ReviewClassificationIncompleteReason[];
  readonly usage?: ChatCompletionUsage;
  readonly model?: { readonly providerId: string; readonly modelId: string };
  readonly costUsd?: number;
  readonly retries?: number;
  readonly fallbacks?: number;
}

interface FileEvidence {
  readonly oldPath?: string;
  readonly newPath?: string;
  readonly status: ParsedDiffFile["status"];
  readonly lines: (readonly ["add" | "delete", number | null, string])[];
}

export function* changedLines(file: ParsedDiffFile): Generator<ParsedDiffLine, boolean> {
  for (const hunk of file.hunks) {
    let oldLines = 0;
    let newLines = 0;
    for (const line of hunk.lines) {
      if (line.kind === "context" || line.kind === "delete") oldLines++;
      if (line.kind === "context" || line.kind === "add") newLines++;
      if (line.kind === "add" || line.kind === "delete") yield line;
    }
    if (oldLines !== hunk.oldLines || newLines !== hunk.newLines) return false;
  }
  return true;
}

/** Build evidence from the fixed, policy-filtered diff. Omission can only raise the tier. */
export function buildReviewClassificationInput(
  changedPaths: readonly string[],
  diff: ParsedDiff | undefined,
  limit: 3200 | 6400 = INPUT_BYTES,
): ReviewClassificationInput | undefined {
  if (changedPaths.length === 0) return undefined;

  const pendingPaths = new Set(changedPaths.slice(0, MAX_FILES));
  const files = diff?.files ?? [];
  const evidence: FileEvidence[] = [];
  const readers: { readonly path: string; readonly lines: Generator<ParsedDiffLine, boolean>; readonly sample: FileEvidence }[] = [];
  const issues = new Set<ReviewClassificationIncompleteReason>();
  if (!diff) issues.add("diff_unavailable");
  if (changedPaths.length > MAX_FILES || files.length > MAX_FILES) issues.add("file_limit");
  let highRisk = false;
  let onlyDocuments = true;
  // Reserve room for the envelope and both omission flags. Count the exact JSON encoding of each row.
  let usedBytes = Buffer.byteLength(JSON.stringify({ version: 1, fileCount: changedPaths.length,
    incomplete: false, highRisk: false, files: [] }));
  for (const file of files.slice(0, MAX_FILES)) {
    const { oldPath, newPath } = file;
    const path = newPath ?? oldPath;
    const selected = newPath !== undefined && pendingPaths.delete(newPath);
    const oldSelected = oldPath !== undefined && pendingPaths.delete(oldPath);
    if (!path || (!selected && !oldSelected)) {
      issues.add("unmatched_file");
      continue;
    }
    if ([oldPath, newPath].some((value) => value !== undefined && Buffer.byteLength(value) > MAX_LINE_BYTES)) {
      issues.add("path_limit");
      continue;
    }
    onlyDocuments &&= documents.test(path);
    const sample: FileEvidence = {
      ...(oldPath && oldPath !== newPath ? { oldPath: scrubText(oldPath).text } : {}),
      ...(newPath ? { newPath: scrubText(newPath).text } : {}),
      status: file.status,
      lines: [],
    };
    const rowBytes = Buffer.byteLength(JSON.stringify(sample)) + Number(evidence.length > 0);
    if (usedBytes + rowBytes > limit) {
      issues.add("input_budget");
      continue;
    }
    usedBytes += rowBytes;
    evidence.push(sample);
    readers.push({ path, lines: changedLines(file), sample });
    if (file.status === "renamed" || file.status === "deleted" || file.status === "copied" || riskyPath.test(path)) highRisk = true;
    if (file.hunks.length === 0 || file.rawHeaders.some((header) => /^(?:Binary files|GIT binary patch|old mode|new mode|Property changes)/u.test(header))) {
      issues.add("unsupported_diff");
    }
  }

  // Round-robin across files so a long first file cannot crowd out shorter peers.
  let activeReaders = readers;
  while (activeReaders.length) {
    activeReaders = activeReaders.filter(({ path, lines, sample }) => {
      const next = lines.next();
      if (next.done) {
        if (!next.value) issues.add("incomplete_hunk");
        return false;
      }
      const { kind, content, oldLine, newLine } = next.value;
      if (Buffer.byteLength(content) > MAX_LINE_BYTES) {
        issues.add("line_limit");
        return false;
      }
      const scrubbed = scrubText(content);
      if (scrubbed.matches.length > 0 || operationalChange.test(content) ||
          (!documents.test(path) && riskyChange.test(content))) highRisk = true;
      const side = kind === "add" ? "add" : "delete";
      const row = [side, (side === "add" ? newLine : oldLine) ?? null, scrubbed.text] as const;
      const rowBytes = Buffer.byteLength(JSON.stringify(row)) + Number(sample.lines.length > 0);
      if (usedBytes + rowBytes > limit) {
        issues.add("input_budget");
        return false;
      }
      usedBytes += rowBytes;
      sample.lines.push(row);
      return true;
    });
  }
  if (diff && pendingPaths.size > 0) issues.add("missing_file");
  if (activeReaders.length > 0) issues.add("input_budget");
  if (evidence.some(file => file.lines.length === 0)) issues.add("empty_evidence");
  const incompleteReasons = REVIEW_CLASSIFICATION_INCOMPLETE_REASONS.filter(reason => issues.has(reason));
  const incomplete = incompleteReasons.length > 0;
  const content = JSON.stringify({ version: 1, fileCount: changedPaths.length, incomplete, highRisk, files: evidence });
  return { content, digest: createHash("sha256").update(content).digest("hex"), incomplete, incompleteReasons, highRisk, onlyDocuments };
}

function parseLabelWithStage(content: string): { label?: ClassifierLabel; stage?: OutputParseStage } {
  if (Buffer.byteLength(content) > 4_096) return { stage: "size" };
  let response: unknown;
  try {
    response = JSON.parse(content);
  } catch {
    return { stage: "json" };
  }
  const label = parseReviewRoutingLabel(response);
  return label ? { label } : { stage: "schema" };
}

export function parseReviewRoutingLabel(response: unknown): ClassifierLabel | undefined {
  if (response === null || typeof response !== "object" || Array.isArray(response) ||
      Object.keys(response).length !== 2 || !("tier" in response) || !("signals" in response)) return undefined;
  const { tier, signals: tags } = response;
  if (tier !== "simple" && tier !== "complex" && tier !== "uncertain") return undefined;
  if (!Array.isArray(tags) || tags.length > 4 || new Set(tags).size !== tags.length ||
      tags.some((tag: unknown) => typeof tag !== "string" || !signals.has(tag))) return undefined;
  const simple = simpleSignals.some((signal) => tags.includes(signal));
  const complex = complexSignals.some((signal) => tags.includes(signal));
  if ((simple && complex) || (tier === "simple" && (!simple || tags.includes("insufficient_context"))) ||
      (tier === "complex" && (simple || tags.includes("insufficient_context"))) ||
      (tier === "uncertain" && (tags.length !== 1 || tags[0] !== "insufficient_context"))) return undefined;
  return { tier, signals: tags as Signal[] };
}

/** Use the host gateway so classifier usage, retry and fallback can be attributed to this stage. */
export async function classifyReviewTask(options: {
  readonly input: ReviewClassificationInput;
  readonly forceComplex?: boolean;
  readonly systemPrompt: string;
  readonly client: LlmGatewayChatClient;
  readonly model: ModelSpec;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly beginModelRequest?: NonNullable<ChatCompletionInput["beginModelRequest"]>;
}): Promise<ReviewClassification> {
  options.signal?.throwIfAborted();
  if (options.forceComplex || options.input.highRisk) return { tier: "complex", reason: "host_guard" };
  if (options.input.incomplete) return { tier: "complex", reason: "incomplete", incompleteReasons: options.input.incompleteReasons };

  const timeout = AbortSignal.timeout(options.timeoutMs ?? CLASSIFICATION_TIMEOUT_MS);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  let completion: LlmGatewayCallResult;
  let onAbort: (() => void) | undefined;
  try {
    signal.throwIfAborted();
    const pending = options.client.complete({
      model: options.model,
      messages: [
        { role: "system", content: options.systemPrompt },
        { role: "user", content: options.input.content },
      ],
      useModelRequestOverrides: false,
      ...(options.beginModelRequest ? { beginModelRequest: options.beginModelRequest } : {}),
      signal,
    });
    const aborted = new Promise<never>((_, reject) => {
      const rejectOnAbort = () => reject(signal.reason);
      onAbort = rejectOnAbort;
      signal.addEventListener("abort", rejectOnAbort, { once: true });
      if (signal.aborted) rejectOnAbort();
    });
    // The gateway's admission queue and custom clients need not observe abort themselves.
    completion = await Promise.race([pending, aborted]);
  } catch (error) {
    options.signal?.throwIfAborted();
    if (error instanceof LlmBudgetExceededError) throw error;
    const outcome = timeout.aborted ? "timeout" : "classifier_unavailable";
    const httpStatus = providerHttpStatus(error);
    logStructuredOutputFailure({
      component: "task_classifier", outcome,
      providerId: options.model.providerId, modelId: options.model.modelId,
      ...(httpStatus !== undefined ? { httpStatus } : {}),
    });
    return { tier: "complex", reason: outcome };
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
  options.signal?.throwIfAborted();
  const parsed = parseLabelWithStage(completion.content);
  const label = parsed.label;
  const reason = completion.budgetExceeded ? "budget_exceeded"
    : timeout.aborted ? "timeout"
    : !label ? "malformed"
    : label.tier === "uncertain" ? "uncertain"
    : label.tier === "simple" && label.signals.includes("docs_only") && !options.input.onlyDocuments ? "host_guard"
    : "classified";
  if (reason === "malformed") {
    const detail = classifyStructuredOutputFailure(completion, parsed.stage ?? "schema", 4_096);
    logStructuredOutputFailure({
      component: "task_classifier", outcome: "malformed", detail,
      providerId: completion.providerId, modelId: completion.modelId,
      ...(completion.finishReason ? { finishReason: completion.finishReason } : {}), reply: completion,
    });
  }
  return {
    tier: reason === "classified" && label?.tier === "simple" ? "simple" : "complex",
    reason,
    ...(label ? { label } : {}),
    model: { providerId: completion.providerId, modelId: completion.modelId },
    costUsd: completion.estimatedCostUsd,
    retries: completion.retryCount,
    fallbacks: completion.fallbackCount,
    ...(completion.usage ? { usage: completion.usage } : {}),
  };
}

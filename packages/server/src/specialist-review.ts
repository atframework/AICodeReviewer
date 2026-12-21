import { fileURLToPath } from "node:url";
import { contentHashOf, loadSystemPromptTemplateSync, renderPromptTemplate, scrubText } from "@aicr/core";
import type { ChatCompletionClient, ChatCompletionFinishReason, ChatCompletionResult, ModelSpec } from "@aicr/llm";
import type { ParsedDiff } from "@aicr/vcs";
import { z } from "zod";
import { candidatePromptDigest, patchRows, verifyReviewCandidates } from "./candidate-verification.js";
import { touchesMemorySafety } from "./memory-safety.js";
import type { assessBusinessRisk, Specialist } from "./review-business-risk.js";
import {
  classifyStructuredOutputFailure,
  logStructuredOutputFailure,
  MAX_STRUCTURED_JSON_OUTPUT_BYTES,
  providerHttpStatus,
  type InvalidOutputDetail,
  type OutputParseStage,
} from "./structured-output-diagnostics.js";
import { DuplicateJsonField, parseUniqueJson } from "./unique-json.js";
import type { readTrustedChecks } from "./trusted-review-checks.js";

const SPECIALIST_ROLES: readonly Specialist[] = [
  "access", "deployment", "concurrency", "compatibility", "configuration",
  "performance", "migration", "recovery", "memory_safety",
];
function loadSpecialistPromptFile(name: string): string {
  return loadSystemPromptTemplateSync(fileURLToPath(
    new URL(`../../../prompts/system/specialists/${name}.system.md`, import.meta.url),
  ));
}
const baseSpecialistPrompt = loadSpecialistPromptFile("base");
const focus = Object.fromEntries(
  SPECIALIST_ROLES.map(role => [role, loadSpecialistPromptFile(role)]),
) as Record<Specialist, string>;
const integrity = ["data_loss", "incompatible_schema", "partial_write", "duplicate_effect", "broken_rollback"] as const;
const memory = ["invalid_lifetime", "invalid_release", "invalid_pointer", "out_of_bounds", "uninitialized_read"] as const;
const extra = { access: "wrong_scope", deployment: "unsafe_rollout", concurrency: "race",
  compatibility: "contract_break", configuration: "wrong_default", performance: "resource_regression" } as const;
function mechanisms(role: Specialist): readonly string[] {
  if (role === "memory_safety") return memory;
  return role === "migration" || role === "recovery" ? integrity : [extra[role]];
}
function prompt(role: Specialist) {
  const allowed = mechanisms(role);
  return renderPromptTemplate(baseSpecialistPrompt, {
    FOCUS: focus[role],
    EXAMPLE_MECHANISM: allowed[0]!,
    ALLOWED_MECHANISMS: allowed.join(", "),
  });
}
const prompts = Object.fromEntries(SPECIALIST_ROLES.map(role => [role, prompt(role)]));
const repairPrompt = loadSpecialistPromptFile("repair");
export const specialistPromptDigest = contentHashOf([prompts, repairPrompt, candidatePromptDigest]);

const id = z.int().nonnegative();
const response = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("none"), checked: id }),
  z.strictObject({ state: z.literal("insufficient") }),
  z.strictObject({ state: z.literal("finding"), anchor: id, cause: id,
    mechanism: z.enum([...integrity, ...memory, ...Object.values(extra)]),
    claim: z.string().trim().min(1).max(800) }),
]);

type Rows = ReturnType<typeof patchRows>;
type Result = z.infer<typeof response>
  | { state: "invalid_output"; detail: InvalidOutputDetail }
  | { state: "request_failed" | "cancelled" | "timeout" };

async function discover(role: Specialist, rows: Rows, content: string, llm: ChatCompletionClient,
  model: ModelSpec, signal: AbortSignal, bounded: AbortSignal, attempts: { remaining: number }, repair = false): Promise<Result> {
  let received = false;
  let completed = false;
  let receiptStatus: number | undefined;
  let receiptFinishReason: ChatCompletionFinishReason | undefined;
  let reply: ChatCompletionResult | undefined;
  const invalid = (stage: OutputParseStage): Result => {
    const finishReason = reply?.finishReason ?? receiptFinishReason;
    const detail = reply
      ? classifyStructuredOutputFailure({ ...reply, ...(finishReason ? { finishReason } : {}) }, stage)
      : "invalid_reference";
    logStructuredOutputFailure({
      component: "specialist", role, outcome: "invalid_output", detail,
      providerId: reply?.providerId ?? model.providerId, modelId: reply?.modelId ?? model.modelId,
      ...(finishReason ? { finishReason } : {}), ...(receiptStatus !== undefined ? { httpStatus: receiptStatus } : {}),
      ...(reply ? { reply } : {}),
    });
    return { state: "invalid_output", detail };
  };
  try {
    bounded.throwIfAborted();
    const aborted = new Promise<never>((_, reject) => {
      bounded.addEventListener("abort", () => reject(bounded.reason), { once: true });
    });
    reply = await Promise.race([aborted, llm.complete({
      model, signal: bounded, useModelRequestOverrides: false, preferJsonObject: true,
      ...(repair ? { pinnedMaxAttempts: 1 } : {}),
      messages: [{ role: "system", content: repair ? prompts[role]! + "\n" + repairPrompt : prompts[role]! }, { role: "user", content }],
      async dispatchModelRequest() { throw new Error("Specialist requires a journaled request"); },
      async beginModelRequest() {
        attempts.remaining--;
        return async receipt => {
          completed = receipt.state === "completed";
          receiptStatus = receipt.status;
          receiptFinishReason = receipt.finishReason;
        };
      },
    })]);
    bounded.throwIfAborted();
    if (!completed) {
      logStructuredOutputFailure({
        component: "specialist", role, outcome: "request_failed",
        providerId: reply.providerId, modelId: reply.modelId,
        ...(receiptStatus !== undefined ? { httpStatus: receiptStatus } : {}), reply,
      });
      return { state: "request_failed" };
    }
    received = true;
    if (Buffer.byteLength(reply.content) > MAX_STRUCTURED_JSON_OUTPUT_BYTES) return invalid("size");
    let parsed: unknown;
    try {
      parsed = parseUniqueJson(reply.content);
    } catch (error) {
      return invalid(error instanceof DuplicateJsonField ? "duplicate" : "json");
    }
    const checked = response.safeParse(parsed);
    if (!checked.success) return invalid("schema");
    const answer = checked.data;
    if (answer.state === "none" && !["add", "delete"].includes(rows[answer.checked]?.kind ?? "")) return invalid("reference");
    if (answer.state === "finding") {
      const anchor = rows[answer.anchor];
      if (anchor?.kind !== "add" || !anchor.file || !anchor.newLine || !rows[answer.cause] ||
          !mechanisms(role).includes(answer.mechanism) || scrubText(answer.claim).matches.length) return invalid("reference");
    }
    return answer;
  } catch (error) {
    const state = signal.aborted ? "cancelled" : bounded.aborted ? "timeout" : received ? "invalid_output" : "request_failed";
    if (state === "invalid_output") return invalid("reference");
    if (state !== "cancelled") {
      const httpStatus = receiptStatus ?? providerHttpStatus(error);
      logStructuredOutputFailure({
        component: "specialist", role, outcome: state,
        providerId: model.providerId, modelId: model.modelId,
        ...(httpStatus !== undefined ? { httpStatus } : {}),
      });
    }
    return { state };
  }
}

type Evidence = { diff: ParsedDiff; revision: string; sampled?: boolean; risk: ReturnType<typeof assessBusinessRisk> };
type Phase = `specialist_${Specialist | "verify"}`;

/** Discovery shares only the immutable rows. Verification sees one claim at a time and no role votes. */
export async function executeSpecialists(source: Evidence, model: ModelSpec,
  client: (turn: number, phase: Phase) => ChatCompletionClient, signal: AbortSignal,
  policy: { timeoutMs: number; maxAttempts: number }, ci?: Awaited<ReturnType<typeof readTrustedChecks>>) {
  const { diff, revision, risk } = source;
  const rows = patchRows(diff);
  const content = JSON.stringify({ rows, checks: ci?.state === "bound" ? ci.checks : undefined });
  const base = { risk, sampled: source.sampled === true, promptDigest: specialistPromptDigest, inputDigest: contentHashOf([revision, content]), ...(ci ? { ci } : {}) };
  if (risk.incomplete || !rows.length || Buffer.byteLength(content) > 65536 || scrubText(content).matches.length) {
    return { ...base, state: "unknown", reason: "unavailable_rows", checks: [] };
  }
  const results = await Promise.all(risk.roles.map(async (role, index) => {
    const bounded = AbortSignal.any([signal, AbortSignal.timeout(policy.timeoutMs)]);
    const llm = client(index + 1, `specialist_${role}`);
    const attempts = { remaining: policy.maxAttempts };
    const first = await discover(role, rows, content, llm, model, signal, bounded, attempts);
    if (first.state !== "invalid_output" || !["invalid_json", "duplicate_key", "schema_mismatch"].includes(first.detail) ||
        attempts.remaining <= 0 || bounded.aborted) return first;
    // Same logical turn, deadline and evidence. The journal fences every physical dispatch.
    const repaired = await discover(role, rows, content, llm, model, signal, bounded, attempts, true);
    return { ...repaired, repairOf: first.detail };
  }));
  const roots = new Map<string, number>();
  const checks = [];
  const partial = new Set<string>();
  if (source.sampled) partial.add("sampled");
  if (risk.uncovered.length) partial.add("uncovered");
  if (ci?.state === "unavailable" || (ci?.state === "bound" && ci.checks.some(item => item.outcome !== "passed"))) partial.add("ci");
  for (const [index, answer] of results.entries()) {
    const role = risk.roles[index]!;
    if (role === "memory_safety" && (answer.state === "finding" || answer.state === "none")) {
      const row = rows[answer.state === "finding" ? answer.anchor : answer.checked]!;
      if (!diff.files.some(file => (file.newPath ?? file.oldPath) === row.file && touchesMemorySafety(file))) {
        partial.add("invalid_reference");
        logStructuredOutputFailure({
          component: "specialist", role, outcome: "invalid_output", detail: "invalid_reference",
          providerId: model.providerId, modelId: model.modelId,
        });
        checks.push({ role, state: "invalid_output", detail: "invalid_reference" });
        continue;
      }
    }
    if (answer.state !== "finding") {
      if (answer.state !== "none") partial.add(answer.state);
      checks.push({ role, ...answer });
      continue;
    }
    const { anchor, cause, mechanism, claim } = answer;
    const key = JSON.stringify([anchor, cause, mechanism]);
    const retained = roots.get(key);
    if (retained !== undefined) {
      checks.push({ role, state: "duplicate", retained });
      continue;
    }
    roots.set(key, index);
    const row = rows[anchor]!;
    const problem = { file: row.file!, line: row.newLine!, severity: "high" as const, category: mechanism, message: claim };
    const llm = client(risk.roles.length + roots.size, "specialist_verify");
    const verification = await verifyReviewCandidates([{ diff, revision, problems: [problem] }], { llm, model, specialistTimeoutMs: policy.timeoutMs }, policy.maxAttempts, signal);
    const result = verification.results[0]!;
    const sources = "sources" in result ? result.sources.map(row => row.id) : [];
    const missingCause = role === "memory_safety" && result.verdict === "confirmed" && !sources.includes(cause);
    if (missingCause || result.verdict === "unknown" || result.verdict === "insufficient") partial.add("verification");
    const detail = "detail" in result && result.detail ? result.detail : undefined;
    checks.push({ role, state: "finding", ...("repairOf" in answer ? { repairOf: answer.repairOf } : {}), anchor, cause, mechanism, inputDigest: result.inputDigest,
      verdict: missingCause ? "insufficient" : result.verdict, reason: missingCause ? "missing_context" : result.reason,
      ...(detail ? { detail } : {}), sources });
  }
  return { ...base, state: partial.size ? "partial" : "completed", partialReasons: [...partial], checks };
}

import { readFileSync } from "node:fs";

import { createSdkError, digestStructured, ErrorCode, type Call, type Ref } from "@aicr/plugin-sdk";
import type { KnowledgeObligation } from "@aicr/plugin-sdk/contracts/knowledge";
import type { ModelProvider } from "@aicr/plugin-sdk/contracts/model";

const SYSTEM_PROMPT = readFileSync(new URL("../templates/audit-extraction.system.md", import.meta.url), "utf8");
const COVERAGE_PROMPT = readFileSync(new URL("../templates/audit-coverage.system.md", import.meta.url), "utf8");
export const AUDIT_EXTRACTOR_VERSION = digestStructured(SYSTEM_PROMPT);
export const AUDIT_COVERAGE_VERSION = digestStructured(COVERAGE_PROMPT);
export const AUDIT_MAX_SOURCE_BYTES = 64 * 1024;

type Complete = Pick<ModelProvider, "complete">;

interface ExtractedFact {
  readonly question: string;
  readonly fact: string;
  readonly lineStart: number;
  readonly lineEnd: number;
  readonly quote: string;
}

function parseFact(value: unknown, lines: readonly string[], firstLine: number): ExtractedFact {
  if (!value || typeof value !== "object") throw createSdkError(ErrorCode.InvalidContract, "errors.audit_extraction_invalid");
  const fact = value as Partial<ExtractedFact>;
  if (typeof fact.question !== "string" || !fact.question.trim() || fact.question.length > 400 ||
    typeof fact.fact !== "string" || !fact.fact.trim() || fact.fact.length > 4_096 ||
    typeof fact.lineStart !== "number" || !Number.isSafeInteger(fact.lineStart) || fact.lineStart < firstLine ||
    typeof fact.lineEnd !== "number" || !Number.isSafeInteger(fact.lineEnd) || fact.lineEnd < fact.lineStart || fact.lineEnd >= firstLine + lines.length ||
    typeof fact.quote !== "string" || !fact.quote.trim() || fact.quote.length > 4_096 ||
    lines.slice(fact.lineStart - firstLine, fact.lineEnd - firstLine + 1).join("\n") !== fact.quote) {
    throw createSdkError(ErrorCode.InvalidContract, "errors.audit_extraction_evidence_invalid");
  }
  return fact as ExtractedFact;
}

export async function extractWikiAuditObligations(input: {
  readonly model: Complete;
  readonly modelRef: string;
  readonly source: Ref;
  readonly text: string;
}, call: Call): Promise<readonly KnowledgeObligation[]> {
  if (Buffer.byteLength(input.text) > AUDIT_MAX_SOURCE_BYTES) {
    throw createSdkError(ErrorCode.QuotaExceeded, "errors.audit_source_limit");
  }
  const lines = input.text.split(/\r?\n/u);
  const firstLine = input.source.range?.unit === "lines" ? input.source.range.start : 1;
  if (!Number.isSafeInteger(firstLine) || firstLine < 1) throw createSdkError(ErrorCode.InvalidContract, "errors.audit_source_range_invalid");
  const reply = await input.model.complete({
    purpose: "knowledge_audit_extraction", modelRef: input.modelRef, tools: [],
    messages: [
      { role: "system", content: SYSTEM_PROMPT },
      { role: "user", content: JSON.stringify({ path: input.source.path, lines: lines.map((line, index) => [index + firstLine, line]) }) },
    ],
    limits: { currency: "USD", maxTokens: 4_096 },
  }, call);
  if (reply.finishReason !== "stop" || reply.toolCalls.length || Buffer.byteLength(reply.content) > 40 * 1024) {
    throw createSdkError(ErrorCode.InvalidContract, "errors.audit_extraction_invalid");
  }
  let result: unknown;
  try {
    result = JSON.parse(reply.content);
  } catch (error) {
    throw createSdkError(ErrorCode.InvalidContract, "errors.audit_extraction_invalid", { cause: error });
  }
  const facts = result && typeof result === "object" && "facts" in result ? result.facts : undefined;
  if (!Array.isArray(facts) || facts.length > 24) throw createSdkError(ErrorCode.InvalidContract, "errors.audit_extraction_invalid");
  const checks = new Map<string, KnowledgeObligation>();
  for (const candidate of facts) {
    const { fact, question, lineStart, lineEnd, quote } = parseFact(candidate, lines, firstLine);
    const id = digestStructured([input.source.path, input.source.revision, question.trim(), lineStart, lineEnd, quote]);
    const citation: Ref = { ...input.source, id, range: { unit: "lines", start: lineStart, end: lineEnd } };
    checks.set(id, { id, question: question.trim(), expectedFact: fact.trim(), sourceRefs: [citation], relationType: "project_rule" });
  }
  return [...checks.values()];
}

export async function checkAuditCoverage(input: {
  readonly model: Complete;
  readonly modelRef: string;
  readonly obligations: readonly KnowledgeObligation[];
  readonly evidence: readonly string[];
}, call: Call): Promise<{ readonly covered: number; readonly missed: number; readonly unresolved: number;
  readonly judgments: readonly { readonly id: string; readonly state: "covered" | "missed" | "unresolved" }[] }> {
  if (!input.obligations.length) return { covered: 0, missed: 0, unresolved: 0, judgments: [] };
  const reply = await input.model.complete({
    purpose: "knowledge_audit_coverage", modelRef: input.modelRef, tools: [],
    messages: [{ role: "system", content: COVERAGE_PROMPT }, { role: "user", content: JSON.stringify({
      facts: input.obligations.map(({ id, expectedFact }) => ({ id, fact: expectedFact })),
      evidence: input.evidence.map((text, index) => ({ index, text })),
    }) }],
    limits: { currency: "USD", maxTokens: 4_096 },
  }, call);
  const invalid = (cause?: unknown) => createSdkError(ErrorCode.InvalidContract, "errors.audit_coverage_invalid", { cause });
  if (reply.finishReason !== "stop" || reply.toolCalls.length || Buffer.byteLength(reply.content) > 40 * 1024) throw invalid();
  let result: unknown;
  try { result = JSON.parse(reply.content); } catch (error) { throw invalid(error); }
  const judgments = result && typeof result === "object" && "coverage" in result ? result.coverage : undefined;
  if (!Array.isArray(judgments) || judgments.length !== input.obligations.length) throw invalid();
  const remaining = new Set(input.obligations.map(({ id }) => id));
  const stats = { covered: 0, missed: 0, unresolved: 0 };
  const verified: { id: string; state: "covered" | "missed" | "unresolved" }[] = [];
  for (const value of judgments as readonly unknown[]) {
    if (!value || typeof value !== "object") throw invalid();
    const { id, state, index, quote } = value as Record<string, unknown>;
    if (typeof id !== "string" || !remaining.delete(id)) throw invalid();
    if (state === "covered") {
      if (typeof index !== "number" || !Number.isSafeInteger(index) || typeof quote !== "string" || !quote.trim() ||
          !input.evidence[index]?.includes(quote)) throw invalid();
      stats.covered++;
    } else if (state === "missed") stats.missed++;
    else if (state === "unresolved") stats.unresolved++;
    else throw invalid();
    verified.push({ id, state });
  }
  return { ...stats, judgments: verified };
}

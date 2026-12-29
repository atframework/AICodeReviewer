import { readFileSync } from "node:fs";

import { createSdkError, digestStructured, ErrorCode, type Call, type Ref } from "@aicr/plugin-sdk";
import type { KnowledgeObligation } from "@aicr/plugin-sdk/contracts/knowledge";
import type { ModelProvider } from "@aicr/plugin-sdk/contracts/model";

import { decodeObject, structuredReply } from "./structured-reply.js";

const SYSTEM_PROMPT = readFileSync(new URL("../templates/audit-extraction.system.md", import.meta.url), "utf8");
const COVERAGE_PROMPT = readFileSync(new URL("../templates/audit-coverage.system.md", import.meta.url), "utf8");
const ANCHORED_PROMPT = readFileSync(new URL("../templates/audit-extraction-anchored.system.md", import.meta.url), "utf8");
export const ANCHORED_EXTRACTOR_VERSION = digestStructured(ANCHORED_PROMPT);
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

function parseFact(value: unknown, lines: readonly string[], firstLine: number, ids?: string[]): ExtractedFact {
  if (!value || typeof value !== "object") throw createSdkError(ErrorCode.InvalidContract, "errors.audit_extraction_invalid");
  const fact = value as Partial<Omit<ExtractedFact, "quote">> & { quote?: unknown; lineIds?: unknown };
  // A model may copy numbered source one line at a time. Preserve every
  // character (including indentation) and keep the original citation identity.
  let quote = Array.isArray(fact.quote) && fact.quote.every(line => typeof line === "string" && !/[\r\n]/u.test(line))
    ? fact.quote.join("\n") : fact.quote;
  if (typeof fact.question !== "string" || !fact.question.trim() || fact.question.length > 400 ||
    typeof fact.fact !== "string" || !fact.fact.trim() || fact.fact.length > 4_096 ||
    typeof fact.lineStart !== "number" || !Number.isSafeInteger(fact.lineStart) || fact.lineStart < firstLine ||
    typeof fact.lineEnd !== "number" || !Number.isSafeInteger(fact.lineEnd) || fact.lineEnd < fact.lineStart || fact.lineEnd >= firstLine + lines.length) {
    throw createSdkError(ErrorCode.InvalidContract, "errors.audit_extraction_evidence_invalid");
  }
  const start = fact.lineStart - firstLine;
  const end = fact.lineEnd - firstLine + 1;
  const exact = lines.slice(start, end).join("\n");
  if (fact.lineIds !== undefined) {
    if (!ids || !Array.isArray(fact.lineIds) || fact.lineIds.length !== end - start ||
        fact.lineIds.some((id, i) => id !== ids[start + i])) {
      throw createSdkError(ErrorCode.InvalidContract, "errors.audit_extraction_evidence_invalid");
    }
    if (fact.quote === undefined) quote = exact;
  }
  if (typeof quote !== "string" || !quote.trim() || exact !== quote.replace(/\r\n/gu, "\n")) {
    throw createSdkError(ErrorCode.InvalidContract, "errors.audit_extraction_evidence_invalid");
  }
  return { question: fact.question, fact: fact.fact, lineStart: fact.lineStart, lineEnd: fact.lineEnd, quote };
}

export async function extractWikiAuditObligations(input: {
  readonly model: Complete;
  readonly modelRef: string;
  readonly source: Ref;
  readonly text: string;
  readonly firstLine?: number | undefined;
  readonly anchored?: boolean;
}, call: Call): Promise<readonly KnowledgeObligation[]> {
  if (Buffer.byteLength(input.text) > AUDIT_MAX_SOURCE_BYTES) {
    throw createSdkError(ErrorCode.QuotaExceeded, "errors.audit_source_limit");
  }
  const lines = input.text.split(/\r?\n/u);
  const fragment = input.source.range?.unit === "bytes" ? input.source.range : undefined;
  const firstLine = input.source.range?.unit === "lines" ? input.source.range.start : input.firstLine ?? 1;
  if (fragment && (lines.length !== 1 || !input.firstLine || fragment.start < 0 ||
      fragment.end - fragment.start < Buffer.byteLength(input.text) || fragment.end - fragment.start > Buffer.byteLength(input.text) + 2)) {
    throw createSdkError(ErrorCode.InvalidContract, "errors.audit_source_range_invalid");
  }
  if (!Number.isSafeInteger(firstLine) || firstLine < 1 || (input.source.range?.unit === "lines" &&
      input.source.range.end !== firstLine + lines.length - 1)) throw createSdkError(ErrorCode.InvalidContract, "errors.audit_source_range_invalid");
  // Bind every line to this exact source slice, including blank lines. Keep
  // the original prompt for existing receipts and exceptionally dense inputs.
  const pin = input.anchored && lines.length <= 1024
    ? digestStructured([input.source.path, input.source.revision, input.source.range, firstLine, input.text]) : undefined;
  const ids = pin ? lines.map((_, i) => digestStructured([pin, i]).slice(0, 12)) : undefined;
  return structuredReply(input.model, {
    purpose: "knowledge_audit_extraction", modelRef: input.modelRef, tools: [],
    messages: [
      { role: "system", content: ids ? ANCHORED_PROMPT : SYSTEM_PROMPT },
      { role: "user", content: JSON.stringify({ path: input.source.path, ...(fragment ? { lineFragment: fragment } : {}), lines: lines.map((line, index) => [index + firstLine, line, ...(ids ? [ids[index]] : [])]) }) },
    ],
    limits: { currency: "USD" },
  }, call, ids ? '{"facts":[{"question":"...","fact":"...","lineStart":1,"lineEnd":1,"lineIds":["..."]}]}' :
    "{\"facts\":[{\"question\":\"...\",\"fact\":\"...\",\"lineStart\":1,\"lineEnd\":1,\"quote\":\"...\"}]}", (reply) => {
    if (reply.finishReason !== "stop" || reply.toolCalls.length) {
      throw createSdkError(ErrorCode.InvalidContract, reply.finishReason === "length" ?
        "errors.audit_extraction_truncated" : "errors.audit_extraction_invalid");
    }
    const result = decodeObject(reply.content, "errors.audit_extraction_invalid");
    const facts = result && typeof result === "object" && "facts" in result ? result.facts : undefined;
    if (!Array.isArray(facts)) throw createSdkError(ErrorCode.InvalidContract, "errors.audit_extraction_invalid");
    const checks = new Map<string, KnowledgeObligation>();
    for (const candidate of facts) {
      if (candidate && ((candidate.path !== undefined && candidate.path !== input.source.path) ||
          (candidate.revision !== undefined && candidate.revision !== input.source.revision))) {
        throw createSdkError(ErrorCode.InvalidContract, "errors.audit_extraction_evidence_invalid");
      }
      const { fact, question, lineStart, lineEnd, quote } = parseFact(candidate, lines, firstLine, ids);
      const id = digestStructured([input.source.path, input.source.revision, question.trim(), lineStart, lineEnd, ...(fragment ? [fragment] : []), quote.replace(/\r\n/gu, "\n")]);
      const prior = checks.get(id);
      if (prior && prior.expectedFact !== fact.trim()) {
        throw createSdkError(ErrorCode.InvalidContract, "errors.audit_extraction_evidence_invalid");
      }
      const citation: Ref = { ...input.source, id, range: fragment ?? { unit: "lines", start: lineStart, end: lineEnd } };
      checks.set(id, { id, question: question.trim(), expectedFact: fact.trim(), sourceRefs: [citation], relationType: "project_rule" });
    }
    return [...checks.values()];
  });
}

export async function checkAuditCoverage(input: {
  readonly model: Complete;
  readonly modelRef: string;
  readonly obligations: readonly KnowledgeObligation[];
  readonly evidence: readonly string[];
}, call: Call): Promise<{ readonly covered: number; readonly missed: number; readonly unresolved: number;
  readonly judgments: readonly { readonly id: string; readonly state: "covered" | "missed" | "unresolved" }[] }> {
  if (!input.obligations.length) return { covered: 0, missed: 0, unresolved: 0, judgments: [] };
  return structuredReply(input.model, {
    purpose: "knowledge_audit_coverage", modelRef: input.modelRef, tools: [],
    messages: [{ role: "system", content: COVERAGE_PROMPT }, { role: "user", content: JSON.stringify({
      facts: input.obligations.map(({ id, expectedFact }) => ({ id, fact: expectedFact })),
      evidence: input.evidence.map((text, index) => ({ index, text })),
    }) }],
    limits: { currency: "USD" },
  }, call, JSON.stringify({ coverage: input.obligations.map(({ id }) => ({ id, state: "unresolved" })) }), (reply) => {
    const invalid = (cause?: unknown) => createSdkError(ErrorCode.InvalidContract, "errors.audit_coverage_invalid", { cause });
    if (reply.finishReason !== "stop" || reply.toolCalls.length) throw invalid();
    const result = decodeObject(reply.content, "errors.audit_coverage_invalid");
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
  });
}

import { fileURLToPath } from "node:url";

import { isPlainObject, loadSystemPromptTemplate, scrubText } from "@aicr/core";
import type { ParsedDiff } from "@aicr/vcs";

import { parseReviewRoutingLabel } from "./review-task-classifier.js";

export const ROUTING_ASSESSMENT_VERSION = 1;

let assessmentInstruction: Promise<string> | undefined;
export function loadReviewRouteAssessmentInstruction(): Promise<string> {
  assessmentInstruction ??= loadSystemPromptTemplate(fileURLToPath(
    new URL("../../../prompts/system/review-route-assessment.system.md", import.meta.url),
  ));
  return assessmentInstruction;
}

interface EvidenceRef {
  readonly path: string;
  readonly side: "base" | "head";
  readonly line: number;
}

export const ROUTING_ASSESSMENT_INPUT_SCHEMA = {
  description: "Include the task's internal routing assessment in the final call, including for lgtm. Use the uncertain form when evidence is insufficient.",
  anyOf: [
    {
      type: "object",
      additionalProperties: false,
      required: ["required_tier", "signals", "evidence_refs", "visibility"],
      properties: {
        required_tier: { type: "string", enum: ["simple", "complex", "uncertain"] },
        signals: {
          type: "array", minItems: 1, maxItems: 4, uniqueItems: true,
          items: { type: "string", enum: ["comments_only", "docs_only", "literal_only", "business_rule", "contract", "concurrency",
            "security", "state", "cross_module", "external_effect", "insufficient_context"] },
        },
        evidence_refs: {
          type: "array", maxItems: 3,
          items: {
            type: "object", additionalProperties: false, required: ["path", "side", "line"],
            properties: {
              path: { type: "string", minLength: 1 },
              side: { type: "string", enum: ["base", "head"] },
              line: { type: "integer", minimum: 1 },
            },
          },
        },
        visibility: { type: "string", enum: ["at_dispatch", "after_execution", "insufficient"] },
      },
    },
    // Keep legacy encoded responses and invalid labels on the host validation path.
    { type: "string", maxLength: 8_192 },
    {},
  ],
} as const;

export type RoutingAssessment =
  | { readonly state: "unknown"; readonly reason: "missing" | "invalid" | "unverified_evidence" | "uncertain" | "unsupported_runtime" }
  | { readonly state: "decisive"; readonly requiredTier: "simple" | "complex"; readonly signals: readonly string[];
      readonly evidenceRefs: readonly EvidenceRef[]; readonly visibility: "at_dispatch" | "after_execution" };

function safeEvidencePath(path: unknown): path is string {
  return typeof path === "string" && path.length > 0 && Buffer.byteLength(path) <= 1_024 &&
    !/[\\:]/u.test(path) && !Array.from(path).some(character => character.charCodeAt(0) < 32) &&
    path.split("/").every(segment => segment !== "" && segment !== "." && segment !== "..") &&
    scrubText(path).matches.length === 0;
}

function evidenceKey(path: string, side: EvidenceRef["side"], line: number) {
  return `${side}\0${path}\0${line}`;
}

function readRef(value: unknown): EvidenceRef | undefined {
  if (!isPlainObject(value) || Object.keys(value).length !== 3 || !safeEvidencePath(value.path) ||
    (value.side !== "base" && value.side !== "head") || typeof value.line !== "number" ||
    !Number.isSafeInteger(value.line) || value.line < 1) return undefined;
  return { path: value.path, side: value.side, line: value.line };
}

/** Check each citation against the fixed net patch. No extra VCS calls are made to validate labels. */
export function createRoutingAssessmentEvidence(diff: ParsedDiff | undefined, initiallyVisible: ReadonlySet<string>) {
  const diffRefs = new Set<string>();
  for (const file of diff?.files ?? []) {
    for (const hunk of file.hunks) {
      for (const line of hunk.lines) {
        if (line.kind === "add" && file.newPath && line.newLine) diffRefs.add(evidenceKey(file.newPath, "head", line.newLine));
        if (line.kind === "delete" && file.oldPath && line.oldLine) diffRefs.add(evidenceKey(file.oldPath, "base", line.oldLine));
      }
    }
  }
  return (value: unknown): RoutingAssessment => {
    if (value === undefined) return { state: "unknown", reason: "missing" };
    if (typeof value === "string" && Buffer.byteLength(value) <= 8192) {
      try { value = JSON.parse(value) as unknown; }
      catch { return { state: "unknown", reason: "invalid" }; }
    }
    if (!isPlainObject(value) || Object.keys(value).length !== 4 || !Array.isArray(value.evidence_refs) ||
      value.evidence_refs.length > 3 || (value.visibility !== "at_dispatch" && value.visibility !== "after_execution" && value.visibility !== "insufficient")) {
      return { state: "unknown", reason: "invalid" };
    }
    const label = parseReviewRoutingLabel({ tier: value.required_tier, signals: value.signals });
    if (label?.tier === "uncertain" && value.evidence_refs.length === 0 && value.visibility === "insufficient") {
      return { state: "unknown", reason: "uncertain" };
    }
    if (!label || label.tier === "uncertain" || !label.signals.length || !value.evidence_refs.length || value.visibility === "insufficient") {
      return { state: "unknown", reason: "invalid" };
    }
    const evidenceRefs: EvidenceRef[] = [];
    const used = new Set<string>();
    let visibility: "at_dispatch" | "after_execution" = value.visibility;
    for (const item of value.evidence_refs) {
      const ref = readRef(item);
      if (!ref) return { state: "unknown", reason: "invalid" };
      const key = evidenceKey(ref.path, ref.side, ref.line);
      if (used.has(key)) return { state: "unknown", reason: "invalid" };
      used.add(key);
      if (!diffRefs.has(key)) {
        return { state: "unknown", reason: "unverified_evidence" };
      }
      if (!initiallyVisible.has(key)) visibility = "after_execution";
      evidenceRefs.push(ref);
    }
    return { state: "decisive", requiredTier: label.tier, signals: label.signals, evidenceRefs, visibility };
  };
}

export function classifierAssessmentEvidence(content: string): ReadonlySet<string> {
  // Generated by the bounded classifier input builder, not a model response.
  const { files } = JSON.parse(content) as { files: { oldPath?: string; newPath?: string;
    lines: ["add" | "delete", number | null, string][] }[] };
  const refs = new Set<string>();
  for (const file of files) {
    for (const [kind, line] of file.lines) {
      const path = kind === "add" ? file.newPath : file.oldPath ?? file.newPath;
      if (path && line) refs.add(evidenceKey(path, kind === "add" ? "head" : "base", line));
    }
  }
  return refs;
}


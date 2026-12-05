import { isPlainObject, scrubText } from "@aicr/core";
import type { ParsedDiff } from "@aicr/vcs";

import { parseReviewRoutingLabel } from "./review-task-classifier.js";

export const ROUTING_ASSESSMENT_VERSION = 1;

export const ROUTING_ASSESSMENT_INSTRUCTION = [
  "In the final publish_summary or skip call, optionally include internal routing_assessment metadata. Keep it out of the review text.",
  'Pass routing_assessment as a JSON object with exactly four keys. The shape is {"required_tier":"simple","signals":["docs_only"],"evidence_refs":[{"path":"example.md","side":"head","line":1}],"visibility":"at_dispatch"}. Replace the example values with evidence from the net patch.',
  "The minimum tier needed for reliable verification is simple for comments_only, docs_only, or literal_only and complex for business_rule, contract, concurrency, security, state, cross_module, or external_effect.",
  "Use one to three evidence_refs with {path, side, line}. Cite exact repository-relative paths and positive line numbers from the net patch. Side is base for removed lines or head for added lines.",
  "Use visibility at_dispatch for patch evidence. If you could only determine the tier after further investigation, use after_execution. If evidence is insufficient, use required_tier uncertain, signals [\"insufficient_context\"], evidence_refs [], visibility insufficient.",
  "Assess the verification work required even when there are no findings. Elapsed time and confidence do not establish complexity. Continue the ordinary review if you cannot assess it.",
].join(" ");

interface EvidenceRef {
  readonly path: string;
  readonly side: "base" | "head";
  readonly line: number;
}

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
      const path = kind === "add" ? file.newPath : file.oldPath;
      if (path && line) refs.add(evidenceKey(path, kind === "add" ? "head" : "base", line));
    }
  }
  return refs;
}


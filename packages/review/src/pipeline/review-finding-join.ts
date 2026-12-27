import { createSdkError, digestStructured, ErrorCode, type Call } from "@aicr/plugin-sdk";
import type { Joiner, SpecialistReport } from "@aicr/plugin-sdk/contracts/routing";

import type { ReviewFindingRecord, ReviewReportRecord } from "./review-pipeline.js";

const symptom = ({ file, line, title }: ReviewFindingRecord) => [file, line, title.trim().toLowerCase()];
export const findingKey = (finding: ReviewFindingRecord) => digestStructured(symptom(finding));
export const stagedFindingKey = (finding: ReviewFindingRecord) => finding.cause
  ? digestStructured([...symptom(finding), finding.cause.file, finding.cause.line, finding.cause.mechanism]) : findingKey(finding);
export const groupedFindingKey = (revision: string, finding: ReviewFindingRecord) => finding.cause
  ? digestStructured([revision, finding.cause.file, finding.cause.line, finding.cause.mechanism]) : findingKey(finding);

// Existing issue and feedback receipts use the literal location and title.
// Extend that ID only for collisions in a newly reviewed set. Persist the
// aligned IDs so later deliveries and reindexing never reinterpret old reports.
export function findingFingerprint({ file, line, title }: Pick<ReviewFindingRecord, "file" | "line" | "title">): string {
  return digestStructured({ file, line, title }).slice(0, 16);
}

export function managedFindingFingerprint(finding: ReviewFindingRecord, id = findingFingerprint(finding)) {
  const { cause } = finding;
  return cause ? digestStructured([id, cause.file, cause.line, cause.mechanism]).slice(0, 16) : id;
}

export function distinctFindingIds(findings: readonly ReviewFindingRecord[]) {
  const ids = findings.map(findingFingerprint);
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const id of ids) {
    if (seen.has(id)) duplicates.add(id);
    seen.add(id);
  }
  if (!duplicates.size) return undefined;
  return ids.map((id, i) => duplicates.has(id) ? managedFindingFingerprint(findings[i]!, id) : id);
}

export function reportFindingId(report: Pick<ReviewReportRecord, "findings" | "findingIds">, index: number) {
  return report.findingIds?.[index] ?? findingFingerprint(report.findings[index]!);
}

export function sourceFindingId(
  ids: ReadonlyMap<string, string>, finding: ReviewFindingRecord, changedFiles: ReadonlySet<string>,
) {
  // Main-only reports keep the original cause. Only the join step strips
  // causes outside the diff, so first match the exact published finding.
  return ids.get(stagedFindingKey(finding)) ??
    (finding.cause && !changedFiles.has(finding.cause.file) ? ids.get(findingKey(finding)) : undefined);
}

export function mergeStagedFindings(restored: readonly ReviewFindingRecord[], staged: readonly ReviewFindingRecord[]) {
  const findings = new Map<string, ReviewFindingRecord>();
  for (const finding of [...restored, ...staged]) findings.set(stagedFindingKey(finding), finding);
  return [...findings.values()];
}

export async function groupReviewFindings(input: {
  readonly joiner: Pick<Joiner, "group">;
  readonly sources: readonly { readonly nodeId: string; readonly roleId: string; readonly findings: readonly ReviewFindingRecord[] }[];
  readonly revision: string;
  readonly changedFiles: ReadonlySet<string>;
}, call: Call) {
  const originals = new Map<string, { readonly nodeId: string; readonly finding: ReviewFindingRecord; readonly key: string }>();
  const reports: SpecialistReport[] = input.sources.map(({ nodeId, roleId, findings }) => ({
    roleId, state: "completed", counterEvidence: [], uncoveredScopes: [],
    findings: findings.map(({ cause, ...finding }, index) => {
      const id = `${nodeId}/${index}`;
      const anchored = cause && input.changedFiles.has(cause.file) ? cause : undefined;
      const kept = anchored ? { ...finding, cause: anchored } : finding;
      const key = groupedFindingKey(input.revision, kept);
      originals.set(id, { nodeId, finding: kept, key });
      return {
        id, roleId, file: finding.file, line: finding.line, severity: finding.severity,
        mechanism: anchored?.mechanism ?? "", claim: finding.description, evidenceRefs: [], rootCauseKey: key,
      };
    }),
  }));
  const groups = await input.joiner.group(reports, call);
  const pending = new Set(originals.keys());
  const acceptedKeys = new Set<string>();
  const findings: ReviewFindingRecord[] = [];
  const provenance = groups.map(({ rootCauseKey, findings: members }) => {
    if (acceptedKeys.has(rootCauseKey)) throw createSdkError(ErrorCode.InvalidContract, "errors.review_joiner_result_invalid");
    acceptedKeys.add(rootCauseKey);
    const items = members.map(({ id }) => {
      const source = originals.get(id);
      if (!source || source.key !== rootCauseKey || !pending.delete(id)) {
        throw createSdkError(ErrorCode.InvalidContract, "errors.review_joiner_result_invalid");
      }
      return source;
    });
    if (!items.length) throw createSdkError(ErrorCode.InvalidContract, "errors.review_joiner_result_invalid");
    // The verifier sees one claim. Keep each node's location in the audit trail.
    findings.push(items[0]!.finding);
    return { key: rootCauseKey, locations: items.map(({ nodeId, finding }) => ({ nodeId, file: finding.file, line: finding.line })) };
  });
  if (pending.size) throw createSdkError(ErrorCode.InvalidContract, "errors.review_joiner_result_invalid");
  return { findings, provenance };
}

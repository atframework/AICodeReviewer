import { createSdkError, digestStructured, ErrorCode, type Call } from "@aicr/plugin-sdk";
import type { Joiner, SpecialistReport } from "@aicr/plugin-sdk/contracts/routing";

import type { ReviewFindingRecord } from "./review-pipeline.js";

export const findingKey = ({ file, line, title }: ReviewFindingRecord) => digestStructured([file, line, title.trim().toLowerCase()]);
export const groupedFindingKey = (revision: string, finding: ReviewFindingRecord) => finding.cause
  ? digestStructured([revision, finding.cause.file, finding.cause.line, finding.cause.mechanism]) : findingKey(finding);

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

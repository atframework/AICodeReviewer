import type { publicationKinds, ReviewFeedbackStore } from "@aicr/store";
import { compareFindings } from "./finding-continuity.js";

type Report = Awaited<ReturnType<ReviewFeedbackStore["qualityReports"]>>["reports"][number];
type Kind = typeof publicationKinds[number];
export type Publication = { kind: Kind | null; stale: boolean };

/** A shortcut to the last comparable report, never a publication verdict. */
export function priorCandidates(reports: Report[], report: Report) {
  const candidates = new Map<string, { previous: string; kind: string }>();
  const current = report.snapshot;
  if (!current) return candidates;
  const eligible = reports.filter(other => other.scope === report.scope && other.at < report.at &&
    other.snapshot?.baseline === current.baseline && other.snapshot.head !== current.head);
  const prior = eligible[0];
  if (!prior?.snapshot || prior.at === eligible[1]?.at) return candidates;
  const comparison = compareFindings(prior.snapshot, current);
  for (const pair of comparison?.matches ?? []) candidates.set(pair.current, { previous: pair.previous, kind: pair.kind });
  for (const pair of comparison?.rewrites ?? []) candidates.set(pair.current, { previous: pair.previous, kind: "rewrite" });
  return candidates;
}

export function reportRounds(reports: Report[]) {
  const heads = new Set<string>();
  let missing = 0;
  for (const report of reports) {
    if (report.snapshot) heads.add(report.scope + report.snapshot.head);
    else missing++;
  }
  return { reports: reports.length, distinctHeads: heads.size, missing, repeatedHeadReports: reports.length - missing - heads.size };
}

export function publicationStats(rows: { publication: Publication }[]) {
  const counts = { new: 0, duplicate: 0, recurrence: 0, retained: 0, mirror: 0 };
  let stale = 0;
  let classified = 0;
  for (const { publication } of rows) {
    if (publication.stale) stale++;
    else if (publication.kind && publication.kind !== "withdraw") {
      counts[publication.kind]++;
      classified++;
    }
  }
  const announced = counts.new + counts.duplicate + counts.recurrence;
  return { ...counts, stale, classified, pending: rows.length - classified, announced,
    coverage: rows.length ? classified / rows.length : null,
    duplicateRate: announced ? counts.duplicate / announced : null };
}

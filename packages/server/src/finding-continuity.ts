import { contentHashOf, type ReviewEvent } from "@aicr/core";
import type { ReviewProblem } from "@aicr/outputs";
import type { FindingOccurrence, FindingSnapshot, ReviewFeedbackStore } from "@aicr/store";
import type { ParsedDiff, ParsedDiffFile } from "@aicr/vcs";

type Point = { readonly anchor: string; readonly hunk: number; readonly copies: Map<string, number> };
type Report = NonNullable<Awaited<ReturnType<ReviewFeedbackStore["occurrences"]>>>;

// Context has a base line. New code has a gap after a base line, including gap zero.
// Count identical additions in that gap even when only one copy was reported.
function indexFile(file: ParsedDiffFile) {
  if (!file.newPath || file.status === "copied" || file.status === "deleted" ||
      (!file.oldPath && file.status !== "added")) return;
  const basePath = file.status === "added" ? ["added", file.newPath] : ["base", file.oldPath];
  const points = new Map<number, Point>();
  const copies = new Map<string, number>();
  let priorOld = 0;
  let priorNew = 0;
  for (const [index, hunk] of file.hunks.entries()) {
    let old = hunk.oldStart - Number(hunk.oldLines > 0);
    let current = hunk.newStart - Number(hunk.newLines > 0);
    if (old < priorOld || current < priorNew || current - priorNew !== old - priorOld) return;
    const endOld = old + hunk.oldLines;
    const endNew = current + hunk.newLines;
    for (const row of hunk.lines) {
      if (row.kind === "no_newline") continue;
      if (row.kind !== "add" && row.oldLine !== ++old) return;
      if (row.kind === "delete") continue;
      if (row.newLine !== ++current) return;
      const anchor = contentHashOf([basePath, row.kind, old, row.content]);
      copies.set(anchor, (copies.get(anchor) ?? 0) + 1);
      points.set(current, { anchor, hunk: index, copies });
    }
    if (old !== endOld || current !== endNew) return;
    priorOld = old;
    priorNew = current;
  }
  return points;
}

export function snapshotFindings(event: ReviewEvent, channel: string, diff: ParsedDiff,
  problems: readonly ReviewProblem[]): FindingSnapshot | undefined {
  if (!event.sourceRepoRef || event.sourceRepoRef !== event.repoRef || !event.baseSha || !event.headSha ||
      ![event.baseSha, event.headSha].every(value => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/iu.test(value)) ||
      event.headSha.length !== event.baseSha.length || problems.length > 256 || diff.files.length > 1024) return;
  const wanted = new Set(problems.map(problem => problem.file));
  const files = new Map<string, ReturnType<typeof indexFile>>();
  let remaining = 1024 * 1024;
  for (const file of diff.files) {
    if (!file.newPath || !wanted.has(file.newPath)) continue;
    remaining -= Buffer.byteLength(JSON.stringify(file));
    if (remaining < 0) return;
    files.set(file.newPath, files.has(file.newPath) ? undefined : indexFile(file));
  }
  const rows = problems.map((problem): FindingOccurrence | null => {
    const points = files.get(problem.file);
    const first = problem.line;
    const last = problem.endLine ?? first;
    if (!points || !Number.isSafeInteger(first) || !Number.isSafeInteger(last) ||
        first < 1 || last < first || last - first >= 64) return null;
    const evidence = [];
    let repeated = false;
    for (let line = first; line <= last; line++) {
      const point = points.get(line);
      if (!point || point.hunk !== points.get(first)?.hunk) return null;
      evidence.push(point.anchor);
      if (point.copies.get(point.anchor)! > 1) repeated = true;
    }
    return { path: contentHashOf(problem.file), first, last, repeated,
      evidence: contentHashOf([problem.category, evidence]),
      anchor: contentHashOf([problem.category, problem.message, evidence]) };
  });
  return { baseline: contentHashOf(["finding-v1", event.sourceRepoRef, channel, event.baseSha]),
    head: contentHashOf(event.headSha), rows };
}

interface Candidate {
  reference: string;
  findingId: string;
  point: FindingOccurrence;
}

function candidates(report: Report) {
  const available: Candidate[] = [];
  const unavailable: string[] = [];
  const anchors = new Map<string, Candidate[]>();
  const uniqueEvidence = new Map<string, Candidate | null>();
  for (const [index, entry] of report.entries.entries()) {
    const point = report.rows[index];
    if (!point) unavailable.push(entry.reference);
    else {
      const item = { reference: entry.reference, findingId: entry.findingId, point };
      available.push(item);
      if (!anchors.has(point.anchor)) anchors.set(point.anchor, []);
      anchors.get(point.anchor)!.push(item);
      if (point.evidence) uniqueEvidence.set(point.evidence, uniqueEvidence.has(point.evidence) ? null : item);
    }
  }
  return { available, unavailable, anchors, uniqueEvidence };
}

/** Shadow comparison of two explicitly selected, confirmed versions in the same authorized scope. */
export function compareFindings(previous: Report, current: Report) {
  if (previous.version === current.version || previous.baseline !== current.baseline) return;
  const sameHead = previous.head === current.head;
  const before = candidates(previous);
  const after = candidates(current);
  const matches: { previous: string; current: string; kind: "exact" | "moved" | "renamed" }[] = [];
  const ambiguous: { previous: string[]; current: string[] }[] = [];
  const unmatched = { previous: [] as string[], current: [] as string[] };
  const ref = (item: Candidate) => item.reference;
  const keys = new Set([...before.anchors.keys(), ...after.anchors.keys()]);
  for (const anchor of keys) {
    const left = before.anchors.get(anchor) ?? [];
    const right = after.anchors.get(anchor) ?? [];
    if (!left.length || !right.length) {
      unmatched.previous.push(...left.map(ref));
      unmatched.current.push(...right.map(ref));
      continue;
    }
    if (left.length !== 1 || right.length !== 1 || left[0]!.point.repeated || right[0]!.point.repeated) {
      ambiguous.push({ previous: left.map(ref), current: right.map(ref) });
      continue;
    }
    const a = left[0]!;
    const b = right[0]!;
    const pair = { previous: a.reference, current: b.reference };
    if (a.findingId === b.findingId) matches.push({ ...pair, kind: "exact" });
    else if (!sameHead && a.point.path !== b.point.path) matches.push({ ...pair, kind: "renamed" });
    else if (!sameHead && a.point.first !== b.point.first) matches.push({ ...pair, kind: "moved" });
    else ambiguous.push({ previous: [a.reference], current: [b.reference] });
  }
  // Identical evidence may support different claims. Leave these in unmatched until explicitly reviewed.
  const unmatchedBefore = new Set(unmatched.previous);
  const unmatchedAfter = new Set(unmatched.current);
  const rewrites = before.available.flatMap(item => {
    const key = item.point.evidence;
    if (!key || item.point.repeated || !unmatchedBefore.has(item.reference) || before.uniqueEvidence.get(key) !== item) return [];
    const right = after.uniqueEvidence.get(key);
    if (!right || right.point.repeated || !unmatchedAfter.has(right.reference)) return [];
    return [{ previous: item.reference, current: right.reference }];
  });
  return { previousVersion: previous.version, currentVersion: current.version, sameHead, matches, ambiguous, unmatched, rewrites,
    unavailable: { previous: before.unavailable, current: after.unavailable } };
}

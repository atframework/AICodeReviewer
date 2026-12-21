import type { SearchObservation } from "@aicr/store";

export type BypassReason = Extract<SearchObservation, { kind: "bypass_reason" }>["outcome"];
type EvidenceOutcome = Extract<SearchObservation, { kind: "evidence" }>["outcome"];

export function createSearchDelivery() {
  const totals = { measured: 0, bytes: 0, tokens: 0, retries: 0, recovered: 0, firstMatched: 0, firstKnown: 0,
    rowLimits: 0, byteLimits: 0, reads: 0, cited: 0, tracked: 0 };
  const reasons = new Map<string, number>();
  const intents = new Map<string, number>();
  const retriesByOutcome = new Map<string, number>();
  let firstErrors = 0;
  const bypass = { p4: 0, svn: 0, dry_run: 0, unavailable: 0, disabled: 0, cancelled: 0 };
  return {
    query(outcome: string, measured: number, bytes: number, tokens: number, retries: number, rows: number, limits: number) {
      totals.measured += measured;
      totals.bytes += bytes;
      totals.tokens += tokens;
      totals.retries += retries;
      totals.rowLimits += rows;
      totals.byteLimits += limits;
      // Legacy retries follow an empty result. Subtract explicitly recorded regex errors in stats().
      totals.firstKnown += outcome === "matched" || outcome === "empty" ? measured : retries;
      if (outcome === "matched") {
        totals.firstMatched += measured - retries;
        totals.recovered += retries;
      }
    },
    diagnostic(intent: string, first: string, reason: string | undefined, retry: string | undefined,
      outcome: string, fallbackReason: string | undefined, count = 1) {
      const add = (map: Map<string, number>, key: string) => map.set(key, (map.get(key) ?? 0) + count);
      if (reason) add(reasons, reason);
      if (fallbackReason) add(reasons, fallbackReason);
      if (retry) {
        add(retriesByOutcome, first + " → " + outcome);
        if (first === "error") firstErrors += count;
      }
      add(intents, intent + " · " + outcome);
    },
    evidence(outcome: string, count = 1) {
      if (!["read", "cited", "unused"].includes(outcome)) return;
      totals.tracked += count;
      if (outcome !== "unused") totals.reads += count;
      if (outcome === "cited") totals.cited += count;
    },
    bypass(reason: string, count = 1) {
      if (Object.hasOwn(bypass, reason)) bypass[reason as BypassReason] += count;
    },
    stats: () => ({ ...totals, bypass: { ...bypass }, firstKnown: Math.max(0, totals.firstKnown - firstErrors),
      reasons: Object.fromEntries(reasons), intents: Object.fromEntries(intents), retriesByOutcome: Object.fromEntries(retriesByOutcome) }),
  };
}

// Only host-observed coordinates survive until the final pass. No paths enter storage.
export function createSearchEvidence(report: (outcome: EvidenceOutcome) => void) {
  const queries: { file: string; line: number; read: boolean; cited: boolean }[][] = [];
  let remaining = 4096;
  return {
    matched(text: string) {
      if (queries.length >= 256 || !remaining) return;
      let file = "";
      const hits: typeof queries[number] = [];
      for (const row of text.split("\n")) {
        const match = /^([^:\r\n]*):([1-9]\d*):/u.exec(row);
        if (!match) { file = ""; continue; }
        if (match[1]) file = match[1].replace(/^\.\//u, "");
        if (!file) continue;
        if (hits.length >= remaining) return;
        hits.push({ file, line: Number(match[2]), read: false, cited: false });
      }
      if (hits.length) queries.push(hits);
      remaining -= hits.length;
    },
    mark(path: string, first: number, last: number, citation = false) {
      for (const hits of queries) for (const hit of hits) {
        if (hit.file !== path || hit.line < first || hit.line > last) continue;
        if (citation) hit.cited = hit.read;
        else hit.read = true;
      }
    },
    finish() {
      for (const hits of queries.splice(0)) {
        try { report(hits.some(h => h.cited) ? "cited" : hits.some(h => h.read) ? "read" : "unused"); }
        catch { /* Telemetry must never prevent publication. */ }
      }
    },
  };
}

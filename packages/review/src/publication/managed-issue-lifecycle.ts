import { createHash } from "node:crypto";

import { findingFingerprint, managedFindingFingerprint } from "../pipeline/review-finding-join.js";
import type { ReviewFindingRecord } from "../pipeline/review-pipeline.js";

export type ManagedFindingState = "open" | "resolved" | "reopened";

export interface ManagedFindingInput {
  readonly fingerprint: string;
  readonly file: string;
  readonly line: number;
  readonly severity: string;
  readonly title: string;
}

export interface ManagedFindingLedgerEntry {
  readonly fingerprint: string;
  readonly pendingLegacyKey?: true;
  readonly state: ManagedFindingState;
  readonly firstSeenRevision: string;
  readonly lastSeenRevision: string;
  readonly resolvedAtRevision?: string;
  readonly reopenedCount: number;
  readonly file: string;
  readonly line: number;
  readonly severity: string;
  readonly title: string;
}

export interface ManagedIssueReconciliation {
  readonly entries: readonly ManagedFindingLedgerEntry[];
  readonly opened: readonly string[];
  readonly resolved: readonly string[];
  readonly reopened: readonly string[];
  readonly persistentOpen: readonly string[];
  readonly allResolved: boolean;
  readonly marker: string;
}

export function formatPublicationMarker(publicationId: string): string {
  return `<!-- aicr:publication=${publicationId} -->`;
}

// Public report IDs disambiguate collisions within one report. Issue keys
// must survive a sibling cause appearing or disappearing in later reports.
export function reconcileManagedReport(input: {
  readonly previous: readonly ManagedFindingLedgerEntry[];
  readonly legacy: boolean;
  readonly findings: readonly ReviewFindingRecord[];
  readonly partial?: boolean;
  readonly revision: string;
  readonly scopeKey: string;
}) {
  const current = input.findings.map((finding) => ({
    fingerprint: managedFindingFingerprint(finding), file: finding.file, line: finding.line,
    severity: finding.severity, title: finding.title,
  }));
  let previous = input.previous;
  if (previous.length && (input.legacy || previous.some((entry) => entry.pendingLegacyKey))) {
    // An old literal ID doesn't identify a cause in a collision. Never
    // guess a match or overwrite a prior cause-specific ledger entry.
    const existing = new Set(previous.map((entry) => entry.fingerprint));
    const aliases = new Map<string, string | undefined>();
    input.findings.forEach((finding, i) => {
      const id = findingFingerprint(finding);
      aliases.set(id, aliases.has(id) ? undefined : current[i]!.fingerprint);
    });
    previous = previous.map((entry) => {
      if (!entry.pendingLegacyKey && !(input.legacy && entry.fingerprint === findingFingerprint(entry))) return entry;
      // An absent legacy finding can return after the initial upgrade.
      // Keep this marker only until its first observed match or ambiguity.
      if (!aliases.has(entry.fingerprint)) return { ...entry, pendingLegacyKey: true };
      const { pendingLegacyKey: _pending, ...prior } = entry;
      const fingerprint = aliases.get(entry.fingerprint);
      return fingerprint && !existing.has(fingerprint) ? { ...prior, fingerprint } : prior;
    });
  }
  return reconcileManagedFindings({ previous, current, partial: input.partial ?? false, revision: input.revision, scopeKey: input.scopeKey });
}

/**
 * Reconciles findings across consecutive commits / pushes for a managed problem issue:
 * - New fingerprint -> `open`
 * - Previously `open`/`reopened` missing from a complete review -> `resolved`
 * - Previously `resolved` reappearing -> `reopened` (`reopenedCount + 1`)
 */
export function reconcileManagedFindings(input: {
  readonly previous: readonly ManagedFindingLedgerEntry[];
  readonly current: readonly ManagedFindingInput[];
  readonly partial?: boolean;
  readonly revision: string;
  readonly scopeKey: string;
}): ManagedIssueReconciliation {
  const prevMap = new Map(input.previous.map((e) => [e.fingerprint, e]));
  const currMap = new Map(input.current.map((f) => [f.fingerprint, f]));

  const nextEntries: ManagedFindingLedgerEntry[] = [];
  const opened: string[] = [];
  const resolved: string[] = [];
  const reopened: string[] = [];
  const persistentOpen: string[] = [];

  for (const [fp, finding] of currMap) {
    const prior = prevMap.get(fp);
    if (!prior) {
      opened.push(fp);
      nextEntries.push({
        fingerprint: fp,
        state: "open",
        firstSeenRevision: input.revision,
        lastSeenRevision: input.revision,
        reopenedCount: 0,
        file: finding.file,
        line: finding.line,
        severity: finding.severity,
        title: finding.title,
      });
    } else if (prior.state === "resolved") {
      reopened.push(fp);
      nextEntries.push({
        ...prior,
        state: "reopened",
        lastSeenRevision: input.revision,
        reopenedCount: prior.reopenedCount + 1,
        file: finding.file,
        line: finding.line,
        severity: finding.severity,
        title: finding.title,
      });
    } else {
      persistentOpen.push(fp);
      nextEntries.push({
        ...prior,
        lastSeenRevision: input.revision,
        file: finding.file,
        line: finding.line,
        severity: finding.severity,
        title: finding.title,
      });
    }
  }

  for (const [fp, prior] of prevMap) {
    if (currMap.has(fp)) continue;
    // A missing verification read or a skipped specialist can hide a real
    // finding. Keep its last observation until a complete review supersedes it.
    if (!input.partial && prior.state !== "resolved") {
      resolved.push(fp);
      nextEntries.push({
        ...prior,
        state: "resolved",
        resolvedAtRevision: input.revision,
      });
    } else {
      nextEntries.push(prior);
    }
  }

  const allResolved = nextEntries.length > 0 && nextEntries.every((e) => e.state === "resolved");
  const digest = createHash("sha256").update(`${input.scopeKey}:${input.revision}`).digest("hex");
  return {
    entries: nextEntries,
    opened,
    resolved,
    reopened,
    persistentOpen,
    allResolved,
    marker: formatPublicationMarker(digest),
  };
}

/**
 * Validates that a remote publication target stays strictly inside its
 * authenticated repository API scope without embedded credentials or query smuggling.
 */
export function validatePublicationTargetScope(targetUrl: string, scopePrefix: string): boolean {
  try {
    const parsed = new URL(targetUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return false;
    return targetUrl.startsWith(`${scopePrefix}/`);
  } catch {
    return false;
  }
}

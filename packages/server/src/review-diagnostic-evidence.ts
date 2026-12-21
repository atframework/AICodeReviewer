import { contentHashOf, REPORT_DIAGRAM_OUTCOMES, type ReportDiagramOutcome } from "@aicr/core";
import type { DispatchResult } from "@aicr/outputs";
import type { HostedReviewEvidence } from "@aicr/store";
import { receiptStatusForDispatch } from "./publication-receipt.js";

type ReadKind = keyof NonNullable<HostedReviewEvidence["reads"]>;
type ReadCounts = { calls: number; withEvidence: number; repeatedEvidence: number; cacheHits?: number; repeatedCacheHits?: number };
type PublicationCounts = { channel: string; phase: "problem" | "summary"; buffered: number; confirmed: number;
  rejected: number; unknown: number; partial: number; status?: number; githubReason?: string;
  diagrams?: Partial<Record<ReportDiagramOutcome, number>> };

/** Keep request fingerprints in memory only. Persist bounded counts and opaque channel IDs. */
export function createReviewDiagnosticEvidence() {
  let reads: Partial<Record<ReadKind, ReadCounts>> | undefined;
  const keys = new Set<string>();
  let readKeysTruncated = false;
  const publication = new Map<string, PublicationCounts>();
  let publicationStarted = false;
  let publicationTruncated = false;
  return {
    enableReads() { reads ??= {}; },
    distinctReads() { return readKeysTruncated ? undefined : keys.size; },
    async read<T>(kind: ReadKind, key: unknown, operation: (onReuse: () => void) => Promise<T>, hasEvidence: (value: T) => boolean): Promise<T> {
      const counts: ReadCounts = ((reads ??= {})[kind] ??= { calls: 0, withEvidence: 0, repeatedEvidence: 0,
        ...(kind === "context" ? { cacheHits: 0, repeatedCacheHits: 0 } : {}) });
      counts.calls++;
      let reused = false;
      const value = await operation(() => { reused = true; });
      if (!hasEvidence(value)) return value;
      counts.withEvidence++;
      if (reused && counts.cacheHits !== undefined) counts.cacheHits++;
      const fingerprint = contentHashOf([kind, key]);
      if (keys.has(fingerprint)) {
        counts.repeatedEvidence++;
        if (reused && counts.repeatedCacheHits !== undefined) counts.repeatedCacheHits++;
      } else if (keys.size < 512) keys.add(fingerprint);
      else readKeysTruncated = true;
      return value;
    },
    beginPublication() { publicationStarted = true; },
    dispatch(phase: "problem" | "summary", results: readonly DispatchResult[]) {
      for (const result of results) {
        const channel = contentHashOf(result.channel);
        const key = `${phase}:${channel}`;
        let counts = publication.get(key);
        if (!counts) {
          if (publication.size >= 32) { publicationTruncated = true; continue; }
          counts = { channel, phase, buffered: 0, confirmed: 0, rejected: 0, unknown: 0, partial: 0 };
          publication.set(key, counts);
        }
        if (phase === "summary" && result.diagram && REPORT_DIAGRAM_OUTCOMES.includes(result.diagram)) {
          const diagrams = counts.diagrams ??= {};
          diagrams[result.diagram] = (diagrams[result.diagram] ?? 0) + 1;
        }
        if (result.status === "failed") {
          const raw = result.raw as { failure?: unknown } | undefined;
          const failure = (raw?.failure ?? raw) as { status?: number; github?: { reason?: string } } | undefined;
          if (failure?.status && Number.isInteger(failure.status) && failure.status >= 400 && failure.status < 600) {
            counts.status = failure.status;
          }
          const reason = failure?.github?.reason;
          if (reason && ["rate_limit", "secondary_rate_limit", "permission", "retry_later", "unknown"].includes(reason)) {
            counts.githubReason = reason;
          }
        }
        const receipt = receiptStatusForDispatch(result, phase, "dispatch");
        if (receipt?.status === "pending") counts.buffered++;
        else if (receipt?.lastError === "recipient_partial" && receipt.status === "published") counts.partial++;
        else if (receipt?.status === "published") counts.confirmed++;
        else if (receipt?.status === "failed") counts.rejected++;
        else counts.unknown++;
      }
    },
    snapshot(): HostedReviewEvidence | undefined {
      if (!reads && !publicationStarted) return undefined;
      return { ...(reads ? { reads } : {}), ...(readKeysTruncated ? { readKeysTruncated: true } : {}),
        ...(publicationStarted ? { publication: [...publication.values()] } : {}),
        ...(publicationTruncated ? { publicationTruncated: true } : {}) };
    },
  };
}

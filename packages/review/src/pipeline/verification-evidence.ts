import { digestStructured } from "@aicr/plugin-sdk";
import type { ReviewPlan } from "@aicr/plugin-sdk/contracts/routing";
import type { ReviewFindingRecord } from "./review-pipeline.js";

type Source = { readonly nodeId: string; readonly file: string; readonly line: number };
type Group = { readonly key: string; readonly locations: readonly Source[] };
type Window = { path: string; revision: string; startLine: number; endLine: number; content: string; truncated?: boolean };

function anchors(finding: ReviewFindingRecord) {
  return finding.cause ? [finding, finding.cause] : [finding];
}

// Keep only visible head reads in the current worker. A takeover with no
// preceding join or no complete reads simply runs ordinary verification.
export class VerificationEvidence {
  private readonly windows = new Map<string, Window>();
  private readonly candidates = new Map<string, string>();
  private readonly paths: string[][] = [];
  private remaining = 64 * 1024;

  constructor(readonly revision: string, readonly version: number, readonly binding: string,
    readonly groups: readonly Group[], findings: readonly ReviewFindingRecord[]) {
    for (const [index, finding] of findings.entries()) {
      const group = groups[index]!;
      this.candidates.set(group.key, digestStructured([finding, group.locations]));
      this.paths.push([...group.locations.map((s) => s.file), ...anchors(finding).map((s) => s.file),
        ...(finding.impact?.edges.map((edge) => edge.evidence.file) ?? [])]);
    }
  }

  observe(text: string) {
    if (Buffer.byteLength(text) > this.remaining) return;
    const read = JSON.parse(text) as Window;
    if (read.revision !== this.revision || read.truncated || !read.content || !Number.isSafeInteger(read.startLine) ||
        read.startLine < 1 || read.endLine !== read.startLine + read.content.replace(/\r?\n$/u, "").split(/\r?\n/u).length - 1) return;
    const id = digestStructured(read);
    if (!this.windows.has(id)) {
      this.windows.set(id, read);
      this.remaining -= Buffer.byteLength(text);
    }
  }

  reusable(previous: VerificationEvidence, plan: ReviewPlan, findings: readonly ReviewFindingRecord[]): string[] {
    if (previous.version + 1 !== this.version || plan.planVersion !== this.version ||
        previous.revision !== this.revision || previous.binding !== this.binding) return [];
    const check = plan.nodes.find((n) => n.evidenceRef && n.evidenceRef.id === plan.revisionBasisRef?.id);
    if (!check?.evidenceRef?.path || check.evidenceRef.revision !== this.revision) return [];

    // A new group or changed provenance can affect other symptoms through a
    // shared file or cause. Invalidate the connected component, not just the
    // candidate with the same title. Dropped groups invalidate their old files.
    const dirty = new Set([check.evidenceRef.path]);
    for (const [i, group] of previous.groups.entries()) {
      if (previous.candidates.get(group.key) !== this.candidates.get(group.key)) {
        for (const file of previous.paths[i]!) dirty.add(file);
      }
    }
    for (const [i, group] of this.groups.entries()) {
      if (previous.candidates.get(group.key) !== this.candidates.get(group.key) ||
          group.locations.some((s) => check.dependsOn.includes(s.nodeId) || s.nodeId === check.nodeId)) {
        for (const file of this.paths[i]!) dirty.add(file);
      }
    }
    let count;
    do {
      count = dirty.size;
      for (const files of this.paths) if (files.some((file) => dirty.has(file))) for (const file of files) dirty.add(file);
    } while (count !== dirty.size);

    let budget = 24 * 1024;
    const evidence = new Set<string>();
    for (const [i, finding] of findings.entries()) {
      if (this.paths[i]!.some((file) => dirty.has(file))) continue;
      const reads = new Set<string>();
      for (const { file, line } of anchors(finding)) {
        const match = [...previous.windows.values()].find((r) => r.path === file && r.startLine <= line && line <= r.endLine);
        if (!match) { reads.clear(); break; }
        const text = JSON.stringify(match);
        if (!evidence.has(text)) reads.add(text);
      }
      const bytes = [...reads].reduce((total, text) => total + Buffer.byteLength(text), 0);
      if (bytes > budget) continue;
      for (const text of reads) evidence.add(text);
      budget -= bytes;
    }
    return [...evidence];
  }
}

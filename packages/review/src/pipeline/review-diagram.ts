import { digestStructured } from "@aicr/plugin-sdk";
import type { DiagramPanel } from "@aicr/plugin-sdk/contracts/diagram";
import type { RevisionSet } from "@aicr/plugin-sdk/contracts/source";
import type { FindingImpact } from "@aicr/plugin-sdk/contracts/tool";

import { reportFindingId } from "./review-finding-join.js";
import type { ReviewFindingRecord, ReviewReportRecord, ReviewRunRecord } from "./review-pipeline.js";

export const DIAGRAM_COLLECTION = "review_diagram";
export const DIAGRAM_VERSION = "1";
// The row version advances with every formal report, even if no notification
// is due. Receipts can arrive out of order and cannot advance this clock.
export function diagramRound(run: ReviewRunRecord) {
  const { intent, workspaceUid } = run;
  if (run.comparison || intent.targetKind !== "pull_request" || !intent.targetId) return;
  return { collection: "review_diagram_round", key: digestStructured([workspaceUid, intent.sourceInstanceId,
    intent.repositoryId, intent.targetId, intent.changeOpenSeq ?? null]) };
}
export interface DiagramPolicy {
  readonly mode: "auto" | "ascii" | "mermaid";
  readonly labels: "symbols" | "masked";
  readonly maxMessages: number;
  readonly locale: "zh-CN" | "en";
  readonly version: string;
  readonly uploadBinding?: string;
  readonly rendererRevision?: string;
}

export type EvidenceLocation = FindingImpact["edges"][number]["evidence"];
export type EvidenceRow = { path: string; revision: string; first: number; last: number; digests?: string[]; deletion?: boolean };
export type VisibleProof = boolean | string | { readonly deletion: true; readonly digest: string };
export type EvidencePanel = DiagramPanel & {
  readonly stateObject?: string;
  readonly sources: readonly (EvidenceLocation & { readonly edge: string; readonly revision: string; readonly digest?: string })[];
};
export interface ReviewDiagram {
  readonly workspaceUid: string;
  readonly runId: string;
  readonly reportId: string;
  readonly version: string;
  readonly digest: string;
  readonly incomplete: boolean;
  readonly totalFindings: number;
  readonly panels: readonly EvidencePanel[];
}

export function impactInstructions(locale?: string) {
  return locale === "zh-CN"
    ? "仅在已读源码直接证明风险路径时，可在问题中附 impact。节点仅写短符号，每条边引用已读的 side、file、line。用 message 的 after 说明必要顺序，用 transition 的 object 与 action 表示状态迁移，risk 指向风险节点或边 ID。禁止实际值、个人信息、密钥、图表代码与假设的修复。优先完成问题和纯文本摘要。"
    : "Optionally attach impact to a finding only for a risk path directly supported by visible source. Use short symbols and cite side, file and line for each edge. For message edges use after for required order. For transitions give object and action. Set risk to the relevant node or edge ID. Exclude actual values, personal data, secrets, diagram code and hypothetical fixes. Prioritize findings and a plain summary.";
}

// Diff coordinates never authorize tools or evidence-check requests. Only complete
// lines from a rendered unified hunk can be cited by the diagram of this node.
export function visibleDiff(diff: string, head: string, base?: string): EvidenceRow[] {
  const rows: EvidenceRow[] = [];
  let oldPath = "", newPath = "", oldLine = 0, newLine = 0, oldLeft = 0, newLeft = 0;
  let remaining = 4096;
  function add(path: string, revision: string | undefined, line: number, raw: string) {
    if (!revision || !line || !path || path === "/dev/null") return;
    const last = rows.at(-1);
    const deletion = newPath === "/dev/null" && raw.startsWith("-");
    const row: EvidenceRow = last && last.path === path && last.revision === revision && last.last + 1 === line && !!last.deletion === deletion
      ? last : { path, revision, first: line, last: line, digests: [], ...(deletion && { deletion }) };
    if (row !== last) rows.push(row);
    row.last = line;
    if (remaining-- > 0) row.digests!.push(digestStructured(raw.slice(1).replace(/\r?\n$/u, "")));
  }
  // A clipped, minified line can be very long. Scan it once and discard the
  // unfinished tail without retrying a newline match at every character.
  for (let start = 0; rows.length < 4096;) {
    const end = diff.indexOf("\n", start);
    if (end < 0) break;
    const raw = diff.slice(start, end + 1);
    start = end + 1;
    const line = raw.trimEnd();
    if (line.startsWith("diff --git ")) {
      oldPath = newPath = "";
      oldLeft = newLeft = 0;
    } else if (line.startsWith("@@ ")) {
      const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/u.exec(line);
      oldLeft = newLeft = 0;
      if (!hunk || !oldPath || !newPath) continue;
      oldLine = Number(hunk[1]); oldLeft = Number(hunk[2] ?? 1);
      newLine = Number(hunk[3]); newLeft = Number(hunk[4] ?? 1);
    } else if (oldLeft || newLeft) {
      if (raw.startsWith("\\ No newline")) continue;
      const old = raw[0] === "-" || raw[0] === " ";
      const fresh = raw[0] === "+" || raw[0] === " ";
      if ((!old && !fresh) || (old && !oldLeft) || (fresh && !newLeft)) {
        oldLeft = newLeft = 0;
        continue;
      }
      if (old) { add(oldPath, base, oldLine++, raw); oldLeft--; }
      if (fresh) { add(newPath, head, newLine++, raw); newLeft--; }
    } else if (line.startsWith("--- ")) oldPath = line.slice(4).split("\t")[0]!.replace(/^a\//u, "");
    else if (line.startsWith("+++ ")) newPath = line.slice(4).split("\t")[0]!.replace(/^b\//u, "");
  }
  return rows;
}

export function visibleLine(rows: readonly EvidenceRow[], path: string, revision: string, line: number): VisibleProof {
  const row = rows.find((r) => r.path === path && r.revision === revision && r.first <= line && line <= r.last);
  const digest = row?.digests?.[line - row.first];
  return digest && row?.deletion ? { deletion: true, digest } : digest ?? !!row;
}

export function verifiedImpact(
  candidate: ReviewFindingRecord,
  revisions: Pick<RevisionSet, "baseRevision" | "diffBaseRevision" | "headRevision">,
  seen: (file: string, revision: string, line: number) => VisibleProof,
): ReviewFindingRecord {
  const { impact, ...finding } = candidate;
  if (!impact) return finding;
  const edges = impact.edges.flatMap(({ sourceDigest: _digest, deletion: _deletion, ...edge }) => {
    const { evidence: { side, file, line } } = edge;
    const revision = side === "head" ? revisions.headRevision : revisions.diffBaseRevision ?? revisions.baseRevision;
    const proof = revision && seen(file, revision, line);
    return !proof ? [] : [{ ...edge, ...(typeof proof === "string" && { sourceDigest: proof }),
      ...(typeof proof === "object" && side === "base" && { deletion: true, sourceDigest: proof.digest }) }];
  });
  if (!edges.length) return finding;
  const used = new Set(edges.flatMap((edge) => [edge.from, edge.to]));
  const nodes = impact.nodes.filter(({ id }) => used.has(id));
  return { ...finding, impact: { ...impact, nodes, edges } };
}

const severityOrder = { critical: 0, high: 1, medium: 2, low: 3 };
function panelFor(finding: ReviewFindingRecord, findingId: string, number: number, revisions: RevisionSet): EvidencePanel | undefined {
  const { impact } = finding;
  if (!impact) return;
  const { nodes, edges, risk } = impact;
  const ids = new Map(nodes.map((node) => [node.id, node]));
  const edgeIds = new Set(edges.map((edge) => edge.id));
  if (ids.size < 2 || ids.size !== nodes.length || edgeIds.size !== edges.length ||
      nodes.some((node) => edgeIds.has(node.id)) || (!ids.has(risk) && !edgeIds.has(risk)) ||
      edges.some((edge) => !ids.has(edge.from) || !ids.has(edge.to))) return;
  const anchored = edges.filter(({ evidence: e }) => [finding, finding.cause].some((f) => f?.file === e.file && f.line === e.line));
  const removed = edges.every((edge) => edge.deletion && edge.evidence.side === "base");
  if (!anchored.length || (!removed && !edges.some(({ evidence }) => evidence.side === "head"))) return;
  const connected = new Set<string>([anchored[0]!.from]);
  for (let pass = 0; pass < nodes.length; pass++) {
    for (const { from, to } of edges) if (connected.has(from) || connected.has(to)) { connected.add(from); connected.add(to); }
  }
  if (connected.size !== nodes.length) return;
  const order = new Map<string, number>();
  const sequence = edges.every((edge) => edge.kind === "message");
  const state = edges.every((edge) => edge.kind === "transition");
  if (sequence) {
    if (edges.length < 2 || nodes.some(({ kind }) => kind !== "participant")) return;
    for (const edge of edges) {
      const earlier = edge.after ?? [];
      if (!edge.action || earlier.some((id) => !order.has(id) ||
          edges.find((other) => other.id === id)?.evidence.side !== edge.evidence.side)) return;
      order.set(edge.id, 1 + Math.max(0, ...earlier.map((id) => order.get(id)!)));
    }
    if (Math.max(...order.values()) < 2) return;
  } else if (state) {
    if (nodes.some(({ kind }) => kind !== "state") || edges.some((edge) =>
      !edge.action || !edge.object || edge.object !== edges[0]!.object)) return;
  } else if (edges.some(({ kind }) => kind === "message" || kind === "transition")) return;
  const previous = revisions.diffBaseRevision ?? revisions.baseRevision;
  const head = edges.filter((edge) => edge.evidence.side === "head");
  const compared = edges.filter((edge) => edge.evidence.side === "base");
  if (compared.length && (!previous || previous === revisions.headRevision ||
      (!removed && !compared.some((old) => head.some((next) => old.from === next.from && old.condition === next.condition))))) return;
  const sources = edges.map(({ id, evidence, sourceDigest }) => ({
    ...(sourceDigest && { digest: sourceDigest }),
    ...evidence, edge: id, revision: evidence.side === "base" ? previous! : revisions.headRevision,
  }));
  const kind = sequence ? "sequence" : state ? "state" : "flow";
  return {
    findingId, number, severity: finding.severity, title: finding.title.slice(0, 96), kind, nodes, sources, risk,
    ...(state && edges[0]!.object && { stateObject: edges[0]!.object }),
    ...(impact.constraint && { constraint: impact.constraint }),
    edges: edges.map(({ id, kind, from, to, action, condition, evidence }) => {
      const step = order.get(id);
      return { id, kind, from, to, label: condition ?? action ?? kind, version: removed ? "removed" : evidence.side,
        ...(step && { step, ...([...order.values()].filter((value) => value === step).length > 1 && { parallel: "p" + step }) }) };
    }),
  };
}

export function selectDiagram(
  report: ReviewReportRecord, findings: readonly ReviewFindingRecord[], revisions: RevisionSet, workspaceUid: string,
): ReviewDiagram | undefined {
  if (report.skippedReason || report.issueTriage) return;
  const candidates = findings.flatMap((finding, index) => {
    const panel = panelFor(finding, reportFindingId(report, index), index + 1, revisions);
    return panel ? [panel] : [];
  }).sort((a, b) => severityOrder[a.severity] - severityOrder[b.severity] || a.number - b.number);
  const panels: EvidencePanel[] = [];
  let nodes = 0, edges = 0;
  for (const candidate of candidates) {
    if (panels.length === 3) break;
    if (nodes + candidate.nodes.length > 10 || edges + candidate.edges.length > 14) continue;
    panels.push(candidate);
    nodes += candidate.nodes.length;
    edges += candidate.edges.length;
  }
  if (!panels.length) return;
  return { workspaceUid, runId: report.runId, reportId: report.reportId, version: DIAGRAM_VERSION,
    digest: digestStructured(panels), incomplete: !!report.uncoveredNodes?.length, totalFindings: findings.length, panels };
}

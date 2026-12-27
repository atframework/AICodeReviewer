import { parseFindingImpact } from "@aicr/plugin-sdk/contracts/tool";

import { verifiedImpact, type VisibleProof } from "./review-diagram.js";
import type { ReviewFindingRecord } from "./review-pipeline.js";

const MAX_SOURCE_BYTES = 3072;
const symbol = /^[\p{L}_][\p{L}\p{N}_]*(?:(?:::|\.)[\p{L}_][\p{L}\p{N}_]*)*(?:\(\))?$/u;
const splitChain = (line: string) => line.trim().replace(/[ \t]+/gu, " ").split(/ (?:--?>|→) /u);
const fence = /^((?: {0,3}>[ \t]?)*(?: {0,3}(?:[-+*]|\d{1,9}[.)])[ \t]{1,4})?) {0,3}(`{3,}|~{3,})(.*)$/u;
type Block = { mermaid: boolean; source: string };

function summaryBlocks(summary: string) {
  const lines = summary.split("\n");
  const kept: string[] = [];
  const blocks: Block[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const opening = fence.exec(line.trimEnd());
    if (opening) {
      const marker = opening[2]!;
      const start = i;
      const info = opening[3]!.trim();
      while (++i < lines.length) {
        const close = fence.exec(lines[i]!.trimEnd());
        if (close?.[2]?.startsWith(marker) && !close[3]) break;
      }
      if (/^(?:\{\.?)?mermaid\b/iu.test(info)) {
        // Nested and annotated blocks may still execute in a Markdown client,
        // but a quoted example cannot establish review evidence.
        const eligible = !opening[1] && /^mermaid$/iu.test(info) && i < lines.length;
        blocks.push({ mermaid: true, source: eligible ? lines.slice(start + 1, i).join("\n") : "" });
      } else {
        // Keep examples (including nested shorter fences) byte-for-byte.
        for (let j = start; j <= i && j < lines.length; j++) kept.push(lines[j]!);
      }
      continue;
    }
    if (!lines[i - 1]?.trim() && !lines[i + 1]?.trim() && !/^(?: {4}|\t)/u.test(line)) {
      const parts = splitChain(line);
      // A lone -> can be C++ member access, even with spaces.
      if ((parts.length >= 3 || (parts.length === 2 && /-->|→|\(\)/u.test(line))) && parts.every((part) => symbol.test(part))) {
        blocks.push({ mermaid: false, source: line.trim() });
        continue;
      }
    }
    kept.push(line);
  }
  return { text: kept.join("\n"), blocks };
}

/** Apply on the delivery copy only, even if a diagram was rejected or did not fit. */
export function withoutLegacyDiagrams(summary: string) {
  return summaryBlocks(summary).text;
}

function flow({ source, mermaid }: Block) {
  if (!source || Buffer.byteLength(source) > MAX_SOURCE_BYTES) return;
  const labels = new Map<string, string>();
  const links: { from: string; to: string; condition?: string }[] = [];
  if (mermaid) {
    const lines = source.split("\n").map((line) => line.trim()).filter(Boolean);
    if (!/^(?:flowchart|graph)\s+(?:TD|TB|LR|RL|BT)$/u.test(lines.shift() ?? "") || lines.length > 14) return;
    function node(value: string) {
      const match = /^([A-Za-z][A-Za-z0-9_]{0,23})(?:\[(?:"([^"]+)"|([^\]"]+))\])?$/u.exec(value.trim());
      if (!match) return;
      const id = match[1]!;
      const name = match[2] ?? match[3];
      if (name && (!symbol.test(name) || (labels.has(id) && labels.get(id) !== name))) return;
      if (name) labels.set(id, name);
      return id;
    }
    for (const line of lines) {
      const edge = /^(.+?)\s*-->\s*(?:\|([\p{L}_][\p{L}\p{N}_ ]{0,11})\|\s*)?(.+)$/u.exec(line);
      if (!edge) return;
      const from = node(edge[1]!);
      const to = node(edge[3]!);
      if (!from || !to) return;
      links.push({ from, to, ...(edge[2] && { condition: edge[2] }) });
    }
  } else {
    const parts = splitChain(source);
    for (const [i, label] of parts.entries()) {
      labels.set("n" + i, label);
      if (i) links.push({ from: "n" + (i - 1), to: "n" + i });
    }
  }
  const nodes = [...new Set(links.flatMap(({ from, to }) => [from, to]))].map((id) => ({
    id, kind: "function", label: (labels.get(id) ?? id).replace(/\(\)$/u, ""),
  }));
  if (!links.length || nodes.length > 10 || new Set(nodes.map((n) => n.label)).size !== nodes.length) return;
  return { nodes, links };
}

/** The old prompt had no risk or source coordinates. Recover only when a single
 * finding names every symbol, its title identifies the risk, and the cited
 * source was visible to this review. Never query new source on this path. */
export function withLegacyImpact(
  summary: string, findings: readonly ReviewFindingRecord[], headRevision: string,
  seen: (file: string, revision: string, line: number) => VisibleProof,
): readonly ReviewFindingRecord[] {
  if (!findings.length || !summary) return findings;
  const { blocks } = summaryBlocks(summary);
  if (blocks.length !== 1) return findings;
  const graph = flow(blocks[0]!);
  if (!graph) return findings;
  const tokens = (text: string) => new Set(text.match(/[\p{L}_][\p{L}\p{N}_]*(?:(?:::|\.)[\p{L}_][\p{L}\p{N}_]*)*/gu));
  const matches = findings.filter((finding) => {
    const names = tokens(finding.title + "\n" + finding.description);
    return graph.nodes.every((node) => names.has(node.label)) &&
      graph.links.every((edge) => !edge.condition || finding.description.includes(edge.condition));
  });
  const match = matches[0];
  if (!match || match.impact || matches.length !== 1) return findings;
  const title = tokens(match.title);
  const risks = graph.nodes.filter((node) => title.has(node.label));
  if (risks.length !== 1) return findings;
  const evidence = { side: "head", file: match.file, line: match.line };
  const impact = parseFindingImpact({
    nodes: graph.nodes, risk: risks[0]!.id,
    edges: graph.links.map((edge, i) => ({ id: "legacy" + i, ...edge, kind: edge.condition ? "branch" : "call", evidence })),
  });
  if (!impact) return findings;
  const verified = verifiedImpact({ ...match, impact }, { headRevision }, seen);
  return verified.impact ? findings.map((item) => item === match ? verified : item) : findings;
}

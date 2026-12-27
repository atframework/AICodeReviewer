import type { DiagramEdge, DiagramPanel, DiagramRequest } from "@aicr/plugin-sdk/contracts/diagram";

const labels = {
  "zh-CN": {
    critical: "严重风险", high: "高风险", medium: "中风险", low: "低风险",
    flow: "流程", state: "状态", sequence: "可能时序", parallel: "并行", constraint: "约束",
    base: "旧", head: "新", shared: "共同", removed: "已移除", risk: "风险",
    call: "调用", read: "读取", write: "写入", branch: "分支", return: "返回", message: "消息", transition: "迁移",
    coverage: "覆盖不完整", count: (shown: number, total: number) => `图示 ${shown}/${total} 个问题`,
  },
  en: {
    critical: "Critical", high: "High", medium: "Medium", low: "Low",
    flow: "Flow", state: "State", sequence: "Possible sequence", parallel: "Parallel", constraint: "Constraint",
    base: "Old", head: "New", shared: "Shared", removed: "Removed", risk: "Risk",
    call: "Call", read: "Read", write: "Write", branch: "Branch", return: "Return", message: "Message", transition: "Transition",
    coverage: "Incomplete coverage", count: (shown: number, total: number) => `Showing ${shown}/${total} findings`,
  },
};

function validLabel(value: string, limit: number) {
  // A C++ member access is display text. Do not interpret markup, links or
  // diagram directives from either the model or an imported finding.
  return typeof value === "string" && value.length <= limit * 2 && [...value].length <= limit && !!value.trim() &&
    !/-->|\[(?:risk|风险)\]/iu.test(value) &&
    !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}<>`{}@\\]|%%|\/\/|(?:https?|ftps?|file|mailto|tel|javascript|data|blob):(?!:)|www\.|\]\s*\(|\burl\s*\(|\b(?:click|classDef|linkStyle|style|href)\s/iu
      .test(value.replaceAll("->", "")) && !/[&#][a-z0-9]+;/iu.test(value);
}

function validId(id: string) {
  return typeof id === "string" && id.length > 0 && id.length <= 128;
}

export function validate(input: DiagramRequest): "invalid" | "too_large" | undefined {
  const { panels, limits } = input;
  if (!Array.isArray(panels) || panels.length < 1 || !Number.isSafeInteger(input.totalFindings) ||
      input.totalFindings < panels.length || typeof input.incomplete !== "boolean" ||
      (input.reportAnchor !== undefined && (typeof input.reportAnchor !== "string" || !/^AICR-[0-9a-f]{12}$/iu.test(input.reportAnchor))) ||
      !["zh-CN", "en"].includes(input.locale) || !["mermaid", "ascii", "png"].includes(input.format) ||
      ![limits.maxBytes, limits.timeoutMs, limits.maxWidth, limits.maxHeight].every(Number.isSafeInteger)) return "invalid";
  let nodes = 0;
  let edges = 0;
  const numbers = new Set<number>();
  const findings = new Set<string>();
  if (panels.length > 3) return "too_large";
  for (const panel of input.panels) {
    if (!Array.isArray(panel.nodes) || !Array.isArray(panel.edges) || panel.nodes.length < 2 || !panel.edges.length ||
        !validId(panel.findingId) || findings.has(panel.findingId) || numbers.has(panel.number) ||
        !Number.isSafeInteger(panel.number) || panel.number < 1 || panel.number > input.totalFindings ||
        !["critical", "high", "medium", "low"].includes(panel.severity) || !["flow", "sequence", "state"].includes(panel.kind) ||
        !validLabel(panel.title, 96) || (panel.constraint !== undefined && !validLabel(panel.constraint, 96))) return "invalid";
    numbers.add(panel.number);
    findings.add(panel.findingId);
    nodes += panel.nodes.length;
    edges += panel.edges.length;
    if (nodes > 10 || edges > 14) return "too_large";
    if (panel.kind === "sequence" && (panel.edges.length < 2 || panel.nodes.some((node) => node.kind !== "participant") ||
        panel.edges.some((edge) => edge.step === undefined || (edge.kind !== "message" && edge.kind !== "return")))) return "invalid";
    if (panel.kind === "state" && (panel.nodes.some((node) => node.kind !== "state") ||
        panel.edges.some((edge) => edge.kind !== "transition"))) return "invalid";
    const nodeIds = new Set<string>();
    const edgeIds = new Set<string>();
    for (const { id, kind, label } of panel.nodes) {
      if (!validId(id) || nodeIds.has(id) || !validLabel(label, 96) ||
          !["entry", "interface", "function", "participant", "data", "state"].includes(kind)) return "invalid";
      nodeIds.add(id);
    }
    for (const edge of panel.edges) {
      if (!validId(edge.id) || edgeIds.has(edge.id) || nodeIds.has(edge.id) || !nodeIds.has(edge.from) || !nodeIds.has(edge.to) ||
          (edge.label !== "" && !validLabel(edge.label, 12)) ||
          !["call", "read", "write", "branch", "return", "message", "transition"].includes(edge.kind) ||
          !["head", "base", "shared", "removed"].includes(edge.version) ||
          (edge.step !== undefined && (!Number.isSafeInteger(edge.step) || edge.step < 1)) ||
          (edge.parallel !== undefined && !validId(edge.parallel))) return "invalid";
      edgeIds.add(edge.id);
    }
    if (!nodeIds.has(panel.risk) && !edgeIds.has(panel.risk)) return "invalid";
  }
  return undefined;
}

function panelView(panel: DiagramPanel, index: number, t: typeof labels[keyof typeof labels]) {
  const nodes = panel.nodes.map((node, i) => ({
    id: `P${index}N${i}`, kind: node.kind, risk: node.id === panel.risk,
    label: node.id === panel.risk ? `[${t.risk}] ${node.label}` : node.label,
  }));
  const nodeIndex = new Map(panel.nodes.map(({ id }, i) => [id, i]));
  const compare = panel.edges.some((edge) => edge.version === "base" || edge.version === "removed");
  const sequence = panel.kind === "sequence";
  const ordered = [...panel.edges];
  if (sequence) {
    const versionRank = { base: 0, removed: 0, shared: 1, head: 2 };
    ordered.sort((a, b) => (compare ? versionRank[a.version] - versionRank[b.version] : 0) || (a.step ?? 0) - (b.step ?? 0));
  }
  const steps = new Map<DiagramEdge["version"], number>();
  const edges = ordered.map((edge, i) => {
    const risk = edge.id === panel.risk;
    // Equal steps prove no order within that step. Even if no explicit group
    // name was provided, do not turn them into sequential messages.
    const grouped = (other: DiagramEdge | undefined) => sequence && other?.version === edge.version &&
      (edge.parallel !== undefined ? other.parallel === edge.parallel : other.parallel === undefined && other.step === edge.step);
    const continued = grouped(ordered[i - 1]);
    const parallel = continued || grouped(ordered[i + 1]);
    const step = (steps.get(edge.version) ?? 0) + (continued ? 0 : 1);
    steps.set(edge.version, step);
    const version = compare ? t[edge.version] : "";
    const action = edge.label || t[edge.kind];
    const text = [sequence && step, parallel && t.parallel, risk && `[${t.risk}]`, action].filter(Boolean).join(" ");
    return {
      from: nodeIndex.get(edge.from)!, to: nodeIndex.get(edge.to)!, risk, version, text,
      parallel: parallel ? (continued ? "and" : "par") : "", closeParallel: parallel && !grouped(ordered[i + 1]),
      old: edge.version === "base" || edge.version === "removed",
      reply: edge.kind === "return", label: [version, text].filter(Boolean).join(" "),
    };
  });
  const badge = `#${panel.number} ${t[panel.severity]}`;
  const title = `${t[panel.kind]} · ${panel.title}`;
  const constraint = panel.constraint ? `${t.constraint} ${panel.constraint}` : "";
  return { badge, title, constraint, severity: panel.severity, kind: panel.kind, nodes, edges };
}

export function presentation(input: DiagramRequest) {
  const { panels, totalFindings, incomplete } = input;
  const t = labels[input.locale];
  const caption = [input.format === "png" && input.reportAnchor, incomplete && t.coverage,
    panels.length < totalFindings && t.count(panels.length, totalFindings)].filter(Boolean).join(" · ");
  return { caption, panels: panels.map((panel, index) => panelView(panel, index, t)) };
}

export type Presentation = ReturnType<typeof presentation>;
export type Panel = Presentation["panels"][number];

function heading(panel: Panel) {
  return [panel.badge, panel.title, panel.constraint].filter(Boolean).join(" · ");
}

export function ascii({ caption, panels }: Presentation): string {
  return [caption, ...panels.map((panel) => {
    const { nodes, edges } = panel;
    // A single linear path can share endpoints without losing conditions,
    // version labels or the risk marker. Never concatenate unrelated branches.
    const chain = panel.kind === "flow" && edges.every(({ from, version }, i) =>
      !version && (i === 0 || edges[i - 1]!.to === from)) && nodes.length === edges.length + 1;
    const rows = edges.map(({ from, to, version, text, old }, i) => {
      const action = text.replace(/\[(风险|Risk)\]/u, "$1");
      const arrow = old ? `..[${action}]..>` : `--[${action}]-->`;
      return [version, (!chain || !i) && nodes[from]!.label, arrow, nodes[to]!.label].filter(Boolean).join(" ");
    });
    return heading(panel) + "\n" + rows.join(chain ? " " : "\n");
  })].filter(Boolean).join("\n");
}

// Semicolons can start a new statement, including in sequence labels. Full-width
// punctuation also works in clients that split statements before decoding entities.
const escaped = (value: string) => value.replace(/\[(风险|Risk)\]/gu, "$1")
  .replace(/["&|;[\]]/gu, (char) => String.fromCharCode(char.charCodeAt(0) + 0xfee0));

export function mermaid({ caption, panels }: Presentation) {
  const first = panels[0]!;
  const lines: string[] = [];
  const title = escaped([caption, heading(first)].filter(Boolean).join(" · "));
  const { nodes, edges } = first;
  if (panels.length === 1 && first.kind === "sequence") {
    // The sequence parser treats # as a line comment even in notes and aliases.
    const sequenceText = (value: string) => escaped(value).replaceAll("#", "＃");
    lines.push("sequenceDiagram");
    for (const node of nodes) lines.push(`  participant ${node.id} as ${sequenceText(node.label)}`);
    lines.push(`  Note over ${nodes[0]!.id},${nodes.at(-1)!.id}: ${sequenceText(title)}`);
    let group = "";
    for (const { from, to, version, text, reply, parallel, closeParallel } of edges) {
      if (version !== group) {
        lines.push(`  Note over ${nodes[0]!.id},${nodes.at(-1)!.id}: ${version}`);
        group = version;
      }
      if (parallel) lines.push(`  ${parallel} ${sequenceText(nodes[from]!.label)}`);
      lines.push(`  ${nodes[from]!.id}${reply ? "-->>" : "->>"}${nodes[to]!.id}: ${sequenceText(text)}`);
      if (closeParallel) lines.push("  end");
    }
  } else if (panels.length === 1 && first.kind === "state") {
    lines.push("stateDiagram-v2");
    for (const node of nodes) lines.push(`  state "${escaped(node.label)}" as ${node.id}`);
    lines.push(`  note right of ${nodes[0]!.id} : ${title}`);
    for (const { from, to, label } of edges) lines.push(`  ${nodes[from]!.id} --> ${nodes[to]!.id}: ${escaped(label)}`);
  } else {
    lines.push("flowchart TD");
    // Keep the participants and step numbers in mixed diagrams. A synthetic
    // chain between adjacent events would incorrectly serialize parallel work.
    for (const [i, panel] of panels.entries()) {
      lines.push(`  subgraph F${i}["${i === 0 ? title : escaped(heading(panel))}"]`);
      for (const node of panel.nodes) {
        const label = `"${escaped(node.label)}"`;
        lines.push(`    ${node.id}${node.kind === "data" ? "[(" + label + ")]" : "[" + label + "]"}`);
      }
      for (const { from, to, label, old, risk } of panel.edges) {
        const arrow = old ? "-.->" : risk ? "==>" : "-->";
        lines.push(`    ${panel.nodes[from]!.id} ${arrow}|"${escaped(label)}"| ${panel.nodes[to]!.id}`);
      }
      lines.push("  end");
    }
  }
  return "```mermaid\n" + lines.join("\n") + "\n```";
}

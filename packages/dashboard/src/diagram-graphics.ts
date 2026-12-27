import type { DiagramEdge, DiagramPanel } from "@aicr/plugin-sdk/browser";

export type Side = "diff" | "base" | "head";
export type DiagramSelection = { panel: DiagramPanel; element?: string };

const svgNS = "http://www.w3.org/2000/svg";

function svg<K extends keyof SVGElementTagNameMap>(
  tag: K, attrs: Record<string, string | number>, ...children: (SVGElement | string)[]
) {
  const node = document.createElementNS(svgNS, tag);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value));
  node.append(...children);
  return node;
}

function fit(value: string, width: number) {
  let text = "";
  let pixels = 0;
  for (const char of value) {
    pixels += char.codePointAt(0)! > 255 ? 15 : 9;
    if (pixels > width - 16) return text + "…";
    text += char;
  }
  return text;
}

export function visibleEdges(panel: DiagramPanel, side: Side) {
  const edges = panel.edges.filter(({ version }) => side === "diff" || version === side ||
    version === "shared" || (side === "base" && version === "removed"));
  if (panel.kind === "sequence") {
    const group = (edge: DiagramEdge) => edge.version === "base" || edge.version === "removed" ? 0 : 1;
    edges.sort((a, b) => group(a) - group(b) || (a.step ?? 0) - (b.step ?? 0));
  }
  return edges;
}

/** One row per proven relation. Adjoining rows never imply an extra call or an inferred transition. */
export function diagramGraphic(
  panels: readonly DiagramPanel[], side: Side, zoom: number, title: (key: string) => string,
  select: (selection: DiagramSelection) => void, describe: (value: string) => void,
) {
  const width = Math.max(680, ...panels.filter((p) => p.kind === "sequence").map((p) => 32 + p.nodes.length * 170));
  const root = svg("svg", { role: "group", "aria-label": title("title"), width: width * zoom });
  let y = 0;
  function text(x: number, top: number, value: string, available: number, anchor = "middle") {
    return svg("text", { x, y: top, "text-anchor": anchor }, fit(value, available));
  }
  for (const panel of panels) {
    const edges = visibleEdges(panel, side);
    if (!edges.length) continue;
    const sequence = panel.kind === "sequence";
    const plot = svg("g", { "data-panel": panel.findingId, transform: "translate(0 " + y + ")" });
    const start = sequence ? 134 : 87;
    const height = start + edges.length * 78 + (panel.constraint ? 36 : 0);
    plot.append(svg("rect", { width: width - 4, height, x: 2, y: 2, rx: 12, class: "diagram-bg" }));
    const caption = "#" + panel.number + " · " + title(panel.severity) + " · " + title(panel.kind) + " · " + panel.title;
    const label = text(18, 30, caption, width - 36, "start");
    label.setAttribute("class", "diagram-caption");
    plot.append(label);
    const x = (id: string) => 16 + (panel.nodes.findIndex((node) => node.id === id) + 0.5) * (width - 32) / panel.nodes.length;
    function control(id: string, name: string) {
      const risk = id === panel.risk;
      const full = (risk ? title("risk") + " · " : "") + name;
      const group = svg("g", { role: "button", tabindex: 0, "data-element": id, "data-risk": String(risk), "aria-label": full },
        svg("title", {}, full));
      group.onclick = () => select({ panel, element: id });
      group.onkeydown = (event) => {
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        select({ panel, element: id });
      };
      group.onfocus = group.onmouseenter = () => describe(full);
      plot.append(group);
      return group;
    }
    function node(id: string, cx: number, cy: number, size: number) {
      const item = panel.nodes.find((node) => node.id === id)!;
      const risk = item.id === panel.risk;
      const group = control(id, item.label);
      group.append(svg("rect", { x: cx - size / 2, y: cy - 25, width: size, height: 50,
        rx: panel.kind === "state" ? 25 : 6 }), text(cx, cy + (risk ? 15 : 5), item.label, size));
      if (risk) group.append(text(cx, cy - 5, title("risk"), size));
    }
    if (sequence) for (const participant of panel.nodes) {
      const cx = x(participant.id);
      plot.append(svg("path", { class: "diagram-life", d: "M" + cx + " 94V" + (start + edges.length * 78 - 30) }));
      node(participant.id, cx, 68, 148);
    }
    for (const [index, edge] of edges.entries()) {
      const cy = start + index * 78;
      const from = sequence ? x(edge.from) : 220;
      const to = sequence ? x(edge.to) : width - 220;
      const direction = Math.sign(to - from) || -1;
      if (!sequence) {
        node(edge.from, 116, cy - 8, 198);
        node(edge.to, width - 116, cy - 8, 198);
      }
      const detail = [edge.id === panel.risk && title("risk"), title(edge.version), edge.step && "#" + edge.step,
        edge.parallel && title("parallel"), edge.label || title(edge.kind)].filter(Boolean).join(" · ");
      const arrow = control(edge.id, detail);
      const end = cy + 10;
      const gap = Math.abs(to - from);
      const middle = (from + to) / 2;
      const span = Math.min(325, Math.max(145, gap - 8));
      const dash = panel.kind === "flow" && (edge.version === "base" || edge.version === "removed");
      const d = from === to ? "M" + from + " " + cy + "h54v10h-54" : "M" + from + " " + end + "H" + to;
      arrow.append(svg("path", { d, "stroke-dasharray": dash ? "6 5" : "none" }),
        svg("path", { d: "M" + (to - 9 * direction) + " " + (end - 5) + "L" + to + " " + end + "l" + (-9 * direction) + " 5" }),
        svg("rect", { x: middle - span / 2, y: cy - 30, width: span, height: 28, rx: 6 }),
        text(middle, cy - 11, detail, span));
    }
    if (panel.constraint) plot.append(text(18, height - 22, panel.constraint, width - 36, "start"));
    root.append(plot);
    y += height + 16;
  }
  root.setAttribute("viewBox", "0 0 " + width + " " + y);
  root.setAttribute("height", String(y * zoom));
  return y ? root : null;
}

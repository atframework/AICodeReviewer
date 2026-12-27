import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { parentPort, workerData } from "node:worker_threads";

import type { DiagramArtifact, DiagramRequest } from "@aicr/plugin-sdk/contracts/diagram";
import { initWasm, Resvg } from "@resvg/resvg-wasm";
import type { ELK, ElkNode, ElkPoint } from "elkjs/lib/elk.bundled.js";

import type { Panel, Presentation } from "./presentation.js";

const require = createRequire(import.meta.url);
const fontFamily = "Noto Sans SC";
const maxPixels = 5_000_000;
const tooLarge = { format: "none", reason: "too_large" } as const;
type Size = { width: number; height: number };
type Drawing = Size & { svg: string };
type TextBox = Size & { lines: string[]; size: number };
type Widths = Map<number, number>;
type Png = Extract<DiagramArtifact, { format: "png" }>;
type CanvasLimits = Pick<DiagramRequest["limits"], "maxWidth" | "maxHeight" | "maxBytes">;

// Read the Unicode format-12 character map and horizontal advances of our
// pinned font only. Missing glyphs must not silently erase part of a finding.
function glyphWidths(font: Buffer): Widths {
  const tables = new Map<string, number>();
  for (let i = 0; i < font.readUInt16BE(4); i++) {
    const offset = 12 + i * 16;
    tables.set(font.toString("ascii", offset, offset + 4), font.readUInt32BE(offset + 8));
  }
  const em = font.readUInt16BE(tables.get("head")! + 18);
  const lastMetric = font.readUInt16BE(tables.get("hhea")! + 34) - 1;
  const cmap = tables.get("cmap")!;
  for (let i = 0; i < font.readUInt16BE(cmap + 2); i++) {
    const table = cmap + font.readUInt32BE(cmap + 8 + i * 8);
    if (font.readUInt16BE(table) !== 12) continue;
    const widths = new Map<number, number>();
    for (let j = 0; j < font.readUInt32BE(table + 12); j++) {
      const group = table + 16 + j * 12;
      const last = font.readUInt32BE(group + 4);
      let glyph = font.readUInt32BE(group + 8);
      for (let code = font.readUInt32BE(group); code <= last; code++, glyph++) {
        widths.set(code, font.readUInt16BE(tables.get("hmtx")! + Math.min(glyph, lastMetric) * 4) / em);
      }
    }
    return widths;
  }
  throw new Error("Missing Unicode font metrics");
}

function box(widths: Widths, label: string, max: number, size = 16): TextBox {
  const lines = [""];
  let width = 0;
  let used = 0;
  const measure = (text: string) => [...text].reduce((value, c) => {
    const advance = widths.get(c.codePointAt(0)!);
    if (advance === undefined) throw new Error("Missing display glyph");
    return value + advance * size;
  }, 0);
  // Keep C++ scope operators and CamelCase words together when wrapping symbols.
  const tokens = label.match(/::|->|[A-Z]?[a-z]+|[A-Z]+(?=[A-Z][a-z]|[^A-Za-z]|$)|\d+|./gu)!;
  for (const token of tokens.flatMap((word) => measure(word) > max ? [...word] : word)) {
    const advance = measure(token);
    if (used + advance > max) {
      lines.push("");
      used = 0;
    }
    if (!used && !token.trim()) continue;
    lines[lines.length - 1] += token;
    used += advance;
    width = Math.max(width, used);
  }
  return { lines, size, width: Math.ceil(width) + 24, height: lines.length * (size + 6) + 14 };
}

const xml = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

function label(text: TextBox, x: number, y: number, style: "node" | "data" | "label" | "title" | "risk" | "badge" | "warning") {
  const { width, height, size, lines } = text;
  const [fill, line, ink] = {
    node: ["#edf5ff", "#5d84b0", "#102d4e"], data: ["#dcf6ef", "#368875", "#105343"],
    label: ["#f0f4f8", "none", "#274c70"], title: ["#18395a", "none", "#ffffff"],
    risk: ["#fff0e9", "#b42318", "#8e1e16"], badge: ["#a9313d", "none", "#ffffff"],
    warning: ["#fff3cf", "#c88218", "#68420c"],
  }[style];
  const content = lines.map((value, index) =>
    `<text x="${width / 2}" y="${size + 8 + index * (size + 6)}" font-size="${size}" fill="${ink}">${xml(value)}</text>`);
  return `<g transform="translate(${x},${y})"><rect width="${width}" height="${height}" rx="7" fill="${fill}" stroke="${line}" stroke-width="${style === "risk" ? 3 : 1.5}"/>${content.join("")}</g>`;
}

function arrow(points: ElkPoint[], risk: boolean, dashed: boolean) {
  const end = points.at(-1)!;
  const previous = points.at(-2)!;
  const angle = Math.atan2(end.y - previous.y, end.x - previous.x) * 180 / Math.PI;
  const color = risk ? "#cc4835" : "#4b82ae";
  const path = points.map(({ x, y }) => x + "," + y).join(" L");
  return `<path d="M${path}" fill="none" stroke="${color}" stroke-width="${risk ? 3.5 : 2.5}"${dashed ? ' stroke-dasharray="6 4"' : ""}/>` +
    `<path d="M0 0L-10 -5L-10 5Z" transform="translate(${end.x},${end.y}) rotate(${angle})" fill="${color}"/>`;
}

function graphContent(graph: ElkNode, panel: Panel, nodeBoxes: TextBox[], edgeBoxes: TextBox[]): Drawing | undefined {
  const paths: string[] = [];
  const chips: string[] = [];
  const rectangles: (ElkPoint & Size)[] = [];
  const segments: [ElkPoint, ElkPoint][] = [];
  for (const [i, node] of graph.children!.entries()) {
    const item = panel.nodes[i]!;
    const text = nodeBoxes[i]!;
    rectangles.push({ x: node.x!, y: node.y!, ...text });
    chips.push(label(text, node.x!, node.y!, item.risk ? "risk" : item.kind === "data" ? "data" : "node"));
  }
  for (const [i, edge] of graph.edges!.entries()) {
    const item = panel.edges[i]!;
    const section = edge.sections?.[0];
    const box = edge.labels?.[0];
    if (!section || edge.sections!.length !== 1 || box?.x === undefined || box.y === undefined) return;
    const points = [section.startPoint, ...section.bendPoints ?? [], section.endPoint];
    for (let j = 1; j < points.length; j++) segments.push([points[j - 1]!, points[j]!]);
    paths.push(arrow(points, item.risk, item.old));
    const text = edgeBoxes[i]!;
    rectangles.push({ x: box.x, y: box.y, ...text });
    chips.push(label(text, box.x, box.y, item.risk ? "risk" : "label"));
  }
  for (const [index, a] of rectangles.entries()) {
    const right = a.x + a.width;
    const bottom = a.y + a.height;
    if (rectangles.slice(index + 1).some((b) => b.x < right && b.y < bottom && b.x + b.width > a.x && b.y + b.height > a.y)) return;
    if (segments.some(([p, q]) => Math.max(p.x, q.x) > a.x && Math.min(p.x, q.x) < right &&
        Math.max(p.y, q.y) > a.y && Math.min(p.y, q.y) < bottom)) return;
  }
  return { width: Math.ceil(graph.width!), height: Math.ceil(graph.height!), svg: paths.join("") + chips.join("") };
}

async function graphLayout(elk: ELK, panel: Panel, widths: Widths): Promise<Drawing | undefined> {
  const nodes = panel.nodes.map(({ label }) => box(widths, label, 230));
  const edges = panel.edges.map(({ label }) => box(widths, label, 180, 14));
  let best: Drawing | undefined;
  for (const direction of ["DOWN", "RIGHT"]) {
    const graph: ElkNode = {
      id: "root", layoutOptions: {
        "elk.algorithm": "layered", "elk.direction": direction, "elk.edgeRouting": "ORTHOGONAL",
        "elk.randomSeed": "1", "elk.spacing.nodeNode": "24", "elk.spacing.edgeLabel": "6",
        "elk.layered.spacing.nodeNodeBetweenLayers": "42", "elk.layered.spacing.edgeNodeBetweenLayers": "24",
      },
      children: nodes.map(({ width, height }, i) => ({ id: "n" + i, width, height })),
      edges: panel.edges.map(({ from, to, label }, i) => ({
        id: "e" + i, sources: ["n" + from], targets: ["n" + to],
        labels: [{ text: label, width: edges[i]!.width, height: edges[i]!.height }],
      })),
    };
    const layout = graphContent(await elk.layout(graph), panel, nodes, edges);
    // Prefer a modest portrait canvas on mobile over either a long strip or a very wide row.
    if (layout && (!best || Math.max(layout.width, layout.height * 0.72) < Math.max(best.width, best.height * 0.72))) best = layout;
  }
  return best;
}

function sequenceLayout(panel: Panel, widths: Widths): Drawing {
  const nodes = panel.nodes.map((node) => box(widths, node.label, 180));
  const messages = panel.edges.map((edge) => box(widths, edge.label, 185, 15));
  const pitch = Math.max(120, ...nodes.map((n) => n.width), ...messages.map((m) => m.width)) + 24;
  const top = Math.max(...nodes.map((n) => n.height)) + 8;
  const center = (i: number) => (i + 0.5) * pitch;
  const content: string[] = [];
  let y = top + 10;
  // Each message owns a row. Its position follows the evidenced step, never the layout engine.
  for (const [i, edge] of panel.edges.entries()) {
    const x1 = center(edge.from);
    const x2 = center(edge.to);
    const text = messages[i]!;
    content.push(label(text, (x1 + x2 - text.width) / 2, y, edge.risk ? "risk" : "label"));
    y += text.height + 12;
    const points = [{ x: x1, y }];
    if (x1 === x2) {
      points.push({ x: x1 + 42, y }, { x: x1 + 42, y: y + 22 });
      y += 22;
    }
    points.push({ x: x2, y });
    content.push(arrow(points, edge.risk, edge.reply));
    y += 18;
  }
  const lifelines = nodes.map((text, i) => {
    const x = center(i);
    return `<path d="M${x} ${top}V${y}" stroke="#6b8cad" stroke-width="2" stroke-dasharray="5 4"/>` +
      label(text, x - text.width / 2, top - text.height, panel.nodes[i]!.risk ? "risk" : "node");
  });
  return { width: pitch * nodes.length, height: y, svg: lifelines.join("") + content.join("") };
}

export async function layoutDiagram(view: Presentation, font: Buffer): Promise<Drawing | undefined> {
  const widths = glyphWidths(font);
  let elk: ELK | undefined;
  function engine() {
    if (!elk) {
      const Elk = require("elkjs/lib/elk.bundled.js") as new () => ELK;
      elk = new Elk();
    }
    return elk;
  }
  const pieces: Drawing[] = [];
  if (view.caption) {
    const banner = box(widths, view.caption, 630);
    pieces.push({ ...banner, svg: label(banner, 0, 0, "warning") });
  }
  for (const panel of view.panels) {
    const drawing = panel.kind === "sequence" ? sequenceLayout(panel, widths)
      : await graphLayout(engine(), panel, widths);
    if (!drawing) return;
    const badge = box(widths, panel.badge, 160);
    const title = box(widths, panel.title, Math.min(570, Math.max(270, drawing.width - badge.width)));
    const headingWidth = badge.width + title.width + 10;
    const note = panel.constraint ? box(widths, panel.constraint, headingWidth - 24, 15) : undefined;
    const width = Math.max(drawing.width, headingWidth);
    const y = title.height + 8;
    const header = label(badge, (width - headingWidth) / 2, 0, ["high", "critical"].includes(panel.severity) ? "badge" : "warning") +
      label(title, (width - headingWidth) / 2 + badge.width + 10, 0, "title");
    const body = `<g transform="translate(${(width - drawing.width) / 2},${y})">${drawing.svg}</g>`;
    const footer = note ? label(note, (width - note.width) / 2, y + drawing.height + 8, "warning") : "";
    pieces.push({ width, height: y + drawing.height + (note ? note.height + 8 : 0), svg: header + body + footer });
  }
  const width = Math.ceil(Math.max(...pieces.map((p) => p.width))) + 32;
  let y = 16;
  const inner = pieces.map((p) => {
    const group = `<g transform="translate(${(width - p.width) / 2},${y})">${p.svg}</g>`;
    y += p.height + 22;
    return group;
  });
  const height = Math.ceil(y - 6);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" font-family="${fontFamily}" text-anchor="middle">${inner.join("")}</svg>`;
  return { width, height, svg };
}

export async function compressPng(original: Buffer): Promise<Buffer> {
  try {
    const { default: sharp } = await import("sharp");
    const encoded = await sharp(original).png({ compressionLevel: 9, palette: false, adaptiveFiltering: false }).toBuffer();
    if (encoded.length >= original.length) return original;
    const decode = (png: Buffer) => sharp(png).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    const a = await decode(original);
    const b = await decode(encoded);
    if (a.info.width === b.info.width && a.info.height === b.info.height && a.data.equals(b.data)) return encoded;
  } catch {
    // The native encoder may be unavailable on an otherwise supported host.
  }
  return original;
}

async function render(view: Presentation, limits: CanvasLimits): Promise<DiagramArtifact> {
  const font = await readFile(require.resolve("@expo-google-fonts/noto-sans-sc/400Regular/NotoSansSC_400Regular.ttf"));
  const drawing = await layoutDiagram(view, font);
  if (!drawing) return tooLarge;
  const { width, height, svg } = drawing;
  const maxBytes = Math.min(limits.maxBytes, 1_800_000);
  const maxWidth = Math.min(limits.maxWidth, Math.floor((Math.min(4096, limits.maxHeight) - 1) * width / height),
    Math.floor(Math.sqrt(maxPixels * width / height)), width * 3);
  if (maxWidth < width || maxBytes < 1) return tooLarge;
  await initWasm(await readFile(require.resolve("@resvg/resvg-wasm/index_bg.wasm")));
  for (const target of new Set([Math.min(1500, maxWidth), Math.min(1200, maxWidth)])) {
    if (target < width) return tooLarge;
    const renderer = new Resvg(svg, {
      font: { fontBuffers: [font], defaultFontFamily: fontFamily }, fitTo: { mode: "width", value: target },
    });
    let image;
    let original: Png;
    try {
      image = renderer.render();
      const png = Buffer.from(image.asPng());
      original = { format: "png", png, width: image.width, height: image.height, originalBytes: png.length };
    } finally {
      image?.free();
      renderer.free();
    }
    if (original.width > limits.maxWidth || original.height > limits.maxHeight ||
        original.width * original.height > maxPixels) continue;
    if (original.originalBytes <= maxBytes) parentPort!.postMessage({ result: original, provisional: true });
    const png = await compressPng(Buffer.from(original.png));
    if (png.length <= maxBytes) return { ...original, png };
  }
  return tooLarge;
}

if (parentPort && workerData?.view) {
  const result = await render(workerData.view, workerData.limits);
  parentPort.postMessage({ result });
}

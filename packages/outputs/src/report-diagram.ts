import { Worker } from "node:worker_threads";
import type { ReportDiagramOutcome } from "@aicr/core";
import { splitMarkdownFences } from "./markdown-code.js";
import { degradeMermaidBlocksToText } from "./im-markdown.js";

// Parse a closed subset. Never pass Mermaid, HTML, URLs, styles or user-provided SVG to a renderer.
interface Edge { from: string; to: string; label: string }
interface Graph { labels: Map<string, string>; edges: Edge[] }
const safeText = /^[\p{Letter}\p{Number} _.,，。:：/+()（）#-]{1,44}$/u;
const node = /^([A-Za-z][\w]{0,31})(?:\["?([^\]"<>]+)"?\]|\("?([^)"<>]+)"?\)|\{"?([^}"<>]+)"?\})?/u;

function parse(source: string): Graph | undefined {
  if (Buffer.byteLength(source) > 3072) return;
  const lines = source.split(/[;\r\n]/u).map(line => line.trim()).filter(Boolean);
  if (!/^(?:graph|flowchart)\s+(?:LR|TD|TB)$/u.test(lines.shift() ?? "")) return;
  const labels = new Map<string, string>();
  const edges: Edge[] = [];
  for (let line of lines) {
    let from = "";
    let label = "";
    while (line) {
      const match = node.exec(line);
      if (!match) return;
      const id = match[1]!;
      const text = match[2] ?? match[3] ?? match[4] ?? labels.get(id) ?? id;
      if (!safeText.test(text) || text.includes("//") || (labels.has(id) && labels.get(id) !== id && labels.get(id) !== text)) return;
      labels.set(id, text);
      if (from) edges.push({ from, to: id, label });
      if (labels.size > 10 || edges.length > 14 || from === id) return;
      line = line.slice(match[0].length).trim();
      if (!line) break;
      const arrow = /^-->\s*(?:\|([^|]{1,12})\|)?/u.exec(line);
      if (!arrow || (arrow[1] && !safeText.test(arrow[1]))) return;
      label = arrow[1] ?? "";
      from = id;
      line = line.slice(arrow[0].length).trim();
      if (!line) return;
    }
  }
  return edges.length ? { labels, edges } : undefined;
}

function wrap(label: string, width: number) {
  const lines = [];
  let line = "";
  let used = 0;
  for (const char of label) {
    const size = char.charCodeAt(0) > 255 ? 1 : 0.65;
    if (used + size > width) { lines.push(line); line = ""; used = 0; }
    line += char;
    used += size;
  }
  return [...lines, line];
}

function layout({ labels, edges }: Graph) {
  const pending = new Set(labels.keys());
  const positions = new Map<string, { x: number; y: number; h: number }>();
  let y = 26;
  const boxes: string[] = [];
  const links: string[] = [];
  while (pending.size) {
    const row = [...pending].filter(id => !edges.some(e => e.to === id && pending.has(e.from)));
    if (!row.length || row.length > 2) return;
    const width = row.length === 2 ? 210 : 396;
    const lines = row.map(id => wrap(labels.get(id)!, row.length === 2 ? 9 : 19));
    const h = Math.max(...lines.map(list => list.length)) * 25 + 36;
    row.forEach((id, index) => {
      const x = row.length === 2 ? 133 + 234 * index : 250;
      const start = !edges.some(e => e.to === id);
      const end = !edges.some(e => e.from === id);
      const fill = start ? "#10304a" : end ? "#dcf5eb" : "#edf4ff";
      const stroke = start ? "#10304a" : end ? "#28876a" : "#719bca";
      const color = start ? "#ffffff" : end ? "#07513e" : "#12395b";
      boxes.push('<rect x="' + (x - width / 2) + '" y="' + y + '" width="' + width + '" height="' + h +
        '" rx="13" fill="' + fill + '" stroke="' + stroke + '" stroke-width="1.5"/>');
      const rows = lines[index]!;
      rows.forEach((line, i) => boxes.push('<text x="' + x + '" y="' + (y + h / 2 + 7 + (i - (rows.length - 1) / 2) * 25) +
        '" fill="' + color + '">' + line + '</text>'));
      positions.set(id, { x, y, h });
      pending.delete(id);
    });
    y += h + 64;
  }
  const height = y - 38;
  if (height > 1700) return;
  for (const { from, to, label } of edges) {
    const a = positions.get(from)!;
    const b = positions.get(to)!;
    const top = a.y + a.h;
    const mid = top + 32;
    const bottom = b.y - 9;
    const skip = b.y - top > 64;
    const via = skip ? " H12 V" + (bottom - 16) : "";
    links.push('<path d="M' + a.x + " " + top + " V" + mid + via + " H" + b.x + " V" + bottom +
      '" stroke="#436686" stroke-width="2.2" fill="none"/><path d="M' + b.x + " " + b.y + ' l-6 -11 h12 Z" fill="#436686"/>');
    if (label) {
      const x = a.x === b.x ? 250 : a.x === 250 ? b.x : a.x;
      const w = Math.min(200, label.length * 15 + 18);
      links.push('<rect x="' + (x - w / 2) + '" y="' + (mid - 12) + '" width="' + w +
        '" height="24" rx="5" fill="#ffffff"/><text x="' + x + '" y="' + (mid + 5) +
        '" fill="#365a7b" font-size="15">' + label + '</text>');
    }
  }
  return '<svg xmlns="http://www.w3.org/2000/svg" width="500" height="' + height +
    '" font-family="Noto Sans SC" font-size="19" text-anchor="middle"><rect width="500" height="' +
    height + '" fill="#fff"/>' + links.join("") + boxes.join("") + '</svg>';
}

let active = 0;
async function rasterize(svg: string): Promise<Buffer | undefined> {
  if (active >= 2) return;
  active++;
  let worker: Worker | undefined;
  try {
    const extension = import.meta.url.endsWith(".ts") ? "ts" : "js";
    worker = new Worker(new URL("./report-diagram-worker." + extension, import.meta.url), {
      workerData: svg, env: {}, execArgv: [], resourceLimits: { maxOldGenerationSizeMb: 96, stackSizeMb: 4 },
    });
    const task = worker;
    return await new Promise<Buffer | undefined>(resolve => {
      const timer = setTimeout(() => resolve(undefined), 8000);
      task.once("message", (bytes: Uint8Array) => {
        clearTimeout(timer);
        resolve(bytes.length && bytes.length <= 1_800_000 ? Buffer.from(bytes) : undefined);
      });
      task.once("error", () => { clearTimeout(timer); resolve(undefined); });
      task.once("exit", () => { clearTimeout(timer); resolve(undefined); });
    });
  } catch { return; }
  finally { await worker?.terminate(); active--; }
}

// Older prompts sometimes return a bare chain. Only promote a whole, unambiguous
// paragraph or text fence. Never extract arrows from a code example or prose.
function asciiChain(summary: string) {
  let offset = 0;
  for (const segment of splitMarkdownFences(summary)) {
    const start = offset;
    offset += segment.raw.length;
    const fenced = segment.kind === "code_block";
    if (fenced && !/^(?:text|plaintext|ascii)?$/iu.test(segment.language)) continue;
    const parts = fenced ? [segment.body] : segment.raw.split(/(\n[ \t]*\n)/u);
    let index = start;
    for (const part of parts) {
      const from = index;
      index += part.length;
      if (part.length > 1024 || !part.includes("->")) continue;
      const names = part.trim().split(/[ \t]+--?>[ \t]+/u);
      if (names.length < 2 || names.length > 10 || (!fenced && /^(?: {4}|\t)/u.test(part)) ||
        names.some(name => !safeText.test(name) || name.includes("//") || (!fenced && /\s/u.test(name)))) continue;
      const labels = new Map(names.map((name, i) => [String(i), name]));
      const edges = names.slice(1).map((_, i) => ({ from: String(i), to: String(i + 1), label: "" }));
      const leading = fenced ? 0 : part.length - part.trimStart().length;
      return { graph: { labels, edges }, index: from + leading, length: fenced ? segment.raw.length : part.trim().length };
    }
  }
}

interface Diagram {
  summary: string;
  outcome?: ReportDiagramOutcome;
  png?: Buffer | undefined;
  fallback?: string;
  ascii?: string;
  before?: string;
  after?: string;
  fromAscii?: boolean;
}

export function diagramReceipt(diagram: Diagram | undefined, delivered?: "embedded" | "separate" | "image_rejected"):
  { diagram?: ReportDiagramOutcome } {
  if (!diagram) return {};
  if (diagram.outcome) return { diagram: diagram.outcome };
  if (!delivered) return { diagram: "upload_rejected" };
  if (diagram.fromAscii && delivered !== "image_rejected") {
    return { diagram: delivered === "embedded" ? "ascii_embedded" : "ascii_separate" };
  }
  return { diagram: delivered };
}

export async function reportDiagram(summary: string | undefined, problems: number,
  options?: { detailLink?: unknown; issueLinkCard?: string | undefined }, image = true): Promise<Diagram | undefined> {
  if (!problems) return;
  summary = (summary ?? "").replaceAll("\r\n", "\n");
  const match = /^ {0,3}\x60{3}mermaid[ \t]*\n([\s\S]*?)^ {0,3}\x60{3}[ \t]*$/imu.exec(summary);
  const chain = !match && image && summary.includes("->") ? asciiChain(summary) : undefined;
  const start = match?.index ?? chain?.index ?? 0;
  const before = summary.slice(0, start);
  const after = summary.slice(start + (match?.[0].length ?? chain?.length ?? 0));
  const plain = (before + after).trim();
  if (options?.detailLink && options.issueLinkCard !== "full") return { summary: plain, outcome: "linked_brief" };
  if (!match && !chain) return { summary, outcome: image ? "missing_source" : "text_only" };
  const graph = match ? parse(match[1]!) : chain?.graph;
  if (!graph) {
    const source = match![1]!;
    const safe = Buffer.byteLength(source) <= 3072 && !/[<>%{}@]|:\/\/|\bclick\b/iu.test(source.replaceAll("-->", ""));
    return { summary: safe ? degradeMermaidBlocksToText(summary) : plain, outcome: image ? "unsupported_source" : "text_only" };
  }
  const ascii = graph.edges.map(edge => graph.labels.get(edge.from) + " -> " +
    (edge.label ? "(" + edge.label + ") " : "") + graph.labels.get(edge.to)).join("\n");
  const fallback = chain ? summary : (before + ascii + after).trim();
  if (!image) return { summary: fallback, outcome: "text_only" };
  // Only shape the supported CJK/Latin repertoire. Preserve other scripts as readable text.
  const supported = (text: string) => /^[\u0020-\u007e\u3000-\u30ff\u4e00-\u9fff\uff00-\uffef]*$/u.test(text);
  const svg = [...graph.labels.values()].every(supported) && graph.edges.every(edge => supported(edge.label)) && layout(graph);
  if (!svg) return { summary: fallback, outcome: "unsupported_layout" };
  const png = await rasterize(svg);
  if (!png) return { summary: fallback, outcome: "render_failed" };
  return { summary: plain, png, fallback, ascii, before, after, fromAscii: Boolean(chain) };
}

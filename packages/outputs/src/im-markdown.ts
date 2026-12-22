import { fixAndValidateMarkdown } from "@aicr/core";
import { mapMarkdownLinks, normalizeSocialImMarkdown, splitMarkdownCode, splitMarkdownFences } from "./markdown-code.js";

const FENCE_LINE_RE = /^(\s{0,3})(`{3,}|~{3,})/u;

interface Segment {
  readonly kind: "text" | "code";
  readonly value: string;
}

function splitByFences(content: string): Segment[] {
  const segments: Segment[] = [];
  const lines = content.split("\n");
  let buffer: string[] = [];
  let inFence = false;
  let fenceMarker: string | undefined;

  function flushAs(kind: "text" | "code"): void {
    if (buffer.length === 0) return;
    segments.push({ kind, value: buffer.join("\n") });
    buffer = [];
  }

  for (const line of lines) {
    const fenceMatch = FENCE_LINE_RE.exec(line);
    if (!inFence && fenceMatch && fenceMatch[2]) {
      flushAs("text");
      fenceMarker = fenceMatch[2][0];
      buffer.push(line);
      inFence = true;
    } else if (inFence && fenceMatch && fenceMatch[2] && fenceMatch[2].startsWith(fenceMarker ?? "")) {
      buffer.push(line);
      flushAs("code");
      inFence = false;
      fenceMarker = undefined;
    } else {
      buffer.push(line);
    }
  }

  flushAs(inFence ? "code" : "text");
  return segments;
}

function applyTextTransform(content: string, transform: (text: string) => string): string {
  if (!content.includes("```") && !content.includes("~~~")) {
    return transform(content);
  }

  const segments = splitByFences(content);
  return segments
    .map((segment) => (segment.kind === "text" ? transform(segment.value) : segment.value))
    .join("\n");
}

const MERMAID_HEADER_RE = /^(?:flowchart|graph|sequenceDiagram|classDiagram|erDiagram|stateDiagram(?:-v2)?|direction|end)\b/iu;
const MERMAID_STYLE_RE = /^(?:classDef|style|linkStyle|click|class|accTitle|accDescr)\b/iu;
const MERMAID_PARTICIPANT_RE = /^(?:participant|actor)\s+([A-Za-z0-9_.-]+)(?:\s+as\s+(.+))?$/iu;
const MERMAID_SUBGRAPH_RE = /^subgraph\s+(?:[A-Za-z0-9_.-]+\s*\[\s*(?:"([^"]*)"|'([^']*)'|([^\]]+))\s*\]|"([^"]*)"|'([^']*)'|(.+))$/iu;
const MERMAID_SEQ_EDGE_RE = /^([A-Za-z0-9_.]+(?:-[A-Za-z0-9_.]+)*)\s*(-->>|->>|-->|->)\s*[+-]?([A-Za-z0-9_.]+(?:-[A-Za-z0-9_.]+)*)\s*:\s*(.+)$/u;
const MERMAID_NODE_SHAPES: readonly RegExp[] = [
  /^([A-Za-z0-9_.-]+)\s*\[\[\s*(?:"([^"]*)"|'([^']*)'|([^\]]+))\s*\]\]$/u,
  /^([A-Za-z0-9_.-]+)\s*\[\(\s*(?:"([^"]*)"|'([^']*)'|([^)]+))\s*\)\]$/u,
  /^([A-Za-z0-9_.-]+)\s*\(\[\s*(?:"([^"]*)"|'([^']*)'|([^\]]+))\s*\]\)$/u,
  /^([A-Za-z0-9_.-]+)\s*\(\(\s*(?:"([^"]*)"|'([^']*)'|([^)]+))\s*\)\)$/u,
  /^([A-Za-z0-9_.-]+)\s*\[\s*(?:"([^"]*)"|'([^']*)'|([^\]]+))\s*\]$/u,
  /^([A-Za-z0-9_.-]+)\s*\(\s*(?:"([^"]*)"|'([^']*)'|([^)]+))\s*\)$/u,
  /^([A-Za-z0-9_.-]+)\s*\{\s*(?:"([^"]*)"|'([^']*)'|([^}]+))\s*\}$/u,
];

function cleanMermaidLabel(raw: string): string {
  return raw
    .replace(/<br\s*\/?>/giu, " / ")
    .replace(/\\n/gu, " / ")
    .replace(/\s+/gu, " ")
    .trim();
}

// Share token boundaries with the offline renderer. It separately validates
// identifiers, labels and edge types before constructing any graphics.
export function flowchartNode(expr: string) {
  const cleaned = expr.trim().replace(/:::[A-Za-z0-9_-]+$/u, "").trim();
  for (const pattern of MERMAID_NODE_SHAPES) {
    const match = pattern.exec(cleaned);
    if (match) return { id: match[1]!, label: match[2] ?? match[3] ?? match[4] };
  }
  return { id: cleaned, label: undefined };
}

function parseMermaidNode(expr: string, labels: Map<string, string>): string {
  const { id, label } = flowchartNode(expr);
  if (label === undefined) return labels.get(id) ?? id;
  const text = cleanMermaidLabel(label);
  if (text) labels.set(id, text);
  return text || id;
}

type FlowchartPart =
  | { readonly kind: "node"; readonly value: string }
  | { readonly kind: "edge"; readonly value: string; readonly operator: string; readonly label: string };

export function splitFlowchartChain(line: string): FlowchartPart[] | undefined {
  const parts: FlowchartPart[] = [];
  let cursor = 0;
  let tokenStart = 0;
  let depth = 0;
  let inQuote: string | undefined;

  const edgePatterns = [
    /^(<-->|-->|-\.->|==>|---)\s*\|([^|]+)\|/u,
    /^(--)\s+(.+?)\s+-->/u,
    /^(-\.)\s+(.+?)\s+\.->/u,
    /^(==)\s+(.+?)\s+==>/u,
    /^(<-->|-->|-\.->|==>|---)/u,
  ];

  while (cursor < line.length) {
    const ch = line[cursor]!;
    if (inQuote) {
      if (ch === "\\" && cursor + 1 < line.length) {
        cursor += 2;
        continue;
      }
      if (ch === inQuote) inQuote = undefined;
      cursor += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
      cursor += 1;
      continue;
    }
    if (ch === "[" || ch === "(" || ch === "{") {
      depth += 1;
      cursor += 1;
      continue;
    }
    if (ch === "]" || ch === ")" || ch === "}") {
      depth = Math.max(0, depth - 1);
      cursor += 1;
      continue;
    }
    if (depth === 0) {
      const rest = line.slice(cursor);
      let matched: RegExpExecArray | null = null;
      for (const pattern of edgePatterns) {
        matched = pattern.exec(rest);
        if (matched) break;
      }
      if (matched) {
        const nodeText = line.slice(tokenStart, cursor).trim();
        if (!nodeText) return undefined;
        const operator = matched[1]!;
        const label = matched[2] ?? "";
        const value = label ? " --[" + cleanMermaidLabel(label) + "]--> "
          : operator === "<-->" ? " <-> " : operator === "---" ? " -- " : " -> ";
        parts.push({ kind: "node", value: nodeText });
        parts.push({ kind: "edge", value, operator, label });
        cursor += matched[0].length;
        tokenStart = cursor;
        continue;
      }
    }
    cursor += 1;
  }

  if (parts.length === 0) return undefined;
  const tail = line.slice(tokenStart).trim();
  if (!tail) return undefined;
  parts.push({ kind: "node", value: tail });
  return parts;
}

function mermaidBodyToCompactText(body: string): string[] {
  const rawLines = body
    .replace(/\r\n/gu, "\n")
    .split("\n")
    .map((line) => line.replace(/%%.*$/u, "").trim().replace(/;+$/u, "").trim())
    .filter((line) => line.length > 0);

  const labels = new Map<string, string>();
  // Pass 1: collect participant aliases and standalone/inline node labels.
  for (const line of rawLines) {
    if (MERMAID_HEADER_RE.test(line) || MERMAID_STYLE_RE.test(line)) continue;
    const participant = MERMAID_PARTICIPANT_RE.exec(line);
    if (participant) {
      labels.set(participant[1]!, cleanMermaidLabel(participant[2] ?? participant[1]!));
      continue;
    }
    const chain = splitFlowchartChain(line);
    if (chain) {
      for (const part of chain) {
        if (part.kind === "node") parseMermaidNode(part.value, labels);
      }
      continue;
    }
    parseMermaidNode(line, labels);
  }

  // Pass 2: render compact subgraphs, edges, and sequence interactions.
  const out: string[] = [];
  for (const line of rawLines) {
    if (MERMAID_HEADER_RE.test(line) || MERMAID_STYLE_RE.test(line) || MERMAID_PARTICIPANT_RE.test(line)) {
      continue;
    }
    const sub = MERMAID_SUBGRAPH_RE.exec(line);
    if (sub) {
      const title = cleanMermaidLabel(sub[1] ?? sub[2] ?? sub[3] ?? sub[4] ?? sub[5] ?? sub[6] ?? "");
      if (title) out.push(`[${title}]`);
      continue;
    }
    const seq = MERMAID_SEQ_EDGE_RE.exec(line);
    if (seq) {
      const from = labels.get(seq[1]!) ?? seq[1]!;
      const arrow = seq[2]!.startsWith("--") ? "-->" : "->";
      const to = labels.get(seq[3]!) ?? seq[3]!;
      const msg = cleanMermaidLabel(seq[4]!);
      out.push(`${from} ${arrow} ${to}: ${msg}`);
      continue;
    }
    const chain = splitFlowchartChain(line);
    if (chain) {
      const rendered = chain
        .map((part) => (part.kind === "node" ? parseMermaidNode(part.value, labels) : part.value))
        .join("");
      if (rendered) out.push(rendered);
    }
  }

  if (out.length > 0) return out;
  // Fallback for diagram types without standard arrows (e.g. erDiagram/classDiagram):
  // retain trimmed non-directive lines so no context is silently dropped.
  return rawLines.filter((line) => !MERMAID_HEADER_RE.test(line) && !MERMAID_STYLE_RE.test(line));
}

/**
 * Convert fenced `mermaid` blocks into compact plain-text flow diagrams for IM
 * channels that cannot render Mermaid syntax and enforce strict payload limits.
 * Non-Mermaid code blocks and prose remain untouched.
 */
export function degradeMermaidBlocksToText(
  content: string,
  options: { readonly fenced?: boolean } = {},
): string {
  if (!/mermaid/iu.test(content)) return content;
  const fenced = options.fenced !== false;
  return splitMarkdownFences(content)
    .map((segment) => {
      if (segment.kind !== "code_block" || segment.language.toLowerCase() !== "mermaid") {
        return segment.raw;
      }
      const lines = mermaidBodyToCompactText(segment.body);
      if (lines.length === 0) return "";
      const sanitized = lines.map((line) => line.replace(/`{3,}/gu, "'''"));
      if (!fenced) {
        return sanitized.map((line) => `> ${line}`).join("\n");
      }
      return `\`\`\`text\n${sanitized.join("\n")}\n\`\`\``;
    })
    .join("");
}

// ---- Feishu / Lark ----

// Feishu interactive-card Markdown supports a broad subset ONLY when the card
// uses the JSON 2.0 schema (`card.schema = "2.0"`, elements under
// `card.body.elements`). With 2.0 it renders headings, bold/italic/strikethrough,
// links, images, dividers, ordered/unordered lists, blockquotes, tables, fenced
// code blocks WITH language-based syntax highlighting (```cpp …), and inline
// code (`code`). Under the legacy 1.0 schema inline code and highlighting do
// NOT render (single backticks show literally), which is why AICR sends 2.0.
// TABLE_DIVIDER_RE / TABLE_ROW_RE stay shared with the other IM transformers.

const TABLE_DIVIDER_RE = /^\|[\s\-:|]+\|$/mu;
const TABLE_ROW_RE = /^\|.+\|$/mu;

/**
 * Normalize Markdown for the Feishu interactive-card Markdown component.
 *
 * Because Feishu JSON 2.0 cards render headings, lists, blockquotes, tables,
 * inline code and fenced code blocks natively, no element degradation is
 * applied. Only trailing spaces / consecutive blank lines are cleaned via
 * {@link fixAndValidateMarkdown}. Callers MUST send the card with
 * `schema: "2.0"` or inline code / highlighting will not render.
 */
export function toFeishuMarkdown(content: string): string {
  const fixed = fixAndValidateMarkdown(degradeMermaidBlocksToText(content, { fenced: true }));
  return fixed.replace(/\n{3,}/gu, "\n\n").trim();
}

// ---- WeCom ----

// WeCom webhook "markdown" type supports: headings, bold, links, inline-code, quotes, font-colour.
// Does NOT support: code blocks, lists, tables, italics, horizontal rules.
// WeCom "markdown_v2" supports almost full standard Markdown but drops @mentions and font colours.
// We keep the conservative "markdown" type and only degrade elements that break readability.

function wecomFixTables(text: string): string {
  const lines = text.split("\n");
  const out: string[] = [];
  let inTable = false;
  let tableRows: string[] = [];

  function flushTable(): void {
    if (tableRows.length === 0) return;
    const dataRows = tableRows.filter((row) => !TABLE_DIVIDER_RE.test(row));
    for (const row of dataRows) {
      const cells = row
        .split("|")
        .map((c) => c.trim())
        .filter((c) => c.length > 0);
      if (cells.length > 0) {
        out.push(cells.join("  ·  "));
      }
    }
    tableRows = [];
  }

  for (const line of lines) {
    if (TABLE_ROW_RE.test(line)) {
      inTable = true;
      tableRows.push(line);
    } else {
      if (inTable) {
        flushTable();
        inTable = false;
      }
      out.push(line);
    }
  }
  if (inTable) {
    flushTable();
  }

  return out.join("\n");
}

/**
 * Convert standard Markdown into WeCom webhook Markdown subset.
 *
 * Transformations applied:
 * - Tables → plain-text rows (WeCom markdown does not render tables)
 * - Trailing spaces / consecutive blank lines cleaned via {@link fixAndValidateMarkdown}
 *
 * Headings, bold, links, inline code and quotes are left as-is because
 * WeCom `msgtype=markdown` already renders them correctly.
 */
export function toWeComMarkdown(content: string): string {
  const fixed = fixAndValidateMarkdown(degradeMermaidBlocksToText(content, { fenced: false }));
  const transformed = applyTextTransform(fixed, (text) => wecomFixTables(text));
  return transformed.trim();
}

// ---- DingTalk ----

// DingTalk custom-robot markdown supports: headings, bold, italic, links, images,
// inline-code, code blocks, ordered/unordered lists, quotes, divider.
// Does NOT support: tables.

function dingtalkFixTables(text: string): string {
  const lines = text.split("\n");
  const out: string[] = [];
  let inTable = false;
  let tableRows: string[] = [];

  function flushTable(): void {
    if (tableRows.length === 0) return;
    const dataRows = tableRows.filter((row) => !TABLE_DIVIDER_RE.test(row));
    for (const row of dataRows) {
      const cells = row
        .split("|")
        .map((c) => c.trim())
        .filter((c) => c.length > 0);
      if (cells.length > 0) {
        out.push("- " + cells.join("  ·  "));
      }
    }
    tableRows = [];
  }

  for (const line of lines) {
    if (TABLE_ROW_RE.test(line)) {
      inTable = true;
      tableRows.push(line);
    } else {
      if (inTable) {
        flushTable();
        inTable = false;
      }
      out.push(line);
    }
  }
  if (inTable) {
    flushTable();
  }

  return out.join("\n");
}

/**
 * Convert standard Markdown into DingTalk robot Markdown subset.
 *
 * Transformations applied:
 * - Tables → plain-text list rows (DingTalk markdown does not render tables)
 * - Trailing spaces / consecutive blank lines cleaned via {@link fixAndValidateMarkdown}
 */
export function toDingTalkMarkdown(content: string): string {
  const fixed = fixAndValidateMarkdown(degradeMermaidBlocksToText(content, { fenced: true }));
  const transformed = applyTextTransform(fixed, (text) => dingtalkFixTables(text));
  return transformed.trim();
}

// ---- Slack ----

// Slack mrkdwn is NOT standard Markdown.
// Supported: *bold*, _italic_, `code`, ```code blocks```, <url|label> links,
// > quotes, - lists, --- divider.
// Does NOT support: headings (#), [text](url) links, tables.

const SLACK_HEADING_RE = /^(#{1,6})[ \t]+(.+)$/gmu;
const SLACK_BLOCKQUOTE_RE = /^(?:>|&gt;)[ \t]?(.*)$/gmu;

function slackFixLinks(text: string): string {
  return mapMarkdownLinks(text, ({ label, url }) => {
    try {
      const parsed = new URL(url.replace(/&amp;/gu, "&"));
      if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password || /[<>|\s]/u.test(url)) return label;
      return `<${url}|${label.replace(/\|/gu, "¦")}>`;
    } catch { return label; }
  });
}

function slackFixHeadings(text: string): string {
  return text.replace(SLACK_HEADING_RE, (_match, _hashes: string, title: string) => {
    return `*${title.trim()}*`;
  });
}

function slackFixBlockquotes(text: string): string {
  return text.replace(SLACK_BLOCKQUOTE_RE, (_match, content: string) => {
    const trimmed = content.trim();
    if (!trimmed) return "";
    return `_${trimmed}_`;
  });
}

function slackFixTables(text: string): string {
  const lines = text.split("\n");
  const out: string[] = [];
  let inTable = false;
  let tableRows: string[] = [];

  function flushTable(): void {
    if (tableRows.length === 0) return;
    const dataRows = tableRows.filter((row) => !TABLE_DIVIDER_RE.test(row));
    for (const row of dataRows) {
      const cells = row
        .split("|")
        .map((c) => c.trim())
        .filter((c) => c.length > 0);
      if (cells.length > 0) {
        out.push(cells.join("  ·  "));
      }
    }
    tableRows = [];
  }

  for (const line of lines) {
    if (TABLE_ROW_RE.test(line)) {
      inTable = true;
      tableRows.push(line);
    } else {
      if (inTable) {
        flushTable();
        inTable = false;
      }
      out.push(line);
    }
  }
  if (inTable) {
    flushTable();
  }

  return out.join("\n");
}

/**
 * Convert standard Markdown into Slack mrkdwn subset.
 *
 * Transformations applied:
 * - Headings (`# …` → `*…*`)
 * - Links (`[text](url)` → `<url|text>`)
 * - Blockquotes (`> …` → `_…_`)
 * - Tables → plain-text rows
 * - Prose whitespace and internal metadata normalized without rewriting code
 */
export function toSlackMarkdown(content: string): string {
  const escape = (text: string) => text.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;");
  const inline = (text: string): string => text.replace(
    /(?<!`)(`+)([^\n]*?)\1(?!`)|\*\*([^*]+)\*\*/gu,
    (match, code: string | undefined, _body: string | undefined, bold: string | undefined) => {
      if (code !== undefined) return match;
      return inline(bold!).split("\n").map(line => line ? `*${line}*` : "").join("\n");
    },
  );
  // Protect inline source as well as fences; Slack does not interpret fence language labels.
  return splitMarkdownFences(
    degradeMermaidBlocksToText(normalizeSocialImMarkdown(content), { fenced: true }),
  ).map(segment => {
    if (segment.kind === "code_block") return escape(segment.raw.replace(/^( {0,3})(`{3,}|~{3,})[^\n]*\n/u, "$1$2\n"));
    let t = splitMarkdownCode(inline(escape(segment.raw)))
      .map(part => part.kind === "text" ? slackFixLinks(part.raw) : part.raw)
      .join("");
    t = slackFixHeadings(t);
    t = slackFixBlockquotes(t);
    t = slackFixTables(t);
    return t;
  }).join("");
}

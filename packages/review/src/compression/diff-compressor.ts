import type { Call } from "@aicr/plugin-sdk";
import type { ModelProvider } from "@aicr/plugin-sdk/contracts/model";

export interface DiffHunkLine {
  readonly kind: "add" | "delete" | "context" | "no_newline";
  readonly content: string;
}

export interface DiffHunk {
  readonly oldStart: number;
  readonly oldLines: number;
  readonly newStart: number;
  readonly newLines: number;
  readonly section?: string;
  readonly lines: readonly DiffHunkLine[];
}

export interface DiffFile {
  readonly oldPath?: string;
  readonly newPath?: string;
  readonly status: "added" | "modified" | "deleted" | "renamed" | "copied";
  readonly rawHeaders?: readonly string[];
  readonly hunks: readonly DiffHunk[];
}

export interface ParsedDiffDocument {
  readonly files: readonly DiffFile[];
}

export interface CompressionModelInfo {
  readonly providerKind: string;
  readonly modelId: string;
  readonly contextWindow?: number;
}

export interface CompressionConfig {
  readonly triggerTokens?: number;
  readonly maxInputRatio?: number;
  readonly keepHunksTopK?: number;
  readonly contextLines?: number;
  readonly perModelOverrides?: Readonly<Record<string, { readonly triggerTokens?: number }>>;
}

export interface ScoredHunk {
  readonly fileIndex: number;
  readonly hunkIndex: number;
  readonly score: number;
}

export interface CompressionResult {
  readonly compressed: boolean;
  readonly compactDiff: string;
  readonly selectedHunks: readonly ScoredHunk[];
  readonly originalTokenEstimate: number;
  readonly compressedTokenEstimate: number;
}

interface PerFileSummary {
  readonly fileIndex: number;
  readonly filePath: string;
  readonly summary: string;
  readonly highRisk: boolean;
  readonly totalHunks: number;
}

export const MAX_DIFF_SUMMARY_REQUESTS = 16;

const SECURITY_KEYWORDS = [
  "auth", "token", "secret", "password", "credential", "permission", "role", "access",
  "authorize", "authenticate", "crypto", "encrypt", "decrypt", "hash", "sign", "verify",
  "salt", "csrf", "xss", "injection", "sanitize", "escape", "validate", "sandbox",
];

const HIGH_RISK_EXTENSIONS = new Set([".sql", ".sh", ".bash", ".ps1", ".tf", ".hcl", ".yaml", ".yml", ".toml"]);

/**
 * CJK-aware prompt token estimator: CJK ideographs count ~1.5 chars/token,
 * ASCII / Latin code counts ~4 chars/token.
 */
export function estimatePromptTokenCount(text: string): number {
  if (!text) return 0;
  let cjkChars = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjkChars += 1;
    }
  }
  const otherChars = text.length - cjkChars;
  return Math.ceil(cjkChars / 1.5 + otherChars / 4);
}

function getFilePath(file: DiffFile): string {
  return file.newPath ?? file.oldPath ?? "(unknown)";
}

function getFileExtension(file: DiffFile): string {
  const path = getFilePath(file);
  const dotIndex = path.lastIndexOf(".");
  return dotIndex >= 0 ? path.slice(dotIndex).toLowerCase() : "";
}

function scoreSecurityKeywords(text: string): number {
  const lower = text.toLowerCase();
  let count = 0;
  for (const keyword of SECURITY_KEYWORDS) {
    const matches = lower.match(new RegExp(`\\b${keyword}\\b`, "giu"));
    if (matches) count += matches.length;
  }
  return count;
}

function scoreHunk(file: DiffFile, hunk: DiffHunk): number {
  let score = 0;
  const addCount = hunk.lines.filter((l) => l.kind === "add").length;
  const deleteCount = hunk.lines.filter((l) => l.kind === "delete").length;
  score += (addCount + deleteCount) * 0.05;
  score += scoreSecurityKeywords(hunk.lines.map((l) => l.content).join("\n")) * 2;
  const commentPattern = /^\s*\/\/|^\s*#|^\s*--|^\s*\/\*|^\s*\*|^\s*<!--/u;
  const nonComment = hunk.lines.filter((l) => !commentPattern.test(l.content) && l.kind !== "no_newline");
  score += (hunk.lines.length > 0 ? nonComment.length / hunk.lines.length : 0) * 0.5;
  if (HIGH_RISK_EXTENSIONS.has(getFileExtension(file))) score += 1;
  return score;
}

function formatHunkCompact(hunk: DiffHunk, contextLines: number): string {
  const section = hunk.section ? ` ${hunk.section}` : "";
  let result = `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@${section}\n`;
  const maxContextLines = Math.max(0, Math.floor(contextLines));
  let lineCount = 0;
  for (const line of hunk.lines) {
    if (line.kind === "context" && lineCount >= maxContextLines) {
      if (result.endsWith("...\n")) continue;
      result += "...\n";
      continue;
    }
    const prefix = line.kind === "add" ? "+" : line.kind === "delete" ? "-" : " ";
    result += `${prefix}${line.content}\n`;
    lineCount = line.kind === "context" ? lineCount + 1 : 0;
  }
  return result;
}

function resolveCompressionTokenLimit(model: CompressionModelInfo, config: CompressionConfig): number {
  const triggerTokens =
    config.perModelOverrides?.[`${model.providerKind}:${model.modelId}`]?.triggerTokens ??
    config.triggerTokens ??
    131_072;
  if (!model.contextWindow) return triggerTokens;
  const maxInputRatio = config.maxInputRatio ?? 0.6;
  return Math.min(triggerTokens, Math.max(1, Math.floor(model.contextWindow * maxInputRatio)));
}

export function shouldTriggerCompression(
  tokenEstimate: number,
  model: CompressionModelInfo,
  config: CompressionConfig,
): boolean {
  return tokenEstimate > resolveCompressionTokenLimit(model, config);
}

export function scoreAndSelectHunks(diff: ParsedDiffDocument, keepTopK: number): ScoredHunk[] {
  const allHunks: ScoredHunk[] = [];
  for (let fi = 0; fi < diff.files.length; fi += 1) {
    const file = diff.files[fi]!;
    for (let hi = 0; hi < file.hunks.length; hi += 1) {
      allHunks.push({ fileIndex: fi, hunkIndex: hi, score: scoreHunk(file, file.hunks[hi]!) });
    }
  }
  allHunks.sort((a, b) => b.score - a.score);
  return allHunks.slice(0, keepTopK);
}

export function buildCompactedDiff(
  diff: ParsedDiffDocument,
  summaries: readonly PerFileSummary[],
  selectedHunks: readonly ScoredHunk[],
  contextLines: number,
): string {
  const selectedSet = new Set(selectedHunks.map((h) => `${h.fileIndex}:${h.hunkIndex}`));
  const lines: string[] = ["Compressed diff (summaries + selected hunks):\n"];
  for (let fi = 0; fi < summaries.length; fi += 1) {
    const summary = summaries[fi];
    const file = diff.files[fi];
    if (!summary || !file) continue;
    lines.push(`## ${summary.filePath} [${file.status}]`);
    lines.push(`> ${summary.summary}`);
    lines.push("");
    let hunkSelected = false;
    for (let hi = 0; hi < file.hunks.length; hi += 1) {
      if (selectedSet.has(`${fi}:${hi}`)) {
        lines.push(formatHunkCompact(file.hunks[hi]!, contextLines));
        hunkSelected = true;
      }
    }
    if (!hunkSelected && file.hunks.length > 0) lines.push("(no hunks selected for this file)\n");
  }
  return lines.join("\n");
}

function truncateToTokenBudget(text: string, budgetTokens: number): string {
  if (estimatePromptTokenCount(text) <= budgetTokens) return text;
  const marker = "\n\n[truncated to fit compression token budget]\n";
  if (estimatePromptTokenCount(marker) > budgetTokens) return "";
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (estimatePromptTokenCount(`${text.slice(0, mid).trimEnd()}${marker}`) <= budgetTokens) low = mid;
    else high = mid - 1;
  }
  return `${text.slice(0, low).trimEnd()}${marker}`;
}

export interface CompressDiffOptions {
  readonly diff: ParsedDiffDocument;
  readonly promptText: string;
  readonly model: CompressionModelInfo;
  readonly config: CompressionConfig;
  readonly summarizeModelRef: string;
  readonly summarizeProvider: ModelProvider;
  readonly call: Call;
}

export async function compressDiff(options: CompressDiffOptions): Promise<CompressionResult> {
  const { diff, promptText, model, config, summarizeModelRef, summarizeProvider, call } = options;
  const originalTokenEstimate = estimatePromptTokenCount(promptText);
  if (!shouldTriggerCompression(originalTokenEstimate, model, config)) {
    return {
      compressed: false,
      compactDiff: promptText,
      selectedHunks: [],
      originalTokenEstimate,
      compressedTokenEstimate: originalTokenEstimate,
    };
  }

  const keepTopK = config.keepHunksTopK ?? 30;
  const contextLines = config.contextLines ?? 5;
  const limit = resolveCompressionTokenLimit(model, config);
  const selectedHunks = scoreAndSelectHunks(diff, keepTopK);

  const orderedFiles = diff.files
    .map((file, fileIndex) => ({
      file,
      fileIndex,
      score: file.hunks.reduce((hi, h) => Math.max(hi, scoreHunk(file, h)), 0),
    }))
    .sort((a, b) => b.score - a.score || a.fileIndex - b.fileIndex);

  const summaries: PerFileSummary[] = [];
  let callsMade = 0;
  for (const { file, fileIndex } of orderedFiles) {
    const filePath = getFilePath(file);
    const fallback: PerFileSummary = { fileIndex, filePath, summary: "", highRisk: false, totalHunks: file.hunks.length };
    if (file.hunks.length === 0) {
      summaries[fileIndex] = { ...fallback, summary: `[${file.status}] ${filePath}: empty or binary change.` };
      continue;
    }
    if (callsMade >= MAX_DIFF_SUMMARY_REQUESTS) {
      summaries[fileIndex] = { ...fallback, summary: `${file.hunks.length} changed hunk(s) · no model summary` };
      continue;
    }
    callsMade += 1;
    try {
      const reply = await summarizeProvider.complete(
        {
          modelRef: summarizeModelRef,
          purpose: "diff_summary",
          messages: [
            { role: "system", content: "Summarize the diff risk concisely as JSON {impact,desc,dangers,highRisk}." },
            { role: "user", content: `File: ${filePath} (${file.status})\n${file.hunks.map((h) => formatHunkCompact(h, 2)).join("").slice(0, 6000)}` },
          ],
          limits: { maxTokens: 256, currency: "USD" },
        },
        call,
      );
      let parsed: Record<string, unknown> | undefined;
      try {
        const m = /\{[\s\S]*\}/u.exec(reply.content);
        if (m) parsed = JSON.parse(m[0]) as Record<string, unknown>;
      } catch {
        parsed = undefined;
      }
      const impact = typeof parsed?.["impact"] === "string" ? parsed["impact"] : "low";
      const desc = typeof parsed?.["desc"] === "string" ? parsed["desc"] : `Changes in ${filePath}`;
      const dangers = Array.isArray(parsed?.["dangers"]) ? parsed["dangers"].map(String) : [];
      summaries[fileIndex] = {
        ...fallback,
        summary: `[${impact.toUpperCase()}] ${desc}${dangers.length > 0 ? ` | Risks: ${dangers.join("; ")}` : ""}`,
        highRisk: parsed?.["highRisk"] === true || impact === "high",
      };
    } catch {
      summaries[fileIndex] = { ...fallback, summary: `[${file.status}] ${filePath}: (summary unavailable)` };
    }
  }

  let retainedHunks = [...selectedHunks];
  let retainedContextLines = Math.max(0, Math.floor(contextLines));
  let compactDiff = buildCompactedDiff(diff, summaries, retainedHunks, retainedContextLines);
  let tokenEstimate = estimatePromptTokenCount(compactDiff);
  while (tokenEstimate > limit && (retainedContextLines > 0 || retainedHunks.length > 0)) {
    if (retainedContextLines > 0) retainedContextLines -= 1;
    else retainedHunks = retainedHunks.slice(0, -1);
    compactDiff = buildCompactedDiff(diff, summaries, retainedHunks, retainedContextLines);
    tokenEstimate = estimatePromptTokenCount(compactDiff);
  }
  if (tokenEstimate > limit) {
    compactDiff = truncateToTokenBudget(compactDiff, limit);
    tokenEstimate = estimatePromptTokenCount(compactDiff);
  }
  return {
    compressed: true,
    compactDiff,
    selectedHunks: retainedHunks,
    originalTokenEstimate,
    compressedTokenEstimate: tokenEstimate,
  };
}

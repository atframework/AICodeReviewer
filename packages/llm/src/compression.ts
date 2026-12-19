import { fileURLToPath } from "node:url";
import { estimatePromptTokens, loadSystemPromptTemplateSync, renderPromptTemplate } from "@aicr/core";
import type {
	ParsedDiff,
	ParsedDiffFile,
	ParsedDiffHunk,
} from "@aicr/vcs";

import type { ChatCompletionClient, ChatCompletionInput, ModelSpec } from "./index.js";

const DIFF_SUMMARY_PROMPT_TEMPLATE = loadSystemPromptTemplateSync(fileURLToPath(
	new URL("../../../prompts/system/diff-summary.system.md", import.meta.url),
));

export interface CompressionConfig {
	readonly triggerTokens?: number;
	readonly maxInputRatio?: number;
	readonly keepHunksTopK?: number;
	readonly contextLines?: number;
	readonly summarizeModelRole?: string;
	readonly perModelOverrides?: Readonly<Record<string, { readonly triggerTokens?: number }>>;
}

export interface CompressionInput {
	readonly diff: ParsedDiff;
	readonly promptText: string;
	readonly model: ModelSpec;
	readonly config: CompressionConfig;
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

const SECURITY_KEYWORDS = [
	"auth",
	"token",
	"secret",
	"password",
	"credential",
	"permission",
	"role",
	"access",
	"authorize",
	"authenticate",
	"crypto",
	"encrypt",
	"decrypt",
	"hash",
	"sign",
	"verify",
	"salt",
	"csrf",
	"xss",
	"injection",
	"sanitize",
	"escape",
	"validate",
	"sandbox",
];

const HIGH_RISK_EXTENSIONS = new Set([
	".sql",
	".sh",
	".bash",
	".ps1",
	".tf",
	".hcl",
	".yaml",
	".yml",
	".toml",
]);
export const MAX_DIFF_SUMMARY_REQUESTS = 16;

function getFilePath(file: ParsedDiffFile): string {
	return file.newPath ?? file.oldPath ?? "(unknown)";
}

function getFileExtension(file: ParsedDiffFile): string {
	const path = getFilePath(file);
	const dotIndex = path.lastIndexOf(".");
	return dotIndex >= 0 ? path.slice(dotIndex).toLowerCase() : "";
}

function scoreSecurityKeywords(text: string): number {
	const lower = text.toLowerCase();
	let count = 0;
	for (const keyword of SECURITY_KEYWORDS) {
		const regex = new RegExp(`\\b${keyword}\\b`, "giu");
		const matches = lower.match(regex);
		if (matches) {
			count += matches.length;
		}
	}
	return count;
}

function scoreHunk(
	file: ParsedDiffFile,
	hunk: ParsedDiffHunk,
): number {
	let score = 0;

	const addCount = hunk.lines.filter((l) => l.kind === "add").length;
	const deleteCount = hunk.lines.filter((l) => l.kind === "delete").length;
	score += (addCount + deleteCount) * 0.05;

	const addedLines = hunk.lines.filter((l) => l.kind === "add").map((l) => l.content).join("\n");
	const deletedLines = hunk.lines.filter((l) => l.kind === "delete").map((l) => l.content).join("\n");
	const contextLines = hunk.lines.filter((l) => l.kind === "context").map((l) => l.content).join("\n");

	const securityScore = scoreSecurityKeywords(addedLines + "\n" + deletedLines + "\n" + contextLines);
	score += securityScore * 2;

	const commentPattern = /^\s*\/\/|^\s*#|^\s*--|^\s*\/\*|^\s*\*|^\s*<!--/u;
	const nonCommentLines = hunk.lines.filter(
		(l) => !commentPattern.test(l.content) && l.kind !== "no_newline",
	);
	const nonCommentRatio = hunk.lines.length > 0 ? nonCommentLines.length / hunk.lines.length : 0;
	score += nonCommentRatio * 0.5;

	if (HIGH_RISK_EXTENSIONS.has(getFileExtension(file))) {
		score += 1;
	}

	return score;
}

function formatHunkCompact(hunk: ParsedDiffHunk, contextLines: number): string {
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

		const prefix =
			line.kind === "add"
				? "+"
				: line.kind === "delete"
					? "-"
					: " ";
		result += `${prefix}${line.content}\n`;

		if (line.kind !== "context") {
			lineCount = 0;
		} else {
			lineCount += 1;
		}
	}

	return result;
}

export function estimatePromptTokenCount(text: string): number {
	return estimatePromptTokens(text);
}

function getConfiguredTriggerTokens(model: ModelSpec, config: CompressionConfig): number {
	const modelOverride = config.perModelOverrides?.[`${model.providerKind}:${model.modelId}`];
	return modelOverride?.triggerTokens ?? config.triggerTokens ?? 131072;
}

function resolveCompressionTokenLimit(model: ModelSpec, config: CompressionConfig): number {
	const triggerTokens = getConfiguredTriggerTokens(model, config);
	if (!model.contextWindow) {
		return triggerTokens;
	}

	const maxInputRatio = config.maxInputRatio ?? 0.6;
	const modelWindowLimit = Math.max(1, Math.floor(model.contextWindow * maxInputRatio));
	return Math.min(triggerTokens, modelWindowLimit);
}

function truncateToTokenBudget(text: string, budgetTokens: number): string {
	if (estimatePromptTokenCount(text) <= budgetTokens) {
		return text;
	}

	const marker = "\n\n[truncated to fit compression token budget]\n";
	if (estimatePromptTokenCount(marker) > budgetTokens) {
		return "";
	}

	let low = 0;
	let high = text.length;
	while (low < high) {
		const mid = Math.ceil((low + high) / 2);
		const candidate = `${text.slice(0, mid).trimEnd()}${marker}`;
		if (estimatePromptTokenCount(candidate) <= budgetTokens) {
			low = mid;
		} else {
			high = mid - 1;
		}
	}

	return `${text.slice(0, low).trimEnd()}${marker}`;
}

export function shouldTriggerCompression(
	tokenEstimate: number,
	model: ModelSpec,
	config: CompressionConfig,
): boolean {
	return tokenEstimate > resolveCompressionTokenLimit(model, config);
}

export function scoreAndSelectHunks(
	diff: ParsedDiff,
	keepTopK: number,
): ScoredHunk[] {
	const allHunks: ScoredHunk[] = [];

	for (let fi = 0; fi < diff.files.length; fi++) {
		const file = diff.files[fi]!;
		for (let hi = 0; hi < file.hunks.length; hi++) {
			const hunk = file.hunks[hi]!;
			allHunks.push({
				fileIndex: fi,
				hunkIndex: hi,
				score: scoreHunk(file, hunk),
			});
		}
	}

	allHunks.sort((a, b) => b.score - a.score);

	return allHunks.slice(0, keepTopK);
}

export async function generatePerFileSummaries(
	diff: ParsedDiff,
	summarizeModel: ModelSpec,
	summarizeClient: ChatCompletionClient,
	budgetTokenLimit?: number,
	beginSummaryRequest?: ChatCompletionInput["beginModelRequest"],
): Promise<PerFileSummary[]> {
	const summaries: PerFileSummary[] = [];
	const files = diff.files.map((file, fileIndex) => ({
		file, fileIndex,
		score: file.hunks.reduce((highest, hunk) => Math.max(highest, scoreHunk(file, hunk)), 0),
	}));
	files.sort((a, b) => b.score - a.score || a.fileIndex - b.fileIndex);
	let summaryCalls = 0;
	let modelRequests = 0;
	const beginModelRequest: NonNullable<ChatCompletionInput["beginModelRequest"]> = async candidate => {
		if (modelRequests >= MAX_DIFF_SUMMARY_REQUESTS) throw new Error("Diff summary request limit reached.");
		modelRequests++;
		return beginSummaryRequest ? beginSummaryRequest(candidate) : async () => undefined;
	};

	for (const { file, fileIndex } of files) {
		const filePath = getFilePath(file);
		const totalHunks = file.hunks.length;
		const fallback = { fileIndex, filePath, highRisk: false, totalHunks };

		if (totalHunks === 0) {
			summaries[fileIndex] = { ...fallback, summary: `[${file.status}] ${filePath}: empty or binary change.` };
			continue;
		}
		if (summaryCalls >= MAX_DIFF_SUMMARY_REQUESTS || modelRequests >= MAX_DIFF_SUMMARY_REQUESTS) {
			summaries[fileIndex] = { ...fallback, summary: `${totalHunks} changed hunk(s) · no model summary` };
			continue;
		}

		const fileDiffText = file.hunks.map((h) => formatHunkCompact(h, 3)).join("");
		const prompt = renderPromptTemplate(DIFF_SUMMARY_PROMPT_TEMPLATE, {
			FILE_PATH: filePath,
			STATUS: file.status,
			DIFF: fileDiffText.slice(0, budgetTokenLimit ? budgetTokenLimit * 4 : 8000),
		});

		try {
			summaryCalls++;
			const result = await summarizeClient.complete({
				model: summarizeModel,
				messages: [{ role: "user", content: prompt }],
				beginModelRequest,
			});

			let parsed: Record<string, unknown> | undefined;
			try {
				const jsonMatch = /\{[\s\S]*\}/u.exec(result.content);
				if (jsonMatch) {
					parsed = JSON.parse(jsonMatch[0]) as Record<string, unknown>;
				}
			} catch {
				parsed = undefined;
			}

			const impact = typeof parsed?.impact === "string" ? parsed.impact : "low";
			const dangers = Array.isArray(parsed?.dangers) ? parsed.dangers.map(String) : [];
			const desc = typeof parsed?.desc === "string" ? parsed.desc : `Changes in ${filePath}`;
			const highRisk = parsed?.highRisk === true || impact === "high";

			summaries[fileIndex] = {
				...fallback,
				summary: `[${impact.toUpperCase()}] ${desc}${dangers.length > 0 ? ` | Risks: ${dangers.join("; ")}` : ""}`,
				highRisk,
			};
		} catch {
			summaries[fileIndex] = { ...fallback, summary: `[${file.status}] ${filePath}: (summary unavailable)` };
		}
	}

	return summaries;
}

export function buildCompactedDiff(
	diff: ParsedDiff,
	summaries: readonly PerFileSummary[],
	selectedHunks: readonly ScoredHunk[],
	contextLines: number,
): string {
	const selectedSet = new Set(selectedHunks.map((h) => `${h.fileIndex}:${h.hunkIndex}`));
	const lines: string[] = [];

	lines.push("Compressed diff (summaries + selected hunks):\n");

	for (let fi = 0; fi < summaries.length; fi++) {
		const summary = summaries[fi];
		const file = diff.files[fi];
		if (!summary || !file) continue;

		lines.push(`## ${summary.filePath} [${file.status}]`);
		lines.push(`> ${summary.summary}`);
		lines.push("");

		let hunkSelected = false;
		for (let hi = 0; hi < file.hunks.length; hi++) {
			if (selectedSet.has(`${fi}:${hi}`)) {
				const hunk = file.hunks[hi]!;
				lines.push(formatHunkCompact(hunk, contextLines));
				hunkSelected = true;
			}
		}

		if (!hunkSelected && file.hunks.length > 0) {
			lines.push("(no hunks selected for this file)\n");
		}
	}

	return lines.join("\n");
}

function buildCompactedDiffWithinBudget(
	diff: ParsedDiff,
	summaries: readonly PerFileSummary[],
	selectedHunks: readonly ScoredHunk[],
	contextLines: number,
	budgetTokens: number,
): {
	readonly compactDiff: string;
	readonly selectedHunks: readonly ScoredHunk[];
	readonly tokenEstimate: number;
} {
	let retainedHunks = [...selectedHunks];
	let retainedContextLines = Math.max(0, Math.floor(contextLines));
	let compactDiff = buildCompactedDiff(diff, summaries, retainedHunks, retainedContextLines);
	let tokenEstimate = estimatePromptTokenCount(compactDiff);

	while (tokenEstimate > budgetTokens && (retainedContextLines > 0 || retainedHunks.length > 0)) {
		if (retainedContextLines > 0) {
			retainedContextLines -= 1;
		} else {
			retainedHunks = retainedHunks.slice(0, -1);
		}

		compactDiff = buildCompactedDiff(diff, summaries, retainedHunks, retainedContextLines);
		tokenEstimate = estimatePromptTokenCount(compactDiff);
	}

	if (tokenEstimate > budgetTokens) {
		compactDiff = truncateToTokenBudget(compactDiff, budgetTokens);
		tokenEstimate = estimatePromptTokenCount(compactDiff);
	}

	return { compactDiff, selectedHunks: retainedHunks, tokenEstimate };
}

function hasCompleteTextHunks(file: ParsedDiffFile): boolean {
	if ((!file.newPath && !file.oldPath) || file.hunks.length === 0 || file.status === "renamed" || file.status === "copied" ||
		file.rawHeaders.some(header => /^(?:Binary files|GIT binary patch|old mode|new mode|Property changes)/u.test(header))) return false;
	return file.hunks.every(hunk => {
		let oldLines = 0;
		let newLines = 0;
		for (const line of hunk.lines) {
			if (line.kind === "context" || line.kind === "delete") oldLines++;
			if (line.kind === "context" || line.kind === "add") newLines++;
		}
		return oldLines === hunk.oldLines && newLines === hunk.newLines;
	});
}

export interface CompressDiffOptions {
	readonly diff: ParsedDiff;
	readonly promptText: string;
	readonly model: ModelSpec;
	readonly config: CompressionConfig;
	readonly summarizeModel: ModelSpec;
	readonly summarizeClient: ChatCompletionClient;
	readonly beginSummaryRequest?: ChatCompletionInput["beginModelRequest"];
}

export async function compressDiff(options: CompressDiffOptions): Promise<CompressionResult> {
	const { diff, promptText, model, config, summarizeModel, summarizeClient } = options;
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
	const compressionTokenLimit = resolveCompressionTokenLimit(model, config);
	const budgetTokenLimit = Math.max(1, Math.floor(compressionTokenLimit * 0.3));

	const selectedHunks = scoreAndSelectHunks(diff, keepTopK);
	const totalHunks = diff.files.reduce((count, file) => count + file.hunks.length, 0);
	if (totalHunks > 0 && selectedHunks.length === totalHunks && diff.files.every(hasCompleteTextHunks)) {
		const descriptions = diff.files.map((file, fileIndex) => ({ fileIndex, filePath: getFilePath(file),
			summary: `${file.hunks.length} changed hunk(s)`, highRisk: false, totalHunks: file.hunks.length }));
		const compactDiff = buildCompactedDiff(diff, descriptions, selectedHunks, contextLines);
		const compressedTokenEstimate = estimatePromptTokenCount(compactDiff);
		if (compressedTokenEstimate <= compressionTokenLimit) {
			return { compressed: true, compactDiff, selectedHunks, originalTokenEstimate, compressedTokenEstimate };
		}
	}

	const summaries = await generatePerFileSummaries(
		diff,
		summarizeModel,
		summarizeClient,
		budgetTokenLimit,
		options.beginSummaryRequest,
	);

	const compacted = buildCompactedDiffWithinBudget(
		diff,
		summaries,
		selectedHunks,
		contextLines,
		compressionTokenLimit,
	);

	return {
		compressed: true,
		compactDiff: compacted.compactDiff,
		selectedHunks: compacted.selectedHunks,
		originalTokenEstimate,
		compressedTokenEstimate: compacted.tokenEstimate,
	};
}

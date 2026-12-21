import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

import { fixAndValidateMarkdown, isTransientIoError, isTransientIoHttpStatus, normalizePath, withTransientIoRetry } from "@aicr/core";

import { buildTemplateRepoContext, isSafeHttpUrl, renderMarkdownCodeFence, type TemplateRepo } from "./template-engine.js";
import type { ReportDiagramOutcome } from "@aicr/core";
import { reportDiagram, diagramReceipt } from "./report-diagram.js";
import { toFeishuMarkdown, toWeComMarkdown } from "./im-markdown.js";
import { chunkMarkdownSections } from "./wecom-app-dispatcher.js";
import type { FeishuAppClient } from "./feishu-app.js";
import { hasPublicationJournal, publicationFetch } from "./publication-journal.js";

export { PublicationJournal, PublicationReconciliationError, validateRemotePublicationOperations, currentPublicationActionId } from "./publication-journal.js";

export { FeishuAppClient, FeishuApiError, type FeishuAppOptions } from "./feishu-app.js";
export { WeComAppClient, WeComAppError, type WeComAppOptions, type WeComAppMessage, type WeComRecipients, type WeComSendResult } from "./wecom-app.js";
import type { WeComAppClient as WeComAppClientType, WeComAppMessage as WeComAppMessageType, WeComRecipients as WeComRecipientsType, WeComSendResult as WeComSendResultType } from "./wecom-app.js";
export { chunkMarkdownSections, WECOM_APP_CONTENT_MAX_BYTES } from "./wecom-app-dispatcher.js";
export { resolveFeishuMention, feishuDirectoryUsers, renderFeishuAuthorMention, type FeishuMember, type FeishuMentionInput, type FeishuMentionOptions } from "./feishu-members.js";
export { channelIdentityCapability, matchChannelAuthor, memberDirectoryChannelUsers, renderMemberDirectoryMention, resolveChannelAuthor, resolveChannelDirectoryCacheTtlSeconds, DEFAULT_CHANNEL_DIRECTORY_CACHE_TTL_SECONDS, type ChannelUser, type ChannelUserDirectory, type ChannelAuthorInput, type ChannelAuthorOptions, type ChannelAuthorMatch, type ChannelAuthorGuesser, type MemberDirectoryChannelUser } from "./channel-identity.js";

export const outputsPackageName = "@aicr/outputs";
export { SocialImClient, type SocialImConnection, type SocialImSendResult, type SocialImReceipt, type SocialImMessage, type TelegramMessageEntity } from "./social-im.js";
export { toDiscordMarkdown, toTelegramMessage, toBoundedSlackMarkdown, boundSocialMarkdown } from "./social-im-markdown.js";
export { normalizeSocialImMarkdown } from "./markdown-code.js";

export {
	clearTemplateCache,
	createTemplateResolver,
	getBuiltinTemplate,
	listBuiltinTemplates,
	renderBuiltinTemplate,
	renderTemplate,
	renderMarkdownCodeFence,
	isSafeHttpUrl,
	buildTemplateRepoContext,
	buildTemplateTargetContext,
	toTemplateProblem,
	type BuildTemplateRepoOptions,
	type BuildTemplateTargetOptions,
	type BuiltinTemplateAsset,
	type TemplateContext,
	type TemplateProblem,
	type TemplateKind,
	type TemplateRepo,
	type TemplateTarget,
	type TemplateTargetKind,
	type TemplateResolver,
	type TemplateResolverOptions,
} from "./template-engine.js";

export {
	degradeMermaidBlocksToText,
	toFeishuMarkdown,
	toWeComMarkdown,
	toDingTalkMarkdown,
	toSlackMarkdown,
} from "./im-markdown.js";

export {
	buildAtMentions,
	renderMentions,
	resolveAuthorUsername,
	resolveAuthorAssignment,
	type AuthorMentionContext,
	type AuthorResolutionOptions,
	type MentionChannelKind,
} from "./author-resolution.js";

export type ProblemSeverity = "info" | "low" | "medium" | "high" | "critical";

const SEVERITY_RANK: Readonly<Record<ProblemSeverity, number>> = {
	info: 1,
	low: 2,
	medium: 3,
	high: 4,
	critical: 5,
};

export function getHighestSeverity(problems: readonly ReviewProblem[]): ProblemSeverity | undefined {
	let best: ProblemSeverity | undefined;
	let bestRank = 0;
	for (const p of problems) {
		const rank = SEVERITY_RANK[p.severity] ?? 0;
		if (rank > bestRank) {
			bestRank = rank;
			best = p.severity;
		}
	}
	return best;
}

const feedbackRef = Symbol("managed feedback reference");
const feedbackReply = Symbol("managed feedback reply");

export interface ReviewProblem {
	readonly [feedbackRef]?: string;
	readonly [feedbackReply]?: string;
	readonly needsConfirmation?: boolean;
	readonly file: string;
	readonly line: number;
	readonly endLine?: number;
	readonly lineCommentAllowed?: boolean;
	readonly severity: ProblemSeverity;
	readonly category: string;
	readonly message: string;
	readonly suggestion?: string;
	readonly codeSnippet?: string;
	readonly codeLanguage?: string;
	readonly fingerprint?: string;
	readonly renderedMarkdown?: string;
}

/**
 * Confirms which deterministic resolution candidates are actually fixed in
 * the current source tree. Returning a fingerprint is an explicit approval to
 * mark that problem resolved; omitted fingerprints stay open.
 */
export type ProblemResolutionAnalyzer = (
	candidates: readonly ReviewProblem[],
) => Promise<ReadonlySet<string>>;

export interface DispatchResult {
	readonly diagram?: ReportDiagramOutcome;
	readonly channel: string;
	readonly status: "published" | "failed" | "buffered";
	readonly externalId?: string;
	readonly raw?: unknown;
}

export interface ResponseLike {
	readonly ok: boolean;
	readonly status: number;
	readonly statusText: string;
	readonly headers?: {
		get(name: string): string | null;
	};
	json(): Promise<unknown>;
	text(): Promise<string>;
}

export type FetchLike = (
	input: string,
	init?: {
		readonly method?: string;
		readonly headers?: Readonly<Record<string, string>>;
		readonly body?: string;
		readonly signal?: AbortSignal;
		readonly redirect?: "error" | "follow" | "manual";
	},
) => Promise<ResponseLike>;

export type ReviewMode = "auto" | "review" | "comment";
export type ReviewEvent = "COMMENT" | "REQUEST_CHANGES";
export type ReviewUpdateStrategy = "always_new" | "update_existing";

const AICR_REVIEW_SUMMARY_MARKER = "<!-- aicr:managed=pr-review -->";

function hasManagedReviewSummaryMarker(body: string): boolean {
	return body.includes(AICR_REVIEW_SUMMARY_MARKER);
}

const AICR_REVIEW_PROBLEMS_RE = /<!--\s*aicr:problems=([\s\S]*?)\s*-->/u;
const AICR_REVIEW_SCOPE_RE = /<!--\s*aicr:scope=([^\s>]*)\s*-->/u;
const AICR_REVIEW_PROBLEM_META_RE = /<!--\s*aicr:problem-meta=([\s\S]*?)\s*-->/u;
const REVIEW_PROBLEM_META_MESSAGE_MAX_CHARS = 1_024;

export interface ProblemMetaEntry {
	readonly fingerprint: string;
	readonly severity: string;
	readonly category: string;
	readonly file: string;
	readonly line: number;
	readonly endLine?: number;
	readonly message?: string;
	readonly suggestion?: string;
}

const OPEN_ISSUE_TITLE_RE =
	/(?:<span id="aicr-[^"]+"><\/span>)*\d+\.\s+(?:\[[^\]]*\]\([^)]*\)|\*\*\[([A-Za-z]+)\]\s+(.+?)\*\*\s+—\s+`([^`]+)`)/gu;

function extractReviewSummaryFingerprints(body: string): ReadonlySet<string> {
	const match = AICR_REVIEW_PROBLEMS_RE.exec(body);
	if (!match?.[1]) {
		return new Set();
	}
	return new Set(match[1].split(",").map((fp) => fp.trim()).filter((fp) => fp.length > 0));
}

function extractReviewSummaryScope(body: string): string | undefined {
	const scope = AICR_REVIEW_SCOPE_RE.exec(body)?.[1]?.trim();
	return scope ? scope : undefined;
}

function buildReviewSummaryProblemMarker(fingerprints: ReadonlySet<string>): string {
	if (fingerprints.size === 0) {
		return "<!-- aicr:problems= -->";
	}
	return `<!-- aicr:problems=${[...fingerprints].join(",")} -->`;
}

function buildReviewSummaryProblemMetaEntries(problems: readonly ReviewProblem[]): readonly ProblemMetaEntry[] {
	return problems.map((p) => ({
		fingerprint: p.fingerprint ?? computeProblemFingerprint(p),
		severity: p.severity,
		category: p.category,
		file: p.file,
		line: p.line,
		...(p.endLine !== undefined ? { endLine: p.endLine } : {}),
		message: p.message.slice(0, REVIEW_PROBLEM_META_MESSAGE_MAX_CHARS),
	}));
}

function buildReviewSummaryProblemMetaMarkerFromEntries(entries: readonly ProblemMetaEntry[]): string {
	if (entries.length === 0) {
		return "<!-- aicr:problem-meta= -->";
	}
	const encoded = Buffer.from(JSON.stringify(entries), "utf-8").toString("base64");
	return `<!-- aicr:problem-meta=${encoded} -->`;
}

function buildReviewSummaryProblemMetaMarker(problems: readonly ReviewProblem[]): string {
	return buildReviewSummaryProblemMetaMarkerFromEntries(buildReviewSummaryProblemMetaEntries(problems));
}

function isProblemMetaEntry(value: unknown): value is ProblemMetaEntry {
	if (!value || typeof value !== "object") {
		return false;
	}
	const candidate = value as Record<string, unknown>;
	return (
		typeof candidate.fingerprint === "string" &&
		typeof candidate.severity === "string" &&
		typeof candidate.category === "string" &&
		typeof candidate.file === "string" &&
		typeof candidate.line === "number" &&
		Number.isFinite(candidate.line) &&
		candidate.line >= 0 &&
		(candidate.endLine === undefined ||
			(typeof candidate.endLine === "number" && Number.isFinite(candidate.endLine) && candidate.endLine >= candidate.line)) &&
		(candidate.message === undefined || typeof candidate.message === "string") &&
		(candidate.suggestion === undefined || typeof candidate.suggestion === "string")
	);
}

function parseProblemLocation(location: string): { readonly file: string; readonly line: number } | undefined {
	const match = /^(.*):(\d+)(?:-\d+)?$/u.exec(location.trim());
	if (!match) {
		return undefined;
	}
	const file = match[1]?.trim();
	const line = Number(match[2]);
	return file && Number.isFinite(line) ? { file, line } : undefined;
}

function extractLegacyReviewSummaryProblemMeta(
	body: string,
	fingerprints: readonly string[],
): Map<string, ProblemMetaEntry> {
	const result = new Map<string, ProblemMetaEntry>();
	if (fingerprints.length === 0) {
		return result;
	}

	let idx = 0;
	for (const match of body.matchAll(OPEN_ISSUE_TITLE_RE)) {
		const fp = fingerprints[idx];
		const severity = match[1]?.toLowerCase();
		const category = match[2]?.trim();
		const location = match[3] ? parseProblemLocation(match[3]) : undefined;
		if (fp && severity && category && location) {
			result.set(fp, {
				fingerprint: fp,
				severity,
				category,
				file: location.file,
				line: location.line,
			});
		}
		idx += 1;
	}

	return result;
}

function extractReviewSummaryProblemMeta(
	body: string,
	previousFingerprints: readonly string[] = [],
): Map<string, ProblemMetaEntry> {
	const match = AICR_REVIEW_PROBLEM_META_RE.exec(body);
	if (!match?.[1]?.trim()) {
		return extractLegacyReviewSummaryProblemMeta(body, previousFingerprints);
	}
	try {
		const json = Buffer.from(match[1].trim(), "base64").toString("utf-8");
		const parsed = JSON.parse(json);
		if (!Array.isArray(parsed)) {
			return new Map();
		}
		const result = new Map<string, ProblemMetaEntry>();
		for (const e of parsed) {
			if (isProblemMetaEntry(e)) {
				result.set(e.fingerprint, e);
			}
		}
		return result.size > 0 ? result : extractLegacyReviewSummaryProblemMeta(body, previousFingerprints);
	} catch {
		return extractLegacyReviewSummaryProblemMeta(body, previousFingerprints);
	}
}

function buildProblemLocation(problem: { readonly file: string; readonly line: number; readonly endLine?: number }): string {
	return problem.endLine ? `${problem.file}:${problem.line}-${problem.endLine}` : `${problem.file}:${problem.line}`;
}

function buildProblemAnchorId(fingerprint: string): string {
	return `aicr-problem-${createHash("sha256").update(fingerprint).digest("hex").slice(0, 12)}`;
}

function buildProblemTitle(problem: { readonly severity: string; readonly category: string; readonly file: string; readonly line: number; readonly endLine?: number }): string {
	return `[${problem.severity.toUpperCase()}] ${problem.category} — ${buildProblemLocation(problem)}`;
}

function buildResolvedTitle(meta: ProblemMetaEntry | undefined): string {
	return meta ? buildProblemTitle(meta) : "Previously reported issue";
}

const AICR_MANAGED_FILE_RE = /<!--\s*aicr:file=([\s\S]*?)\s*-->/u;
const AICR_LOCATION_RE = /Location:\s*`([^`]+):\d+(?:-\d+)?`/u;

function extractManagedIssueFile(body: string): string | undefined {
	const match = AICR_MANAGED_FILE_RE.exec(body);
	if (match?.[1]) {
		const file = match[1].trim();
		if (file) {
			return file;
		}
	}
	const locMatch = AICR_LOCATION_RE.exec(body);
	return locMatch?.[1]?.trim() || undefined;
}

export function isFileCoveredByReview(
	filePath: string | undefined,
	reviewedFiles: readonly string[] | undefined,
): boolean {
	if (!reviewedFiles || reviewedFiles.length === 0) {
		return true;
	}
	if (!filePath) {
		return false;
	}
	const target = normalizePath(filePath);
	return reviewedFiles.some((reviewed) => normalizePath(reviewed) === target);
}


interface CategorizeGuard {
	readonly reviewedFiles?: readonly string[];
	readonly previousFilesByFingerprint?: ReadonlyMap<string, string>;
}

interface ResolutionProblemInfo {
	readonly fingerprint: string;
	readonly severity: string;
	readonly category: string;
	readonly file: string;
	readonly line: number;
	readonly endLine?: number;
	readonly message?: string;
	readonly suggestion?: string;
}

interface CategorizedProblems {
	readonly newProblems: readonly ReviewProblem[];
	readonly stillOpenProblems: readonly ReviewProblem[];
	readonly retainedFingerprints: ReadonlySet<string>;
	readonly resolvedFingerprints: ReadonlySet<string>;
}

function categorizeProblems(
	currentProblems: readonly ReviewProblem[],
	previousFingerprints: ReadonlySet<string>,
	guard?: CategorizeGuard,
): CategorizedProblems {
	const currentFingerprints = new Set<string>();
	const newProblems: ReviewProblem[] = [];
	const stillOpenProblems: ReviewProblem[] = [];

	for (const problem of currentProblems) {
		const fp = problem.fingerprint ?? computeProblemFingerprint(problem);
		currentFingerprints.add(fp);
		if (previousFingerprints.has(fp)) {
			stillOpenProblems.push(problem);
		} else {
			newProblems.push(problem);
		}
	}

	const resolvedFingerprints = new Set<string>();
	const retainedFingerprints = new Set<string>();
	for (const fp of previousFingerprints) {
		if (currentFingerprints.has(fp)) {
			continue;
		}
		if (guard?.reviewedFiles && guard.reviewedFiles.length > 0) {
			const file = guard.previousFilesByFingerprint?.get(fp);
			if (!isFileCoveredByReview(file, guard.reviewedFiles)) {
				retainedFingerprints.add(fp);
				continue;
			}
		}
		resolvedFingerprints.add(fp);
	}

	return { newProblems, stillOpenProblems, retainedFingerprints, resolvedFingerprints };
}

function toResolutionCandidate(info: ResolutionProblemInfo): ReviewProblem | undefined {
	if (!info.message?.trim()) {
		return undefined;
	}
	return {
		fingerprint: info.fingerprint,
		severity: toProblemSeverity(info.severity),
		category: info.category || "previously reported",
		file: info.file,
		line: info.line,
		...(info.endLine !== undefined ? { endLine: info.endLine } : {}),
		message: info.message,
		...(info.suggestion ? { suggestion: info.suggestion } : {}),
	};
}

const retainUnverified: ProblemResolutionAnalyzer = async () => new Set<string>();

async function confirmResolvedFingerprints(
	deterministicResolved: ReadonlySet<string>,
	previousDetails: ReadonlyMap<string, ResolutionProblemInfo>,
	analyzer: ProblemResolutionAnalyzer | undefined,
): Promise<{ readonly resolvedFingerprints: ReadonlySet<string>; readonly retainedFingerprints: ReadonlySet<string> }> {
	if (!analyzer || deterministicResolved.size === 0) {
		return { resolvedFingerprints: deterministicResolved, retainedFingerprints: new Set() };
	}

	const candidates: ReviewProblem[] = [];
	const retainedFingerprints = new Set<string>();
	for (const fingerprint of deterministicResolved) {
		const details = previousDetails.get(fingerprint);
		const candidate = details ? toResolutionCandidate(details) : undefined;
		if (candidate) {
			candidates.push(candidate);
		} else {
			// Legacy markers may not contain the original diagnostic. Without it,
			// semantic verification is unsafe, so retain the problem.
			retainedFingerprints.add(fingerprint);
		}
	}

	let approved = new Set<string>();
	if (candidates.length > 0) {
		try {
			approved = new Set(await analyzer(candidates));
		} catch {
			// Resolution analysis is a destructive-action guard. Any model or
			// parser failure therefore keeps every candidate open.
			approved = new Set();
		}
	}

	const resolvedFingerprints = new Set<string>();
	for (const candidate of candidates) {
		const fingerprint = candidate.fingerprint!;
		if (approved.has(fingerprint)) {
			resolvedFingerprints.add(fingerprint);
		} else {
			retainedFingerprints.add(fingerprint);
		}
	}
	return { resolvedFingerprints, retainedFingerprints };
}

function toProblemSeverity(value: string): ProblemSeverity {
	const normalized = value.toLowerCase();
	return normalized === "critical" ||
		normalized === "high" ||
		normalized === "medium" ||
		normalized === "low" ||
		normalized === "info"
		? normalized
		: "info";
}

function buildRetainedProblem(info: ParsedProblemInfo): ReviewProblem {
	return {
		file: info.file,
		line: info.line,
		...(info.endLine !== undefined ? { endLine: info.endLine } : {}),
		severity: toProblemSeverity(info.severity),
		category: info.category || "previously reported",
		message: info.message ?? "This problem was reported by an earlier analysis. The current review did not re-analyze this file or could not confirm that the problem was resolved, so AICR is keeping it open.",
		fingerprint: info.fingerprint,
	};
}

function buildRetainedProblems(
	fingerprints: ReadonlySet<string>,
	previousDetails: ReadonlyMap<string, ParsedProblemInfo>,
): readonly ReviewProblem[] {
	const retained: ReviewProblem[] = [];
	for (const fp of fingerprints) {
		const info = previousDetails.get(fp);
		if (info) {
			retained.push(buildRetainedProblem(info));
		}
	}
	return retained;
}

function buildReviewSummarySections(
	categorized: {
		readonly newProblems: readonly ReviewProblem[];
		readonly stillOpenProblems: readonly ReviewProblem[];
		readonly retainedProblems: readonly ReviewProblem[];
		readonly retainedUnknownFingerprints?: readonly string[];
		readonly resolvedFingerprints: ReadonlySet<string>;
	},
	renderedSummary: string,
	headSha?: string,
	resolvedMeta?: ReadonlyMap<string, ProblemMetaEntry>,
): string {
	const parts: string[] = [];
	const timestamp = new Date().toISOString().replace("T", " ").replace(/\.\d+Z$/u, " UTC");
	const commitSuffix = headSha ? ` | Commit: \`${headSha.slice(0, 7)}\`` : "";

	parts.push(`> Updated: ${timestamp}${commitSuffix}`);
	parts.push("");

	if (renderedSummary.trim()) {
		parts.push(renderedSummary.trim());
		parts.push("");
	}

	const allCurrent = [
		...categorized.stillOpenProblems,
		...categorized.newProblems,
		...categorized.retainedProblems,
	];
	const retainedUnknownFingerprints = categorized.retainedUnknownFingerprints ?? [];
	const openCount = allCurrent.length + retainedUnknownFingerprints.length;
	if (openCount > 0) {
		parts.push(`### Open Issues (${openCount})`);
		parts.push("");
		let idx = 1;
		for (const problem of categorized.stillOpenProblems) {
			const fp = problem.fingerprint ?? computeProblemFingerprint(problem);
			const anchor = buildProblemAnchorId(fp);
			const location = buildProblemLocation(problem);
			parts.push(`<span id="${anchor}"></span><span id="aicr-open-${idx}"></span>${idx}. [**[${problem.severity.toUpperCase()}] ${problem.category}** — \`${location}\`](#${anchor})${problem[feedbackRef] ? " " + problem[feedbackRef] : ""}`);
			idx += 1;
		}
		for (const problem of categorized.newProblems) {
			const fp = problem.fingerprint ?? computeProblemFingerprint(problem);
			const anchor = buildProblemAnchorId(fp);
			const location = buildProblemLocation(problem);
			const commitTag = headSha ? ` *(new in \`${headSha.slice(0, 7)}\`)*` : " *(new)*";
			parts.push(`<span id="${anchor}"></span><span id="aicr-open-${idx}"></span>${idx}. [**[${problem.severity.toUpperCase()}] ${problem.category}** — \`${location}\`](#${anchor})${commitTag}${problem[feedbackRef] ? " " + problem[feedbackRef] : ""}`);
			idx += 1;
		}
		for (const problem of categorized.retainedProblems) {
			const fp = problem.fingerprint ?? computeProblemFingerprint(problem);
			const anchor = buildProblemAnchorId(fp);
			const location = buildProblemLocation(problem);
			parts.push(`<span id="${anchor}"></span><span id="aicr-open-${idx}"></span>${idx}. [**[${problem.severity.toUpperCase()}] ${problem.category}** — \`${location}\`](#${anchor}) *(resolution not confirmed)*`);
			idx += 1;
		}
		for (const fingerprint of retainedUnknownFingerprints) {
			const anchor = buildProblemAnchorId(fingerprint);
			parts.push(`<span id="${anchor}"></span><span id="aicr-open-${idx}"></span>${idx}. [**Previously reported issue**](#${anchor}) *(resolution not confirmed; legacy metadata unavailable)*`);
			idx += 1;
		}
		parts.push("");
		if (allCurrent.some(problem => problem.needsConfirmation && problem[feedbackRef] && !problem[feedbackReply])) {
			parts.push("仅在误判时引用对应的问题行并回复 `误判`。", "");
		}
		for (const problem of allCurrent) {
			if (problem[feedbackReply]) {
				parts.push("If incorrect, comment / 仅在误判时评论 `" + problem[feedbackReply] + "`", "");
			}
		}
	}

	if (categorized.resolvedFingerprints.size > 0) {
		parts.push(`<details>`);
		parts.push(`<summary>Resolved (${categorized.resolvedFingerprints.size})</summary>`);
		parts.push("");
		parts.push("The following previously reported issues are no longer present:");
		parts.push("");
		let resolvedIdx = 1;
		for (const fp of categorized.resolvedFingerprints) {
			const meta = resolvedMeta?.get(fp);
			const anchor = buildProblemAnchorId(fp);
			const title = buildResolvedTitle(meta);
			parts.push(`<span id="${anchor}"></span><span id="aicr-resolved-${resolvedIdx}"></span>- [~~${title}~~](#${anchor}) ✅ Resolved`);
			resolvedIdx += 1;
		}
		parts.push("");
		parts.push("</details>");
		parts.push("");
	}

	return normalizeMarkdownBody(parts.join("\n"));
}

function buildReviewSummaryCommentBody(
	renderedSummary: string,
	problems: readonly ReviewProblem[],
	previousFingerprints: ReadonlySet<string>,
	channel: string,
	headSha?: string,
	previousMeta?: ReadonlyMap<string, ProblemMetaEntry>,
): string {
	const categorized = categorizeProblems(problems, previousFingerprints);
	const retainedProblems: readonly ReviewProblem[] = [];
	const currentFingerprints = new Set<string>();
	for (const problem of problems) {
		currentFingerprints.add(problem.fingerprint ?? computeProblemFingerprint(problem));
	}
	const scopeFingerprint = channel;

	const resolvedMeta = previousMeta ?? new Map<string, ProblemMetaEntry>();
	const sections = buildReviewSummarySections({ ...categorized, retainedProblems }, renderedSummary, headSha, resolvedMeta);

	const body = [
		AICR_REVIEW_SUMMARY_MARKER,
		`<!-- aicr:scope=${scopeFingerprint} -->`,
		buildReviewSummaryProblemMarker(currentFingerprints),
		buildReviewSummaryProblemMetaMarker(problems),
		"",
		"## AI Code Review",
		"",
		sections,
	].join("\n");

	return normalizeMarkdownBody(body);
}

async function updateReviewSummaryBody(
	existingBody: string,
	renderedSummary: string,
	problems: readonly ReviewProblem[],
	channel: string,
	headSha?: string,
	reviewedFiles?: readonly string[],
	resolutionAnalyzer?: ProblemResolutionAnalyzer,
): Promise<string> {
	const previousFingerprints = extractReviewSummaryFingerprints(existingBody);
	const previousMeta = extractReviewSummaryProblemMeta(existingBody, [...previousFingerprints]);
	const summaryScope = extractReviewSummaryScope(existingBody) ?? channel;
	const previousFilesByFingerprint = new Map<string, string>();
	for (const [fingerprint, meta] of previousMeta) {
		previousFilesByFingerprint.set(fingerprint, meta.file);
	}
	const categorized = categorizeProblems(problems, previousFingerprints, {
		previousFilesByFingerprint,
		...(reviewedFiles ? { reviewedFiles } : {}),
	});
	const confirmed = await confirmResolvedFingerprints(
		categorized.resolvedFingerprints,
		previousMeta,
		resolutionAnalyzer,
	);
	const retainedFingerprints = new Set([
		...categorized.retainedFingerprints,
		...confirmed.retainedFingerprints,
	]);
	const retainedProblems = [...retainedFingerprints].flatMap((fingerprint) => {
		const meta = previousMeta.get(fingerprint);
		if (!meta) return [];
		const candidate = toResolutionCandidate(meta);
		return [candidate ?? {
			fingerprint,
			severity: toProblemSeverity(meta.severity),
			category: meta.category || "previously reported",
			file: meta.file,
			line: meta.line,
			...(meta.endLine !== undefined ? { endLine: meta.endLine } : {}),
			message: "This previously reported problem remains open because its resolution could not be confirmed.",
		}];
	});
	const openProblems = [...problems, ...retainedProblems];
	const openFingerprints = new Set([
		...openProblems.map((problem) => problem.fingerprint ?? computeProblemFingerprint(problem)),
		...retainedFingerprints,
	]);
	const retainedUnknownFingerprints = [...retainedFingerprints].filter((fingerprint) => !previousMeta.has(fingerprint));
	const openMeta = new Map<string, ProblemMetaEntry>();
	for (const meta of buildReviewSummaryProblemMetaEntries(problems)) openMeta.set(meta.fingerprint, meta);
	for (const fingerprint of retainedFingerprints) {
		const meta = previousMeta.get(fingerprint);
		if (meta) openMeta.set(fingerprint, meta);
	}
	const sections = buildReviewSummarySections({
		newProblems: categorized.newProblems,
		stillOpenProblems: categorized.stillOpenProblems,
		retainedProblems,
		retainedUnknownFingerprints,
		resolvedFingerprints: confirmed.resolvedFingerprints,
	}, renderedSummary, headSha, previousMeta);

	return normalizeMarkdownBody([
		AICR_REVIEW_SUMMARY_MARKER,
		`<!-- aicr:scope=${summaryScope} -->`,
		buildReviewSummaryProblemMarker(openFingerprints),
		buildReviewSummaryProblemMetaMarkerFromEntries([...openMeta.values()]),
		"",
		"## AI Code Review",
		"",
		sections,
	].join("\n"));
}

interface ManagedReviewComment {
	readonly id: number;
	readonly body: string;
	readonly scope?: string;
}

export interface ManagedReviewFeedback {
	readonly botId: string;
	readonly botLogin?: string;
	readonly repositoryId?: string;
	publish(problems: readonly ReviewProblem[], send: (references: readonly string[]) => Promise<DispatchResult>,
		lookup: () => Promise<readonly ManagedReviewComment[]>, placement?: "line"): Promise<DispatchResult>;
}

/** Only decorate findings already selected by the managed publisher. */
export function withReplyReferences(problems: readonly ReviewProblem[], references: readonly string[]) {
	return problems.map((problem, index) => ({ ...problem, [feedbackRef]: references[index]! }));
}

function withFeedbackReferences(problems: readonly ReviewProblem[], references: readonly string[], login?: string) {
	return problems.map((problem, index) => {
		const reference = references[index]!;
		const prompt = problem.needsConfirmation && login && /^[\w.-]{1,100}(?:\[bot\])?$/u.test(login) &&
			/^F-[A-F0-9]{16}$/u.test(reference);
		return { ...problem, [feedbackRef]: reference,
			...(prompt ? { [feedbackReply]: "@" + login + " " + reference + " 误判" } : {}) };
	});
}

async function publishManagedReview(
	options: GithubPullRequestReviewOptions | GiteaPullRequestReviewOptions,
	channel: string, summary: string, problems: readonly ReviewProblem[], coverage: PullRequestReviewPublishOptions | undefined,
	lookup: () => Promise<readonly ManagedReviewComment[]>,
	post: (body: string) => Promise<DispatchResult>,
	patch: (id: number, body: string) => Promise<DispatchResult>,
): Promise<DispatchResult> {
	const send = async (current: readonly ReviewProblem[]) => {
		const comments = await lookup();
		const latest = comments.filter(comment => comment.scope === channel).at(-1)
			?? comments.filter(comment => comment.scope === undefined).at(-1);
		if (!latest) return post(buildReviewSummaryCommentBody(summary, current, new Set(), channel, options.headSha));
		return patch(latest.id, await updateReviewSummaryBody(
			latest.body, summary, current, channel, options.headSha, coverage?.reviewedFiles,
			coverage?.incompleteCoverage ? retainUnverified : options.resolutionAnalyzer,
		));
	};
	if (!options.feedback || !problems.length) return send(problems);
	return options.feedback.publish(problems, references =>
		send(withFeedbackReferences(problems, references, options.feedback?.botLogin)), lookup);
}

function parseManagedReviewComments(raw: unknown, botId?: string): readonly ManagedReviewComment[] {
	if (!Array.isArray(raw)) {
		return [];
	}

	const comments: ManagedReviewComment[] = [];
	for (const entry of raw) {
		if (!entry || typeof entry !== "object") {
			continue;
		}
		const obj = entry as Record<string, unknown>;
		const id = obj.id;
		if (botId && (String((obj.user as { id?: unknown } | undefined)?.id) !== botId ||
			!Number.isSafeInteger(Number(id)) || Number(id) <= 0)) continue;
		const body = String(obj.body ?? "");
		if ((typeof id === "number" || typeof id === "string") && hasManagedReviewSummaryMarker(body)) {
			const scope = extractReviewSummaryScope(body);
			comments.push({ id: Number(id), body, ...(scope ? { scope } : {}) });
		}
	}

	return comments;
}


export interface GiteaPullRequestReviewOptions {
	readonly baseUrl: string;
	readonly token?: string;
	readonly owner: string;
	readonly repo: string;
	readonly pullNumber: number;
	readonly channelName?: string;
	readonly fetch?: FetchLike;
	readonly severityLabelPrefix?: string;
	readonly severityLabelColors?: Readonly<Record<string, string>>;
	readonly autoTag?: string;
	readonly reviewedTag?: string;
	readonly reviewMode?: ReviewMode;
	readonly reviewEvent?: ReviewEvent;
	readonly reviewUpdateStrategy?: ReviewUpdateStrategy;
	readonly feedback?: ManagedReviewFeedback;
	readonly headSha?: string;
	readonly resolutionAnalyzer?: ProblemResolutionAnalyzer;
}

export interface PullRequestReviewPublishOptions {
	readonly reviewedFiles?: readonly string[];
	readonly incompleteCoverage?: boolean;
}

export interface GiteaPullRequestReviewDispatcher {
	publishProblem(problem: ReviewProblem): Promise<DispatchResult>;
	publishSummary?(summary: string, problems?: readonly ReviewProblem[], options?: PullRequestReviewPublishOptions): Promise<DispatchResult>;
}

// Retain only bounded response metadata. Neither request URLs nor arbitrary response text enter diagnostics.
export function githubFailureDetails(response: ResponseLike, operation: "lookup" | "create" | "update" | "comment" | "review" | "labels" | "assignees",
	body: string, fields?: unknown) {
	const header = (name: string) => response.headers?.get(name)?.trim() ?? "";
	const seconds = (name: string) => /^\d{1,12}$/u.test(header(name)) ? Number(header(name)) : undefined;
	const id = header("x-github-request-id");
	const permissions = header("x-accepted-github-permissions");
	const remaining = seconds("x-ratelimit-remaining");
	const retryAfter = seconds("retry-after");
	let message = "";
	try {
		const payload = JSON.parse(body.slice(0, 8192));
		if (typeof payload?.message === "string") message = payload.message;
	} catch { /* Only classify explicit signals. */ }
	const reason = remaining === 0 || /API rate limit exceeded/iu.test(message) ? "rate_limit" :
		/secondary rate limit|abuse detection/iu.test(message) ? "secondary_rate_limit" :
		/resource not accessible by (?:integration|personal access token)|insufficient permissions/iu.test(message) ? "permission" :
		response.status === 429 || retryAfter !== undefined ? "retry_later" : "unknown";
	return { operation, reason, remaining, reset: seconds("x-ratelimit-reset"), retryAfter,
		...(/^[A-F0-9:]{5,100}$/iu.test(id) ? { requestId: id } : {}),
		...(/^[a-z_ -]+=(?:read|write|admin)(?:[,;] *[a-z_ -]+=(?:read|write|admin))*$/iu.test(permissions) && permissions.length <= 512
			? { acceptedPermissions: permissions } : {}),
		...(fields && typeof fields === "object" ? { labels: "labels" in fields, assignees: "assignees" in fields } : {}) };
}

export class OutputDispatchError extends Error {
	readonly github?: ReturnType<typeof githubFailureDetails>;
	readonly status?: number;
	readonly responseBody?: string;

	constructor(message: string, options: { readonly status?: number; readonly responseBody?: string; readonly github?: ReturnType<typeof githubFailureDetails> } = {}) {
		super(message);
		this.name = "OutputDispatchError";
		if (options.github) this.github = options.github;
		if (options.status !== undefined) {
			this.status = options.status;
		}
		if (options.responseBody !== undefined) {
			this.responseBody = options.responseBody;
		}
	}
}

function defaultFetch(managedFeedback = false): FetchLike {
	const candidate = globalThis.fetch;
	if (!candidate) {
		throw new TypeError("No global fetch implementation is available.");
	}

	const baseFetch = candidate as unknown as FetchLike;
	return (url, init) => {
		const attempts = 3;
		const method = (init?.method ?? "GET").toUpperCase();
		// A blind PATCH retry could overwrite a newer report before the feedback ledger reconciles it.
		const idempotentMethod = method === "GET" || method === "HEAD" ||
			(!hasPublicationJournal() && method !== "POST" && !(managedFeedback && method === "PATCH"));
		return withTransientIoRetry(
			async (attempt) => {
				const response = await baseFetch(url, init);
				if (idempotentMethod && attempt < attempts && isTransientIoHttpStatus(response.status)) {
					await response.text();
					throw new OutputDispatchError(`Transient upstream HTTP ${response.status}.`, { status: response.status });
				}
				return response;
			},
			{
				attempts,
				isRetryable: (error) => idempotentMethod && isTransientIoError(error),
			},
		);
	};
}

function encodePathSegment(value: string): string {
	return encodeURIComponent(value);
}

const CONSECUTIVE_BLANK_LINES_RE = /\n{3,}/gu;
const TRAILING_SPACES_RE = /[ \t]+$/gmu;

function normalizeMarkdownBody(body: string): string {
	const trimmed = body.replace(TRAILING_SPACES_RE, "");
	const collapsed = trimmed.replace(CONSECUTIVE_BLANK_LINES_RE, "\n\n");
	return collapsed.endsWith("\n") ? collapsed : `${collapsed}\n`;
}

function shouldFallbackToGeneralComment(status: number): boolean {
	return status === 422 || status === 403;
}

const IM_TRUNCATION_NOTICE = "\n\n... Report truncated at the platform message size limit.";

/** Measure the actual outgoing payload, including JSON escaping and reserved elements. */
function fitImReportText(text: string, fits: (content: string) => boolean, retainedText?: string): string {
	if (fits(text)) return text;
	const characters = Array.from(retainedText && text.endsWith(retainedText) ? text.slice(0, -retainedText.length).trimEnd() : text);
	const truncated = (length: number): string =>
		`${fixAndValidateMarkdown(characters.slice(0, length).join("")).trimEnd()}${IM_TRUNCATION_NOTICE}${retainedText ? `\n\n${retainedText}` : ""}`;
	if (!fits(truncated(0))) {
		throw new OutputDispatchError("IM message metadata exceeds the platform size limit.");
	}
	let low = 0;
	let high = characters.length;
	while (low < high) {
		const middle = Math.ceil((low + high) / 2);
		if (fits(truncated(middle))) low = middle;
		else high = middle - 1;
	}
	return truncated(low);
}

function buildImProblemSections(problems: readonly ReviewProblem[]): string[] {
	if (problems.length === 0) {
		return [];
	}

	const sections: string[] = ["", `## Problems (${problems.length})`];
	for (let i = 0; i < problems.length; i += 1) {
		const problem = problems[i]!;
		sections.push(
			"",
			`### ${i + 1}. [${problem.severity.toUpperCase()}] ${problem.category}`,
			`- Location: \`${buildProblemLocation(problem)}\``,
			`- Message: ${problem.message.trim()}`,
		);
		if (problem.suggestion) {
			sections.push(`- Suggestion: ${problem.suggestion.trim()}`);
		}
		if (problem.codeSnippet) {
			sections.push("", "Referenced code:", "", renderMarkdownCodeFence(problem.codeSnippet, problem.codeLanguage));
		}
	}

	return sections;
}

export function renderProblemMarkdown(problem: ReviewProblem): string {
	if (problem.renderedMarkdown) {
		return problem.renderedMarkdown;
	}

	const location = problem.endLine ? `${problem.file}:${problem.line}-${problem.endLine}` : `${problem.file}:${problem.line}`;
	const parts = [
		`**${problem.severity.toUpperCase()} · ${problem.category}**`,
		"",
		problem.message,
		"",
		`Location: \`${location}\``,
	];

	if (problem.suggestion) {
		parts.push("", "Suggested fix:", "", problem.suggestion);
	}

	if (problem.codeSnippet) {
		parts.push(
			"",
			`Referenced code: \`${location}\``,
			"",
			renderMarkdownCodeFence(problem.codeSnippet, problem.codeLanguage),
		);
	}

	if (problem.fingerprint) {
		parts.push("", `<!-- aicr:fingerprint=${problem.fingerprint} -->`);
	}

	return normalizeMarkdownBody(parts.join("\n"));
}

function extractExternalId(raw: unknown): string | undefined {
	if (!raw || typeof raw !== "object") {
		return undefined;
	}

	const value = (raw as Record<string, unknown>).id;
	return typeof value === "string" || typeof value === "number" ? String(value) : undefined;
}

interface FlushBufferedProblemsOptions {
	readonly reviewMode: ReviewMode;
	readonly reviewEvent: ReviewEvent;
	readonly postReview: (body: Record<string, unknown>) => Promise<DispatchResult>;
	readonly postComment: (body: string) => Promise<DispatchResult>;
	readonly summary: string;
}

function summaryAlreadyContainsProblemDetails(summary: string): boolean {
	return /(^|\n)#{2,4}\s+(?:All\s+)?Problems\s*(?:\(|$)/iu.test(summary)
		|| /(^|\n)#{2,5}\s+Code reference:/iu.test(summary);
}

function buildAggregatedReviewBody(summary: string, problems: readonly ReviewProblem[]): string {
	const sections: string[] = [];
	const trimmedSummary = summary.trim();
	if (trimmedSummary.length > 0) {
		sections.push(trimmedSummary);
	}

	if (problems.length > 0 && !summaryAlreadyContainsProblemDetails(trimmedSummary)) {
		if (sections.length > 0) {
			sections.push("---");
		}
		sections.push(`## Problems (${problems.length})`);
		let idx = 1;
		for (const problem of problems) {
			const location = buildProblemLocation(problem);
			sections.push(
				"",
				`### ${idx}. [${problem.severity.toUpperCase()}] ${problem.category} — \`${location}\``,
				"",
				renderProblemMarkdown(problem).trim(),
			);
			idx += 1;
		}
	}

	return normalizeMarkdownBody(sections.join("\n\n"));
}

async function flushBufferedReviewProblems(
	problemBuffer: ReviewProblem[],
	options: FlushBufferedProblemsOptions,
): Promise<DispatchResult | undefined> {
	if (problemBuffer.length === 0) {
		return undefined;
	}
	const toFlush = problemBuffer.splice(0);
	const body = buildAggregatedReviewBody(options.summary, toFlush);
	if (options.reviewMode === "comment") {
		return options.postComment(body);
	}

	try {
		return await options.postReview({ event: options.reviewEvent, body });
	} catch (error) {
		if (
			options.reviewMode === "auto" &&
			error instanceof OutputDispatchError &&
			error.status !== undefined &&
			shouldFallbackToGeneralComment(error.status)
		) {
			return options.postComment(body);
		}
		throw error;
	}
}

export function createGiteaPullRequestReviewDispatcher(
	options: GiteaPullRequestReviewOptions,
): GiteaPullRequestReviewDispatcher {
	const fetchImpl = publicationFetch(options.fetch ?? defaultFetch(!!options.feedback), "gitea");
	const baseUrl = options.baseUrl.replace(/\/+$/u, "");
	const channel = options.channelName ?? "gitea_pr_review";
	const reviewMode = options.reviewMode ?? "auto";
	const reviewEvent = options.reviewEvent ?? "COMMENT";
	const reviewEndpoint = [
		baseUrl,
		"api/v1/repos",
		encodePathSegment(options.owner),
		encodePathSegment(options.repo),
		"pulls",
		String(options.pullNumber),
		"reviews",
	].join("/");
	const commentEndpoint = [
		baseUrl,
		"api/v1/repos",
		encodePathSegment(options.owner),
		encodePathSegment(options.repo),
		"issues",
		String(options.pullNumber),
		"comments",
	].join("/");
	const headers: Record<string, string> = {
		"content-type": "application/json",
	};
	if (options.token) {
		headers.authorization = `token ${options.token}`;
	}

	async function postReview(body: Record<string, unknown>): Promise<DispatchResult> {
		const response = await fetchImpl(reviewEndpoint, {
			method: "POST",
			headers,
			body: JSON.stringify(body),
		});

		if (!response.ok) {
			throw new OutputDispatchError(`Gitea review API returned ${response.status}.`, {
				status: response.status,
				responseBody: await response.text(),
			});
		}

		const raw = await response.json();
		const externalId = extractExternalId(raw);
		return {
			channel,
			status: "published",
			...(externalId ? { externalId } : {}),
			raw,
		};
	}

	async function postComment(body: string): Promise<DispatchResult> {
		const response = await fetchImpl(commentEndpoint, {
			method: "POST",
			headers,
			body: JSON.stringify({ body }),
		});

		if (!response.ok) {
			throw new OutputDispatchError(`Gitea comment API returned ${response.status}.`, {
				status: response.status,
				responseBody: await response.text(),
			});
		}

		const raw = await response.json();
		const externalId = extractExternalId(raw);
		return {
			channel,
			status: "published",
			...(externalId ? { externalId } : {}),
			raw,
		};
	}

	const fetchCommentsEndpoint = commentEndpoint;

	async function listManagedReviewComments(): Promise<readonly ManagedReviewComment[]> {
		try {
			const response = await fetchImpl(fetchCommentsEndpoint, { headers });
			if (!response.ok) {
				return [];
			}
			const raw = await response.json();
			return parseManagedReviewComments(raw, options.feedback?.botId);
		} catch {
			return [];
		}
	}

	async function patchComment(commentId: number, body: string): Promise<DispatchResult> {
		const endpoint = [
			baseUrl,
			"api/v1/repos",
			encodePathSegment(options.owner),
			encodePathSegment(options.repo),
			"issues",
			"comments",
			String(commentId),
		].join("/");
		const response = await fetchImpl(endpoint, {
			method: "PATCH",
			headers,
			body: JSON.stringify({ body }),
		});

		if (!response.ok) {
			throw new OutputDispatchError(`Gitea comment update API returned ${response.status}.`, {
				status: response.status,
				responseBody: await response.text(),
			});
		}

		const raw = await response.json();
		return {
			channel,
			status: "published",
			externalId: String(commentId),
			raw: { action: "updated", commentId, comment: raw },
		};
	}

	const updateStrategy = options.reviewUpdateStrategy ?? "update_existing";
	const problemBuffer: ReviewProblem[] = [];
	// Buffered problems must be published at most once per review, even when the
	// orchestrator emits multiple summary entries. The dispatcher is created per
	// review event, so this flag is naturally scoped to a single review.
	let problemsDispatched = false;

	let attachSummaryLabels: (problems?: readonly ReviewProblem[]) => Promise<void> = () => Promise.resolve();

	const dispatcher: GiteaPullRequestReviewDispatcher = {
		async publishProblem(problem: ReviewProblem): Promise<DispatchResult> {
			problemBuffer.push(problem);
			return { channel, status: "buffered", raw: { buffered: true } };
		},
		async publishSummary(summary: string, problems?: readonly ReviewProblem[], publishOptions?: PullRequestReviewPublishOptions): Promise<DispatchResult> {
			const trimmed = summary.trim();
			const bufferedProblems = [...problemBuffer];
			const allProblems = problems ?? bufferedProblems;
			let result: DispatchResult | undefined;

			if (updateStrategy !== "update_existing" && !problemsDispatched && allProblems.length > 0) {
				const problemsToPublish = bufferedProblems.length > 0 ? bufferedProblems : allProblems;
				result = await flushBufferedReviewProblems([...problemsToPublish], {
					reviewMode,
					reviewEvent,
					postReview,
					postComment,
					summary: trimmed,
				});
				problemsDispatched = true;
			}

			if (updateStrategy === "update_existing") {
				result = await publishManagedReview(options, channel, trimmed, allProblems, publishOptions,
					listManagedReviewComments, postComment, patchComment);
			} else if (trimmed.length > 0 && result === undefined) {
				if (reviewMode === "comment") {
					result = await postComment(trimmed);
				} else {
					result = await postReview({ event: reviewEvent, body: trimmed });
				}
			}
			await attachSummaryLabels(allProblems);

			problemBuffer.splice(0);
			return result ?? { channel, status: "published", raw: {} };
		},
	};

	if (options.severityLabelPrefix || options.autoTag || options.reviewedTag) {
		const labelCache = new Map<string, number>();
		const repoPath = [
			baseUrl,
			"api/v1/repos",
			encodePathSegment(options.owner),
			encodePathSegment(options.repo),
		].join("/");
		const severityColors = { ...DEFAULT_SEVERITY_COLORS, ...(options.severityLabelColors ?? {}) };

		async function resolveLabelIdByName(labelName: string, color?: string): Promise<number | undefined> {
			const cached = labelCache.get(labelName);
			if (cached !== undefined) {
				return cached;
			}

			try {
				const resp = await fetchImpl(`${repoPath}/labels?name=${encodeURIComponent(labelName)}`, { headers });
				if (resp.ok) {
					const list = await resp.json();
					if (Array.isArray(list)) {
						for (const label of list) {
							if (label && typeof label === "object" && (label as Record<string, unknown>).name === labelName) {
								const id = (label as Record<string, unknown>).id;
								if (typeof id === "number") {
									labelCache.set(labelName, id);
									return id;
								}
							}
						}
					}
				}
			} catch {
				// not found, try creating
			}

			const normalizedColor = (color ?? "#ededed").replace(/^#/u, "");
			try {
				const resp = await fetchImpl(`${repoPath}/labels`, {
					method: "POST",
					headers,
					body: JSON.stringify({ name: labelName, color: normalizedColor }),
				});
				if (resp.ok) {
					const created = await resp.json();
					if (created && typeof created === "object") {
						const id = (created as Record<string, unknown>).id;
						if (typeof id === "number") {
							labelCache.set(labelName, id);
							return id;
						}
					}
				}
			} catch {
				// label creation failed
			}

			return undefined;
		}

		async function resolveSeverityLabelId(severity: string): Promise<number | undefined> {
			if (!options.severityLabelPrefix) {
				return undefined;
			}
			return resolveLabelIdByName(`${options.severityLabelPrefix}${severity}`, severityColors[severity] ?? "#ededed");
		}

		attachSummaryLabels = async (problems?: readonly ReviewProblem[]): Promise<void> => {
			const labelIds: number[] = [];

			if (options.autoTag) {
				const id = await resolveLabelIdByName(options.autoTag);
				if (id !== undefined) {
					labelIds.push(id);
				}
			}

			if (options.reviewedTag) {
				const id = await resolveLabelIdByName(options.reviewedTag);
				if (id !== undefined) {
					labelIds.push(id);
				}
			}

			const allProblems = problems ?? [];
			const highest = getHighestSeverity(allProblems);
			if (highest) {
				const severityId = await resolveSeverityLabelId(highest);
				if (severityId !== undefined && !labelIds.includes(severityId)) {
					labelIds.push(severityId);
				}
			}

			if (labelIds.length === 0) {
				return;
			}

			try {
				await fetchImpl(`${repoPath}/issues/${options.pullNumber}/labels`, {
					method: "POST",
					headers,
					body: JSON.stringify({ labels: labelIds }),
				});
			} catch {
				// label attachment failed, non-critical
			}
		};
	}

	return dispatcher;
}

export interface GithubPullRequestReviewOptions {
	readonly baseUrl?: string;
	readonly token?: string;
	readonly owner: string;
	readonly repo: string;
	readonly pullNumber: number;
	readonly channelName?: string;
	readonly fetch?: FetchLike;
	readonly severityLabelPrefix?: string;
	readonly severityLabelColors?: Readonly<Record<string, string>>;
	readonly autoTag?: string;
	readonly reviewedTag?: string;
	readonly reviewMode?: ReviewMode;
	readonly reviewEvent?: ReviewEvent;
	readonly reviewUpdateStrategy?: ReviewUpdateStrategy;
	readonly feedback?: ManagedReviewFeedback;
	readonly headSha?: string;
	readonly resolutionAnalyzer?: ProblemResolutionAnalyzer;
}

export interface GithubPullRequestReviewDispatcher {
	publishProblem(problem: ReviewProblem): Promise<DispatchResult>;
	publishSummary?(summary: string, problems?: readonly ReviewProblem[], options?: PullRequestReviewPublishOptions): Promise<DispatchResult>;
}

export function createGithubPullRequestReviewDispatcher(
	options: GithubPullRequestReviewOptions,
): GithubPullRequestReviewDispatcher {
	const fetchImpl = publicationFetch(options.fetch ?? defaultFetch(!!options.feedback), "github");
	const baseUrl = (options.baseUrl ?? "https://api.github.com").replace(/\/+$/u, "");
	const channel = options.channelName ?? "github_pr_review";
	const reviewMode = options.reviewMode ?? "auto";
	const reviewEvent = options.reviewEvent ?? "COMMENT";
	const reviewEndpoint = [
		baseUrl,
		"repos",
		encodePathSegment(options.owner),
		encodePathSegment(options.repo),
		"pulls",
		String(options.pullNumber),
		"reviews",
	].join("/");
	const commentEndpoint = [
		baseUrl,
		"repos",
		encodePathSegment(options.owner),
		encodePathSegment(options.repo),
		"issues",
		String(options.pullNumber),
		"comments",
	].join("/");
	const headers: Record<string, string> = {
		"accept": "application/vnd.github+json",
		"content-type": "application/json",
		"x-github-api-version": "2022-11-28",
	};
	if (options.token) {
		headers.authorization = `Bearer ${options.token}`;
	}

	async function postReview(body: Record<string, unknown>): Promise<DispatchResult> {
		const response = await fetchImpl(reviewEndpoint, {
			method: "POST",
			headers,
			body: JSON.stringify(body),
		});

		if (!response.ok) {
			const responseBody = await response.text();
			throw new OutputDispatchError(`GitHub review API returned ${response.status}.`, {
				status: response.status,
				responseBody, github: githubFailureDetails(response, "review", responseBody),
			});
		}

		const raw = await response.json();
		const externalId = extractExternalId(raw);
		return {
			channel,
			status: "published",
			...(externalId ? { externalId } : {}),
			raw,
		};
	}

	async function postComment(body: string): Promise<DispatchResult> {
		const response = await fetchImpl(commentEndpoint, {
			method: "POST",
			headers,
			body: JSON.stringify({ body }),
		});

		if (!response.ok) {
			const responseBody = await response.text();
			throw new OutputDispatchError(`GitHub comment API returned ${response.status}.`, {
				status: response.status,
				responseBody, github: githubFailureDetails(response, "comment", responseBody),
			});
		}

		const raw = await response.json();
		const externalId = extractExternalId(raw);
		return {
			channel,
			status: "published",
			...(externalId ? { externalId } : {}),
			raw,
		};
	}

	const fetchCommentsEndpoint = commentEndpoint;

	async function listManagedReviewComments(): Promise<readonly ManagedReviewComment[]> {
		try {
			const response = await fetchImpl(fetchCommentsEndpoint, { headers });
			if (!response.ok) {
				return [];
			}
			const raw = await response.json();
			return parseManagedReviewComments(raw, options.feedback?.botId);
		} catch {
			return [];
		}
	}

	async function patchComment(commentId: number, body: string): Promise<DispatchResult> {
		const endpoint = [
			baseUrl,
			"repos",
			encodePathSegment(options.owner),
			encodePathSegment(options.repo),
			"issues",
			"comments",
			String(commentId),
		].join("/");
		const response = await fetchImpl(endpoint, {
			method: "PATCH",
			headers,
			body: JSON.stringify({ body }),
		});

		if (!response.ok) {
			const responseBody = await response.text();
			throw new OutputDispatchError(`GitHub comment update API returned ${response.status}.`, {
				status: response.status,
				responseBody, github: githubFailureDetails(response, "update", responseBody),
			});
		}

		const raw = await response.json();
		return {
			channel,
			status: "published",
			externalId: String(commentId),
			raw: { action: "updated", commentId, comment: raw },
		};
	}

	const updateStrategy = options.reviewUpdateStrategy ?? "update_existing";
	const problemBuffer: ReviewProblem[] = [];
	// Buffered problems must be published at most once per review, even when the
	// orchestrator emits multiple summary entries. The dispatcher is created per
	// review event, so this flag is naturally scoped to a single review.
	let problemsDispatched = false;

	let attachSummaryLabels: (problems?: readonly ReviewProblem[]) => Promise<void> = () => Promise.resolve();

	const dispatcher: GithubPullRequestReviewDispatcher = {
		async publishProblem(problem: ReviewProblem): Promise<DispatchResult> {
			problemBuffer.push(problem);
			return { channel, status: "buffered", raw: { buffered: true } };
		},
		async publishSummary(summary: string, problems?: readonly ReviewProblem[], publishOptions?: PullRequestReviewPublishOptions): Promise<DispatchResult> {
			const trimmed = summary.trim();
			const bufferedProblems = [...problemBuffer];
			const allProblems = problems ?? bufferedProblems;
			let result: DispatchResult | undefined;

			if (updateStrategy !== "update_existing" && !problemsDispatched && allProblems.length > 0) {
				const problemsToPublish = bufferedProblems.length > 0 ? bufferedProblems : allProblems;
				result = await flushBufferedReviewProblems([...problemsToPublish], {
					reviewMode,
					reviewEvent,
					postReview,
					postComment,
					summary: trimmed,
				});
				problemsDispatched = true;
			}

			if (updateStrategy === "update_existing") {
				result = await publishManagedReview(options, channel, trimmed, allProblems, publishOptions,
					listManagedReviewComments, postComment, patchComment);
			} else if (trimmed.length > 0 && result === undefined) {
				if (reviewMode === "comment") {
					result = await postComment(trimmed);
				} else {
					result = await postReview({ event: reviewEvent, body: trimmed });
				}
			}
			await attachSummaryLabels(allProblems);

			problemBuffer.splice(0);
			return result ?? { channel, status: "published", raw: {} };
		},
	};

	if (options.severityLabelPrefix || options.autoTag || options.reviewedTag) {
		const labelCache = new Map<string, string>();
		const repoPath = [
			baseUrl,
			"repos",
			encodePathSegment(options.owner),
			encodePathSegment(options.repo),
		].join("/");
		const severityColors = { ...DEFAULT_SEVERITY_COLORS, ...(options.severityLabelColors ?? {}) };
		let repositoryLabelNamesPromise: Promise<Set<string> | undefined> | undefined;

		function getRepositoryLabelNames(): Promise<Set<string> | undefined> {
			repositoryLabelNamesPromise ??= fetchGithubRepositoryLabelNames(fetchImpl, repoPath, headers);
			return repositoryLabelNamesPromise;
		}

		async function resolveLabelNameByString(labelName: string, color?: string): Promise<string | undefined> {
			const cached = labelCache.get(labelName);
			if (cached !== undefined) {
				return cached;
			}

			const repositoryLabelNames = await getRepositoryLabelNames();
			if (repositoryLabelNames?.has(labelName)) {
				labelCache.set(labelName, labelName);
				return labelName;
			}

			const normalizedColor = (color ?? "#ededed").replace(/^#/u, "");
			try {
				const resp = await fetchImpl(`${repoPath}/labels`, {
					method: "POST",
					headers,
					body: JSON.stringify({ name: labelName, color: normalizedColor }),
				});
				if (resp.ok) {
					const created = await resp.json();
					if (created && typeof created === "object") {
						const createdName = (created as Record<string, unknown>).name;
						if (createdName === labelName) {
							repositoryLabelNames?.add(labelName);
							labelCache.set(labelName, labelName);
							return labelName;
						}
					}
				}
			} catch {
				// label creation failed
			}

			return undefined;
		}

		async function resolveSeverityLabelName(severity: string): Promise<string | undefined> {
			if (!options.severityLabelPrefix) {
				return undefined;
			}
			return resolveLabelNameByString(`${options.severityLabelPrefix}${severity}`, severityColors[severity] ?? "#ededed");
		}

		attachSummaryLabels = async (problems?: readonly ReviewProblem[]): Promise<void> => {
			const labelNames: string[] = [];

			if (options.autoTag) {
				const name = await resolveLabelNameByString(options.autoTag);
				if (name !== undefined) {
					labelNames.push(name);
				}
			}

			if (options.reviewedTag) {
				const name = await resolveLabelNameByString(options.reviewedTag);
				if (name !== undefined) {
					labelNames.push(name);
				}
			}

			const allProblems = problems ?? [];
			const highest = getHighestSeverity(allProblems);
			if (highest) {
				const severityName = await resolveSeverityLabelName(highest);
				if (severityName !== undefined && !labelNames.includes(severityName)) {
					labelNames.push(severityName);
				}
			}

			if (labelNames.length === 0) {
				return;
			}

			try {
				await fetchImpl(`${repoPath}/issues/${options.pullNumber}/labels`, {
					method: "POST",
					headers,
					body: JSON.stringify({ labels: labelNames }),
				});
			} catch {
				// label attachment failed, non-critical
			}
		};
	}

	return dispatcher;
}

export interface GithubIssueOptions {
	readonly baseUrl?: string;
	readonly token?: string;
	readonly owner: string;
	readonly repo: string;
	readonly issueNumber: number;
	readonly channelName?: string;
	readonly fetch?: FetchLike;
	readonly autoTag?: string;
	readonly reviewedTag?: string;
}

export interface GithubIssueDispatcher {
	publishAggregatedProblems(problems: readonly ReviewProblem[], summary?: string): Promise<DispatchResult>;
}

function buildGithubHeaders(token?: string): Record<string, string> {
	const headers: Record<string, string> = {
		"accept": "application/vnd.github+json",
		"content-type": "application/json",
		"x-github-api-version": "2022-11-28",
	};
	if (token) {
		headers.authorization = `Bearer ${token}`;
	}
	return headers;
}

function buildGithubRepoPath(baseUrl: string, owner: string, repo: string): string {
	return [
		(baseUrl || "https://api.github.com").replace(/\/+$/u, ""),
		"repos",
		encodePathSegment(owner),
		encodePathSegment(repo),
	].join("/");
}

async function fetchGithubRepositoryLabelNames(
	fetchImpl: FetchLike,
	repoPath: string,
	headers: Readonly<Record<string, string>>,
): Promise<Set<string> | undefined> {
	try {
		const resp = await fetchImpl(`${repoPath}/labels`, { headers });
		if (!resp.ok) {
			return undefined;
		}

		const list = await resp.json();
		if (!Array.isArray(list)) {
			return undefined;
		}

		const names = new Set<string>();
		for (const label of list) {
			if (label && typeof label === "object") {
				const name = (label as Record<string, unknown>).name;
				if (typeof name === "string") {
					names.add(name);
				}
			}
		}

		return names;
	} catch {
		return undefined;
	}
}

export function createGithubIssueDispatcher(options: GithubIssueOptions): GithubIssueDispatcher {
	const fetchImpl = publicationFetch(options.fetch ?? defaultFetch(), "github");
	const baseUrl = (options.baseUrl ?? "https://api.github.com").replace(/\/+$/u, "");
	const channel = options.channelName ?? "github_issue";
	const repoPath = buildGithubRepoPath(baseUrl, options.owner, options.repo);
	const headers = buildGithubHeaders(options.token);
	const labelCache = new Map<string, string>();
	let repositoryLabelNamesPromise: Promise<Set<string> | undefined> | undefined;

	function getRepositoryLabelNames(): Promise<Set<string> | undefined> {
		repositoryLabelNamesPromise ??= fetchGithubRepositoryLabelNames(fetchImpl, repoPath, headers);
		return repositoryLabelNamesPromise;
	}

	async function resolveLabelName(labelName: string): Promise<string | undefined> {
		const cached = labelCache.get(labelName);
		if (cached !== undefined) {
			return cached;
		}

		const repositoryLabelNames = await getRepositoryLabelNames();
		if (repositoryLabelNames?.has(labelName)) {
			labelCache.set(labelName, labelName);
			return labelName;
		}

		try {
			const resp = await fetchImpl(`${repoPath}/labels`, {
				method: "POST",
				headers,
				body: JSON.stringify({ name: labelName, color: "ededed" }),
			});
			if (resp.ok) {
				const created = await resp.json();
				if (created && typeof created === "object" && (created as Record<string, unknown>).name === labelName) {
					repositoryLabelNames?.add(labelName);
					labelCache.set(labelName, labelName);
					return labelName;
				}
			}
		} catch {
			// label creation failed
		}

		return undefined;
	}

	async function addLabelsToIssue(labels: readonly string[]): Promise<void> {
		if (labels.length === 0) {
			return;
		}
		const resolvedNames: string[] = [];
		for (const labelName of new Set(labels)) {
			const resolvedName = await resolveLabelName(labelName);
			if (resolvedName !== undefined) {
				resolvedNames.push(resolvedName);
			}
		}
		if (resolvedNames.length === 0) {
			return;
		}
		try {
			await fetchImpl(`${repoPath}/issues/${options.issueNumber}/labels`, {
				method: "POST",
				headers,
				body: JSON.stringify({ labels: resolvedNames }),
			});
		} catch {
			// label attachment failed, non-critical
		}
	}

	const dispatcher = {
		async publishAggregatedProblems(problems: readonly ReviewProblem[], summary?: string): Promise<DispatchResult> {
			const endpoint = [
				baseUrl,
				"repos",
				encodePathSegment(options.owner),
				encodePathSegment(options.repo),
				"issues",
				String(options.issueNumber),
				"comments",
			].join("/");

			const sections: string[] = [];
			if (summary) {
				sections.push(summary, "");
			}
			if (problems.length > 0) {
				sections.push(`### Problems (${problems.length})`, "");
				for (const problem of problems) {
					sections.push(renderProblemMarkdown(problem));
					sections.push("");
				}
			}

			const body = normalizeMarkdownBody(sections.join("\n"));
			const response = await fetchImpl(endpoint, {
				method: "POST",
				headers,
				body: JSON.stringify({ body }),
			});

			if (!response.ok) {
				const responseBody = await response.text();
				throw new OutputDispatchError(`GitHub issue API returned ${response.status}.`, {
					status: response.status,
					responseBody, github: githubFailureDetails(response, "comment", responseBody),
				});
			}

			const raw = await response.json();
			const externalId = extractExternalId(raw);

			const labelsToAdd: string[] = [];
			if (options.autoTag) {
				labelsToAdd.push(options.autoTag);
			}
			if (options.reviewedTag) {
				labelsToAdd.push(options.reviewedTag);
			}
			if (labelsToAdd.length > 0) {
				await addLabelsToIssue(labelsToAdd);
			}

			return {
				channel,
				status: "published",
				...(externalId ? { externalId } : {}),
				raw,
			};
		},
	};

	return dispatcher;
}

export type ProblemIssueMode = "per_problem" | "consolidated" | "per_commit";

export type GithubProblemIssueResolvedAction = "none" | "close" | "mark_resolved";

const DEFAULT_MANAGED_ISSUE_FETCH_LIMIT = 30;
const MAX_MANAGED_ISSUE_FETCH_LIMIT = 200;
// GitHub caps `per_page` at 100; Gitea/Forgejo caps `limit` at MAX_RESPONSE_ITEMS
// (server default 50). Page through the configured window with these sizes so a
// limit above the platform cap is still honored.
const GITHUB_ISSUE_PAGE_SIZE = 100;
const GITEA_ISSUE_PAGE_SIZE = 50;

function normalizeManagedIssueFetchLimit(limit: number | undefined): number {
	if (limit === undefined || !Number.isFinite(limit)) {
		return DEFAULT_MANAGED_ISSUE_FETCH_LIMIT;
	}

	return Math.min(MAX_MANAGED_ISSUE_FETCH_LIMIT, Math.max(1, Math.trunc(limit)));
}

type ManagedIssueRequest = (method: string, endpoint: string, body?: unknown) => Promise<unknown>;

/**
 * Resolve a missing event username through the provider's commit author API.
 * Query only for creation, sharing pending requests and misses per dispatcher.
 * A lookup failure retains the optional pusher fallback and does not fail
 * publication; the Git committer (often a merge bot) is not the author.
 */
function createCommitterUsernameResolver(
	options: {
		readonly assignCommitter: boolean;
		readonly committerUsername?: string | undefined;
		readonly fallbackCommitterUsername?: string | undefined;
		readonly headSha?: string | undefined;
	},
	request: ManagedIssueRequest,
	commitPath: string,
): () => Promise<string | undefined> {
	let lookup: Promise<string | undefined> | undefined;
	return async () => {
		if (!options.assignCommitter) {
			return undefined;
		}
		if (options.committerUsername) {
			return options.committerUsername;
		}
		if (!options.headSha) {
			return options.fallbackCommitterUsername;
		}
		lookup ??= request("GET", `${commitPath}/${encodeURIComponent(options.headSha)}`)
			.then((raw) => {
				const author = raw && typeof raw === "object" ? (raw as Record<string, unknown>).author : undefined;
				const login = author && typeof author === "object" ? (author as Record<string, unknown>).login : undefined;
				return typeof login === "string" ? login.trim() || undefined : undefined;
			})
			.catch(() => undefined);
		return await lookup ?? options.fallbackCommitterUsername;
	};
}

function isAssigneeRejection(error: unknown): boolean {
	if (!(error instanceof OutputDispatchError) || error.status !== 422 || !error.responseBody) return false;
	try {
		const raw: unknown = JSON.parse(error.responseBody);
		if (!raw || typeof raw !== "object") return false;
		const { errors, message } = raw as Record<string, unknown>;
		// GitHub validation fields; unrelated validation and spam errors must propagate.
		if (Array.isArray(errors) && errors.length > 0) {
			return errors.every((entry: unknown) => !!entry && typeof entry === "object" &&
				["assignee", "assignees"].includes(String((entry as Record<string, unknown>).field)));
		}
		// Gitea/Forgejo report these two assignment validation failures as messages.
		return typeof message === "string" && (/^assignee does not exist(?:[:.]|$)/iu.test(message) ||
			/^user doesn't have access to repo \[user_id:/u.test(message));
	} catch {
		return false;
	}
}

/**
 * Retry once only after an explicit assignee validation rejection. An unknown
 * POST outcome, permission failure or rate limit never justifies a second POST.
 */
async function postManagedIssue(
	request: ManagedIssueRequest,
	endpoint: string,
	body: Record<string, unknown>,
): Promise<unknown> {
	try {
		return await request("POST", endpoint, body);
	} catch (error) {
		const hasAssignees = Array.isArray(body.assignees) && body.assignees.length > 0;
		if (!hasAssignees || !isAssigneeRejection(error)) {
			throw error;
		}
		const retryBody = { ...body };
		delete retryBody.assignees;
		return request("POST", endpoint, retryBody);
	}
}

/** A delivery is scoped by the host to one run, channel and numbered change. */
export interface ManagedIssueFeedback {
	readonly botId: string;
	ticket(problems: readonly ReviewProblem[], perProblem: boolean): {
		references: readonly string[];
		state(): Promise<"absent" | "pending" | "confirmed">;
		reserve(): Promise<void>;
		confirm(number: number, id: string): Promise<void>;
	};
}

type IssueTicket = ReturnType<ManagedIssueFeedback["ticket"]>;

function issueMarkers(problems: readonly ReviewProblem[], single: boolean) {
	return problems.map(problem => `<!-- aicr:${single ? "fingerprint" : "fp"}=${problem.fingerprint ?? computeProblemFingerprint(problem)} -->`);
}

async function confirmIssueFeedback(feedback: ManagedIssueFeedback, ticket: IssueTicket, raw: unknown, gitlab: boolean,
	markers: readonly string[], expectedNumber?: number) {
	const issue = raw as Record<string, unknown> | undefined;
	const actor = (gitlab ? issue?.author : issue?.user) as { id?: unknown } | undefined;
	const number = gitlab ? issue?.iid : issue?.number;
	const body = gitlab ? issue?.description : issue?.body;
	if (!issue || issue.pull_request || !Number.isSafeInteger(issue.id) || Number(issue.id) <= 0 ||
		typeof number !== "number" || !Number.isSafeInteger(number) || number < 1 ||
		(expectedNumber !== undefined && expectedNumber !== number) || String(actor?.id) !== feedback.botId ||
		issue.state !== (gitlab ? "opened" : "open") || typeof body !== "string" ||
		!markers.every((marker, i) => {
			const parts = body.split(marker);
			const code = " " + ticket.references[i];
			return parts.length === 2 && parts[1]!.startsWith(code) && /^(?:\s|$)/u.test(parts[1]!.slice(code.length));
		})) {
		throw new Error("Unverified issue feedback receipt");
	}
	await ticket.confirm(number, String(issue.id));
}

async function publishFeedbackIssue(feedback: ManagedIssueFeedback | undefined, problems: readonly ReviewProblem[],
	single: boolean, body: Record<string, unknown>, send: () => Promise<unknown>, expectedNumber?: number) {
	if (!feedback || !problems.length) return send();
	const field = typeof body.description === "string" ? "description" : "body";
	let text = String(body[field]);
	const ticket = feedback.ticket(problems, single);
	const markers = issueMarkers(problems, single);
	for (const [index, marker] of markers.entries()) {
		if (text.split(marker).length !== 2) throw new Error("Ambiguous issue feedback marker");
		text = text.replace(marker, marker + " " + ticket.references[index]);
	}
	body[field] = assertManagedIssueBodyBudget(text);
	await ticket.reserve();
	const raw = await send();
	await confirmIssueFeedback(feedback, ticket, raw, field === "description", markers, expectedNumber);
	return raw;
}

/** A lost response is recovered from a single matching bot issue, never by repeating its write. */
async function recoverFeedbackIssues(feedback: ManagedIssueFeedback | undefined, problems: readonly ReviewProblem[],
	single: boolean, list: () => Promise<readonly { number?: number; iid?: number; body: string }[]>,
	request: ManagedIssueRequest, path: string) {
	if (!feedback || !problems.length) return false;
	const groups = single ? problems.map(problem => [problem]) : [problems];
	let complete = true;
	let issues: Awaited<ReturnType<typeof list>> | undefined;
	for (const group of groups) {
		const ticket = feedback.ticket(group, single);
		const state = await ticket.state();
		if (state === "absent") { complete = false; continue; }
		if (state === "confirmed") continue;
		issues ??= await list();
		const markers = issueMarkers(group, single);
		const matches = issues.filter(row => markers.every((m, i) => row.body.includes(m + " " + ticket.references[i])));
		const number = matches[0]?.iid ?? matches[0]?.number;
		if (!number || matches.length !== 1) throw new Error("Issue feedback publication needs reconciliation");
		await confirmIssueFeedback(feedback, ticket, await request("GET", `${path}/issues/${number}`),
			matches[0]!.iid !== undefined, markers, number);
	}
	// A retry must still reconcile unrelated resolved issues after individual creations.
	return complete && !single;
}

export function githubRetryDelay(status: number, details: ReturnType<typeof githubFailureDetails>, now = Date.now()) {
	if (status !== 429 && (status !== 403 || !["rate_limit", "secondary_rate_limit", "retry_later"].includes(details.reason))) return undefined;
	const reset = details.remaining === 0 && details.reset ? details.reset * 1000 - now : 0;
	const wait = Math.max(1000, (details.retryAfter ?? 0) * 1000, reset);
	return details.retryAfter === undefined && reset <= 0 ? 60_000 : wait;
}

export interface GithubProblemIssueOptions {
	readonly closureReceipts?: IssueClosureReceipts;
	readonly issueFeedback?: ManagedIssueFeedback;
	readonly baseUrl?: string;
	readonly token?: string;
	readonly owner: string;
	readonly repo: string;
	readonly channelName?: string;
	readonly markerPrefix?: string;
	readonly markerLabel?: string;
	readonly labels?: readonly string[];
	readonly issueMode?: ProblemIssueMode;
	readonly resolvedAction?: GithubProblemIssueResolvedAction;
	readonly maxRecentIssues?: number;
	readonly fetch?: FetchLike;
	readonly assignCommitter?: boolean;
	readonly committerUsername?: string;
	readonly fallbackCommitterUsername?: string;
	readonly ownersFilePath?: string;
	readonly ownersContent?: string;
	readonly addOwnersAsAssignees?: boolean;
	readonly ref?: string;
	readonly headSha?: string;
	readonly targetKind?: string;
	readonly pullNumber?: number;
	readonly branch?: string;
	readonly severityLabelPrefix?: string;
	readonly severityLabelColors?: Readonly<Record<string, string>>;
	readonly notifyFeishu?: {
		readonly webhookUrl: string;
		readonly secret?: string;
	};
	readonly autoTag?: string;
	readonly reviewedTag?: string;
	readonly resolutionAnalyzer?: ProblemResolutionAnalyzer;
}

export type ReconcileProblemsOptions = PullRequestReviewPublishOptions;

/** The host partitions receipts by repository, bot, channel and numbered PR. */
export interface IssueClosureReceipts {
	readonly botId: string;
	read(): Promise<{ number: number; digest: string } | undefined>;
	remember(number: number, digest: string): Promise<void>;
	forget(digest: string): Promise<void>;
}

function confirmedReopen(raw: unknown, number: number, gitlab: boolean) {
	if (!raw || typeof raw !== "object") return false;
	const row = raw as Record<string, unknown>;
	return (gitlab ? row.iid : row.number) === number && (row.state === "open" || (gitlab && row.state === "opened"));
}

function closedIssueReceipt(raw: unknown, number: number, gitlab: boolean, botId: string) {
	if (!raw || typeof raw !== "object") return;
	const issue = raw as Record<string, unknown>;
	const actor = (gitlab ? issue.author : issue.user) as { id?: unknown } | undefined;
	const body = gitlab ? issue.description : issue.body;
	if (issue.state !== "closed" || issue.pull_request || (gitlab ? issue.iid : issue.number) !== number ||
		!Number.isSafeInteger(issue.id) || String(actor?.id) !== botId || typeof body !== "string" ||
		typeof issue.title !== "string" || typeof issue.updated_at !== "string" ||
		!Number.isFinite(Date.parse(issue.updated_at))) return;
	const digest = createHash("sha256").update(JSON.stringify([
		issue.id, number, botId, issue.title, body, issue.updated_at, issue.closed_at,
	])).digest("hex");
	return { title: issue.title, body, digest };
}

async function rememberClosure(receipts: IssueClosureReceipts | undefined, raw: unknown, number: number,
	gitlab: boolean, expected: string, scope: string, head: string | undefined) {
	if (!receipts || !head || extractCommitFromIssueBody(expected) !== head ||
		extractConsolidatedScopeFingerprint(expected) !== scope || extractOpenProblemFingerprintsFromBody(expected).size ||
		!extractResolvedProblemFingerprintsFromBody(expected).size) return;
	const closed = closedIssueReceipt(raw, number, gitlab, receipts.botId);
	// Accept omission of our final newline only at write confirmation. Hash the exact remote value for later reads.
	if (closed && (closed.body === expected || (gitlab && closed.body + "\n" === expected))) {
		await receipts.remember(number, closed.digest);
	}
}

/** An unverified head must not create a duplicate of an already resolved report. */
async function reopenRecurrence(receipts: IssueClosureReceipts, request: ManagedIssueRequest, path: string,
	gitlab: boolean, scope: string, head: string | undefined, problems: readonly ReviewProblem[],
	update: (issue: { title: string; body: string; state: string; number: number; iid: number }) => Promise<DispatchResult>,
): Promise<DispatchResult[] | undefined> {
	const saved = await receipts.read();
	if (!saved) return;
	if (!Number.isSafeInteger(saved.number) || saved.number < 1) throw new Error("Invalid closure receipt");
	const raw = await request("GET", `${path}/issues/${saved.number}`);
	const closed = closedIssueReceipt(raw, saved.number, gitlab, receipts.botId);
	if (!closed || closed.digest !== saved.digest || extractConsolidatedScopeFingerprint(closed.body) !== scope) return;
	const previous = extractCommitFromIssueBody(closed.body);
	if (!head || !previous || head === previous) return [];
	const verify = gitlab ? verifyGitlabCommitAtOrAfter : verifyCommitAtOrAfter;
	if (await verify(request, path, previous, head) !== true) return [];
	const resolved = extractResolvedProblemFingerprintsFromBody(closed.body);
	if (!problems.some(problem => resolved.has(problem.fingerprint ?? computeProblemFingerprint(problem)))) return;
	const result = await update({ title: closed.title, body: closed.body, state: "closed", number: saved.number, iid: saved.number });
	await receipts.forget(saved.digest);
	return [result];
}

export interface GithubProblemIssueDispatcher {
	reconcileProblems(problems: readonly ReviewProblem[], summary?: string, options?: ReconcileProblemsOptions): Promise<readonly DispatchResult[]>;
}

interface ManagedGithubIssue {
	readonly number: number;
	readonly title: string;
	readonly body: string;
	readonly state: string;
	readonly url?: string;
	readonly fingerprint?: string;
	readonly scopeFingerprint?: string;
	readonly file?: string;
}

function parseManagedGithubIssues(raw: unknown, markerPrefix: string, markerLabel: string): readonly ManagedGithubIssue[] {
	if (!Array.isArray(raw)) {
		return [];
	}

	const issues: ManagedGithubIssue[] = [];
	for (const entry of raw) {
		if (!entry || typeof entry !== "object") {
			continue;
		}

		const rawIssue = entry as Record<string, unknown>;
		if (rawIssue.pull_request) {
			continue;
		}

		const number = extractIssueNumber(rawIssue);
		const title = String(rawIssue.title ?? "");
		const body = String(rawIssue.body ?? "");
		const state = String(rawIssue.state ?? "");
		if (number === undefined || !title.startsWith(markerPrefix) || !hasManagedProblemIssueMarker(body)) {
			continue;
		}

		if (!body.includes(`<!-- aicr:label=${markerLabel} -->`)) {
			continue;
		}

		const fingerprint = extractManagedIssueFingerprint(body);
		const scopeFingerprint = extractConsolidatedScopeFingerprint(body);
		const file = extractManagedIssueFile(body);
		issues.push({
			number,
			title,
			body,
			state,
			...(typeof rawIssue.html_url === "string" ? { url: rawIssue.html_url } : {}),
			...(fingerprint ? { fingerprint } : {}),
			...(scopeFingerprint ? { scopeFingerprint } : {}),
			...(file ? { file } : {}),
		});
	}

	return issues;
}

export function createGithubProblemIssueDispatcher(options: GithubProblemIssueOptions): GithubProblemIssueDispatcher {
	const fetchImpl = publicationFetch(options.fetch ?? defaultFetch(), "github");
	const baseUrl = (options.baseUrl ?? "https://api.github.com").replace(/\/+$/u, "");
	const channel = options.channelName ?? "github_problem_issue";
	const markerPrefix = options.markerPrefix ?? "[AICR]";
	const markerLabel = options.markerLabel ?? "aicr-managed";
	const resolvedAction = options.resolvedAction ?? "close";
	const maxRecentIssues = normalizeManagedIssueFetchLimit(options.maxRecentIssues);
    const issueMode = options.issueMode ?? "consolidated";
	const assignCommitter = options.assignCommitter ?? true;
	const addOwnersAsAssignees = options.addOwnersAsAssignees ?? false;
	const ownersFilePath = options.ownersFilePath ?? "OWNERS";
	const severityLabelPrefix = options.severityLabelPrefix;
	const severityLabelColors = options.severityLabelColors;
	const repoPath = buildGithubRepoPath(baseUrl, options.owner, options.repo);
	const headers = buildGithubHeaders(options.token);
	const scopeInput: ScopeFingerprintScope = issueMode === "per_commit" && options.headSha
		? { headSha: options.headSha }
		: options.targetKind === "pull_request"
			? {
				targetKind: "pull_request",
				...(options.pullNumber !== undefined ? { pullNumber: options.pullNumber } : {}),
				...(options.headSha ? { headSha: options.headSha } : {}),
			}
			: options.targetKind === "push"
				? {
					targetKind: "push",
					...(options.headSha ? { headSha: options.headSha } : {}),
					...(options.branch ? { branch: options.branch } : {}),
				}
				: {};
	const currentScopeFingerprint = computeScopeFingerprint(channel, options.owner, options.repo, scopeInput);

	async function request(method: string, endpoint: string, body?: unknown, retried = false): Promise<unknown> {
		const send = () => fetchImpl(endpoint, {
			method,
			headers,
			...(body !== undefined ? { body: JSON.stringify(body) } : {}),
		});

		// A failed optional author lookup must still fall back to the pusher immediately.
		const optionalLookup = endpoint.startsWith(repoPath + "/commits/");
		const response = method === "GET" && !optionalLookup && options.fetch ? await withTransientIoRetry(async attempt => {
			const result = await send();
			if (attempt < 3 && isTransientIoHttpStatus(result.status)) {
				await result.text();
				throw new OutputDispatchError("GitHub lookup temporarily unavailable.", { status: result.status });
			}
			return result;
		}) : await send();
		if (!response.ok) {
			const operation = endpoint.endsWith("/labels") ? "labels" : endpoint.endsWith("/assignees") ? "assignees"
				: method === "GET" ? "lookup" : method === "PATCH" ? "update" : endpoint.endsWith("/comments") ? "comment" : "create";
			const responseBody = await response.text();
			const github = githubFailureDetails(response, operation, responseBody, body);
			const wait = githubRetryDelay(response.status, github);
			// A definitive rejection permits one retry. Unknown writes require remote reconciliation.
			const hasRetryWindow = github.retryAfter !== undefined || github.remaining === 0 && github.reset !== undefined;
			if (!optionalLookup && !retried && hasRetryWindow && wait !== undefined && wait <= 60_000) {
				await delay(wait);
				return request(method, endpoint, body, true);
			}
			throw new OutputDispatchError(`GitHub problem issue API returned ${response.status}.`, {
				status: response.status,
				responseBody, github,
			});
		}

		if (response.status === 204) {
			return {};
		}

		return response.json();
	}

	async function fetchOwnersContent(): Promise<string | undefined> {
		if (options.ownersContent !== undefined) {
			return options.ownersContent;
		}

		try {
			const refParam = options.ref ? `?ref=${encodeURIComponent(options.ref)}` : "";
			const raw = await request("GET", `${repoPath}/contents/${encodePathSegment(ownersFilePath)}${refParam}`);
			if (!raw || typeof raw !== "object") {
				return undefined;
			}

			const content = (raw as Record<string, unknown>).content;
			if (typeof content !== "string") {
				return undefined;
			}

			return Buffer.from(content, "base64").toString("utf8");
		} catch {
			return undefined;
		}
	}

	const autoTagLabelCache = new Map<string, string>();
	let repositoryLabelNamesPromise: Promise<Set<string> | undefined> | undefined;

	function getRepositoryLabelNames(): Promise<Set<string> | undefined> {
		repositoryLabelNamesPromise ??= fetchGithubRepositoryLabelNames(fetchImpl, repoPath, headers);
		return repositoryLabelNamesPromise;
	}

	async function resolveLabelName(labelName: string, color?: string): Promise<string | undefined> {
		const cached = autoTagLabelCache.get(labelName);
		if (cached !== undefined) {
			return cached;
		}

		const repositoryLabelNames = await getRepositoryLabelNames();
		if (repositoryLabelNames?.has(labelName)) {
			autoTagLabelCache.set(labelName, labelName);
			return labelName;
		}

		const normalizedColor = (color ?? "#ededed").replace(/^#/u, "");
		try {
			const resp = await fetchImpl(`${repoPath}/labels`, {
				method: "POST",
				headers,
				body: JSON.stringify({ name: labelName, color: normalizedColor }),
			});
			if (resp.ok) {
				const created = await resp.json();
				if (created && typeof created === "object") {
					const createdName = (created as Record<string, unknown>).name;
					if (createdName === labelName) {
						repositoryLabelNames?.add(labelName);
						autoTagLabelCache.set(labelName, labelName);
						return labelName;
					}
				}
			}
		} catch {
			// label creation failed
		}

		return undefined;
	}

	async function resolveSeverityLabelName(severity: string): Promise<string | undefined> {
		if (!severityLabelPrefix) {
			return undefined;
		}
		return resolveLabelName(`${severityLabelPrefix}${severity}`, severityLabelColors?.[severity] ?? DEFAULT_SEVERITY_COLORS[severity]);
	}

	async function sendFeishuNotification(
		issueTitle: string,
		issueUrl: string | undefined,
		severity: string,
		problemFile: string,
	): Promise<void> {
		if (!options.notifyFeishu) {
			return;
		}

		try {
			const repoFullName = `${options.owner}/${options.repo}`;
			const repoContext = buildTemplateRepoContext({
				provider: "github",
				repoRef: repoFullName,
				baseUrl,
				...(issueUrl ? { eventUrl: issueUrl } : {}),
			});
			const sections = [
				`**New AICR Issue Created**`,
				`**Repository:** ${repoContext?.markdownLink ?? `\`${repoFullName}\``}`,
				`**Severity:** [${severity.toUpperCase()}]`,
				`**File:** ${problemFile}`,
			];
			if (isSafeHttpUrl(issueUrl)) {
				sections.push(`**Link:** [${issueTitle}](${issueUrl})`);
			} else {
				sections.push(`**Title:** ${issueTitle}`);
			}

			const timestamp = Math.floor(Date.now() / 1000);
			const body: Record<string, unknown> = buildFeishuCardBody(toFeishuMarkdown(sections.join("\n")));

			if (options.notifyFeishu.secret) {
				body.timestamp = String(timestamp);
				body.sign = await computeFeishuSign(timestamp, options.notifyFeishu.secret);
			}

			await fetchImpl(options.notifyFeishu.webhookUrl, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(body),
			});
		} catch {
			// Feishu notification failure should not block issue creation
		}
	}

	async function listManagedOpenIssues(): Promise<readonly ManagedGithubIssue[]> {
		const pageSize = Math.min(GITHUB_ISSUE_PAGE_SIZE, maxRecentIssues);
		const maxPages = Math.ceil(maxRecentIssues / pageSize);
		const issues: ManagedGithubIssue[] = [];
		for (let page = 1; page <= maxPages; page += 1) {
			const params = new URLSearchParams({
				state: "open",
				sort: "updated",
				direction: "desc",
				per_page: String(pageSize),
				page: String(page),
			});
			const raw = await request("GET", `${repoPath}/issues?${params.toString()}`);
			const remainingWindow = maxRecentIssues - (page - 1) * pageSize;
			const windowedRaw = Array.isArray(raw) ? raw.slice(0, remainingWindow) : raw;
			issues.push(...parseManagedGithubIssues(windowedRaw, markerPrefix, markerLabel));
			if (!Array.isArray(raw) || raw.length < pageSize) {
				break;
			}
		}
		return issues;
	}

	const resolveCommitterUsername = createCommitterUsernameResolver(
		{ assignCommitter, committerUsername: options.committerUsername, fallbackCommitterUsername: options.fallbackCommitterUsername, headSha: options.headSha },
		request,
		`${repoPath}/commits`,
	);

	async function resolveAssignees(problem: ReviewProblem, owners: OwnersConfig | undefined): Promise<string[]> {
		const assignees: string[] = [];

		const committerUsername = await resolveCommitterUsername();
		if (committerUsername) {
			assignees.push(committerUsername);
		}

		if (addOwnersAsAssignees && owners) {
			const matched = matchOwnersForFile(problem.file, owners);
			for (const owner of matched) {
				if (!assignees.includes(owner)) {
					assignees.push(owner);
				}
			}
		}

		return assignees;
	}

	async function createIssue(
		problem: ReviewProblem,
		summary: string | undefined,
		owners: OwnersConfig | undefined,
	): Promise<DispatchResult> {
		const body: Record<string, unknown> = {
			title: buildProblemIssueTitle(problem, markerPrefix),
			body: buildManagedIssueBody(problem, { channel, markerLabel, ...(summary ? { summary } : {}) }),
		};

		const labelNames: string[] = [];
		if (options.labels && options.labels.length > 0) {
			labelNames.push(...options.labels);
		}

		if (options.autoTag) {
			const name = await resolveLabelName(options.autoTag);
			if (name !== undefined && !labelNames.includes(name)) {
				labelNames.push(name);
			}
		}

		if (options.reviewedTag) {
			const name = await resolveLabelName(options.reviewedTag);
			if (name !== undefined && !labelNames.includes(name)) {
				labelNames.push(name);
			}
		}

		if (severityLabelPrefix) {
			const severityName = await resolveSeverityLabelName(problem.severity);
			if (severityName !== undefined && !labelNames.includes(severityName)) {
				labelNames.push(severityName);
			}
		}

		if (labelNames.length > 0) {
			body.labels = labelNames;
		}

		const assignees = await resolveAssignees(problem, owners);
		if (assignees.length > 0) {
			body.assignees = assignees;
		}

		const raw = await publishFeedbackIssue(options.issueFeedback, [problem], true, body,
			() => postManagedIssue(request, `${repoPath}/issues`, body));
		const externalId = extractExternalId(raw);

		const issueUrl = raw && typeof raw === "object"
			? (raw as Record<string, unknown>).html_url as string | undefined
			: undefined;

		await sendFeishuNotification(
			buildProblemIssueTitle(problem, markerPrefix),
			issueUrl,
			problem.severity,
			problem.file,
		);

		return {
			channel,
			status: "published",
			...(externalId ? { externalId } : {}),
			raw: { action: "created", issue: raw },
		};
	}

	async function createConsolidatedIssue(
		problems: readonly ReviewProblem[],
		summary: string | undefined,
		owners: OwnersConfig | undefined,
	): Promise<DispatchResult> {
		const scopeFingerprint = currentScopeFingerprint;
		const body: Record<string, unknown> = {
			title: buildConsolidatedIssueTitle(problems, markerPrefix),
			body: buildConsolidatedIssueBody(problems, { channel, markerLabel, scopeFingerprint, ...(summary ? { summary } : {}), ...(options.headSha ? { headSha: options.headSha } : {}) }),
		};

		const labelNames: string[] = [];
		if (options.labels && options.labels.length > 0) {
			labelNames.push(...options.labels);
		}

		if (options.autoTag) {
			const name = await resolveLabelName(options.autoTag);
			if (name !== undefined && !labelNames.includes(name)) {
				labelNames.push(name);
			}
		}

		if (options.reviewedTag) {
			const name = await resolveLabelName(options.reviewedTag);
			if (name !== undefined && !labelNames.includes(name)) {
				labelNames.push(name);
			}
		}

		if (severityLabelPrefix) {
			const highest = getHighestSeverity(problems);
			if (highest) {
				const severityName = await resolveSeverityLabelName(highest);
				if (severityName !== undefined && !labelNames.includes(severityName)) {
					labelNames.push(severityName);
				}
			}
		}

		if (labelNames.length > 0) {
			body.labels = labelNames;
		}

		const allAssignees = await collectAllAssignees(problems, owners);
		if (allAssignees.length > 0) {
			body.assignees = allAssignees;
		}

		const raw = await publishFeedbackIssue(options.issueFeedback, problems, false, body,
			() => postManagedIssue(request, `${repoPath}/issues`, body));
		const externalId = extractExternalId(raw);

		const issueUrl = raw && typeof raw === "object"
			? (raw as Record<string, unknown>).html_url as string | undefined
			: undefined;

		const highest = getHighestSeverity(problems);
		await sendFeishuNotification(
			buildConsolidatedIssueTitle(problems, markerPrefix),
			issueUrl,
			highest ?? "info",
			`${problems.length} problems`,
		);

		return {
			channel,
			status: "published",
			...(externalId ? { externalId } : {}),
			raw: { action: "created_consolidated", issue: raw },
		};
	}

	async function updateConsolidatedIssue(
		existing: ManagedGithubIssue,
		problems: readonly ReviewProblem[],
		summary: string | undefined,
		categorization?: ConsolidatedIssueCategorization,
		context?: ConsolidatedIssueUpdateContext,
	): Promise<DispatchResult> {
		const scopeFingerprint = context?.scopeFingerprint ?? currentScopeFingerprint;
		const headSha = context?.headSha ?? options.headSha;
		const body: Record<string, unknown> = {
			title: buildUpdatedConsolidatedIssueTitle(
				existing.title,
				problems,
				markerPrefix,
				categorization,
			),
			body: buildConsolidatedIssueBody(problems, {
				channel, markerLabel, scopeFingerprint,
				previousBody: existing.body,
				...(summary ? { summary } : {}),
				...(headSha ? { headSha } : {}),
				...(categorization ? { categorization } : {}),
			}),
		};

		if (severityLabelPrefix) {
			const labelNames: string[] = [];
			const highest = getHighestSeverity(problems);
			if (highest) {
				const severityName = await resolveSeverityLabelName(highest);
				if (severityName !== undefined) {
					labelNames.push(severityName);
				}
			}
			if (labelNames.length > 0) {
				body.labels = labelNames;
			}
		}

		if (context?.reopen) body.state = "open";
		const raw = await publishFeedbackIssue(options.issueFeedback, problems, false, body,
			() => request("PATCH", `${repoPath}/issues/${existing.number}`, body), existing.number);
		if (context?.reopen && !confirmedReopen(raw, existing.number, false)) throw new Error("Unconfirmed issue reopen");
		return {
			channel,
			status: "published",
			externalId: String(existing.number),
			raw: { action: "updated_consolidated", issueNumber: existing.number, issue: raw },
		};
	}

	async function collectAllAssignees(problems: readonly ReviewProblem[], owners: OwnersConfig | undefined): Promise<string[]> {
		const assigneeSet = new Set<string>();
		for (const problem of problems) {
			for (const assignee of await resolveAssignees(problem, owners)) {
				assigneeSet.add(assignee);
			}
		}
		return [...assigneeSet];
	}

	async function resolveIssue(issue: ManagedGithubIssue, categorization?: ConsolidatedIssueCategorization): Promise<DispatchResult | undefined> {
		if (resolvedAction === "none") {
			return undefined;
		}

		if (categorization && issue.scopeFingerprint) {
			issue = { ...issue, body: buildConsolidatedIssueBody([], {
				channel, markerLabel, scopeFingerprint: issue.scopeFingerprint,
				markResolved: resolvedAction === "mark_resolved",
				previousBody: issue.body,
				summary: extractConsolidatedIssueSummary(issue.body) ?? "",
				...(options.headSha ? { headSha: options.headSha } : {}),
				categorization,
			}) };
		}

		const closeBody = resolvedAction === "mark_resolved" && !(categorization && issue.scopeFingerprint)
			? assertManagedIssueBodyBudget(managedIssueBodyWithResolvedPrefix(issue.body)) : issue.body;
		const lifecycleMsg = [
			"🤖 **AICR lifecycle:** this managed problem is no longer present in the latest analysis.",
			"",
			resolvedAction === "mark_resolved"
				? "Marking as resolved and closing. Reopen it if the problem is still valid."
				: "Closing the issue automatically. Reopen it if the problem is still valid.",
		].join("\n");

		await request("POST", `${repoPath}/issues/${issue.number}/comments`, {
			body: lifecycleMsg,
		});

		if (resolvedAction === "mark_resolved") {
			await request("PATCH", `${repoPath}/issues/${issue.number}`, {
				body: closeBody,
				state: "closed",
			});
		} else {
			await request("PATCH", `${repoPath}/issues/${issue.number}`, { state: "closed", ...(categorization ? { body: issue.body } : {}) });
		}

		const raw = await request("GET", `${repoPath}/issues/${issue.number}`);
		if (categorization && issueMode === "consolidated" && options.targetKind === "pull_request" && options.pullNumber !== undefined) {
			await rememberClosure(options.closureReceipts, raw, issue.number, false, closeBody, currentScopeFingerprint, options.headSha);
		}
		return {
			channel,
			status: "published",
			externalId: String(issue.number),
			raw: { action: resolvedAction === "mark_resolved" ? "mark_resolved" : "closed", issueNumber: issue.number, issue: raw },
		};
	}

	const dispatcher = {
		async reconcileProblems(rawProblems: readonly ReviewProblem[], summary?: string, reconcileOptions?: ReconcileProblemsOptions): Promise<readonly DispatchResult[]> {
			const reviewedFiles = reconcileOptions?.reviewedFiles;
			const problems = dedupProblemsByFingerprint([...rawProblems]);
			if (await recoverFeedbackIssues(options.issueFeedback, problems, issueMode === "per_problem",
				listManagedOpenIssues, request, repoPath)) return [];
			let owners: OwnersConfig | undefined;

			if (addOwnersAsAssignees) {
				const ownersContent = await fetchOwnersContent();
				if (ownersContent) {
					owners = parseOwnersContent(ownersContent);
				}
			}

			if (issueMode === "consolidated" || issueMode === "per_commit") {
				const scopeFingerprint = currentScopeFingerprint;
				const numberedPull = issueMode === "consolidated" && options.targetKind === "pull_request" && options.pullNumber !== undefined;
				const existingIssues = (await listManagedOpenIssues()).filter(issue => !numberedPull || issue.scopeFingerprint === scopeFingerprint);
				if (numberedPull && existingIssues.length > 1) throw new Error("Ambiguous managed PR reports");
				const existingConsolidated = existingIssues.find(
					(issue) => issue.scopeFingerprint === scopeFingerprint,
				);

				const results: DispatchResult[] = [];
				const preparedProblems = problems.map(ensureProblemFingerprint);
				if (numberedPull && reconcileOptions?.incompleteCoverage && !preparedProblems.length) return results;
				if (numberedPull && !existingConsolidated && preparedProblems.length && options.closureReceipts &&
					(resolvedAction === "close" || resolvedAction === "mark_resolved")) {
					const reopened = await reopenRecurrence(options.closureReceipts, request, repoPath, false, scopeFingerprint,
						options.headSha, preparedProblems, issue => updateConsolidatedIssue(issue, preparedProblems, summary,
							undefined, { scopeFingerprint, reopen: true }));
					if (reopened) return reopened;
				}

				if (preparedProblems.length === 0) {
					if (resolvedAction === "none") return results;
					if (numberedPull && !options.resolutionAnalyzer) return results;

					for (const issue of existingIssues) {
						if (!issue.scopeFingerprint) continue;
						const isCurrentScope = issue.scopeFingerprint === scopeFingerprint;
						if (!isCurrentScope || numberedPull) {
							if (issueMode !== "consolidated") continue;
							if (!isCurrentScope && (!reviewedFiles || reviewedFiles.length === 0)) continue;
							const storedCommit = extractCommitFromIssueBody(issue.body);
							if (!storedCommit || !options.headSha) continue;
							if (numberedPull && storedCommit === options.headSha) continue;
							const isAtOrAfter = await verifyCommitAtOrAfter(request, repoPath, storedCommit, options.headSha);
							if (isAtOrAfter !== true) continue;
						}

						const prepared = await prepareStoredConsolidatedReconciliation(
							issue.body,
							preparedProblems,
							reviewedFiles,
							options.resolutionAnalyzer,
							true,
						);
						if (!prepared) {
							if (isCurrentScope && !options.resolutionAnalyzer && (!reviewedFiles || reviewedFiles.length === 0)) {
								const result = await resolveIssue(issue);
								if (result) results.push(result);
							}
							continue;
						}
						if (!prepared.hasChanges) continue;
						if (prepared.openProblems.length === 0) {
							const result = await resolveIssue(issue, prepared.categorization);
							if (result) results.push(result);
							continue;
						}

						results.push(await updateConsolidatedIssue(
							issue,
							prepared.relevantCurrentProblems,
							extractConsolidatedIssueSummary(issue.body),
							prepared.categorization,
							{
								scopeFingerprint: issue.scopeFingerprint,
								...(options.headSha ? { headSha: options.headSha } : {}),
							},
						));
					}
					return results;
				}

				if (existingConsolidated) {
					const storedCommit = extractCommitFromIssueBody(existingConsolidated.body);
					const storedFingerprints = activeFingerprintsForReview(existingConsolidated.body, preparedProblems);
					const resolvedDetails = parseConsolidatedBodyProblemInfo(existingConsolidated.body);

					if (storedCommit && options.headSha && storedCommit !== options.headSha) {
						const isCurrentAtOrAfter = await verifyCommitAtOrAfter(request, repoPath, storedCommit, options.headSha);
						if (isCurrentAtOrAfter === false) {
							return results;
						}
						if (isCurrentAtOrAfter === undefined) {
							if (numberedPull) return results;
							results.push(await updateConsolidatedIssue(existingConsolidated, preparedProblems, summary));
							return results;
						}
					}

					const isSameCommit = storedCommit && options.headSha && storedCommit === options.headSha;

					if (numberedPull && isSameCommit && options.headSha) {
						const replay = prepareSameHeadReview(existingConsolidated, preparedProblems, {
							channel, markerLabel, markerPrefix, scopeFingerprint, headSha: options.headSha, summary,
						});
						if (replay === "skip") return results;
						results.push(await updateConsolidatedIssue(existingConsolidated, preparedProblems, summary, replay));
					} else if (storedFingerprints.size > 0 && !isSameCommit) {
						const previousFilesByFingerprint = new Map<string, string>();
						for (const [fp, info] of resolvedDetails) {
							previousFilesByFingerprint.set(fp, info.file);
						}
						const categorized = categorizeProblems(preparedProblems, storedFingerprints, {
							previousFilesByFingerprint,
							...(reviewedFiles ? { reviewedFiles } : {}),
						});
						const confirmed = await confirmResolvedFingerprints(
							categorized.resolvedFingerprints,
							resolvedDetails,
							numberedPull && reconcileOptions?.incompleteCoverage ? retainUnverified :
								options.resolutionAnalyzer ?? (numberedPull ? retainUnverified : undefined),
						);
						const retainedFingerprints = new Set([
							...categorized.retainedFingerprints,
							...confirmed.retainedFingerprints,
						]);
						const retainedProblems = buildRetainedProblems(retainedFingerprints, resolvedDetails);
						if (retainedFingerprints.size > retainedProblems.length) {
							return results;
						}
						if (confirmed.resolvedFingerprints.size > 0 || retainedProblems.length > 0) {
							results.push(await updateConsolidatedIssue(existingConsolidated, preparedProblems, summary, {
								newProblems: categorized.newProblems,
								stillOpenProblems: categorized.stillOpenProblems,
								retainedProblems,
								resolvedFingerprints: confirmed.resolvedFingerprints,
								resolvedDetails,
							}));
						} else {
							results.push(await updateConsolidatedIssue(existingConsolidated, preparedProblems, summary));
						}
					} else {
						results.push(await updateConsolidatedIssue(existingConsolidated, preparedProblems, summary));
					}
				} else {
					results.push(await createConsolidatedIssue(preparedProblems, summary, owners));
				}

				if (resolvedAction !== "none") {
					for (const issue of existingIssues) {
						if (!issue.scopeFingerprint) continue;
						if (issue.scopeFingerprint === scopeFingerprint) {
							if (existingConsolidated && issue.number !== existingConsolidated.number) {
								const result = await resolveIssue(issue);
								if (result) results.push(result);
							}
							continue;
						}
						if (issueMode !== "consolidated") continue;

						const storedCommit = extractCommitFromIssueBody(issue.body);
						if (!storedCommit || !options.headSha) continue;
						const isAtOrAfter = await verifyCommitAtOrAfter(request, repoPath, storedCommit, options.headSha);
						if (isAtOrAfter !== true) continue;

						const prepared = await prepareStoredConsolidatedReconciliation(
							issue.body,
							preparedProblems,
							reviewedFiles,
							options.resolutionAnalyzer,
						);
						if (!prepared?.hasChanges) continue;
						if (prepared.openProblems.length === 0) {
							const result = await resolveIssue(issue, prepared.categorization);
							if (result) results.push(result);
							continue;
						}

						results.push(await updateConsolidatedIssue(
							issue,
							prepared.relevantCurrentProblems,
							extractConsolidatedIssueSummary(issue.body),
							prepared.categorization,
							{
								scopeFingerprint: issue.scopeFingerprint,
								...(options.headSha ? { headSha: options.headSha } : {}),
							},
						));
					}
				}

				return results;
			}
			const preparedProblems = problems.map(ensureProblemFingerprint);

			const currentFingerprints = new Set(preparedProblems.map((problem) => problem.fingerprint!));
			const existingIssues = await listManagedOpenIssues();
			const existingByFingerprint = new Map<string, ManagedGithubIssue>();
			for (const issue of existingIssues) {
				if (issue.fingerprint) {
					existingByFingerprint.set(issue.fingerprint, issue);
				}
			}

			const results: DispatchResult[] = [];
			for (const problem of preparedProblems) {
				if (!existingByFingerprint.has(problem.fingerprint!)) {
					results.push(await createIssue(problem, summary, owners));
				}
			}

			// An empty review with a resolution analyzer may verify findings
			// beyond the current diff's file coverage; without one, coverage
			// still gates closing.
			const verifyBeyondCoverage = preparedProblems.length === 0 && options.resolutionAnalyzer !== undefined;
			for (const issue of existingIssues) {
				if (!issue.fingerprint || currentFingerprints.has(issue.fingerprint)) {
					continue;
				}

				if (!verifyBeyondCoverage && !isFileCoveredByReview(issue.file, reviewedFiles)) {
					continue;
				}

				if (!await isManagedIssueResolutionConfirmed(issue, options.resolutionAnalyzer)) {
					continue;
				}

				const result = await resolveIssue(issue);
				if (result) {
					results.push(result);
				}
			}

			return results;
		},
	};

	return dispatcher;
}

export interface GitlabMergeRequestReviewOptions {
	readonly feedback?: ManagedReviewFeedback | undefined;
	readonly baseUrl?: string;
	readonly token?: string;
	readonly projectId: string | number;
	readonly mergeRequestIid: number;
	readonly baseSha?: string;
	readonly startSha?: string;
	readonly headSha?: string;
	readonly channelName?: string;
	readonly fetch?: FetchLike;
	readonly severityLabelPrefix?: string;
	readonly severityLabelColors?: Readonly<Record<string, string>>;
	readonly autoTag?: string;
	readonly reviewedTag?: string;
}

export interface GitlabMergeRequestReviewDispatcher {
	publishProblem(problem: ReviewProblem): Promise<DispatchResult>;
	publishSummary?(summary: string, problems?: readonly ReviewProblem[]): Promise<DispatchResult>;
}

export function createGitlabMergeRequestReviewDispatcher(
	options: GitlabMergeRequestReviewOptions,
): GitlabMergeRequestReviewDispatcher {
	const fetchImpl = publicationFetch(options.fetch ?? defaultFetch(), "gitlab");
	const baseUrl = (options.baseUrl ?? "https://gitlab.com").replace(/\/+$/u, "");
	const channel = options.channelName ?? "gitlab_mr_review";
	const projectPath = encodePathSegment(String(options.projectId));
	const mrPath = [baseUrl, "api/v4/projects", projectPath, "merge_requests", String(options.mergeRequestIid)].join("/");
	const headers: Record<string, string> = {
		"content-type": "application/json",
	};
	if (options.token) {
		headers["private-token"] = options.token;
	}

	async function post(endpoint: string, body: Record<string, unknown>, errorLabel: string): Promise<DispatchResult> {
		const response = await fetchImpl(endpoint, {
			method: "POST",
			headers,
			body: JSON.stringify(body),
		});

		if (!response.ok) {
			throw new OutputDispatchError(`${errorLabel} returned ${response.status}.`, {
				status: response.status,
				responseBody: await response.text(),
			});
		}

		const raw = await response.json();
		const externalId = extractExternalId(raw);
		return {
			channel,
			status: "published",
			...(externalId ? { externalId } : {}),
			raw,
		};
	}

	function canPublishLineComment(problem: ReviewProblem): boolean {
		return problem.lineCommentAllowed !== false && Boolean(options.baseSha && options.headSha);
	}

	const notesEndpoint = `${mrPath}/notes`;
	function verifiedNote(data: unknown): Record<string, unknown> | undefined {
		if (!data || typeof data !== "object" || !options.feedback?.repositoryId) return;
		const note = data as Record<string, unknown>;
		const user = note.author as { id?: unknown } | undefined;
		if (String(user?.id) !== options.feedback.botId || String(note.project_id) !== options.feedback.repositoryId ||
			note.noteable_type !== "MergeRequest" || String(note.noteable_iid) !== String(options.mergeRequestIid) ||
			note.system !== false || note.internal === true || note.confidential === true || typeof note.body !== "string") return;
		return { ...note, user };
	}
	function matchesLineNote(note: Record<string, unknown>, problem: ReviewProblem) {
		const position = note.position as Record<string, unknown> | undefined;
		if (position && (position.new_path !== problem.file || position.new_line !== problem.line ||
			position.head_sha !== options.headSha)) return false;
		const body = String(note.body).replaceAll("\r\n", "\n").trimEnd();
		return body.replace(/\n\nF-[0-9A-F]{16}$/u, "") === renderProblemMarkdown(problem).replaceAll("\r\n", "\n");
	}
	async function findFeedbackNotes(line?: ReviewProblem): Promise<ManagedReviewComment[]> {
		const comments: ManagedReviewComment[] = [];
		const ids = new Set<number>();
		// Reconcile an uncertain POST only on a complete, bounded read. Never post a second copy.
		for (let page = 1; page <= 10; page++) {
			const response = await fetchImpl(`${notesEndpoint}?order_by=created_at&sort=asc&per_page=100&page=${page}`,
				{ method: "GET", headers });
			if (!response.ok) throw new Error("Unable to verify GitLab note receipts");
			const notes: unknown = await response.json();
			if (!Array.isArray(notes) || notes.length > 100) throw new Error("Invalid GitLab notes page");
			for (const note of notes) {
				if (!Number.isSafeInteger(note?.id) || ids.has(note.id)) throw new Error("Ambiguous GitLab note page");
				ids.add(note.id);
				const verified = verifiedNote(note);
				if (!verified) continue;
				if (!line) comments.push(...parseManagedReviewComments([verified], options.feedback?.botId));
				else if (matchesLineNote(verified, line)) comments.push({ id: note.id, body: note.body, scope: channel });
			}
			const next = response.headers?.get("x-next-page")?.trim();
			const linked = /\brel\s*=\s*"?next\b/iu.test(response.headers?.get("link") ?? "");
			if ((next && next !== String(page + 1)) || (!notes.length && (next || linked))) {
				throw new Error("Incomplete GitLab note page");
			}
			if (!next && !linked && notes.length < 100) return comments;
		}
		throw new Error("GitLab notes page limit reached");
	}
	let attachSummaryLabels: (problems?: readonly ReviewProblem[]) => Promise<void> = () => Promise.resolve();

	async function postProblem(problem: ReviewProblem, body: string): Promise<DispatchResult> {
		if (canPublishLineComment(problem)) {
			try {
				return await post(`${mrPath}/discussions`, {
					body, position: {
						position_type: "text", base_sha: options.baseSha,
						start_sha: options.startSha ?? options.baseSha, head_sha: options.headSha,
						old_path: problem.file, new_path: problem.file, new_line: problem.line,
					},
				}, "GitLab merge request discussion API");
			} catch (error) {
				if (!(error instanceof OutputDispatchError) || !error.status || !shouldFallbackToGeneralComment(error.status)) throw error;
			}
		}
		return post(notesEndpoint, { body }, "GitLab merge request note API");
	}

	const dispatcher: GitlabMergeRequestReviewDispatcher = {
		async publishProblem(problem: ReviewProblem): Promise<DispatchResult> {
			const text = renderProblemMarkdown(problem);
			if (!options.feedback) return postProblem(problem, text);
			return options.feedback.publish([problem], async ([reference]) => {
				const sent = await postProblem(problem, text + "\n\n" + reference);
				// GitLab returns a thread for a diff and a note for a fallback. Only the note owns the reference.
				const notes = (sent.raw as { notes?: unknown } | undefined)?.notes;
				const note = verifiedNote(Array.isArray(notes) && notes.length === 1 ? notes[0] : sent.raw);
				if (!note || !matchesLineNote(note, problem)) throw new Error("Invalid GitLab line note receipt");
				return { ...sent, raw: note, externalId: String(note.id) };
			}, () => findFeedbackNotes(problem), "line");
		},
		async publishSummary(summary: string, problems?: readonly ReviewProblem[]): Promise<DispatchResult> {
			let result: DispatchResult | undefined;
			if (summary.trim() && options.feedback && problems?.length) {
				result = await options.feedback.publish(problems, async references => {
					const body = buildReviewSummaryCommentBody(summary,
						withFeedbackReferences(problems, references, options.feedback?.botLogin), new Set(), channel, options.headSha);
					const sent = await post(notesEndpoint, { body }, "GitLab merge request note API");
					return { ...sent, raw: verifiedNote(sent.raw) };
				}, findFeedbackNotes);
			} else if (summary.trim()) {
				result = await post(notesEndpoint, { body: summary }, "GitLab merge request note API");
			}
			await attachSummaryLabels(problems);

			return result ?? { channel, status: "published", raw: {} };
		},
	};

	if (options.severityLabelPrefix || options.autoTag || options.reviewedTag) {
		const labelCache = new Map<string, string>();
		const gitlabProjectPath = [
			baseUrl,
			"api/v4/projects",
			projectPath,
		].join("/");
		const severityColors = { ...DEFAULT_SEVERITY_COLORS, ...(options.severityLabelColors ?? {}) };

		function normalizeGitlabLabelColor(color: string): string {
			return color.startsWith("#") ? color : `#${color}`;
		}

		async function resolveLabelNameByString(labelName: string, color?: string): Promise<string | undefined> {
			const cached = labelCache.get(labelName);
			if (cached !== undefined) {
				return cached;
			}

			try {
				const resp = await fetchImpl(`${gitlabProjectPath}/labels?search=${encodeURIComponent(labelName)}`, { headers });
				if (resp.ok) {
					const list = await resp.json();
					if (Array.isArray(list)) {
						for (const label of list) {
							if (label && typeof label === "object" && (label as Record<string, unknown>).name === labelName) {
								labelCache.set(labelName, labelName);
								return labelName;
							}
						}
					}
				}
			} catch {
				// not found
			}

			const normalizedColor = normalizeGitlabLabelColor(color ?? "#ededed");
			try {
				const resp = await fetchImpl(`${gitlabProjectPath}/labels`, {
					method: "POST",
					headers,
					body: JSON.stringify({ name: labelName, color: normalizedColor }),
				});
				if (resp.ok) {
					const created = await resp.json();
					if (created && typeof created === "object") {
						const createdName = (created as Record<string, unknown>).name;
						if (createdName === labelName) {
							labelCache.set(labelName, labelName);
							return labelName;
						}
					}
				}
			} catch {
				// label creation failed
			}

			return undefined;
		}

		async function resolveSeverityLabelName(severity: string): Promise<string | undefined> {
			if (!options.severityLabelPrefix) {
				return undefined;
			}
			return resolveLabelNameByString(`${options.severityLabelPrefix}${severity}`, severityColors[severity] ?? "#ededed");
		}

		attachSummaryLabels = async (problems?: readonly ReviewProblem[]): Promise<void> => {
			const labelNames: string[] = [];

			if (options.autoTag) {
				const name = await resolveLabelNameByString(options.autoTag);
				if (name !== undefined) {
					labelNames.push(name);
				}
			}

			if (options.reviewedTag) {
				const name = await resolveLabelNameByString(options.reviewedTag);
				if (name !== undefined) {
					labelNames.push(name);
				}
			}

			const allProblems = problems ?? [];
			const highest = getHighestSeverity(allProblems);
			if (highest) {
				const severityName = await resolveSeverityLabelName(highest);
				if (severityName !== undefined && !labelNames.includes(severityName)) {
					labelNames.push(severityName);
				}
			}

			if (labelNames.length === 0) {
				return;
			}

			try {
				const addLabelsParam = labelNames.map((n) => encodeURIComponent(n)).join(",");
				await fetchImpl(`${gitlabProjectPath}/merge_requests/${options.mergeRequestIid}?add_labels=${addLabelsParam}`, {
					method: "PUT",
					headers,
				});
			} catch {
				// label attachment failed, non-critical
			}
		};
	}

	return dispatcher;
}

export type GitlabProblemIssueResolvedAction = "none" | "close" | "mark_resolved" | "delete";

export interface GitlabProblemIssueOptions {
	readonly closureReceipts?: IssueClosureReceipts;
	readonly issueFeedback?: ManagedIssueFeedback;
	readonly baseUrl?: string;
	readonly token?: string;
	readonly projectId: string | number;
	readonly channelName?: string;
	readonly markerPrefix?: string;
	readonly markerLabel?: string;
	readonly labels?: readonly string[];
	readonly issueMode?: ProblemIssueMode;
	readonly resolvedAction?: GitlabProblemIssueResolvedAction;
	readonly maxRecentIssues?: number;
	readonly fetch?: FetchLike;
	readonly assignCommitter?: boolean;
	readonly committerUsername?: string;
	readonly fallbackCommitterUsername?: string;
	readonly ownersFilePath?: string;
	readonly ownersContent?: string;
	readonly addOwnersAsAssignees?: boolean;
	readonly ref?: string;
	readonly headSha?: string;
	readonly targetKind?: string;
	readonly pullNumber?: number;
	readonly branch?: string;
	readonly severityLabelPrefix?: string;
	readonly severityLabelColors?: Readonly<Record<string, string>>;
	readonly notifyFeishu?: {
		readonly webhookUrl: string;
		readonly secret?: string;
	};
	readonly autoTag?: string;
	readonly reviewedTag?: string;
	readonly resolutionAnalyzer?: ProblemResolutionAnalyzer;
}

export interface GitlabProblemIssueDispatcher {
	reconcileProblems(problems: readonly ReviewProblem[], summary?: string, options?: ReconcileProblemsOptions): Promise<readonly DispatchResult[]>;
}

interface ManagedGitlabIssue {
	readonly iid: number;
	readonly title: string;
	readonly body: string;
	readonly state: string;
	readonly url?: string;
	readonly fingerprint?: string;
	readonly scopeFingerprint?: string;
	readonly file?: string;
}

function parseManagedGitlabIssues(raw: unknown, markerPrefix: string, markerLabel: string): readonly ManagedGitlabIssue[] {
	if (!Array.isArray(raw)) {
		return [];
	}

	const issues: ManagedGitlabIssue[] = [];
	for (const entry of raw) {
		if (!entry || typeof entry !== "object") {
			continue;
		}

		const rawIssue = entry as Record<string, unknown>;
		const iid = rawIssue.iid;
		const title = String(rawIssue.title ?? "");
		const body = String(rawIssue.description ?? "");
		const state = String(rawIssue.state ?? "");
		if (typeof iid !== "number" || !Number.isInteger(iid) || !title.startsWith(markerPrefix) || !hasManagedProblemIssueMarker(body)) {
			continue;
		}

		if (!body.includes(`<!-- aicr:label=${markerLabel} -->`)) {
			continue;
		}

		const fingerprint = extractManagedIssueFingerprint(body);
		const scopeFingerprint = extractConsolidatedScopeFingerprint(body);
		const file = extractManagedIssueFile(body);
		issues.push({
			iid,
			title,
			body,
			state,
			...(typeof rawIssue.web_url === "string" ? { url: rawIssue.web_url } : {}),
			...(fingerprint ? { fingerprint } : {}),
			...(scopeFingerprint ? { scopeFingerprint } : {}),
			...(file ? { file } : {}),
		});
	}

	return issues;
}

const GITLAB_ISSUE_PAGE_SIZE = 100;

/**
 * GitLab compare has no ahead/behind status; merge_base tells ancestry:
 * base == stored → current contains stored (at or after); base == current →
 * current is behind; anything else is diverged and not safe to reconcile.
 */
async function verifyGitlabCommitAtOrAfter(
	requestFn: (method: string, url: string, body?: unknown) => Promise<unknown>,
	projectPath: string,
	storedCommit: string,
	currentCommit: string,
): Promise<boolean | undefined> {
	if (storedCommit === currentCommit) return true;
	try {
		const params = new URLSearchParams();
		params.append("refs[]", storedCommit);
		params.append("refs[]", currentCommit);
		const result = await requestFn("GET", `${projectPath}/repository/merge_base?${params.toString()}`);
		if (!result || typeof result !== "object") return undefined;
		const id = (result as Record<string, unknown>).id;
		if (typeof id !== "string") return undefined;
		if (id === storedCommit) return true;
		return false;
	} catch {
		return undefined;
	}
}

export function createGitlabProblemIssueDispatcher(options: GitlabProblemIssueOptions): GitlabProblemIssueDispatcher {
	const fetchImpl = publicationFetch(options.fetch ?? defaultFetch(), "gitlab");
	const baseUrl = (options.baseUrl ?? "https://gitlab.com").replace(/\/+$/u, "");
	const channel = options.channelName ?? "gitlab_problem_issue";
	const markerPrefix = options.markerPrefix ?? "[AICR]";
	const markerLabel = options.markerLabel ?? "aicr-managed";
	const resolvedAction = options.resolvedAction ?? "close";
	const maxRecentIssues = normalizeManagedIssueFetchLimit(options.maxRecentIssues);
	const issueMode = options.issueMode ?? "consolidated";
	const assignCommitter = options.assignCommitter ?? true;
	const addOwnersAsAssignees = options.addOwnersAsAssignees ?? false;
	const ownersFilePath = options.ownersFilePath ?? "OWNERS";
	const severityLabelPrefix = options.severityLabelPrefix;
	const severityLabelColors = options.severityLabelColors;
	const projectPath = [
		baseUrl,
		"api/v4/projects",
		encodePathSegment(String(options.projectId)),
	].join("/");
	const headers: Record<string, string> = {
		"content-type": "application/json",
	};
	if (options.token) {
		headers["private-token"] = options.token;
	}
	const scopeInput: ScopeFingerprintScope = issueMode === "per_commit" && options.headSha
		? { headSha: options.headSha }
		: options.targetKind === "pull_request"
			? {
				targetKind: "pull_request",
				...(options.pullNumber !== undefined ? { pullNumber: options.pullNumber } : {}),
				...(options.headSha ? { headSha: options.headSha } : {}),
			}
			: options.targetKind === "push"
				? {
					targetKind: "push",
					...(options.headSha ? { headSha: options.headSha } : {}),
					...(options.branch ? { branch: options.branch } : {}),
				}
				: {};
	const currentScopeFingerprint = computeScopeFingerprint(channel, String(options.projectId), "", scopeInput);

	async function request(method: string, endpoint: string, body?: unknown): Promise<unknown> {
		const response = await fetchImpl(endpoint, {
			method,
			headers,
			...(body !== undefined ? { body: JSON.stringify(body) } : {}),
		});

		if (!response.ok) {
			throw new OutputDispatchError(`GitLab problem issue API returned ${response.status}.`, {
				status: response.status,
				responseBody: await response.text(),
			});
		}

		if (response.status === 204) {
			return {};
		}

		return response.json();
	}

	async function fetchOwnersContent(): Promise<string | undefined> {
		if (options.ownersContent !== undefined) {
			return options.ownersContent;
		}

		try {
			const refParam = options.ref ? `?ref=${encodeURIComponent(options.ref)}` : "";
			const response = await fetchImpl(
				`${projectPath}/repository/files/${encodePathSegment(ownersFilePath)}/raw${refParam}`,
				{ headers },
			);
			if (!response.ok) {
				await response.text();
				return undefined;
			}
			return await response.text();
		} catch {
			return undefined;
		}
	}

	const labelNameCache = new Map<string, string>();

	async function resolveLabelName(labelName: string, color?: string): Promise<string | undefined> {
		const cached = labelNameCache.get(labelName);
		if (cached !== undefined) {
			return cached;
		}

		try {
			const listRaw = await request("GET", `${projectPath}/labels?search=${encodeURIComponent(labelName)}&per_page=100`);
			if (Array.isArray(listRaw)) {
				for (const label of listRaw) {
					if (label && typeof label === "object" && (label as Record<string, unknown>).name === labelName) {
						labelNameCache.set(labelName, labelName);
						return labelName;
					}
				}
			}
		} catch {
			// Label lookup failed, try creating
		}

		const normalizedColor = (color ?? "#ededed").startsWith("#") ? (color ?? "#ededed") : `#${color}`;
		try {
			const created = await request("POST", `${projectPath}/labels`, {
				name: labelName,
				color: normalizedColor,
			});
			if (created && typeof created === "object" && (created as Record<string, unknown>).name === labelName) {
				labelNameCache.set(labelName, labelName);
				return labelName;
			}
		} catch {
			// label creation failed
		}

		return undefined;
	}

	async function resolveSeverityLabelName(severity: string): Promise<string | undefined> {
		if (!severityLabelPrefix) {
			return undefined;
		}
		return resolveLabelName(`${severityLabelPrefix}${severity}`, severityLabelColors?.[severity] ?? DEFAULT_SEVERITY_COLORS[severity]);
	}

	async function sendFeishuNotification(
		issueTitle: string,
		issueUrl: string | undefined,
		severity: string,
		problemFile: string,
	): Promise<void> {
		if (!options.notifyFeishu) {
			return;
		}

		try {
			const repoRef = String(options.projectId);
			const issuePage = isSafeHttpUrl(issueUrl) ? new URL(issueUrl) : undefined;
			const issueRepoPath = issuePage && /^(.+)\/-\/issues\/\d+\/?$/u.exec(issuePage.pathname)?.[1];
			const issueRepoUrl = issuePage && issueRepoPath && `${issuePage.origin}${issueRepoPath}`;
			const repoContext = typeof options.projectId === "string" && !/^\d+$/u.test(options.projectId)
				? buildTemplateRepoContext({
					provider: "gitlab",
					repoRef: options.projectId,
					baseUrl,
					...(issueUrl ? { eventUrl: issueUrl } : {}),
				})
				: issueRepoUrl ? buildTemplateRepoContext({ repoRef: issueRepoUrl }) : undefined;
			const sections = [
				`**New AICR Issue Created**`,
				`**Repository:** ${repoContext?.markdownLink ?? `\`${repoRef}\``}`,
				`**Severity:** [${severity.toUpperCase()}]`,
				`**File:** ${problemFile}`,
			];
			if (isSafeHttpUrl(issueUrl)) {
				sections.push(`**Link:** [${issueTitle}](${issueUrl})`);
			} else {
				sections.push(`**Title:** ${issueTitle}`);
			}

			const timestamp = Math.floor(Date.now() / 1000);
			const body: Record<string, unknown> = buildFeishuCardBody(toFeishuMarkdown(sections.join("\n")));

			if (options.notifyFeishu.secret) {
				body.timestamp = String(timestamp);
				body.sign = await computeFeishuSign(timestamp, options.notifyFeishu.secret);
			}

			await fetchImpl(options.notifyFeishu.webhookUrl, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(body),
			});
		} catch {
			// Feishu notification failure should not block issue creation
		}
	}

	async function listManagedOpenIssues(): Promise<readonly ManagedGitlabIssue[]> {
		const pageSize = Math.min(GITLAB_ISSUE_PAGE_SIZE, maxRecentIssues);
		const maxPages = Math.ceil(maxRecentIssues / pageSize);
		const issues: ManagedGitlabIssue[] = [];
		for (let page = 1; page <= maxPages; page += 1) {
			const params = new URLSearchParams({
				state: "opened",
				order_by: "updated_at",
				sort: "desc",
				per_page: String(pageSize),
				page: String(page),
			});
			const raw = await request("GET", `${projectPath}/issues?${params.toString()}`);
			const remainingWindow = maxRecentIssues - (page - 1) * pageSize;
			const windowedRaw = Array.isArray(raw) ? raw.slice(0, remainingWindow) : raw;
			issues.push(...parseManagedGitlabIssues(windowedRaw, markerPrefix, markerLabel));
			if (!Array.isArray(raw) || raw.length < pageSize) {
				break;
			}
		}
		return issues;
	}

	// GitLab assigns issues by numeric user id; usernames resolve through the
	// users API. Unknown users drop out instead of failing the publication.
	const assigneeIdCache = new Map<string, number | undefined>();
	const assigneeIdPromises = new Map<string, Promise<number | undefined>>();

	function resolveAssigneeId(username: string): Promise<number | undefined> {
		const cached = assigneeIdCache.get(username);
		if (cached !== undefined) {
			return Promise.resolve(cached);
		}
		let pending = assigneeIdPromises.get(username);
		if (!pending) {
			pending = request("GET", `${baseUrl}/api/v4/users?username=${encodeURIComponent(username)}`)
				.then((raw) => {
					if (!Array.isArray(raw)) return undefined;
					for (const user of raw) {
						if (user && typeof user === "object" && (user as Record<string, unknown>).username === username) {
							const id = (user as Record<string, unknown>).id;
							return typeof id === "number" ? id : undefined;
						}
					}
					return undefined;
				})
				.catch(() => undefined)
				.then((id) => {
					assigneeIdCache.set(username, id);
					assigneeIdPromises.delete(username);
					return id;
				});
			assigneeIdPromises.set(username, pending);
		}
		return pending;
	}

	// The GitLab commit API exposes no platform username for a commit author, so
	// assignment relies on the webhook actor captured at receive time.
	function resolveCommitterUsername(): string | undefined {
		if (!assignCommitter) {
			return undefined;
		}
		return options.committerUsername ?? options.fallbackCommitterUsername;
	}

	async function resolveAssigneeIds(problem: ReviewProblem, owners: OwnersConfig | undefined): Promise<number[]> {
		const usernames: string[] = [];
		const committerUsername = resolveCommitterUsername();
		if (committerUsername) {
			usernames.push(committerUsername);
		}

		if (addOwnersAsAssignees && owners) {
			const matched = matchOwnersForFile(problem.file, owners);
			for (const owner of matched) {
				if (!usernames.includes(owner)) {
					usernames.push(owner);
				}
			}
		}

		const ids: number[] = [];
		for (const username of usernames) {
			const id = await resolveAssigneeId(username);
			if (id !== undefined && !ids.includes(id)) {
				ids.push(id);
			}
		}
		return ids;
	}

	async function createIssue(
		problem: ReviewProblem,
		summary: string | undefined,
		owners: OwnersConfig | undefined,
	): Promise<DispatchResult> {
		const body: Record<string, unknown> = {
			title: buildProblemIssueTitle(problem, markerPrefix),
			description: buildManagedIssueBody(problem, { channel, markerLabel, ...(summary ? { summary } : {}) }),
		};

		const labelNames: string[] = [];
		if (options.labels && options.labels.length > 0) {
			labelNames.push(...options.labels);
		}

		if (options.autoTag) {
			const name = await resolveLabelName(options.autoTag);
			if (name !== undefined && !labelNames.includes(name)) {
				labelNames.push(name);
			}
		}

		if (options.reviewedTag) {
			const name = await resolveLabelName(options.reviewedTag);
			if (name !== undefined && !labelNames.includes(name)) {
				labelNames.push(name);
			}
		}

		if (severityLabelPrefix) {
			const severityName = await resolveSeverityLabelName(problem.severity);
			if (severityName !== undefined && !labelNames.includes(severityName)) {
				labelNames.push(severityName);
			}
		}

		if (labelNames.length > 0) {
			body.labels = labelNames.join(",");
		}

		const assigneeIds = await resolveAssigneeIds(problem, owners);
		if (assigneeIds.length === 1) {
			// GitLab CE silently drops assignee_ids (multiple assignees are a
			// Premium feature); the singular field works on both tiers.
			body.assignee_id = assigneeIds[0];
		} else if (assigneeIds.length > 1) {
			body.assignee_ids = assigneeIds;
		}

		const raw = await publishFeedbackIssue(options.issueFeedback, [problem], true, body,
			() => request("POST", `${projectPath}/issues`, body));
		const issueIid = raw && typeof raw === "object" ? (raw as Record<string, unknown>).iid : undefined;
		const externalId = typeof issueIid === "number" ? String(issueIid) : extractExternalId(raw);

		const issueUrl = raw && typeof raw === "object"
			? (raw as Record<string, unknown>).web_url as string | undefined
			: undefined;

		await sendFeishuNotification(
			buildProblemIssueTitle(problem, markerPrefix),
			issueUrl,
			problem.severity,
			problem.file,
		);

		return {
			channel,
			status: "published",
			...(externalId ? { externalId } : {}),
			raw: { action: "created", issue: raw },
		};
	}

	async function collectAllAssigneeIds(problems: readonly ReviewProblem[], owners: OwnersConfig | undefined): Promise<number[]> {
		const idSet = new Set<number>();
		for (const problem of problems) {
			for (const id of await resolveAssigneeIds(problem, owners)) {
				idSet.add(id);
			}
		}
		return [...idSet];
	}

	async function createConsolidatedIssue(
		problems: readonly ReviewProblem[],
		summary: string | undefined,
		owners: OwnersConfig | undefined,
	): Promise<DispatchResult> {
		const scopeFingerprint = currentScopeFingerprint;
		const body: Record<string, unknown> = {
			title: buildConsolidatedIssueTitle(problems, markerPrefix),
			description: buildConsolidatedIssueBody(problems, { channel, markerLabel, scopeFingerprint, ...(summary ? { summary } : {}), ...(options.headSha ? { headSha: options.headSha } : {}) }),
		};

		const labelNames: string[] = [];
		if (options.labels && options.labels.length > 0) {
			labelNames.push(...options.labels);
		}

		if (options.autoTag) {
			const name = await resolveLabelName(options.autoTag);
			if (name !== undefined && !labelNames.includes(name)) {
				labelNames.push(name);
			}
		}

		if (options.reviewedTag) {
			const name = await resolveLabelName(options.reviewedTag);
			if (name !== undefined && !labelNames.includes(name)) {
				labelNames.push(name);
			}
		}

		if (severityLabelPrefix) {
			const highest = getHighestSeverity(problems);
			if (highest) {
				const severityName = await resolveSeverityLabelName(highest);
				if (severityName !== undefined && !labelNames.includes(severityName)) {
					labelNames.push(severityName);
				}
			}
		}

		if (labelNames.length > 0) {
			body.labels = labelNames.join(",");
		}

		const allAssigneeIds = await collectAllAssigneeIds(problems, owners);
		if (allAssigneeIds.length === 1) {
			// See createIssue: CE ignores the plural field.
			body.assignee_id = allAssigneeIds[0];
		} else if (allAssigneeIds.length > 1) {
			body.assignee_ids = allAssigneeIds;
		}

		const raw = await publishFeedbackIssue(options.issueFeedback, problems, false, body,
			() => request("POST", `${projectPath}/issues`, body));
		const issueIid = raw && typeof raw === "object" ? (raw as Record<string, unknown>).iid : undefined;
		const externalId = typeof issueIid === "number" ? String(issueIid) : extractExternalId(raw);

		const issueUrl = raw && typeof raw === "object"
			? (raw as Record<string, unknown>).web_url as string | undefined
			: undefined;

		const highest = getHighestSeverity(problems);
		await sendFeishuNotification(
			buildConsolidatedIssueTitle(problems, markerPrefix),
			issueUrl,
			highest ?? "info",
			`${problems.length} problems`,
		);

		return {
			channel,
			status: "published",
			...(externalId ? { externalId } : {}),
			raw: { action: "created_consolidated", issue: raw },
		};
	}

	async function updateConsolidatedIssue(
		existing: ManagedGitlabIssue,
		problems: readonly ReviewProblem[],
		summary: string | undefined,
		categorization?: ConsolidatedIssueCategorization,
		context?: ConsolidatedIssueUpdateContext,
	): Promise<DispatchResult> {
		const scopeFingerprint = context?.scopeFingerprint ?? currentScopeFingerprint;
		const headSha = context?.headSha ?? options.headSha;
		const body: Record<string, unknown> = {
			title: buildUpdatedConsolidatedIssueTitle(
				existing.title,
				problems,
				markerPrefix,
				categorization,
			),
			description: buildConsolidatedIssueBody(problems, {
				channel, markerLabel, scopeFingerprint,
				previousBody: existing.body,
				...(summary ? { summary } : {}),
				...(headSha ? { headSha } : {}),
				...(categorization ? { categorization } : {}),
			}),
		};

		if (severityLabelPrefix) {
			const labelNames: string[] = [];
			const highest = getHighestSeverity(problems);
			if (highest) {
				const severityName = await resolveSeverityLabelName(highest);
				if (severityName !== undefined) {
					labelNames.push(severityName);
				}
			}
			if (labelNames.length > 0) {
				body.labels = labelNames.join(",");
			}
		}

		if (context?.reopen) body.state_event = "reopen";
		const raw = await publishFeedbackIssue(options.issueFeedback, problems, false, body,
			() => request("PUT", `${projectPath}/issues/${existing.iid}`, body), existing.iid);
		if (context?.reopen && !confirmedReopen(raw, existing.iid, true)) throw new Error("Unconfirmed issue reopen");
		return {
			channel,
			status: "published",
			externalId: String(existing.iid),
			raw: { action: "updated_consolidated", issueIid: existing.iid, issue: raw },
		};
	}

	async function resolveIssue(issue: ManagedGitlabIssue, categorization?: ConsolidatedIssueCategorization): Promise<DispatchResult | undefined> {
		if (resolvedAction === "none") {
			return undefined;
		}

		if (resolvedAction === "delete") {
			const raw = await request("DELETE", `${projectPath}/issues/${issue.iid}`);
			return {
				channel,
				status: "published",
				externalId: String(issue.iid),
				raw: { action: "deleted", issueIid: issue.iid, response: raw },
			};
		}

		if (categorization && issue.scopeFingerprint) {
			issue = { ...issue, body: buildConsolidatedIssueBody([], {
				channel, markerLabel, scopeFingerprint: issue.scopeFingerprint,
				markResolved: resolvedAction === "mark_resolved",
				previousBody: issue.body,
				summary: extractConsolidatedIssueSummary(issue.body) ?? "",
				...(options.headSha ? { headSha: options.headSha } : {}),
				categorization,
			}) };
		}

		const closeBody = resolvedAction === "mark_resolved" && !(categorization && issue.scopeFingerprint)
			? assertManagedIssueBodyBudget(managedIssueBodyWithResolvedPrefix(issue.body)) : issue.body;
		const lifecycleMsg = [
			"🤖 **AICR lifecycle:** this managed problem is no longer present in the latest analysis.",
			"",
			resolvedAction === "mark_resolved"
				? "Marking as resolved and closing. Reopen it if the problem is still valid."
				: "Closing the issue automatically. Reopen it if the problem is still valid.",
		].join("\n");

		await request("POST", `${projectPath}/issues/${issue.iid}/notes`, {
			body: lifecycleMsg,
		});

		if (resolvedAction === "mark_resolved") {
			await request("PUT", `${projectPath}/issues/${issue.iid}`, {
				description: closeBody,
				state_event: "close",
			});
		} else {
			await request("PUT", `${projectPath}/issues/${issue.iid}`, { state_event: "close", ...(categorization ? { description: issue.body } : {}) });
		}

		const raw = await request("GET", `${projectPath}/issues/${issue.iid}`);
		if (categorization && issueMode === "consolidated" && options.targetKind === "pull_request" && options.pullNumber !== undefined) {
			await rememberClosure(options.closureReceipts, raw, issue.iid, true, closeBody, currentScopeFingerprint, options.headSha);
		}
		return {
			channel,
			status: "published",
			externalId: String(issue.iid),
			raw: { action: resolvedAction === "mark_resolved" ? "mark_resolved" : "closed", issueIid: issue.iid, issue: raw },
		};
	}

	const dispatcher = {
		async reconcileProblems(rawProblems: readonly ReviewProblem[], summary?: string, reconcileOptions?: ReconcileProblemsOptions): Promise<readonly DispatchResult[]> {
			const reviewedFiles = reconcileOptions?.reviewedFiles;
			const problems = dedupProblemsByFingerprint([...rawProblems]);
			if (await recoverFeedbackIssues(options.issueFeedback, problems, issueMode === "per_problem",
				listManagedOpenIssues, request, projectPath)) return [];
			let owners: OwnersConfig | undefined;

			if (addOwnersAsAssignees) {
				const ownersContent = await fetchOwnersContent();
				if (ownersContent) {
					owners = parseOwnersContent(ownersContent);
				}
			}

			if (issueMode === "consolidated" || issueMode === "per_commit") {
				const scopeFingerprint = currentScopeFingerprint;
				const numberedPull = issueMode === "consolidated" && options.targetKind === "pull_request" && options.pullNumber !== undefined;
				const existingIssues = (await listManagedOpenIssues()).filter(issue => !numberedPull || issue.scopeFingerprint === scopeFingerprint);
				if (numberedPull && existingIssues.length > 1) throw new Error("Ambiguous managed PR reports");
				const existingConsolidated = existingIssues.find(
					(issue) => issue.scopeFingerprint === scopeFingerprint,
				);

				const results: DispatchResult[] = [];
				const preparedProblems = problems.map(ensureProblemFingerprint);
				if (numberedPull && reconcileOptions?.incompleteCoverage && !preparedProblems.length) return results;
				if (numberedPull && !existingConsolidated && preparedProblems.length && options.closureReceipts &&
					(resolvedAction === "close" || resolvedAction === "mark_resolved")) {
					const reopened = await reopenRecurrence(options.closureReceipts, request, projectPath, true, scopeFingerprint,
						options.headSha, preparedProblems, issue => updateConsolidatedIssue(issue, preparedProblems, summary,
							undefined, { scopeFingerprint, reopen: true }));
					if (reopened) return reopened;
				}

				if (preparedProblems.length === 0) {
					if (resolvedAction === "none") return results;
					if (numberedPull && !options.resolutionAnalyzer) return results;

					for (const issue of existingIssues) {
						if (!issue.scopeFingerprint) continue;
						const isCurrentScope = issue.scopeFingerprint === scopeFingerprint;
						if (!isCurrentScope || numberedPull) {
							if (issueMode !== "consolidated") continue;
							if (!isCurrentScope && (!reviewedFiles || reviewedFiles.length === 0)) continue;
							const storedCommit = extractCommitFromIssueBody(issue.body);
							if (!storedCommit || !options.headSha) continue;
							if (numberedPull && storedCommit === options.headSha) continue;
							const isAtOrAfter = await verifyGitlabCommitAtOrAfter(request, projectPath, storedCommit, options.headSha);
							if (isAtOrAfter !== true) continue;
						}

						const prepared = await prepareStoredConsolidatedReconciliation(
							issue.body,
							preparedProblems,
							reviewedFiles,
							options.resolutionAnalyzer,
							true,
						);
						if (!prepared) {
							if (isCurrentScope && !options.resolutionAnalyzer && (!reviewedFiles || reviewedFiles.length === 0)) {
								const result = await resolveIssue(issue);
								if (result) results.push(result);
							}
							continue;
						}
						if (!prepared.hasChanges) continue;
						if (prepared.openProblems.length === 0) {
							const result = await resolveIssue(issue, prepared.categorization);
							if (result) results.push(result);
							continue;
						}

						results.push(await updateConsolidatedIssue(
							issue,
							prepared.relevantCurrentProblems,
							extractConsolidatedIssueSummary(issue.body),
							prepared.categorization,
							{
								scopeFingerprint: issue.scopeFingerprint,
								...(options.headSha ? { headSha: options.headSha } : {}),
							},
						));
					}
					return results;
				}

				if (existingConsolidated) {
					const storedCommit = extractCommitFromIssueBody(existingConsolidated.body);
					const storedFingerprints = activeFingerprintsForReview(existingConsolidated.body, preparedProblems);
					const resolvedDetails = parseConsolidatedBodyProblemInfo(existingConsolidated.body);

					if (storedCommit && options.headSha && storedCommit !== options.headSha) {
						const isCurrentAtOrAfter = await verifyGitlabCommitAtOrAfter(request, projectPath, storedCommit, options.headSha);
						if (isCurrentAtOrAfter === false) {
							return results;
						}
						if (isCurrentAtOrAfter === undefined) {
							if (numberedPull) return results;
							results.push(await updateConsolidatedIssue(existingConsolidated, preparedProblems, summary));
							return results;
						}
					}

					const isSameCommit = storedCommit && options.headSha && storedCommit === options.headSha;

					if (numberedPull && isSameCommit && options.headSha) {
						const replay = prepareSameHeadReview(existingConsolidated, preparedProblems, {
							channel, markerLabel, markerPrefix, scopeFingerprint, headSha: options.headSha, summary,
						});
						if (replay === "skip") return results;
						results.push(await updateConsolidatedIssue(existingConsolidated, preparedProblems, summary, replay));
					} else if (storedFingerprints.size > 0 && !isSameCommit) {
						const previousFilesByFingerprint = new Map<string, string>();
						for (const [fp, info] of resolvedDetails) {
							previousFilesByFingerprint.set(fp, info.file);
						}
						const categorized = categorizeProblems(preparedProblems, storedFingerprints, {
							previousFilesByFingerprint,
							...(reviewedFiles ? { reviewedFiles } : {}),
						});
						const confirmed = await confirmResolvedFingerprints(
							categorized.resolvedFingerprints,
							resolvedDetails,
							numberedPull && reconcileOptions?.incompleteCoverage ? retainUnverified :
								options.resolutionAnalyzer ?? (numberedPull ? retainUnverified : undefined),
						);
						const retainedFingerprints = new Set([
							...categorized.retainedFingerprints,
							...confirmed.retainedFingerprints,
						]);
						const retainedProblems = buildRetainedProblems(retainedFingerprints, resolvedDetails);
						if (retainedFingerprints.size > retainedProblems.length) {
							return results;
						}
						if (confirmed.resolvedFingerprints.size > 0 || retainedProblems.length > 0) {
							results.push(await updateConsolidatedIssue(existingConsolidated, preparedProblems, summary, {
								newProblems: categorized.newProblems,
								stillOpenProblems: categorized.stillOpenProblems,
								retainedProblems,
								resolvedFingerprints: confirmed.resolvedFingerprints,
								resolvedDetails,
							}));
						} else {
							results.push(await updateConsolidatedIssue(existingConsolidated, preparedProblems, summary));
						}
					} else {
						results.push(await updateConsolidatedIssue(existingConsolidated, preparedProblems, summary));
					}
				} else {
					results.push(await createConsolidatedIssue(preparedProblems, summary, owners));
				}

				if (resolvedAction !== "none") {
					for (const issue of existingIssues) {
						if (!issue.scopeFingerprint) continue;
						if (issue.scopeFingerprint === scopeFingerprint) {
							if (existingConsolidated && issue.iid !== existingConsolidated.iid) {
								const result = await resolveIssue(issue);
								if (result) results.push(result);
							}
							continue;
						}
						if (issueMode !== "consolidated") continue;

						const storedCommit = extractCommitFromIssueBody(issue.body);
						if (!storedCommit || !options.headSha) continue;
						const isAtOrAfter = await verifyGitlabCommitAtOrAfter(request, projectPath, storedCommit, options.headSha);
						if (isAtOrAfter !== true) continue;

						const prepared = await prepareStoredConsolidatedReconciliation(
							issue.body,
							preparedProblems,
							reviewedFiles,
							options.resolutionAnalyzer,
						);
						if (!prepared?.hasChanges) continue;
						if (prepared.openProblems.length === 0) {
							const result = await resolveIssue(issue, prepared.categorization);
							if (result) results.push(result);
							continue;
						}

						results.push(await updateConsolidatedIssue(
							issue,
							prepared.relevantCurrentProblems,
							extractConsolidatedIssueSummary(issue.body),
							prepared.categorization,
							{
								scopeFingerprint: issue.scopeFingerprint,
								...(options.headSha ? { headSha: options.headSha } : {}),
							},
						));
					}
				}

				return results;
			}
			const preparedProblems = problems.map(ensureProblemFingerprint);

			const currentFingerprints = new Set(preparedProblems.map((problem) => problem.fingerprint!));
			const existingIssues = await listManagedOpenIssues();
			const existingByFingerprint = new Map<string, ManagedGitlabIssue>();
			for (const issue of existingIssues) {
				if (issue.fingerprint) {
					existingByFingerprint.set(issue.fingerprint, issue);
				}
			}

			const results: DispatchResult[] = [];
			for (const problem of preparedProblems) {
				if (!existingByFingerprint.has(problem.fingerprint!)) {
					results.push(await createIssue(problem, summary, owners));
				}
			}

			// An empty review with a resolution analyzer may verify findings
			// beyond the current diff's file coverage; without one, coverage
			// still gates closing.
			const verifyBeyondCoverage = preparedProblems.length === 0 && options.resolutionAnalyzer !== undefined;
			for (const issue of existingIssues) {
				if (!issue.fingerprint || currentFingerprints.has(issue.fingerprint)) {
					continue;
				}

				if (!verifyBeyondCoverage && !isFileCoveredByReview(issue.file, reviewedFiles)) {
					continue;
				}

				if (!await isManagedIssueResolutionConfirmed(issue, options.resolutionAnalyzer)) {
					continue;
				}

				const result = await resolveIssue(issue);
				if (result) {
					results.push(result);
				}
			}

			return results;
		},
	};

	return dispatcher;
}

export interface GiteaIssueOptions {
	readonly baseUrl: string;
	readonly token?: string;
	readonly owner: string;
	readonly repo: string;
	readonly indexNumber: number;
	readonly channelName?: string;
	readonly fetch?: FetchLike;
	readonly autoTag?: string;
	readonly reviewedTag?: string;
}

export interface GiteaIssueDispatcher {
	publishAggregatedProblems(problems: readonly ReviewProblem[], summary?: string): Promise<DispatchResult>;
}

export function createGiteaIssueDispatcher(options: GiteaIssueOptions): GiteaIssueDispatcher {
	const fetchImpl = publicationFetch(options.fetch ?? defaultFetch(), "gitea");
	const baseUrl = options.baseUrl.replace(/\/+$/u, "");
	const channel = options.channelName ?? "gitea_issue";
	const repoPath = [
		baseUrl,
		"api/v1/repos",
		encodePathSegment(options.owner),
		encodePathSegment(options.repo),
	].join("/");

	async function addLabelsToIssue(labels: readonly string[]): Promise<void> {
		if (labels.length === 0) {
			return;
		}
		const headers: Record<string, string> = {
			"content-type": "application/json",
		};
		if (options.token) {
			headers.authorization = `token ${options.token}`;
		}
		const labelCache = new Map<string, number>();
		const labelIds: number[] = [];
		for (const labelName of labels) {
			const cached = labelCache.get(labelName);
			if (cached !== undefined) {
				labelIds.push(cached);
				continue;
			}
			try {
				const resp = await fetchImpl(`${repoPath}/labels?name=${encodeURIComponent(labelName)}`, { headers });
				if (resp.ok) {
					const list = await resp.json();
					if (Array.isArray(list)) {
						for (const label of list) {
							if (label && typeof label === "object" && (label as Record<string, unknown>).name === labelName) {
								const id = (label as Record<string, unknown>).id;
								if (typeof id === "number") {
									labelCache.set(labelName, id);
									labelIds.push(id);
								}
							}
						}
					}
				}
			} catch {
				// not found, try creating
			}
			if (!labelCache.has(labelName)) {
				try {
					const resp = await fetchImpl(`${repoPath}/labels`, {
						method: "POST",
						headers,
						body: JSON.stringify({ name: labelName, color: "ededed" }),
					});
					if (resp.ok) {
						const created = await resp.json();
						if (created && typeof created === "object") {
							const id = (created as Record<string, unknown>).id;
							if (typeof id === "number") {
								labelCache.set(labelName, id);
								labelIds.push(id);
							}
						}
					}
				} catch {
					// label creation failed
				}
			}
		}
		if (labelIds.length === 0) {
			return;
		}
		try {
			await fetchImpl(`${repoPath}/issues/${options.indexNumber}/labels`, {
				method: "POST",
				headers,
				body: JSON.stringify({ labels: labelIds }),
			});
		} catch {
			// label attachment failed, non-critical
		}
	}

	const dispatcher = {
		async publishAggregatedProblems(problems: readonly ReviewProblem[], summary?: string): Promise<DispatchResult> {
			const endpoint = [
				baseUrl,
				"api/v1/repos",
				encodePathSegment(options.owner),
				encodePathSegment(options.repo),
				"issues",
				String(options.indexNumber),
				"comments",
			].join("/");

			const sections: string[] = [];
			if (summary) {
				sections.push(summary, "");
			}
			if (problems.length > 0) {
				sections.push(`### Problems (${problems.length})`, "");
				for (const problem of problems) {
					sections.push(renderProblemMarkdown(problem));
					sections.push("");
				}
			}

			const body = normalizeMarkdownBody(sections.join("\n"));
			const headers: Record<string, string> = {
				"content-type": "application/json",
			};
			if (options.token) {
				headers.authorization = `token ${options.token}`;
			}

			const response = await fetchImpl(endpoint, {
				method: "POST",
				headers,
				body: JSON.stringify({ body }),
			});

			if (!response.ok) {
				throw new OutputDispatchError(`Gitea issue API returned ${response.status}.`, {
					status: response.status,
					responseBody: await response.text(),
				});
			}

			const raw = await response.json();
			const externalId = extractExternalId(raw);

			const labelsToAdd: string[] = [];
			if (options.autoTag) {
				labelsToAdd.push(options.autoTag);
			}
			if (options.reviewedTag) {
				labelsToAdd.push(options.reviewedTag);
			}
			if (labelsToAdd.length > 0) {
				await addLabelsToIssue(labelsToAdd);
			}

			return {
				channel,
				status: "published",
				...(externalId ? { externalId } : {}),
				raw,
			};
		},
	};

	return dispatcher;
}

export type GiteaProblemIssueResolvedAction = "none" | "close" | "mark_resolved" | "delete";

export interface OwnersConfig {
	readonly reviewers?: readonly string[];
	readonly paths?: Readonly<Record<string, readonly string[]>>;
}

export interface GiteaProblemIssueOptions {
	readonly closureReceipts?: IssueClosureReceipts;
	readonly issueFeedback?: ManagedIssueFeedback;
	readonly baseUrl: string;
	readonly token?: string;
	readonly owner: string;
	readonly repo: string;
	readonly channelName?: string;
	readonly markerPrefix?: string;
	readonly markerLabel?: string;
	readonly labelIds?: readonly number[];
	readonly issueMode?: ProblemIssueMode;
	readonly resolvedAction?: GiteaProblemIssueResolvedAction;
	readonly maxRecentIssues?: number;
	readonly fetch?: FetchLike;
	readonly assignCommitter?: boolean;
	readonly committerUsername?: string;
	readonly fallbackCommitterUsername?: string;
	readonly ownersFilePath?: string;
	readonly ownersContent?: string;
	readonly addOwnersAsAssignees?: boolean;
	readonly ref?: string;
	readonly headSha?: string;
	readonly targetKind?: string;
	readonly pullNumber?: number;
	readonly branch?: string;
	readonly severityLabelPrefix?: string;
	readonly severityLabelColors?: Readonly<Record<string, string>>;
	readonly notifyFeishu?: {
		readonly webhookUrl: string;
		readonly secret?: string;
	};
	readonly autoTag?: string;
	readonly reviewedTag?: string;
	readonly resolutionAnalyzer?: ProblemResolutionAnalyzer;
}

export interface GiteaProblemIssueDispatcher {
	reconcileProblems(problems: readonly ReviewProblem[], summary?: string, options?: ReconcileProblemsOptions): Promise<readonly DispatchResult[]>;
}

const DEFAULT_SEVERITY_COLORS: Readonly<Record<string, string>> = {
	info: "#207de1",
	low: "#006b75",
	medium: "#fbca04",
	high: "#e11d48",
	critical: "#b60205",
};

export function parseOwnersContent(content: string): OwnersConfig {
	const lines = content.split("\n");
	const reviewers: string[] = [];
	const paths: Record<string, string[]> = {};
	let currentPath: string | null = null;

	for (const rawLine of lines) {
		const line = rawLine.trim();
		if (line === "" || line.startsWith("#")) {
			continue;
		}

		const indented = rawLine.length > 0 && (rawLine[0] === " " || rawLine[0] === "\t");

		const colonMatch = /^(.+?):\s*$/u.exec(line);
		if (colonMatch) {
			let key = colonMatch[1]!.trim();

			if ((key.startsWith('"') && key.endsWith('"')) || (key.startsWith("'") && key.endsWith("'"))) {
				key = key.slice(1, -1);
			}

			if (key === "reviewers") {
				currentPath = "__reviewers__";
				continue;
			}

			if (key === "paths") {
				currentPath = null;
				continue;
			}

			if (key.includes("/") || key.includes("\\") || key.includes("*")) {
				currentPath = key;
				if (!paths[key]) {
					paths[key] = [];
				}
				continue;
			}
		}

		if (indented) {
			const value = line.replace(/^-\s*/u, "").trim();
			if (!value) {
				continue;
			}

			if (currentPath === "__reviewers__") {
				reviewers.push(value);
			} else if (currentPath !== null && paths[currentPath]) {
				paths[currentPath]!.push(value);
			}
		}
	}

	const result: { reviewers?: string[]; paths?: Record<string, string[]> } = {};
	if (reviewers.length > 0) {
		result.reviewers = reviewers;
	}
	if (Object.keys(paths).length > 0) {
		result.paths = paths;
	}
	return result;
}

export function matchOwnersForFile(
	filePath: string,
	owners: OwnersConfig,
): readonly string[] {
	const matchedOwners: string[] = [];
	let bestMatchLength = -1;

	if (owners.paths) {
		for (const [dirPath, users] of Object.entries(owners.paths)) {
			const normalizedDir = dirPath.replace(/\\/gu, "/").replace(/\/+$/u, "") + "/";
			const normalizedFile = filePath.replace(/\\/gu, "/");
			if (normalizedFile.startsWith(normalizedDir) && normalizedDir.length > bestMatchLength) {
				bestMatchLength = normalizedDir.length;
				matchedOwners.length = 0;
				matchedOwners.push(...users);
			}
		}
	}

	if (matchedOwners.length === 0 && owners.reviewers) {
		return owners.reviewers;
	}

	return matchedOwners;
}

interface ManagedGiteaIssue {
	readonly number: number;
	readonly title: string;
	readonly body: string;
	readonly state: string;
	readonly url?: string;
	readonly fingerprint?: string;
	readonly scopeFingerprint?: string;
	readonly file?: string;
}

const AICR_MANAGED_PROBLEM_ISSUE_MARKER = "<!-- aicr:managed=problem-issue -->";

function extractManagedIssueFingerprint(body: string): string | undefined {
	const match = /<!--\s*aicr:fingerprint=([^\s-][^\s]*)\s*-->/u.exec(body);
	return match?.[1];
}

function extractIssueNumber(raw: Record<string, unknown>): number | undefined {
	const value = raw.number ?? raw.index;
	return typeof value === "number" && Number.isInteger(value) ? value : undefined;
}

function hasManagedProblemIssueMarker(body: string): boolean {
	return body.includes(AICR_MANAGED_PROBLEM_ISSUE_MARKER);
}

const AICR_CONSOLIDATED_MARKER = "<!-- aicr:consolidated=true -->";

const MANAGED_ISSUE_TITLE_MAX_DISPLAY_WIDTH = 72;
const MANAGED_ISSUE_LOCATION_MAX_DISPLAY_WIDTH = 32;
const MANAGED_ISSUE_CORE_MIN_DISPLAY_WIDTH = 16;

function extractConsolidatedScopeFingerprint(body: string): string | undefined {
	const match = /<!--\s*aicr:scope_fingerprint=([^\s-][^\s]*)\s*-->/u.exec(body);
	return match?.[1];
}

export interface ScopeFingerprintScope {
	readonly targetKind?: string;
	readonly pullNumber?: number;
	readonly headSha?: string;
	readonly branch?: string;
}

export function computeScopeFingerprint(channel: string, owner: string, repo: string, scope?: ScopeFingerprintScope): string {
	const base = `consolidated:${channel}:${owner}/${repo}`;
	let raw = base;
	if (scope) {
		if (scope.targetKind === "pull_request") {
			if (scope.pullNumber !== undefined) {
				raw = `${base}:pr:${scope.pullNumber}`;
			} else if (scope.headSha) {
				raw = `${base}:pr:${scope.headSha}`;
			}
		} else if (scope.targetKind === "push") {
			if (scope.headSha) {
				raw = `${base}:push:${scope.headSha}`;
			} else if (scope.branch) {
				raw = `${base}:push:${scope.branch}`;
			}
		} else if (scope.headSha) {
			raw = `${base}:${scope.headSha}`;
		}
	}
	return createHash("sha256").update(raw).digest("hex").slice(0, 16);
}

const AICR_COMMIT_RE = /<!--\s*aicr:commit=([^\s>]+)\s*-->/u;
const AICR_OPEN_PROBLEMS_RE = /<!--\s*aicr:open_problems=([\s\S]*?)\s*-->/u;
const AICR_RESOLVED_PROBLEMS_RE = /<!--\s*aicr:resolved_problems=([\s\S]*?)\s*-->/u;

function extractCommitFromIssueBody(body: string): string | undefined {
	return AICR_COMMIT_RE.exec(body)?.[1];
}

function extractOpenProblemFingerprintsFromBody(body: string): ReadonlySet<string> {
	const match = AICR_OPEN_PROBLEMS_RE.exec(body);
	if (!match?.[1]) return new Set();
	return new Set(match[1].split(",").map((s) => s.trim()).filter((s) => s.length > 0));
}

function extractResolvedProblemFingerprintsFromBody(body: string): ReadonlySet<string> {
	const match = AICR_RESOLVED_PROBLEMS_RE.exec(body);
	if (!match?.[1]) return new Set();
	return new Set(match[1].split(",").map((s) => s.trim()).filter((s) => s.length > 0));
}

function activeFingerprintsForReview(body: string, problems: readonly ReviewProblem[]): ReadonlySet<string> {
	const active = new Set(extractOpenProblemFingerprintsFromBody(body));
	const resolved = extractResolvedProblemFingerprintsFromBody(body);
	for (const problem of problems) {
		const fp = problem.fingerprint ?? computeProblemFingerprint(problem);
		if (resolved.has(fp)) active.add(fp);
	}
	return active;
}

interface ParsedProblemInfo {
	readonly fingerprint: string;
	readonly severity: string;
	readonly category: string;
	readonly file: string;
	readonly line: number;
	readonly endLine?: number;
	readonly message?: string;
}

function parseConsolidatedBodyProblemInfo(body: string): Map<string, ParsedProblemInfo> {
	const result = new Map<string, ParsedProblemInfo>();
	const lines = body.split("\n");
	let currentSeverity = "";
	for (let index = 0; index < lines.length; index += 1) {
		const line = lines[index] ?? "";
		const sevMatch = /^####\s+(CRITICAL|HIGH|MEDIUM|LOW|INFO)\s+\(\d+\)\s*$/u.exec(line);
		if (sevMatch) { currentSeverity = sevMatch[1] ?? ""; continue; }
		const problemHeadingPattern =
			/^\*\*([^*]+?)\*\*\s+[\u2014-]\s+`([^`]+):(\d+)(?:-(\d+))?`\s*(?:<!--\s*aicr:fp=([^\s>]+)\s*-->)?/u;
		const probMatch = problemHeadingPattern.exec(line);
		if (probMatch && probMatch[5]) {
			const fp = probMatch[5];
			const category = probMatch[1]?.trim() ?? "";
			const file = probMatch[2] ?? "";
			const lineStr = probMatch[3];
			const endLineStr = probMatch[4];
			const messageLines: string[] = [];
			for (let messageIndex = index + 1; messageIndex < lines.length; messageIndex += 1) {
				const messageLine = lines[messageIndex] ?? "";
				if (
					/^####\s+(?:CRITICAL|HIGH|MEDIUM|LOW|INFO)\s+\(\d+\)\s*$/u.test(messageLine) ||
					/^\*\*[^*]+?\*\*\s+[\u2014-]\s+`[^`]+`/u.test(messageLine) ||
					messageLine === "<details>" ||
					messageLine.startsWith("> **Suggested fix:**")
				) {
					break;
				}
				if (/^<!-- aicr:publication=[a-f0-9]{64} -->$/u.test(messageLine)) break;
				if (/^\*\(new in `[^`]+`\)\*$/u.test(messageLine)) {
					continue;
				}
				messageLines.push(messageLine);
			}
			const message = messageLines.join("\n").trim();
			result.set(fp, {
				fingerprint: fp,
				severity: currentSeverity,
				category,
				file,
				line: lineStr ? parseInt(lineStr, 10) : 0,
				...(endLineStr ? { endLine: parseInt(endLineStr, 10) } : {}),
				...(message ? { message } : {}),
			});
		}
	}
	return result;
}

function parseManagedIssueResolutionCandidate(issue: {
	readonly body: string;
	readonly fingerprint?: string;
}): ReviewProblem | undefined {
	if (!issue.fingerprint) return undefined;
	const heading = /\*\*(CRITICAL|HIGH|MEDIUM|LOW|INFO)\s+·\s+([^*]+)\*\*/u.exec(issue.body);
	const location = /Location:\s*`([^`]+):(\d+)(?:-(\d+))?`/u.exec(issue.body);
	if (!heading || heading.index === undefined || !location || location.index === undefined) return undefined;
	const file = location[1]?.trim();
	const line = Number(location[2]);
	const endLine = location[3] ? Number(location[3]) : undefined;
	const message = issue.body.slice(heading.index + heading[0].length, location.index).trim();
	if (!file || !Number.isFinite(line) || !message) return undefined;
	return {
		fingerprint: issue.fingerprint,
		severity: toProblemSeverity(heading[1] ?? "info"),
		category: heading[2]?.trim() || "previously reported",
		file,
		line,
		...(endLine !== undefined && Number.isFinite(endLine) ? { endLine } : {}),
		message,
	};
}

async function isManagedIssueResolutionConfirmed(
	issue: { readonly body: string; readonly fingerprint?: string },
	analyzer: ProblemResolutionAnalyzer | undefined,
): Promise<boolean> {
	if (!analyzer) return true;
	const candidate = parseManagedIssueResolutionCandidate(issue);
	if (!candidate) return false;
	try {
		const approved = await analyzer([candidate]);
		return approved.has(candidate.fingerprint!);
	} catch {
		return false;
	}
}

function extractConsolidatedIssueSummary(body: string): string | undefined {
	const lines = body.split("\n");
	const firstProblemIndex = lines.findIndex((line) => line.includes("<!-- aicr:fp="));
	if (firstProblemIndex < 0) return undefined;

	let severityIndex = -1;
	for (let index = firstProblemIndex; index >= 0; index -= 1) {
		if (/^####\s+(CRITICAL|HIGH|MEDIUM|LOW|INFO)\s+\(\d+\)\s*$/u.test(lines[index] ?? "")) {
			severityIndex = index;
			break;
		}
	}
	if (severityIndex < 0) return undefined;

	let separatorIndex = -1;
	for (let index = severityIndex - 1; index >= 0; index -= 1) {
		if ((lines[index] ?? "").trim() === "---") {
			separatorIndex = index;
			break;
		}
	}
	if (separatorIndex < 0) return undefined;

	let summaryStart = 0;
	while (summaryStart < separatorIndex) {
		const line = (lines[summaryStart] ?? "").trim();
		if (line === "" || /^<!--\s*aicr:[^>]+-->$/u.test(line)) {
			summaryStart += 1;
			continue;
		}
		break;
	}

	const summary = lines.slice(summaryStart, separatorIndex).join("\n").trim();
	return summary || undefined;
}

// Gitea's compare response may provide only total_commits and commits.
// Only a path from this exact head to the stored revision proves ancestry.
function compareIncludesAncestor(commits: unknown, base: string, head: string): true | undefined {
	if (!Array.isArray(commits) || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(base) ||
		head.length !== base.length || !/^[a-f0-9]+$/u.test(head)) return undefined;
	const parents = new Map<string, string[]>();
	const sha = (item: unknown): string | undefined => {
		if (!item || typeof item !== "object" || !("sha" in item)) return undefined;
		return typeof item.sha === "string" && item.sha.length === head.length && /^[a-f0-9]+$/u.test(item.sha) ? item.sha : undefined;
	};
	for (const commit of commits) {
		const id = sha(commit);
		if (!id || !Array.isArray(commit.parents) || parents.has(id)) return undefined;
		const links: string[] = [];
		for (const parent of commit.parents) {
			const link = sha(parent);
			if (!link) return undefined;
			links.push(link);
		}
		parents.set(id, links);
	}
	const pending = new Set([head]);
	for (const id of pending) {
		for (const parent of parents.get(id) ?? []) {
			if (parent === base) return true;
			pending.add(parent);
		}
	}
	return undefined;
}

async function verifyCommitAtOrAfter(
	requestFn: (method: string, url: string, body?: unknown) => Promise<unknown>,
	repoPath: string,
	storedCommit: string,
	currentCommit: string,
): Promise<boolean | undefined> {
	if (storedCommit === currentCommit) return true;
	try {
		const result = await requestFn("GET", `${repoPath}/compare/${storedCommit}...${currentCommit}`);
		if (!result || typeof result !== "object") return undefined;
		const obj = result as Record<string, unknown>;
		const status = typeof obj.status === "string" ? obj.status : "";
		const behindBy = typeof obj.behind_by === "number" ? obj.behind_by : undefined;
		if (status === "identical" || status === "ahead") return true;
		if (status === "behind" || status === "diverged") return false;
		if (behindBy !== undefined) return behindBy === 0;
		return compareIncludesAncestor(obj.commits, storedCommit, currentCommit);
	} catch {
		return undefined;
	}
}

function isWideIssueTitleCodePoint(code: number): boolean {
	return (
		(code >= 0x1100 && code <= 0x115f) ||
		code === 0x2329 ||
		code === 0x232a ||
		(code >= 0x2e80 && code <= 0xa4cf) ||
		(code >= 0xac00 && code <= 0xd7a3) ||
		(code >= 0xf900 && code <= 0xfaff) ||
		(code >= 0xfe10 && code <= 0xfe19) ||
		(code >= 0xfe30 && code <= 0xfe6f) ||
		(code >= 0xff00 && code <= 0xff60) ||
		(code >= 0xffe0 && code <= 0xffe6) ||
		(code >= 0x1f300 && code <= 0x1faff) ||
		(code >= 0x20000 && code <= 0x3fffd)
	);
}

function getIssueTitleDisplayWidth(value: string): number {
	let width = 0;
	for (const char of value) {
		const code = char.codePointAt(0)!;
		width += isWideIssueTitleCodePoint(code) ? 2 : 1;
	}
	return width;
}

function sliceIssueTitleByDisplayWidth(value: string, maxDisplayWidth: number): string {
	if (maxDisplayWidth <= 0) {
		return "";
	}

	let width = 0;
	let result = "";
	for (const char of value) {
		const code = char.codePointAt(0)!;
		const charWidth = isWideIssueTitleCodePoint(code) ? 2 : 1;
		if (width + charWidth > maxDisplayWidth) {
			break;
		}
		result += char;
		width += charWidth;
	}

	return result;
}

function sliceIssueTitleFromEndByDisplayWidth(value: string, maxDisplayWidth: number): string {
	if (maxDisplayWidth <= 0) {
		return "";
	}

	let width = 0;
	const chars = Array.from(value);
	const result: string[] = [];
	for (let i = chars.length - 1; i >= 0; i -= 1) {
		const char = chars[i]!;
		const code = char.codePointAt(0)!;
		const charWidth = isWideIssueTitleCodePoint(code) ? 2 : 1;
		if (width + charWidth > maxDisplayWidth) {
			break;
		}
		result.unshift(char);
		width += charWidth;
	}

	return result.join("");
}

function buildConsolidatedIssueTitle(
	problems: readonly ReviewProblem[],
	markerPrefix: string,
): string {
	if (problems.length === 1) {
		return buildProblemIssueTitle(problems[0]!, markerPrefix);
	}

	const highest = getHighestSeverity(problems);
	const count = problems.length;
	const prefix = [
		markerPrefix,
		...(highest ? [`[${highest.toUpperCase()}]`] : []),
		`${count} problem${count !== 1 ? "s" : ""}`,
	].join(" ");

	const highestProblems = highest
		? problems.filter((p) => p.severity === highest)
		: problems;
	const representative = highestProblems[0]!;
	const separator = " · ";
	const summaryBudget =
		MANAGED_ISSUE_TITLE_MAX_DISPLAY_WIDTH -
		getIssueTitleDisplayWidth(prefix) -
		getIssueTitleDisplayWidth(separator);
	const summary =
		summaryBudget > MANAGED_ISSUE_CORE_MIN_DISPLAY_WIDTH
			? (summarizeProblemForIssueTitle(representative.message, summaryBudget) ||
				truncateIssueTitle(representative.category, summaryBudget))
			: "";
	const title = summary ? `${prefix}${separator}${summary}` : prefix;
	return truncateIssueTitle(title, MANAGED_ISSUE_TITLE_MAX_DISPLAY_WIDTH);
}

interface ConsolidatedIssueCategorization {
	readonly newProblems: readonly ReviewProblem[];
	readonly stillOpenProblems: readonly ReviewProblem[];
	readonly retainedProblems: readonly ReviewProblem[];
	readonly resolvedFingerprints: ReadonlySet<string>;
	readonly resolvedDetails: ReadonlyMap<string, ParsedProblemInfo>;
}

function getConsolidatedOpenProblems(
	problems: readonly ReviewProblem[],
	categorization?: ConsolidatedIssueCategorization,
): readonly ReviewProblem[] {
	return categorization
		? [...categorization.stillOpenProblems, ...categorization.newProblems, ...categorization.retainedProblems]
		: problems;
}

function buildUpdatedConsolidatedIssueTitle(
	existingTitle: string,
	problems: readonly ReviewProblem[],
	markerPrefix: string,
	categorization?: ConsolidatedIssueCategorization,
): string {
	const openProblems = getConsolidatedOpenProblems(problems, categorization);
	const generatedTitle = buildConsolidatedIssueTitle(openProblems, markerPrefix);
	if (
		!categorization ||
		openProblems.length === 0 ||
		categorization.retainedProblems.length !== openProblems.length
	) {
		return generatedTitle;
	}

	const separator = " · ";
	const existingSeparatorIndex = existingTitle.indexOf(separator);
	const generatedSeparatorIndex = generatedTitle.indexOf(separator);
	if (existingSeparatorIndex < 0 || generatedSeparatorIndex < 0) {
		return generatedTitle;
	}

	return truncateIssueTitle(
		`${generatedTitle.slice(0, generatedSeparatorIndex)}${existingTitle.slice(existingSeparatorIndex)}`,
		MANAGED_ISSUE_TITLE_MAX_DISPLAY_WIDTH,
	);
}

interface ConsolidatedIssueUpdateContext {
	readonly scopeFingerprint: string;
	readonly reopen?: boolean;
	readonly headSha?: string;
}

// A PR keeps one issue across revisions. A retry at the same head can add
// evidence, but absence there does not verify a fix.
function prepareSameHeadReview(
	existing: { readonly body: string; readonly title: string },
	problems: readonly ReviewProblem[],
	input: { channel: string; markerLabel: string; markerPrefix: string; scopeFingerprint: string;
		headSha: string; summary: string | undefined },
): ConsolidatedIssueCategorization | "skip" | undefined {
	const previousBody = existing.body.replace(/(<!-- aicr:fp=[^\s>]+ -->) F-[A-F0-9]{16}(?=\r?\n|$)/gu, "$1").replace(/\r\n/gu, "\n").replace(/\n\n<!-- aicr:publication=[a-f0-9]{64} -->\s*$/u, "");
	const stored = extractOpenProblemFingerprintsFromBody(previousBody);
	const missing = new Set(stored);
	for (const problem of problems) missing.delete(problem.fingerprint ?? computeProblemFingerprint(problem));
	const resolvedDetails = parseConsolidatedBodyProblemInfo(previousBody);
	const retainedProblems = buildRetainedProblems(missing, resolvedDetails);
	if (retainedProblems.length !== missing.size) return "skip";

	// Reproduce the previous grouping so a replay after a partial fix
	// compares the complete rendered report, including suggestions and ranges.
	let categorization: ConsolidatedIssueCategorization | undefined;
	if (missing.size || previousBody.includes("\n### Open Issues\n")) {
		const markedNew = new Set(Array.from(previousBody.matchAll(/<!-- aicr:fp=([^\s>]+) -->\n\*\(new in `[^`\n]+`\)\*/gu), match => match[1]));
		const { newProblems, stillOpenProblems } = categorizeProblems(problems, new Set([...stored].filter(fp => !markedNew.has(fp))));
		categorization = { newProblems, stillOpenProblems, retainedProblems, resolvedFingerprints: new Set(), resolvedDetails };
	}
	const title = buildUpdatedConsolidatedIssueTitle(existing.title, problems, input.markerPrefix, categorization);
	const body = buildConsolidatedIssueBody(problems, {
		channel: input.channel, markerLabel: input.markerLabel, scopeFingerprint: input.scopeFingerprint,
		headSha: input.headSha, previousBody, ...(input.summary ? { summary: input.summary } : {}),
		...(categorization ? { categorization } : {}),
	});
	return existing.title === title && previousBody.trimEnd() === body.trimEnd() ? "skip" : categorization;
}

interface PreparedStoredConsolidatedReconciliation {
	readonly relevantCurrentProblems: readonly ReviewProblem[];
	readonly categorization: ConsolidatedIssueCategorization;
	readonly openProblems: readonly ReviewProblem[];
	readonly hasChanges: boolean;
}

async function prepareStoredConsolidatedReconciliation(
	body: string,
	currentProblems: readonly ReviewProblem[],
	reviewedFiles: readonly string[] | undefined,
	resolutionAnalyzer?: ProblemResolutionAnalyzer,
	verifyAllStoredFingerprints?: boolean,
): Promise<PreparedStoredConsolidatedReconciliation | undefined> {
	const storedFingerprints = new Set(extractOpenProblemFingerprintsFromBody(body));
	const previouslyResolved = extractResolvedProblemFingerprintsFromBody(body);
	let hasReopenedProblems = false;
	const relevantCurrentProblems = currentProblems.filter((problem) => {
		const fingerprint = problem.fingerprint ?? computeProblemFingerprint(problem);
		if (storedFingerprints.has(fingerprint)) return true;
		if (!previouslyResolved.has(fingerprint)) return false;
		// Only a currently reported recurrence returns to the active set. Other
		// resolved history must not become missing-finding verification candidates.
		storedFingerprints.add(fingerprint);
		hasReopenedProblems = true;
		return true;
	});
	if (storedFingerprints.size === 0) return undefined;

	const resolvedDetails = parseConsolidatedBodyProblemInfo(body);
	const previousFilesByFingerprint = new Map<string, string>();
	for (const [fingerprint, info] of resolvedDetails) {
		previousFilesByFingerprint.set(fingerprint, info.file);
	}

	// A genuine empty review may resolve findings whose files lie outside the
	// current diff, but only when the analyzer can verify them semantically
	// against current source; without one the coverage guard keeps unverified
	// fingerprints retained.
	const coverageGuard = verifyAllStoredFingerprints === true && resolutionAnalyzer !== undefined
		? undefined
		: reviewedFiles;
	const categorized = categorizeProblems(relevantCurrentProblems, storedFingerprints, {
		previousFilesByFingerprint,
		...(coverageGuard ? { reviewedFiles: coverageGuard } : {}),
	});
	const confirmed = await confirmResolvedFingerprints(
		categorized.resolvedFingerprints,
		resolvedDetails,
		resolutionAnalyzer,
	);
	const retainedFingerprints = new Set([
		...categorized.retainedFingerprints,
		...confirmed.retainedFingerprints,
	]);
	const retainedProblems = buildRetainedProblems(retainedFingerprints, resolvedDetails);
	if (retainedFingerprints.size > retainedProblems.length) return undefined;

	const categorization: ConsolidatedIssueCategorization = {
		newProblems: categorized.newProblems,
		stillOpenProblems: categorized.stillOpenProblems,
		retainedProblems,
		resolvedFingerprints: confirmed.resolvedFingerprints,
		resolvedDetails,
	};
	return {
		relevantCurrentProblems,
		categorization,
		openProblems: getConsolidatedOpenProblems(relevantCurrentProblems, categorization),
		hasChanges: hasReopenedProblems || confirmed.resolvedFingerprints.size > 0,
	};
}

const MANAGED_ISSUE_BODY_MAX_CHARS = 65_536;
const managedIssueDiagnosticSegmenter = new Intl.Segmenter("en", { granularity: "grapheme" });

function assertManagedIssueBodyBudget(body: string): string {
	if (body.length > MANAGED_ISSUE_BODY_MAX_CHARS) {
		throw new Error(`Managed issue body exceeds ${MANAGED_ISSUE_BODY_MAX_CHARS} characters.`);
	}
	return body;
}

function managedIssueBodyWithResolvedPrefix(body: string): string {
	const markerEnd = body.indexOf("\n", body.indexOf(AICR_MANAGED_PROBLEM_ISSUE_MARKER));
	const markers = markerEnd > 0 ? body.slice(0, markerEnd + 1) : "";
	const resolvedPrefix = "✅ **Resolved** — This issue is no longer present in the latest analysis.\n\n---\n\n";
	const originalBody = markerEnd > 0 ? body.slice(markerEnd + 1) : body;
	return markers + resolvedPrefix + originalBody;
}

function truncateManagedIssueDiagnostic(value: string, maxChars: number): string {
	if (value.length <= maxChars) return value;
	let output = "";
	for (const { segment } of managedIssueDiagnosticSegmenter.segment(value)) {
		if (output.length + segment.length > maxChars) break;
		output += segment;
	}
	return `${output}…`;
}

function buildConsolidatedIssueBody(
	problems: readonly ReviewProblem[],
	options: {
		readonly channel: string;
		readonly markerLabel: string;
		readonly scopeFingerprint: string;
		readonly summary?: string;
		readonly headSha?: string;
		readonly categorization?: ConsolidatedIssueCategorization;
		readonly previousBody?: string;
		readonly omitResolvedMeta?: boolean;
		readonly compactResolved?: boolean;
		readonly markResolved?: boolean;
	},
): string {
	const cat = options.categorization;
	const openProblems = getConsolidatedOpenProblems(problems, cat);
	const allFingerprints = new Set<string>();
	for (const p of openProblems) {
		allFingerprints.add(p.fingerprint ?? computeProblemFingerprint(p));
	}
	// Persist resolved diagnostics separately from the open candidate set so a
	// later partial update cannot erase earlier progress or re-analyze fixed items.
	const resolvedFingerprints = new Set(extractResolvedProblemFingerprintsFromBody(options.previousBody ?? ""));
	const resolvedDetails = extractReviewSummaryProblemMeta(options.previousBody ?? "");
	for (const fp of cat?.resolvedFingerprints ?? []) {
		resolvedFingerprints.add(fp);
		const info = cat?.resolvedDetails.get(fp);
		if (info) resolvedDetails.set(fp, info);
	}
	for (const fp of allFingerprints) resolvedFingerprints.delete(fp);
	const resolvedMeta = options.omitResolvedMeta ? [] : [...resolvedFingerprints].flatMap(fp => {
		const info = resolvedDetails.get(fp);
		return info ? [{ ...info, ...(info.message ? { message: info.message.slice(0, REVIEW_PROBLEM_META_MESSAGE_MAX_CHARS) } : {}) }] : [];
	});

	const sections: string[] = [
		AICR_MANAGED_PROBLEM_ISSUE_MARKER,
		AICR_CONSOLIDATED_MARKER,
		`<!-- aicr:channel=${options.channel} -->`,
		`<!-- aicr:label=${options.markerLabel} -->`,
		`<!-- aicr:scope_fingerprint=${options.scopeFingerprint} -->`,
		...(options.headSha ? [`<!-- aicr:commit=${options.headSha} -->`] : []),
		`<!-- aicr:open_problems=${[...allFingerprints].join(",")} -->`,
		...(resolvedFingerprints.size > 0 ? [
			`<!-- aicr:resolved_problems=${[...resolvedFingerprints].join(",")} -->`,
			buildReviewSummaryProblemMetaMarkerFromEntries(resolvedMeta),
		] : []),
		"",
	];

	if (options.summary?.trim()) {
		sections.push(options.summary, "", "---", "");
	}

	const newFpSet = cat ? new Set(cat.newProblems.map((p) => p.fingerprint ?? computeProblemFingerprint(p))) : new Set<string>();

	if (openProblems.length > 0) {
		if (cat) {
			sections.push("### Open Issues", "");
		}

		const grouped = groupProblemsBySeverity(openProblems);
		for (const group of grouped) {
			sections.push(`#### ${group.severity.toUpperCase()} (${group.problems.length})`, "");
			for (const p of group.problems) {
				const fp = p.fingerprint ?? computeProblemFingerprint(p);
				const location = p.endLine ? `${p.file}:${p.line}-${p.endLine}` : `${p.file}:${p.line}`;
				sections.push(`**${p.category}** \u2014 \`${location}\` <!-- aicr:fp=${fp} -->`);
				if (newFpSet.has(fp) && options.headSha) {
					sections.push(`*(new in \`${options.headSha.slice(0, 7)}\`)*`);
				}
				sections.push("");
				sections.push(p.message);
				if (p.suggestion) {
					sections.push("", `> **Suggested fix:** ${p.suggestion}`);
				}
				if (p.codeSnippet && p.codeLanguage) {
					sections.push("", renderMarkdownCodeFence(p.codeSnippet, p.codeLanguage));
				}
				sections.push("");
			}
		}
	}

	if (resolvedFingerprints.size > 0) {
		sections.push("<details>");
		sections.push(`<summary>\u2705 Resolved (${resolvedFingerprints.size})</summary>`);
		sections.push("");
		sections.push("The following issues are no longer present in the latest analysis:");
		sections.push("");
		for (const fp of resolvedFingerprints) {
			const info = options.compactResolved ? undefined : resolvedDetails.get(fp);
			if (info) {
				const location = info.endLine ? `${info.file}:${info.line}-${info.endLine}` : `${info.file}:${info.line}`;
				sections.push(`- ~~**${info.severity} \u00b7 ${info.category}** \u2014 \`${location}\`~~ \u2705 Resolved`);
				if (info.message) {
					const diagnostic = info.message.split(/\r?\n/u)[0]?.trim() ?? "";
					sections.push(`  ${truncateManagedIssueDiagnostic(diagnostic, 400)}`);
				}
			} else {
				sections.push(`- ~~\`${fp}\`~~ \u2705 Resolved`);
			}
		}
		sections.push("");
		sections.push("</details>");
	}

	const rendered = normalizeMarkdownBody(sections.join("\n"));
	const body = options.markResolved ? managedIssueBodyWithResolvedPrefix(rendered) : rendered;
	if (body.length <= MANAGED_ISSUE_BODY_MAX_CHARS) return body;
	if (!options.omitResolvedMeta) {
		return buildConsolidatedIssueBody(problems, { ...options, omitResolvedMeta: true });
	}
	if (!options.compactResolved) {
		return buildConsolidatedIssueBody(problems, { ...options, omitResolvedMeta: true, compactResolved: true });
	}
	throw new Error(`Managed issue body exceeds ${MANAGED_ISSUE_BODY_MAX_CHARS} characters.`);
}

interface SeverityGroup {
	readonly severity: ProblemSeverity;
	readonly problems: readonly ReviewProblem[];
}

const CONSOLIDATION_SEVERITY_ORDER: readonly ProblemSeverity[] = ["critical", "high", "medium", "low", "info"];

function groupProblemsBySeverity(problems: readonly ReviewProblem[]): readonly SeverityGroup[] {
	const map = new Map<ProblemSeverity, ReviewProblem[]>();
	for (const p of problems) {
		const list = map.get(p.severity) ?? [];
		list.push(p);
		map.set(p.severity, list);
	}
	const groups: SeverityGroup[] = [];
	for (const sev of CONSOLIDATION_SEVERITY_ORDER) {
		const list = map.get(sev);
		if (list && list.length > 0) {
			groups.push({ severity: sev, problems: list });
		}
	}
	return groups;
}

function truncateIssueTitleTail(value: string, maxDisplayWidth: number): string {
	const normalized = value.replace(/\s+/gu, " ").trim();
	if (normalized === "") {
		return "";
	}

	if (getIssueTitleDisplayWidth(normalized) <= maxDisplayWidth) {
		return normalized;
	}

	const ellipsis = "...";
	const suffixWidth = maxDisplayWidth - getIssueTitleDisplayWidth(ellipsis);
	if (suffixWidth <= 0) {
		return ellipsis;
	}

	return `${ellipsis}${sliceIssueTitleFromEndByDisplayWidth(normalized, suffixWidth).trimStart()}`;
}

function abbreviateLocationForIssueTitle(location: string, maxDisplayWidth: number): string {
	const normalized = location.replace(/\\/gu, "/").replace(/\s+/gu, " ").trim();
	if (normalized === "") {
		return "";
	}

	if (getIssueTitleDisplayWidth(normalized) <= maxDisplayWidth) {
		return normalized;
	}

	if (normalized.includes("/")) {
		const segments = normalized.split("/");
		let suffix = segments.at(-1) ?? normalized;
		for (let i = segments.length - 2; i >= 0; i -= 1) {
			const candidate = `${segments[i]!}/${suffix}`;
			if (getIssueTitleDisplayWidth(`.../${candidate}`) > maxDisplayWidth) {
				break;
			}
			suffix = candidate;
		}

		const abbreviated = `.../${suffix}`;
		if (getIssueTitleDisplayWidth(abbreviated) <= maxDisplayWidth) {
			return abbreviated;
		}
	}

	return truncateIssueTitleTail(normalized, maxDisplayWidth);
}

function buildProblemIssueTitle(problem: ReviewProblem, markerPrefix: string): string {
	const prefix = `${markerPrefix} [${problem.severity.toUpperCase()}]`;
	const rawLocation = buildProblemLocation(problem);
	let location = abbreviateLocationForIssueTitle(rawLocation, MANAGED_ISSUE_LOCATION_MAX_DISPLAY_WIDTH);
	let coreBudget = MANAGED_ISSUE_TITLE_MAX_DISPLAY_WIDTH - getIssueTitleDisplayWidth(`${prefix} ${location} · `);

	if (coreBudget < MANAGED_ISSUE_CORE_MIN_DISPLAY_WIDTH) {
		const reducedLocationBudget = Math.max(
			12,
			MANAGED_ISSUE_TITLE_MAX_DISPLAY_WIDTH -
				getIssueTitleDisplayWidth(`${prefix} · `) -
				MANAGED_ISSUE_CORE_MIN_DISPLAY_WIDTH,
		);
		location = abbreviateLocationForIssueTitle(rawLocation, reducedLocationBudget);
		coreBudget = MANAGED_ISSUE_TITLE_MAX_DISPLAY_WIDTH - getIssueTitleDisplayWidth(`${prefix} ${location} · `);
	}

	const summary = coreBudget > 0
		? summarizeProblemForIssueTitle(problem.message, coreBudget) || truncateIssueTitle(problem.category, coreBudget)
		: "";
	const title = summary ? `${prefix} ${location} · ${summary}` : `${prefix} ${location}`;
	return truncateIssueTitle(title, MANAGED_ISSUE_TITLE_MAX_DISPLAY_WIDTH);
}

function stripMarkdownForIssueTitle(value: string): string {
	return value
		.replace(/```[\s\S]*?```/gu, " ")
		.replace(/`([^`]+)`/gu, "$1")
		.replace(/\[([^\]]+)\]\([^)]*\)/gu, "$1")
		.replace(/[>#*_~]/gu, " ");
}

function truncateIssueTitle(value: string, maxDisplayWidth: number): string {
	const normalized = value.replace(/\s+/gu, " ").trim();
	if (normalized === "" || maxDisplayWidth <= 0) {
		return "";
	}

	if (getIssueTitleDisplayWidth(normalized) <= maxDisplayWidth) {
		return normalized;
	}

	const ellipsis = "...";
	const limit = maxDisplayWidth - getIssueTitleDisplayWidth(ellipsis);
	if (limit <= 0) {
		return ellipsis;
	}

	const prefix = sliceIssueTitleByDisplayWidth(normalized, limit).trimEnd();
	const wordBoundary = prefix.lastIndexOf(" ");
	const shortened = wordBoundary > Math.floor(prefix.length * 0.6)
		? prefix.slice(0, wordBoundary)
		: prefix;
	return `${shortened}${ellipsis}`;
}

function summarizeProblemForIssueTitle(message: string, maxDisplayWidth = 40): string {
	if (maxDisplayWidth <= 0) {
		return "";
	}

	const normalized = stripMarkdownForIssueTitle(message).replace(/\s+/gu, " ").trim();
	if (normalized === "") {
		return "";
	}

	const sentenceEnd = /[。！？]|[.!?](?=\s|$)/u.exec(normalized);
	const firstSentence = sentenceEnd ? normalized.slice(0, sentenceEnd.index).trim() : normalized;
	return truncateIssueTitle(firstSentence, maxDisplayWidth).replace(/[。！？.!?]+$/u, "").trim();
}

function ensureProblemFingerprint(problem: ReviewProblem): ReviewProblem {
	return problem.fingerprint ? problem : { ...problem, fingerprint: computeProblemFingerprint(problem) };
}

function dedupProblemsByFingerprint(problems: readonly ReviewProblem[]): readonly ReviewProblem[] {
	const seen = new Set<string>();
	const result: ReviewProblem[] = [];
	for (const problem of problems) {
		const fp = problem.fingerprint ?? computeProblemFingerprint(problem);
		if (seen.has(fp)) {
			continue;
		}
		seen.add(fp);
		result.push(problem);
	}
	return result;
}

function buildManagedIssueBody(
	problem: ReviewProblem,
	options: {
		readonly channel: string;
		readonly markerLabel: string;
		readonly summary?: string;
	},
): string {
	const sections = [
		AICR_MANAGED_PROBLEM_ISSUE_MARKER,
		`<!-- aicr:channel=${options.channel} -->`,
		`<!-- aicr:label=${options.markerLabel} -->`,
		`<!-- aicr:fingerprint=${problem.fingerprint ?? computeProblemFingerprint(problem)} -->`,
		`<!-- aicr:file=${problem.file} -->`,
		"",
		renderProblemMarkdown(problem),
	];

	if (options.summary?.trim()) {
		sections.push("", "---", "", "### Review summary", "", options.summary);
	}

	return normalizeMarkdownBody(sections.join("\n"));
}

function parseManagedIssues(raw: unknown, markerPrefix: string, markerLabel: string): readonly ManagedGiteaIssue[] {
	if (!Array.isArray(raw)) {
		return [];
	}

	const issues: ManagedGiteaIssue[] = [];
	for (const entry of raw) {
		if (!entry || typeof entry !== "object") {
			continue;
		}

		const rawIssue = entry as Record<string, unknown>;
		if (rawIssue.pull_request) {
			continue;
		}

		const number = extractIssueNumber(rawIssue);
		const title = String(rawIssue.title ?? "");
		const body = String(rawIssue.body ?? "");
		const state = String(rawIssue.state ?? "");
		if (number === undefined || !title.startsWith(markerPrefix) || !hasManagedProblemIssueMarker(body)) {
			continue;
		}

		if (!body.includes(`<!-- aicr:label=${markerLabel} -->`)) {
			continue;
		}

		const fingerprint = extractManagedIssueFingerprint(body);
		const scopeFingerprint = extractConsolidatedScopeFingerprint(body);
		const file = extractManagedIssueFile(body);
		issues.push({
			number,
			title,
			body,
			state,
			...(typeof rawIssue.html_url === "string" ? { url: rawIssue.html_url } : {}),
			...(fingerprint ? { fingerprint } : {}),
			...(scopeFingerprint ? { scopeFingerprint } : {}),
			...(file ? { file } : {}),
		});
	}

	return issues;
}

export function createGiteaProblemIssueDispatcher(options: GiteaProblemIssueOptions): GiteaProblemIssueDispatcher {
	const fetchImpl = publicationFetch(options.fetch ?? defaultFetch(), "gitea");
	const baseUrl = options.baseUrl.replace(/\/+$/u, "");
	const channel = options.channelName ?? "gitea_problem_issue";
	const markerPrefix = options.markerPrefix ?? "[AICR]";
	const markerLabel = options.markerLabel ?? "aicr-managed";
	const resolvedAction = options.resolvedAction ?? "close";
	const maxRecentIssues = normalizeManagedIssueFetchLimit(options.maxRecentIssues);
    const issueMode = options.issueMode ?? "consolidated";
	const assignCommitter = options.assignCommitter ?? true;
	const addOwnersAsAssignees = options.addOwnersAsAssignees ?? false;
	const ownersFilePath = options.ownersFilePath ?? "OWNERS";
	const severityLabelPrefix = options.severityLabelPrefix;
	const severityLabelColors = options.severityLabelColors;
	const repoPath = [
		baseUrl,
		"api/v1/repos",
		encodePathSegment(options.owner),
		encodePathSegment(options.repo),
	].join("/");
	const headers: Record<string, string> = {
		"content-type": "application/json",
	};
	const scopeInput: ScopeFingerprintScope = issueMode === "per_commit" && options.headSha
		? { headSha: options.headSha }
		: options.targetKind === "pull_request"
			? {
				targetKind: "pull_request",
				...(options.pullNumber !== undefined ? { pullNumber: options.pullNumber } : {}),
				...(options.headSha ? { headSha: options.headSha } : {}),
			}
			: options.targetKind === "push"
				? {
					targetKind: "push",
					...(options.headSha ? { headSha: options.headSha } : {}),
					...(options.branch ? { branch: options.branch } : {}),
				}
				: {};
	const currentScopeFingerprint = computeScopeFingerprint(channel, options.owner, options.repo, scopeInput);
	if (options.token) {
		headers.authorization = `token ${options.token}`;
	}

	const severityLabelCache = new Map<string, number>();

	async function checkedRequest(method: string, endpoint: string, body?: unknown): Promise<ResponseLike> {
		const response = await fetchImpl(endpoint, {
			method,
			headers,
			...(body !== undefined ? { body: JSON.stringify(body) } : {}),
		});

		if (!response.ok) {
			throw new OutputDispatchError(`Gitea problem issue API returned ${response.status}.`, {
				status: response.status,
				responseBody: await response.text(),
			});
		}
		return response;
	}

	async function request(method: string, endpoint: string, body?: unknown): Promise<unknown> {
		const response = await checkedRequest(method, endpoint, body);

		if (response.status === 204) {
			return {};
		}

		return response.json();
	}

	async function fetchOwnersContent(): Promise<string | undefined> {
		if (options.ownersContent !== undefined) {
			return options.ownersContent;
		}

		try {
			const refParam = options.ref ? `?ref=${encodeURIComponent(options.ref)}` : "";
			const raw = await request("GET", `${repoPath}/contents/${encodePathSegment(ownersFilePath)}${refParam}`);
			if (!raw || typeof raw !== "object") {
				return undefined;
			}

			const content = (raw as Record<string, unknown>).content;
			if (typeof content !== "string") {
				return undefined;
			}

			return Buffer.from(content, "base64").toString("utf8");
		} catch {
			return undefined;
		}
	}

	const autoTagLabelCache = new Map<string, number>();

	async function resolveLabelIdByName(labelName: string, color?: string): Promise<number | undefined> {
		const cached = autoTagLabelCache.get(labelName);
		if (cached !== undefined) {
			return cached;
		}

		try {
			const listRaw = await request("GET", `${repoPath}/labels?name=${encodeURIComponent(labelName)}`);
			if (Array.isArray(listRaw)) {
				for (const label of listRaw) {
					if (label && typeof label === "object" && (label as Record<string, unknown>).name === labelName) {
						const id = (label as Record<string, unknown>).id;
						if (typeof id === "number") {
							autoTagLabelCache.set(labelName, id);
							return id;
						}
					}
				}
			}
		} catch {
			// Label list failed, try creating
		}

		try {
			const allLabelsRaw = await request("GET", `${repoPath}/labels`);
			if (Array.isArray(allLabelsRaw)) {
				for (const label of allLabelsRaw) {
					if (label && typeof label === "object" && (label as Record<string, unknown>).name === labelName) {
						const id = (label as Record<string, unknown>).id;
						if (typeof id === "number") {
							autoTagLabelCache.set(labelName, id);
							return id;
						}
					}
				}
			}
		} catch {
			// Continue to create
		}

		const normalizedColor = (color ?? "#ededed").replace(/^#/u, "");
		try {
			const created = await request("POST", `${repoPath}/labels`, {
				name: labelName,
				color: normalizedColor,
			});
			if (created && typeof created === "object") {
				const id = (created as Record<string, unknown>).id;
				if (typeof id === "number") {
					autoTagLabelCache.set(labelName, id);
					return id;
				}
			}
		} catch {
			// Label creation failed
		}

		return undefined;
	}

	async function resolveSeverityLabelId(severity: string): Promise<number | undefined> {
		if (!severityLabelPrefix) {
			return undefined;
		}

		const cached = severityLabelCache.get(severity);
		if (cached !== undefined) {
			return cached;
		}

		const labelName = `${severityLabelPrefix}${severity}`;

		try {
			const listRaw = await request("GET", `${repoPath}/labels?name=${encodeURIComponent(labelName)}`);
			if (Array.isArray(listRaw)) {
				for (const label of listRaw) {
					if (label && typeof label === "object" && (label as Record<string, unknown>).name === labelName) {
						const id = (label as Record<string, unknown>).id;
						if (typeof id === "number") {
							severityLabelCache.set(severity, id);
							return id;
						}
					}
				}
			}
		} catch {
			// Label list failed, try creating
		}

		try {
			const allLabelsRaw = await request("GET", `${repoPath}/labels`);
			if (Array.isArray(allLabelsRaw)) {
				for (const label of allLabelsRaw) {
					if (label && typeof label === "object" && (label as Record<string, unknown>).name === labelName) {
						const id = (label as Record<string, unknown>).id;
						if (typeof id === "number") {
							severityLabelCache.set(severity, id);
							return id;
						}
					}
				}
			}
		} catch {
			// Continue to create
		}

		const colors = { ...DEFAULT_SEVERITY_COLORS, ...(severityLabelColors ?? {}) };
		const color = colors[severity] ?? "#ededed";
		try {
			const created = await request("POST", `${repoPath}/labels`, {
				name: labelName,
				color: color.replace(/^#/u, ""),
			});
			if (created && typeof created === "object") {
				const id = (created as Record<string, unknown>).id;
				if (typeof id === "number") {
					severityLabelCache.set(severity, id);
					return id;
				}
			}
		} catch {
			// Label creation failed
		}

		return undefined;
	}

	async function sendFeishuNotification(
		issueTitle: string,
		issueUrl: string | undefined,
		severity: string,
		problemFile: string,
	): Promise<void> {
		if (!options.notifyFeishu) {
			return;
		}

		try {
			const repoFullName = `${options.owner}/${options.repo}`;
			const repoContext = buildTemplateRepoContext({
				provider: "gitea",
				repoRef: repoFullName,
				baseUrl,
				...(issueUrl ? { eventUrl: issueUrl } : {}),
			});
			const sections = [
				`**New AICR Issue Created**`,
				`**Repository:** ${repoContext?.markdownLink ?? `\`${repoFullName}\``}`,
				`**Severity:** [${severity.toUpperCase()}]`,
				`**File:** ${problemFile}`,
			];
			if (isSafeHttpUrl(issueUrl)) {
				sections.push(`**Link:** [${issueTitle}](${issueUrl})`);
			} else {
				sections.push(`**Title:** ${issueTitle}`);
			}

			const timestamp = Math.floor(Date.now() / 1000);
			const body: Record<string, unknown> = buildFeishuCardBody(toFeishuMarkdown(sections.join("\n")));

			if (options.notifyFeishu.secret) {
				body.timestamp = String(timestamp);
				body.sign = await computeFeishuSign(timestamp, options.notifyFeishu.secret);
			}

			await fetchImpl(options.notifyFeishu.webhookUrl, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(body),
			});
		} catch {
			// Feishu notification failure should not block issue creation
		}
	}

	async function listManagedOpenIssues(): Promise<readonly ManagedGiteaIssue[]> {
		const pageSize = Math.min(GITEA_ISSUE_PAGE_SIZE, maxRecentIssues);
		const issues: ManagedGiteaIssue[] = [];
		let listedCount = 0;
		// Gitea/Forgejo can clamp the requested limit through the instance-level
		// MAX_RESPONSE_ITEMS setting. A short non-empty page therefore is not a
		// reliable end-of-list signal; continue until an empty page or the configured
		// raw issue window is reached. maxRecentIssues also bounds the worst-case
		// number of requests when an instance returns one item per page.
		for (let page = 1; listedCount < maxRecentIssues && page <= maxRecentIssues; page += 1) {
			const params = new URLSearchParams({
				state: "open",
				type: "issues",
				limit: String(pageSize),
				page: String(page),
			});
			const response = await checkedRequest("GET", `${repoPath}/issues?${params.toString()}`);
			const raw = response.status === 204 ? {} : await response.json();
			if (!Array.isArray(raw)) {
				break;
			}
			const remainingWindow = maxRecentIssues - listedCount;
			const windowedRaw = raw.slice(0, remainingWindow);
			issues.push(...parseManagedIssues(windowedRaw, markerPrefix, markerLabel));
			listedCount += windowedRaw.length;
			const linkHeader = response.headers?.get("link");
			const hasNextPage = linkHeader ? /\brel="?next"?/iu.test(linkHeader) : undefined;
			if (raw.length === 0 || (raw.length < pageSize && hasNextPage !== true)) {
				break;
			}
		}
		return issues;
	}

	const resolveCommitterUsername = createCommitterUsernameResolver(
		{ assignCommitter, committerUsername: options.committerUsername, fallbackCommitterUsername: options.fallbackCommitterUsername, headSha: options.headSha },
		request,
		`${repoPath}/git/commits`,
	);

	async function resolveAssignees(problem: ReviewProblem, owners: OwnersConfig | undefined): Promise<string[]> {
		const assignees: string[] = [];

		const committerUsername = await resolveCommitterUsername();
		if (committerUsername) {
			assignees.push(committerUsername);
		}

		if (addOwnersAsAssignees && owners) {
			const matched = matchOwnersForFile(problem.file, owners);
			for (const owner of matched) {
				if (!assignees.includes(owner)) {
					assignees.push(owner);
				}
			}
		}

		return assignees;
	}

	async function createIssue(
		problem: ReviewProblem,
		summary: string | undefined,
		owners: OwnersConfig | undefined,
	): Promise<DispatchResult> {
		const body: Record<string, unknown> = {
			title: buildProblemIssueTitle(problem, markerPrefix),
			body: buildManagedIssueBody(problem, { channel, markerLabel, ...(summary ? { summary } : {}) }),
		};

		const labelIdList: number[] = [];
		if (options.labelIds && options.labelIds.length > 0) {
			labelIdList.push(...options.labelIds);
		}

		if (options.autoTag) {
			const autoTagId = await resolveLabelIdByName(options.autoTag);
			if (autoTagId !== undefined && !labelIdList.includes(autoTagId)) {
				labelIdList.push(autoTagId);
			}
		}

		if (options.reviewedTag) {
			const reviewedTagId = await resolveLabelIdByName(options.reviewedTag);
			if (reviewedTagId !== undefined && !labelIdList.includes(reviewedTagId)) {
				labelIdList.push(reviewedTagId);
			}
		}

		if (severityLabelPrefix) {
			const severityId = await resolveSeverityLabelId(problem.severity);
			if (severityId !== undefined && !labelIdList.includes(severityId)) {
				labelIdList.push(severityId);
			}
		}

		if (labelIdList.length > 0) {
			body.labels = labelIdList;
		}

		const assignees = await resolveAssignees(problem, owners);
		if (assignees.length > 0) {
			body.assignees = assignees;
		}

		const raw = await publishFeedbackIssue(options.issueFeedback, [problem], true, body,
			() => postManagedIssue(request, `${repoPath}/issues`, body));
		const externalId = extractExternalId(raw);

		const issueUrl = raw && typeof raw === "object"
			? (raw as Record<string, unknown>).html_url as string | undefined
			: undefined;

		await sendFeishuNotification(
			buildProblemIssueTitle(problem, markerPrefix),
			issueUrl,
			problem.severity,
			problem.file,
		);

		return {
			channel,
			status: "published",
			...(externalId ? { externalId } : {}),
			raw: { action: "created", issue: raw },
		};
	}

	async function createConsolidatedIssue(
		problems: readonly ReviewProblem[],
		summary: string | undefined,
		owners: OwnersConfig | undefined,
	): Promise<DispatchResult> {
		const scopeFingerprint = currentScopeFingerprint;
		const body: Record<string, unknown> = {
			title: buildConsolidatedIssueTitle(problems, markerPrefix),
			body: buildConsolidatedIssueBody(problems, { channel, markerLabel, scopeFingerprint, ...(summary ? { summary } : {}), ...(options.headSha ? { headSha: options.headSha } : {}) }),
		};

		const labelIdList: number[] = [];
		if (options.labelIds && options.labelIds.length > 0) {
			labelIdList.push(...options.labelIds);
		}

		if (options.autoTag) {
			const autoTagId = await resolveLabelIdByName(options.autoTag);
			if (autoTagId !== undefined && !labelIdList.includes(autoTagId)) {
				labelIdList.push(autoTagId);
			}
		}

		if (options.reviewedTag) {
			const reviewedTagId = await resolveLabelIdByName(options.reviewedTag);
			if (reviewedTagId !== undefined && !labelIdList.includes(reviewedTagId)) {
				labelIdList.push(reviewedTagId);
			}
		}

		if (severityLabelPrefix) {
			const highest = getHighestSeverity(problems);
			if (highest) {
				const severityId = await resolveSeverityLabelId(highest);
				if (severityId !== undefined && !labelIdList.includes(severityId)) {
					labelIdList.push(severityId);
				}
			}
		}

		if (labelIdList.length > 0) {
			body.labels = labelIdList;
		}

		const allAssignees = await collectAllAssignees(problems, owners);
		if (allAssignees.length > 0) {
			body.assignees = allAssignees;
		}

		const raw = await publishFeedbackIssue(options.issueFeedback, problems, false, body,
			() => postManagedIssue(request, `${repoPath}/issues`, body));
		const externalId = extractExternalId(raw);

		const issueUrl = raw && typeof raw === "object"
			? (raw as Record<string, unknown>).html_url as string | undefined
			: undefined;

		const highest = getHighestSeverity(problems);
		await sendFeishuNotification(
			buildConsolidatedIssueTitle(problems, markerPrefix),
			issueUrl,
			highest ?? "info",
			`${problems.length} problems`,
		);

		return {
			channel,
			status: "published",
			...(externalId ? { externalId } : {}),
			raw: { action: "created_consolidated", issue: raw },
		};
	}

	async function updateConsolidatedIssue(
		existing: ManagedGiteaIssue,
		problems: readonly ReviewProblem[],
		summary: string | undefined,
		categorization?: ConsolidatedIssueCategorization,
		context?: ConsolidatedIssueUpdateContext,
	): Promise<DispatchResult> {
		const scopeFingerprint = context?.scopeFingerprint ?? currentScopeFingerprint;
		const headSha = context?.headSha ?? options.headSha;
		const body: Record<string, unknown> = {
			title: buildUpdatedConsolidatedIssueTitle(
				existing.title,
				problems,
				markerPrefix,
				categorization,
			),
			body: buildConsolidatedIssueBody(problems, {
				channel, markerLabel, scopeFingerprint,
				previousBody: existing.body,
				...(summary ? { summary } : {}),
				...(headSha ? { headSha } : {}),
				...(categorization ? { categorization } : {}),
			}),
		};

		if (severityLabelPrefix) {
			const labelIdList: number[] = [];
			const highest = getHighestSeverity(problems);
			if (highest) {
				const severityId = await resolveSeverityLabelId(highest);
				if (severityId !== undefined) {
					labelIdList.push(severityId);
				}
			}
			if (labelIdList.length > 0) {
				body.labels = labelIdList;
			}
		}

		if (context?.reopen) body.state = "open";
		const raw = await publishFeedbackIssue(options.issueFeedback, problems, false, body,
			() => request("PATCH", `${repoPath}/issues/${existing.number}`, body), existing.number);
		if (context?.reopen && !confirmedReopen(raw, existing.number, false)) throw new Error("Unconfirmed issue reopen");
		return {
			channel,
			status: "published",
			externalId: String(existing.number),
			raw: { action: "updated_consolidated", issueNumber: existing.number, issue: raw },
		};
	}

	async function collectAllAssignees(problems: readonly ReviewProblem[], owners: OwnersConfig | undefined): Promise<string[]> {
		const assigneeSet = new Set<string>();
		for (const problem of problems) {
			for (const assignee of await resolveAssignees(problem, owners)) {
				assigneeSet.add(assignee);
			}
		}
		return [...assigneeSet];
	}

	async function resolveIssue(issue: ManagedGiteaIssue, categorization?: ConsolidatedIssueCategorization): Promise<DispatchResult | undefined> {
		if (resolvedAction === "none") {
			return undefined;
		}

		if (resolvedAction === "delete") {
			const raw = await request("DELETE", `${repoPath}/issues/${issue.number}`);
			return {
				channel,
				status: "published",
				externalId: String(issue.number),
				raw: { action: "deleted", issueNumber: issue.number, response: raw },
			};
		}

		if (categorization && issue.scopeFingerprint) {
			issue = { ...issue, body: buildConsolidatedIssueBody([], {
				channel, markerLabel, scopeFingerprint: issue.scopeFingerprint,
				markResolved: resolvedAction === "mark_resolved",
				previousBody: issue.body,
				summary: extractConsolidatedIssueSummary(issue.body) ?? "",
				...(options.headSha ? { headSha: options.headSha } : {}),
				categorization,
			}) };
		}

		const closeBody = resolvedAction === "mark_resolved" && !(categorization && issue.scopeFingerprint)
			? assertManagedIssueBodyBudget(managedIssueBodyWithResolvedPrefix(issue.body)) : issue.body;
		const lifecycleMsg = [
			"🤖 **AICR lifecycle:** this managed problem is no longer present in the latest analysis.",
			"",
			resolvedAction === "mark_resolved"
				? "Marking as resolved and closing. Reopen it if the problem is still valid."
				: "Closing the issue automatically. Reopen it if the problem is still valid.",
		].join("\n");

		await request("POST", `${repoPath}/issues/${issue.number}/comments`, {
			body: lifecycleMsg,
		});

		if (resolvedAction === "mark_resolved") {
			await request("PATCH", `${repoPath}/issues/${issue.number}`, {
				body: closeBody,
				state: "closed",
			});
		} else {
			await request("PATCH", `${repoPath}/issues/${issue.number}`, { state: "closed", ...(categorization ? { body: issue.body } : {}) });
		}

		const raw = await request("GET", `${repoPath}/issues/${issue.number}`);
		if (categorization && issueMode === "consolidated" && options.targetKind === "pull_request" && options.pullNumber !== undefined) {
			await rememberClosure(options.closureReceipts, raw, issue.number, false, closeBody, currentScopeFingerprint, options.headSha);
		}
		return {
			channel,
			status: "published",
			externalId: String(issue.number),
			raw: { action: resolvedAction === "mark_resolved" ? "mark_resolved" : "closed", issueNumber: issue.number, issue: raw },
		};
	}

	const dispatcher = {
		async reconcileProblems(rawProblems: readonly ReviewProblem[], summary?: string, reconcileOptions?: ReconcileProblemsOptions): Promise<readonly DispatchResult[]> {
			const reviewedFiles = reconcileOptions?.reviewedFiles;
			const problems = dedupProblemsByFingerprint([...rawProblems]);
			if (await recoverFeedbackIssues(options.issueFeedback, problems, issueMode === "per_problem",
				listManagedOpenIssues, request, repoPath)) return [];
			let owners: OwnersConfig | undefined;

			if (addOwnersAsAssignees) {
				const ownersContent = await fetchOwnersContent();
				if (ownersContent) {
					owners = parseOwnersContent(ownersContent);
				}
			}

			if (issueMode === "consolidated" || issueMode === "per_commit") {
				const scopeFingerprint = currentScopeFingerprint;
				const numberedPull = issueMode === "consolidated" && options.targetKind === "pull_request" && options.pullNumber !== undefined;
				const existingIssues = (await listManagedOpenIssues()).filter(issue => !numberedPull || issue.scopeFingerprint === scopeFingerprint);
				if (numberedPull && existingIssues.length > 1) throw new Error("Ambiguous managed PR reports");
				const existingConsolidated = existingIssues.find(
					(issue) => issue.scopeFingerprint === scopeFingerprint,
				);

				const results: DispatchResult[] = [];
				const preparedProblems = problems.map(ensureProblemFingerprint);
				if (numberedPull && reconcileOptions?.incompleteCoverage && !preparedProblems.length) return results;
				if (numberedPull && !existingConsolidated && preparedProblems.length && options.closureReceipts &&
					(resolvedAction === "close" || resolvedAction === "mark_resolved")) {
					const reopened = await reopenRecurrence(options.closureReceipts, request, repoPath, false, scopeFingerprint,
						options.headSha, preparedProblems, issue => updateConsolidatedIssue(issue, preparedProblems, summary,
							undefined, { scopeFingerprint, reopen: true }));
					if (reopened) return reopened;
				}

				if (preparedProblems.length === 0) {
					if (resolvedAction === "none") return results;
					if (numberedPull && !options.resolutionAnalyzer) return results;

					for (const issue of existingIssues) {
						if (!issue.scopeFingerprint) continue;
						const isCurrentScope = issue.scopeFingerprint === scopeFingerprint;
						if (!isCurrentScope || numberedPull) {
							if (issueMode !== "consolidated") continue;
							if (!isCurrentScope && (!reviewedFiles || reviewedFiles.length === 0)) continue;
							const storedCommit = extractCommitFromIssueBody(issue.body);
							if (!storedCommit || !options.headSha) continue;
							if (numberedPull && storedCommit === options.headSha) continue;
							const isAtOrAfter = await verifyCommitAtOrAfter(request, repoPath, storedCommit, options.headSha);
							if (isAtOrAfter !== true) continue;
						}

						const prepared = await prepareStoredConsolidatedReconciliation(
							issue.body,
							preparedProblems,
							reviewedFiles,
							options.resolutionAnalyzer,
							true,
						);
						if (!prepared) {
							if (isCurrentScope && !options.resolutionAnalyzer && (!reviewedFiles || reviewedFiles.length === 0)) {
								const result = await resolveIssue(issue);
								if (result) results.push(result);
							}
							continue;
						}
						if (!prepared.hasChanges) continue;
						if (prepared.openProblems.length === 0) {
							const result = await resolveIssue(issue, prepared.categorization);
							if (result) results.push(result);
							continue;
						}

						results.push(await updateConsolidatedIssue(
							issue,
							prepared.relevantCurrentProblems,
							extractConsolidatedIssueSummary(issue.body),
							prepared.categorization,
							{
								scopeFingerprint: issue.scopeFingerprint,
								...(options.headSha ? { headSha: options.headSha } : {}),
							},
						));
					}
					return results;
				}

				if (existingConsolidated) {
					const storedCommit = extractCommitFromIssueBody(existingConsolidated.body);
					const storedFingerprints = activeFingerprintsForReview(existingConsolidated.body, preparedProblems);
					const resolvedDetails = parseConsolidatedBodyProblemInfo(existingConsolidated.body);

					if (storedCommit && options.headSha && storedCommit !== options.headSha) {
						const isCurrentAtOrAfter = await verifyCommitAtOrAfter(request, repoPath, storedCommit, options.headSha);
						if (isCurrentAtOrAfter === false) {
							return results;
						}
						if (isCurrentAtOrAfter === undefined) {
							if (numberedPull) return results;
							results.push(await updateConsolidatedIssue(existingConsolidated, preparedProblems, summary));
							return results;
						}
					}

					const isSameCommit = storedCommit && options.headSha && storedCommit === options.headSha;

					if (numberedPull && isSameCommit && options.headSha) {
						const replay = prepareSameHeadReview(existingConsolidated, preparedProblems, {
							channel, markerLabel, markerPrefix, scopeFingerprint, headSha: options.headSha, summary,
						});
						if (replay === "skip") return results;
						results.push(await updateConsolidatedIssue(existingConsolidated, preparedProblems, summary, replay));
					} else if (storedFingerprints.size > 0 && !isSameCommit) {
						const previousFilesByFingerprint = new Map<string, string>();
						for (const [fp, info] of resolvedDetails) {
							previousFilesByFingerprint.set(fp, info.file);
						}
						const categorized = categorizeProblems(preparedProblems, storedFingerprints, {
							previousFilesByFingerprint,
							...(reviewedFiles ? { reviewedFiles } : {}),
						});
						const confirmed = await confirmResolvedFingerprints(
							categorized.resolvedFingerprints,
							resolvedDetails,
							numberedPull && reconcileOptions?.incompleteCoverage ? retainUnverified :
								options.resolutionAnalyzer ?? (numberedPull ? retainUnverified : undefined),
						);
						const retainedFingerprints = new Set([
							...categorized.retainedFingerprints,
							...confirmed.retainedFingerprints,
						]);
						const retainedProblems = buildRetainedProblems(retainedFingerprints, resolvedDetails);
						if (retainedFingerprints.size > retainedProblems.length) {
							return results;
						}
						if (confirmed.resolvedFingerprints.size > 0 || retainedProblems.length > 0) {
							results.push(await updateConsolidatedIssue(existingConsolidated, preparedProblems, summary, {
								newProblems: categorized.newProblems,
								stillOpenProblems: categorized.stillOpenProblems,
								retainedProblems,
								resolvedFingerprints: confirmed.resolvedFingerprints,
								resolvedDetails,
							}));
						} else {
							results.push(await updateConsolidatedIssue(existingConsolidated, preparedProblems, summary));
						}
					} else {
						results.push(await updateConsolidatedIssue(existingConsolidated, preparedProblems, summary));
					}
				} else {
					results.push(await createConsolidatedIssue(preparedProblems, summary, owners));
				}

				if (resolvedAction !== "none") {
					for (const issue of existingIssues) {
						if (!issue.scopeFingerprint) continue;
						if (issue.scopeFingerprint === scopeFingerprint) {
							if (existingConsolidated && issue.number !== existingConsolidated.number) {
								const result = await resolveIssue(issue);
								if (result) results.push(result);
							}
							continue;
						}
						if (issueMode !== "consolidated") continue;

						const storedCommit = extractCommitFromIssueBody(issue.body);
						if (!storedCommit || !options.headSha) continue;
						const isAtOrAfter = await verifyCommitAtOrAfter(request, repoPath, storedCommit, options.headSha);
						if (isAtOrAfter !== true) continue;

						const prepared = await prepareStoredConsolidatedReconciliation(
							issue.body,
							preparedProblems,
							reviewedFiles,
							options.resolutionAnalyzer,
						);
						if (!prepared?.hasChanges) continue;
						if (prepared.openProblems.length === 0) {
							const result = await resolveIssue(issue, prepared.categorization);
							if (result) results.push(result);
							continue;
						}

						results.push(await updateConsolidatedIssue(
							issue,
							prepared.relevantCurrentProblems,
							extractConsolidatedIssueSummary(issue.body),
							prepared.categorization,
							{
								scopeFingerprint: issue.scopeFingerprint,
								...(options.headSha ? { headSha: options.headSha } : {}),
							},
						));
					}
				}

				return results;
			}
			const preparedProblems = problems.map(ensureProblemFingerprint);

			const currentFingerprints = new Set(preparedProblems.map((problem) => problem.fingerprint!));
			const existingIssues = await listManagedOpenIssues();
			const existingByFingerprint = new Map<string, ManagedGiteaIssue>();
			for (const issue of existingIssues) {
				if (issue.fingerprint) {
					existingByFingerprint.set(issue.fingerprint, issue);
				}
			}

			const results: DispatchResult[] = [];
			for (const problem of preparedProblems) {
				if (!existingByFingerprint.has(problem.fingerprint!)) {
					results.push(await createIssue(problem, summary, owners));
				}
			}

			// An empty review with a resolution analyzer may verify findings
			// beyond the current diff's file coverage; without one, coverage
			// still gates closing.
			const verifyBeyondCoverage = preparedProblems.length === 0 && options.resolutionAnalyzer !== undefined;
			for (const issue of existingIssues) {
				if (!issue.fingerprint || currentFingerprints.has(issue.fingerprint)) {
					continue;
				}

				if (!verifyBeyondCoverage && !isFileCoveredByReview(issue.file, reviewedFiles)) {
					continue;
				}

				if (!await isManagedIssueResolutionConfirmed(issue, options.resolutionAnalyzer)) {
					continue;
				}

				const result = await resolveIssue(issue);
				if (result) {
					results.push(result);
				}
			}

			return results;
		},
	};

	return dispatcher;
}

export interface FeishuBotOptions {
	readonly imageClient?: Pick<FeishuAppClient, "uploadImage">;
	readonly webhookUrl: string;
	readonly secret?: string | undefined;
	readonly channelName?: string | undefined;
	readonly fetch?: FetchLike | undefined;
}

/**
 * Message verbosity when the summary route also records the full report on an
 * issue or PR/MR platform and links to it (`detailLink`):
 * - `brief` (default): headline + repository/target metadata + problem count + link.
 * - `titles`: adds one title line per problem.
 * - `full`: full problem sections + link, subject to the platform message limit.
 */
export type FeishuIssueLinkCardMode = "brief" | "titles" | "full";

export interface FeishuBotAggregatedOptions {
	/** Link to the full report on the issue-recording or PR/MR platform. */
	readonly detailLink?: { readonly url: string; readonly label: string } | undefined;
	/** Verified reply instructions survive projection to a short linked card. */
	readonly replyHint?: string;
	/** Content level when `detailLink` is present; defaults to `brief`. */
	readonly issueLinkCard?: FeishuIssueLinkCardMode | undefined;
	/** Optional repository metadata fallback when a custom summary omits `- Repository:`. */
	readonly repository?: TemplateRepo | undefined;
}

export type WeComAggregatedOptions = FeishuBotAggregatedOptions;

export interface FeishuBotDispatcher {
	publishAggregatedProblems(
		problems: readonly ReviewProblem[],
		summary?: string,
		mentionText?: string,
		aggregatedOptions?: FeishuBotAggregatedOptions,
		/** Opaque IM card-action id; renders a re-review button (IM-15, app channels only). */
		cardActionId?: string,
	): Promise<DispatchResult>;
}

/**
 * Build a Feishu interactive-card webhook body using the JSON 2.0 schema.
 *
 * The 2.0 schema (`card.schema = "2.0"`, elements under `card.body.elements`) is
 * required for inline code, fenced-code highlighting, headings, tables and
 * blockquotes to render. All Feishu send paths MUST go through this helper so
 * the schema cannot drift between the bot dispatcher and the issue-created
 * notification builders. `markdownContent` becomes the first element; any
 * `extraElements` (e.g. an @mention markdown block) are appended after it.
 */
function buildFeishuCardBody(
	markdownContent: string,
	extraElements: readonly Record<string, unknown>[] = [],
): Record<string, unknown> {
	return {
		msg_type: "interactive",
		card: {
			schema: "2.0",
			body: {
				elements: [
					{ tag: "markdown", content: markdownContent },
					...extraElements,
				],
			},
		},
	};
}

async function computeFeishuSign(timestamp: number, secret: string): Promise<string> {
	const encoder = new TextEncoder();
	const stringToSign = `${timestamp}\n${secret}`;
	const key = await crypto.subtle.importKey(
		"raw",
		encoder.encode(stringToSign),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);
	const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(""));
	return btoa(String.fromCharCode(...new Uint8Array(signature)));
}

async function feishuReport(problems: readonly ReviewProblem[], summary: string | undefined,
	mention: string | undefined, options: FeishuBotAggregatedOptions | undefined, client?: Pick<FeishuAppClient, "uploadImage">,
	actionId?: string) {
	const diagram = await reportDiagram(summary, problems.length, options, Boolean(client));
	const key = diagram?.png && client ? await client.uploadImage(diagram.png) : undefined;
	const marker = "AICRFIG" + createHash("sha256").update(summary ?? "").digest("hex").slice(0, 16);
	const content = key && diagram ? diagram.before + marker + diagram.after : diagram?.fallback ?? diagram?.summary ?? summary;
	const body = buildFeishuReportBody(problems, content, mention, options, actionId);
	const card = body.card as { body: { elements: Record<string, unknown>[] } };
	const [report, ...extra] = card.body.elements;
	const format = (value: string) => {
		const [before, after] = key ? value.split(marker) : [value];
		const elements: Record<string, unknown>[] = [];
		if (before?.trim()) elements.push({ tag: "markdown", content: before });
		if (key) elements.push({ tag: "img", img_key: key, scale_type: "fit_horizontal", preview: true,
			alt: { tag: "plain_text", content: "Review flow" } });
		if (after?.trim()) elements.push({ tag: "markdown", content: after });
		card.body.elements = [...elements, ...extra];
	};
	return { body, receipt: diagramReceipt(diagram, key ? "embedded" : undefined), fit(fits: () => boolean) {
		format(fitImReportText(String(report!.content), value => { format(value); return fits(); },
			options?.detailLink ? `Full details: [${options.detailLink.label}](${options.detailLink.url})` : undefined));
	} };
}

export function createFeishuBotDispatcher(options: FeishuBotOptions): FeishuBotDispatcher {
	const fetchImpl = publicationFetch(options.fetch ?? defaultFetch(), "webhook");
	const channel = options.channelName ?? "feishu_bot";

	const dispatcher = {
		async publishAggregatedProblems(
			problems: readonly ReviewProblem[],
			summary?: string,
			mentionText?: string,
			aggregatedOptions?: FeishuBotAggregatedOptions,
		): Promise<DispatchResult> {
			const timestamp = Math.floor(Date.now() / 1000);
			const { body, receipt, fit } = await feishuReport(problems, summary, mentionText, aggregatedOptions, options.imageClient);

			if (options.secret) {
				body.timestamp = String(timestamp);
				body.sign = await computeFeishuSign(timestamp, options.secret);
			}
			fit(() => Buffer.byteLength(JSON.stringify(body), "utf8") <= 20 * 1024);

			const response = await fetchImpl(options.webhookUrl, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(body),
			});

			if (!response.ok) {
				throw new OutputDispatchError(`Feishu webhook returned ${response.status}.`, {
					status: response.status,
					responseBody: await response.text(),
				});
			}

			const raw = await response.json();
			const code = (raw as { code?: number } | null)?.code;
			if (typeof code === "number" && code !== 0) {
				throw new OutputDispatchError("Feishu webhook rejected the card.", { status: response.status });
			}
			return { channel, status: "published", raw, ...receipt };
		},
	};

	return dispatcher;
}

function buildFeishuReportBody(
	problems: readonly ReviewProblem[],
	summary?: string,
	mentionText?: string,
	aggregatedOptions?: FeishuBotAggregatedOptions,
	cardActionId?: string,
): Record<string, unknown> {
	const detailLink = aggregatedOptions?.detailLink;
	const sections = detailLink
		? buildImIssueLinkSections(
			problems,
			summary,
			detailLink,
			aggregatedOptions?.issueLinkCard,
			aggregatedOptions?.repository,
		)
		: [...(summary ? [summary.trim()] : []), ...buildImProblemSections(problems)];
	const extraElements: Record<string, unknown>[] = mentionText ? [{ tag: "markdown", content: mentionText }] : [];
	if (detailLink && aggregatedOptions?.replyHint) sections.push("", aggregatedOptions.replyHint.trim());
	// IM-15 card action button: the value carries only the opaque action id —
	// never a command, URL or credential. Callers must only pass an id on
	// surfaces whose callback can consume `card.action.trigger` events.
	if (cardActionId !== undefined) {
		extraElements.push({
			tag: "action",
			actions: [{
				tag: "button",
				text: { tag: "plain_text", content: "重新评审" },
				type: "primary",
				value: { aicr_action_id: cardActionId },
			}],
		});
	}
	return buildFeishuCardBody(toFeishuMarkdown(sections.join("\n")), extraElements);
}

function formatImRepositoryMetadataLine(repository: TemplateRepo | undefined): string | undefined {
	if (!repository) {
		return undefined;
	}
	if (repository.markdownLink) {
		return `- Repository: ${repository.markdownLink}`;
	}
	if (repository.url) {
		const label = repository.fullName ?? repository.name ?? repository.url;
		return `- Repository: [${label}](${repository.url})`;
	}
	if (repository.fullName) {
		return `- Repository: \`${repository.fullName}\``;
	}
	if (repository.name) {
		return `- Repository: \`${repository.name}\``;
	}
	return undefined;
}

function extractImReviewTargetLines(summary: string | undefined): string[] {
	if (!summary) {
		return [];
	}
	const lines = summary.split(/\r?\n/u);
	const headingIndex = lines.findIndex((line) => /^##\s+Review target\s*$/iu.test(line.trim()));
	if (headingIndex < 0) {
		return [];
	}
	const metadata: string[] = [];
	for (let i = headingIndex + 1; i < lines.length; i += 1) {
		const trimmed = lines[i]!.trim();
		if (trimmed.length === 0) {
			if (metadata.length > 0) {
				break;
			}
			continue;
		}
		if (/^#{1,6}\s/u.test(trimmed) || /^---/u.test(trimmed)) {
			break;
		}
		if (trimmed.startsWith("- ")) {
			metadata.push(trimmed);
		} else {
			break;
		}
	}
	return metadata;
}

/**
 * Sections shared by issue/PR-linked IM notifications. Keep the headline,
 * concise review-target metadata (repository, target, author, branch), and
 * issue/PR link, with per-problem content selected by mode.
 * Callers append platform-native author mentions separately.
 */
export function buildImIssueLinkSections(
	problems: readonly ReviewProblem[],
	summary: string | undefined,
	detailLink: { readonly url: string; readonly label: string },
	mode: FeishuIssueLinkCardMode = "brief",
	repository?: TemplateRepo,
): string[] {
	const headline = summary?.trim().split(/\r?\n/u).find((line) => line.trim().length > 0)?.trim();
	const sections: string[] = [];
	if (headline) {
		sections.push(headline, "");
	}
	const metadataLines = extractImReviewTargetLines(summary);
	const hasRepositoryLine = metadataLines.some((line) => /^-\s+Repository:/iu.test(line));
	if (!hasRepositoryLine) {
		const repoLine = formatImRepositoryMetadataLine(repository);
		if (repoLine) {
			metadataLines.unshift(repoLine);
		}
	}
	if (metadataLines.length > 0) {
		sections.push(...metadataLines, "");
	}
	const linkLine = `Full details: [${detailLink.label}](${detailLink.url})`;
	if (problems.length === 0) {
		sections.push(linkLine);
		return sections;
	}
	if (mode === "brief") {
		sections.push(`**Problems (${problems.length})**`, "", linkLine);
		return sections;
	}
	if (mode === "full") {
		const detail = summary?.trim();
		if (detail) {
			sections.length = 0;
			if (!hasRepositoryLine && metadataLines[0]?.startsWith("- Repository:")) sections.push(metadataLines[0], "");
			sections.push(detail);
		}
		sections.push(...buildImProblemSections(problems), "", linkLine);
		return sections;
	}
	sections.push(`**Problems (${problems.length})**`);
	for (let i = 0; i < problems.length; i += 1) {
		sections.push(`${i + 1}. ${buildProblemTitle(problems[i]!)}`);
	}
	sections.push("", linkLine);
	return sections;
}

export function createFeishuAppDispatcher(options: {
	readonly client: FeishuAppClient;
	readonly receiveId: string;
	readonly receiveIdType?: string | undefined;
	readonly channelName?: string | undefined;
}): FeishuBotDispatcher {
	return {
		async publishAggregatedProblems(problems, summary, mentionText, aggregatedOptions, cardActionId) {
			const { body, receipt, fit } = await feishuReport(problems, summary, mentionText, aggregatedOptions, options.client, cardActionId);
			fit(() => Buffer.byteLength(JSON.stringify({ receive_id: options.receiveId, msg_type: "interactive",
				content: JSON.stringify(body.card), uuid: "0".repeat(48) }), "utf8") <= 30 * 1024);
			const externalId = await options.client.sendCard(options.receiveId, options.receiveIdType ?? "chat_id", body.card, cardActionId);
			return { channel: options.channelName ?? "feishu_app", status: "published", externalId, ...receipt };
		},
	};
}

export interface WeComBotOptions {
	readonly webhookUrl: string;
	readonly channelName?: string;
	readonly mentionedMobileList?: readonly string[];
	readonly fetch?: FetchLike;
}

export interface WeComAppDispatcherOptions {
	readonly client: WeComAppClientType;
	readonly target:
		| ({ readonly kind: "recipients" } & WeComRecipientsType)
		| { readonly kind: "appchat"; readonly chatId: string };
	readonly channelName?: string;
	/** Corp/app identity prefix; part ordinals are appended per message. */
	readonly identityPrefix: string;
}

export interface WeComAppDispatcher {
	publishAggregatedProblems(
		problems: readonly ReviewProblem[],
		summary?: string,
		mentionText?: string,
		aggregatedOptions?: WeComAggregatedOptions,
	): Promise<DispatchResult>;
	/** One bounded text message; text is the only surface accepting mobile mentions (member-directory design §3). */
	publishTextReminder(content: string, options?: {
		readonly mentionedMobileList?: readonly string[] | undefined;
		readonly mentionedList?: readonly string[] | undefined;
	}): Promise<DispatchResult>;
	/**
	 * One button_interaction card (IM-15): the button key and task_id both
	 * carry the opaque action id. Recipients targets only — appchat/send has
	 * no template_card type (W14), so callers must not issue appchat cards.
	 */
	publishCardButton(card: {
		readonly title: string;
		readonly desc?: string | undefined;
		readonly subTitle?: string | undefined;
		readonly actionId: string;
		readonly buttonText?: string | undefined;
	}): Promise<DispatchResult>;
}

export interface WeComBotDispatcher {
	publishAggregatedProblems(
		problems: readonly ReviewProblem[],
		summary?: string,
		mentionText?: string,
		aggregatedOptions?: WeComAggregatedOptions,
	): Promise<DispatchResult>;
	/** One bounded text message with dynamic mobile mentions (directory-driven, D14). */
	publishTextReminder(content: string, options?: {
		readonly mentionedMobileList?: readonly string[] | undefined;
		readonly mentionedList?: readonly string[] | undefined;
	}): Promise<DispatchResult>;
}

export function createWeComBotDispatcher(options: WeComBotOptions): WeComBotDispatcher {
	const fetchImpl = options.fetch ?? defaultFetch();
	const channel = options.channelName ?? "wecom_bot";
	const mobiles = options.mentionedMobileList ?? [];

	const postWebhook = async (body: Record<string, unknown>, identity?: string): Promise<Record<string, unknown>> => {
		const response = await publicationFetch(fetchImpl, "wecom_bot", identity)(options.webhookUrl, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		});
		if (!response.ok) {
			throw new OutputDispatchError(`WeCom webhook returned ${response.status}.`, {
				status: response.status,
				responseBody: await response.text(),
			});
		}
		let raw: Record<string, unknown>;
		try {
			raw = (await response.json()) as Record<string, unknown>;
		} catch {
			throw new OutputDispatchError("WeCom webhook returned an unreadable body.", { status: response.status });
		}
		// HTTP 200 still carries business rejections (O07): errcode 0 is the
		// only success; a non-zero code never reports as published.
		const errcode = raw.errcode;
		if (identity === "review-image") {
			if (!Number.isInteger(errcode)) throw new OutputDispatchError("WeCom image outcome unknown.");
			if (errcode !== 0) return raw;
		}
		if (errcode !== undefined && errcode !== 0) {
			throw new OutputDispatchError(`WeCom webhook rejected the message (errcode ${String(errcode)}).`, {
				status: response.status,
			});
		}
		return raw;
	};

	const dispatcher = {
		async publishAggregatedProblems(
			problems: readonly ReviewProblem[],
			summary?: string,
			mentionText?: string,
			aggregatedOptions?: WeComAggregatedOptions,
		): Promise<DispatchResult> {
			const diagram = await reportDiagram(summary, problems.length, aggregatedOptions);
			summary = diagram?.summary ?? summary;
			const detailLink = aggregatedOptions?.detailLink;
			const sections = detailLink
				? buildImIssueLinkSections(
					problems,
					summary,
					detailLink,
					aggregatedOptions?.issueLinkCard,
					aggregatedOptions?.repository,
				)
				: [...(summary ? [summary.trim()] : []), ...buildImProblemSections(problems)];
			const mention = mentionText ? `\n\n${mentionText}` : "";
			const retainedDetailLink = detailLink
				? `Full details: [${detailLink.label}](${detailLink.url})`
				: undefined;
			const content = fitImReportText(
				toWeComMarkdown(sections.join("\n")),
				text => Buffer.byteLength(text + mention, "utf8") <= 4096,
				retainedDetailLink,
			) + mention;

			const raw = await postWebhook({
				msgtype: "markdown",
				markdown: {
					content,
				},
			});

			let receipt = diagramReceipt(diagram);
			if (diagram?.png) {
				const png = diagram.png;
				const result = await postWebhook({ msgtype: "image", image: {
					base64: png.toString("base64"), md5: createHash("md5").update(png).digest("hex"),
				} }, "review-image");
				receipt = diagramReceipt(diagram, result.errcode ? "image_rejected" : "separate");
				if (result.errcode && diagram.ascii) {
					await postWebhook({ msgtype: "markdown", markdown: {
						content: fitImReportText(diagram.ascii, value => Buffer.byteLength(value) <= 4096),
					} }, "review-image-fallback");
				}
			}
			// Mobile mentions only exist on the text message type (W1); the
			// historical placement inside the markdown object was an invalid
			// field the platform ignored. Send one bounded text reminder so the
			// configured mobiles actually get mentioned.
			if (mobiles.length > 0) {
				const reminder = await postWebhook({
					msgtype: "text",
					text: {
						content: "Code review report published; mentioned members please check.",
						mentioned_mobile_list: [...mobiles],
					},
				}, "configured-mobile-reminder");
				return { channel, status: "published", raw: { report: raw, reminder }, ...receipt };
			}
			return { channel, status: "published", raw, ...receipt };
		},

		async publishTextReminder(content: string, reminderOptions?: {
			readonly mentionedMobileList?: readonly string[] | undefined;
			readonly mentionedList?: readonly string[] | undefined;
		}) {
			const text: Record<string, unknown> = { content };
			if (reminderOptions?.mentionedMobileList?.length) text.mentioned_mobile_list = [...reminderOptions.mentionedMobileList];
			if (reminderOptions?.mentionedList?.length) text.mentioned_list = [...reminderOptions.mentionedList];
			const raw = await postWebhook({ msgtype: "text", text: text as { content: string } }, "text-reminder");
			return { channel, status: "published" as const, raw };
		},
	};

	return dispatcher;
}

export function createWeComAppDispatcher(options: WeComAppDispatcherOptions): WeComAppDispatcher {
	const channel = options.channelName ?? "wecom_app";

	const sendPart = async (
		message: WeComAppMessageType,
		part: number,
	): Promise<{ result: WeComSendResultType; part: number }> => {
		const identity = `${options.identityPrefix}:part-${part}`;
		const result = options.target.kind === "recipients"
			? await options.client.sendToRecipients(message, options.target, { publicationIdentity: identity })
			: await options.client.sendToAppChat(message, options.target.chatId, { publicationIdentity: identity });
		return { result, part };
	};

	return {
		async publishAggregatedProblems(problems, summary, mentionText, aggregatedOptions) {
			const diagram = await reportDiagram(summary, problems.length, aggregatedOptions);
			const media = diagram?.png ? await options.client.uploadImage(diagram.png) : undefined;
			summary = (media ? diagram?.summary : diagram?.fallback ?? diagram?.summary) ?? summary;
			const detailLink = aggregatedOptions?.detailLink;
			const parts = detailLink
				? chunkMarkdownSections([
					toWeComMarkdown(
						buildImIssueLinkSections(
							problems,
							summary,
							detailLink,
							aggregatedOptions?.issueLinkCard,
							aggregatedOptions?.repository,
						).join("\n"),
					),
					...(mentionText?.trim() ? [toWeComMarkdown(mentionText.trim())] : []),
				])
				: chunkMarkdownSections([
					...(summary?.trim() ? [summary.trim()] : []),
					...(mentionText?.trim() ? [mentionText.trim()] : []),
					...buildImProblemSections(problems),
				].map(section => toWeComMarkdown(section)));
			if (parts.length === 0) {
				return { channel, status: "published", raw: { parts: 0 } };
			}
			const details: unknown[] = [];
			const messages: WeComAppMessageType[] = parts.map(content => ({ msgtype: "markdown", markdown: { content } }));
			let receipt = diagramReceipt(diagram, media ? "separate" : undefined);
			if (media) messages.push({ msgtype: "image", image: { media_id: media } });
			for (const [index, message] of messages.entries()) {
				const { result, part } = await sendPart(message, index + 1);
				details.push({ part, ...result });
				if (message.msgtype === "image" && result.kind === "rejected" && diagram?.ascii) {
					receipt = diagramReceipt(diagram, "image_rejected");
					for (const content of chunkMarkdownSections([diagram.ascii])) {
						messages.push({ msgtype: "markdown", markdown: { content } });
					}
					continue;
				}
				if (result.kind === "rejected" || result.kind === "unknown") {
					// Delivered parts keep their receipts; the failure surfaces
					// without resending anything already confirmed (O08).
					return { channel, status: "failed", raw: { parts: messages.length, deliveredParts: index, details, failure: result } };
				}
			}
			return { channel, status: "published", raw: { parts: messages.length, details }, ...receipt };
		},

		async publishTextReminder(content: string, reminderOptions?: {
			readonly mentionedMobileList?: readonly string[] | undefined;
			readonly mentionedList?: readonly string[] | undefined;
		}) {
			const text: Record<string, unknown> = { content };
			if (reminderOptions?.mentionedMobileList?.length) text.mentioned_mobile_list = [...reminderOptions.mentionedMobileList];
			if (reminderOptions?.mentionedList?.length) text.mentioned_list = [...reminderOptions.mentionedList];
			const { result } = await sendPart({ msgtype: "text", text: text as { content: string } }, 1);
			if (result.kind === "rejected" || result.kind === "unknown") {
				return { channel, status: "failed", raw: result };
			}
			return { channel, status: "published", raw: result };
		},

		async publishCardButton(card) {
			if (options.target.kind !== "recipients") {
				throw new TypeError("WeCom template cards ride message/send only; appchat has no card type (W14).");
			}
			// The action id doubles as task_id (charset/length fit, unique per
			// task) so the click callback's TaskId identifies this exact card.
			const result = await options.client.sendToRecipients({
				msgtype: "template_card",
				template_card: {
					card_type: "button_interaction",
					main_title: { title: card.title, ...(card.desc !== undefined ? { desc: card.desc } : {}) },
					...(card.subTitle !== undefined ? { sub_title_text: card.subTitle } : {}),
					task_id: card.actionId,
					button_list: [{ text: card.buttonText ?? "重新评审", type: 0, key: card.actionId, style: 1 }],
				},
			}, options.target, { publicationIdentity: `${options.identityPrefix}:card:${card.actionId}` });
			if (result.kind === "rejected" || result.kind === "unknown") {
				return { channel, status: "failed", raw: result };
			}
			// Recipient-partial keeps its delivered remainder in `raw` without
			// resending the set, matching the markdown part behavior.
			return { channel, status: "published", raw: result };
		},
	};
}

export function computeProblemFingerprint(problem: {
	readonly file: string;
	readonly line: number;
	readonly category: string;
	readonly message: string;
}): string {
	const raw = `${problem.file}:${problem.line}:${problem.category}:${problem.message}`;
	return createHash("sha256").update(raw).digest("hex").slice(0, 16);
}

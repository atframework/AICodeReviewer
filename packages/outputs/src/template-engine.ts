import { readFileSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";

import Handlebars from "handlebars";

import { markdownDocumentBody } from "@aicr/core";

export type TemplateKind = "problem" | "summary";

export type TemplateTargetKind = "pull_request" | "push" | "commit" | "issue" | "manual" | "scheduled";

export interface TemplateTarget {
	readonly kind: TemplateTargetKind;
	readonly label: string;
	readonly id?: string;
	readonly url?: string;
	readonly baseRevision?: string;
	readonly headRevision?: string;
	readonly displayText: string;
	readonly markdownLink?: string;
}

export interface BuildTemplateTargetOptions {
	readonly kind?: TemplateTargetKind;
	readonly provider?: string;
	readonly repoRef?: string;
	readonly title?: string;
	readonly url?: string;
	readonly baseRevision?: string;
	readonly headRevision?: string;
	readonly triggerName?: string;
	readonly workspaceId?: string;
	readonly baseUrl?: string;
	readonly commitUrlTemplate?: string;
	readonly revisionUrlTemplate?: string;
	readonly changeUrlTemplate?: string;
}

export interface TemplateVcsContext {
	readonly branch?: string;
	readonly sourcePath?: string;
	readonly workspace?: string;
	readonly repositoryPath?: string;
}

export interface TemplateRepo {
	readonly name?: string;
	readonly fullName?: string;
	readonly url?: string;
	readonly markdownLink?: string;
}

export interface BuildTemplateRepoOptions {
	readonly provider?: string;
	readonly repoRef?: string;
	readonly baseUrl?: string;
	readonly eventUrl?: string;
}

export interface TemplateContext {
	readonly event?: {
		readonly author?: string;
		readonly email?: string;
		readonly displayName?: string;
		readonly url?: string;
		readonly title?: string;
	};
	readonly target?: TemplateTarget;
	readonly repo?: TemplateRepo;
	readonly run?: {
		readonly id?: string;
	};
	readonly atMentions?: string;
	readonly specialistAgents?: string;
	readonly specialistStatus?: string;
	readonly problems?: readonly TemplateProblem[];
	readonly problem?: TemplateProblem;
	readonly summary?: string;
	readonly summaryTitle?: string;
	readonly vcs?: TemplateVcsContext;
}

export interface TemplateProblem {
	readonly file: string;
	readonly line: number;
	readonly endLine?: number;
	readonly severity: string;
	readonly category: string;
	readonly message: string;
	readonly suggestion?: string;
	readonly codeSnippet?: string;
	readonly codeLanguage?: string;
	readonly codeFence?: string;
	readonly fingerprint?: string;
	readonly location: string;
}

function longestBacktickRun(value: string): number {
	let longest = 0;
	for (const match of value.matchAll(/`+/gu)) {
		longest = Math.max(longest, match[0].length);
	}

	return longest;
}

function normalizeCodeFenceLanguage(language: string | undefined): string {
	const normalized = language?.replace(/[^A-Za-z0-9_#+.-]/gu, "") ?? "";
	return normalized.length > 0 ? normalized : "text";
}

export function renderMarkdownCodeFence(content: string, language?: string): string {
	const normalizedContent = content.replace(/\s+$/u, "");
	const fence = "`".repeat(Math.max(3, longestBacktickRun(normalizedContent) + 1));
	return [`${fence}${normalizeCodeFenceLanguage(language)}`, normalizedContent, fence].join("\n");
}

function shortRevision(value: string | undefined): string | undefined {
	return value && value.length > 12 ? value.slice(0, 12) : value;
}

export function isSafeHttpUrl(value: unknown): value is string {
	if (typeof value !== "string" || !/^https?:\/\//iu.test(value) || /[<>|\\\s\p{Cc}]/u.test(value)) {
		return false;
	}

	try {
		const parsed = new URL(value);
		return (parsed.protocol === "http:" || parsed.protocol === "https:") && !parsed.username && !parsed.password;
	} catch {
		return false;
	}
}

function escapeMarkdownLinkLabel(value: string): string {
	return value.replace(/[\\[\]()]/gu, "\\$&");
}

function markdownLink(displayText: string, url: string | undefined): string | undefined {
	return isSafeHttpUrl(url) ? `[${escapeMarkdownLinkLabel(displayText)}](${url})` : undefined;
}

function encodeRepoRef(repoRef: string): string {
	return repoRef
		.split("/")
		.filter((part) => part.length > 0)
		.map((part) => encodeURIComponent(part))
		.join("/");
}

function extractTargetId(kind: TemplateTargetKind, url: string | undefined): string | undefined {
	if (!url) {
		return undefined;
	}

	try {
		const pathname = new URL(url).pathname;
		const patterns = kind === "issue"
			? [/\/issues\/(\d+)(?:\/|$)/u]
			: [/\/pulls\/(\d+)(?:\/|$)/u, /\/pull\/(\d+)(?:\/|$)/u, /\/merge_requests\/(\d+)(?:\/|$)/u];
		for (const pattern of patterns) {
			const match = pattern.exec(pathname);
			if (match?.[1]) {
				return match[1];
			}
		}
	} catch {
		return undefined;
	}

	return undefined;
}

function renderUrlTemplate(
	template: string | undefined,
	variables: Readonly<Record<string, string | undefined>>,
): string | undefined {
	if (!template) {
		return undefined;
	}

	let unknownVariable = false;
	const rendered = template.replace(/\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/gu, (_match, key: string) => {
		const value = variables[key];
		if (value === undefined) {
			unknownVariable = true;
			return "";
		}
		return encodeURIComponent(value);
	});

	return unknownVariable || /\{\{/u.test(rendered) || !isSafeHttpUrl(rendered) ? undefined : rendered;
}

function deriveCommitUrl(options: BuildTemplateTargetOptions, revision: string | undefined): string | undefined {
	if (!revision || !options.baseUrl || !options.repoRef) {
		return undefined;
	}

	const repoUrl = buildTemplateRepoContext(options)?.url?.replace(/\/+$/u, "");
	if (!repoUrl) {
		return undefined;
	}

	const encodedRevision = encodeURIComponent(revision);
	if (options.provider === "gitlab") {
		return `${repoUrl}/-/commit/${encodedRevision}`;
	}

	if (options.provider === "gitea" || options.provider === "forgejo" || options.provider === "github") {
		return `${repoUrl}/commit/${encodedRevision}`;
	}

	return undefined;
}

function targetDisplayText(options: BuildTemplateTargetOptions, kind: TemplateTargetKind, id: string | undefined): { label: string; displayText: string } {
	const revision = options.headRevision;
	if (kind === "pull_request") {
		const label = options.provider === "gitlab" ? "MR" : "PR";
		return {
			label,
			displayText: options.title ?? (id ? `${label} ${label === "MR" ? "!" : "#"}${id}` : `${label} review target`),
		};
	}

	if (kind === "issue") {
		return {
			label: "Issue",
			displayText: options.title ?? (id ? `Issue #${id}` : "Issue"),
		};
	}

	if (kind === "commit" || kind === "push") {
		if (options.provider === "p4") {
			return { label: "P4 CL", displayText: revision ? `P4 CL ${revision}` : "P4 changelist" };
		}
		if (options.provider === "svn") {
			return { label: "SVN revision", displayText: revision ? `SVN r${revision}` : "SVN revision" };
		}
		const short = shortRevision(revision);
		return { label: kind === "push" ? "Push" : "Commit", displayText: short ? `Commit ${short}` : kind === "push" ? "Push event" : "Commit" };
	}

	if (kind === "scheduled") {
		return { label: "Scheduled review", displayText: "Scheduled review" };
	}

	return { label: "Manual review", displayText: "Manual review" };
}

export function buildTemplateTargetContext(options: BuildTemplateTargetOptions): TemplateTarget {
	const kind = options.kind ?? "manual";
	const id = extractTargetId(kind, options.url);
	const { label, displayText } = targetDisplayText(options, kind, id);
	const revision = options.headRevision;
	const variables = {
		revision,
		commit: revision,
		commit_id: revision,
		headSha: options.headRevision,
		head_sha: options.headRevision,
		baseSha: options.baseRevision,
		base_sha: options.baseRevision,
		repo: options.repoRef,
		repo_ref: options.repoRef,
		provider: options.provider,
		trigger: options.triggerName,
		workspace_id: options.workspaceId,
	};
	const templatedUrl = renderUrlTemplate(options.changeUrlTemplate, variables) ??
		renderUrlTemplate(options.revisionUrlTemplate, variables) ??
		renderUrlTemplate(options.commitUrlTemplate, variables);
	const derivedUrl = kind === "commit" || kind === "push" ? deriveCommitUrl(options, revision) : undefined;
	const url = templatedUrl ?? (isSafeHttpUrl(options.url) ? options.url : undefined) ?? derivedUrl;
	const targetMarkdownLink = markdownLink(displayText, url);

	return {
		kind,
		label,
		...(id ? { id } : {}),
		...(url ? { url } : {}),
		...(options.baseRevision ? { baseRevision: options.baseRevision } : {}),
		...(options.headRevision ? { headRevision: options.headRevision } : {}),
		displayText,
		...(targetMarkdownLink ? { markdownLink: targetMarkdownLink } : {}),
	};
}

function repositoryWebBase(baseUrl: string | undefined, provider: string | undefined): string | undefined {
	const parsed = baseUrl && /^https?:\/\//iu.test(baseUrl) ? URL.parse(baseUrl) : null;
	if (!parsed) return undefined;
	const { origin, hostname, pathname } = parsed;
	const path = pathname.replace(/\/+$/u, "");
	if (provider === "github") {
		return hostname === "api.github.com" ? "https://github.com" : `${origin}${path.replace(/\/api\/v3$/iu, "")}`;
	}
	return `${origin}${path}`;
}

function deriveRepoUrlFromEventUrl(eventUrl: string | undefined, repoRef: string): string | undefined {
	if (!isSafeHttpUrl(eventUrl)) {
		return undefined;
	}

	try {
		const parsed = new URL(eventUrl);
		const normalizedRef = repoRef.replace(/^\/+|\/+$/gu, "");
		const encodedRef = encodeRepoRef(normalizedRef);
		for (const candidate of new Set([encodedRef, normalizedRef])) {
			if (!candidate) continue;
			const needle = `/${candidate}`;
			let searchFrom = 0;
			while (searchFrom < parsed.pathname.length) {
				const idx = parsed.pathname.indexOf(needle, searchFrom);
				if (idx < 0) break;
				const end = idx + needle.length;
				if (end === parsed.pathname.length || parsed.pathname[end] === "/") {
					return `${parsed.origin}${parsed.pathname.slice(0, end)}`;
				}
				searchFrom = idx + 1;
			}
		}
	} catch {
		return undefined;
	}

	return undefined;
}

export function buildTemplateRepoContext(options: BuildTemplateRepoOptions): TemplateRepo | undefined {
	let fullName = options.repoRef?.trim();
	if (!fullName) {
		return undefined;
	}

	let url: string | undefined;
	const urlLike = /^[a-z][a-z\d+.-]*:\/\//iu.test(fullName);
	const explicitUrl = urlLike ? URL.parse(fullName) : null;
	if (urlLike && !explicitUrl) return undefined;
	if (explicitUrl) {
		explicitUrl.username = "";
		explicitUrl.password = "";
		explicitUrl.search = "";
		explicitUrl.hash = "";
		fullName = explicitUrl.href;
		if (isSafeHttpUrl(fullName)) url = fullName;
	} else if (
		options.provider === "github" ||
		options.provider === "gitea" ||
		options.provider === "forgejo" ||
		options.provider === "gitlab"
	) {
		const encodedRef = encodeRepoRef(fullName);
		if (encodedRef) {
			const webBase = repositoryWebBase(options.baseUrl, options.provider);
			if (webBase) {
				url = `${webBase}/${encodedRef}`;
			} else {
				url = deriveRepoUrlFromEventUrl(options.eventUrl, fullName) ??
					(options.provider === "github"
						? `https://github.com/${encodedRef}`
						: options.provider === "gitlab"
							? `https://gitlab.com/${encodedRef}`
							: undefined);
			}
		}
	}

	const name = (explicitUrl?.pathname ?? fullName).split("/").filter(Boolean).at(-1) ?? explicitUrl?.hostname;
	const repoMarkdownLink = markdownLink(fullName, url);
	return {
		fullName,
		...(name ? { name } : {}),
		...(url ? { url } : {}),
		...(repoMarkdownLink ? { markdownLink: repoMarkdownLink } : {}),
	};
}

// ---- Built-in template strings (fallback when .hbs files are not found) ----

const BUILTIN_SUMMARY_TEMPLATE = `## AI Code Review Summary

{{#if summaryTitle}}
### {{summaryTitle}}
{{/if}}

{{#if target.markdownLink}}
**Target**: {{{target.markdownLink}}}
{{else}}
{{#if target.displayText}}
**Target**: {{target.displayText}}
{{else}}
{{#if event.url}}
**Target**: [{{#if event.title}}{{event.title}}{{else}}Review target{{/if}}]({{event.url}})
{{/if}}
{{/if}}
{{/if}}
{{#if event.author}}
**Author**: @{{event.author}}{{#if event.displayName}} ({{event.displayName}}){{/if}}{{#if event.email}} <{{event.email}}>{{/if}}
{{else}}
{{#if event.displayName}}
**Author**: {{event.displayName}}{{#if event.email}} <{{event.email}}>{{/if}}
{{/if}}
{{/if}}
{{#if vcs.branch}}
**Branch**: {{vcs.branch}}
{{/if}}
{{#if vcs.sourcePath}}
**Source**: {{vcs.sourcePath}}
{{/if}}
{{#if specialistAgents}}
**Assigned specialist agents**: {{specialistAgents}}
{{#if specialistStatus}}
**Specialist progress**: {{specialistStatus}}
{{/if}}
{{/if}}
{{#if vcs.workspace}}
**Workspace**: {{vcs.workspace}}
{{/if}}
{{#if atMentions}}
**Reviewers**: {{atMentions}}
{{/if}}

---

{{#if summary}}
{{{summary}}}
{{else}}
No summary provided.
{{/if}}

{{#if problems}}
### Problems ({{problems.length}})

| # | Severity | Category | Location | Message |
|---|----------|----------|----------|---------|
{{#each problems}}
| {{@index}} | {{severity}} | {{category}} | \`{{location}}\` | {{message}} |
{{/each}}

{{#each problems}}
{{#if codeFence}}
#### Code reference: \`{{location}}\`

{{{codeFence}}}
{{/if}}
{{/each}}
{{/if}}

---
*Powered by AICodeReviewer*{{#if run.id}} | Run: {{run.id}}{{/if}}
`;

const BUILTIN_PROBLEM_TEMPLATE = `**{{problem.severity}} · {{problem.category}}**
{{#if specialistAgents}}
**Assigned specialist agents**: {{specialistAgents}}
{{#if specialistStatus}}
**Specialist progress**: {{specialistStatus}}
{{/if}}
{{/if}}

{{problem.message}}

Location: \`{{problem.location}}\`
{{#if problem.codeFence}}

**Referenced code (\`{{problem.location}}\`):**

{{{problem.codeFence}}}
{{/if}}
{{#if problem.suggestion}}

**Suggested fix:**

{{problem.suggestion}}
{{/if}}
{{#if problem.fingerprint}}

<!-- aicr:fingerprint={{problem.fingerprint}} -->
{{/if}}
`;

const BUILTIN_GITEA_ISSUE_SUMMARY_TEMPLATE = `## AI Code Review Report

{{#if summaryTitle}}
### {{summaryTitle}}
{{/if}}

{{#if target.markdownLink}}
**Reviewed**: {{{target.markdownLink}}}
{{else}}
{{#if target.displayText}}
**Reviewed**: {{target.displayText}}
{{else}}
{{#if event.url}}
**Reviewed**: [{{#if event.title}}{{event.title}}{{else}}Review target{{/if}}]({{event.url}})
{{/if}}
{{/if}}
{{/if}}
{{#if event.author}}
**Author**: @{{event.author}}{{#if event.displayName}} ({{event.displayName}}){{/if}}{{#if event.email}} <{{event.email}}>{{/if}}
{{else}}
{{#if event.displayName}}
**Author**: {{event.displayName}}{{#if event.email}} <{{event.email}}>{{/if}}
{{/if}}
{{/if}}
{{#if vcs.branch}}
**Branch**: {{vcs.branch}}
{{/if}}
{{#if vcs.sourcePath}}
**Source**: {{vcs.sourcePath}}
{{/if}}
{{#if specialistAgents}}
**Assigned specialist agents**: {{specialistAgents}}
{{#if specialistStatus}}
**Specialist progress**: {{specialistStatus}}
{{/if}}
{{/if}}
{{#if vcs.workspace}}
**Workspace**: {{vcs.workspace}}
{{/if}}

---

{{#if summary}}
{{{summary}}}
{{else}}
No summary provided.
{{/if}}

{{#if problems}}
### All Problems ({{problems.length}})

{{#each problems}}
#### {{@index}}. [{{severity}}] {{category}} — \`{{location}}\`

{{message}}
{{#if codeFence}}

**Referenced code:**

{{{codeFence}}}
{{/if}}
{{#if suggestion}}

> **Suggested fix**: {{suggestion}}
{{/if}}

{{/each}}
{{/if}}

---
*Generated by AICodeReviewer*{{#if run.id}} | Run: {{run.id}}{{/if}}
`;

const BUILTIN_FEISHU_SUMMARY_TEMPLATE = `{{#if summaryTitle}}## {{summaryTitle}}{{else}}{{#if target.displayText}}## {{target.displayText}}{{else}}{{#if event.title}}## {{event.title}}{{else}}## AI Code Review{{/if}}{{/if}}{{/if}}

## Review target
{{#if repo.markdownLink}}
- Repository: {{{repo.markdownLink}}}
{{else}}
{{#if repo.url}}
- Repository: [{{#if repo.fullName}}{{repo.fullName}}{{else}}{{repo.url}}{{/if}}]({{repo.url}})
{{else}}
{{#if repo.fullName}}
- Repository: \`{{repo.fullName}}\`
{{else}}
{{#if repo.name}}
- Repository: \`{{repo.name}}\`
{{/if}}
{{/if}}
{{/if}}
{{/if}}
{{#if target.markdownLink}}
- Target: {{{target.markdownLink}}}
{{else}}
{{#if target.displayText}}
- Target: {{target.displayText}}
{{else}}
{{#if event.url}}
- Target: [Review target]({{event.url}})
{{/if}}
{{/if}}
{{/if}}
{{#if event.author}}
- Author: @{{event.author}}{{#if event.displayName}} ({{event.displayName}}){{/if}}{{#if event.email}} &lt;{{event.email}}&gt;{{/if}}
{{else}}
{{#if event.displayName}}
- Author: {{event.displayName}}{{#if event.email}} &lt;{{event.email}}&gt;{{/if}}
{{/if}}
{{/if}}
{{#if vcs.branch}}
- Branch: \`{{vcs.branch}}\`
{{/if}}
{{#if vcs.sourcePath}}
- Source: \`{{vcs.sourcePath}}\`
{{/if}}
{{#if specialistAgents}}
- Assigned specialist agents: {{specialistAgents}}
{{#if specialistStatus}}
- Specialist progress: {{specialistStatus}}
{{/if}}
{{/if}}
{{#if vcs.workspace}}
- Workspace: \`{{vcs.workspace}}\`
{{/if}}

## Summary
{{#if summary~}}
{{{summary}}}
{{~else}}
{{#if problems~}}
Review completed: {{problems.length}} issue(s) found.{{#each problems}} [{{severity}}]{{/each}}
{{~else}}
No summary provided.
{{~/if}}
{{/if}}
`;

const BUILTIN_WECOM_SUMMARY_TEMPLATE = `{{#if summaryTitle}}## {{summaryTitle}}{{else}}{{#if target.displayText}}## {{target.displayText}}{{else}}{{#if event.title}}## {{event.title}}{{else}}## AI Code Review{{/if}}{{/if}}{{/if}}

## Review target
{{#if repo.markdownLink}}
- Repository: {{{repo.markdownLink}}}
{{else}}
{{#if repo.url}}
- Repository: [{{#if repo.fullName}}{{repo.fullName}}{{else}}{{repo.url}}{{/if}}]({{repo.url}})
{{else}}
{{#if repo.fullName}}
- Repository: \`{{repo.fullName}}\`
{{else}}
{{#if repo.name}}
- Repository: \`{{repo.name}}\`
{{/if}}
{{/if}}
{{/if}}
{{/if}}
{{#if target.url}}
- Target: [{{target.displayText}}]({{target.url}})
{{else}}
{{#if target.displayText}}
- Target: {{target.displayText}}
{{else}}
{{#if event.url}}
- Target: [Review target]({{event.url}})
{{/if}}
{{/if}}
{{/if}}
{{#if event.author}}
- Author: @{{event.author}}{{#if event.displayName}} ({{event.displayName}}){{/if}}{{#if event.email}} <{{event.email}}>{{/if}}
{{else}}
{{#if event.displayName}}
- Author: {{event.displayName}}{{#if event.email}} <{{event.email}}>{{/if}}
{{/if}}
{{/if}}
{{#if vcs.branch}}
- Branch: \`{{vcs.branch}}\`
{{/if}}
{{#if vcs.sourcePath}}
- Source: \`{{vcs.sourcePath}}\`
{{/if}}
{{#if specialistAgents}}
- Assigned specialist agents: {{specialistAgents}}
{{#if specialistStatus}}
- Specialist progress: {{specialistStatus}}
{{/if}}
{{/if}}
{{#if vcs.workspace}}
- Workspace: \`{{vcs.workspace}}\`
{{/if}}

## Summary
{{#if summary~}}
{{{summary}}}
{{~else}}
{{#if problems~}}
Review completed: {{problems.length}} issue(s) found.{{#each problems}} [{{severity}}]{{/each}}
{{~else}}
No summary provided.
{{~/if}}
{{/if}}
`;

const builtinTemplates: Readonly<Record<string, Record<TemplateKind, string>>> = {
  slack_app: { summary: BUILTIN_WECOM_SUMMARY_TEMPLATE, problem: BUILTIN_PROBLEM_TEMPLATE },
  discord_bot: { summary: BUILTIN_WECOM_SUMMARY_TEMPLATE, problem: BUILTIN_PROBLEM_TEMPLATE },
  telegram_bot: { summary: BUILTIN_WECOM_SUMMARY_TEMPLATE, problem: BUILTIN_PROBLEM_TEMPLATE },
	gitea_pr_review: {
		summary: BUILTIN_SUMMARY_TEMPLATE,
		problem: BUILTIN_PROBLEM_TEMPLATE,
	},
	gitea_issue: {
		summary: BUILTIN_GITEA_ISSUE_SUMMARY_TEMPLATE,
		problem: BUILTIN_PROBLEM_TEMPLATE,
	},
	gitea_problem_issue: {
		summary: BUILTIN_GITEA_ISSUE_SUMMARY_TEMPLATE,
		problem: BUILTIN_PROBLEM_TEMPLATE,
	},
	github_pr_review: {
		summary: BUILTIN_SUMMARY_TEMPLATE,
		problem: BUILTIN_PROBLEM_TEMPLATE,
	},
	gitlab_mr_review: {
		summary: BUILTIN_SUMMARY_TEMPLATE,
		problem: BUILTIN_PROBLEM_TEMPLATE,
	},
	feishu_bot: {
		summary: BUILTIN_FEISHU_SUMMARY_TEMPLATE,
		problem: BUILTIN_PROBLEM_TEMPLATE,
	},
	feishu_app: {
		summary: BUILTIN_FEISHU_SUMMARY_TEMPLATE,
		problem: BUILTIN_PROBLEM_TEMPLATE,
	},
	wecom_bot: {
		summary: BUILTIN_WECOM_SUMMARY_TEMPLATE,
		problem: BUILTIN_PROBLEM_TEMPLATE,
	},
	wecom_app: {
		summary: BUILTIN_WECOM_SUMMARY_TEMPLATE,
		problem: BUILTIN_PROBLEM_TEMPLATE,
	},
};

// ---- File-based builtin template name mapping ----

const BUILTIN_TEMPLATE_FILE_NAMES: Readonly<Record<string, Record<TemplateKind, string>>> = {
  slack_app: { summary: "wecom-summary.hbs", problem: "problem.hbs" },
  discord_bot: { summary: "wecom-summary.hbs", problem: "problem.hbs" },
  telegram_bot: { summary: "wecom-summary.hbs", problem: "problem.hbs" },
	gitea_pr_review: { summary: "summary.hbs", problem: "problem.hbs" },
	gitea_issue: { summary: "gitea-issue-summary.hbs", problem: "problem.hbs" },
	gitea_problem_issue: { summary: "gitea-issue-summary.hbs", problem: "problem.hbs" },
	github_pr_review: { summary: "summary.hbs", problem: "problem.hbs" },
	gitlab_mr_review: { summary: "summary.hbs", problem: "problem.hbs" },
	feishu_bot: { summary: "feishu-summary.hbs", problem: "problem.hbs" },
	feishu_app: { summary: "feishu-summary.hbs", problem: "problem.hbs" },
	wecom_bot: { summary: "wecom-summary.hbs", problem: "problem.hbs" },
	wecom_app: { summary: "wecom-summary.hbs", problem: "problem.hbs" },
};

const compiledCache = new Map<string, Handlebars.TemplateDelegate<TemplateContext>>();

function compileTemplate(source: string, cacheKey: string): Handlebars.TemplateDelegate<TemplateContext> {
	const cached = compiledCache.get(cacheKey);
	if (cached) {
		return cached;
	}

	const compiled = Handlebars.compile<TemplateContext>(source, { noEscape: true });
	compiledCache.set(cacheKey, compiled);
	return compiled;
}

export function getBuiltinTemplate(channelKind: string, kind: TemplateKind): string {
	const channelTemplates = builtinTemplates[channelKind];
	if (channelTemplates) {
		return channelTemplates[kind];
	}

	return builtinTemplates["gitea_pr_review"]![kind];
}

export interface BuiltinTemplateAsset {
	readonly channelKind: string;
	readonly kind: TemplateKind;
	readonly document: string;
}

/**
 * Read-only built-in template documents for the management UI. Built-ins are
 * never stored in the config database; the UI offers them as copy sources.
 */
export function listBuiltinTemplates(builtinTemplatesBaseDir?: string): readonly BuiltinTemplateAsset[] {
	return Object.entries(builtinTemplates).flatMap(([channelKind, kinds]) =>
		(["problem", "summary"] as const).map((kind) => ({ channelKind, kind,
			document: resolveBuiltinFileTemplate({ channelKind, ...(builtinTemplatesBaseDir ? { builtinTemplatesBaseDir } : {}) }, kind)?.source ?? kinds[kind],
		})),
	);
}

export function clearTemplateCache(): void {
	compiledCache.clear();
}

export function renderTemplate(
	source: string,
	context: TemplateContext,
	cacheKey?: string,
): string {
	const key = cacheKey ?? source;
	const compiled = compileTemplate(source, key);
	return compiled(context);
}

export function renderBuiltinTemplate(
	channelKind: string,
	kind: TemplateKind,
	context: TemplateContext,
): string {
	const source = getBuiltinTemplate(channelKind, kind);
	return renderTemplate(source, context, `builtin:${channelKind}:${kind}`);
}

export function toTemplateProblem(problem: {
	readonly file: string;
	readonly line: number;
	readonly endLine?: number;
	readonly severity: string;
	readonly category: string;
	readonly message: string;
	readonly suggestion?: string;
	readonly codeSnippet?: string;
	readonly codeLanguage?: string;
	readonly fingerprint?: string;
}): TemplateProblem {
	const codeSnippet = problem.codeSnippet?.replace(/\s+$/u, "");
	const codeLanguage = codeSnippet ? normalizeCodeFenceLanguage(problem.codeLanguage) : undefined;
	return {
		file: problem.file,
		line: problem.line,
		...(problem.endLine !== undefined ? { endLine: problem.endLine } : {}),
		severity: problem.severity.toUpperCase(),
		category: problem.category,
		message: problem.message,
		...(problem.suggestion ? { suggestion: problem.suggestion } : {}),
		...(codeSnippet ? { codeSnippet } : {}),
		...(codeLanguage ? { codeLanguage } : {}),
		...(codeSnippet ? { codeFence: renderMarkdownCodeFence(codeSnippet, codeLanguage) } : {}),
		...(problem.fingerprint ? { fingerprint: problem.fingerprint } : {}),
		location: problem.endLine
			? `${problem.file}:${problem.line}-${problem.endLine}`
			: `${problem.file}:${problem.line}`,
	};
}

// ---- Template resolver with file-based builtin support ----

export interface TemplateResolverOptions {
	readonly channelKind: string;
	readonly channelName?: string;
	readonly workspaceTemplatesDir?: string;
	readonly fallbackWorkspaceTemplatesDirs?: readonly string[];
	readonly builtinTemplatesBaseDir?: string;
	/**
	 * Named template lookup (channel `templates.<kind>` → `outputs.templates`
	 * document). Explicit channel references win over workspace-directory
	 * discovery and built-in templates; frontmatter is stripped before render.
	 */
	readonly namedTemplateSource?: (kind: TemplateKind) => string | undefined;
}

export interface TemplateResolver {
	readonly resolveTemplate: (kind: TemplateKind) => string;
	readonly render: (kind: TemplateKind, context: TemplateContext) => string;
}

interface ResolvedTemplateSource {
	readonly source: string;
	readonly cacheKey: string;
}

function isMissingFileError(error: unknown): boolean {
	return typeof error === "object" &&
		error !== null &&
		"code" in error &&
		((error as { readonly code?: unknown }).code === "ENOENT" ||
			(error as { readonly code?: unknown }).code === "ENOTDIR");
}

function workspaceTemplateCandidates(options: TemplateResolverOptions, kind: TemplateKind): string[] {
	const candidates: string[] = [];
	if (options.channelName) {
		candidates.push(`${options.channelName}.${kind}.md.hbs`, `${options.channelName}.${kind}.hbs`);
	}

	candidates.push(
		`${options.channelKind}.${kind}.md.hbs`,
		`${options.channelKind}.${kind}.hbs`,
		...(options.channelKind === "feishu_app" ? [`feishu_bot.${kind}.md.hbs`, `feishu_bot.${kind}.hbs`] : []),
		...(options.channelKind === "wecom_app" ? [`wecom_bot.${kind}.md.hbs`, `wecom_bot.${kind}.hbs`] : []),
		`${kind}.md.hbs`,
		`${kind}.hbs`,
	);

	return candidates;
}

function resolveFileTemplate(dir: string, candidates: readonly string[], cachePrefix: string): ResolvedTemplateSource | undefined {
	for (const candidate of candidates) {
		const templatePath = join(dir, candidate);
		try {
			const st = statSync(templatePath);
			if (!st.isFile()) {
				continue;
			}

			return {
				source: readFileSync(templatePath, "utf8"),
				cacheKey: `${cachePrefix}:${templatePath}:${st.mtimeMs}`,
			};
		} catch (error) {
			if (isMissingFileError(error)) {
				continue;
			}

			throw error;
		}
	}

	return undefined;
}

function resolveBuiltinFileTemplate(options: TemplateResolverOptions, kind: TemplateKind): ResolvedTemplateSource | undefined {
	if (!options.builtinTemplatesBaseDir) {
		return undefined;
	}

	const fileNames = BUILTIN_TEMPLATE_FILE_NAMES[options.channelKind];
	if (!fileNames) {
		return undefined;
	}

	const fileName = fileNames[kind];
	if (!fileName) {
		return undefined;
	}

	return resolveFileTemplate(options.builtinTemplatesBaseDir, [fileName], "builtin-file");
}

function resolveWorkspaceTemplate(
	options: TemplateResolverOptions,
	kind: TemplateKind,
): ResolvedTemplateSource | undefined {
	for (const directory of [options.workspaceTemplatesDir, ...(options.fallbackWorkspaceTemplatesDirs ?? [])]) {
		if (!directory) continue;
		const result = resolveFileTemplate(directory, workspaceTemplateCandidates(options, kind), "workspace");
		if (result) return result;
	}
	return undefined;
}

function resolveTemplateSource(options: TemplateResolverOptions, kind: TemplateKind): ResolvedTemplateSource {
	const named = options.namedTemplateSource?.(kind);
	if (named !== undefined) {
		const digest = createHash("sha256").update(named).digest("hex").slice(0, 16);
		return { source: named, cacheKey: `named:${options.channelKind}:${options.channelName ?? ""}:${kind}:${digest}` };
	}

	const workspaceTemplate = resolveWorkspaceTemplate(options, kind);
	if (workspaceTemplate) {
		return workspaceTemplate;
	}

	const builtinFileTemplate = resolveBuiltinFileTemplate(options, kind);
	if (builtinFileTemplate) {
		return builtinFileTemplate;
	}

	return {
		source: getBuiltinTemplate(options.channelKind, kind),
		cacheKey: `builtin:${options.channelKind}:${kind}`,
	};
}

export function createTemplateResolver(options: TemplateResolverOptions): TemplateResolver {
	return {
		resolveTemplate(kind: TemplateKind): string {
			return markdownDocumentBody(resolveTemplateSource(options, kind).source);
		},

		render(kind: TemplateKind, context: TemplateContext): string {
			const resolved = resolveTemplateSource(options, kind);
			// Stored documents may carry frontmatter display metadata; only the
			// body is handlebars source (workspace/builtin files included).
			return renderTemplate(markdownDocumentBody(resolved.source), context, resolved.cacheKey);
		},
	};
}

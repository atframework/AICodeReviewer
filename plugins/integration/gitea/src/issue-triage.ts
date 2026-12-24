import type { Call } from "@aicr/plugin-sdk";
import type { ModelProvider } from "@aicr/plugin-sdk/contracts/model";

export interface IssueRepository {
  readonly owner: string;
  readonly repo: string;
}

export interface IssueComment {
  readonly author: string;
  readonly body: string;
  readonly createdAt: string;
}

export interface IssueDetails {
  readonly number: number;
  readonly title: string;
  readonly body: string;
  readonly state: string;
  readonly labels: readonly string[];
  readonly author: string;
  readonly url: string;
  readonly createdAt: string;
  readonly comments: readonly IssueComment[];
  readonly isPullRequest: boolean;
  readonly repository?: IssueRepository;
}

export interface TriageDecision {
  readonly action: "keep_open" | "close";
  readonly reason: string;
  readonly category:
    | "valid"
    | "duplicate"
    | "spam"
    | "invalid"
    | "resolved"
    | "out_of_scope"
    | "needs_info"
    | "stale";
}

export interface TriageResult {
  readonly decision: TriageDecision;
  readonly issueNumber: number;
  readonly closed: boolean;
  readonly commentPosted: boolean;
  readonly closeSkippedReason?: "action_not_allowed" | "category_not_allowed" | "dry_run" | "missing_repository";
  readonly llmResponse: string;
}

class NonRetryableTriageSideEffectError extends Error {
  readonly retryable = false;
  constructor(message: string, cause: unknown) {
    super(message, { cause });
    this.name = "NonRetryableTriageSideEffectError";
  }
}

export interface GiteaApiClientOptions {
  readonly baseUrl: string;
  readonly token?: string;
  readonly fetchImpl?: typeof fetch;
}

/**
 * Gitea/Forgejo REST client & Issue Triage engine
 * (migrated from legacy `packages/server/src/issue-triage.ts` into `@aicr/plugin-integration-gitea`).
 */
export class GiteaApiClient {
  private readonly baseUrl: string;
  private readonly token: string | undefined;
  private readonly fetchImpl: typeof fetch;

  constructor(options: GiteaApiClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/u, "");
    this.token = options.token;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
  }

  private async request(method: string, path: string, body?: unknown): Promise<unknown> {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (this.token) headers.authorization = `token ${this.token}`;
    const idempotent = method.toUpperCase() !== "POST";
    const maxAttempts = idempotent ? 3 : 1;
    let lastErr: unknown;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        const resp = await this.fetchImpl(`${this.baseUrl}${path}`, {
          method,
          headers,
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        });
        if (!resp.ok) {
          const text = await resp.text();
          const err = new Error(`Gitea API ${method} ${path} returned ${resp.status}: ${text}`);
          (err as Error & { status?: number }).status = resp.status;
          if (resp.status >= 400 && resp.status < 500 && resp.status !== 408 && resp.status !== 429) throw err;
          throw err;
        }
        return await resp.json();
      } catch (err) {
        lastErr = err;
        const status = (err as { readonly status?: number } | undefined)?.status;
        if (!idempotent || (status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 429)) {
          throw err;
        }
      }
    }
    throw lastErr;
  }

  async getIssue(owner: string, repo: string, number: number): Promise<IssueDetails> {
    const raw = (await this.request("GET", `/api/v1/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${number}`)) as Record<string, unknown>;
    const labels = Array.isArray(raw.labels) ? (raw.labels as readonly Record<string, unknown>[]).map((l) => String(l.name ?? "")) : [];
    const author = String((raw.user as Record<string, unknown> | undefined)?.login ?? "");
    const comments: IssueComment[] = [];
    if (typeof raw.comments === "number" && raw.comments > 0) {
      const rawComments = (await this.request("GET", `/api/v1/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${number}/comments`)) as Record<string, unknown>[];
      for (const c of rawComments) {
        comments.push({
          author: String((c.user as Record<string, unknown> | undefined)?.login ?? ""),
          body: String(c.body ?? ""),
          createdAt: String(c.created_at ?? ""),
        });
      }
    }
    return {
      number,
      title: String(raw.title ?? ""),
      body: String(raw.body ?? ""),
      state: String(raw.state ?? ""),
      labels,
      author,
      url: String(raw.html_url ?? ""),
      createdAt: String(raw.created_at ?? ""),
      comments,
      isPullRequest: Boolean(raw.pull_request),
      repository: { owner, repo },
    };
  }

  async closeIssue(owner: string, repo: string, number: number): Promise<unknown> {
    return this.request("PATCH", `/api/v1/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${number}`, { state: "closed" });
  }

  async closePullRequest(owner: string, repo: string, number: number): Promise<unknown> {
    return this.request("PATCH", `/api/v1/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${number}`, { state: "closed" });
  }

  async postIssueComment(owner: string, repo: string, number: number, body: string): Promise<unknown> {
    return this.request("POST", `/api/v1/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${number}/comments`, { body });
  }
}

export function parseIssueRepositoryFromUrl(url: string): IssueRepository | undefined {
  let path: string;
  try {
    path = new URL(url).pathname;
  } catch {
    return undefined;
  }
  const parts = path.split("/").filter(Boolean);
  const apiIdx = parts.findIndex((p, i) => p === "repos" && parts[i - 1] === "v1" && parts[i - 2] === "api");
  if (apiIdx !== -1 && parts[apiIdx + 1] && parts[apiIdx + 2]) {
    return { owner: decodeURIComponent(parts[apiIdx + 1]!), repo: decodeURIComponent(parts[apiIdx + 2]!) };
  }
  const marker = parts.findIndex((p) => p === "issues" || p === "pulls");
  if (marker >= 2) {
    return { owner: decodeURIComponent(parts[marker - 2]!), repo: decodeURIComponent(parts[marker - 1]!) };
  }
  return undefined;
}

export function parseTriageDecision(llmResponse: string): TriageDecision {
  const match = llmResponse.trim().match(/\{[\s\S]*\}/u);
  if (!match) return { action: "keep_open", reason: "Failed to parse LLM response", category: "valid" };
  try {
    const parsed = JSON.parse(match[0]!) as Record<string, unknown>;
    const validCategories = new Set(["valid", "duplicate", "spam", "invalid", "resolved", "out_of_scope", "needs_info", "stale"]);
    return {
      action: parsed.action === "close" ? "close" : "keep_open",
      reason: String(parsed.reason ?? "No reason provided"),
      category: (validCategories.has(String(parsed.category)) ? String(parsed.category) : "valid") as TriageDecision["category"],
    };
  } catch {
    return { action: "keep_open", reason: "Invalid JSON triage response", category: "valid" };
  }
}

export interface IssueTriageOptions {
  readonly modelProvider: ModelProvider;
  readonly modelRef: string;
  readonly giteaClient: GiteaApiClient;
  readonly actions?: readonly "close"[];
  readonly categoriesClose?: readonly TriageDecision["category"][];
  readonly dryRun?: boolean;
  readonly systemPrompt?: string;
}

const DEFAULT_CLOSE_CATEGORIES: readonly TriageDecision["category"][] = ["spam", "invalid"];
const DEFAULT_TRIAGE_PROMPT = "Evaluate the Gitea/Forgejo issue and respond with JSON: {\"action\":\"keep_open|close\",\"category\":\"valid|duplicate|spam|invalid|resolved|out_of_scope|needs_info|stale\",\"reason\":\"...\"}.";

export async function triageIssue(issue: IssueDetails, options: IssueTriageOptions, call: Call): Promise<TriageResult> {
  const userPrompt = `## ${issue.isPullRequest ? "Pull Request" : "Issue"} #${issue.number}: ${issue.title}\n\nAuthor: ${issue.author}\n\n${issue.body}`;
  const reply = await options.modelProvider.complete(
    {
      purpose: "gitea_issue_triage",
      modelRef: options.modelRef,
      messages: [
        { role: "system", content: options.systemPrompt ?? DEFAULT_TRIAGE_PROMPT },
        { role: "user", content: userPrompt },
      ],
      limits: { maxTokens: 512, currency: "USD" },
    },
    call,
  );
  const decision = parseTriageDecision(reply.content);
  let closed = false;
  let commentPosted = false;
  let closeSkippedReason: TriageResult["closeSkippedReason"] | undefined;
  if (decision.action === "close") {
    if (!(options.actions ?? ["close"]).includes("close")) closeSkippedReason = "action_not_allowed";
    else if (!(options.categoriesClose ?? DEFAULT_CLOSE_CATEGORIES).includes(decision.category)) closeSkippedReason = "category_not_allowed";
    else if (options.dryRun) closeSkippedReason = "dry_run";
  }

  if (decision.action === "close" && !closeSkippedReason) {
    const repo = issue.repository ?? parseIssueRepositoryFromUrl(issue.url);
    if (!repo) {
      closeSkippedReason = "missing_repository";
    } else {
      try {
        await options.giteaClient.postIssueComment(repo.owner, repo.repo, issue.number, `Auto-triage (${decision.category}): ${decision.reason}`);
        commentPosted = true;
      } catch (err) {
        throw new NonRetryableTriageSideEffectError("Failed to post triage comment", err);
      }
      try {
        if (issue.isPullRequest) await options.giteaClient.closePullRequest(repo.owner, repo.repo, issue.number);
        else await options.giteaClient.closeIssue(repo.owner, repo.repo, issue.number);
        closed = true;
      } catch (err) {
        throw new NonRetryableTriageSideEffectError("Failed to close issue/PR", err);
      }
    }
  }

  return {
    decision,
    issueNumber: issue.number,
    closed,
    commentPosted,
    ...(closeSkippedReason ? { closeSkippedReason } : {}),
    llmResponse: reply.content,
  };
}

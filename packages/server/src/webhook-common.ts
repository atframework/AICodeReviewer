import { createHmac, timingSafeEqual } from "node:crypto";

import {
  ConfigError,
  createReviewEvent,
  reviewIntentFields,
  projectEventResolution,
  triggerKindToVcs,
  workspaceAmbiguityError,
  type ReviewActor,
  type ReviewEvent,
  type ReviewProvider,
  type WorkspaceResolution,
  type WorkspaceResolutionEventContext,
  type WorkspaceSourceValues,
} from "@aicr/core";
import { z } from "zod";

import { branchFromGitRef, describeWebhookSource } from "./source-descriptors.js";
import type { ReviewFeedbackBinding } from "./review-feedback.js";
import type { SignedReply } from "./report-replies.js";

export interface VcsWebhookConfig {
  readonly feedback?: ReviewFeedbackBinding;
  readonly receiveReportReply?: (item: SignedReply) => Promise<boolean>;
  readonly routingEnabled?: boolean;
  readonly isWorkspaceEnabled?: (workspaceId: string) => boolean;
  readonly triggerName: string;
  readonly workspaceId: string;
  readonly webhookSecret?: string;
  readonly repoRef?: string;
  readonly repoMappings?: readonly RepositoryWorkspaceMapping[];
  readonly token?: string;
  readonly baseUrl?: string;
  readonly appTokenResolver?: (installationId: number) => Promise<string>;
  readonly evictTokenCache?: (installationId?: number) => void;
  /**
   * Match-rule resolver bound to the validated config (P1b). Present when
   * the trigger participates in `workspaces.instances.*.match` resolution;
   * the receive path calls it after repo/repoMappings checks miss.
   */
  readonly resolveWorkspace?: (
    source: WorkspaceSourceValues,
    event?: WorkspaceResolutionEventContext,
  ) => WorkspaceResolution;
}

export interface RepositoryWorkspaceMapping {
  readonly match: string;
  readonly workspace: string;
}

export const repositorySchema = z
  .object({
    full_name: z.string().min(1),
  })
  .passthrough();

export const actorSchema = z
  .object({
    login: z.string().min(1).optional(),
    username: z.string().min(1).optional(),
    email: z.string().min(1).optional(),
    full_name: z.string().min(1).optional(),
  })
  .passthrough();

export const pullRequestPayloadSchema = z
  .object({
    action: z.string().min(1).optional(),
    repository: repositorySchema,
    sender: actorSchema.optional(),
    pull_request: z
      .object({
        title: z.string().min(1).optional(),
        html_url: z.string().url().optional(),
        user: actorSchema.optional(),
        base: z.object({
          sha: z.string().min(1).optional(),
          ref: z.string().min(1).optional(),
          repo: repositorySchema.nullish(),
        }).passthrough(),
        head: z.object({ sha: z.string().min(1).optional(), repo: repositorySchema.nullish() }).passthrough(),
        labels: z
          .array(
            z.object({ name: z.string().min(1).optional() }).passthrough(),
          )
          .optional(),
      })
      .passthrough(),
  })
  .passthrough();

export const pushPayloadSchema = z
  .object({
    before: z.string().min(1).optional(),
    after: z.string().min(1).optional(),
    compare_url: z.string().url().optional(),
    repository: repositorySchema,
    pusher: actorSchema.optional(),
    commits: z
      .array(
        z
          .object({
            added: z.array(z.string()).optional(),
            modified: z.array(z.string()).optional(),
            removed: z.array(z.string()).optional(),
          })
          .passthrough(),
      )
      .optional(),
    head_commit: z
      .object({
        // Gitea/GitHub push payloads describe the head commit author as
        // `{ name, email, username }`; an unlinked Gitea author has username "".
        // Keep this commit metadata separate from platform actor validation.
        author: z.object({
          name: z.string().nullish(),
          full_name: z.string().nullish(),
          email: z.string().nullish(),
          login: z.string().nullish(),
          username: z.string().nullish(),
        }).passthrough().nullish(),
        added: z.array(z.string()).optional(),
        modified: z.array(z.string()).optional(),
        removed: z.array(z.string()).optional(),
      })
      .passthrough()
      .nullable()
      .optional(),
  })
  .passthrough();

export const issuePayloadSchema = z
  .object({
    action: z.string().min(1).optional(),
    repository: repositorySchema,
    sender: actorSchema.optional(),
    issue: z
      .object({
        number: z.number().int().positive().optional(),
        title: z.string().min(1).optional(),
        body: z.string().optional(),
        html_url: z.string().url().optional(),
        state: z.string().min(1).optional(),
        user: actorSchema.optional(),
        labels: z
          .array(
            z.object({ name: z.string().min(1).optional() }).passthrough(),
          )
          .optional(),
      })
      .passthrough(),
  })
  .passthrough();

export const issueCommentPayloadSchema = z
  .object({
    action: z.string().min(1).optional(),
    repository: repositorySchema,
    sender: actorSchema.optional(),
    issue: z
      .object({
        number: z.number().int().positive(),
        title: z.string().min(1).optional(),
        pull_request: z
          .object({
            url: z.string().url(),
            html_url: z.string().url().optional(),
          })
          .optional(),
        user: actorSchema.optional(),
        labels: z
          .array(
            z.object({ name: z.string().min(1).optional() }).passthrough(),
          )
          .optional(),
      })
      .passthrough()
      .optional(),
    comment: z
      .object({
        body: z.string(),
        user: actorSchema.optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

export type ActorPayload = z.infer<typeof actorSchema>;
export type PullRequestPayload = z.infer<typeof pullRequestPayloadSchema>;
export type PushPayload = z.infer<typeof pushPayloadSchema>;
export type IssuePayload = z.infer<typeof issuePayloadSchema>;

export interface PullRequestDetails {
  readonly body?: string | null;
  readonly head?: { readonly sha?: string; readonly ref?: string; readonly repo?: { readonly full_name?: string } | null };
  readonly base?: { readonly sha?: string; readonly ref?: string; readonly repo?: { readonly full_name?: string } | null };
  readonly title?: string;
  readonly html_url?: string;
  readonly user?: ActorPayload;
  readonly labels?: unknown[];
}

export type PullRequestDetailsFetcher = (
  prApiUrl: string,
  token: string,
) => Promise<PullRequestDetails>;

const REVIEW_COMMAND_RE = /(?:^|\s)\/aicr\s+review(?:\s|$)/iu;
const REVIEW_COMMAND_SHORT_RE = /(?:^|\s)\/review(?:\s|$)/iu;

export function containsReviewCommand(body: string): boolean {
  return REVIEW_COMMAND_RE.test(body) || REVIEW_COMMAND_SHORT_RE.test(body);
}

export function normalizeActor(actor: ActorPayload | undefined): ReviewActor {
  const raw = actor as Record<string, unknown> | undefined;
  return {
    username: actor?.login ?? actor?.username ?? (typeof raw?.name === "string" ? raw.name : undefined),
    email: actor?.email,
    displayName: actor?.full_name,
  };
}

export function extractLabelNames(labels: unknown): string[] {
  if (!Array.isArray(labels)) {
    return [];
  }
  const names: string[] = [];
  for (const label of labels) {
    if (label && typeof label === "object") {
      const name = (label as Record<string, unknown>).name ?? (label as Record<string, unknown>).title;
      if (typeof name === "string" && name.length > 0) {
        names.push(name);
      }
    }
  }
  return names;
}

export function collectPushChangedFiles(parsed: PushPayload): string[] {
  const files = new Set<string>();
  for (const commit of parsed.commits ?? []) {
    for (const file of [...(commit.added ?? []), ...(commit.modified ?? []), ...(commit.removed ?? [])]) {
      files.add(file);
    }
  }

  if (parsed.head_commit) {
    for (const file of [
      ...(parsed.head_commit.added ?? []),
      ...(parsed.head_commit.modified ?? []),
      ...(parsed.head_commit.removed ?? []),
    ]) {
      files.add(file);
    }
  }

  return [...files];
}

function normalizeRepositoryRef(repoRef: string): string {
  return repoRef.trim().replace(/^\/+|\/+$/gu, "").toLowerCase();
}

export function matchesWebhookRepo(config: VcsWebhookConfig, repoRef: string): boolean {
  const normalizedRepo = normalizeRepositoryRef(repoRef);
  if (!normalizedRepo) {
    return false;
  }

  if (config.repoRef) {
    const normalizedConfigRepo = normalizeRepositoryRef(config.repoRef);
    if (normalizedRepo === normalizedConfigRepo) {
      return true;
    }
  }

  return config.repoMappings?.some((mapping) => {
    const normalizedMatch = normalizeRepositoryRef(mapping.match);
    return normalizedRepo === normalizedMatch || normalizedRepo.endsWith(`/${normalizedMatch}`);
  }) ?? false;
}

export interface WorkspaceIdResolutionContext {
  readonly source?: WorkspaceSourceValues | undefined;
  readonly event?: WorkspaceResolutionEventContext | undefined;
}

/**
 * Resolves the workspace definition id for one repository. Legacy precedence
 * is preserved exactly: trigger-level `repos[].match` mappings win, then the
 * bootstrap-bound `workspaceId`. When neither applies and the trigger is
 * match-referenced, `workspaces.instances.*.match` rules decide: a single
 * hit resolves the definition, zero hits throw `repository_not_configured`
 * (never the first workspace), several hits throw `ambiguous_route` (W07).
 */
export function resolveWorkspaceIdForRepo(
  config: VcsWebhookConfig,
  repoRef: string,
  context?: WorkspaceIdResolutionContext,
): string {
  return resolveWorkspaceForRepo(config, repoRef, context).workspaceId;
}

/** The selected binding travels with the event through queueing and replay. */
export function resolveWorkspaceForRepo(
  config: VcsWebhookConfig,
  repoRef: string,
  context?: WorkspaceIdResolutionContext,
): Pick<ReviewEvent, "workspaceId" | "resolution"> {
  const assertEnabled = (id: string): void => {
    if (config.isWorkspaceEnabled?.(id) === false) throw new ConfigError("repository_not_configured", `Workspace "${id}" is disabled or removed.`);
  };
  const normalizedRepo = normalizeRepositoryRef(repoRef);
  const matched = config.repoMappings?.find((mapping) => {
    const normalizedMatch = normalizeRepositoryRef(mapping.match);
    return normalizedRepo === normalizedMatch || normalizedRepo.endsWith(`/${normalizedMatch}`);
  });
  if (matched !== undefined && !config.routingEnabled) {
    assertEnabled(matched.workspace);
    return { workspaceId: matched.workspace, resolution: { kind: "legacy_binding", definitionId: matched.workspace } };
  }

  // An explicit trigger-level repo binding always wins over match rules —
  // the legacy contract routes repoRef-equal events to the bound workspace
  // unconditionally.
  if (!config.routingEnabled && config.repoRef !== undefined && normalizedRepo === normalizeRepositoryRef(config.repoRef)) {
    assertEnabled(config.workspaceId);
    return { workspaceId: config.workspaceId, resolution: { kind: "legacy_binding", definitionId: config.workspaceId } };
  }

  if (config.resolveWorkspace !== undefined && context?.source !== undefined) {
    const resolution = config.resolveWorkspace(context.source, context.event);
    switch (resolution.kind) {
      case "legacy_binding":
      case "match":
        assertEnabled(resolution.definitionId);
        return { workspaceId: resolution.definitionId, resolution: projectEventResolution(resolution) };
      case "ambiguous":
        throw workspaceAmbiguityError(resolution.definitionIds);
      case "no_match":
        throw new ConfigError(
          "repository_not_configured",
          `Repository "${repoRef}" is not matched by any workspace rule for trigger "${config.triggerName}".`,
        );
      case "unbound":
        break;
      case "route_denied":
        // Webhook flows never request an explicit route; a denied result
        // here means the repository is outside every permitted rule.
        throw new ConfigError(
          "repository_not_configured",
          `Repository "${repoRef}" is not permitted on trigger "${config.triggerName}".`,
        );
    }
  }

  assertEnabled(config.workspaceId);
  return { workspaceId: config.workspaceId };
}

export function extractRefBranch(payload: Record<string, unknown>): string | undefined {
  const ref = payload.ref as string | undefined;
  if (!ref) {
    return undefined;
  }

  const prefix = "refs/heads/";
  if (ref.startsWith(prefix)) {
    return ref.slice(prefix.length);
  }

  return ref;
}

export function extractPrBranch(pr: Record<string, unknown>): string | undefined {
  const head = pr.head as Record<string, unknown> | undefined;
  if (!head) {
    return undefined;
  }

  const ref = head.ref as string | undefined;
  if (ref) {
    return ref;
  }

  const label = head.label as string | undefined;
  if (label) {
    return label.split(":").at(-1);
  }

  return undefined;
}

export function extractWebhookRepositoryRef(
  provider: ReviewProvider,
  payload: unknown,
): string | undefined {
  if (!payload || typeof payload !== "object") {
    return undefined;
  }

  const rawPayload = payload as Record<string, unknown>;

  if (provider === "gitea" || provider === "forgejo" || provider === "github") {
    const repository = rawPayload.repository;
    if (repository && typeof repository === "object") {
      const fullName = (repository as Record<string, unknown>).full_name;
      return typeof fullName === "string" && fullName.length > 0 ? fullName : undefined;
    }
    return undefined;
  }

  if (provider === "gitlab") {
    const project = rawPayload.project;
    if (project && typeof project === "object") {
      const pathWithNamespace = (project as Record<string, unknown>).path_with_namespace;
      if (typeof pathWithNamespace === "string" && pathWithNamespace.length > 0) {
        return pathWithNamespace;
      }
    }

    const repository = rawPayload.repository;
    if (repository && typeof repository === "object") {
      const fullName = (repository as Record<string, unknown>).full_name;
      return typeof fullName === "string" && fullName.length > 0 ? fullName : undefined;
    }
  }

  return undefined;
}

export function computeWebhookSignature(payload: string, secret: string): string {
  return createHmac("sha256", secret).update(payload).digest("hex");
}

export function verifyWebhookSignature(
  payload: string,
  secret: string | undefined,
  providedSignature: string | undefined,
): boolean {
  if (!secret) {
    return true;
  }

  if (!providedSignature) {
    return false;
  }

  const normalized = providedSignature.replace(/^sha256=/iu, "").trim();
  const expectedHex = computeWebhookSignature(payload, secret);

  if (!/^[0-9a-f]+$/iu.test(normalized) || normalized.length !== expectedHex.length) {
    return false;
  }

  return timingSafeEqual(Buffer.from(expectedHex, "hex"), Buffer.from(normalized, "hex"));
}

export function createPullRequestReviewEvent(
  provider: ReviewProvider,
  eventName: string,
  parsed: PullRequestPayload,
  config: VcsWebhookConfig,
): ReviewEvent {
  const prLabels = extractLabelNames(parsed.pull_request.labels);
  const targetBranch = parsed.pull_request.base.ref;
  const headBranch = extractPrBranch(parsed.pull_request) ?? null;
  const vcs = triggerKindToVcs(provider) ?? "git";

  return createReviewEvent({
    triggerName: config.triggerName,
    provider,
    ...resolveWorkspaceForRepo(config, parsed.repository.full_name, {
      source: { vcs, repo_ref: parsed.repository.full_name, branch: headBranch, ref: null },
      event: { ...describeWebhookSource(provider, parsed)?.event, base_branch: targetBranch ?? null, head_branch: headBranch },
    }),
    targetKind: "pull_request",
    repoRef: parsed.repository.full_name,
    baseSha: parsed.pull_request.base.sha,
    ...(parsed.pull_request.head.repo?.full_name ? { sourceRepoRef: parsed.pull_request.head.repo.full_name } : {}),
    targetRepoRef: parsed.pull_request.base.repo?.full_name ?? parsed.repository.full_name,
    headSha: parsed.pull_request.head.sha,
    author: normalizeActor(parsed.pull_request.user ?? parsed.sender),
    title: parsed.pull_request.title,
    ...reviewIntentFields(parsed.pull_request.body),
    url: parsed.pull_request.html_url,
    reason: `${provider}:${parsed.action ?? "pull_request"}`,
    rawEventName: eventName,
    ...(prLabels.length > 0 ? { labels: prLabels } : {}),
    branch: extractPrBranch(parsed.pull_request),
    ...(targetBranch ? { targetBranch } : {}),
  });
}

const ZERO_SHA_PATTERN = /^0+$/u;

export function isBranchCreateOrDeletePush(parsed: Pick<PushPayload, "before" | "after">): boolean {
  // Git providers send an all-zero SHA (40 or 64 zeros) for `before` on branch
  // creation and for `after` on branch deletion. Neither has a reviewable
  // commit range (`git diff` rejects a `..<all-zeros>` range with "Invalid
  // revision range"), so these events must be skipped instead of failing the
  // trigger with review_orchestration_failed.
  return (typeof parsed.before === "string" && ZERO_SHA_PATTERN.test(parsed.before))
    || (typeof parsed.after === "string" && ZERO_SHA_PATTERN.test(parsed.after));
}

/**
 * Resolve the review author of a push event. The head-commit author is the
 * identity issue assignment and mentions should target; the pusher is only a
 * delivery actor. Preference order:
 * 1. head-commit author's platform login (`username`/`login` in the payload);
 * 2. head-commit author's email (resolvable later via `email_mappings`), with
 *    the pusher login retained as `fallbackUsername` so flows that used to
 *    assign/mention the pusher keep a last-resort identity;
 * 3. the pusher (legacy behavior for payloads without head-commit metadata).
 * The git display name (`author.name`) is never used as a platform login.
 */
function resolvePushAuthor(parsed: PushPayload): ReviewActor {
  const pusher = normalizeActor(parsed.pusher);
  const rawAuthor = parsed.head_commit?.author;
  if (!rawAuthor) {
    return pusher;
  }

  const displayName = rawAuthor.full_name?.trim() || rawAuthor.name?.trim() || undefined;
  const login = rawAuthor.login?.trim() || rawAuthor.username?.trim() || undefined;
  const email = rawAuthor.email?.trim() || undefined;
  if (login) {
    return {
      username: login,
      email,
      displayName,
    };
  }

  return { email, displayName, fallbackUsername: pusher.username };
}

export function createPushReviewEvent(
  provider: ReviewProvider,
  eventName: string,
  parsed: PushPayload,
  config: VcsWebhookConfig,
): ReviewEvent | null {
  if (isBranchCreateOrDeletePush(parsed)) {
    return null;
  }

  const changedFiles = collectPushChangedFiles(parsed);
  const rawRef = (parsed as Record<string, unknown>).ref;
  const ref = typeof rawRef === "string" && rawRef.length > 0 ? rawRef : null;
  const vcs = triggerKindToVcs(provider) ?? "git";

  return createReviewEvent({
    triggerName: config.triggerName,
    provider,
    ...resolveWorkspaceForRepo(config, parsed.repository.full_name, {
      source: { vcs, repo_ref: parsed.repository.full_name, branch: branchFromGitRef(ref ?? undefined), ref },
      event: describeWebhookSource(provider, parsed)?.event,
    }),
    targetKind: "push",
    repoRef: parsed.repository.full_name,
    baseSha: parsed.before,
    headSha: parsed.after,
    author: resolvePushAuthor(parsed),
    url: parsed.compare_url,
    reason: `${provider}:push`,
    rawEventName: eventName,
    ...(changedFiles.length > 0 ? { changedFiles } : {}),
    branch: extractRefBranch(parsed as Record<string, unknown>),
  });
}

export function createIssueReviewEvent(
  provider: ReviewProvider,
  eventName: string,
  parsed: IssuePayload,
  config: VcsWebhookConfig,
): ReviewEvent {
  const issueNumber = parsed.issue?.number;
  const issueLabels = extractLabelNames(parsed.issue?.labels);
  const vcs = triggerKindToVcs(provider) ?? "git";

  return createReviewEvent({
    triggerName: config.triggerName,
    provider,
    ...resolveWorkspaceForRepo(config, parsed.repository.full_name, {
      source: { vcs, repo_ref: parsed.repository.full_name, branch: null, ref: null },
      event: describeWebhookSource(provider, parsed)?.event,
    }),
    targetKind: "issue",
    repoRef: parsed.repository.full_name,
    author: normalizeActor(parsed.sender ?? parsed.issue?.user),
    title: parsed.issue?.title,
    url: parsed.issue?.html_url,
    reason: `${provider}:${parsed.action ?? "issues"}`,
    rawEventName: eventName,
    ...(issueNumber !== undefined ? { changedFiles: [String(issueNumber)] } : {}),
    ...(issueLabels.length > 0 ? { labels: issueLabels } : {}),
  });
}

export async function translateIssueCommentReviewCommand(
  provider: ReviewProvider,
  eventName: string,
  payload: unknown,
  config: VcsWebhookConfig,
  fetchPullRequestDetails?: PullRequestDetailsFetcher,
): Promise<ReviewEvent | null> {
  const parsed = issueCommentPayloadSchema.parse(payload);
  const commentBody = parsed.comment?.body ?? "";

  if (!containsReviewCommand(commentBody)) {
    return null;
  }

  const prInfo = parsed.issue?.pull_request;
  if (!prInfo) {
    return null;
  }

  let headSha: string | undefined;
  let baseSha: string | undefined;
  let title = parsed.issue?.title;
  let description = parsed.issue?.body;
  let url = prInfo.html_url ?? prInfo.url;
  let author = normalizeActor(parsed.comment?.user ?? parsed.sender);
  let branch: string | undefined;
  let targetBranch: string | undefined;
  let sourceRepoRef: string | undefined;
  let targetRepoRef = parsed.repository.full_name;
  const prLabels = extractLabelNames(parsed.issue?.labels);

  if (config.token && fetchPullRequestDetails) {
    try {
      const prDetails = await fetchPullRequestDetails(prInfo.url, config.token);
      headSha = prDetails.head?.sha;
      baseSha = prDetails.base?.sha;
      title = prDetails.title ?? title;
      if (prDetails.body !== undefined) description = prDetails.body;
      url = prDetails.html_url ?? url;
      if (prDetails.user) {
        author = normalizeActor(prDetails.user);
      }
      branch = prDetails.head?.ref;
      targetBranch = prDetails.base?.ref;
      sourceRepoRef = prDetails.head?.repo?.full_name;
      targetRepoRef = prDetails.base?.repo?.full_name ?? targetRepoRef;
    } catch {
      // Use the already-delivered webhook payload if enrichment fails.
    }
  }

  const vcs = triggerKindToVcs(provider) ?? "git";

  return createReviewEvent({
    triggerName: config.triggerName,
    provider,
    ...resolveWorkspaceForRepo(config, parsed.repository.full_name, {
      source: { vcs, repo_ref: parsed.repository.full_name, branch: branch ?? null, ref: null },
      event: { ...describeWebhookSource(provider, parsed)?.event, base_branch: targetBranch ?? null, head_branch: branch ?? null },
    }),
    targetKind: "pull_request",
    repoRef: parsed.repository.full_name,
    ...(baseSha ? { baseSha } : {}),
    ...(sourceRepoRef ? { sourceRepoRef } : {}),
    targetRepoRef,
    ...(headSha ? { headSha } : {}),
    author,
    ...(title ? { title } : {}),
    ...reviewIntentFields(description),
    ...(url ? { url } : {}),
    reason: `${provider}:comment_review`,
    rawEventName: eventName,
    ...(prLabels.length > 0 ? { labels: prLabels } : {}),
    ...(branch ? { branch } : {}),
    ...(targetBranch ? { targetBranch } : {}),
  });
}

import { randomUUID } from "node:crypto";

import { Hono, type Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { ZodError } from "zod";

import { createAicrMetrics, formatPrometheusMetrics, recordReviewResult } from "./metrics.js";
import { saveRunSnapshot } from "./run-snapshot.js";
import type { AicrMetrics } from "./metrics.js";
import { registerImCallbackRoutes, type ImCallbackRoutesOptions } from "./im/callback-routes.js";
import type { ImAuthorizationDirectory } from "./im/authorization-directory.js";
import type { ImLongConnectionService } from "./im/long-connection-service.js";
import { createObservabilityApi, type ObservabilityApiOptions } from "./observability-api.js";
import { getDashboardClientAsset, getDashboardHtml, getDashboardIconSvg } from "./dashboard/index.js";
import type { ConfigStore } from "@aicr/core";
import type { StoreDb } from "@aicr/store";
import { closeStoreDb, insertReviewRunOnce } from "@aicr/store";

const globalMetrics: AicrMetrics = createAicrMetrics();

import {
  isTransientIoError,
  nextAllowedInstant,
  prepareReviewPrompt,
  vcsKindForProvider,
  type CompiledWeeklySchedule,
  type PreparedReviewPrompt,
  type QueueWorker,
  type ReviewEvent,
  type ReviewQueue,
  type ReviewProvider,

  isConfigError,
  type AppConfig,
  type WorkspaceResolution,
} from "@aicr/core";
import { admissionUnavailableReason, type RuntimeConfigManager } from "./runtime-config.js";
import type { createAgentOrchestrationRuntime } from "./agent-orchestration-runtime.js";
import { createConfigApi, type ConfigApiOptions } from "./config-api.js";
import { createPiCatalogApi } from "./pi-catalog.js";
import { createReviewApi, type ReviewApiOptions } from "./review-api.js";
import type { ReviewDeduplicator } from "./review-deduplicator.js";
import type { LiveRunRegistry } from "./live-runs.js";
import { ReviewCancelledError } from "./live-runs.js";
import type { AutoCommitStore } from "@aicr/core";
import { isContextOverflowError, LlmFallbackExhaustedError } from "@aicr/llm";
import {
  extractWebhookRepositoryRef,
  matchesWebhookRepo,
  translateWebhookToReviewEvent,
  type VcsWebhookConfig,
  verifyWebhookSignature,
} from "./webhook-translator.js";
import { interceptReviewFeedback, type readFindingComparison, type readReviewFeedback, type ReviewFeedbackTarget } from "./review-feedback.js";
import type { FeedbackArchive, backfillReviewFeedback } from "./feedback-backfill.js";
export { verifyReviewCandidates, type VerificationSample } from "./candidate-verification.js";
export { parseFeedbackText, projectReviewFeedback, reviewFeedbackQueue, summarizeReviewFeedback, type ReviewFeedbackBinding, type ReviewFeedbackEvent } from "./review-feedback.js";
export { feedbackPilot } from "./feedback-pilot.js";
import { describeWebhookSource } from "./source-descriptors.js";
import {
  buildP4RoutingEnvelope,
  enrichP4ReviewEvent,
  p4ProfileConsistentWithPayload,
  translateP4TriggerToReviewEvent,
  type P4RoutingEnvelope,
  type P4TriggerConfig,
} from "./p4-webhook.js";
import {
  buildSvnRoutingEnvelope,
  translateSvnTriggerToReviewEvent,
  type SvnRoutingEnvelope,
  type SvnTriggerConfig,
} from "./svn-webhook.js";
import {
  type IssueTriageRuntimeOptions,
  triageIssue,
  type TriageResult,
} from "./issue-triage.js";
import {
  createAuthMiddleware,
  type AuthConfig,
} from "./auth.js";
import {
  runReviewOrchestration,
  summarizeReviewOrchestrationForWebhook,
  type ReviewOutputPublisher,
  type ServerReviewOrchestrationOptions,
} from "./review-orchestrator.js";
import {
  isAutomaticCommitEvent,
  type AutoCommitAcceptor,
} from "./auto-commit-runtime.js";
import {
  drainWebhookEventWrites,
  recordWebhookEvent,
  webhookEventFields,
} from "./webhook-events.js";
import type {
  ReviewDeferralManager,
} from "./deferral-manager.js";

type GenericWebhookProvider = "github" | "gitlab";

/** Provider delivery-id headers used for receipt deduplication. */
function deliveryIdForProvider(c: Context, provider: ReviewProvider): string | undefined {
  switch (provider) {
    case "github":
      return c.req.header("x-github-delivery");
    case "gitlab":
      return c.req.header("x-gitlab-event-uuid");
    case "gitea":
      return c.req.header("x-gitea-delivery");
    case "forgejo":
      return c.req.header("x-forgejo-delivery") ?? c.req.header("x-gitea-delivery");
    default:
      return undefined;
  }
}
/**
 * Fixed-dispatcher webhook source (P4/H06): either a static array (tests,
 * pre-P4 callers) or a per-request provider resolving against the current
 * runtime config generation, so published trigger changes apply to the next
 * admission without remounting routes.
 */
export type WebhookConfigSource<T> = T | readonly T[] | (() => T | readonly T[] | undefined | Promise<T | readonly T[] | undefined>);

async function resolveWebhookConfigList<T>(source: WebhookConfigSource<T> | undefined): Promise<readonly T[]> {
  if (source === undefined) return [];
  const provider = typeof source === "function" ? (source as () => T | readonly T[] | undefined | Promise<T | readonly T[] | undefined>) : undefined;
  const value = provider !== undefined ? await provider() : (source as T | readonly T[]);
  if (value === undefined) return [];
  return Array.isArray(value) ? (value as readonly T[]) : [value as T];
}

export interface TriggerRetryConfig {
  readonly attempts?: number;
  readonly backoff?: {
    readonly kind?: "exponential" | "linear" | "constant";
    readonly base_ms?: number;
    readonly max_ms?: number;
    readonly jitter?: boolean;
  };
}

/**
 * Normalizes queue.retry (canonical attempts/backoff plus the legacy
 * max_attempts/backoff_seconds aliases) into the runtime retry shape.
 * Accepts any config carrying `queue` — file AppConfig or a merged
 * generation EffectiveConfigV2 — so retries follow the pinned generation.
 */
export function resolveTriggerRetryConfig(config: { readonly queue?: AppConfig["queue"] | undefined }): TriggerRetryConfig | undefined {
  const retry = config.queue?.retry;
  if (!retry) {
    return undefined;
  }

  const raw = retry as Record<string, unknown>;
  const legacyAttempts = typeof raw.max_attempts === "number" && raw.max_attempts > 0
    ? Math.floor(raw.max_attempts)
    : undefined;
  const attempts = retry.attempts ?? legacyAttempts;
  const legacyBackoffSeconds = typeof raw.backoff_seconds === "number" && raw.backoff_seconds > 0
    ? raw.backoff_seconds
    : undefined;
  const legacyBackoff = legacyBackoffSeconds !== undefined
    ? {
        kind: "constant" as const,
        base_ms: legacyBackoffSeconds * 1000,
        max_ms: legacyBackoffSeconds * 1000,
        jitter: false,
      }
    : undefined;
  const configuredBackoff = retry.backoff
    ? {
        ...(retry.backoff.kind !== undefined ? { kind: retry.backoff.kind } : {}),
        ...(retry.backoff.base_ms !== undefined ? { base_ms: retry.backoff.base_ms } : {}),
        ...(retry.backoff.max_ms !== undefined ? { max_ms: retry.backoff.max_ms } : {}),
        ...(retry.backoff.jitter !== undefined ? { jitter: retry.backoff.jitter } : {}),
      }
    : undefined;
  const backoff = configuredBackoff ?? legacyBackoff;

  return {
    ...(attempts !== undefined ? { attempts } : {}),
    ...(backoff !== undefined ? { backoff } : {}),
  };
}

export interface ServerAppOptions {
  /** Host-only replay. The caller must authorize the archive and target, never forward arbitrary UI input. */
  readonly backfillReviewFeedback?: (target: ReviewFeedbackTarget, archive: FeedbackArchive,
    signal?: AbortSignal) => ReturnType<typeof backfillReviewFeedback>;
  /** Trusted host API. Callers authorize the requested workspace before reading feedback. */
  readonly readReviewFeedback?: (target: ReviewFeedbackTarget) => ReturnType<typeof readReviewFeedback>;
  /** Authorized host only. Each short reference selects one immutable version of the same PR. */
  readonly compareReviewFindings?: (target: ReviewFeedbackTarget, previous: string, current: string) => ReturnType<typeof readFindingComparison>;
  readonly gitea?: WebhookConfigSource<VcsWebhookConfig>;
  readonly forgejo?: WebhookConfigSource<VcsWebhookConfig>;
  readonly github?: WebhookConfigSource<VcsWebhookConfig>;
  readonly gitlab?: WebhookConfigSource<VcsWebhookConfig>;
  readonly p4?: WebhookConfigSource<P4TriggerConfig>;
  readonly svn?: WebhookConfigSource<SvnTriggerConfig>;
  readonly reviewPreparation?: ServerReviewPreparationOptions;
  readonly reviewOrchestration?: ServerReviewOrchestrationOptions;
  readonly reviewDagPreview?: ReturnType<typeof createAgentOrchestrationRuntime>["previewForLocalReview"];
  readonly issueTriage?: IssueTriageConfigSource | undefined;
  readonly queue?: ReviewQueue;
  readonly worker?: QueueWorker;
  readonly pathPrefix?: string;
  readonly auth?: AuthConfig;
  readonly reviewApi?: ReviewApiOptions;
  readonly asyncTriggers?: boolean;
  readonly deduplicator?: ReviewDeduplicator;
  readonly triggerRetry?: TriggerRetryConfig;
  readonly runsDir?: string;
  readonly metrics?: AicrMetrics;
  readonly searchMetrics?: () => string;
  readonly reviewMetricsPrometheus?: () => Promise<string | undefined>;
  readonly observability?: ObservabilityApiOptions;
  /**
   * Automatic-commit receive path. When present, push/change-commit/
   * post-commit events are persisted as receipts and scheduled through the
   * auto-commit store instead of the in-memory timer path.
   */
  readonly autoCommit?: AutoCommitAcceptor;
  /** Auto-commit receipt store backing the admin receipt query API. */
  readonly autoCommitStore?: AutoCommitStore;
  /** Stop receipt execution, drain the active batch, then close its store. */
  readonly closeAutoCommit?: () => Promise<void>;
  /** Stop admission/claim immediately; resolve after background workers drain. */
  readonly beginDrain?: () => Promise<void>;
  /**
   * Weekly execution-window lookup. Receives the workspace and the event's
   * targetKind: pull_request events prefer the resolved
   * `review.pull_request.schedule` and fall back to the resolved
   * `review.auto_commit.schedule`; every other async target kind uses the
   * auto-commit schedule directly. Async trigger processing (PR/issue/comment
   * flows) defers the first attempt and every retry to the next allowed
   * instant; automatic-commit receipts are gated separately by the scheduler.
   * Omitted = every instant is allowed.
   */
  readonly getExecutionSchedule?: (workspaceId: string, targetKind?: string) => CompiledWeeklySchedule | undefined;
  /**
   * Branch allowlist lookup for automatic commit events, resolved from the
   * layered `review.auto_commit.include_branches` config. When the resolved
   * list is non-empty, push/change-commit/post-commit events whose branch is
   * not listed are ignored at receive time (decision `branch_not_watched`);
   * branchless events (P4/SVN hooks) are not filtered. Omitted = every
   * branch is accepted.
   */
  readonly getAutoCommitBranches?: (workspaceId: string) => readonly string[] | undefined;
  /**
   * Target-branch allowlist lookup for PR/MR analysis, resolved from the
   * layered `review.pull_request.include_target_branches` config. When the
   * resolved list is non-empty, pull_request events whose `targetBranch`
   * (base branch) is not listed are ignored at receive time (decision
   * `target_branch_not_watched`); events with an unknown target branch are
   * allowed through. Omitted = every target branch is accepted.
   */
  readonly getPullRequestTargetBranches?: (workspaceId: string) => readonly string[] | undefined;
  /**
   * Execution-window deferral registry for the async trigger path. When
   * present, window-deferred events persist (or memorize) and resume through
   * it instead of a bare setTimeout, so a restart can recover them.
   */
  readonly deferralManager?: ReviewDeferralManager;
  readonly store?: StoreDb;
  /**
   * IM callback receive path (IM-12): platform-authenticated GET/POST
   * /callbacks/im/:connection routes backed by the store inbox. When absent
   * the routes are not mounted.
   */
  readonly imCallbacks?: ImCallbackRoutesOptions;
  /**
   * IM authorization directory (scope matchers): background-refreshed
   * corporate-directory snapshots for departments/tags/extattr/chat
   * membership authorization. Disposed on shutdown.
   */
  readonly imDirectory?: ImAuthorizationDirectory;
  /** Stops the reply outbox worker and releases its platform senders. */
  readonly closeImReplies?: () => void;
  /**
   * IM long-connection WebSocket clients (IM-12): connects WeCom aibot
   * connections without an enabled callback and reconciles on config
   * changes. Returns the started service; call `dispose()` on shutdown.
   * When absent no long-connection client runs.
   */
  readonly startImLongConnections?: () => Promise<ImLongConnectionService>;
  /**
   * Durable admin-session ConfigStore (P2). Exposed so shutdown/tests can
   * close its handle; the Bearer surface never sees it.
   */
  readonly sessionStore?: ConfigStore;
  /**
   * In-memory registry of currently running analyses backing the dashboard
   * Live panel (`GET /api/admin/runs/live`). Bootstrap wires the same
   * instance into `reviewOrchestration.liveRuns` so runs report themselves.
   */
  readonly liveRuns?: LiveRunRegistry;
  /**
   * Runtime config manager (P4): admission barrier over the durable config
   * head plus generation pinning for accepted work. When present, webhook
   * admission paths consult it before accepting; failures surface as 503,
   * never as a silently stale routing view (H15/H18).
   */
  readonly runtimeConfig?: RuntimeConfigManager;
  /**
   * Config admin API options (P5). Mounted at `/api/admin/config` when both
   * admin auth and the config store are configured; independent of the
   * observability stats store.
   */
  readonly configApi?: ConfigApiOptions;
}

export interface ServerReviewPreparationOptions {
  readonly baseSystemPrompt: string;
  readonly sourceRootResolver: (reviewEvent: ReviewEvent) => string | undefined;
  readonly changedPathsResolver?: (context: {
    reviewEvent: ReviewEvent;
    payload: unknown;
    provider: ReviewProvider;
    eventName: string;
  }) => readonly string[] | undefined;
  readonly operatorOverrides?: readonly string[];
  readonly memoryHints?: readonly string[];
  readonly maxPromptTokens?: number;
  readonly taskContextBuilder?: (
    reviewEvent: ReviewEvent,
    changedPaths: readonly string[],
  ) => string | undefined;
}

function summarizePreparedReviewPromptForWebhook(preparation: PreparedReviewPrompt): {
  changedPathCount: number;
  promptTokenEstimate: number;
  instructionCount: number;
  skillCount: number;
  droppedAssetCount: number;
} {
  return {
    changedPathCount: preparation.changedPaths.length,
    promptTokenEstimate: preparation.prompt.tokenEstimate,
    instructionCount: preparation.prompt.loadedInstructionRefs.length,
    skillCount: preparation.prompt.activatedSkillRefs.length,
    droppedAssetCount: preparation.prompt.droppedInstructionRefs.length,
  };
}

/**
 * Maps workspace-resolution failures during translation to the observable
 * 202-ignored contract (architecture §3.15: never a silent first-workspace fallback).
 * Returns undefined for unrelated errors so the caller keeps its handling.
 */
function mapWorkspaceResolutionError(
  c: Context,
  error: unknown,
  provider: string,
  eventName: string | undefined,
  store: StoreDb | undefined,
): Response | undefined {
  if (!isConfigError(error)) {
    return undefined;
  }
  if (!["repository_not_configured", "no_route", "ambiguous_route", "template_invalid", "matcher_invalid"].includes(error.code)) {
    return undefined;
  }
  recordWebhookEvent(store, { provider, eventName: eventName ?? null, decision: "ignored", reason: error.code, detail: { message: error.message } });
  return c.json({ accepted: false, reason: error.code, provider, eventName }, 202);
}

function registerGiteaLikeWebhook(
  app: Hono,
  provider: "gitea" | "forgejo",
  path: string,
  config: WebhookConfigSource<VcsWebhookConfig> | undefined,
  reviewPreparationOptions: ServerReviewPreparationOptions | undefined,
  reviewOrchestrationOptions: ServerReviewOrchestrationOptions | undefined,
  issueTriageOptions: IssueTriageConfigSource | undefined,
  asyncTriggers: boolean,
  deduplicator: ReviewDeduplicator | undefined,
  runsDir: string | undefined,
  metrics: AicrMetrics,
  store: StoreDb | undefined,
  triggerRetry?: TriggerRetryConfig,
  autoCommit?: AutoCommitAcceptor,
  getExecutionSchedule?: (workspaceId: string, targetKind?: string) => CompiledWeeklySchedule | undefined,
  deferralManager?: ReviewDeferralManager,
  getAutoCommitBranches?: (workspaceId: string) => readonly string[] | undefined,
  getPullRequestTargetBranches?: (workspaceId: string) => readonly string[] | undefined,
  runtimeConfig?: RuntimeConfigManager,
): void {
  app.post(path, async (c) => {
    const configs = await resolveWebhookConfigList(config);
    if (configs.length === 0) {
      recordWebhookEvent(store, { provider, decision: "rejected", reason: "trigger_not_configured" });
      return c.json({ accepted: false, reason: "trigger_not_configured", provider }, 503);
    }

    const payload = await c.req.text();
    const signature =
      c.req.header("x-gitea-signature-256") ?? c.req.header("x-gitea-signature") ?? undefined;

    const decoded: unknown = (() => {
      try {
        return JSON.parse(payload) as unknown;
      } catch {
        return undefined;
      }
    })();

    const selected = selectWebhookConfigWithScope(provider, decoded, configs, (entry) =>
      verifyWebhookSignature(payload, entry.webhookSecret, signature), { legacyRepoScope: false });
    if (!selected.config) {
      const status = selected.reason === "invalid_signature" ? 401 : 202;
      recordWebhookEvent(store, {
        provider,
        decision: selected.reason === "invalid_signature" ? "rejected" : "ignored",
        reason: selected.reason ?? "invalid_signature",
      });
      return c.json({ accepted: false, reason: selected.reason, provider }, status);
    }
    const selectedConfig = selected.config;

    const normalizedEventName = c.req.header("x-gitea-event");
    const eventTypeName = c.req.header("x-gitea-event-type");
    const eventName = eventTypeName === "pull_request_review_request"
      ? eventTypeName
      : normalizedEventName;

    if (!eventName) {
      recordWebhookEvent(store, { provider, decision: "rejected", reason: "missing_event_name" });
      return c.json({ accepted: false, reason: "missing_event_name", provider }, 400);
    }

    if (decoded === undefined) {
      recordWebhookEvent(store, { provider, eventName, decision: "rejected", reason: "invalid_json" });
      return c.json({ accepted: false, reason: "invalid_json", provider }, 400);
    }

    let reviewEvent;
    try {
      if (await interceptReviewFeedback(provider, eventName, decoded, selectedConfig)) {
        return c.json({ accepted: true, provider, eventName }, 202);
      }
      reviewEvent = await translateWebhookToReviewEvent(provider, eventName, decoded, selectedConfig);
    } catch (error) {
      const resolutionResponse = mapWorkspaceResolutionError(c, error, provider, eventName, store);
      if (resolutionResponse !== undefined) {
        return resolutionResponse;
      }
      if (error instanceof ZodError) {
        recordWebhookEvent(store, {
          provider,
          eventName,
          decision: "rejected",
          reason: "invalid_payload",
          detail: { issues: error.issues.map((issue) => ({ path: issue.path, message: issue.message })) },
        });
        return c.json(
          {
            accepted: false,
            reason: "invalid_payload",
            provider,
            eventName,
            issues: error.issues.map((issue) => ({
              path: issue.path,
              message: issue.message,
            })),
          },
          400,
        );
      }
      throw error;
    }

    if (!reviewEvent) {
      recordWebhookEvent(store, { provider, eventName, decision: "ignored", reason: "unsupported_event" });
      return c.json({ accepted: false, reason: "unsupported_event", provider, eventName }, 202);
    }

    const ignoredLabels = shouldIgnoreByLabels(reviewEvent, reviewOrchestrationOptions?.ignoreLabelsResolver);
    if (ignoredLabels) {
      recordWebhookEvent(store, {
        provider,
        eventName,
        decision: "ignored",
        reason: "ignored_by_label",
        detail: { matchedLabels: ignoredLabels },
        ...webhookEventFields(reviewEvent),
      }, reviewEvent);
      return c.json({ accepted: false, reason: "ignored_by_label", provider, eventName, matchedLabels: ignoredLabels }, 200);
    }

    return handleReviewOrchestration(c, provider, eventName, decoded, reviewEvent, reviewPreparationOptions, reviewOrchestrationOptions, issueTriageOptions, asyncTriggers, deduplicator, runsDir, metrics, store, triggerRetry, autoCommit, getExecutionSchedule, deferralManager, getAutoCommitBranches, getPullRequestTargetBranches, runtimeConfig);
  });
}

interface RoutingCandidate {
  readonly triggerName: string;
  readonly resolveWorkspace: unknown;
}

function hasResolveWorkspace<T extends { readonly resolveWorkspace?: unknown }>(
  entry: T,
): entry is T & { readonly resolveWorkspace: unknown } {
  return entry.resolveWorkspace !== undefined;
}

/**
 * Persists routing-stage receipts for match-referenced p4/svn profiles
 * (architecture §3.10): durable write first, 202 after; a failed write is a retryable
 * 503, never a false acceptance (W14).
 */
async function admitRoutingReceipts(args: {
  readonly provider: "p4" | "svn";
  readonly candidates: readonly RoutingCandidate[];
  readonly envelope: {
    readonly revision: string;
    readonly depotPath?: string;
    readonly user?: string;
    readonly client?: string;
    readonly files?: readonly string[];
  };
  readonly eventName: string;
  readonly autoCommit: AutoCommitAcceptor | undefined;
  readonly store: StoreDb | undefined;
  readonly now: number;
}): Promise<readonly string[] | null> {
  if (args.candidates.length === 0) {
    return [];
  }
  if (args.autoCommit?.acceptRouting === undefined) {
    return null;
  }
  const routingIds: string[] = [];
  for (const candidate of args.candidates) {
    const result = await args.autoCommit.acceptRouting({
      provider: args.provider,
      triggerName: candidate.triggerName,
      eventName: args.eventName,
      envelope: args.envelope,
      now: args.now,
    });
    routingIds.push(result.receipt.routingId);
    recordWebhookEvent(args.store, {
      provider: args.provider,
      eventName: args.eventName,
      decision: "queued",
      reason: "routing_pending",
      // The revision rides in detail directly: routing intake has no
      // translated ReviewEvent yet, but the Events panel shows the
      // triggering revision from detail.headSha like every other path.
      detail: {
        routingId: result.receipt.routingId,
        duplicate: result.duplicate,
        ...(args.envelope.revision ? { headSha: args.envelope.revision } : {}),
      },
    });
  }
  return routingIds;
}

function registerP4Trigger(
  app: Hono,
  config: WebhookConfigSource<P4TriggerConfig> | undefined,
  reviewPreparationOptions: ServerReviewPreparationOptions | undefined,
  reviewOrchestrationOptions: ServerReviewOrchestrationOptions | undefined,
  asyncTriggers: boolean,
  deduplicator: ReviewDeduplicator | undefined,
  runsDir: string | undefined,
  metrics: AicrMetrics,
  store: StoreDb | undefined,
  triggerRetry?: TriggerRetryConfig,
  autoCommit?: AutoCommitAcceptor,
  getExecutionSchedule?: (workspaceId: string, targetKind?: string) => CompiledWeeklySchedule | undefined,
  deferralManager?: ReviewDeferralManager,
  getAutoCommitBranches?: (workspaceId: string) => readonly string[] | undefined,
  getPullRequestTargetBranches?: (workspaceId: string) => readonly string[] | undefined,
  runtimeConfig?: RuntimeConfigManager,
): void {
  app.post("/triggers/p4", async (c) => {
    const configs = await resolveWebhookConfigList(config);
    if (configs.length === 0) {
      recordWebhookEvent(store, { provider: "p4", decision: "rejected", reason: "trigger_not_configured" });
      return c.json({ accepted: false, reason: "trigger_not_configured", provider: "p4" }, 503);
    }

    const contentType = c.req.header("content-type") ?? "";
    let payload: unknown;

    if (contentType.includes("application/json")) {
      const rawPayload = await c.req.text();
      try {
        payload = JSON.parse(rawPayload) as unknown;
      } catch {
        recordWebhookEvent(store, { provider: "p4", decision: "rejected", reason: "invalid_json" });
        return c.json({ accepted: false, reason: "invalid_json", provider: "p4" }, 400);
      }
    } else {
      const form = await c.req.parseBody();
      const change = typeof form.change === "string" ? form.change : typeof form.changelist === "string" ? form.changelist : typeof form.cl === "string" ? form.cl : "";
      const user = typeof form.user === "string" ? form.user : "";
      const client = typeof form.client === "string" ? form.client : "";
      const _description = typeof form.description === "string" ? form.description : "";
      const path = typeof form.path === "string" ? form.path : "";
      const depotPath = typeof form.depot_path === "string" ? form.depot_path : "";
      const oldChange = typeof form.old_change === "string" ? form.old_change : "";
      const filesRaw = typeof form.files === "string" ? form.files : "";
      const files = filesRaw
        ? filesRaw.split(/\r?\n/u).map((line: string) => line.trim()).filter(Boolean)
        : [];
      payload = {
        change,
        user,
        client,
        path,
        depot_path: depotPath,
        old_change: oldChange,
        files,
      };
    }

    let routingEnvelope: P4RoutingEnvelope | null;
    try {
      routingEnvelope = buildP4RoutingEnvelope(payload);
    } catch (error) {
      if (error instanceof ZodError) {
        recordWebhookEvent(store, {
          provider: "p4",
          eventName: "change-commit",
          decision: "rejected",
          reason: "invalid_payload",
          detail: { issues: error.issues.map((issue) => ({ path: issue.path, message: issue.message })) },
        });
        return c.json({ accepted: false, reason: "invalid_payload", provider: "p4" }, 400);
      }
      throw error;
    }

    let singleConfig = configs[0]!;
    if (routingEnvelope) {
      const candidates = configs.filter((entry) => p4ProfileConsistentWithPayload(entry, routingEnvelope));
      const routingCandidates = candidates.filter(hasResolveWorkspace);
      const legacyCandidates = candidates.filter((entry) => entry.resolveWorkspace === undefined);
      if (legacyCandidates.length === 1) singleConfig = legacyCandidates[0]!;
      if (candidates.length === 0) {
        recordWebhookEvent(store, { provider: "p4", eventName: "change-commit", decision: "ignored", reason: "repository_not_configured" });
        return c.json({ accepted: false, reason: "repository_not_configured", provider: "p4" }, 202);
      }
      if (!(legacyCandidates.length === 1 && routingCandidates.length === 0)) {
        if (!autoCommit) return c.json({ accepted: false, reason: "trigger_not_configured", provider: "p4" }, 503);
        let routingIds: readonly string[] | null;
        try {
          routingIds = await admitRoutingReceipts({
            provider: "p4",
            candidates: routingCandidates,
            envelope: routingEnvelope,
            eventName: "change-commit",
            autoCommit,
            store,
            now: Date.now(),
          });
        } catch (error) {
          recordWebhookEvent(store, {
            provider: "p4",
            eventName: "change-commit",
            decision: "rejected",
            reason: "persistence_failed",
            detail: { message: error instanceof Error ? error.message : String(error) },
          });
          return c.json({ accepted: false, reason: "persistence_failed", provider: "p4" }, 503);
        }
        if (routingIds === null) {
          recordWebhookEvent(store, { provider: "p4", eventName: "change-commit", decision: "rejected", reason: "trigger_not_configured" });
          return c.json({ accepted: false, reason: "trigger_not_configured", provider: "p4" }, 503);
        }
        const receipts: { receiptId: string; duplicate: boolean }[] = [];
        try {
          for (const legacy of legacyCandidates) {
            const legacyEvent = translateP4TriggerToReviewEvent(payload, legacy);
            if (!legacyEvent) continue;
            const enriched = await enrichP4ReviewEvent(legacyEvent, legacy);
            const accepted = await autoCommit.accept({
              provider: "p4",
              eventName: "change-commit",
              reviewEvent: enriched,
              now: Date.now(),
            });
            receipts.push({ receiptId: accepted.receipt.receiptId, duplicate: accepted.duplicate });
            recordWebhookEvent(store, {
              provider: "p4",
              eventName: "change-commit",
              decision: accepted.duplicate ? "duplicate" : "queued",
              detail: { receiptId: accepted.receipt.receiptId },
              ...webhookEventFields(enriched),
            }, enriched);
          }
        } catch {
          recordWebhookEvent(store, { provider: "p4", eventName: "change-commit", decision: "rejected", reason: "persistence_failed" });
          return c.json({ accepted: false, reason: "persistence_failed", provider: "p4" }, 503);
        }
        return c.json(
          {
            accepted: true,
            provider: "p4",
            processing: {
              ...(routingIds.length > 0 ? { routingIds } : {}),
              ...(receipts.length > 0 ? { receipts } : {}),
            },
          },
          202,
        );
      }
    }

    let reviewEvent;
    try {
      reviewEvent = translateP4TriggerToReviewEvent(payload, singleConfig);
    } catch (error) {
      if (error instanceof ZodError) {
        recordWebhookEvent(store, {
          provider: "p4",
          eventName: "change-commit",
          decision: "rejected",
          reason: "invalid_payload",
          detail: { issues: error.issues.map((issue) => ({ path: issue.path, message: issue.message })) },
        });
        return c.json(
          {
            accepted: false,
            reason: "invalid_payload",
            provider: "p4",
            issues: error.issues.map((issue) => ({
              path: issue.path,
              message: issue.message,
            })),
          },
          400,
        );
      }
      throw error;
    }

    if (!reviewEvent) {
      recordWebhookEvent(store, { provider: "p4", eventName: "change-commit", decision: "rejected", reason: "missing_changelist" });
      return c.json({ accepted: false, reason: "missing_changelist", provider: "p4" }, 400);
    }

    reviewEvent = await enrichP4ReviewEvent(reviewEvent, singleConfig);

    const decoded = payload;

    return handleReviewOrchestration(
      c, "p4", "change-commit", decoded, reviewEvent,
      reviewPreparationOptions, reviewOrchestrationOptions, undefined, asyncTriggers, deduplicator,
      runsDir,
      metrics,
      store,
      triggerRetry,
      autoCommit,
      getExecutionSchedule,
      deferralManager,
      getAutoCommitBranches,
      getPullRequestTargetBranches,
      runtimeConfig,
    );
  });
}

function registerSvnTrigger(
  app: Hono,
  config: WebhookConfigSource<SvnTriggerConfig> | undefined,
  reviewPreparationOptions: ServerReviewPreparationOptions | undefined,
  reviewOrchestrationOptions: ServerReviewOrchestrationOptions | undefined,
  asyncTriggers: boolean,
  deduplicator: ReviewDeduplicator | undefined,
  runsDir: string | undefined,
  metrics: AicrMetrics,
  store: StoreDb | undefined,
  triggerRetry?: TriggerRetryConfig,
  autoCommit?: AutoCommitAcceptor,
  getExecutionSchedule?: (workspaceId: string, targetKind?: string) => CompiledWeeklySchedule | undefined,
  deferralManager?: ReviewDeferralManager,
  getAutoCommitBranches?: (workspaceId: string) => readonly string[] | undefined,
  getPullRequestTargetBranches?: (workspaceId: string) => readonly string[] | undefined,
  runtimeConfig?: RuntimeConfigManager,
): void {
  app.post("/triggers/svn", async (c) => {
    const configs = await resolveWebhookConfigList(config);
    if (configs.length === 0) {
      recordWebhookEvent(store, { provider: "svn", decision: "rejected", reason: "trigger_not_configured" });
      return c.json({ accepted: false, reason: "trigger_not_configured", provider: "svn" }, 503);
    }

    const contentType = c.req.header("content-type") ?? "";
    let payload: unknown;

    if (contentType.includes("application/json")) {
      const rawPayload = await c.req.text();
      try {
        payload = JSON.parse(rawPayload) as unknown;
      } catch {
        recordWebhookEvent(store, { provider: "svn", decision: "rejected", reason: "invalid_json" });
        return c.json({ accepted: false, reason: "invalid_json", provider: "svn" }, 400);
      }
    } else {
      const form = await c.req.parseBody();
      const revision = typeof form.revision === "string"
        ? form.revision
        : typeof form.rev === "string"
          ? form.rev
          : typeof form.r === "string"
            ? form.r
            : "";
      const author = typeof form.author === "string" ? form.author : typeof form.user === "string" ? form.user : "";
      const baseRevision = typeof form.base_revision === "string"
        ? form.base_revision
        : typeof form.base_rev === "string"
          ? form.base_rev
          : typeof form.old_revision === "string"
            ? form.old_revision
            : "";
      const filesRaw = typeof form.changed_files === "string"
        ? form.changed_files
        : typeof form.files === "string"
          ? form.files
          : "";
      const files = filesRaw
        ? filesRaw.split(/\r?\n/u).map((line: string) => line.trim()).filter(Boolean)
        : [];
      payload = {
        revision,
        author,
        base_revision: baseRevision,
        files,
      };
    }

    let routingEnvelope: SvnRoutingEnvelope | null;
    try {
      routingEnvelope = buildSvnRoutingEnvelope(payload);
    } catch (error) {
      if (error instanceof ZodError) {
        recordWebhookEvent(store, {
          provider: "svn",
          eventName: "post-commit",
          decision: "rejected",
          reason: "invalid_payload",
          detail: { issues: error.issues.map((issue) => ({ path: issue.path, message: issue.message })) },
        });
        return c.json({ accepted: false, reason: "invalid_payload", provider: "svn" }, 400);
      }
      throw error;
    }

    if (routingEnvelope) {
      const candidates = configs;
      const routingCandidates = candidates.filter(hasResolveWorkspace);
      const legacyCandidates = candidates.filter((entry) => entry.resolveWorkspace === undefined);
      if (!(legacyCandidates.length === 1 && routingCandidates.length === 0 && configs.length === 1)) {
        if (!autoCommit) return c.json({ accepted: false, reason: "trigger_not_configured", provider: "svn" }, 503);
        let routingIds: readonly string[] | null;
        try {
          routingIds = await admitRoutingReceipts({
            provider: "svn",
            candidates: routingCandidates,
            envelope: routingEnvelope,
            eventName: "post-commit",
            autoCommit,
            store,
            now: Date.now(),
          });
        } catch (error) {
          recordWebhookEvent(store, {
            provider: "svn",
            eventName: "post-commit",
            decision: "rejected",
            reason: "persistence_failed",
            detail: { message: error instanceof Error ? error.message : String(error) },
          });
          return c.json({ accepted: false, reason: "persistence_failed", provider: "svn" }, 503);
        }
        if (routingIds === null) {
          recordWebhookEvent(store, { provider: "svn", eventName: "post-commit", decision: "rejected", reason: "trigger_not_configured" });
          return c.json({ accepted: false, reason: "trigger_not_configured", provider: "svn" }, 503);
        }
        const receipts: { receiptId: string; duplicate: boolean }[] = [];
        try {
          for (const legacy of legacyCandidates) {
            const legacyEvent = translateSvnTriggerToReviewEvent(payload, legacy);
            if (!legacyEvent) continue;
            const accepted = await autoCommit.accept({
              provider: "svn",
              eventName: "post-commit",
              reviewEvent: legacyEvent,
              now: Date.now(),
            });
            receipts.push({ receiptId: accepted.receipt.receiptId, duplicate: accepted.duplicate });
            recordWebhookEvent(store, {
              provider: "svn",
              eventName: "post-commit",
              decision: accepted.duplicate ? "duplicate" : "queued",
              detail: { receiptId: accepted.receipt.receiptId },
              ...webhookEventFields(legacyEvent),
            }, legacyEvent);
          }
        } catch {
          recordWebhookEvent(store, { provider: "svn", eventName: "post-commit", decision: "rejected", reason: "persistence_failed" });
          return c.json({ accepted: false, reason: "persistence_failed", provider: "svn" }, 503);
        }
        return c.json(
          {
            accepted: true,
            provider: "svn",
            processing: {
              ...(routingIds.length > 0 ? { routingIds } : {}),
              ...(receipts.length > 0 ? { receipts } : {}),
            },
          },
          202,
        );
      }
    }

    const singleConfig = configs[0]!;
    let reviewEvent;
    try {
      reviewEvent = translateSvnTriggerToReviewEvent(payload, singleConfig);
    } catch (error) {
      if (error instanceof ZodError) {
        recordWebhookEvent(store, {
          provider: "svn",
          eventName: "post-commit",
          decision: "rejected",
          reason: "invalid_payload",
          detail: { issues: error.issues.map((issue) => ({ path: issue.path, message: issue.message })) },
        });
        return c.json(
          {
            accepted: false,
            reason: "invalid_payload",
            provider: "svn",
            issues: error.issues.map((issue) => ({
              path: issue.path,
              message: issue.message,
            })),
          },
          400,
        );
      }
      throw error;
    }

    if (!reviewEvent) {
      recordWebhookEvent(store, { provider: "svn", eventName: "post-commit", decision: "rejected", reason: "missing_revision" });
      return c.json({ accepted: false, reason: "missing_revision", provider: "svn" }, 400);
    }

    const decoded = payload;

    return handleReviewOrchestration(
      c, "svn", "post-commit", decoded, reviewEvent,
      reviewPreparationOptions, reviewOrchestrationOptions, undefined, asyncTriggers, deduplicator,
      runsDir,
      metrics,
      store,
      triggerRetry,
      autoCommit,
      getExecutionSchedule,
      deferralManager,
      getAutoCommitBranches,
      getPullRequestTargetBranches,
      runtimeConfig,
    );
  });
}

function matchesGenericWebhookCredential(
  provider: GenericWebhookProvider,
  payload: string,
  config: VcsWebhookConfig,
  credential: string | undefined,
): boolean {
  if (provider === "github") {
    return verifyWebhookSignature(payload, config.webhookSecret, credential);
  }

  return !config.webhookSecret || credential === config.webhookSecret;
}

type WebhookConfigSelection = {
  readonly config?: VcsWebhookConfig;
  readonly reason?: "invalid_signature" | "repository_not_configured" | "ambiguous_route" | "no_route" | "template_invalid" | "matcher_invalid";
};

function selectWebhookConfigWithScope(
  ...args: Parameters<typeof selectWebhookConfigWithScopeUnchecked>
): WebhookConfigSelection {
  try {
    return selectWebhookConfigWithScopeUnchecked(...args);
  } catch (error) {
    // Event-dependent nulls/byte budgets can fail after config compilation.
    // Preserve the observable ignored-admission contract without persistence.
    if (isConfigError(error) && (error.code === "template_invalid" || error.code === "matcher_invalid" || error.code === "no_route" || error.code === "ambiguous_route")) {
      return { reason: error.code };
    }
    throw error;
  }
}

/**
 * Shared profile selection (P1b): credential verification, legacy repo
 * scoping, and match-rule admission. A repo listed only by
 * `workspaces.instances.*.match` rules scopes configs the same way a legacy
 * repoRef/repoMappings constraint does; several rule hits across one profile
 * report `ambiguous_route` instead of a silent pick (W07).
 */
function selectWebhookConfigWithScopeUnchecked(
  provider: ReviewProvider,
  decoded: unknown,
  configs: readonly VcsWebhookConfig[],
  credentialMatches: (config: VcsWebhookConfig) => boolean,
  options?: { readonly legacyRepoScope?: boolean },
): WebhookConfigSelection {
  // Never execute source matching or templates for an unauthenticated body.
  const authenticated = configs.filter(credentialMatches);
  if (authenticated.length === 0) {
    return { reason: "invalid_signature" };
  }
  const repoRef = decoded === undefined ? undefined : extractWebhookRepositoryRef(provider, decoded);
  const descriptor = decoded === undefined ? undefined : describeWebhookSource(provider, decoded);

  const matchResolution = (entry: VcsWebhookConfig): WorkspaceResolution | undefined =>
    descriptor === undefined || entry.resolveWorkspace === undefined
      ? undefined
      : entry.resolveWorkspace(descriptor.source, descriptor.event);

  // github/gitlab historically enforce repo scope whenever a profile
  // declares constraints; the gitea route never scoped single legacy
  // profiles, so constraints alone must not newly reject their events (W10).
  // Match resolvers and multi-profile routes always enforce scope.
  const legacyRepoScope = options?.legacyRepoScope !== false;
  const repoScopeEnforced = configs.length > 1 ||
    configs.some((entry) =>
      entry.resolveWorkspace !== undefined ||
      (legacyRepoScope && (entry.repoRef !== undefined || (entry.repoMappings?.length ?? 0) > 0)));

  let candidates = authenticated;
  if (repoRef !== undefined && repoScopeEnforced) {
    const scoped = authenticated.filter((entry) => {
      if (matchesWebhookRepo(entry, repoRef)) {
        return true;
      }
      const resolution = matchResolution(entry);
      // Ambiguity must survive scoping so it can be reported, not swallowed.
      return resolution?.kind === "match" || resolution?.kind === "ambiguous";
    });
    if (scoped.length === 0) {
      // Preserve the legacy contract: credentials valid for a different
      // constrained repository do not authenticate the target profile.
      return { reason: configs.some((entry) => matchesWebhookRepo(entry, repoRef))
        ? "invalid_signature" : "repository_not_configured" };
    }
    candidates = scoped;
  }

  const verifiedCandidates = candidates.filter(credentialMatches);
  if (verifiedCandidates.length === 0) {
    return { reason: "invalid_signature" };
  }

  const selected = verifiedCandidates[0]!;
  const resolution = matchResolution(selected);
  if (resolution?.kind === "ambiguous") {
    return { reason: "ambiguous_route" };
  }
  if (selected.routingEnabled && resolution?.kind !== "match" && resolution?.kind !== "legacy_binding") {
    return { reason: "repository_not_configured" };
  }
  return { config: selected };
}

function selectGenericWebhookConfig(
  provider: GenericWebhookProvider,
  payload: string,
  decoded: unknown,
  configs: readonly VcsWebhookConfig[],
  credential: string | undefined,
): WebhookConfigSelection {
  return selectWebhookConfigWithScope(provider, decoded, configs, (entry) =>
    matchesGenericWebhookCredential(provider, payload, entry, credential));
}

function registerGenericWebhook(
  app: Hono,
  provider: GenericWebhookProvider,
  path: string,
  config: WebhookConfigSource<VcsWebhookConfig> | undefined,
  reviewPreparationOptions: ServerReviewPreparationOptions | undefined,
  reviewOrchestrationOptions: ServerReviewOrchestrationOptions | undefined,
  issueTriageOptions: IssueTriageConfigSource | undefined,
  asyncTriggers: boolean,
  deduplicator: ReviewDeduplicator | undefined,
  runsDir: string | undefined,
  metrics: AicrMetrics,
  store: StoreDb | undefined,
  triggerRetry?: TriggerRetryConfig,
  autoCommit?: AutoCommitAcceptor,
  getExecutionSchedule?: (workspaceId: string, targetKind?: string) => CompiledWeeklySchedule | undefined,
  deferralManager?: ReviewDeferralManager,
  getAutoCommitBranches?: (workspaceId: string) => readonly string[] | undefined,
  getPullRequestTargetBranches?: (workspaceId: string) => readonly string[] | undefined,
  runtimeConfig?: RuntimeConfigManager,
): void {
  app.post(path, async (c) => {
    const configs = await resolveWebhookConfigList(config);
    if (configs.length === 0) {
      recordWebhookEvent(store, { provider, decision: "rejected", reason: "trigger_not_configured" });
      return c.json({ accepted: false, reason: "trigger_not_configured", provider }, 503);
    }

    const payload = await c.req.text();
    const credential = provider === "github"
      ? c.req.header("x-hub-signature-256") ?? undefined
      : c.req.header("x-gitlab-token") ?? undefined;

    const decoded: unknown = (() => {
      try {
        return JSON.parse(payload) as unknown;
      } catch {
        return undefined;
      }
    })();

    const selected = selectGenericWebhookConfig(provider, payload, decoded, configs, credential);
    if (!selected.config) {
      const status = selected.reason === "invalid_signature" ? 401 : 202;
      recordWebhookEvent(store, {
        provider,
        decision: selected.reason === "invalid_signature" ? "rejected" : "ignored",
        reason: selected.reason ?? "invalid_signature",
      });
      return c.json({ accepted: false, reason: selected.reason, provider }, status);
    }

    const webhookConfig = selected.config;

    const eventName = provider === "github"
      ? c.req.header("x-github-event")
      : c.req.header("x-gitlab-event");

    if (!eventName) {
      recordWebhookEvent(store, { provider, decision: "rejected", reason: "missing_event_name" });
      return c.json({ accepted: false, reason: "missing_event_name", provider }, 400);
    }

    if (decoded === undefined) {
      recordWebhookEvent(store, { provider, eventName, decision: "rejected", reason: "invalid_json" });
      return c.json({ accepted: false, reason: "invalid_json", provider }, 400);
    }

    let reviewEvent;
    try {
      if (await interceptReviewFeedback(provider, eventName, decoded, webhookConfig)) {
        return c.json({ accepted: true, provider, eventName }, 202);
      }
      reviewEvent = await translateWebhookToReviewEvent(provider, eventName, decoded, webhookConfig);
    } catch (error) {
      const resolutionResponse = mapWorkspaceResolutionError(c, error, provider, eventName, store);
      if (resolutionResponse !== undefined) {
        return resolutionResponse;
      }
      if (error instanceof ZodError) {
        recordWebhookEvent(store, {
          provider,
          eventName,
          decision: "rejected",
          reason: "invalid_payload",
          detail: { issues: error.issues.map((issue) => ({ path: issue.path, message: issue.message })) },
        });
        return c.json(
          {
            accepted: false,
            reason: "invalid_payload",
            provider,
            eventName,
            issues: error.issues.map((issue) => ({
              path: issue.path,
              message: issue.message,
            })),
          },
          400,
        );
      }
      throw error;
    }

    if (!reviewEvent) {
      recordWebhookEvent(store, { provider, eventName, decision: "ignored", reason: "unsupported_event" });
      return c.json({ accepted: false, reason: "unsupported_event", provider, eventName }, 202);
    }

    const ignoredLabels = shouldIgnoreByLabels(reviewEvent, reviewOrchestrationOptions?.ignoreLabelsResolver);
    if (ignoredLabels) {
      recordWebhookEvent(store, {
        provider,
        eventName,
        decision: "ignored",
        reason: "ignored_by_label",
        detail: { matchedLabels: ignoredLabels },
        ...webhookEventFields(reviewEvent),
      }, reviewEvent);
      return c.json({ accepted: false, reason: "ignored_by_label", provider, eventName, matchedLabels: ignoredLabels }, 200);
    }
    return handleReviewOrchestration(c, provider, eventName, decoded, reviewEvent, reviewPreparationOptions, reviewOrchestrationOptions, issueTriageOptions, asyncTriggers, deduplicator, runsDir, metrics, store, triggerRetry, autoCommit, getExecutionSchedule, deferralManager, getAutoCommitBranches, getPullRequestTargetBranches, runtimeConfig);
  });
}

function shouldIgnoreByLabels(
  reviewEvent: ReviewEvent,
  ignoreLabelsResolver?: (workspaceId: string) => readonly string[],
): readonly string[] | undefined {
  const ignoreLabels = ignoreLabelsResolver?.(reviewEvent.workspaceId) ?? [];
  if (ignoreLabels.length === 0 || !reviewEvent.labels) {
    return undefined;
  }
  const matched = reviewEvent.labels.filter((label) => ignoreLabels.includes(label));
  return matched.length > 0 ? matched : undefined;
}

export type TriggerOutcome = "reviewed" | "triaged" | "prepared" | "skipped";

export interface TriggerProcessingResult {
  readonly outcome: TriggerOutcome;
  readonly skipReason?: string;
  readonly reviewPreparation?: ReturnType<typeof summarizePreparedReviewPromptForWebhook>;
  readonly reviewRun?: ReturnType<typeof summarizeReviewOrchestrationForWebhook>;
  readonly triage?: TriageResult;
}

class TriggerProcessingError extends Error {
  constructor(
    readonly reason: string,
    message: string,
    readonly status: ContentfulStatusCode,
    cause?: unknown,
  ) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = "TriggerProcessingError";
  }
}

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function publishTriggerErrorReport(
  context: {
    readonly reviewEvent: ReviewEvent;
    readonly payload: unknown;
    readonly provider: ReviewProvider;
    readonly eventName: string;
  },
  reviewOrchestrationOptions: ServerReviewOrchestrationOptions | undefined,
  runId: string,
  reason: string,
  message: string,
): Promise<void> {
  let publisher: ReviewOutputPublisher | undefined;
  try {
    publisher = (await reviewOrchestrationOptions?.outputPublisherResolver?.(context)) ?? reviewOrchestrationOptions?.outputPublisher;
  } catch (error) {
    console.error(JSON.stringify({
      level: "error",
      msg: "failed to resolve output publisher for trigger error report",
      runId,
      reason,
      error: toErrorMessage(error),
    }));
    return;
  }
  if (!publisher?.publishSummary) {
    return;
  }

  const summary = [
    "## AICodeReviewer trigger processing failed",
    "",
    `- runId: ${runId}`,
    `- provider: ${context.provider}`,
    `- event: ${context.eventName}`,
    `- trigger: ${context.reviewEvent.triggerName}`,
    `- workspace: ${context.reviewEvent.workspaceId}`,
    `- repo: ${context.reviewEvent.repoRef}`,
    `- reason: ${reason}`,
    `- message: ${message}`,
  ].join("\n");

  try {
    await publisher.publishSummary(summary, [], { bypassNoProblemsPolicy: true, skipReconcile: true });
  } catch (error) {
    console.error(JSON.stringify({
      level: "error",
      msg: "failed to publish trigger error report",
      runId,
      reason,
      error: toErrorMessage(error),
    }));
  }
}

export type IssueTriageConfigSource = IssueTriageRuntimeOptions | ((event: ReviewEvent) => IssueTriageRuntimeOptions | undefined);

function triageForEvent(source: IssueTriageConfigSource | undefined, event: ReviewEvent): IssueTriageRuntimeOptions | undefined {
  const options = typeof source === "function" ? source(event) : source;
  if (!options?.workspacePolicies) return options;
  const policy = options.workspacePolicies[event.workspaceId];
  return policy && (policy.events === undefined || policy.events.includes("issues")) ? options : undefined;
}

export async function runTriggerProcessing(
  provider: ReviewProvider,
  eventName: string,
  decoded: unknown,
  reviewEvent: ReviewEvent,
  reviewPreparationOptions: ServerReviewPreparationOptions | undefined,
  reviewOrchestrationOptions: ServerReviewOrchestrationOptions | undefined,
  issueTriageOptions: IssueTriageConfigSource | undefined,
  /**
   * Identity of the scheduled execution; threaded into orchestration for
   * live-run reporting. `configSnapshotId` pins the admission-time config
   * generation (P4/H08) so every attempt runs one execution plan.
   */
  execution?: { readonly runId: string; readonly attempt?: number; readonly configSnapshotId?: string | null },
): Promise<TriggerProcessingResult> {
  issueTriageOptions = triageForEvent(issueTriageOptions, reviewEvent);
  let triageResult: TriageResult | undefined;
  // The triage client speaks the Gitea/Forgejo API, so only Gitea-family issue
  // events may be triaged through it. Gate on the EVENT provider family rather
  // than a tag derived from trigger kind: a Forgejo trigger is served via the
  // Gitea route (provider "gitea"), so an equality check against the trigger
  // kind would silently skip Forgejo triage. GitHub/GitLab/P4 issues must be
  // skipped, otherwise they are triaged through an incompatible (and often
  // unreachable) Gitea client and surface as `fetch failed`.
  if (
    reviewEvent.targetKind === "issue" &&
    issueTriageOptions &&
    (provider === "gitea" || provider === "forgejo")
  ) {
    try {
      const issueNumber = reviewEvent.changedFiles?.[0];
      if (issueNumber) {
        const repoParts = reviewEvent.repoRef.split("/");
        const owner = repoParts[0];
        const repo = repoParts[1];
        if (owner && repo) {
          const issue = await issueTriageOptions.giteaClient.getIssue(
            owner,
            repo,
            Number(issueNumber),
          );
          const workspacePolicy = issueTriageOptions.workspacePolicies?.[reviewEvent.workspaceId];
          triageResult = await triageIssue(issue, {
            ...issueTriageOptions,
            ...issueTriageOptions.modelOptionsResolver?.(reviewEvent.workspaceId),
            ...(workspacePolicy?.actions ? { actions: workspacePolicy.actions } : {}),
            ...(workspacePolicy?.categoriesClose ? { categoriesClose: workspacePolicy.categoriesClose } : {}),
            ...(workspacePolicy?.dryRun !== undefined ? { dryRun: workspacePolicy.dryRun } : {}),
            ...(workspacePolicy?.customPrompt ? { customPrompt: workspacePolicy.customPrompt } : {}),
          });
        }
      }
    } catch (error) {
      throw new TriggerProcessingError("issue_triage_failed", toErrorMessage(error), 500, error);
    }
  }

  const isIssueEvent = reviewEvent.targetKind === "issue";

  let reviewPreparation;
  if (reviewPreparationOptions && !isIssueEvent) {
    try {
      const changedPaths = [
        ...(reviewPreparationOptions.changedPathsResolver?.({
          reviewEvent,
          payload: decoded,
          provider,
          eventName,
        }) ?? reviewEvent.changedFiles ?? []),
      ];
      const sourceRoot = reviewPreparationOptions.sourceRootResolver(reviewEvent);

      if (sourceRoot) {
        const taskContext = reviewPreparationOptions.taskContextBuilder?.(
          reviewEvent,
          changedPaths,
        );
        const prepared = await prepareReviewPrompt({
          reviewEvent,
          sourceRoot,
          changedPaths,
          baseSystemPrompt: reviewPreparationOptions.baseSystemPrompt,
          ...(reviewPreparationOptions.operatorOverrides
            ? { operatorOverrides: reviewPreparationOptions.operatorOverrides }
            : {}),
          ...(reviewPreparationOptions.memoryHints
            ? { memoryHints: reviewPreparationOptions.memoryHints }
            : {}),
          ...(reviewPreparationOptions.maxPromptTokens !== undefined
            ? { maxPromptTokens: reviewPreparationOptions.maxPromptTokens }
            : {}),
          ...(taskContext ? { taskContext } : {}),
        });
        reviewPreparation = summarizePreparedReviewPromptForWebhook(prepared);
      }
    } catch (error) {
      throw new TriggerProcessingError("review_preparation_failed", toErrorMessage(error), 500, error);
    }
  }

  let reviewRun;
  if (reviewOrchestrationOptions && !isIssueEvent) {
    try {
      const result = await runReviewOrchestration(
        {
          reviewEvent,
          payload: decoded,
          provider,
          eventName,
          ...(execution
            ? {
              runId: execution.runId,
              persistReviewLifecycle: true,
              ...(execution.attempt !== undefined ? { attempt: execution.attempt } : {}),
              ...(execution.configSnapshotId !== undefined ? { configSnapshotId: execution.configSnapshotId } : {}),
            }
            : {}),
        },
        reviewOrchestrationOptions,
      );
      reviewRun = summarizeReviewOrchestrationForWebhook(result);
    } catch (error) {
      const reason = error instanceof Error && error.name === "AgentContextOverflowError"
        ? "context_overflow"
        : error instanceof LlmFallbackExhaustedError && isContextOverflowError(error.lastError)
          ? "context_overflow"
          : "review_orchestration_failed";
      throw new TriggerProcessingError(reason, toErrorMessage(error), 500, error);
    }
  }

  let outcome: TriggerOutcome;
  let skipReason: string | undefined;
  if (triageResult) {
    outcome = "triaged";
  } else if (reviewRun) {
    outcome = "reviewed";
  } else if (reviewPreparation) {
    outcome = "prepared";
  } else {
    outcome = "skipped";
    skipReason = resolveTriggerSkipReason(
      reviewEvent,
      provider,
      issueTriageOptions,
      reviewPreparationOptions,
      reviewOrchestrationOptions,
    );
  }

  return {
    outcome,
    ...(skipReason ? { skipReason } : {}),
    ...(reviewPreparation ? { reviewPreparation } : {}),
    ...(reviewRun ? { reviewRun } : {}),
    ...(triageResult ? { triage: triageResult } : {}),
  };
}

function resolveTriggerSkipReason(
  reviewEvent: ReviewEvent,
  provider: ReviewProvider,
  issueTriageOptions: IssueTriageConfigSource | undefined,
  reviewPreparationOptions: ServerReviewPreparationOptions | undefined,
  reviewOrchestrationOptions: ServerReviewOrchestrationOptions | undefined,
): string {
  issueTriageOptions = triageForEvent(issueTriageOptions, reviewEvent);
  if (reviewEvent.targetKind === "issue") {
    const triageEligible = provider === "gitea" || provider === "forgejo";
    if (!triageEligible) {
      return `issue_triage_unsupported_provider:${provider}`;
    }
    if (!issueTriageOptions) {
      return "issue_triage_not_configured";
    }
    return "issue_triage_no_target_ref";
  }
  if (!reviewPreparationOptions && !reviewOrchestrationOptions) {
    return "review_pipeline_not_configured";
  }
  return "no_review_target_resolved";
}

function buildTriggerEventLogFields(reviewEvent: ReviewEvent): Record<string, unknown> {
  const fields: Record<string, unknown> = {
    targetKind: reviewEvent.targetKind,
    action: reviewEvent.reason,
  };
  const issueNumber = reviewEvent.targetKind === "issue" ? reviewEvent.changedFiles?.[0] : undefined;
  if (issueNumber !== undefined) {
    fields.number = issueNumber;
  }
  if (reviewEvent.title) fields.title = reviewEvent.title;
  if (reviewEvent.url) fields.url = reviewEvent.url;
  if (reviewEvent.labels?.length) fields.labels = reviewEvent.labels;
  if (reviewEvent.headSha) fields.headSha = reviewEvent.headSha;
  if (reviewEvent.baseSha) fields.baseSha = reviewEvent.baseSha;
  if (reviewEvent.branch) fields.branch = reviewEvent.branch;
  if (reviewEvent.author?.username) fields.author = reviewEvent.author.username;
  if (reviewEvent.author?.email) fields.authorEmail = reviewEvent.author.email;
  return fields;
}

function recordCompletedReviewRun(
  metrics: AicrMetrics,
  reviewRun: NonNullable<TriggerProcessingResult["reviewRun"]>,
  durationMs: number,
): void {
  recordReviewResult(metrics, {
    status: reviewRun.status,
    problemCount: reviewRun.problemCount,
    durationMs,
  });
}

async function saveCompletedRunSnapshot(
  runsDir: string | undefined,
  runId: string,
  reviewEvent: ReviewEvent,
  reviewRun: NonNullable<TriggerProcessingResult["reviewRun"]>,
): Promise<void> {
  if (!runsDir) {
    return;
  }

  try {
    await saveRunSnapshot(runsDir, {
      runId,
      timestamp: new Date().toISOString(),
      reviewEvent,
      reviewRun,
      ...(reviewRun.configVersion ? { configVersion: reviewRun.configVersion } : {}),
    });
  } catch (err: unknown) {
    console.warn(JSON.stringify({
      level: "warn",
      msg: "failed to save run snapshot",
      runId,
      error: toErrorMessage(err),
    }));
  }
}

export async function persistReviewRunToStore(
  store: StoreDb | undefined,
  runId: string,
  reviewEvent: ReviewEvent,
  reviewRun: NonNullable<TriggerProcessingResult["reviewRun"]>,
  durationMs: number,
  startMs: number,
  options: { strict?: boolean; idempotent?: boolean } = {},
): Promise<void> {
  if (!store) return;
  try {
    const status = reviewRun.status === "published"
      ? "succeeded"
      : reviewRun.status === "skipped"
        ? "skipped"
        : "skipped";
    const insert = (db: StoreDb, run: Parameters<typeof insertReviewRunOnce>[1]) => insertReviewRunOnce(db, run, true);
    // Replace active/restart placeholders in the same accounting transaction.
    // Terminal cancellation remains authoritative over a late result.
    await insert(store, {
      id: runId,
      reviewEventJson: JSON.stringify(reviewEvent),
      eventId: runId,
      workspaceId: reviewEvent.workspaceId,
      triggerName: reviewEvent.triggerName ?? null,
      repoRef: reviewEvent.repoRef ?? null,
      provider: reviewRun.model?.providerId ?? null,
      providerModel: reviewRun.model?.modelId ?? null,
      status,
      startedAt: new Date(startMs),
      finishedAt: new Date(startMs + durationMs),
      durationMs,
      problemCount: reviewRun.problemCount,
      summaryCount: reviewRun.summaryCount,
      dispatchCount: reviewRun.dispatchCount,
      skipReason: reviewRun.skipReason ?? (reviewRun.status === "dry_run" ? "dry_run" : null),
      compressed: reviewRun.compressed ?? null,
      originalTokenEstimate: reviewRun.originalTokenEstimate ?? null,
      compressedTokenEstimate: reviewRun.compressedTokenEstimate ?? null,
      promptTokenEstimate: reviewRun.promptTokenEstimate,
      diffFileCount: reviewRun.diffFileCount ?? null,
      changedFileCount: reviewRun.changedFileCount ?? null,
      targetKind: reviewEvent.targetKind ?? null,
      targetUrl: reviewEvent.url ?? null,
      branch: reviewEvent.branch ?? null,
      headSha: reviewRun.headSha ?? reviewEvent.headSha ?? null,
      vcsKind: reviewRun.vcsKind ?? vcsKindForProvider(reviewEvent.provider) ?? null,
      headCommittedAt: reviewRun.headCommittedAt ? new Date(reviewRun.headCommittedAt) : null,
      codeMetrics: {
        filesChanged: reviewRun.changedFileCount,
        filesAnalyzed: reviewRun.diffFileCount,
      },
      llmUsages: reviewRun.model ? [{
        providerId: reviewRun.model.providerId,
        modelId: reviewRun.model.modelId,
        // Prefer real provider-reported usage; absent for agent runs without parseable
        // step-finish events, in which case the store falls back to 0 and the dashboard
        // surfaces promptTokenEstimate separately rather than mixing it in here.
        ...(reviewRun.llmUsage?.promptTokens !== undefined ? { tokensIn: reviewRun.llmUsage.promptTokens } : {}),
        ...(reviewRun.llmUsage?.completionTokens !== undefined ? { tokensOut: reviewRun.llmUsage.completionTokens } : {}),
        ...(reviewRun.llmUsage?.totalTokens !== undefined ? { tokensTotal: reviewRun.llmUsage.totalTokens } : {}),
        ...(reviewRun.llmUsage?.cachedPromptTokens !== undefined ? { cachedTokens: reviewRun.llmUsage.cachedPromptTokens } : {}),
        ...(reviewRun.llmUsage?.cacheCreationTokens !== undefined ? { cacheCreationTokens: reviewRun.llmUsage.cacheCreationTokens } : {}),
        ...(reviewRun.estimatedCostUsd !== undefined ? { costUsd: reviewRun.estimatedCostUsd } : {}),
        ...(reviewRun.requestCount !== undefined ? { requestCount: reviewRun.requestCount } : {}),
        ...(reviewRun.retryCount !== undefined ? { retryCount: reviewRun.retryCount } : {}),
        ...(reviewRun.fallbackCount !== undefined ? { fallbackCount: reviewRun.fallbackCount } : {}),
      }] : [],
    });
  } catch (err: unknown) {
    if (options.strict) throw err;
    console.warn(JSON.stringify({
      level: "warn",
      msg: "failed to persist review run to store",
      runId,
      error: toErrorMessage(err),
    }));
  }
}

export async function persistFailedRunToStore(
  store: StoreDb | undefined,
  runId: string,
  reviewEvent: ReviewEvent,
  durationMs: number,
  startMs: number,
  error: unknown,
): Promise<void> {
  if (!store) return;
  try {
    const cancelled = error instanceof ReviewCancelledError
      || error instanceof TriggerProcessingError && error.cause instanceof ReviewCancelledError;
    await insertReviewRunOnce(store, {
      id: runId,
      reviewEventJson: JSON.stringify(reviewEvent),
      eventId: runId,
      workspaceId: reviewEvent.workspaceId,
      triggerName: reviewEvent.triggerName ?? null,
      repoRef: reviewEvent.repoRef ?? null,
      provider: null,
      providerModel: null,
      status: cancelled ? "cancelled" : "failed",
      startedAt: new Date(startMs),
      finishedAt: new Date(startMs + durationMs),
      durationMs,
      error: toErrorMessage(error),
      targetKind: reviewEvent.targetKind ?? null,
      targetUrl: reviewEvent.url ?? null,
      branch: reviewEvent.branch ?? null,
      headSha: reviewEvent.headSha ?? null,
      vcsKind: vcsKindForProvider(reviewEvent.provider) ?? null,
    }, true);
  } catch (err: unknown) {
    console.warn(JSON.stringify({
      level: "warn",
      msg: "failed to persist failed run to store",
      runId,
      error: toErrorMessage(err),
    }));
  }
}

/**
 * Terminal auto-commit rejection marker (e.g. `review.max_patch_bytes`
 * exceeded after the automatic recovery): persists a failed run row so the
 * dashboard's Recent Runs shows the rejection reason. Insert-once keeps a
 * previously recorded outcome authoritative; a manual admin re-arm deletes
 * the marker so the retried execution can record its own result.
 */
export async function persistRejectedAutoCommitRun(
  store: StoreDb | undefined,
  runId: string,
  reviewEvent: ReviewEvent,
  attempt: number,
  error: string,
): Promise<void> {
  if (!store) return;
  try {
    // Atomically replace the in-flight marker with its rejection outcome.
    await insertReviewRunOnce(store, {
      id: runId,
      reviewEventJson: JSON.stringify(reviewEvent),
      eventId: runId,
      workspaceId: reviewEvent.workspaceId,
      triggerName: reviewEvent.triggerName ?? null,
      repoRef: reviewEvent.repoRef ?? null,
      provider: null,
      providerModel: null,
      status: "failed" as const,
      attempt,
      startedAt: new Date(),
      finishedAt: new Date(),
      error: error.slice(0, 500),
      targetKind: reviewEvent.targetKind ?? null,
      targetUrl: reviewEvent.url ?? null,
      branch: reviewEvent.branch ?? null,
      headSha: reviewEvent.headSha ?? null,
      vcsKind: vcsKindForProvider(reviewEvent.provider) ?? null,
    }, true);
  } catch (err: unknown) {
    console.warn(JSON.stringify({
      level: "warn",
      msg: "failed to persist rejected auto-commit run",
      runId,
      error: toErrorMessage(err),
    }));
  }
}

function computeBackoff(
  baseMs: number,
  maxMs: number,
  attempt: number,
  kind: "exponential" | "linear" | "constant",
  jitter: boolean,
): number {
  let delay: number;
  if (kind === "exponential") {
    delay = baseMs * Math.pow(2, attempt - 1);
  } else if (kind === "linear") {
    delay = baseMs * attempt;
  } else {
    delay = baseMs;
  }
  if (jitter) {
    delay = delay * (0.5 + Math.random() * 0.5);
  }
  return Math.min(Math.round(delay), maxMs);
}

/**
 * Reply on the PR/MR when a comment-command review is deferred by the
 * execution window, telling the requester when the run will start. Uses the
 * same output-publisher channel as trigger error reports; failures only log.
 */
async function publishDeferralNotice(
  context: {
    readonly reviewEvent: ReviewEvent;
    readonly payload: unknown;
    readonly provider: ReviewProvider;
    readonly eventName: string;
  },
  reviewOrchestrationOptions: ServerReviewOrchestrationOptions | undefined,
  runId: string,
  resumeAtMs: number,
  timezone: string | undefined,
): Promise<void> {
  let publisher: ReviewOutputPublisher | undefined;
  try {
    publisher = (await reviewOrchestrationOptions?.outputPublisherResolver?.(context)) ?? reviewOrchestrationOptions?.outputPublisher;
  } catch (error) {
    console.error(JSON.stringify({
      level: "error",
      msg: "failed to resolve output publisher for deferral notice",
      runId,
      error: toErrorMessage(error),
    }));
    return;
  }
  if (!publisher?.publishSummary) {
    return;
  }

  const resumeAt = new Date(resumeAtMs);
  const summary = [
    "## AICodeReviewer review deferred",
    "",
    "This review request was received outside the configured execution window and will start at the next allowed instant.",
    "",
    `- scheduled start: ${resumeAt.toISOString()}${timezone ? ` (${timezone})` : ""}`,
    `- runId: ${runId}`,
    `- provider: ${context.provider}`,
    `- event: ${context.eventName}`,
    `- trigger: ${context.reviewEvent.triggerName}`,
    `- workspace: ${context.reviewEvent.workspaceId}`,
    `- repo: ${context.reviewEvent.repoRef}`,
  ].join("\n");

  try {
    await publisher.publishSummary(summary, [], { bypassNoProblemsPolicy: true, skipReconcile: true });
  } catch (error) {
    console.error(JSON.stringify({
      level: "error",
      msg: "failed to publish deferral notice",
      runId,
      error: toErrorMessage(error),
    }));
  }
}

/** Node setTimeout clamps delays above the signed 32-bit range; stay below. */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

/**
 * Clamp a planned timer delay so the attempt starts inside the workspace
 * execution window. A planned instant that is already allowed is returned
 * unchanged; otherwise the attempt waits for the next window to open. The
 * schedule is consulted only through this helper, so the retry path and the
 * first-attempt path share one gate.
 */
function clampDelayToExecutionWindow(
  schedule: CompiledWeeklySchedule | undefined,
  plannedDelayMs: number,
  now: number,
): { delayMs: number; resumeAt: number; deferred: boolean } {
  const plannedAt = now + Math.max(0, plannedDelayMs);
  if (!schedule) {
    return { delayMs: Math.max(0, plannedDelayMs), resumeAt: plannedAt, deferred: false };
  }
  const resumeAt = nextAllowedInstant(schedule, plannedAt);
  return {
    delayMs: Math.min(Math.max(0, resumeAt - now), MAX_TIMER_DELAY_MS),
    resumeAt,
    deferred: resumeAt > plannedAt,
  };
}

export type TriggerDisposition = "scheduled" | "deduplicated" | "deferred";

export interface TriggerSchedulingResult {
  readonly runId: string;
  readonly disposition: TriggerDisposition;
  /** Next allowed instant (ms epoch) when disposition is "deferred". */
  readonly resumeAt?: number;
}

export interface TriggerSchedulingExtras {
  readonly getExecutionSchedule?: (workspaceId: string, targetKind?: string) => CompiledWeeklySchedule | undefined;
  readonly deferralManager?: ReviewDeferralManager;
  /**
   * Internal: set when re-entering from a fired deferral timer. The window
   * clamp still applies (a window that closed during a process pause simply
   * re-defers), but the comment-command deferral notice is not re-published.
   */
  readonly deferralResume?: boolean;
  /**
   * Admission-time execution config snapshot pin (P4/H08). The async path
   * captures it when the webhook is accepted; every attempt and the dedup
   * replay execute against this generation. New deferrals persist this pin through
   * restart; legacy envelopes remain unpinned until their migration.
   */
  readonly configSnapshotId?: string | null;
  readonly runtimeConfig?: RuntimeConfigManager;
  readonly releaseConfigPin?: () => Promise<void>;
}

async function scheduleTriggerProcessing(
  provider: ReviewProvider,
  eventName: string,
  decoded: unknown,
  reviewEvent: ReviewEvent,
  reviewPreparationOptions: ServerReviewPreparationOptions | undefined,
  reviewOrchestrationOptions: ServerReviewOrchestrationOptions | undefined,
  issueTriageOptions: IssueTriageConfigSource | undefined,
  deduplicator: ReviewDeduplicator | undefined,
  metrics: AicrMetrics,
  runsDir: string | undefined,
  store: StoreDb | undefined,
  triggerRetry?: TriggerRetryConfig,
  extras?: TriggerSchedulingExtras,
): Promise<TriggerSchedulingResult> {
  const manager = extras?.runtimeConfig;
  const generation = manager ? await manager.resolveGeneration(extras?.configSnapshotId ?? null) : undefined;
  const pin = extras?.releaseConfigPin ? null : await manager?.beginSnapshotPin(generation?.snapshotId ?? null);
  const releasePin = extras?.releaseConfigPin ?? (() => manager?.endSnapshotPin(pin ?? null) ?? Promise.resolve());
  const runId = randomUUID();
  const context = { reviewEvent, payload: decoded, provider, eventName };
  // Resolved once per scheduling round; every timer this function arms passes through the window
  // clamp below.
  const readSchedule = () => extras?.getExecutionSchedule?.(reviewEvent.workspaceId, reviewEvent.targetKind);
  const executionSchedule = manager && generation
    ? await manager.withGeneration(generation, async () => readSchedule())
    : readSchedule();
  const initial = clampDelayToExecutionWindow(executionSchedule, 0, Date.now());
  const finishTask = manager?.retainBackgroundTask();
  let pinReleased = false;
  const releaseConfigPin = async (): Promise<void> => {
    if (pinReleased) return;
    pinReleased = true;
    try { await releasePin(); } finally { finishTask?.(); }
  };

  // Persist outside-window arrivals even when another review is still
  // running. Waiting must not acquire or release that run's dedup ownership.
  if (deduplicator && !(initial.deferred && extras?.deferralManager)) {
    const dedupKey = deduplicator.computeKey(reviewEvent);
    const canSchedule = deduplicator.trySchedule(reviewEvent);
    if (!canSchedule) {
      deduplicator.setPending({ provider, eventName, decoded, reviewEvent, configSnapshotId: generation?.snapshotId ?? extras?.configSnapshotId ?? null, releaseConfigPin });
      console.info(JSON.stringify({
        level: "info",
        msg: "trigger processing deduplicated: same target already running, queued for re-review",
        runId,
        dedupKey,
        provider,
        eventName,
        triggerName: reviewEvent.triggerName,
        workspaceId: reviewEvent.workspaceId,
        repoRef: reviewEvent.repoRef,
        ...buildTriggerEventLogFields(reviewEvent),
      }));
      return { runId, disposition: "deduplicated" };
    }
  }

  console.info(JSON.stringify({
    level: "info",
    msg: "trigger processing scheduled",
    runId,
    provider,
    eventName,
    triggerName: reviewEvent.triggerName,
    workspaceId: reviewEvent.workspaceId,
    repoRef: reviewEvent.repoRef,
    ...buildTriggerEventLogFields(reviewEvent),
  }));

  // queue.retry follows the pinned generation (merged file+database config);
  // the static bootstrap value is only the no-manager file-only fallback.
  const effectiveRetry = generation !== undefined ? resolveTriggerRetryConfig(generation.config) : triggerRetry;
  const maxAttempts = effectiveRetry?.attempts ?? 3;
  const backoffBaseMs = effectiveRetry?.backoff?.base_ms ?? 5000;
  const backoffMaxMs = effectiveRetry?.backoff?.max_ms ?? 60000;
  const backoffKind = effectiveRetry?.backoff?.kind ?? "exponential";
  const backoffJitter = effectiveRetry?.backoff?.jitter ?? true;

  function onCompleted(): void {
    void releaseConfigPin().catch((error: unknown) => console.warn(admissionUnavailableReason(error)));
    if (!deduplicator) return;
    const pending = deduplicator.markCompleted(reviewEvent);
    if (pending) {
      void scheduleTriggerProcessing(
        pending.provider,
        pending.eventName,
        pending.decoded,
        pending.reviewEvent,
        reviewPreparationOptions,
        reviewOrchestrationOptions,
        issueTriageOptions,
        deduplicator,
        metrics,
        runsDir,
        store,
        triggerRetry,
        { ...extras, configSnapshotId: pending.configSnapshotId ?? null, ...(pending.releaseConfigPin ? { releaseConfigPin: pending.releaseConfigPin } : {}) },
      ).catch((error: unknown) => console.warn(admissionUnavailableReason(error)));
    }
  }

  function runAttempt(attemptNumber: number): void {
    const pool = reviewOrchestrationOptions?.executionConcurrency;
    const attempt = pool ? pool.run(reviewEvent.workspaceId, () => runAdmittedAttempt(attemptNumber)) : runAdmittedAttempt(attemptNumber);
    void attempt.catch((error: unknown) => {
      console.warn(admissionUnavailableReason(error));
      onCompleted();
    });
  }

  async function runAdmittedAttempt(attemptNumber: number): Promise<void> {
    // Timers may fire after a pause or clock adjustment. Check the actual
    // start instant too, including retries and the no-manager fallback.
    const windowed = clampDelayToExecutionWindow(executionSchedule, 0, Date.now());
    if (windowed.deferred) {
      if (attemptNumber === 1 && extras?.deferralManager) {
        void extras.deferralManager.defer({ provider, eventName, decoded, reviewEvent, configSnapshotId: generation?.snapshotId ?? extras.configSnapshotId ?? null }, windowed.resumeAt, manager?.mode === "database")
          .then(onCompleted).catch(() => setTimeout(() => runAttempt(attemptNumber), 5000));
      } else {
        setTimeout(() => runAttempt(attemptNumber), windowed.delayMs);
      }
      return;
    }
    const startMs = Date.now();
    const processAttempt = () => runTriggerProcessing(
      provider,
      eventName,
      decoded,
      reviewEvent,
      reviewPreparationOptions,
      reviewOrchestrationOptions,
      issueTriageOptions,
      {
        runId,
        attempt: attemptNumber,
        ...(extras?.configSnapshotId !== undefined ? { configSnapshotId: extras.configSnapshotId } : {}),
      },
    );
    const attempt = manager
      ? manager.resolveGeneration(extras?.configSnapshotId ?? null).then((generation) => manager.withGeneration(generation, processAttempt))
      : processAttempt();
    return attempt.then(async (result) => {
      const durationMs = Date.now() - startMs;
      if (result.reviewRun) {
        recordCompletedReviewRun(metrics, result.reviewRun, durationMs);
        await saveCompletedRunSnapshot(runsDir, runId, reviewEvent, result.reviewRun);
        await persistReviewRunToStore(store, runId, reviewEvent, result.reviewRun, durationMs, startMs);
      }
      console.info(JSON.stringify({
        level: "info",
        msg: result.outcome === "skipped"
          ? "trigger processing skipped"
          : "trigger processing completed",
        runId,
        provider,
        eventName,
        triggerName: reviewEvent.triggerName,
        workspaceId: reviewEvent.workspaceId,
        repoRef: reviewEvent.repoRef,
        outcome: result.outcome,
        ...(result.skipReason ? { skipReason: result.skipReason } : {}),
        ...buildTriggerEventLogFields(reviewEvent),
        ...(result.reviewRun ? { reviewRun: result.reviewRun } : {}),
        ...(result.triage ? { triage: result.triage } : {}),
      }));
      onCompleted();
    }).catch(async (error) => {
      const durationMs = Date.now() - startMs;
      const reason = error instanceof TriggerProcessingError ? error.reason : "trigger_processing_failed";
      const message = toErrorMessage(error);
      // TriggerProcessingError.status is the local webhook response status, not
      // an upstream IO status. Classify the preserved cause and use the message
      // only for legacy/custom errors that have no cause.
      const retryTarget = error instanceof TriggerProcessingError
        ? error.cause ?? new Error(error.message)
        : error;
      const retryable = reason !== "context_overflow"
        && isTransientIoError(retryTarget);

      if (retryable && attemptNumber < maxAttempts) {
        const backoffMs = computeBackoff(backoffBaseMs, backoffMaxMs, attemptNumber, backoffKind, backoffJitter);
        // Retries start new work: clamp the planned backoff to the execution
        // window instead of letting a window close mid-retry-chain.
        const windowed = clampDelayToExecutionWindow(executionSchedule, backoffMs, Date.now());
        console.warn(JSON.stringify({
          level: "warn",
          msg: "trigger processing failed, retrying",
          runId,
          attempt: attemptNumber,
          maxAttempts,
          nextRetryInMs: windowed.delayMs,
          ...(windowed.deferred
            ? { windowDeferred: true, resumeAt: new Date(windowed.resumeAt).toISOString() }
            : {}),
          provider,
          eventName,
          triggerName: reviewEvent.triggerName,
          workspaceId: reviewEvent.workspaceId,
          repoRef: reviewEvent.repoRef,
          ...buildTriggerEventLogFields(reviewEvent),
          reason,
          error: message,
        }));
        setTimeout(() => runAttempt(attemptNumber + 1), windowed.delayMs);
        return;
      }

      recordReviewResult(metrics, { status: "failed", durationMs });
      await persistFailedRunToStore(store, runId, reviewEvent, durationMs, startMs, error);
      console.error(JSON.stringify({
        level: "error",
        msg: "trigger processing failed",
        runId,
        provider,
        eventName,
        triggerName: reviewEvent.triggerName,
        workspaceId: reviewEvent.workspaceId,
        repoRef: reviewEvent.repoRef,
        ...buildTriggerEventLogFields(reviewEvent),
        reason,
        error: message,
        ...(attemptNumber > 1 ? { attempts: attemptNumber } : {}),
      }));
      await publishTriggerErrorReport(context, reviewOrchestrationOptions, runId, reason, message);
      onCompleted();
    });
  }

  if (initial.deferred) {
    console.info(JSON.stringify({
      level: "info",
      msg: "trigger processing deferred by execution window",
      runId,
      deferMs: initial.delayMs,
      resumeAt: new Date(initial.resumeAt).toISOString(),
      provider,
      eventName,
      triggerName: reviewEvent.triggerName,
      workspaceId: reviewEvent.workspaceId,
      repoRef: reviewEvent.repoRef,
      ...buildTriggerEventLogFields(reviewEvent),
    }));
    // Persist (or memorize) through the deferral manager when available so a
    // restart can recover the pending run; otherwise the bare timer below is
    // the pre-persistence in-memory behavior.
    if (extras?.deferralManager) {
      try {
        await extras.deferralManager.defer({ provider, eventName, decoded, reviewEvent, configSnapshotId: generation?.snapshotId ?? extras.configSnapshotId ?? null }, initial.resumeAt, manager?.mode === "database");
      } finally { await releaseConfigPin(); }
    } else {
      setTimeout(() => runAttempt(1), initial.delayMs);
    }
    // A comment-command review is an explicit user request: reply on the
    // PR/MR with the scheduled start so the requester is not left guessing.
    // Resumed deferrals already notified on first receipt.
    if (!extras?.deferralResume && reviewEvent.reason.endsWith(":comment_review")) {
      await publishDeferralNotice(context, reviewOrchestrationOptions, runId, initial.resumeAt, executionSchedule?.timezone);
    }
    return { runId, disposition: "deferred", resumeAt: initial.resumeAt };
  }
  // A fresh in-window event supersedes any deferral still pending for the
  // same target: this execution reviews the newest state.
  extras?.deferralManager?.cancel(reviewEvent);
  setTimeout(() => runAttempt(1), 0);

  return { runId, disposition: "scheduled" };
}

async function handleReviewOrchestration(
  c: Context,
  provider: ReviewProvider,
  eventName: string,
  decoded: unknown,
  reviewEvent: ReviewEvent,
  reviewPreparationOptions: ServerReviewPreparationOptions | undefined,
  reviewOrchestrationOptions: ServerReviewOrchestrationOptions | undefined,
  issueTriageOptions: IssueTriageConfigSource | undefined,
  asyncTriggers: boolean,
  deduplicator: ReviewDeduplicator | undefined,
  runsDir: string | undefined,
  metrics: AicrMetrics,
  store: StoreDb | undefined,
  triggerRetry?: TriggerRetryConfig,
  autoCommit?: AutoCommitAcceptor,
  getExecutionSchedule?: (workspaceId: string, targetKind?: string) => CompiledWeeklySchedule | undefined,
  deferralManager?: ReviewDeferralManager,
  getAutoCommitBranches?: (workspaceId: string) => readonly string[] | undefined,
  getPullRequestTargetBranches?: (workspaceId: string) => readonly string[] | undefined,
  runtimeConfig?: RuntimeConfigManager,
): Promise<Response> {
  // The dispatcher middleware fixed this request's generation before profile
  // lookup and authentication. Never refresh it after an async translation.
  const generation = runtimeConfig?.current();
  const configSnapshotId = generation?.snapshotId ?? null;
  const active = generation?.config;
  const excluded = active?.workspaces.instances[reviewEvent.workspaceId]?.review?.exclude_branches
    ?? active?.workspaces.defaults.review?.exclude_branches ?? active?.review.exclude_branches;
  // Exact exclusions take precedence over the allowlists at the same admission boundary.
  // Branch allowlist gate for automatic commit events: a workspace that
  // resolves `review.auto_commit.include_branches` only accepts receipts for
  // the listed branches. The check runs before persistence so off-branch
  // pushes leave no receipts behind; PR/issue/comment flows are unaffected,
  // and branchless hooks (P4/SVN) cannot be misclassified.
  if (isAutomaticCommitEvent(reviewEvent, eventName) && reviewEvent.branch) {
    const watchedBranches = getAutoCommitBranches?.(reviewEvent.workspaceId);
    if (excluded?.includes(reviewEvent.branch) || (watchedBranches?.length && !watchedBranches.includes(reviewEvent.branch))) {
      recordWebhookEvent(store, {
        provider,
        eventName,
        decision: "ignored",
        reason: "branch_not_watched",
        detail: { branch: reviewEvent.branch },
        ...webhookEventFields(reviewEvent),
      }, reviewEvent);
      return c.json({ accepted: false, reason: "branch_not_watched", provider, eventName, branch: reviewEvent.branch }, 200);
    }
  }
  // Target-branch allowlist gate for PR/MR analysis: a workspace that
  // resolves `review.pull_request.include_target_branches` only analyzes
  // PRs/MRs whose base branch is listed. The check runs at receive time,
  // before dedup/scheduling, so off-target PRs leave no runs behind; push,
  // issue, and manual flows are unaffected. An unknown target branch
  // (comment-command enrichment failure) fails open so an explicit user
  // command is never dropped by a transient fetch error.
  if (reviewEvent.targetKind === "pull_request" && reviewEvent.targetBranch) {
    const watchedTargetBranches = getPullRequestTargetBranches?.(reviewEvent.workspaceId);
    if (excluded?.includes(reviewEvent.targetBranch) || (watchedTargetBranches?.length && !watchedTargetBranches.includes(reviewEvent.targetBranch))) {
      recordWebhookEvent(store, {
        provider,
        eventName,
        decision: "ignored",
        reason: "target_branch_not_watched",
        detail: { branch: reviewEvent.targetBranch },
        ...webhookEventFields(reviewEvent),
      }, reviewEvent);
      return c.json({ accepted: false, reason: "target_branch_not_watched", provider, eventName, branch: reviewEvent.targetBranch }, 200);
    }
  }
  // Automatic commit events (push/change-commit/post-commit) take the
  // persistent receive path: one bounded write, then 202 with the receipt.
  // PR/issue/comment/manual flows keep the existing direct/async handling.
  if (autoCommit && isAutomaticCommitEvent(reviewEvent, eventName)) {
    try {
      const deliveryId = deliveryIdForProvider(c, provider);
      const result = await autoCommit.accept({
        provider,
        eventName,
        reviewEvent,
        ...(deliveryId ? { deliveryId } : {}),
        configSnapshotId,
        now: Date.now(),
      });
      recordWebhookEvent(store, {
        provider,
        eventName,
        decision: result.duplicate ? "duplicate" : "queued",
        detail: {
          receiptId: result.receipt.receiptId,
          // Eligibility is a lower bound: metadata, earlier batches and
          // capacity can delay execution further.
          notBefore: new Date(clampDelayToExecutionWindow(
            getExecutionSchedule?.(reviewEvent.workspaceId, reviewEvent.targetKind),
            0,
            Math.max(Date.now(), result.receipt.firstAcceptedAt + result.receipt.delaySeconds * 1000),
          ).resumeAt).toISOString(),
        },
        ...webhookEventFields(reviewEvent),
      }, reviewEvent);
      return c.json({
        accepted: true,
        provider,
        eventName,
        reviewEvent,
        processing: {
          mode: "queued",
          // runId is retained as the receive-receipt number (design §7.1);
          // one push may split into several runs and several pushes may
          // merge into one, so it no longer denotes an execution unit.
          runId: result.receipt.receiptId,
          receiptId: result.receipt.receiptId,
          status: result.duplicate ? "duplicate" : "queued",
        },
      }, 202);
    } catch (error) {
      // Persistence failure is a retryable 503 — never a false acceptance.
      recordWebhookEvent(store, {
        provider,
        eventName,
        decision: "rejected",
        reason: "auto_commit_receive_failed",
        detail: { message: toErrorMessage(error) },
        ...webhookEventFields(reviewEvent),
      }, reviewEvent);
      return c.json(
        {
          accepted: false,
          reason: "auto_commit_receive_failed",
          provider,
          eventName,
          message: toErrorMessage(error),
        },
        503,
      );
    }
  }
  if (asyncTriggers) {
    const scheduled = await scheduleTriggerProcessing(
      provider,
      eventName,
      decoded,
      reviewEvent,
      reviewPreparationOptions,
      reviewOrchestrationOptions,
      issueTriageOptions,
      deduplicator,
      metrics,
      runsDir,
      store,
      triggerRetry,
      {
        ...(getExecutionSchedule ? { getExecutionSchedule } : {}),
        ...(deferralManager ? { deferralManager } : {}),
        configSnapshotId,
        ...(runtimeConfig ? { runtimeConfig } : {}),
      },
    );

    if (scheduled.disposition === "deferred") {
      recordWebhookEvent(store, {
        provider,
        eventName,
        decision: "deferred",
        reason: "execution_window",
        detail: {
          runId: scheduled.runId,
          ...(scheduled.resumeAt ? { resumeAt: new Date(scheduled.resumeAt).toISOString() } : {}),
        },
        ...webhookEventFields(reviewEvent),
      }, reviewEvent);
    } else if (scheduled.disposition === "deduplicated") {
      recordWebhookEvent(store, {
        provider,
        eventName,
        decision: "deduplicated",
        detail: { runId: scheduled.runId },
        ...webhookEventFields(reviewEvent),
      }, reviewEvent);
    } else {
      recordWebhookEvent(store, {
        provider,
        eventName,
        decision: "executed",
        detail: { mode: "background", runId: scheduled.runId },
        ...webhookEventFields(reviewEvent),
      }, reviewEvent);
    }

    return c.json({
      accepted: true,
      provider,
      eventName,
      reviewEvent,
      processing: {
        mode: "background",
        runId: scheduled.runId,
        status: scheduled.disposition,
        ...(scheduled.resumeAt ? { resumeAt: new Date(scheduled.resumeAt).toISOString() } : {}),
      },
    }, 202);
  }

  const runId = randomUUID();
  const startMs = Date.now();
  let result: TriggerProcessingResult;
  try {
    const process = () => runTriggerProcessing(
      provider,
      eventName,
      decoded,
      reviewEvent,
      reviewPreparationOptions,
      reviewOrchestrationOptions,
      issueTriageOptions,
      { runId, attempt: 1, configSnapshotId },
    );
    result = reviewOrchestrationOptions?.executionConcurrency
      ? await reviewOrchestrationOptions.executionConcurrency.run(reviewEvent.workspaceId, process)
      : await process();
  } catch (error) {
    const durationMs = Date.now() - startMs;
    recordReviewResult(metrics, { status: "failed", durationMs });
    const reason = error instanceof TriggerProcessingError ? error.reason : "trigger_processing_failed";
    const status = error instanceof TriggerProcessingError ? error.status : 500;
    if (reviewOrchestrationOptions?.runWithReviewDag && reviewEvent.targetKind !== "issue") {
      await persistFailedRunToStore(store, runId, reviewEvent, durationMs, startMs, error);
    }
    recordWebhookEvent(store, {
      provider,
      eventName,
      decision: "rejected",
      reason,
      detail: { mode: "inline", runId, message: toErrorMessage(error) },
      ...webhookEventFields(reviewEvent),
    }, reviewEvent);
    return c.json(
      {
        accepted: false,
        reason,
        provider,
        eventName,
        message: toErrorMessage(error),
      },
      status,
    );
  }

  const durationMs = Date.now() - startMs;
  if (result.reviewRun) {
    recordCompletedReviewRun(metrics, result.reviewRun, durationMs);
    await saveCompletedRunSnapshot(runsDir, runId, reviewEvent, result.reviewRun);
    await persistReviewRunToStore(store, runId, reviewEvent, result.reviewRun, durationMs, startMs);
  }

  recordWebhookEvent(store, {
    provider,
    eventName,
    decision: "executed",
    detail: { mode: "inline", runId, outcome: result.outcome },
    ...webhookEventFields(reviewEvent),
  }, reviewEvent);

  return c.json({
    accepted: true,
    provider,
    reviewEvent,
    ...result,
  }, 202);
}

/** Call after the HTTP listener has drained its accepted requests. */
export async function closeServerApp(options: ServerAppOptions): Promise<void> {
  await options.closeAutoCommit?.();
  options.closeImReplies?.();
  options.imDirectory?.dispose();
  await options.sessionStore?.close();
  if (options.store) {
    await drainWebhookEventWrites(options.store);
    await closeStoreDb(options.store);
  }
}

export function createServerApp(options: ServerAppOptions = {}): Hono {
  const app = new Hono();
  const pathPrefix = options.pathPrefix ? normalizePathPrefix(options.pathPrefix) : undefined;

  if (pathPrefix) {
    registerPathPrefixedDashboardRedirects(app, pathPrefix);
    app.route(pathPrefix, createRoutedApp(options));
  } else {
    mountRoutes(app, options);
  }

  return app;
}

function normalizePathPrefix(pathPrefix: string): string {
  const normalized = pathPrefix.startsWith("/") ? pathPrefix : `/${pathPrefix}`;
  const trimmed = normalized.replace(/\/+$/u, "");
  return trimmed || "/";
}

function registerPathPrefixedDashboardRedirects(app: Hono, pathPrefix: string): void {
  if (pathPrefix === "/") {
    return;
  }

  const dashboardPath = `${pathPrefix}/dashboard`;
  app.get("/", (c) => c.redirect(dashboardPath));
  app.get("/dashboard", (c) => c.redirect(dashboardPath));
}

function registerDashboardRoutes(app: Hono, options: ServerAppOptions): void {
  const dashboardHtml = getDashboardHtml({ enabled: Boolean(options.observability) });
  app.get("/dashboard", (c) => c.html(dashboardHtml));
  app.get("/", (c) => c.html(dashboardHtml));
  app.get("/dashboard/favicon.svg", (c) => c.body(getDashboardIconSvg(), 200, {
    "Content-Type": "image/svg+xml; charset=utf-8",
    "Cache-Control": "public, max-age=3600",
  }));
  app.on("GET", ["/dashboard/i18n.js", "/dashboard/client/:name"], (c) => {
    const asset = getDashboardClientAsset(c.req.param("name") ?? "i18n.js");
    if (asset === null) return c.json({ error: "not_found" }, 404);
    return c.body(asset.content, 200, { "Content-Type": asset.contentType, "Cache-Control": "no-store" });
  });
}

function createRoutedApp(options: ServerAppOptions): Hono {
  const sub = new Hono();
  mountRoutes(sub, options);
  return sub;
}

function mountRoutes(app: Hono, options: ServerAppOptions): void {
  const asyncTriggers = options.asyncTriggers ?? false;
  const metrics = options.metrics ?? globalMetrics;

  app.get("/healthz", (c) => c.text("ok"));
  app.get("/readyz", async (c) => {
    try {
      await options.runtimeConfig?.admission();
      return c.text("ready");
    } catch {
      return c.text("configuration unavailable", 503);
    }
  });
  app.get("/metrics", async (c) => {
    const legacy = options.searchMetrics?.();
    const shared = await options.reviewMetricsPrometheus?.();
    const search = [legacy, shared].filter(Boolean).join("\n");
    const metricsText = formatPrometheusMetrics(metrics);
    return c.text(search ? `${metricsText}\n\n${search}\n` : metricsText);
  });
  registerDashboardRoutes(app, options);
  if (options.reviewApi) app.route("/", createReviewApi(options.reviewApi));
  if (options.observability) {
    const observabilityApi = createObservabilityApi({
      ...options.observability,
      ...(options.autoCommitStore ? { autoCommitStore: options.autoCommitStore } : {}),
      ...(options.liveRuns ? { liveRuns: options.liveRuns } : {}),
      ...(options.runtimeConfig ? { currentConfigSnapshotId: () => options.runtimeConfig!.current().snapshotId } : {}),
    });
    app.route("/api/admin", observabilityApi);
  }
  if (options.configApi) {
    // P5: config management rides the admin Bearer surface but never the
    // stats store — admin auth + config backend are the only prerequisites.
    app.route("/api/admin/config", createConfigApi(options.configApi));
    app.route("/api/admin/pi", createPiCatalogApi({ config: options.configApi.adminAuth, sessions: options.configApi.sessionStore }));
  }

  if (options.auth) {
    const authMiddleware = createAuthMiddleware(options.auth);
    app.use("/triggers/*", authMiddleware);
  }

  if (options.imCallbacks) {
    // Platform-authenticated routes: no admin session, no API key. The
    // connection table and secrets come from the resolved config inside the
    // handler; admission failures surface as 503 for the platform to retry.
    registerImCallbackRoutes(app, options.imCallbacks);
  }
  if (options.runtimeConfig) {
    const manager = options.runtimeConfig;
    for (const path of ["/webhooks/*", "/triggers/*"]) {
      app.use(path, async (c, next) => {
        let generation;
        try {
          generation = await manager.admission();
        } catch (error) {
          return c.json({ accepted: false, reason: "config_unavailable", message: admissionUnavailableReason(error) }, 503);
        }
        try {
          return await manager.withGeneration(generation, next);
        } catch (error) {
          // Only configuration failures are 503 config_unavailable; a
          // downstream handler bug must surface as a 500 via the global
          // error handler, not an invitation for the provider to retry.
          if (!isConfigError(error)) throw error;
          return c.json({ accepted: false, reason: "config_unavailable", message: admissionUnavailableReason(error) }, 503);
        }
      });
    }
  }

  const runsDir = options.runsDir;

  registerGiteaLikeWebhook(
    app,
    "gitea",
    "/webhooks/gitea",
    options.gitea,
    options.reviewPreparation,
    options.reviewOrchestration,
    options.issueTriage,
    asyncTriggers,
    options.deduplicator,
    runsDir,
    metrics,
    options.store,
    options.triggerRetry,
    options.autoCommit,
    options.getExecutionSchedule,
    options.deferralManager,
    options.getAutoCommitBranches,
    options.getPullRequestTargetBranches,
    options.runtimeConfig,
  );
  registerGiteaLikeWebhook(
    app,
    "forgejo",
    "/webhooks/forgejo",
    options.forgejo,
    options.reviewPreparation,
    options.reviewOrchestration,
    options.issueTriage,
    asyncTriggers,
    options.deduplicator,
    runsDir,
    metrics,
    options.store,
    options.triggerRetry,
    options.autoCommit,
    options.getExecutionSchedule,
    options.deferralManager,
    options.getAutoCommitBranches,
    options.getPullRequestTargetBranches,
    options.runtimeConfig,
  );
  registerGenericWebhook(
    app,
    "github",
    "/webhooks/github",
    options.github,
    options.reviewPreparation,
    options.reviewOrchestration,
    options.issueTriage,
    asyncTriggers,
    options.deduplicator,
    runsDir,
    metrics,
    options.store,
    options.triggerRetry,
    options.autoCommit,
    options.getExecutionSchedule,
    options.deferralManager,
    options.getAutoCommitBranches,
    options.getPullRequestTargetBranches,
    options.runtimeConfig,
  );
  registerGenericWebhook(
    app,
    "gitlab",
    "/webhooks/gitlab",
    options.gitlab,
    options.reviewPreparation,
    options.reviewOrchestration,
    options.issueTriage,
    asyncTriggers,
    options.deduplicator,
    runsDir,
    metrics,
    options.store,
    options.triggerRetry,
    options.autoCommit,
    options.getExecutionSchedule,
    options.deferralManager,
    options.getAutoCommitBranches,
    options.getPullRequestTargetBranches,
    options.runtimeConfig,
  );
  registerP4Trigger(
    app,
    options.p4,
    options.reviewPreparation,
    options.reviewOrchestration,
    asyncTriggers,
    options.deduplicator,
    runsDir,
    metrics,
    options.store,
    options.triggerRetry,
    options.autoCommit,
    options.getExecutionSchedule,
    options.deferralManager,
    options.getAutoCommitBranches,
    options.getPullRequestTargetBranches,
    options.runtimeConfig,
  );
  registerSvnTrigger(
    app,
    options.svn,
    options.reviewPreparation,
    options.reviewOrchestration,
    asyncTriggers,
    options.deduplicator,
    runsDir,
    metrics,
    options.store,
    options.triggerRetry,
    options.autoCommit,
    options.getExecutionSchedule,
    options.deferralManager,
    options.getAutoCommitBranches,
    options.getPullRequestTargetBranches,
    options.runtimeConfig,
  );

  // Deferred events resume through the same scheduling path they arrived on,
  // with the window clamp still in force; recovery re-arms whatever a
  // previous process left pending.
  const deferralManager = options.deferralManager;
  if (deferralManager) {
    deferralManager.resumeHandler = async (target) => {
      await scheduleTriggerProcessing(
        target.provider,
        target.eventName,
        target.decoded,
        target.reviewEvent,
        options.reviewPreparation,
        options.reviewOrchestration,
        options.issueTriage,
        options.deduplicator,
        metrics,
        runsDir,
        options.store,
        options.triggerRetry,
        {
          ...(options.getExecutionSchedule ? { getExecutionSchedule: options.getExecutionSchedule } : {}),
          deferralManager,
          deferralResume: true,
          configSnapshotId: target.configSnapshotId ?? null,
          ...(options.runtimeConfig ? { runtimeConfig: options.runtimeConfig } : {}),
        },
      );
    };
    void deferralManager.recover();
  }
}

export {
  formatParsedDiffForPrompt,
  runReviewOrchestration,
  summarizeReviewOrchestrationForWebhook,
} from "./review-orchestrator.js";
export {
  AutoCommitRuntime,
  isAutomaticCommitEvent,
} from "./auto-commit-runtime.js";
export type {
  AutoCommitAcceptor,
  AutoCommitAcceptInput,
  AutoCommitRuntimeOptions,
} from "./auto-commit-runtime.js";
export type {
  DiffCapableVcsAdapter,
  ReviewOrchestrationResult,
  ReviewOrchestrationWebhookSummary,
  ReviewOutputPublisher,
  ReviewOutputPublisherResolver,
  ServerReviewOrchestrationOptions,
} from "./review-orchestrator.js";

export {
  bootstrapServerApp,
  buildSourceRootResolver,
  createLlmClientFromModelSpec,
  createOutputPublisherFromConfig,
  createOutputPublisherResolverFromConfig,
  createSandboxBackendFromConfig,
  createVcsAdapterFromConfig,
  normalizeModelCatalogOverrides,
  resolveAgentAdapterFromConfig,
  resolveGiteaWebhookConfig,
  resolveGenericWebhookConfig,
  resolveGenericWebhookConfigs,
  resolveP4TriggerConfig,
  resolveSvnTriggerConfig,
  resolveModelSpecFromConfig,
} from "./bootstrap.js";
export type { BootstrapServerOptions } from "./bootstrap.js";
export { trustedCheckFile, type TrustedReviewChecks } from "./trusted-review-checks.js";

export { serve, serveAsync } from "./node-serve.js";
export type { ServeOptions } from "./node-serve.js";

export { createWorkspaceRuntime } from "./workspace-runtime.js";
export { listBuiltinSessionEntries, prepareBuiltinSessionFork } from "./builtin-session-navigation.js";
export type { WorkspaceRuntime, WorkspaceRuntimeEvent } from "./workspace-runtime.js";

export type { ObservabilityApiOptions } from "./observability-api.js";
export type { AdminAuthConfig } from "./admin-auth.js";
export {
  resolveAdminAuthConfig,
  createAdminAuthMiddleware,
} from "./admin-auth.js";

export {
  createReviewDeduplicator,
} from "./review-deduplicator.js";
export type {
  ReviewDeduplicator,
  DeduplicationTarget,
} from "./review-deduplicator.js";

export {
  ReviewDeferralManager,
  computeDeferralKey,
} from "./deferral-manager.js";
export type {
  DeferredTriggerTarget,
  DeferralResumeHandler,
  ReviewDeferralManagerOptions,
} from "./deferral-manager.js";
export {
  recordWebhookEvent,
  webhookEventFields,
} from "./webhook-events.js";

export {
  GiteaApiClient,
  triageIssue,
  DEFAULT_TRIAGE_SYSTEM_PROMPT,
} from "./issue-triage.js";
export type {
  GiteaApiClientOptions,
  IssueComment,
  IssueDetails,
  IssueTriageOptions,
  IssueTriageRuntimeOptions,
  IssueRepository,
  TriageDecision,
  TriageResult,
  WorkspaceIssueTriagePolicy,
} from "./issue-triage.js";

export { assertV2RuntimePolicy } from "./v2-runtime-policy.js";

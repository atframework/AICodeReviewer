import { taskBudget } from "./review-recovery.js";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createReviewRouteSelector, type ReviewRoutePromotion } from "./review-route-selection.js";
import { executeShadowReview, maxModelRequestMicros, shadowSourceSchema } from "./review-route-shadow-runtime.js";
import { createReviewRouteShadowWorker } from "./review-route-shadow-worker.js";
import { enqueueBlindAudit, enqueueCandidateShadow, enqueueSpecialistShadow, preparePatchShadow } from "./candidate-shadow.js";
import type { TrustedReviewChecks } from "./trusted-review-checks.js";
import { analysisKey, enqueueFeedbackAnalysis, feedbackBudget, prepareFeedbackAnalysis } from "./feedback-analysis.js";
import { createReviewLongTaskRuntime } from "./review-long-task-runtime.js";
import { createAgentOrchestrationRuntime } from "./agent-orchestration-runtime.js";
import { createAgentFileMemory } from "./agent-file-memory.js";
import { contentHashOf } from "@aicr/core";
import { createReviewMetricsRuntime } from "./review-metrics-runtime.js";
import { createSharedReviewSeries } from "./review-metrics-shared.js";
import { createRoutingStatsReader } from "./routing-route.js";
import { createImprovementReportsReader } from "./improvement-route.js";
import { createQualityReader } from "./review-quality-route.js";
import { OBSERVABILITY_DAY_MS } from "./observability-window.js";
import { createSearchWindowReader } from "./search-observation-route.js";
import { createRoutingSeriesReader } from "./routing-series-route.js";
import { createSearchSeriesReader } from "./search-series-route.js";
import { createSearchObservationCollector } from "./search-observation-collector.js";
import { DEFAULT_BLIND_AUDIT_SAMPLE_RATE, DEFAULT_MAX_ATTEMPTS, DEFAULT_MIN_EFFECTIVE_ROUTING_SAMPLES } from "@aicr/core";

import {
  fixAndValidateMarkdown,
  hashStructured,
  imConnectionIdentityKey,
  isPlainObject,
  createMultiProviderRateLimiter,
  createQueueFromConfig,
  ExecutionConcurrency,
  createReviewEvent,
  resolveHistoryRetention,
  loadSystemPromptTemplate,
  markdownDocumentBody,
  resolveWorkspaceConfig,
  reviewMemoryScope,
  createConfigStoreFromDatabaseConfig,
  resolveConfigSecretSealing,
  resolveSearchTgrepConfig,
  type AppConfig,
  type ConfigStore,
  type ReviewEvent,
} from "@aicr/core";
import {
  createQueueWorker,
  type QueueJobHandler,
  type QueueWorker,
} from "@aicr/core";
import { createAgentAdapter, type AgentAdapter } from "@aicr/agents";
import {
  createChatClientFromModelSpec,
  createResilientChatClient,
  DailyBudgetTracker,
  LlmBudgetExceededError,
  extractModelPricing,
  getModelCatalogBundledSnapshotPath,
  type ChatCompletionClient,
  type ChatCompletionInput,
  type ChatCompletionResult,
  type CompressionConfig,
  type LlmGatewayProviderConfig,
  type LlmGatewayChatClient,
  type LlmGatewayRetryConfig,
  type LlmGatewayBudgetConfig,
  type LlmGatewayFallbackEntry,
  type LlmGatewayPerProviderOverride,
  type ModelPricing,
  type ModelSpec,
  type ModelProviderKind,
} from "@aicr/llm";
import {
  buildAtMentions,
  buildTemplateRepoContext,
  buildTemplateTargetContext,
  isSafeHttpUrl,
  createTemplateResolver,
  createGiteaPullRequestReviewDispatcher,
  createGithubPullRequestReviewDispatcher,
  createGitlabMergeRequestReviewDispatcher,
  createGitlabProblemIssueDispatcher,
  createGiteaIssueDispatcher,
  createGiteaProblemIssueDispatcher,
  createGithubIssueDispatcher,
  createGithubProblemIssueDispatcher,
  createFeishuBotDispatcher,
  type FeishuBotAggregatedOptions,
  createFeishuAppDispatcher,
  FeishuAppClient,
  feishuDirectoryUsers,
  renderFeishuAuthorMention,
  resolveChannelAuthor,
  matchChannelAuthor,
  resolveChannelDirectoryCacheTtlSeconds,
  type ChannelAuthorGuesser,
  type ChannelUser,
  OutputDispatchError,
  PublicationReconciliationError,
  type SocialImClient,
  createWeComBotDispatcher,
  createWeComAppDispatcher,
  type WeComAggregatedOptions,
  memberDirectoryChannelUsers,
  renderMemberDirectoryMention,
  type ProblemResolutionAnalyzer,
  type PublicationJournal,
  type ReviewProblem,
  type DispatchResult,
  toTemplateProblem,
  toBoundedSlackMarkdown,
  toDiscordMarkdown,
  toTelegramMessage,
  buildImIssueLinkSections,
  normalizeSocialImMarkdown,
  resolveAuthorAssignment,
  type AuthorResolutionOptions,
  type MentionChannelKind,
  type TemplateContext,
  type TemplateRepo,
} from "@aicr/outputs";
import {
  createSandboxBackend,
  resolveSandboxKind,
  type SandboxBackend,
  type SandboxKind,
  type SandboxEngine,
} from "@aicr/sandbox";
import {
  createGitVcsAdapter,
  createP4VcsAdapter,
  createSvnVcsAdapter,
  type GitVcsAdapter,
  type ParsedDiff,
  type P4VcsAdapter,
  type SvnVcsAdapter,
  type VcsAdapter,
} from "@aicr/vcs";
import {
  ACTIVE_RUN_STATUSES,
  bindImActionSource,
  closeStoreDb,
  createStoreDb,
  createReviewApiRequestStore,
  createReviewApiGitArtifactStore,
  createReviewApiSessionCheckpointStore,
  createReviewModelRequestStore,
  createReviewLongTaskStore,
  createAgentOrchestrationStore,
  findImReviewRequest,
  createReviewRouteDecisionStore,
  createReviewFeedbackStore,
  type ReviewFeedbackStore,
  createSearchObservationStore,
  createSearchSnapshotLeaseStore,
  createReviewRouteShadowStore,
  createCandidateShadowStore,
  createSpecialistShadowStore,
  createBlindAuditStore,
  createFeedbackAnalysisStore,
  getReviewRunById,
  hardDeleteExpiredProjects,
  markWebhookEventsTimedOut,
  readReflectionMemory,
  writeReflectionMemory,
  compactReflectionMemory,
  softDeleteMissingProjects,
  listImActiveConfigSnapshotIds,
  updateRunStatus,
  RESTART_SWEEP_ERROR,
  type StoreDb,
} from "@aicr/store";
import {
  buildMemoryHintsForPrompt,
  extractCrossRunPatterns,
  extractReflections,
  extractRepositoryConventions,
  type ExtractedReflection,
} from "@aicr/core";

import type { VcsWebhookConfig } from "./webhook-common.js";
import { receiveVcsReply, replyHint, reportReplies } from "./report-replies.js";
import { withReplyReferences } from "@aicr/outputs";
import { bindReviewFeedback, imReportRecorder, managedIssueReceipts, managedReviewFeedback, readFindingComparison, readReviewFeedback } from "./review-feedback.js";
import { backfillReviewFeedback } from "./feedback-backfill.js";
import { createImFeedbackReceiver } from "./im/feedback.js";
import { RoutingReceiptResolver } from "./routing-resolver.js";
import {
  createWorkspaceRuntime,
  type WorkspaceRuntime,
} from "./workspace-runtime.js";
import type { P4TriggerConfig } from "./p4-webhook.js";
import type { SvnTriggerConfig } from "./svn-webhook.js";
import { GiteaApiClient } from "./issue-triage.js";
import type {
  IssueTriageRuntimeOptions,
  WorkspaceIssueTriagePolicy,
} from "./issue-triage.js";
import { createProblemResolutionAnalyzer } from "./problem-resolution.js";
import { createAuthorIdentityGuesser } from "./author-identity.js";
import type {
  ServerAppOptions,
  ServerReviewOrchestrationOptions,
} from "./index.js";
import {
  persistFailedRunToStore,
  persistRejectedAutoCommitRun,
  persistReviewRunToStore,
  resolveTriggerRetryConfig,
} from "./index.js";
import {
  type AutoCommitStore,
  type StreamKeyInput,
  resolveAutoCommitPolicy,
} from "@aicr/core";
import { CONFIG_BUILTIN_AGENT_FORMAT, PI_RELEASE_PACKAGES, createAutoCommitStoreFromConfig, createSqliteConfigStore, mergePiPackagePolicies } from "@aicr/core";
import { createPiPackageService } from "./pi-package-service.js";
import {
  resolvePullRequestSchedule,
  resolvePullRequestTargetBranches,
} from "@aicr/core";
import {
  AutoCommitRuntime,
  createAutoCommitBatchExecutor,
  reviewEventForBatch,
} from "./auto-commit-runtime.js";
import { AutoCommitScheduler } from "./auto-commit-scheduler.js";
import { type AuthConfig } from "./auth.js";
import { compileReviewApiTokenIndex } from "./review-api-auth.js";
import { createReviewApiRateLimiter } from "./review-api-rate-limit.js";
import { createReviewApiGitArtifacts } from "./review-api-git-artifact-runtime.js";
import { createReviewApiRuntime } from "./review-api-runtime.js";
import { createHostedReviewDag } from "./hosted-review-dag.js";
import { createAutoCommitDag } from "./auto-commit-dag.js";
import { createReviewRunDag } from "./review-run-dag.js";
import { assertV2RuntimePolicy } from "./v2-runtime-policy.js";
import { createReviewDeduplicator } from "./review-deduplicator.js";
import { ReviewDeferralManager } from "./deferral-manager.js";
import { createRuntimeQueue } from "./runtime-queue.js";
import {
  cleanupExpiredSessions,
  resolveAdminAuthConfig,
} from "./admin-auth.js";
import {
  createGithubAppTokenService,
  resolveGithubAppTriggerAuth,
  resolveGithubApiBaseUrl,
} from "./github-app-token.js";
import type { GithubAppTokenService } from "./github-app-token.js";
import {
  createHttpModelCatalogFetcher,
  createMemoryModelCatalogBackend,
  createModelCatalogService,
  createStoreModelCatalogBackend,
  createRedisModelCatalogBackend,
  MODEL_CATALOG_FIELD_KEY_MAP,
  MODEL_CATALOG_HINT_KEY_MAP,
  type ModelCatalogBackend,
  type ModelCatalogService,
  type ModelCatalogOverrideFields,
  type ModelCatalogProviderHint,
  type RedisModelCatalogBackendOptions,
} from "./model-catalog-service.js";
import type { ObservabilityApiOptions } from "./observability-api.js";
import { createHistoryMaintenance } from "./history-maintenance.js";
import { TgrepIndexManager } from "./tgrep-index.js";
import { createLiveRunRegistry, type LiveRunRegistry } from "./live-runs.js";
import type {
  ReviewDispatchResult,
  ReviewOrchestrationContext,
  ReviewOrchestrationResult,
  ReviewOutputPublisher,
  ReviewOutputPublisherResolver,
  ReviewSummaryPublishOptions,
} from "./review-orchestrator.js";
import {
  runReviewOrchestration,
  summarizeReviewOrchestrationForWebhook,
} from "./review-orchestrator.js";
import {
  createImCancelCommandHandler,
  createReviewCancellationService,
} from "./review-cancellation.js";
import { randomUUID } from "node:crypto";
import { adminReReviewEvent } from "./admin-review.js";
import { ReviewCancelledError } from "./live-runs.js";
import {
  RuntimeConfigManager,
  type RuntimeConfigGeneration,
  admissionUnavailableReason,
} from "./runtime-config.js";
import {
  ImConnectionRegistry,
  imConnectionRegistryFor,
  SocialImReadinessService,
} from "./im/connections.js";
import { currentImRequestAuthorized } from "./im/social-command-service.js";
import type { ImCallbackRoutesOptions } from "./im/callback-routes.js";
import { ImLongConnectionService } from "./im/long-connection-service.js";
import { SlackSocketModeService } from "./im/slack-socket-mode.js";
import {
  issueCardAction,
  resolveFeishuCardActionTarget,
  resolveWecomCardActionTarget,
} from "./im/action-service.js";
import {
  IM_HELP_TEXT,
  invalidImCommandReply,
  parseImCommand,
  processImCommand,
  stripImMentionPrefix,
} from "./im/command-service.js";
import { ImAuthorizationDirectory } from "./im/authorization-directory.js";
import { ImQueryService } from "./im/query-service.js";
import { ImReplyService } from "./im/reply-service.js";
import { executeImReviewDispatch, imReviewEvent, ManualReviewService } from "./im/manual-review-service.js";
import { createImReviewExecutor } from "./im/review-execution.js";
import {
  MemberDirectoryService,
  type MemberDirectoryView,
} from "./im/member-directory-service.js";
import {
  createRedisConfigStore,
  resolveAnalysisSelection,
  compileExecutionGraph,
  triggerKindToVcs,
  resolveRouteForEvent,
  resolveOutputChannelsForEvent,
  ConfigError,
  nextAllowedInstant,
  type EffectiveConfigV2,
  type CompiledRoutingRule,
  type AppConfigInput,
} from "@aicr/core";

export interface BootstrapServerOptions {
  readonly trustedReviewChecks?: TrustedReviewChecks;
  readonly config: AppConfig;
  readonly baseSystemPrompt: string;
  readonly baseDir?: string;
  readonly workspaceId?: string;
  readonly jobHandler?: QueueJobHandler;
  readonly requireV2?: boolean;
  readonly maintainImprovementExports?: boolean;
  /**
   * Raw file document + digest for dynamic-config mode (P4). Required when
   * `config_sources.database.enabled`: source merging and file-digest checks
   * operate on the legacy-converted pre-defaults document. CLI loaders pass
   * this from `loadConfigDocumentFile`.
   */
  readonly configDocument?:
    { readonly document: AppConfigInput; readonly digest: string } | undefined;
}

interface ActiveProjectIdentity {
  readonly workspaceId: string;
  readonly triggerName: string;
  readonly repoRef: string;
}

function resolveEnv(name: string | undefined): string | undefined {
  return name ? process.env[name] : undefined;
}

/**
 * Envelope encryption service for literal credentials (AICR_CONFIG_SECRETS_KEY).
 * Created once per process; undefined when no key is configured �?every
 * consumer fails closed only when a literal actually crosses its boundary.
 */
const configSecretSealing = resolveConfigSecretSealing(
  (name) => process.env[name],
);

/**
 * Resolves a secret config field: the literal value wins, then the `*_env`
 * reference. Database-sourced literals arrive already unsealed (the runtime
 * config manager opens them when the generation is built).
 */
function resolveSecretField(
  record: Record<string, unknown>,
  literalField: string,
  envField: string,
): string | undefined {
  const literal = record[literalField];
  if (typeof literal === "string" && literal.length > 0) return literal;
  const envName = record[envField];
  return typeof envName === "string" && envName.length > 0
    ? resolveEnv(envName)
    : undefined;
}

function toRedisModelCatalogBackendOptions(
  config: AppConfig,
): RedisModelCatalogBackendOptions {
  if (config.storage.cache.kind !== "redis") {
    throw new TypeError(
      "llm.model_catalog.cache.backend 'redis' requires storage.cache.kind 'redis'.",
    );
  }

  const redisConfig = (config.storage.cache.redis ?? {}) as Record<
    string,
    unknown
  >;
  const urlEnv =
    typeof redisConfig.url_env === "string" ? redisConfig.url_env : undefined;
  const url =
    resolveEnv(urlEnv) ??
    (typeof redisConfig.url === "string" ? redisConfig.url : undefined);
  if (!url) {
    throw new TypeError(
      "llm.model_catalog.cache.backend 'redis' requires storage.cache.redis.url_env to resolve to a Redis URL.",
    );
  }

  return {
    url,
    keyPrefix:
      typeof redisConfig.key_prefix === "string"
        ? redisConfig.key_prefix
        : "aicr:",
  };
}

function extractPullNumber(
  payload: unknown,
  event: ReviewEvent,
): number | undefined {
  if (!isPlainObject(payload)) {
    return undefined;
  }

  if (event.provider === "gitlab") {
    if (event.targetKind !== "pull_request") return undefined;
    // MR hooks put the project-local IID in object_attributes; Note Hooks
    // carry the referenced MR at the payload root. Global id/note iid are
    // never valid substitutes for the merge request's project-local number.
    const mergeRequest = isPlainObject(payload.merge_request)
      ? payload.merge_request
      : payload.object_kind === "merge_request"
        ? payload.object_attributes
        : undefined;
    const iid = isPlainObject(mergeRequest) ? mergeRequest.iid : undefined;
    return typeof iid === "number" && Number.isSafeInteger(iid) && iid > 0
      ? iid
      : undefined;
  }

  const pullRequest = payload.pull_request;
  if (isPlainObject(pullRequest) && typeof pullRequest.number === "number") {
    return pullRequest.number;
  }

  return typeof payload.number === "number" ? payload.number : undefined;
}

type LlmModelChain = AppConfig["llm"]["model_chain"][string];

function resolveModelChainNames(config: AppConfig, workspaceId?: string) {
  const workspace = workspaceId
    ? config.workspaces.instances[workspaceId]
    : undefined;
  const modelChain =
    workspace?.model_chain ??
    config.workspaces.defaults.model_chain ??
    config.llm.default_model_chain ??
    "default";
  const triageModelChain =
    workspace?.triage_model_chain ??
    config.workspaces.defaults.triage_model_chain ??
    config.llm.triage_model_chain ??
    modelChain;
  return { modelChain, triageModelChain };
}

/** Identity analysis inherits the global default, independently of review/triage routes. */
export function resolveAuthorModelChainName(
  config: AppConfig,
  workspaceId?: string,
): string {
  return (
    (workspaceId
      ? config.workspaces.instances[workspaceId]?.author_resolution_model_chain
      : undefined) ??
    config.workspaces.defaults.author_resolution_model_chain ??
    config.llm.author_resolution_model_chain ??
    config.llm.default_model_chain
  );
}

function createConfiguredAuthorGuesser(
  config: AppConfig,
  workspaceId?: string,
  runtime: {
    readonly enrich?: (model: ModelSpec) => ModelSpec;
    readonly billingScope?: string;
    readonly dailyBudgetTracker?: DailyBudgetTracker;
    readonly beforeRequest?: (model: ModelSpec) => Promise<void>;
    readonly onCost?: (cost: number) => void;
  } = {},
): ChannelAuthorGuesser {
  const chain = resolveModelChain(
    config,
    resolveAuthorModelChainName(config, workspaceId),
  );
  const enrich = runtime.enrich ?? ((model: ModelSpec) => model);
  const model = enrich(resolveModelSpecFromChain(config.llm.providers, chain));
  const specs = chain.map((entry) =>
    enrich(resolveModelSpecFromChain(config.llm.providers, [entry])),
  );
  const retry = toGatewayRetry(config.llm.retry);
  const budget = toGatewayBudget(config.llm.budget);
  const perProviderOverrides = toGatewayPerProviderOverrides(
    config.llm.per_provider_overrides,
  );
  const gateway = createResilientChatClient({
    // Preserve entry overrides and frozen catalog fields on every fallback.
    clientFactory: (candidate) => {
      const resolved =
        specs.find(
          (spec) =>
            spec.providerId === candidate.providerId &&
            spec.modelId === candidate.modelId,
        ) ?? candidate;
      const client = createLlmClientFromModelSpec(resolved);
      return {
        complete: (input) => client.complete({ ...input, model: resolved }),
      };
    },
    modelPricing: Object.fromEntries(
      specs.map((spec) => [
        spec.providerId + "/" + spec.modelId,
        extractModelPricing(spec),
      ]),
    ),
    providers: toGatewayProviders(config.llm.providers),
    fallbackChain: toGatewayFallbackChain(chain),
    ...(retry ? { retry } : {}),
    ...(budget ? { budget } : {}),
    ...(perProviderOverrides ? { perProviderOverrides } : {}),
    ...(runtime.billingScope ? { workspaceId: runtime.billingScope } : {}),
    ...(runtime.dailyBudgetTracker
      ? { dailyBudgetTracker: runtime.dailyBudgetTracker }
      : {}),
    ...(runtime.beforeRequest ? { beforeRequest: runtime.beforeRequest } : {}),
  });
  return createAuthorIdentityGuesser({
    model,
    llm: {
      async complete(input) {
        const result = await gateway.complete(input);
        runtime.onCost?.(result.estimatedCostUsd);
        return result;
      },
    },
  });
}

function resolveModelChain(config: AppConfig, name: string): LlmModelChain {
  if (Object.hasOwn(config.llm.model_chain, name)) {
    return config.llm.model_chain[name]!;
  }
  if (name === "default" && Object.keys(config.llm.model_chain).length === 0)
    return [];
  throw new TypeError(
    `Model chain group "${name}" is not defined in llm.model_chain.`,
  );
}

function resolveModelSpecFromChain(
  providers: AppConfig["llm"]["providers"],
  chain: LlmModelChain,
  providerId?: string,
): ModelSpec {
  if (providers.length === 0) {
    throw new TypeError("No LLM providers configured.");
  }

  const fallbackEntry = providerId
    ? chain.find((entry) => entry.provider === providerId)
    : chain[0];
  const provider = fallbackEntry
    ? providers.find((p) => p.id === fallbackEntry.provider)
    : providerId
      ? providers.find((p) => p.id === providerId)
      : providers[0];

  if (!provider) {
    const missingProviderId = fallbackEntry?.provider ?? providerId;
    throw new TypeError(
      `LLM provider "${missingProviderId}" not found in configuration.`,
    );
  }

  const modelId = fallbackEntry?.model ?? "gpt-4o-mini";

  const spec: ModelSpec = {
    providerKind: provider.kind as ModelProviderKind,
    providerId: provider.id,
    modelId,
    ...resolveModelProviderFields(provider),
  };

  // Entry-level request overrides (architecture §3.15, wired in P4): maps merge by
  // key over provider fields, arrays and scalars replace. Disabling a
  // parameter goes through drop_params �?JSON null is never a deletion.
  const overrides = fallbackEntry?.overrides;
  const draft = { ...spec } as {
    extraParams?: Record<string, unknown>;
    extraBody?: Record<string, unknown>;
    extraHeaders?: Record<string, string>;
    reasoningEffort?: ModelSpec["reasoningEffort"];
    thinkingLevel?: ModelSpec["thinkingLevel"];
    thinkingBudgetTokens?: number;
    thinking?: ModelSpec["thinking"];
    responseFormat?: ModelSpec["responseFormat"];
    toolChoice?: ModelSpec["toolChoice"];
    parallelToolCalls?: boolean;
    seed?: number;
    logitBias?: Record<string, number>;
    dropParams?: readonly string[];
    allowedOpenaiParams?: readonly string[];
  };
  if (overrides) {
    mergeRecord(draft, "extraParams", overrides.extra_params);
    mergeRecord(draft, "extraBody", overrides.extra_body);
    mergeRecord(draft, "extraHeaders", overrides.extra_headers);
    if (overrides.reasoning_effort !== undefined)
      draft.reasoningEffort = overrides.reasoning_effort;
    if (overrides.thinking_level !== undefined)
      draft.thinkingLevel = overrides.thinking_level;
    if (overrides.thinking_budget_tokens !== undefined)
      draft.thinkingBudgetTokens = overrides.thinking_budget_tokens;
    if (overrides.thinking !== undefined) draft.thinking = overrides.thinking;
    if (overrides.response_format !== undefined)
      draft.responseFormat = overrides.response_format;
    if (overrides.tool_choice !== undefined) {
      const choice = overrides.tool_choice;
      if (typeof choice === "string") {
        draft.toolChoice = choice;
      } else {
        // Accept the OpenAI {"function":{"name"}} shape and the flat
        // {"name"} shape; anything else cannot name a tool and is dropped.
        const fn = (choice as { function?: { name?: unknown } }).function;
        const name =
          typeof fn?.name === "string"
            ? fn.name
            : typeof (choice as { name?: unknown }).name === "string"
              ? (choice as { name: string }).name
              : undefined;
        if (name !== undefined) draft.toolChoice = { name };
      }
    }
    if (overrides.parallel_tool_calls !== undefined)
      draft.parallelToolCalls = overrides.parallel_tool_calls;
    if (overrides.seed !== undefined) draft.seed = overrides.seed;
    if (overrides.logit_bias !== undefined)
      draft.logitBias = { ...draft.logitBias, ...overrides.logit_bias };
    if (overrides.drop_params !== undefined)
      draft.dropParams = overrides.drop_params;
    if (overrides.allowed_openai_params !== undefined)
      draft.allowedOpenaiParams = overrides.allowed_openai_params;
  }
  // exactOptionalPropertyTypes: never materialize explicit-undefined keys.
  const merged: Record<string, unknown> = { ...spec, ...draft };
  for (const key of Object.keys(merged)) {
    if (merged[key] === undefined) delete merged[key];
  }
  return merged as unknown as ModelSpec;
}

/** Key-wise merge of an overrides map into an optional draft record field. */
function mergeRecord<K extends "extraParams" | "extraBody" | "extraHeaders">(
  draft: Record<string, unknown>,
  key: K,
  overrides: Record<string, unknown> | undefined,
): void {
  if (overrides === undefined) return;
  const base = draft[key] as Readonly<Record<string, unknown>> | undefined;
  draft[key] = { ...(base ?? {}), ...overrides };
}

export function resolveModelSpecFromConfig(
  config: AppConfig,
  providerId?: string,
  workspaceId?: string,
): ModelSpec {
  const { modelChain } = resolveModelChainNames(config, workspaceId);
  return resolveModelSpecFromChain(
    config.llm.providers,
    resolveModelChain(config, modelChain),
    providerId,
  );
}

export function resolveIssueTriageModelSpecFromConfig(
  config: AppConfig,
  workspaceId?: string,
): ModelSpec {
  const { triageModelChain } = resolveModelChainNames(config, workspaceId);
  return resolveModelSpecFromChain(
    config.llm.providers,
    resolveModelChain(config, triageModelChain),
  );
}

function readString(
  raw: Record<string, unknown>,
  ...keys: readonly string[]
): string | undefined {
  for (const key of keys) {
    const value = raw[key];
    if (typeof value === "string" && value.length > 0) {
      return value;
    }
  }

  return undefined;
}

function readNumber(
  raw: Record<string, unknown>,
  ...keys: readonly string[]
): number | undefined {
  for (const key of keys) {
    const value = raw[key];
    if (typeof value === "number" && Number.isFinite(value)) {
      return value;
    }
  }

  return undefined;
}

function readBoolean(
  raw: Record<string, unknown>,
  ...keys: readonly string[]
): boolean | undefined {
  for (const key of keys) {
    const value = raw[key];
    if (typeof value === "boolean") {
      return value;
    }
  }

  return undefined;
}

function readStringArray(
  raw: Record<string, unknown>,
  ...keys: readonly string[]
): readonly string[] | undefined {
  for (const key of keys) {
    const value = raw[key];
    if (
      Array.isArray(value) &&
      value.every((entry) => typeof entry === "string")
    ) {
      return value;
    }
  }

  return undefined;
}

function readRecord(
  raw: Record<string, unknown>,
  ...keys: readonly string[]
): Readonly<Record<string, unknown>> | undefined {
  for (const key of keys) {
    const value = raw[key];
    if (isPlainObject(value)) {
      return value;
    }
  }

  return undefined;
}

function readStringRecord(
  raw: Record<string, unknown>,
  ...keys: readonly string[]
): Readonly<Record<string, string>> | undefined {
  const value = readRecord(raw, ...keys);
  if (
    !value ||
    Object.values(value).some((entry) => typeof entry !== "string")
  ) {
    return undefined;
  }

  return value as Readonly<Record<string, string>>;
}

function readNumberRecord(
  raw: Record<string, unknown>,
  ...keys: readonly string[]
): Readonly<Record<string, number>> | undefined {
  const value = readRecord(raw, ...keys);
  if (
    !value ||
    Object.values(value).some((entry) => typeof entry !== "number")
  ) {
    return undefined;
  }

  return value as Readonly<Record<string, number>>;
}

function readThinking(
  raw: Record<string, unknown>,
): ModelSpec["thinking"] | undefined {
  const value = readRecord(raw, "thinking");
  if (!value || typeof value.enabled !== "boolean") {
    return undefined;
  }

  return {
    enabled: value.enabled,
    ...(typeof value.budgetTokens === "number"
      ? { budgetTokens: value.budgetTokens }
      : {}),
    ...(typeof value.budget_tokens === "number"
      ? { budgetTokens: value.budget_tokens }
      : {}),
  };
}

function readResponseFormat(
  raw: Record<string, unknown>,
): ModelSpec["responseFormat"] | undefined {
  const value = readRecord(raw, "response_format", "responseFormat");
  if (
    !value ||
    (value.kind !== "json_schema" &&
      value.kind !== "json_object" &&
      value.kind !== "text")
  ) {
    return undefined;
  }

  return {
    kind: value.kind,
    ...(value.schema !== undefined ? { schema: value.schema } : {}),
  };
}

function readToolChoice(
  raw: Record<string, unknown>,
): ModelSpec["toolChoice"] | undefined {
  const value = raw.tool_choice ?? raw.toolChoice;
  if (value === "auto" || value === "none" || value === "required") {
    return value;
  }

  if (isPlainObject(value) && typeof value.name === "string") {
    return { name: value.name };
  }

  return undefined;
}

function readStringEnum<T extends string>(
  raw: Record<string, unknown>,
  values: ReadonlySet<T>,
  ...keys: readonly string[]
): T | undefined {
  const value = readString(raw, ...keys);
  return value && values.has(value as T) ? (value as T) : undefined;
}

type MutableModelFields = {
  -readonly [K in keyof ModelSpec]?: ModelSpec[K];
};

function assignModelField(
  fields: MutableModelFields,
  key: keyof ModelSpec,
  value: unknown,
): void {
  if (value !== undefined) {
    (fields as Record<string, unknown>)[key] = value;
  }
}

const modelCatalogNumberKeys = new Set<keyof ModelSpec>([
  "contextWindow",
  "maxInputTokens",
  "maxOutputTokens",
  "costInputPerMTok",
  "costOutputPerMTok",
  "costCacheReadPerMTok",
  "costCacheWritePerMTok",
  "costReasoningPerMTok",
  "costInputAudioPerMTok",
  "costOutputAudioPerMTok",
  "concurrencyLimit",
  "throughputHintTokensPerSecond",
]);

const modelCatalogBooleanKeys = new Set<keyof ModelSpec>([
  "supportsToolCall",
  "supportsAttachment",
  "supportsVision",
  "supportsCachePrompt",
  "supportsReasoning",
  "supportsInterleavedReasoning",
  "supportsStructuredOutput",
  "supportsTemperature",
  "supportsStreaming",
  "supportsLogprobs",
  "supportsSearch",
  "supportsComputerUse",
  "openWeights",
  "priorityTierSupported",
]);

const modelCatalogStringArrayKeys = new Set<keyof ModelSpec>([
  "thinkingModes",
  "nativeToolCapabilities",
  "supportedRequestParameters",
  "unsupportedRequestParameters",
  "inputModalities",
  "outputModalities",
  "providerEnvVars",
  "providerModelAliases",
  "providerModelIds",
]);

const modelCatalogStringKeys = new Set<keyof ModelSpec>([
  "interleavedReasoningField",
  "displayName",
  "family",
  "knowledgeCutoff",
  "trainingCutoff",
  "releaseDate",
  "lastUpdated",
  "license",
  "providerDisplayName",
  "providerNpmPackage",
  "providerApiBaseUrl",
  "providerDocsUrl",
  "preferredEndpoint",
  "latencyClass",
  "rateLimitTier",
]);

type ReasoningEffortValue = NonNullable<ModelSpec["defaultReasoningEffort"]>;
type ModelStatusValue = NonNullable<ModelSpec["modelStatus"]>;

const reasoningEffortValues = new Set<ReasoningEffortValue>([
  "minimal",
  "low",
  "medium",
  "high",
  "max",
]);

const modelStatusValues = new Set<ModelStatusValue>([
  "stable",
  "preview",
  "experimental",
  "alpha",
  "beta",
  "deprecated",
  "shutdown",
]);

function applyModelCatalogProviderFields(
  raw: Record<string, unknown>,
  fields: MutableModelFields,
): void {
  for (const [snakeKey, modelKey] of Object.entries(
    MODEL_CATALOG_FIELD_KEY_MAP,
  )) {
    if (modelCatalogNumberKeys.has(modelKey)) {
      assignModelField(fields, modelKey, readNumber(raw, snakeKey, modelKey));
    } else if (modelCatalogBooleanKeys.has(modelKey)) {
      assignModelField(fields, modelKey, readBoolean(raw, snakeKey, modelKey));
    } else if (modelCatalogStringArrayKeys.has(modelKey)) {
      assignModelField(
        fields,
        modelKey,
        readStringArray(raw, snakeKey, modelKey),
      );
    } else if (modelCatalogStringKeys.has(modelKey)) {
      assignModelField(fields, modelKey, readString(raw, snakeKey, modelKey));
    } else if (modelKey === "supportedReasoningEfforts") {
      const efforts = readStringArray(raw, snakeKey, modelKey);
      if (
        efforts?.every((effort) =>
          reasoningEffortValues.has(effort as ReasoningEffortValue),
        )
      ) {
        fields.supportedReasoningEfforts = efforts as NonNullable<
          ModelSpec["supportedReasoningEfforts"]
        >;
      }
    } else if (modelKey === "defaultReasoningEffort") {
      assignModelField(
        fields,
        modelKey,
        readStringEnum(raw, reasoningEffortValues, snakeKey, modelKey),
      );
    } else if (modelKey === "modelStatus") {
      assignModelField(
        fields,
        modelKey,
        readStringEnum(raw, modelStatusValues, snakeKey, modelKey),
      );
    } else if (modelKey === "modelLinks") {
      assignModelField(
        fields,
        modelKey,
        readStringRecord(raw, snakeKey, modelKey),
      );
    }
  }
}

function resolveModelProviderFields(
  provider: AppConfig["llm"]["providers"][number],
): Partial<ModelSpec> {
  const raw = provider as Record<string, unknown>;
  const fields: MutableModelFields = {};

  const baseUrl = readString(raw, "base_url", "baseUrl");
  if (baseUrl !== undefined) fields.baseUrl = baseUrl;
  const apiKeyEnv = readString(raw, "api_key_env", "apiKeyEnv");
  if (apiKeyEnv !== undefined) fields.apiKeyEnv = apiKeyEnv;
  const apiKey = readString(raw, "api_key", "apiKey");
  if (apiKey !== undefined) fields.apiKey = apiKey;
  const copilotAuthFile = readString(raw, "copilot_auth_file", "copilotAuthFile");
  if (copilotAuthFile !== undefined) fields.copilotAuthFile = copilotAuthFile;
  const organization = readString(raw, "organization");
  if (organization !== undefined) fields.organization = organization;
  const extraHeaders = readStringRecord(raw, "extra_headers", "extraHeaders");
  if (extraHeaders !== undefined) fields.extraHeaders = extraHeaders;
  const extraBody = readRecord(raw, "extra_body", "extraBody");
  if (extraBody !== undefined) fields.extraBody = extraBody;
  const extraParams = readRecord(raw, "extra_params", "extraParams");
  if (extraParams !== undefined) fields.extraParams = extraParams;
  const httpProxy = readString(raw, "http_proxy", "httpProxy");
  if (httpProxy !== undefined) fields.httpProxy = httpProxy;
  const timeoutMs = readNumber(raw, "timeout_ms", "timeoutMs");
  if (timeoutMs !== undefined) fields.timeoutMs = timeoutMs;
  const maxRetries = readNumber(raw, "max_retries", "maxRetries");
  if (maxRetries !== undefined) fields.maxRetries = maxRetries;
  const apiVersion = readString(raw, "api_version", "apiVersion");
  if (apiVersion !== undefined) fields.apiVersion = apiVersion;
  const vertexProject = readString(raw, "vertex_project", "vertexProject");
  if (vertexProject !== undefined) fields.vertexProject = vertexProject;
  const vertexLocation = readString(raw, "vertex_location", "vertexLocation");
  if (vertexLocation !== undefined) fields.vertexLocation = vertexLocation;
  const googleCredentialsEnv = readString(
    raw,
    "google_application_credentials_env",
    "googleApplicationCredentialsEnv",
  );
  if (googleCredentialsEnv !== undefined)
    fields.googleApplicationCredentialsEnv = googleCredentialsEnv;
  const googleCredentials = readString(
    raw,
    "google_application_credentials",
    "googleApplicationCredentials",
  );
  if (googleCredentials !== undefined)
    fields.googleApplicationCredentials = googleCredentials;
  const awsRegion = readString(raw, "aws_region", "awsRegion");
  if (awsRegion !== undefined) fields.awsRegion = awsRegion;
  const awsAccessKeyEnv = readString(
    raw,
    "aws_access_key_env",
    "awsAccessKeyEnv",
  );
  if (awsAccessKeyEnv !== undefined) fields.awsAccessKeyEnv = awsAccessKeyEnv;
  const awsSecretKeyEnv = readString(
    raw,
    "aws_secret_key_env",
    "awsSecretKeyEnv",
  );
  if (awsSecretKeyEnv !== undefined) fields.awsSecretKeyEnv = awsSecretKeyEnv;
  const awsSessionTokenEnv = readString(
    raw,
    "aws_session_token_env",
    "awsSessionTokenEnv",
  );
  if (awsSessionTokenEnv !== undefined)
    fields.awsSessionTokenEnv = awsSessionTokenEnv;
  const awsAccessKey = readString(raw, "aws_access_key", "awsAccessKey");
  if (awsAccessKey !== undefined) fields.awsAccessKey = awsAccessKey;
  const awsSecretKey = readString(raw, "aws_secret_key", "awsSecretKey");
  if (awsSecretKey !== undefined) fields.awsSecretKey = awsSecretKey;
  const awsSessionToken = readString(
    raw,
    "aws_session_token",
    "awsSessionToken",
  );
  if (awsSessionToken !== undefined) fields.awsSessionToken = awsSessionToken;
  const awsProfile = readString(raw, "aws_profile", "awsProfile");
  if (awsProfile !== undefined) fields.awsProfile = awsProfile;
  const anthropicVersion = readString(
    raw,
    "anthropic_version",
    "anthropicVersion",
  );
  if (anthropicVersion !== undefined)
    fields.anthropicVersion = anthropicVersion;
  const anthropicBeta = readStringArray(raw, "anthropic_beta", "anthropicBeta");
  if (anthropicBeta !== undefined) fields.anthropicBeta = anthropicBeta;

  const cacheControl = readString(raw, "cache_control", "cacheControl");
  if (cacheControl === "ephemeral" || cacheControl === "off")
    fields.cacheControl = cacheControl;
  const thinkingLevel = readString(raw, "thinking_level", "thinkingLevel");
  if (
    thinkingLevel === "off" ||
    thinkingLevel === "minimal" ||
    thinkingLevel === "low" ||
    thinkingLevel === "medium" ||
    thinkingLevel === "high" ||
    thinkingLevel === "max"
  ) {
    fields.thinkingLevel = thinkingLevel;
  }
  const thinkingBudgetTokens = readNumber(
    raw,
    "thinking_budget_tokens",
    "thinkingBudgetTokens",
  );
  if (thinkingBudgetTokens !== undefined)
    fields.thinkingBudgetTokens = thinkingBudgetTokens;
  const reasoningEffort = readString(
    raw,
    "reasoning_effort",
    "reasoningEffort",
  );
  if (
    reasoningEffort === "minimal" ||
    reasoningEffort === "low" ||
    reasoningEffort === "medium" ||
    reasoningEffort === "high" ||
    reasoningEffort === "max"
  ) {
    fields.reasoningEffort = reasoningEffort;
  }
  const thinking = readThinking(raw);
  if (thinking !== undefined) fields.thinking = thinking;
  const responseFormat = readResponseFormat(raw);
  if (responseFormat !== undefined) fields.responseFormat = responseFormat;
  const toolChoice = readToolChoice(raw);
  if (toolChoice !== undefined) fields.toolChoice = toolChoice;
  const parallelToolCalls = readBoolean(
    raw,
    "parallel_tool_calls",
    "parallelToolCalls",
  );
  if (parallelToolCalls !== undefined)
    fields.parallelToolCalls = parallelToolCalls;
  const seed = readNumber(raw, "seed");
  if (seed !== undefined) fields.seed = seed;
  const logitBias = readNumberRecord(raw, "logit_bias", "logitBias");
  if (logitBias !== undefined) fields.logitBias = logitBias;
  const dropParams = readStringArray(raw, "drop_params", "dropParams");
  if (dropParams !== undefined) fields.dropParams = dropParams;
  const allowedOpenaiParams = readStringArray(
    raw,
    "allowed_openai_params",
    "allowedOpenaiParams",
  );
  if (allowedOpenaiParams !== undefined)
    fields.allowedOpenaiParams = allowedOpenaiParams;
  const contextWindow = readNumber(raw, "context_window", "contextWindow");
  if (contextWindow !== undefined) fields.contextWindow = contextWindow;
  const supportsToolCall = readBoolean(
    raw,
    "supports_tool_call",
    "supportsToolCall",
  );
  if (supportsToolCall !== undefined)
    fields.supportsToolCall = supportsToolCall;
  const supportsVision = readBoolean(raw, "supports_vision", "supportsVision");
  if (supportsVision !== undefined) fields.supportsVision = supportsVision;
  const supportsCachePrompt = readBoolean(
    raw,
    "supports_cache_prompt",
    "supportsCachePrompt",
  );
  if (supportsCachePrompt !== undefined)
    fields.supportsCachePrompt = supportsCachePrompt;
  applyModelCatalogProviderFields(raw, fields);

  return fields;
}

export function createLlmClientFromModelSpec(
  model: ModelSpec,
): ChatCompletionClient {
  return createChatClientFromModelSpec(model);
}

export function resolveAgentAdapterFromConfig(
  config: AppConfig,
): AgentAdapter {
  return createAgentAdapter({ kind: config.agent.default });
}

export async function createSandboxBackendFromConfig(
  config: AppConfig,
): Promise<SandboxBackend> {
  return createSandboxBackendFromSandboxConfig(config.agent.sandbox);
}

/**
 * Sandbox factory over a sandbox-config slice (P4/H04): the global
 * `agent.sandbox` or its workspace-layer merged equivalent. An explicitly
 * requested container kind that fails preflight throws �?never a silent
 * native downgrade.
 */
export async function createSandboxBackendFromSandboxConfig(
  sandboxConfig: AppConfig["agent"]["sandbox"],
): Promise<SandboxBackend> {
  const resolved = await resolveSandboxKind(
    sandboxConfig.kind as SandboxKind | undefined,
    sandboxConfig.engine as SandboxEngine | undefined,
  );

  return createSandboxBackend({
    kind: resolved.kind,
    engine: resolved.engine,
    ...(sandboxConfig.image ? { image: sandboxConfig.image } : {}),
  });
}

export function resolveGiteaWebhookConfig(
  config: AppConfig,
  triggerName?: string,
  appTokenServices?: ReadonlyMap<string, GithubAppTokenService>,
  workspaceRuntime?: WorkspaceRuntime,
): VcsWebhookConfig | undefined {
  return resolveGiteaLikeWebhookConfigs(
    config,
    "gitea",
    triggerName,
    appTokenServices,
    workspaceRuntime,
  )[0];
}

/**
 * Every gitea-like trigger profile of one kind (P1b: all profiles are
 * selectable per request, not just the first). The gitea route additionally
 * serves forgejo triggers for backward compatibility.
 */
export function resolveGiteaLikeWebhookConfigs(
  config: AppConfig,
  kind: "gitea" | "forgejo",
  triggerName?: string,
  appTokenServices?: ReadonlyMap<string, GithubAppTokenService>,
  workspaceRuntime?: WorkspaceRuntime,
): readonly VcsWebhookConfig[] {
  const kinds: readonly string[] =
    kind === "gitea" ? ["gitea", "forgejo"] : ["forgejo"];
  const triggers = config.triggers.filter(
    (trigger) =>
      kinds.includes(trigger.kind) &&
      (triggerName === undefined || trigger.name === triggerName),
  );
  return triggers
    .filter((trigger) => triggerAdmitsNewWork(config, trigger))
    .map((trigger) =>
      buildWebhookConfigFromTrigger(
        config,
        trigger,
        appTokenServices,
        workspaceRuntime,
      ),
    );
}

function buildWebhookConfigFromTrigger(
  config: AppConfig,
  trigger: AppConfig["triggers"][number],
  appTokenServices?: ReadonlyMap<string, GithubAppTokenService>,
  workspaceRuntime?: WorkspaceRuntime,
): VcsWebhookConfig {
  const triggerConfig = trigger as Record<string, unknown>;
  const webhookSecret = resolveSecretField(
    triggerConfig,
    "webhook_secret",
    "webhook_secret_env",
  );
  const token = resolveSecretField(triggerConfig, "token", "token_env");
  const baseUrl = triggerConfig.base_url as string | undefined;
  const workspaceId = resolveWorkspaceIdFromTrigger(config, trigger.name);
  const repoRef =
    resolveWorkspaceRepoRef(config, trigger.name, workspaceId) ??
    resolveWorkspaceRepoRef(config, trigger.name);
  const hasApp = isPlainObject(triggerConfig.app);
  const appTokenService = hasApp
    ? appTokenServices?.get(trigger.name)
    : undefined;

  return {
    triggerName: trigger.name,
    routingEnabled: (config as EffectiveConfigV2).routing !== undefined,
    workspaceId,
    isWorkspaceEnabled: (id) =>
      (id === "default" &&
        Object.keys(config.workspaces.instances).length === 0) ||
      (config.workspaces.instances[id] !== undefined &&
        config.workspaces.instances[id]?.enabled !== false),
    ...(repoRef ? { repoRef } : {}),
    ...withRepoMappings(triggerConfig),
    ...(webhookSecret !== undefined ? { webhookSecret } : {}),
    ...(token !== undefined ? { token } : {}),
    ...(baseUrl !== undefined ? { baseUrl } : {}),
    ...(appTokenService
      ? {
          appTokenResolver: (installationId: number) =>
            appTokenService.getInstallationToken(installationId),
        }
      : {}),
    ...(appTokenService
      ? {
          evictTokenCache: (installationId?: number) =>
            appTokenService.evict(installationId),
        }
      : {}),
    ...(workspaceRuntime?.isMatchReferenced(trigger.name)
      ? {
          resolveWorkspace: (source, event) =>
            workspaceRuntime.resolveForSource(trigger.name, source, event),
        }
      : {}),
  };
}

export function resolveGenericWebhookConfigs(
  config: AppConfig,
  kind: string,
  triggerName?: string,
  appTokenServices?: ReadonlyMap<string, GithubAppTokenService>,
  workspaceRuntime?: WorkspaceRuntime,
): readonly VcsWebhookConfig[] {
  const triggers = triggerName
    ? config.triggers.filter(
        (trigger) => trigger.name === triggerName && trigger.kind === kind,
      )
    : config.triggers.filter((trigger) => trigger.kind === kind);

  return triggers
    .filter((trigger) => triggerAdmitsNewWork(config, trigger))
    .map((trigger) =>
      buildWebhookConfigFromTrigger(
        config,
        trigger,
        appTokenServices,
        workspaceRuntime,
      ),
    );
}

export function resolveGenericWebhookConfig(
  config: AppConfig,
  kind: string,
  triggerName?: string,
  appTokenServices?: ReadonlyMap<string, GithubAppTokenService>,
): VcsWebhookConfig | undefined {
  return resolveGenericWebhookConfigs(
    config,
    kind,
    triggerName,
    appTokenServices,
  )[0];
}

export function resolveP4TriggerConfigs(
  config: AppConfig,
  triggerName?: string,
  workspaceRuntime?: WorkspaceRuntime,
): readonly P4TriggerConfig[] {
  const triggers = triggerName
    ? config.triggers.filter((t) => t.name === triggerName && t.kind === "p4")
    : config.triggers.filter((t) => t.kind === "p4");

  return triggers
    .filter((trigger) => triggerAdmitsNewWork(config, trigger))
    .map((trigger): P4TriggerConfig => {
      const triggerConfig = trigger as Record<string, unknown>;
      const port = triggerConfig.port as string | undefined;
      const user = resolveSecretField(triggerConfig, "user", "user_env");
      const rawPassword =
        resolveSecretField(triggerConfig, "password", "password_env") ??
        resolveSecretField(triggerConfig, "ticket", "ticket_env");
      const depot = triggerConfig.depot_path as string | undefined;
      const streams = triggerConfig.streams as string[] | undefined;
      const workspace = triggerConfig.workspace as string | undefined;
      const watchPath = triggerConfig.watch_path as string[] | undefined;
      const includeCrFile = triggerConfig.include_cr_file as
        string[] | undefined;
      const excludeCrFile = triggerConfig.exclude_cr_file as
        string[] | undefined;

      return {
        triggerName: trigger.name,
        workspaceId: resolveWorkspaceIdFromTrigger(config, trigger.name),
        ...(port ? { port } : {}),
        ...(user ? { user } : {}),
        ...(rawPassword ? { password: rawPassword } : {}),
        // depot stays the legacy single-scope fallback; streams keeps the full
        // configured list so resolution/factory never truncate to the first.
        ...(streams?.[0] ? { depot: streams[0] } : depot ? { depot } : {}),
        ...(streams && streams.length > 0 ? { streams } : {}),
        ...(workspace ? { workspace } : {}),
        ...(watchPath ? { watchPath } : {}),
        ...(includeCrFile ? { includeCrFile } : {}),
        ...(excludeCrFile ? { excludeCrFile } : {}),
        ...(workspaceRuntime?.isMatchReferenced(trigger.name)
          ? {
              resolveWorkspace: (source, event) =>
                workspaceRuntime.resolveForSource(trigger.name, source, event),
            }
          : {}),
      };
    });
}

export function resolveP4TriggerConfig(
  config: AppConfig,
  triggerName?: string,
  workspaceRuntime?: WorkspaceRuntime,
): P4TriggerConfig | undefined {
  return resolveP4TriggerConfigs(config, triggerName, workspaceRuntime)[0];
}

export function resolveSvnTriggerConfigs(
  config: AppConfig,
  triggerName?: string,
  workspaceRuntime?: WorkspaceRuntime,
): readonly SvnTriggerConfig[] {
  const triggers = triggerName
    ? config.triggers.filter((t) => t.name === triggerName && t.kind === "svn")
    : config.triggers.filter((t) => t.kind === "svn");

  const configs: SvnTriggerConfig[] = [];
  for (const trigger of triggers) {
    if (!triggerAdmitsNewWork(config, trigger)) continue;
    const triggerConfig = trigger as Record<string, unknown>;
    const repositoryUrl =
      typeof triggerConfig.repository_url === "string"
        ? triggerConfig.repository_url.trim()
        : "";
    if (!repositoryUrl) {
      continue;
    }
    const rawRoots = Array.isArray(triggerConfig.project_roots)
      ? (triggerConfig.project_roots as readonly Record<string, unknown>[])
      : undefined;
    const projectRoots = rawRoots
      ?.filter(
        (root) =>
          typeof root?.prefix === "string" && typeof root?.project === "string",
      )
      .map((root) => ({
        prefix: String(root.prefix),
        project: String(root.project),
        ...(typeof root.branch === "string" ? { branch: root.branch } : {}),
      }))
      .filter((root) => root.prefix.startsWith("/"));
    configs.push({
      triggerName: trigger.name,
      workspaceId: resolveWorkspaceIdFromTrigger(config, trigger.name),
      repositoryUrl,
      ...(projectRoots && projectRoots.length > 0 ? { projectRoots } : {}),
      ...(workspaceRuntime?.isMatchReferenced(trigger.name)
        ? {
            resolveWorkspace: (source, event) =>
              workspaceRuntime.resolveForSource(trigger.name, source, event),
          }
        : {}),
    });
  }
  return configs;
}

export function resolveSvnTriggerConfig(
  config: AppConfig,
  triggerName?: string,
  workspaceRuntime?: WorkspaceRuntime,
): SvnTriggerConfig | undefined {
  return resolveSvnTriggerConfigs(config, triggerName, workspaceRuntime)[0];
}

export function resolveAuthConfig(config: AppConfig): AuthConfig | undefined {
  const serverAuth = config.server.auth as Record<string, unknown> | undefined;
  const globalApiKey = serverAuth
    ? resolveSecretField(serverAuth, "api_key", "api_key_env")
    : undefined;
  const authEnabled = serverAuth
    ? (serverAuth.enabled as boolean | undefined) !== false
    : true;

  const workspaceApiKeys = new Map<string, string>();
  for (const [workspaceId, instance] of Object.entries(
    config.workspaces.instances,
  )) {
    const workspaceConfig = instance as Record<string, unknown>;
    const workspaceAuth = workspaceConfig.auth as
      Record<string, unknown> | undefined;
    if (!workspaceAuth) continue;

    const wsEnabled = workspaceAuth.enabled as boolean | undefined;
    if (wsEnabled === false) continue;

    const wsApiKey = resolveSecretField(
      workspaceAuth,
      "api_key",
      "api_key_env",
    );
    if (wsApiKey) {
      workspaceApiKeys.set(workspaceId, wsApiKey);
    }
  }

  if (!globalApiKey && workspaceApiKeys.size === 0 && authEnabled) {
    return undefined;
  }

  return {
    ...(globalApiKey ? { globalApiKey } : {}),
    workspaceApiKeys,
    enabled: authEnabled,
  };
}

export function allowsPatchSource(active: RuntimeConfigGeneration, event: ReviewEvent) {
  const trigger = active.config.triggers.find(item => item.name === event.triggerName);
  const vcs = trigger && triggerKindToVcs(trigger.kind);
  const instance = active.config.workspaces.instances[event.workspaceId];
  if (!trigger || trigger.enabled === false || (trigger.kind !== event.provider && event.provider !== "manual" && event.provider !== "scheduled") ||
      !vcs || !instance || instance.enabled === false) return false;
  // Several repositories can share one trigger. Check the requested legacy binding, not the first one.
  if (instance.source_repo && !active.workspaceRuntime.isMatchReferenced(event.triggerName)) {
    return instance.source_repo.trigger === event.triggerName && instance.source_repo.repo === event.repoRef;
  }
  try {
    const authorized = active.workspaceRuntime.resolveForSource(event.triggerName,
      { vcs, repo_ref: event.repoRef, branch: event.branch ?? null, ref: null },
      { target_kind: event.targetKind, base_branch: event.targetBranch ?? null,
        head_branch: event.targetKind === "pull_request" ? event.branch ?? null : null },
      { workspaceId: event.workspaceId });
    return authorized.kind === "match";
  } catch { return false; }
}

function triggerAdmitsNewWork(
  config: AppConfig,
  trigger: AppConfig["triggers"][number],
): boolean {
  if (trigger.enabled === false) return false;
  const bound = Object.values(config.workspaces.instances).find(
    (entry) => entry.source_repo?.trigger === trigger.name,
  );
  if (bound) return bound.enabled !== false;
  const candidates = Object.values(config.workspaces.instances).filter(
    (entry) =>
      entry.match?.some(
        (rule) => !rule.triggers || rule.triggers.includes(trigger.name),
      ),
  );
  return (
    candidates.length === 0 ||
    candidates.some((entry) => entry.enabled !== false)
  );
}

function buildActiveProjectIdentities(
  config: AppConfig,
): readonly ActiveProjectIdentity[] {
  return Object.entries(config.workspaces.instances).flatMap(
    ([workspaceId, instance]) => {
      const sourceRepo = instance.source_repo;
      if (!sourceRepo) {
        return [];
      }

      return [
        {
          workspaceId,
          triggerName: sourceRepo.trigger,
          repoRef: sourceRepo.repo,
        },
      ];
    },
  );
}

function resolveWorkspaceIdFromTrigger(
  config: AppConfig,
  triggerName: string,
): string {
  const instances = config.workspaces.instances;
  for (const [id, instance] of Object.entries(instances)) {
    if (instance.source_repo?.trigger === triggerName) {
      return id;
    }
  }
  const instanceKeys = Object.keys(instances);
  const firstKey = instanceKeys[0];
  if (firstKey !== undefined) {
    return firstKey;
  }

  return "default";
}

function resolveRepoMappings(
  triggerConfig: Record<string, unknown>,
): readonly { readonly match: string; readonly workspace: string }[] {
  const repos = triggerConfig.repos;
  if (!Array.isArray(repos)) {
    return [];
  }

  return repos.flatMap((repo) => {
    if (!repo || typeof repo !== "object") {
      return [];
    }

    const entry = repo as Record<string, unknown>;
    return typeof entry.match === "string" &&
      typeof entry.workspace === "string"
      ? [{ match: entry.match, workspace: entry.workspace }]
      : [];
  });
}

function withRepoMappings(triggerConfig: Record<string, unknown>): {
  readonly repoMappings?: readonly {
    readonly match: string;
    readonly workspace: string;
  }[];
} {
  const repoMappings = resolveRepoMappings(triggerConfig);
  return repoMappings.length > 0 ? { repoMappings } : {};
}

type OutputChannelConfig = AppConfig["outputs"]["channels"][number];
type OutputRouteChannelKey = "line_comments" | "summary";
type NoProblemsAction = "publish" | "suppress" | "publish_if_summary";

interface TargetUrlTemplateOptions {
  readonly commitUrlTemplate?: string;
  readonly revisionUrlTemplate?: string;
  readonly changeUrlTemplate?: string;
  readonly baseUrl?: string;
}

/**
 * IM-15 card-action issuance surface for feishu_app report cards: issues the
 * opaque action pre-send and binds the platform-acknowledged message id after
 * the send. Absent on deployments without a persistent IM store.
 */
export interface CardActionIssuerOptions {
  readonly store: StoreDb;
  readonly namespace: string;
  /** Run-pinned generation snapshot id; null in file-only deployments. */
  readonly currentSnapshotId: () => string | null;
}

export interface OutputPublisherConfigOptions {
  readonly feedbackStore?: ReviewFeedbackStore;
  readonly authorGuesserFactory?: (
    context: ReviewOrchestrationContext,
  ) => ChannelAuthorGuesser;
  readonly baseDir?: string;
  readonly appTokenServices?: ReadonlyMap<string, GithubAppTokenService>;
  readonly resolutionAnalyzerFactory?: (
    sourceRoot: string,
    context: ReviewOrchestrationContext,
    materializeSourceFile?: (file: string) => Promise<void>,
  ) => ProblemResolutionAnalyzer;
  readonly cardActionIssuer?: CardActionIssuerOptions | undefined;
}

function readNoProblemsAction(value: unknown): NoProblemsAction | undefined {
  if (!isPlainObject(value)) {
    return undefined;
  }

  return value.action === "publish" ||
    value.action === "suppress" ||
    value.action === "publish_if_summary"
    ? value.action
    : undefined;
}

function readNoProblemsActionFrom(raw: unknown): NoProblemsAction | undefined {
  if (!isPlainObject(raw)) {
    return undefined;
  }

  return readNoProblemsAction(raw.no_problems);
}

function readChannelOverrideNoProblemsAction(
  raw: unknown,
  channelName: string,
): NoProblemsAction | undefined {
  if (!isPlainObject(raw) || !isPlainObject(raw.channel_overrides)) {
    return undefined;
  }

  return readNoProblemsActionFrom(raw.channel_overrides[channelName]);
}

function defaultNoProblemsActionForChannel(
  channelKind: string,
): NoProblemsAction {
  if (
    channelKind === "gitea_problem_issue" ||
    channelKind === "github_problem_issue" ||
    channelKind === "gitlab_problem_issue"
  ) {
    return "publish";
  }
  if (
    [
      "feishu_bot",
      "feishu_app",
      "wecom_bot",
      "slack_app",
      "discord_bot",
      "telegram_bot",
    ].includes(channelKind)
  ) {
    return "publish_if_summary";
  }
  return "suppress";
}

function resolveNoProblemsAction(
  config: AppConfig,
  channel: OutputChannelConfig,
  workspaceId: string | undefined,
): NoProblemsAction {
  let action = defaultNoProblemsActionForChannel(channel.kind);
  action = readNoProblemsActionFrom(config.outputs) ?? action;
  action = readNoProblemsActionFrom(channel) ?? action;

  const defaultsOutputs = config.workspaces.defaults.outputs;
  action = readNoProblemsActionFrom(defaultsOutputs) ?? action;
  action =
    readChannelOverrideNoProblemsAction(defaultsOutputs, channel.name) ??
    action;

  const workspaceOutputs = workspaceId
    ? config.workspaces.instances[workspaceId]?.outputs
    : undefined;
  action = readNoProblemsActionFrom(workspaceOutputs) ?? action;
  action =
    readChannelOverrideNoProblemsAction(workspaceOutputs, channel.name) ??
    action;

  return action;
}

function resolveProblemIssueMaxRecentIssues(
  config: AppConfig,
  workspaceId: string | undefined,
): number | undefined {
  const globalLimit = config.review.problem_issue?.max_recent_issues;
  if (!workspaceId) {
    return globalLimit;
  }

  try {
    const workspace = resolveWorkspaceConfig(config, workspaceId);
    return workspace.review?.problem_issue?.max_recent_issues ?? globalLimit;
  } catch {
    return globalLimit;
  }
}

function toMentionChannelKind(
  channelKind: string,
): MentionChannelKind | undefined {
  switch (channelKind) {
    case "gitea_pr_review":
    case "github_pr_review":
    case "github_issue":
    case "github_problem_issue":
    case "gitlab_mr_review":
    case "gitlab_problem_issue":
    case "gitea_issue":
    case "gitea_problem_issue":
    case "feishu_bot":
    case "wecom_bot":
    case "wecom_app":
      return channelKind;
    default:
      return undefined;
  }
}

function shouldMentionAuthor(channel: OutputChannelConfig): boolean {
  const configured = (channel as Record<string, unknown>).mention_author;
  if (typeof configured === "boolean") {
    return configured;
  }

  return (
    readFileDirectoryConfig(channel as Record<string, unknown>) !== undefined ||
    channel.kind === "gitea_pr_review" ||
    channel.kind === "github_pr_review" ||
    channel.kind === "github_issue" ||
    channel.kind === "github_problem_issue" ||
    channel.kind === "gitlab_mr_review" ||
    channel.kind === "gitlab_problem_issue" ||
    channel.kind === "gitea_issue"
  );
}

function buildAuthorResolutionOptions(
  config: AppConfig,
  channel: OutputChannelConfig,
): AuthorResolutionOptions | undefined {
  const authorResolution = config.outputs.author_resolution;
  const mentionFallback = (channel as Record<string, unknown>).mention_fallback;
  const options: AuthorResolutionOptions = {
    ...(authorResolution?.email_mappings
      ? { emailMappings: authorResolution.email_mappings }
      : {}),
    ...(authorResolution?.email_blacklist
      ? { emailBlacklist: new Set(authorResolution.email_blacklist) }
      : {}),
    ...(mentionFallback === "all" || mentionFallback === "skip"
      ? { mentionFallback }
      : {}),
  };

  return Object.keys(options).length > 0 ? options : undefined;
}

function buildBaseTemplateContext(
  reviewEvent: ReviewEvent | undefined,
  repoRef: string | undefined,
  mentionChannelKind: MentionChannelKind | undefined,
  mentionAuthor: boolean,
  authorResolution: AuthorResolutionOptions | undefined,
  targetUrlTemplates: TargetUrlTemplateOptions = {},
): Omit<TemplateContext, "problem" | "problems"> {
  const eventAuthor = reviewEvent?.author?.username;
  const eventEmail = reviewEvent?.author?.email;
  const eventDisplayName = reviewEvent?.author?.displayName;
  const eventCtx: {
    author?: string;
    email?: string;
    displayName?: string;
    url?: string;
    title?: string;
  } = {};
  if (eventAuthor !== undefined) {
    eventCtx.author = eventAuthor;
  }
  if (eventEmail !== undefined) {
    eventCtx.email = eventEmail;
  }
  if (eventDisplayName !== undefined) {
    eventCtx.displayName = eventDisplayName;
  }
  if (reviewEvent?.title !== undefined) {
    eventCtx.title = reviewEvent.title;
  }
  if (isSafeHttpUrl(reviewEvent?.url)) {
    eventCtx.url = reviewEvent.url;
  }

  const resolvedRepoRef = reviewEvent?.repoRef ?? repoRef;
  const repo = buildTemplateRepoContext({
    ...(reviewEvent?.provider ? { provider: reviewEvent.provider } : {}),
    ...(resolvedRepoRef ? { repoRef: resolvedRepoRef } : {}),
    ...(targetUrlTemplates.baseUrl
      ? { baseUrl: targetUrlTemplates.baseUrl }
      : {}),
    ...(reviewEvent?.url !== undefined ? { eventUrl: reviewEvent.url } : {}),
  });
  const atMentions =
    mentionAuthor && reviewEvent && mentionChannelKind
      ? buildAtMentions(
          { author: reviewEvent.author },
          mentionChannelKind,
          authorResolution,
        )
      : "";
  const target = reviewEvent
    ? buildTemplateTargetContext({
        kind: reviewEvent.targetKind,
        provider: reviewEvent.provider,
        ...(resolvedRepoRef ? { repoRef: resolvedRepoRef } : {}),
        ...(reviewEvent.title !== undefined
          ? { title: reviewEvent.title }
          : {}),
        ...(reviewEvent.url !== undefined ? { url: reviewEvent.url } : {}),
        ...(reviewEvent.baseSha !== undefined
          ? { baseRevision: reviewEvent.baseSha }
          : {}),
        ...(reviewEvent.headSha !== undefined
          ? { headRevision: reviewEvent.headSha }
          : {}),
        triggerName: reviewEvent.triggerName,
        workspaceId: reviewEvent.workspaceId,
        ...targetUrlTemplates,
      })
    : undefined;

  const vcs = buildVcsContext(reviewEvent);

  return {
    ...(Object.keys(eventCtx).length > 0 ? { event: eventCtx } : {}),
    ...(target ? { target } : {}),
    ...(repo ? { repo } : {}),
    ...(atMentions ? { atMentions } : {}),
    ...(Object.keys(vcs).length > 0 ? { vcs } : {}),
  };
}

function buildVcsContext(reviewEvent: ReviewEvent | undefined): {
  branch?: string;
  sourcePath?: string;
  workspace?: string;
  repositoryPath?: string;
} {
  if (!reviewEvent) {
    return {};
  }

  const result: {
    branch?: string;
    sourcePath?: string;
    workspace?: string;
    repositoryPath?: string;
  } = {};

  if (reviewEvent.branch !== undefined) {
    result.branch = reviewEvent.branch;
  }
  if (reviewEvent.sourcePath !== undefined) {
    result.sourcePath = reviewEvent.sourcePath;
  }
  if (reviewEvent.submitterWorkspace !== undefined) {
    result.workspace = reviewEvent.submitterWorkspace;
  }
  if (reviewEvent.repoRef !== undefined) {
    result.repositoryPath = reviewEvent.repoRef;
  }

  return result;
}

function createChannelRendering(
  config: AppConfig,
  channel: OutputChannelConfig,
  workspaceId: string | undefined,
  reviewEvent: ReviewEvent | undefined,
  repoRef: string | undefined,
  baseDir: string,
  targetUrlTemplates: TargetUrlTemplateOptions = {},
  resolvedMention?: string,
  specialistAgents?: string,
  specialistStatus?: string,
): {
  readonly mentionText: string;
  readonly repository?: TemplateRepo | undefined;
  readonly renderProblem: (problem: ReviewProblem) => ReviewProblem;
  readonly renderSummary: (
    summary: string,
    problems: readonly ReviewProblem[],
    title?: string,
  ) => string;
} {
  const layout = reviewEvent
    ? createWorkspaceRuntime(config, baseDir).layoutForEvent(reviewEvent)
    : undefined;
  const workspaceTemplatesDir =
    layout?.templatesDir ??
    (workspaceId
      ? resolve(baseDir, "workspaces", workspaceId, "templates")
      : undefined);
  const builtinTemplatesBaseDir = resolve(baseDir, "templates", "builtin");
  const resolver = createTemplateResolver({
    channelKind: channel.kind,
    channelName: channel.name,
    // Explicit channel template references (outputs.templates, merged
    // file+database config) win over workspace-directory and built-in lookup.
    namedTemplateSource: (kind) => {
      const name = channel.templates?.[kind];
      return name !== undefined ? config.outputs.templates[name] : undefined;
    },
    ...(workspaceTemplatesDir ? { workspaceTemplatesDir } : {}),
    ...(layout?.policyRoot
      ? {
          fallbackWorkspaceTemplatesDirs: [
            resolve(layout.policyRoot, "templates"),
          ],
        }
      : {}),
    builtinTemplatesBaseDir,
  });
  const mentionChannelKind = toMentionChannelKind(channel.kind);
  const authorResolution = buildAuthorResolutionOptions(config, channel);
  const baseTemplateContext = buildBaseTemplateContext(
    reviewEvent,
    repoRef,
    mentionChannelKind,
    shouldMentionAuthor(channel) &&
      readFileDirectoryConfig(channel as Record<string, unknown>) === undefined,
    authorResolution,
    targetUrlTemplates,
  );

  const normalize =
    channel.kind === "slack_app" ||
    channel.kind === "discord_bot" ||
    channel.kind === "telegram_bot"
      ? normalizeSocialImMarkdown
      : fixAndValidateMarkdown;

  return {
    mentionText: resolvedMention ?? baseTemplateContext.atMentions ?? "",
    ...(baseTemplateContext.repo
      ? { repository: baseTemplateContext.repo }
      : {}),
    renderProblem(problem: ReviewProblem): ReviewProblem {
      if (problem.renderedMarkdown) {
        return problem;
      }

      const renderedMarkdown = normalize(
        resolver.render("problem", {
          ...baseTemplateContext,
          ...(specialistAgents ? { specialistAgents } : {}),
          ...(specialistStatus ? { specialistStatus } : {}),
          ...(resolvedMention !== undefined
            ? { atMentions: resolvedMention }
            : {}),
          problem: toTemplateProblem(problem),
        }),
      );

      return { ...problem, renderedMarkdown };
    },
    renderSummary(
      summary: string,
      problems: readonly ReviewProblem[],
      title?: string,
    ): string {
      return normalize(
        resolver.render("summary", {
          ...baseTemplateContext,
          ...(specialistAgents ? { specialistAgents } : {}),
          ...(specialistStatus ? { specialistStatus } : {}),
          ...(resolvedMention !== undefined
            ? { atMentions: resolvedMention }
            : {}),
          summary,
          ...(title ? { summaryTitle: title } : {}),
          problems: problems.map((problem) => toTemplateProblem(problem)),
        }),
      );
    },
  };
}

function appendPublisherResults(
  target: DispatchResult[],
  result: ReviewDispatchResult,
): void {
  if (Array.isArray(result)) {
    target.push(...(result as readonly DispatchResult[]));
    return;
  }

  target.push(result as DispatchResult);
}

export interface OutputPublisherEntry {
  readonly name: string;
  /** Channel config kind (feishu_app, github_pr_review, ...); pairs IM briefs with issue links. */
  readonly kind?: string | undefined;
  readonly publisher: ReviewOutputPublisher;
}

function readDispatchErrorStatus(error: unknown): number | undefined {
  if (!error || typeof error !== "object") {
    return undefined;
  }

  const status = (error as { readonly status?: unknown }).status;
  return typeof status === "number" ? status : undefined;
}

function toDispatchErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function buildDispatchFailureHint(
  channelName: string,
  status: number | undefined,
  error: unknown,
): string | undefined {
  const github = error instanceof OutputDispatchError ? error.github : undefined;
  if ((status === 403 || status === 429) && (github || channelName.toLowerCase().includes("github"))) {
    if (github?.reason === "rate_limit" || github?.reason === "secondary_rate_limit" || github?.reason === "retry_later")
      return "Check GitHub rate limits, Retry-After and reset time before retrying the affected operation.";
    if (github?.reason !== "permission") return "GitHub rejected the operation. Check its request ID, rate limits and required permissions.";
    return "GitHub webhook event subscriptions do not grant REST API permissions. Configure token_env with a token or GitHub App installation token that has Issues read/write access, and reinstall/refresh the App installation after changing permissions.";
  }

  return undefined;
}

function createFailedDispatchResult(
  channelName: string,
  phase: "problem" | "summary",
  error: unknown,
): DispatchResult {
  const status = readDispatchErrorStatus(error);
  const hint = buildDispatchFailureHint(channelName, status, error);
  return {
    channel: channelName,
    status: "failed",
    ...(error instanceof PublicationReconciliationError && error.reason === "image_upload_unknown"
      ? { diagram: "upload_unknown" as const } : {}),
    raw: {
      action: "dispatch_failed",
      phase,
      error: toDispatchErrorMessage(error),
      ...(status !== undefined ? { status } : {}),
      ...(hint ? { hint } : {}),
      ...(error instanceof OutputDispatchError && error.github ? { github: error.github } : {}),
    },
  };
}

function logDispatchFailure(
  channelName: string,
  phase: "problem" | "summary",
  error: unknown,
): void {
  const status = readDispatchErrorStatus(error);
  const hint = buildDispatchFailureHint(channelName, status, error);
  console.warn(
    JSON.stringify({
      level: "warn",
      msg: "output channel dispatch failed",
      channel: channelName,
      phase,
      error: toDispatchErrorMessage(error),
      ...(status !== undefined ? { status } : {}),
      ...(hint ? { hint } : {}),
      ...(error instanceof OutputDispatchError && error.github ? { github: error.github } : {}),
    }),
  );
}

function callPublishProblem(
  publisher: ReviewOutputPublisher,
  problem: ReviewProblem,
): Promise<ReviewDispatchResult> {
  if (!publisher.publishProblem) {
    throw new TypeError("Review output publisher must provide publishProblem.");
  }

  return publisher.publishProblem(problem);
}

function uniqueOutputPublisherEntries(
  entries: readonly OutputPublisherEntry[],
): readonly OutputPublisherEntry[] {
  const seen = new Set<string>();
  const result: OutputPublisherEntry[] = [];
  for (const entry of entries) {
    if (seen.has(entry.name)) {
      continue;
    }
    seen.add(entry.name);
    result.push(entry);
  }
  return result;
}

const MANAGED_ISSUE_CHANNELS = new Set([
  "github_problem_issue", "gitea_problem_issue", "gitlab_problem_issue",
]);

function reportUrl(
  entry: OutputPublisherEntry,
  raw: Record<string, unknown>,
  externalId?: string,
): string | undefined {
  for (const record of [raw, raw.issue, raw.comment]) {
    if (!isPlainObject(record)) continue;
    for (const url of [record.html_url, record.web_url]) {
      if (isSafeHttpUrl(url)) return url;
    }
  }
  const targetUrl = entry.publisher.reportTargetUrl;
  const id = externalId ?? raw.id;
  if (!isSafeHttpUrl(targetUrl) || (typeof id !== "string" && typeof id !== "number") || !String(id).trim()) {
    return undefined;
  }
  return entry.kind === "gitlab_mr_review" && /^\d+$/u.test(String(id))
    ? `${targetUrl}#note_${id}`
    : targetUrl;
}

function publishedReportUrl(
  entry: OutputPublisherEntry,
  results: readonly DispatchResult[],
  managedIssue: boolean,
): string | undefined {
  for (const result of results) {
    const raw = result.raw;
    if (result.status !== "published" || !isPlainObject(raw) || raw.noOutput || raw.buffered || raw.collected) continue;
    if (managedIssue && raw.action !== "created" && raw.action !== "created_consolidated" && raw.action !== "updated_consolidated") continue;
    const url = reportUrl(entry, raw, result.externalId);
    if (url) return url;
  }
  return undefined;
}

export function createCompositeOutputPublisher(
  linePublishers: readonly OutputPublisherEntry[],
  summaryPublishers: readonly OutputPublisherEntry[],
  recovery?: {
    readonly remote?: PublicationJournal;
    readonly skipChannels?: ReadonlySet<string>;
    readonly signal?: AbortSignal;
    readonly onChannelStart?: (channel: string) => void | Promise<void>;
    readonly onChannelResult?: (
      result: DispatchResult,
      phase: "problem" | "summary",
      finalForChannel?: boolean,
    ) => void | Promise<void>;
  },
): ReviewOutputPublisher | undefined {
  const summaryCapable = uniqueOutputPublisherEntries(
    summaryPublishers.filter((entry) => entry.publisher.publishSummary),
  );
  const lineFlushCapable = uniqueOutputPublisherEntries(
    linePublishers.filter((entry) => entry.publisher.publishSummary),
  );
  const summaryFlushCapable = uniqueOutputPublisherEntries([
    ...lineFlushCapable,
    ...summaryCapable,
  ]);
  const summaryChannelNames = new Set(
    summaryCapable.map((entry) => entry.name),
  );
  // Confirm the full report before sending a linked IM notification.
  const ISSUE_CHANNEL_KINDS: Record<string, true> = {
    github_issue: true,
    github_problem_issue: true,
    github_pr_review: true,
    gitea_issue: true,
    gitea_problem_issue: true,
    gitea_pr_review: true,
    gitlab_mr_review: true,
    gitlab_problem_issue: true,
  };
  const LINKED_IM_CHANNEL_KINDS: Record<string, true> = {
    feishu_bot: true,
    feishu_app: true,
    wecom_bot: true,
    wecom_app: true,
    slack_app: true,
    discord_bot: true,
    telegram_bot: true,
  };
  const calls = new Map<string, number>();
  let summarySequence = 0;
  const invoke = <T>(
    channel: string,
    phase: string,
    work: () => Promise<T>,
    ordinal?: number,
  ): Promise<T> => {
    const key = `${channel}:${phase}`;
    const index = ordinal ?? calls.get(key) ?? 0;
    calls.set(key, index + 1);
    return recovery?.remote
      ? recovery.remote.run(channel, `${phase}:${index}`, work)
      : work();
  };

  if (linePublishers.length === 0 && summaryFlushCapable.length === 0) {
    return undefined;
  }

  return {
    handlesRendering: true,
    publishesProblems: linePublishers.length > 0,
    noProblemsAction: summaryCapable.some(
      (entry) =>
        entry.publisher.noProblemsAction === "publish" ||
        entry.publisher.noProblemsAction === "publish_if_summary",
    )
      ? summaryCapable.every(
          (entry) => entry.publisher.noProblemsAction === "publish_if_summary",
        )
        ? "publish_if_summary"
        : "publish"
      : "suppress",
    reconcilesManagedIssues: summaryCapable.some(
      (entry) => entry.publisher.reconcilesManagedIssues === true,
    ),
    publishEmptySummary: summaryCapable.some(
      (entry) =>
        entry.publisher.publishEmptySummary &&
        entry.publisher.noProblemsAction !== "suppress",
    ),
    async publishProblem(
      problem: ReviewProblem,
    ): Promise<readonly DispatchResult[]> {
      const results: DispatchResult[] = [];
      for (const entry of linePublishers) {
        if (recovery?.skipChannels?.has(entry.name)) {
          continue;
        }
        recovery?.signal?.throwIfAborted();
        await recovery?.onChannelStart?.(entry.name);
        const firstResult = results.length;
        try {
          appendPublisherResults(
            results,
            await invoke(entry.name, "problem", () =>
              callPublishProblem(entry.publisher, problem),
            ),
          );
        } catch (error) {
          logDispatchFailure(entry.name, "problem", error);
          results.push(
            createFailedDispatchResult(entry.name, "problem", error),
          );
        }
        for (const result of results.slice(firstResult)) {
          await recovery?.onChannelResult?.(result, "problem");
        }
      }
      return results;
    },
    ...(summaryFlushCapable.length > 0
      ? {
          async publishSummary(
            summary: string,
            problems?: readonly ReviewProblem[],
            options?: ReviewSummaryPublishOptions,
          ): Promise<readonly DispatchResult[]> {
            const results: DispatchResult[] = [];
            const summaryOrdinal = summarySequence++;
            const noProblems = (problems?.length ?? 0) === 0;
            const bypassNoProblemsPolicy =
              options?.bypassNoProblemsPolicy === true;
            const entries = [
              ...(noProblems ? summaryCapable : summaryFlushCapable),
            ].sort(
              (a, b) =>
                Number(
                  b.kind !== undefined && ISSUE_CHANNEL_KINDS[b.kind] === true,
                ) -
                Number(
                  a.kind !== undefined && ISSUE_CHANNEL_KINDS[a.kind] === true,
                ),
            );
            let issueLinkUrl = options?.summaryIssueUrl;
            for (const entry of entries) {
              const publisher = entry.publisher;
              const kind = entry.kind;
              const managedIssue = kind !== undefined && MANAGED_ISSUE_CHANNELS.has(kind);
              const canLinkReport = kind !== undefined && ISSUE_CHANNEL_KINDS[kind] === true &&
                (!managedIssue || (!noProblems && (!publisher.perProblemIssues || problems?.length === 1)));
              if (recovery?.skipChannels?.has(entry.name)) {
                if (canLinkReport && !issueLinkUrl) {
                  const receipt = recovery.remote?.confirmedReport(entry.name, `summary:${summaryOrdinal}`, managedIssue);
                  if (receipt) issueLinkUrl = reportUrl(entry, receipt);
                }
                continue;
              }
              if (!summaryChannelNames.has(entry.name) && noProblems) {
                continue;
              }
              if (
                !bypassNoProblemsPolicy &&
                noProblems &&
                publisher.reconcilesManagedIssues !== true
              ) {
                if (publisher.noProblemsAction === "suppress") {
                  continue;
                }
                if (
                  publisher.noProblemsAction === "publish_if_summary" &&
                  !summary.trim()
                ) {
                  continue;
                }
              }
              if (publisher.publishSummary) {
                recovery?.signal?.throwIfAborted();
                await recovery?.onChannelStart?.(entry.name);
                const firstResult = results.length;
                const isLinkedImChannel =
                  kind !== undefined && LINKED_IM_CHANNEL_KINDS[kind] === true;
                const effectiveOptions =
                  isLinkedImChannel && issueLinkUrl
                    ? { ...options, summaryIssueUrl: issueLinkUrl }
                    : options;
                try {
                  appendPublisherResults(
                    results,
                    await invoke(
                      entry.name,
                      "summary",
                      () =>
                        publisher.publishSummary!(
                          summary,
                          problems,
                          effectiveOptions,
                        ),
                      summaryOrdinal,
                    ),
                  );
                } catch (error) {
                  logDispatchFailure(entry.name, "summary", error);
                  results.push(
                    createFailedDispatchResult(entry.name, "summary", error),
                  );
                }
                const produced = results.slice(firstResult);
                if (canLinkReport && !issueLinkUrl) {
                  issueLinkUrl = publishedReportUrl(entry, produced, managedIssue);
                }
                for (const result of produced.length > 0
                  ? produced
                  : [
                      {
                        channel: entry.name,
                        status: "published" as const,
                        raw: { noOutput: true },
                      },
                    ]) {
                  await recovery?.onChannelResult?.(
                    result,
                    "summary",
                    options?.finalForChannel,
                  );
                }
              }
            }
            return results;
          },
        }
      : {}),
  };
}

const feishuAppClients = new WeakMap<
  OutputChannelConfig,
  { secret: string; client: FeishuAppClient }
>();

/** One IM connection registry per config generation; credential-keyed clients. */
const imConnectionRegistries = new WeakMap<AppConfig, ImConnectionRegistry>();

/**
 * File member-directory wiring (IM-08). One host per config generation; each
 * channel acquires its scope-isolated view exactly once (refcount 1) — views
 * are released by generation dispose (IM-17 wiring). Directory data never
 * reaches prompts or durable records beyond the opaque member key.
 */
const memberDirectoryHosts = new WeakMap<AppConfig, MemberDirectoryService>();
const memberDirectoryViews = new WeakMap<
  AppConfig,
  Map<string, Promise<MemberDirectoryView>>
>();

function readFileDirectoryConfig(
  channelConfig: Record<string, unknown>,
): FileDirectoryConfig | undefined {
  const directory = channelConfig.member_directory;
  if (
    directory === null ||
    typeof directory !== "object" ||
    Array.isArray(directory)
  )
    return undefined;
  const record = directory as Record<string, unknown>;
  if (record.source !== "file") return undefined;
  return directory as FileDirectoryConfig;
}

type FileDirectoryConfig = {
  readonly source: "file";
  readonly path: string;
  readonly directory_id: string;
  readonly identity_scope: { readonly kind: string; readonly id: string };
  readonly watch?: boolean | undefined;
  readonly debounce_ms?: number | undefined;
  readonly poll_interval_seconds?: number | undefined;
  readonly allowed_root?: string | undefined;
};

async function acquireFileDirectoryView(
  config: AppConfig,
  channelName: string,
  directory: FileDirectoryConfig,
  baseDir: string,
): Promise<MemberDirectoryView> {
  let views = memberDirectoryViews.get(config);
  if (views === undefined) {
    views = new Map();
    memberDirectoryViews.set(config, views);
  }
  const key = `${channelName}\0${directory.path}\0${directory.directory_id}`;
  let view = views.get(key);
  if (view !== undefined) return view;
  view = (async () => {
    let host = memberDirectoryHosts.get(config);
    if (host === undefined) {
      host = new MemberDirectoryService();
      memberDirectoryHosts.set(config, host);
    }
    return host.acquire({
      path: directory.path,
      baseDir,
      directoryId: directory.directory_id,
      identityScope: directory.identity_scope,
      ...(directory.allowed_root !== undefined
        ? { allowedRoot: directory.allowed_root }
        : {}),
      ...(directory.watch !== undefined ? { watch: directory.watch } : {}),
      ...(directory.debounce_ms !== undefined
        ? { debounceMs: directory.debounce_ms }
        : {}),
      ...(directory.poll_interval_seconds !== undefined
        ? { pollIntervalSeconds: directory.poll_interval_seconds }
        : {}),
    });
  })();
  views.set(key, view);
  return view;
}

interface FileDirectoryMention {
  readonly mentionText: string;
  readonly mobileReminder: string | undefined;
}

const NO_DIRECTORY_MENTION: FileDirectoryMention = {
  mentionText: "",
  mobileReminder: undefined,
};

/**
 * Resolves the commit author against a file member directory (member-directory
 * design §3): exact scoped vcs account first, explicit author_mappings, then
 * the deterministic tiers — guess stays OFF unless the channel opts in
 * (channel.guess_author; file sources default false). The snapshot read here
 * pins every later split of this report (D15). Unavailable, dirty or ambiguous
 * directories never degrade to @all and never block the report itself.
 */
async function resolveFileDirectoryMention(options: {
  readonly config: AppConfig;
  readonly channelKind: string;
  readonly channelName: string;
  readonly directory: FileDirectoryConfig;
  readonly authorMappings?: Record<string, string> | undefined;
  readonly guessAuthor: boolean;
  readonly guesser?: ChannelAuthorGuesser | undefined;
  readonly reviewEvent: ReviewEvent;
  readonly baseDir: string;
}): Promise<FileDirectoryMention> {
  const view = await acquireFileDirectoryView(
    options.config,
    options.channelName,
    options.directory,
    options.baseDir,
  ).catch(() => undefined);
  if (view === undefined) return NO_DIRECTORY_MENTION;
  const snapshot = view.getSnapshot();
  if (snapshot.status !== "ready" || snapshot.members === undefined)
    return NO_DIRECTORY_MENTION;
  const users = memberDirectoryChannelUsers(snapshot.members);
  const match = await resolveChannelAuthor({
    channelKind: options.channelKind,
    input: {
      author: options.reviewEvent.author,
      provider: options.reviewEvent.provider,
      submitterWorkspace:
        options.reviewEvent.provider === "p4"
          ? options.reviewEvent.submitterWorkspace
          : undefined,
      sourceTrigger: options.reviewEvent.triggerName,
    },
    directory: { listUsers: async () => users },
    policy: {
      mappings: options.authorMappings,
      guessAuthor: options.guessAuthor,
      emailBlacklist: options.config.outputs.author_resolution?.email_blacklist,
    },
    guesser: options.guesser,
  });
  if (match.status !== "matched") return NO_DIRECTORY_MENTION;
  const member = users.find((user) => user.id === match.userId);
  if (member === undefined) return NO_DIRECTORY_MENTION;
  const rendered = renderMemberDirectoryMention(options.channelKind, member);
  if (rendered.kind === "inline")
    return { mentionText: rendered.markup, mobileReminder: undefined };
  if (rendered.kind === "text_reminder")
    return { mentionText: "", mobileReminder: rendered.mobile };
  return NO_DIRECTORY_MENTION;
}

/** Resolve identities outside report rendering; native controls are added only after escaping. */
async function resolveSocialImAuthorId(options: {
  config: AppConfig;
  channel: OutputChannelConfig;
  client: SocialImClient;
  destination: string;
  event: ReviewEvent;
  baseDir: string;
  workspaceId: string | undefined;
  guesser?: ChannelAuthorGuesser | undefined;
}): Promise<string | undefined> {
  const { channel, config, event, client } = options;
  const directory = channel.member_directory;
  const policy = {
    mappings: channel.author_mappings,
    guessAuthor: channel.guess_author === true,
    emailBlacklist: config.outputs.author_resolution?.email_blacklist,
  };
  const input = {
    author: event.author,
    provider: event.provider,
    sourceTrigger: event.triggerName,
    submitterWorkspace:
      event.provider === "p4" ? event.submitterWorkspace : undefined,
  };
  if (directory === undefined) {
    const match = matchChannelAuthor(input, undefined, policy);
    return match.status === "matched" ? match.userId : undefined;
  }
  const ids = new Map<string, string>();
  const listUsers = async (): Promise<readonly ChannelUser[]> => {
    if ("source" in directory && directory.source === "file") {
      const c = client.connection;
      const expectedScope =
        c.kind === "slack_app"
          ? c.team_id
          : c.kind === "discord_bot"
            ? c.guild_id
            : c.bot_id;
      if (directory.identity_scope.id !== expectedScope) return [];
      const view = await acquireFileDirectoryView(
        config,
        channel.name,
        directory,
        options.baseDir,
      );
      const snapshot = view.getSnapshot();
      if (snapshot.status !== "ready" || !snapshot.members) return [];
      const users = memberDirectoryChannelUsers(snapshot.members);
      for (const user of users) ids.set(user.id, user.mentionId);
      return users;
    }
    const users = await client.members(
      options.destination,
      resolveChannelDirectoryCacheTtlSeconds({
        channel:
          "cache_ttl_seconds" in directory
            ? directory.cache_ttl_seconds
            : undefined,
        global: config.outputs.author_resolution?.directory_cache_ttl_seconds,
      }),
    );
    for (const user of users) ids.set(user.id, user.id);
    return users;
  };
  const match = await resolveChannelAuthor({
    channelKind: channel.kind,
    input,
    directory: { listUsers },
    policy,
    guesser:
      channel.guess_author === true
        ? (options.guesser ??
          ((input, users) =>
            createConfiguredAuthorGuesser(config, options.workspaceId)(
              input,
              users,
            )))
        : undefined,
  });
  return match.status === "matched" ? ids.get(match.userId) : undefined;
}

function publicationCoverage(options?: ReviewSummaryPublishOptions) {
  if (!options?.reviewedFiles && !options?.incompleteCoverage) return;
  return {
    ...(options.reviewedFiles ? { reviewedFiles: options.reviewedFiles } : {}),
    ...(options.incompleteCoverage ? { incompleteCoverage: true } : {}),
  };
}

export function createOutputPublisherFromConfig(
  config: AppConfig,
  channelName?: string,
  pullNumber?: number,
  workspaceId?: string,
  reviewEvent?: ReviewEvent,
  baseDir = process.cwd(),
  resolvedTriggerToken?: string,
  resolutionAnalyzer?: ProblemResolutionAnalyzer,
  authorGuesser?: ChannelAuthorGuesser,
  cardActionIssuer?: CardActionIssuerOptions,
  feedbackContext?: { store: ReviewFeedbackStore; runId: string; payload: unknown; diff?: ParsedDiff },
  specialistAgents?: string,
  specialistStatus?: string,
): ReviewOutputPublisher | undefined {
  const channels = config.outputs.channels;
  if (channels.length === 0) {
    return undefined;
  }

  const channel = channelName
    ? channels.find((c) => c.name === channelName)
    : channels.find(
        (c) =>
          c.kind === "gitea_pr_review" ||
          c.kind === "github_pr_review" ||
          c.kind === "gitlab_mr_review",
      );

  if (!channel) {
    return undefined;
  }

  const channelConfig = channel as Record<string, unknown>;
  const triggerName = channelConfig.trigger as string | undefined;
  const isPrReview =
    channel.kind === "gitea_pr_review" ||
    channel.kind === "github_pr_review" ||
    channel.kind === "gitlab_mr_review";
  const supportedTriggerKinds =
    channel.kind === "gitea_pr_review" ||
    channel.kind === "gitea_issue" ||
    channel.kind === "gitea_problem_issue"
      ? ["gitea", "forgejo"]
      : channel.kind === "github_pr_review" ||
          channel.kind === "github_issue" ||
          channel.kind === "github_problem_issue"
        ? ["github"]
        : channel.kind === "gitlab_mr_review" ||
            channel.kind === "gitlab_problem_issue"
          ? ["gitlab"]
          : [];

  // Outbound attribution (E04): a channel without an explicit `trigger` pins
  // publishes through the trigger that accepted this event, so each run posts
  // to its owning host with that trigger's base_url/token_env. An explicit
  // channel trigger stays pinned; without any event the first supported
  // trigger remains the fallback.
  const eventTrigger =
    triggerName === undefined && reviewEvent?.triggerName !== undefined
      ? config.triggers.find(
          (t) =>
            t.name === reviewEvent.triggerName &&
            supportedTriggerKinds.includes(t.kind),
        )
      : undefined;
  const trigger =
    isPrReview || supportedTriggerKinds.length > 0
      ? triggerName
        ? config.triggers.find(
            (t) =>
              t.name === triggerName && supportedTriggerKinds.includes(t.kind),
          )
        : (eventTrigger ??
          config.triggers.find((t) => supportedTriggerKinds.includes(t.kind)))
      : undefined;
  const triggerConfig = (trigger ?? {}) as Record<string, unknown>;
  const sourceTrigger =
    trigger ??
    (reviewEvent?.triggerName !== undefined
      ? config.triggers.find((t) => t.name === reviewEvent.triggerName)
      : undefined);
  const sourceTriggerConfig = (sourceTrigger ?? {}) as Record<string, unknown>;
  const baseUrl =
    (channelConfig.base_url as string | undefined) ??
    (triggerConfig.base_url as string | undefined);
  const linkBaseUrl =
    supportedTriggerKinds.length > 0
      ? baseUrl
      : sourceTrigger && isGitRemoteTriggerKind(sourceTrigger.kind)
        ? (sourceTriggerConfig.base_url as string | undefined)
        : undefined;
  // GitHub triggers carry `base_url` as the host (github.com / GHE host) for App
  // JWT and git clone, but GitHub REST dispatchers need the API base. Derive it
  // for GitHub channels only; leave `baseUrl` (host) for URL-template links and
  // for gitea/gitlab dispatchers.
  const githubApiBaseUrl = baseUrl
    ? resolveGithubApiBaseUrl(baseUrl)
    : undefined;
  const commitUrlTemplate =
    readString(channelConfig, "commit_url_template", "commitUrlTemplate") ??
    readString(sourceTriggerConfig, "commit_url_template", "commitUrlTemplate");
  const revisionUrlTemplate =
    readString(channelConfig, "revision_url_template", "revisionUrlTemplate") ??
    readString(
      sourceTriggerConfig,
      "revision_url_template",
      "revisionUrlTemplate",
    );
  const changeUrlTemplate =
    readString(channelConfig, "change_url_template", "changeUrlTemplate") ??
    readString(sourceTriggerConfig, "change_url_template", "changeUrlTemplate");
  const targetUrlTemplates: TargetUrlTemplateOptions = {
    ...(commitUrlTemplate ? { commitUrlTemplate } : {}),
    ...(revisionUrlTemplate ? { revisionUrlTemplate } : {}),
    ...(changeUrlTemplate ? { changeUrlTemplate } : {}),
    ...(linkBaseUrl ? { baseUrl: linkBaseUrl } : {}),
  };
  const noProblemsAction = resolveNoProblemsAction(
    config,
    channel,
    workspaceId,
  );
  const workspaceLabels = workspaceId
    ? (() => {
        try {
          const ws = resolveWorkspaceConfig(config, workspaceId);
          return ws.review?.labels;
        } catch {
          return undefined;
        }
      })()
    : undefined;
  const autoTag = workspaceLabels?.auto_tag ?? config.review.labels?.auto_tag;
  const reviewedTag =
    workspaceLabels?.reviewed_tag ?? config.review.labels?.reviewed_tag;
  const channelToken = resolveSecretField(channelConfig, "token", "token_env");
  const triggerToken = resolveSecretField(triggerConfig, "token", "token_env");
  const resolvedToken =
    channelToken ?? triggerToken ?? resolvedTriggerToken ?? "";
  const explicitOwner = channelConfig.owner as string | undefined;
  const explicitRepo = channelConfig.repo as string | undefined;
  const workspaceRepoRef = trigger
    ? resolveWorkspaceRepoRef(config, trigger.name, workspaceId)
    : undefined;
  // Match-rule workspaces carry no source_repo, so the accepted event's
  // repoRef is the only repository identity (E04); legacy bindings keep
  // their workspace-pinned repo untouched.
  const parsedRepo = parseRepoRef(
    explicitOwner && explicitRepo
      ? undefined
      : (explicitRepo ?? workspaceRepoRef ?? reviewEvent?.repoRef),
  );
  const owner = explicitOwner ?? parsedRepo?.owner;
  const repo = explicitOwner ? explicitRepo : parsedRepo?.repo;
  // GitLab project paths may contain multiple namespace segments. Preserve
  // the complete accepted target path instead of requiring owner/repo shape.
  const repoRef =
    owner && repo
      ? `${owner}/${repo}`
      : channel.kind === "gitlab_mr_review" ||
          channel.kind === "gitlab_problem_issue"
        ? (explicitRepo ?? workspaceRepoRef ?? reviewEvent?.repoRef)
        : workspaceRepoRef;
  const buildReportTarget = (
    targetKind: "pull_request" | "issue",
    provider: string,
    repository: string,
    path: string,
    number: number,
  ): Pick<ReviewOutputPublisher, "reportTargetUrl"> => {
    if (reviewEvent?.targetKind !== targetKind || !Number.isSafeInteger(number) || number <= 0) return {};
    const repoUrl = buildTemplateRepoContext({
      provider,
      repoRef: repository,
      ...(baseUrl ? { baseUrl } : {}),
    })?.url;
    return repoUrl ? { reportTargetUrl: `${repoUrl.replace(/\/+$/u, "")}/${path}/${number}` } : {};
  };
  const rendering = createChannelRendering(
    config,
    channel,
    workspaceId,
    reviewEvent,
    repoRef,
    baseDir,
    targetUrlTemplates,
    undefined,
    specialistAgents,
    specialistStatus,
  );
  const publishEmptySummary = noProblemsAction === "publish";
  const channelSeverityLabelPrefix = readString(
    channelConfig,
    "severity_label_prefix",
    "severityLabelPrefix",
  );
  const channelSeverityLabelColors = isPlainObject(
    channelConfig.severity_label_colors,
  )
    ? (channelConfig.severity_label_colors as Readonly<Record<string, string>>)
    : undefined;
  const problemIssueMaxRecentIssues = resolveProblemIssueMaxRecentIssues(
    config,
    workspaceId,
  );
  const channelReviewMode = readString(
    channelConfig,
    "review_mode",
    "reviewMode",
  ) as "auto" | "review" | "comment" | undefined;
  const channelReviewEvent = readString(
    channelConfig,
    "review_event",
    "reviewEvent",
  ) as "COMMENT" | "REQUEST_CHANGES" | undefined;
  const channelReviewUpdateStrategy = readString(
    channelConfig,
    "review_update_strategy",
    "reviewUpdateStrategy",
  ) as "always_new" | "update_existing" | undefined;
  const headSha = reviewEvent?.headSha;
  const issueRecovery = (project: string | number) => {
    if (!feedbackContext || !trigger?.review_feedback?.enabled ||
        !reviewEvent || reviewEvent.provider !== trigger.kind || pullNumber === undefined || baseUrl !== trigger.base_url ||
        (project !== workspaceRepoRef && !(trigger.kind === "gitlab" && String(project) === trigger.review_feedback.repository_id))) return {};
    return managedIssueReceipts(feedbackContext.store, bindReviewFeedback(trigger,
      buildWebhookConfigFromTrigger(config, trigger), feedbackContext.store), reviewEvent, feedbackContext.payload,
      feedbackContext.runId, pullNumber, trigger, channel.name, channel.reopen_on_recurrence === true);
  };
  const feedback = feedbackContext && trigger?.review_feedback?.enabled && reviewEvent &&
    trigger.kind === reviewEvent.provider && channel.kind === (trigger.kind === "forgejo" ? "gitea" : trigger.kind) + "_pr_review" &&
    channelReviewUpdateStrategy !== "always_new" && baseUrl === triggerConfig.base_url &&
    workspaceRepoRef === `${owner}/${repo}` && pullNumber !== undefined
    ? managedReviewFeedback(feedbackContext.store, bindReviewFeedback(trigger,
      buildWebhookConfigFromTrigger(config, trigger), feedbackContext.store),
    reviewEvent, feedbackContext.payload, feedbackContext.runId, channel.name, pullNumber, trigger, feedbackContext.diff) : undefined;
  const replyDestination = trigger?.kind === "gitlab" ? (channelConfig.project_id ?? channelConfig.projectId ?? repoRef)
    : `${owner}/${repo}`;
  const replies = !supportedTriggerKinds.length || baseUrl === trigger?.base_url
    ? reportReplies(config, feedbackContext, reviewEvent, sourceTrigger, channel, pullNumber, replyDestination) : undefined;
  const recordReport = replies?.im ?? (feedbackContext && sourceTrigger?.review_feedback?.enabled && reviewEvent &&
    sourceTrigger.kind === reviewEvent.provider && pullNumber !== undefined &&
    (channel.kind === "telegram_bot" || channel.kind === "feishu_app")
    ? imReportRecorder(config, feedbackContext.store, bindReviewFeedback(sourceTrigger,
      buildWebhookConfigFromTrigger(config, sourceTrigger), feedbackContext.store), reviewEvent, feedbackContext.payload,
    feedbackContext.runId, pullNumber, sourceTrigger, channel) : undefined);

  if (
    channel.kind === "slack_app" ||
    channel.kind === "discord_bot" ||
    channel.kind === "telegram_bot"
  ) {
    const connection = config.im?.connections?.[channel.connection ?? ""];
    if (
      !connection ||
      connection.enabled === false ||
      connection.kind !== channel.kind ||
      (connection.kind !== "slack_app" &&
        connection.kind !== "discord_bot" &&
        connection.kind !== "telegram_bot")
    )
      throw new Error("Social IM channel connection is unavailable.");
    const registry = imConnectionRegistryFor(config, { env: resolveEnv });
    const client = registry.social(connection);
    const destination =
      channel.kind === "telegram_bot" ? channel.chat_id! : channel.channel_id!;
    const problems: ReviewProblem[] = [];
    let flush: Promise<DispatchResult> | undefined;
    return {
      handlesRendering: true,
      noProblemsAction,
      publishEmptySummary,
      async publishProblem(problem): Promise<DispatchResult> {
        problems.push(problem);
        return {
          channel: channel.name,
          status: "published",
          raw: { collected: true },
        };
      },
      async publishSummary(
        summary,
        summaryProblems,
        options,
      ): Promise<DispatchResult> {
        flush ??= (async (): Promise<DispatchResult> => {
          if (
            !client.isReady(destination) &&
            !(await client.refreshReadiness(destination))
          )
            return {
              channel: channel.name,
              status: "failed",
              raw: { kind: "rejected", code: "destination_not_ready" },
            };
          let authorUserId: string | undefined;
          if (
            reviewEvent &&
            channel.mention_author !== false &&
            (channel.mention_author === true ||
              channel.member_directory ||
              channel.author_mappings)
          ) {
            try {
              authorUserId = await resolveSocialImAuthorId({
                config,
                channel,
                client,
                destination,
                event: reviewEvent,
                baseDir,
                workspaceId,
                guesser: authorGuesser,
              });
            } catch {
              console.warn(
                "[outputs] Social IM member directory unavailable; sending report without mentions.",
              );
            }
          }
          const rendered = (summaryProblems ?? problems).map((problem) =>
            rendering.renderProblem(problem),
          );
          const renderedSummary = rendering.renderSummary(summary, rendered, options?.title);
          const hint = replies?.im ? replyHint(rendered) : "";
          const content = options?.summaryIssueUrl
            ? buildImIssueLinkSections(
                rendered,
                renderedSummary,
                {
                  url: options.summaryIssueUrl,
                  label: "View full report",
                },
                "titles",
                rendering.repository,
              ).join("\n") + hint
            : [
                renderedSummary + hint,
                ...(rendered.length
                  ? [`## Problems (${rendered.length})`]
                  : []),
                ...rendered.map(
                  (problem) => problem.renderedMarkdown ?? problem.message,
                ),
              ].join("\n\n");
          const message =
            channel.kind === "telegram_bot"
              ? toTelegramMessage(
                  content,
                  options?.summaryIssueUrl,
                  authorUserId,
                )
              : {
                  text:
                    channel.kind === "slack_app"
                      ? toBoundedSlackMarkdown(
                          content,
                          options?.summaryIssueUrl,
                          authorUserId,
                        )
                      : toDiscordMarkdown(
                          content,
                          options?.summaryIssueUrl,
                          authorUserId,
                        ),
                  ...(channel.kind === "discord_bot" && authorUserId
                    ? { allowedUserMentions: [authorUserId] }
                    : {}),
                };
          const result = await client.sendMessage(destination, message);
          if (result.kind === "delivered") await recordReport?.(result.receipt.messageId, summaryProblems ?? problems);
          return result.kind === "delivered"
            ? {
                channel: channel.name,
                status: "published",
                externalId: result.receipt.messageId,
              }
            : {
                channel: channel.name,
                status: "failed",
                raw: {
                  kind: result.kind,
                  code: result.code,
                  ...(result.kind === "rejected" && result.retryAt
                    ? { retryAt: result.retryAt }
                    : {}),
                },
              };
        })();
        return flush;
      },
    };
  }

  if (channel.kind === "gitea_pr_review") {
    if (!baseUrl || !owner || !repo || pullNumber === undefined) {
      return undefined;
    }

    const dispatcher = createGiteaPullRequestReviewDispatcher({
      ...(feedback ? { feedback } : {}),
      baseUrl,
      ...(resolvedToken ? { token: resolvedToken } : {}),
      owner,
      repo,
      pullNumber,
      channelName: channel.name,
      ...(channelSeverityLabelPrefix
        ? { severityLabelPrefix: channelSeverityLabelPrefix }
        : {}),
      ...(channelSeverityLabelColors
        ? { severityLabelColors: channelSeverityLabelColors }
        : {}),
      ...(autoTag ? { autoTag } : {}),
      ...(reviewedTag ? { reviewedTag } : {}),
      ...(channelReviewMode ? { reviewMode: channelReviewMode } : {}),
      ...(channelReviewEvent ? { reviewEvent: channelReviewEvent } : {}),
      ...(channelReviewUpdateStrategy
        ? { reviewUpdateStrategy: channelReviewUpdateStrategy }
        : {}),
      ...(headSha ? { headSha } : {}),
      ...(resolutionAnalyzer ? { resolutionAnalyzer } : {}),
    });

    return {
      ...buildReportTarget("pull_request", "gitea", `${owner}/${repo}`, "pulls", pullNumber),
      handlesRendering: true,
      noProblemsAction,
      publishEmptySummary,
      async publishProblem(problem: ReviewProblem): Promise<DispatchResult> {
        return dispatcher.publishProblem(rendering.renderProblem(problem));
      },
      ...(dispatcher.publishSummary
        ? {
            async publishSummary(
              summary: string,
              problems?: readonly ReviewProblem[],
              options?: ReviewSummaryPublishOptions,
            ): Promise<DispatchResult> {
              const renderedProblems = (problems ?? []).map((problem) =>
                rendering.renderProblem(problem),
              );
              const refs = channelReviewUpdateStrategy !== "always_new" ? replies?.references?.(renderedProblems) : undefined;
              const result = await dispatcher.publishSummary!(
                rendering.renderSummary(summary, renderedProblems, options?.title),
                refs ? withReplyReferences(renderedProblems, refs) : renderedProblems,
                publicationCoverage(options),
              );
              return refs && replies?.summary ? replies.summary(result, renderedProblems) : result;
            },
          }
        : {}),
    };
  }

  if (channel.kind === "github_pr_review") {
    if (!owner || !repo || pullNumber === undefined) {
      return undefined;
    }

    const dispatcher = createGithubPullRequestReviewDispatcher({
      ...(feedback ? { feedback } : {}),
      ...(githubApiBaseUrl ? { baseUrl: githubApiBaseUrl } : {}),
      ...(resolvedToken ? { token: resolvedToken } : {}),
      owner,
      repo,
      pullNumber,
      channelName: channel.name,
      ...(channelSeverityLabelPrefix
        ? { severityLabelPrefix: channelSeverityLabelPrefix }
        : {}),
      ...(channelSeverityLabelColors
        ? { severityLabelColors: channelSeverityLabelColors }
        : {}),
      ...(autoTag ? { autoTag } : {}),
      ...(reviewedTag ? { reviewedTag } : {}),
      ...(channelReviewMode ? { reviewMode: channelReviewMode } : {}),
      ...(channelReviewEvent ? { reviewEvent: channelReviewEvent } : {}),
      ...(channelReviewUpdateStrategy
        ? { reviewUpdateStrategy: channelReviewUpdateStrategy }
        : {}),
      ...(headSha ? { headSha } : {}),
      ...(resolutionAnalyzer ? { resolutionAnalyzer } : {}),
    });

    return {
      ...buildReportTarget("pull_request", "github", `${owner}/${repo}`, "pull", pullNumber),
      handlesRendering: true,
      noProblemsAction,
      publishEmptySummary,
      async publishProblem(problem: ReviewProblem): Promise<DispatchResult> {
        return dispatcher.publishProblem(rendering.renderProblem(problem));
      },
      ...(dispatcher.publishSummary
        ? {
            async publishSummary(
              summary: string,
              problems?: readonly ReviewProblem[],
              options?: ReviewSummaryPublishOptions,
            ): Promise<DispatchResult> {
              const renderedProblems = (problems ?? []).map((problem) =>
                rendering.renderProblem(problem),
              );
              const refs = channelReviewUpdateStrategy !== "always_new" ? replies?.references?.(renderedProblems) : undefined;
              const result = await dispatcher.publishSummary!(
                rendering.renderSummary(summary, renderedProblems, options?.title),
                refs ? withReplyReferences(renderedProblems, refs) : renderedProblems,
                publicationCoverage(options),
              );
              return refs && replies?.summary ? replies.summary(result, renderedProblems) : result;
            },
          }
        : {}),
    };
  }

  if (channel.kind === "github_issue") {
    if (!owner || !repo || pullNumber === undefined) {
      return undefined;
    }

    const dispatcher = createGithubIssueDispatcher({
      ...(githubApiBaseUrl ? { baseUrl: githubApiBaseUrl } : {}),
      ...(resolvedToken ? { token: resolvedToken } : {}),
      owner,
      repo,
      issueNumber: pullNumber,
      channelName: channel.name,
      ...(autoTag ? { autoTag } : {}),
      ...(reviewedTag ? { reviewedTag } : {}),
    });

    const problems: ReviewProblem[] = [];
    return {
      ...buildReportTarget("issue", "github", `${owner}/${repo}`, "issues", pullNumber),
      handlesRendering: true,
      noProblemsAction,
      publishEmptySummary,
      async publishProblem(problem: ReviewProblem): Promise<DispatchResult> {
        problems.push(rendering.renderProblem(problem));
        return {
          channel: channel.name,
          status: "published",
          raw: { collected: true },
        };
      },
      async publishSummary(
        summary: string,
        summaryProblems?: readonly ReviewProblem[],
        options?: ReviewSummaryPublishOptions,
      ): Promise<DispatchResult> {
        const renderedProblems = (summaryProblems ?? problems).map((problem) =>
          rendering.renderProblem(problem),
        );
        return dispatcher.publishAggregatedProblems(
          renderedProblems,
          rendering.renderSummary(summary, renderedProblems, options?.title),
        );
      },
    };
  }

  if (channel.kind === "github_problem_issue") {
    if (!owner || !repo) {
      return undefined;
    }

    const resolvedAction = readString(
      channelConfig,
      "resolved_action",
      "resolvedAction",
    );
    const markerPrefix = readString(
      channelConfig,
      "marker_prefix",
      "markerPrefix",
    );
    const markerLabel = readString(
      channelConfig,
      "marker_label",
      "markerLabel",
    );
    const issueMode = readString(channelConfig, "issue_mode", "issueMode");
    const resolvedIssueMode =
      issueMode === "consolidated" ||
      issueMode === "per_problem" ||
      issueMode === "per_commit"
        ? issueMode
        : undefined;
    const channelLabels =
      Array.isArray(channelConfig.labels) &&
      channelConfig.labels.every((value) => typeof value === "string")
        ? (channelConfig.labels as readonly string[])
        : undefined;
    const assignCommitter = readBoolean(
      channelConfig,
      "assign_committer",
      "assignCommitter",
    );
    const ownersFile = readString(channelConfig, "owners_file", "ownersFile");
    const addOwnersAsAssignees = readBoolean(
      channelConfig,
      "add_owners_as_assignees",
      "addOwnersAsAssignees",
    );
    const notifyFeishuConfig = isPlainObject(channelConfig.notify_feishu)
      ? (channelConfig.notify_feishu as Record<string, unknown>)
      : undefined;
    const notifyFeishuWebhookUrl = notifyFeishuConfig
      ? resolveSecretField(notifyFeishuConfig, "webhook_url", "webhook_url_env")
      : undefined;
    const notifyFeishuSecret = notifyFeishuConfig
      ? resolveSecretField(notifyFeishuConfig, "secret", "secret_env")
      : undefined;
    const authorResolution = buildAuthorResolutionOptions(config, channel);
    const authorAssignment = resolveAuthorAssignment(
      reviewEvent ?? {},
      authorResolution,
    );
    const committerUsername = authorAssignment.username;
    const fallbackCommitterUsername = authorAssignment.fallbackUsername;
    const ref = reviewEvent?.headSha ?? "main";

    const dispatcher = createGithubProblemIssueDispatcher({
      ...issueRecovery(`${owner}/${repo}`),
      ...(githubApiBaseUrl ? { baseUrl: githubApiBaseUrl } : {}),
      ...(resolvedToken ? { token: resolvedToken } : {}),
      owner,
      repo,
      channelName: channel.name,
      ...(markerPrefix ? { markerPrefix } : {}),
      ...(markerLabel ? { markerLabel } : {}),
      ...(channelLabels ? { labels: channelLabels } : {}),
      ...(resolvedIssueMode ? { issueMode: resolvedIssueMode } : {}),
      ...(resolvedAction === "none" ||
      resolvedAction === "close" ||
      resolvedAction === "mark_resolved"
        ? { resolvedAction }
        : {}),
      ...(problemIssueMaxRecentIssues !== undefined
        ? { maxRecentIssues: problemIssueMaxRecentIssues }
        : {}),
      ...(authorAssignment.blocked
        ? { assignCommitter: false }
        : assignCommitter !== undefined
          ? { assignCommitter }
          : {}),
      ...(committerUsername ? { committerUsername } : {}),
      ...(fallbackCommitterUsername ? { fallbackCommitterUsername } : {}),
      ...(ownersFile ? { ownersFilePath: ownersFile } : {}),
      ...(addOwnersAsAssignees !== undefined ? { addOwnersAsAssignees } : {}),
      ...(channelSeverityLabelPrefix
        ? { severityLabelPrefix: channelSeverityLabelPrefix }
        : {}),
      ...(channelSeverityLabelColors
        ? { severityLabelColors: channelSeverityLabelColors }
        : {}),
      ...(notifyFeishuWebhookUrl
        ? {
            notifyFeishu: {
              webhookUrl: notifyFeishuWebhookUrl,
              ...(notifyFeishuSecret ? { secret: notifyFeishuSecret } : {}),
            },
          }
        : {}),
      ...(autoTag ? { autoTag } : {}),
      ...(reviewedTag ? { reviewedTag } : {}),
      ...(resolutionAnalyzer ? { resolutionAnalyzer } : {}),
      ref,
      ...(reviewEvent?.headSha ? { headSha: reviewEvent.headSha } : {}),
      ...(reviewEvent?.targetKind
        ? { targetKind: reviewEvent.targetKind }
        : {}),
      ...(pullNumber !== undefined ? { pullNumber } : {}),
      ...(reviewEvent?.branch ? { branch: reviewEvent.branch } : {}),
    });

    let reconciled = false;
    return {
      handlesRendering: true,
      publishesProblems: false,
      reconcilesManagedIssues: true,
      perProblemIssues: resolvedIssueMode === "per_problem",
      noProblemsAction,
      publishEmptySummary,
      async publishProblem(): Promise<DispatchResult> {
        return {
          channel: channel.name,
          status: "published",
          raw: { collected: true },
        };
      },
      async publishSummary(
        summary: string,
        summaryProblems?: readonly ReviewProblem[],
        options?: ReviewSummaryPublishOptions,
      ): Promise<readonly DispatchResult[]> {
        if (options?.skipReconcile) {
          return [];
        }
        if (reconciled) {
          return [];
        }
        reconciled = true;
        const renderedProblems = (summaryProblems ?? []).map((problem) =>
          rendering.renderProblem(problem),
        );
        const results = await dispatcher.reconcileProblems(
          renderedProblems,
          rendering.renderSummary(summary, renderedProblems, options?.title),
          publicationCoverage(options),
        );
        return replies?.issues && baseUrl === trigger?.base_url ? replies.issues(results, renderedProblems) : results;
      },
    };
  }

  if (channel.kind === "gitlab_mr_review") {
    const projectId =
      channelConfig.project_id ?? channelConfig.projectId ?? repoRef;
    const mergeRequestIid =
      readNumber(channelConfig, "merge_request_iid", "mergeRequestIid") ??
      pullNumber;
    if (
      (typeof projectId !== "string" && typeof projectId !== "number") ||
      mergeRequestIid === undefined
    ) {
      return undefined;
    }

    const dispatcher = createGitlabMergeRequestReviewDispatcher({
      ...(feedbackContext && trigger?.review_feedback?.enabled && reviewEvent?.provider === "gitlab" &&
        trigger.kind === "gitlab" && pullNumber === mergeRequestIid && baseUrl === trigger.base_url &&
        (projectId === workspaceRepoRef || String(projectId) === trigger.review_feedback.repository_id)
        ? { feedback: managedReviewFeedback(feedbackContext.store, bindReviewFeedback(trigger,
          buildWebhookConfigFromTrigger(config, trigger), feedbackContext.store), reviewEvent, feedbackContext.payload,
        feedbackContext.runId, channel.name, mergeRequestIid, trigger, feedbackContext.diff) } : {}),
      ...(baseUrl ? { baseUrl } : {}),
      ...(resolvedToken ? { token: resolvedToken } : {}),
      projectId,
      mergeRequestIid,
      ...(reviewEvent?.baseSha ? { baseSha: reviewEvent.baseSha } : {}),
      ...(reviewEvent?.baseSha ? { startSha: reviewEvent.baseSha } : {}),
      ...(reviewEvent?.headSha ? { headSha: reviewEvent.headSha } : {}),
      channelName: channel.name,
      ...(channelSeverityLabelPrefix
        ? { severityLabelPrefix: channelSeverityLabelPrefix }
        : {}),
      ...(channelSeverityLabelColors
        ? { severityLabelColors: channelSeverityLabelColors }
        : {}),
      ...(autoTag ? { autoTag } : {}),
      ...(reviewedTag ? { reviewedTag } : {}),
    });

    return {
      ...(typeof projectId === "string" && !/^\d+$/u.test(projectId)
        ? buildReportTarget("pull_request", "gitlab", projectId, "-/merge_requests", mergeRequestIid)
        : {}),
      handlesRendering: true,
      noProblemsAction,
      publishEmptySummary,
      async publishProblem(problem: ReviewProblem): Promise<DispatchResult> {
        return dispatcher.publishProblem(rendering.renderProblem(problem));
      },
      ...(dispatcher.publishSummary
        ? {
            async publishSummary(
              summary: string,
              problems?: readonly ReviewProblem[],
              options?: ReviewSummaryPublishOptions,
            ): Promise<DispatchResult> {
              const renderedProblems = (problems ?? []).map((problem) =>
                rendering.renderProblem(problem),
              );
              const refs = mergeRequestIid === pullNumber
                ? replies?.references?.(renderedProblems) : undefined;
              const guide = refs?.length ? "\n\n" + refs.map((ref, i) => "#" + (i + 1) + " " + ref).join("\n\n") +
                (renderedProblems.some(p => p.needsConfirmation) ? "\n\n仅在误判时引用对应的问题行并回复 `误判`。" : "") : "";
              const result = await dispatcher.publishSummary!(
                rendering.renderSummary(summary, renderedProblems, options?.title) + guide, renderedProblems);
              return refs && replies?.summary ? replies.summary(result, renderedProblems) : result;
            },
          }
        : {}),
    };
  }

  if (channel.kind === "gitlab_problem_issue") {
    const projectId =
      channelConfig.project_id ?? channelConfig.projectId ?? repoRef;
    if (
      !baseUrl ||
      (typeof projectId !== "string" && typeof projectId !== "number")
    ) {
      return undefined;
    }

    const resolvedAction = readString(
      channelConfig,
      "resolved_action",
      "resolvedAction",
    );
    const markerPrefix = readString(
      channelConfig,
      "marker_prefix",
      "markerPrefix",
    );
    const markerLabel = readString(
      channelConfig,
      "marker_label",
      "markerLabel",
    );
    const issueMode = readString(channelConfig, "issue_mode", "issueMode");
    const resolvedIssueMode =
      issueMode === "consolidated" ||
      issueMode === "per_problem" ||
      issueMode === "per_commit"
        ? issueMode
        : undefined;
    const channelLabels =
      Array.isArray(channelConfig.labels) &&
      channelConfig.labels.every((value) => typeof value === "string")
        ? (channelConfig.labels as readonly string[])
        : undefined;
    const assignCommitter = readBoolean(
      channelConfig,
      "assign_committer",
      "assignCommitter",
    );
    const ownersFile = readString(channelConfig, "owners_file", "ownersFile");
    const addOwnersAsAssignees = readBoolean(
      channelConfig,
      "add_owners_as_assignees",
      "addOwnersAsAssignees",
    );
    const notifyFeishuConfig = isPlainObject(channelConfig.notify_feishu)
      ? (channelConfig.notify_feishu as Record<string, unknown>)
      : undefined;
    const notifyFeishuWebhookUrl = notifyFeishuConfig
      ? resolveSecretField(notifyFeishuConfig, "webhook_url", "webhook_url_env")
      : undefined;
    const notifyFeishuSecret = notifyFeishuConfig
      ? resolveSecretField(notifyFeishuConfig, "secret", "secret_env")
      : undefined;
    const authorResolution = buildAuthorResolutionOptions(config, channel);
    const authorAssignment = resolveAuthorAssignment(
      reviewEvent ?? {},
      authorResolution,
    );
    const committerUsername = authorAssignment.username;
    const fallbackCommitterUsername = authorAssignment.fallbackUsername;
    const ref = reviewEvent?.headSha ?? "main";

    const dispatcher = createGitlabProblemIssueDispatcher({
      ...issueRecovery(projectId),
      baseUrl,
      ...(resolvedToken ? { token: resolvedToken } : {}),
      projectId,
      channelName: channel.name,
      ...(markerPrefix ? { markerPrefix } : {}),
      ...(markerLabel ? { markerLabel } : {}),
      ...(channelLabels ? { labels: channelLabels } : {}),
      ...(resolvedIssueMode ? { issueMode: resolvedIssueMode } : {}),
      ...(resolvedAction === "none" ||
      resolvedAction === "close" ||
      resolvedAction === "mark_resolved" ||
      resolvedAction === "delete"
        ? { resolvedAction }
        : {}),
      ...(problemIssueMaxRecentIssues !== undefined
        ? { maxRecentIssues: problemIssueMaxRecentIssues }
        : {}),
      ...(authorAssignment.blocked
        ? { assignCommitter: false }
        : assignCommitter !== undefined
          ? { assignCommitter }
          : {}),
      ...(committerUsername ? { committerUsername } : {}),
      ...(fallbackCommitterUsername ? { fallbackCommitterUsername } : {}),
      ...(ownersFile ? { ownersFilePath: ownersFile } : {}),
      ...(addOwnersAsAssignees !== undefined ? { addOwnersAsAssignees } : {}),
      ...(channelSeverityLabelPrefix
        ? { severityLabelPrefix: channelSeverityLabelPrefix }
        : {}),
      ...(channelSeverityLabelColors
        ? { severityLabelColors: channelSeverityLabelColors }
        : {}),
      ...(notifyFeishuWebhookUrl
        ? {
            notifyFeishu: {
              webhookUrl: notifyFeishuWebhookUrl,
              ...(notifyFeishuSecret ? { secret: notifyFeishuSecret } : {}),
            },
          }
        : {}),
      ...(autoTag ? { autoTag } : {}),
      ...(reviewedTag ? { reviewedTag } : {}),
      ...(resolutionAnalyzer ? { resolutionAnalyzer } : {}),
      ref,
      ...(reviewEvent?.headSha ? { headSha: reviewEvent.headSha } : {}),
      ...(reviewEvent?.targetKind
        ? { targetKind: reviewEvent.targetKind }
        : {}),
      ...(pullNumber !== undefined ? { pullNumber } : {}),
      ...(reviewEvent?.branch ? { branch: reviewEvent.branch } : {}),
    });

    let reconciled = false;
    return {
      handlesRendering: true,
      publishesProblems: false,
      reconcilesManagedIssues: true,
      perProblemIssues: resolvedIssueMode === "per_problem",
      noProblemsAction,
      publishEmptySummary,
      async publishProblem(): Promise<DispatchResult> {
        return {
          channel: channel.name,
          status: "published",
          raw: { collected: true },
        };
      },
      async publishSummary(
        summary: string,
        summaryProblems?: readonly ReviewProblem[],
        options?: ReviewSummaryPublishOptions,
      ): Promise<readonly DispatchResult[]> {
        if (options?.skipReconcile) {
          return [];
        }
        if (reconciled) {
          return [];
        }
        reconciled = true;
        const renderedProblems = (summaryProblems ?? []).map((problem) =>
          rendering.renderProblem(problem),
        );
        const results = await dispatcher.reconcileProblems(
          renderedProblems,
          rendering.renderSummary(summary, renderedProblems, options?.title),
          publicationCoverage(options),
        );
        return replies?.issues && baseUrl === trigger?.base_url ? replies.issues(results, renderedProblems) : results;
      },
    };
  }

  if (channel.kind === "gitea_issue") {
    if (!baseUrl || !owner || !repo || pullNumber === undefined) {
      return undefined;
    }

    const dispatcher = createGiteaIssueDispatcher({
      baseUrl,
      ...(resolvedToken ? { token: resolvedToken } : {}),
      owner,
      repo,
      indexNumber: pullNumber,
      channelName: channel.name,
      ...(autoTag ? { autoTag } : {}),
      ...(reviewedTag ? { reviewedTag } : {}),
    });

    const problems: ReviewProblem[] = [];
    return {
      ...buildReportTarget("issue", "gitea", `${owner}/${repo}`, "issues", pullNumber),
      handlesRendering: true,
      noProblemsAction,
      publishEmptySummary,
      async publishProblem(problem: ReviewProblem): Promise<DispatchResult> {
        problems.push(rendering.renderProblem(problem));
        return {
          channel: channel.name,
          status: "published",
          raw: { collected: true },
        };
      },
      async publishSummary(
        summary: string,
        summaryProblems?: readonly ReviewProblem[],
        options?: ReviewSummaryPublishOptions,
      ): Promise<DispatchResult> {
        const renderedProblems = (summaryProblems ?? problems).map((problem) =>
          rendering.renderProblem(problem),
        );
        return dispatcher.publishAggregatedProblems(
          renderedProblems,
          rendering.renderSummary(summary, renderedProblems, options?.title),
        );
      },
    };
  }

  if (channel.kind === "gitea_problem_issue") {
    if (!baseUrl || !owner || !repo) {
      return undefined;
    }

    const resolvedAction = readString(
      channelConfig,
      "resolved_action",
      "resolvedAction",
    );
    const markerPrefix = readString(
      channelConfig,
      "marker_prefix",
      "markerPrefix",
    );
    const markerLabel = readString(
      channelConfig,
      "marker_label",
      "markerLabel",
    );
    const issueMode = readString(channelConfig, "issue_mode", "issueMode");
    const resolvedIssueMode =
      issueMode === "consolidated" ||
      issueMode === "per_problem" ||
      issueMode === "per_commit"
        ? issueMode
        : undefined;
    const labelIds =
      Array.isArray(channelConfig.label_ids) &&
      channelConfig.label_ids.every((value) => typeof value === "number")
        ? (channelConfig.label_ids as readonly number[])
        : undefined;
    const assignCommitter = readBoolean(
      channelConfig,
      "assign_committer",
      "assignCommitter",
    );
    const ownersFile = readString(channelConfig, "owners_file", "ownersFile");
    const addOwnersAsAssignees = readBoolean(
      channelConfig,
      "add_owners_as_assignees",
      "addOwnersAsAssignees",
    );
    const notifyFeishuConfig = isPlainObject(channelConfig.notify_feishu)
      ? (channelConfig.notify_feishu as Record<string, unknown>)
      : undefined;
    const notifyFeishuWebhookUrl = notifyFeishuConfig
      ? resolveSecretField(notifyFeishuConfig, "webhook_url", "webhook_url_env")
      : undefined;
    const notifyFeishuSecret = notifyFeishuConfig
      ? resolveSecretField(notifyFeishuConfig, "secret", "secret_env")
      : undefined;
    const authorResolution = buildAuthorResolutionOptions(config, channel);
    const authorAssignment = resolveAuthorAssignment(
      reviewEvent ?? {},
      authorResolution,
    );
    const committerUsername = authorAssignment.username;
    const fallbackCommitterUsername = authorAssignment.fallbackUsername;
    const ref = reviewEvent?.headSha ?? "main";

    const dispatcher = createGiteaProblemIssueDispatcher({
      ...issueRecovery(`${owner}/${repo}`),
      baseUrl,
      ...(resolvedToken ? { token: resolvedToken } : {}),
      owner,
      repo,
      channelName: channel.name,
      ...(markerPrefix ? { markerPrefix } : {}),
      ...(markerLabel ? { markerLabel } : {}),
      ...(labelIds ? { labelIds } : {}),
      ...(resolvedIssueMode ? { issueMode: resolvedIssueMode } : {}),
      ...(resolvedAction === "none" ||
      resolvedAction === "close" ||
      resolvedAction === "mark_resolved" ||
      resolvedAction === "delete"
        ? { resolvedAction }
        : {}),
      ...(problemIssueMaxRecentIssues !== undefined
        ? { maxRecentIssues: problemIssueMaxRecentIssues }
        : {}),
      ...(authorAssignment.blocked
        ? { assignCommitter: false }
        : assignCommitter !== undefined
          ? { assignCommitter }
          : {}),
      ...(committerUsername ? { committerUsername } : {}),
      ...(fallbackCommitterUsername ? { fallbackCommitterUsername } : {}),
      ...(ownersFile ? { ownersFilePath: ownersFile } : {}),
      ...(addOwnersAsAssignees !== undefined ? { addOwnersAsAssignees } : {}),
      ...(channelSeverityLabelPrefix
        ? { severityLabelPrefix: channelSeverityLabelPrefix }
        : {}),
      ...(channelSeverityLabelColors
        ? { severityLabelColors: channelSeverityLabelColors }
        : {}),
      ...(notifyFeishuWebhookUrl
        ? {
            notifyFeishu: {
              webhookUrl: notifyFeishuWebhookUrl,
              ...(notifyFeishuSecret ? { secret: notifyFeishuSecret } : {}),
            },
          }
        : {}),
      ...(autoTag ? { autoTag } : {}),
      ...(reviewedTag ? { reviewedTag } : {}),
      ...(resolutionAnalyzer ? { resolutionAnalyzer } : {}),
      ref,
      ...(reviewEvent?.headSha ? { headSha: reviewEvent.headSha } : {}),
      ...(reviewEvent?.targetKind
        ? { targetKind: reviewEvent.targetKind }
        : {}),
      ...(pullNumber !== undefined ? { pullNumber } : {}),
      ...(reviewEvent?.branch ? { branch: reviewEvent.branch } : {}),
    });

    let reconciled = false;
    return {
      handlesRendering: true,
      publishesProblems: false,
      reconcilesManagedIssues: true,
      perProblemIssues: resolvedIssueMode === "per_problem",
      noProblemsAction,
      publishEmptySummary,
      async publishProblem(): Promise<DispatchResult> {
        return {
          channel: channel.name,
          status: "published",
          raw: { collected: true },
        };
      },
      async publishSummary(
        summary: string,
        summaryProblems?: readonly ReviewProblem[],
        options?: ReviewSummaryPublishOptions,
      ): Promise<readonly DispatchResult[]> {
        if (options?.skipReconcile) {
          return [];
        }
        if (reconciled) {
          return [];
        }
        reconciled = true;
        const renderedProblems = (summaryProblems ?? []).map((problem) =>
          rendering.renderProblem(problem),
        );
        const results = await dispatcher.reconcileProblems(
          renderedProblems,
          rendering.renderSummary(summary, renderedProblems, options?.title),
          publicationCoverage(options),
        );
        return replies?.issues && baseUrl === trigger?.base_url ? replies.issues(results, renderedProblems) : results;
      },
    };
  }

  if (channel.kind === "feishu_app") {
    const secret = resolveSecretField(
      channelConfig,
      "app_secret",
      "app_secret_env",
    );
    if (!secret || !channel.app_id || !channel.receive_id) {
      throw new Error(
        "Feishu application channel requires app_id, app_secret or app_secret_env, and receive_id.",
      );
    }
    let cached = feishuAppClients.get(channel);
    if (!cached || cached.secret !== secret) {
      cached = {
        secret,
        client: new FeishuAppClient({
          appId: channel.app_id,
          appSecret: secret,
          baseUrl,
          onDirectoryWarning: (code) =>
            console.warn(`[outputs] Feishu directory: ${code}`),
        }),
      };
      feishuAppClients.set(channel, cached);
    }
    const client = cached.client;
    const dispatcher = createFeishuAppDispatcher({
      client,
      receiveId: channel.receive_id,
      receiveIdType: channel.receive_id_type,
      channelName: channel.name,
    });
    const problems: ReviewProblem[] = [];
    return {
      handlesRendering: true,
      noProblemsAction,
      publishEmptySummary,
      async publishProblem(problem): Promise<DispatchResult> {
        problems.push(problem);
        return {
          channel: channel.name,
          status: "published",
          raw: { collected: true },
        };
      },
      async publishSummary(
        summary,
        summaryProblems,
        options,
      ): Promise<DispatchResult> {
        let mention = "";
        if (channel.mention_author && reviewEvent) {
          try {
            const directory = channel.member_directory;
            // The file source lands with IM-07/IM-08; until then only the
            // feishu API forms (legacy and explicit) can serve this channel.
            const apiDirectory =
              directory !== undefined && "chat_id" in directory
                ? directory
                : undefined;
            const matched = await resolveChannelAuthor({
              channelKind: channel.kind,
              input: {
                author: reviewEvent.author,
                provider: reviewEvent.provider,
                submitterWorkspace:
                  reviewEvent.provider === "p4"
                    ? reviewEvent.submitterWorkspace
                    : undefined,
              },
              directory: apiDirectory
                ? {
                    listUsers: async () =>
                      feishuDirectoryUsers(
                        await client.members(
                          apiDirectory.chat_id,
                          resolveChannelDirectoryCacheTtlSeconds({
                            channel: apiDirectory.cache_ttl_seconds,
                            global:
                              config.outputs.author_resolution
                                ?.directory_cache_ttl_seconds,
                          }),
                        ),
                      ),
                  }
                : undefined,
              policy: {
                mappings: channel.user_mappings,
                guessAuthor: channel.guess_author,
                emailBlacklist:
                  config.outputs.author_resolution?.email_blacklist,
              },
              guesser:
                authorGuesser ??
                ((input, users) =>
                  createConfiguredAuthorGuesser(config, workspaceId)(
                    input,
                    users,
                  )),
            });
            mention = renderFeishuAuthorMention(
              matched,
              channel.mention_fallback,
            );
          } catch {
            console.warn(
              "[outputs] Feishu directory unavailable; sending report without mentions.",
            );
          }
        }
        const appRendering = createChannelRendering(
          config,
          channel,
          workspaceId,
          reviewEvent,
          repoRef,
          baseDir,
          targetUrlTemplates,
          mention,
          specialistAgents,
          specialistStatus,
        );
        const renderedProblems = (summaryProblems ?? problems).map((problem) =>
          appRendering.renderProblem(problem),
        );
        const hint = replies?.im ? replyHint(renderedProblems) : "";
        const aggregated: FeishuBotAggregatedOptions | undefined =
          options?.summaryIssueUrl
            ? {
                detailLink: {
                  url: options.summaryIssueUrl,
                  label: "View full report",
                },
                ...(channel.issue_link_card
                  ? { issueLinkCard: channel.issue_link_card }
                  : {}),
                ...(hint ? { replyHint: hint } : {}),
                ...(appRendering.repository
                  ? { repository: appRendering.repository }
                  : {}),
              }
            : undefined;
        // IM-15: issue the opaque card action pre-send (only when the im
        // connection/binding surface can consume the callback), then bind
        // the platform-acknowledged message id after the send settles.
        let cardActionId: string | undefined;
        if (cardActionIssuer !== undefined && reviewEvent !== undefined) {
          const actionTarget = resolveFeishuCardActionTarget({
            config,
            channel: {
              app_id: channel.app_id,
              receive_id: channel.receive_id,
              receive_id_type: channel.receive_id_type,
            },
            reviewEvent: {
              headSha: reviewEvent.headSha,
              workspaceId: reviewEvent.workspaceId,
              triggerName: reviewEvent.triggerName,
              repoRef: reviewEvent.repoRef,
            },
            namespace: cardActionIssuer.namespace,
            configSnapshotId:
              cardActionIssuer.currentSnapshotId() ?? "file-only",
          });
          if (actionTarget !== undefined) {
            try {
              cardActionId = await issueCardAction(
                cardActionIssuer.store,
                actionTarget,
              );
            } catch (error) {
              console.warn(
                JSON.stringify({
                  msg: "im_card_action_issue_failed",
                  channel: channel.name,
                  error: String(error),
                }),
              );
            }
          }
        }
        const result = await dispatcher.publishAggregatedProblems(
          renderedProblems,
          appRendering.renderSummary(summary, renderedProblems, options?.title) + (aggregated ? "" : hint),
          mention || undefined,
          aggregated,
          cardActionId,
        );
        if (result.status === "published" && result.externalId) {
          await recordReport?.(result.externalId, summaryProblems ?? problems);
        }
        if (
          cardActionIssuer !== undefined &&
          cardActionId !== undefined &&
          result.externalId !== undefined
        ) {
          // A failed bind leaves the action pending: clicks answer `unbound`
          // (A13) — never executed from a callback's self-reported source.
          await bindImActionSource(cardActionIssuer.store, {
            actionId: cardActionId,
            sourceMessageId: result.externalId,
            now: new Date(),
          })
            .then((bound: boolean) => {
              if (!bound)
                console.warn(
                  JSON.stringify({
                    msg: "im_card_action_bind_rejected",
                    actionId: cardActionId,
                  }),
                );
            })
            .catch((error: unknown) => {
              console.warn(
                JSON.stringify({
                  msg: "im_card_action_bind_failed",
                  actionId: cardActionId,
                  error: String(error),
                }),
              );
            });
        }
        return result;
      },
    };
  }

  if (channel.kind === "feishu_bot") {
    const webhookUrl = resolveSecretField(
      channelConfig,
      "webhook_url",
      "webhook_url_env",
    );
    if (!webhookUrl) {
      return undefined;
    }

    const feishuSecret = resolveSecretField(
      channelConfig,
      "secret",
      "secret_env",
    );
    const imageClient = feishuWebhookImages(config, channel);
    const dispatcher = createFeishuBotDispatcher({
      webhookUrl,
      ...(imageClient ? { imageClient } : {}),
      ...(feishuSecret !== undefined ? { secret: feishuSecret } : {}),
      channelName: channel.name,
    });

    const problems: ReviewProblem[] = [];
    return {
      handlesRendering: true,
      noProblemsAction,
      publishEmptySummary,
      async publishProblem(problem: ReviewProblem): Promise<DispatchResult> {
        problems.push(problem);
        return {
          channel: channel.name,
          status: "published",
          raw: { collected: true },
        };
      },
      async publishSummary(
        summary: string,
        summaryProblems?: readonly ReviewProblem[],
        options?: ReviewSummaryPublishOptions,
      ): Promise<DispatchResult> {
        // File member directory (IM-08): typed feishu mention, one snapshot per report.
        let mention = rendering.mentionText;
        const fileDirectory = readFileDirectoryConfig(channelConfig);
        if (
          shouldMentionAuthor(channel) &&
          fileDirectory !== undefined &&
          reviewEvent !== undefined
        ) {
          const resolved = await resolveFileDirectoryMention({
            config,
            channelKind: channel.kind,
            channelName: channel.name,
            directory: fileDirectory,
            authorMappings: channel.author_mappings,
            guessAuthor: channel.guess_author === true,
            guesser: authorGuesser,
            reviewEvent,
            baseDir,
          });
          mention = resolved.mentionText;
        }
        const reportRendering = createChannelRendering(
          config,
          channel,
          workspaceId,
          reviewEvent,
          repoRef,
          baseDir,
          targetUrlTemplates,
          mention,
          specialistAgents,
          specialistStatus,
        );
        const aggregated: FeishuBotAggregatedOptions | undefined =
          options?.summaryIssueUrl
            ? {
                detailLink: {
                  url: options.summaryIssueUrl,
                  label: "View full report",
                },
                ...(channel.issue_link_card
                  ? { issueLinkCard: channel.issue_link_card }
                  : {}),
                ...(reportRendering.repository
                  ? { repository: reportRendering.repository }
                  : {}),
              }
            : undefined;
        const renderedProblems = (summaryProblems ?? problems).map((problem) =>
          reportRendering.renderProblem(problem),
        );
        return dispatcher.publishAggregatedProblems(
          renderedProblems,
          reportRendering.renderSummary(
            summary,
            renderedProblems,
            options?.title,
          ),
          mention || undefined,
          aggregated,
        );
      },
    };
  }

  if (channel.kind === "wecom_bot") {
    const webhookUrl = resolveSecretField(
      channelConfig,
      "webhook_url",
      "webhook_url_env",
    );
    if (!webhookUrl) {
      return undefined;
    }

    const dispatcher = createWeComBotDispatcher({
      webhookUrl,
      channelName: channel.name,
      ...(channelConfig.mentioned_mobile_list
        ? {
            mentionedMobileList:
              channelConfig.mentioned_mobile_list as readonly string[],
          }
        : {}),
    });

    const problems: ReviewProblem[] = [];
    return {
      handlesRendering: true,
      noProblemsAction,
      publishEmptySummary,
      async publishProblem(problem: ReviewProblem): Promise<DispatchResult> {
        problems.push(problem);
        return {
          channel: channel.name,
          status: "published",
          raw: { collected: true },
        };
      },
      async publishSummary(
        summary: string,
        summaryProblems?: readonly ReviewProblem[],
        options?: ReviewSummaryPublishOptions,
      ): Promise<DispatchResult> {
        // File member directory (IM-08): wecom userid mention inline; mobile
        // members ride one bounded text reminder after the report.
        let mention = rendering.mentionText;
        let mobileReminder: string | undefined;
        const fileDirectory = readFileDirectoryConfig(channelConfig);
        if (
          shouldMentionAuthor(channel) &&
          fileDirectory !== undefined &&
          reviewEvent !== undefined
        ) {
          const resolved = await resolveFileDirectoryMention({
            config,
            channelKind: channel.kind,
            channelName: channel.name,
            directory: fileDirectory,
            authorMappings: channel.author_mappings,
            guessAuthor: channel.guess_author === true,
            guesser: authorGuesser,
            reviewEvent,
            baseDir,
          });
          mention = resolved.mentionText;
          mobileReminder = resolved.mobileReminder;
        }
        const reportRendering = createChannelRendering(
          config,
          channel,
          workspaceId,
          reviewEvent,
          repoRef,
          baseDir,
          targetUrlTemplates,
          mention,
          specialistAgents,
          specialistStatus,
        );
        const renderedProblems = (summaryProblems ?? problems).map((problem) =>
          reportRendering.renderProblem(problem),
        );
        const aggregated: WeComAggregatedOptions | undefined =
          options?.summaryIssueUrl
            ? {
                detailLink: {
                  url: options.summaryIssueUrl,
                  label: "View full report",
                },
                ...(channel.issue_link_card
                  ? { issueLinkCard: channel.issue_link_card }
                  : {}),
                ...(reportRendering.repository
                  ? { repository: reportRendering.repository }
                  : {}),
              }
            : undefined;
        const result = await dispatcher.publishAggregatedProblems(
          renderedProblems,
          reportRendering.renderSummary(
            summary,
            renderedProblems,
            options?.title,
          ),
          mention || undefined,
          aggregated,
        );
        if (mobileReminder !== undefined && result.status === "published") {
          await dispatcher.publishTextReminder(
            "Code review report published; mentioned member please check.",
            { mentionedMobileList: [mobileReminder] },
          );
        }
        return result;
      },
    };
  }

  if (channel.kind === "wecom_app") {
    const connectionName = channel.connection;
    const connection =
      connectionName !== undefined
        ? config.im?.connections?.[connectionName]
        : undefined;
    if (
      connection === undefined ||
      connection.kind !== "wecom_app" ||
      channel.target === undefined
    ) {
      throw new Error(
        `WeCom application channel ${channel.name} requires a wecom_app connection and target.`,
      );
    }
    let registry = imConnectionRegistries.get(config);
    if (registry === undefined) {
      registry = new ImConnectionRegistry({ env: resolveEnv });
      imConnectionRegistries.set(config, registry);
    }
    const client = registry.wecomApp(connection);
    const dispatcher = createWeComAppDispatcher({
      client,
      target:
        channel.target.kind === "appchat"
          ? { kind: "appchat", chatId: channel.target.chat_id }
          : {
              kind: "recipients",
              ...(channel.target.users !== undefined
                ? { users: channel.target.users }
                : {}),
              ...(channel.target.parties !== undefined
                ? { parties: channel.target.parties }
                : {}),
              ...(channel.target.tags !== undefined
                ? { tags: channel.target.tags }
                : {}),
            },
      channelName: channel.name,
      identityPrefix: `wecom-app:${connection.corp_id}:${connection.agent_id}`,
    });

    const problems: ReviewProblem[] = [];
    return {
      handlesRendering: true,
      noProblemsAction,
      publishEmptySummary,
      async publishProblem(problem: ReviewProblem): Promise<DispatchResult> {
        problems.push(problem);
        return {
          channel: channel.name,
          status: "published",
          raw: { collected: true },
        };
      },
      async publishSummary(
        summary: string,
        summaryProblems?: readonly ReviewProblem[],
        options?: ReviewSummaryPublishOptions,
      ): Promise<DispatchResult> {
        let mention = rendering.mentionText;
        let mobileReminder: string | undefined;
        const fileDirectory = readFileDirectoryConfig(channelConfig);
        if (
          shouldMentionAuthor(channel) &&
          fileDirectory !== undefined &&
          reviewEvent !== undefined
        ) {
          const resolved = await resolveFileDirectoryMention({
            config,
            channelKind: channel.kind,
            channelName: channel.name,
            directory: fileDirectory,
            authorMappings: channel.author_mappings,
            guessAuthor: channel.guess_author === true,
            guesser: authorGuesser,
            reviewEvent,
            baseDir,
          });
          mention = resolved.mentionText;
          mobileReminder = resolved.mobileReminder;
        }
        const reportRendering = createChannelRendering(
          config,
          channel,
          workspaceId,
          reviewEvent,
          repoRef,
          baseDir,
          targetUrlTemplates,
          mention,
          specialistAgents,
          specialistStatus,
        );
        const renderedProblems = (summaryProblems ?? problems).map((problem) =>
          reportRendering.renderProblem(problem),
        );
        const aggregated: WeComAggregatedOptions | undefined =
          options?.summaryIssueUrl
            ? {
                detailLink: {
                  url: options.summaryIssueUrl,
                  label: "View full report",
                },
                ...(channel.issue_link_card
                  ? { issueLinkCard: channel.issue_link_card }
                  : {}),
                ...(reportRendering.repository
                  ? { repository: reportRendering.repository }
                  : {}),
              }
            : undefined;
        const result = await dispatcher.publishAggregatedProblems(
          renderedProblems,
          reportRendering.renderSummary(
            summary,
            renderedProblems,
            options?.title,
          ),
          mention || undefined,
          aggregated,
        );
        if (mobileReminder !== undefined && result.status === "published") {
          await dispatcher.publishTextReminder(
            "Code review report published; mentioned member please check.",
            { mentionedMobileList: [mobileReminder] },
          );
        }
        // IM-15: after the report parts, send one button card when the im
        // surface (callback-enabled connection + review binding covering the
        // repository) can consume clicks. appchat never gets a button (W14).
        if (
          result.status === "published" &&
          cardActionIssuer !== undefined &&
          reviewEvent !== undefined &&
          channel.target?.kind !== "appchat"
        ) {
          const actionTarget = resolveWecomCardActionTarget({
            config,
            connectionName: connectionName!,
            connection,
            reviewEvent: {
              headSha: reviewEvent.headSha,
              workspaceId: reviewEvent.workspaceId,
              triggerName: reviewEvent.triggerName,
              repoRef: reviewEvent.repoRef,
            },
            namespace: cardActionIssuer.namespace,
            configSnapshotId:
              cardActionIssuer.currentSnapshotId() ?? "file-only",
          });
          if (actionTarget !== undefined) {
            try {
              const actionId = await issueCardAction(
                cardActionIssuer.store,
                actionTarget,
              );
              const card = await dispatcher.publishCardButton({
                title: "代码评审报告",
                desc: reviewEvent.repoRef,
                subTitle: `修订 ${(reviewEvent.headSha ?? "").slice(0, 12)}`,
                actionId,
              });
              if (card.status === "failed") {
                console.warn(
                  JSON.stringify({
                    msg: "im_card_button_send_failed",
                    channel: channel.name,
                    actionId,
                  }),
                );
              } else {
                // The send is acknowledged: bind the send-side TaskId (equal
                // to the action id by construction) so clicks become valid.
                await bindImActionSource(cardActionIssuer.store, {
                  actionId,
                  sourceTaskId: actionId,
                  now: new Date(),
                })
                  .then((bound: boolean) => {
                    if (!bound)
                      console.warn(
                        JSON.stringify({
                          msg: "im_card_action_bind_rejected",
                          actionId,
                        }),
                      );
                  })
                  .catch((error: unknown) => {
                    console.warn(
                      JSON.stringify({
                        msg: "im_card_action_bind_failed",
                        actionId,
                        error: String(error),
                      }),
                    );
                  });
              }
            } catch (error) {
              console.warn(
                JSON.stringify({
                  msg: "im_card_action_issue_failed",
                  channel: channel.name,
                  error: String(error),
                }),
              );
            }
          }
        }
        return result;
      },
    };
  }

  return undefined;
}

function routeMatchesEvent(
  route: {
    readonly match?:
      | {
          readonly trigger?: string | undefined;
          readonly target_kind?: string | undefined;
          readonly repo_ref?: string | undefined;
        }
      | undefined;
  },
  context: ReviewOrchestrationContext,
): boolean {
  const match = route.match;
  if (!match) {
    return true;
  }

  if (match.trigger && match.trigger !== context.reviewEvent.triggerName) {
    return false;
  }

  if (
    match.target_kind &&
    match.target_kind !== context.reviewEvent.targetKind
  ) {
    return false;
  }

  if (
    match.repo_ref !== undefined &&
    match.repo_ref !== context.reviewEvent.repoRef
  ) {
    return false;
  }

  return true;
}

function uniqueChannelNames(
  channelNames: readonly string[],
): readonly string[] {
  return [...new Set(channelNames)];
}

function feishuWebhookImages(config: AppConfig, channel: OutputChannelConfig) {
  if (channel.kind !== "feishu_bot" || !channel.image_connection) return;
  const connection = config.im?.connections?.[channel.image_connection];
  if (connection?.kind !== "feishu_app" || connection.enabled === false) return;
  const appSecret = resolveSecretField(connection, "app_secret", "app_secret_env");
  if (!appSecret) return;
  return new FeishuAppClient({ appId: connection.app_id, appSecret, baseUrl: connection.base_url });
}

function resolveOutputChannelKindsForContext(
  config: AppConfig,
  context: ReviewOrchestrationContext,
): readonly string[] {
  const names = uniqueChannelNames([
    ...resolveOutputChannelNames(config, context, "summary"),
    ...resolveOutputChannelNames(config, context, "line_comments"),
  ]);
  const byName = new Map(config.outputs.channels.map((channel) => [channel.name,
    feishuWebhookImages(config, channel) ? "feishu_bot_image" : channel.kind]));
  return uniqueChannelNames(
    names.map((name) => byName.get(name)).filter((kind): kind is string => kind !== undefined),
  );
}

function resolveOutputChannelNames(
  config: AppConfig,
  context: ReviewOrchestrationContext,
  key: OutputRouteChannelKey,
): readonly string[] {
  const graph = compileExecutionGraph(config as EffectiveConfigV2);
  if (graph.mode === "v2") {
    const event = context.reviewEvent;
    const routingEvent = { ...event, triggerName: event.triggerName };
    return resolveOutputChannelsForEvent(
      config as EffectiveConfigV2,
      graph,
      routingEvent,
      event.workspaceId,
      key,
      executionRoute(config, event),
    );
  }
  // Route rules are more specific (match by trigger + target_kind) and should
  // override workspace defaults for events like push/commit that need different
  // channels than pull_request (e.g. problem_issue instead of pr_review).
  const routeChannels = config.outputs.routes?.rules.find((route) =>
    routeMatchesEvent(route, context),
  )?.[key];
  if (routeChannels && routeChannels.length > 0) {
    return uniqueChannelNames(routeChannels);
  }

  const workspace =
    config.workspaces.instances[context.reviewEvent.workspaceId];
  const workspaceChannels = workspace?.outputs?.[key];
  if (workspaceChannels && workspaceChannels.length > 0) {
    return uniqueChannelNames(workspaceChannels);
  }

  const defaultChannels = config.outputs.routes?.default?.[key];
  if (defaultChannels && defaultChannels.length > 0) {
    return uniqueChannelNames(defaultChannels);
  }

  if (key === "line_comments") {
    const fallback = config.outputs.channels.find(
      (c) =>
        c.kind === "gitea_pr_review" ||
        c.kind === "github_pr_review" ||
        c.kind === "gitlab_mr_review",
    );
    return fallback ? [fallback.name] : [];
  }

  return [];
}

/** Re-resolve only inside the task's immutable generation; never the live head. */
function executionRoute(
  config: AppConfig,
  event: ReviewEvent,
): CompiledRoutingRule | undefined {
  const graph = compileExecutionGraph(config as EffectiveConfigV2);
  if (graph.mode === "legacy") return undefined;
  const selected = resolveRouteForEvent(graph, event);
  if (selected.status === "none")
    throw new ConfigError("no_route", "No route matches the accepted event.");
  if (selected.rule.workspace !== event.workspaceId) {
    throw new ConfigError(
      "routing_invalid",
      "Accepted workspace differs from the pinned route.",
    );
  }
  return selected.rule;
}

async function resolveGithubAppInstallationToken(
  config: AppConfig,
  appTokenServices: ReadonlyMap<string, GithubAppTokenService> | undefined,
  triggerName: string | undefined,
  repoRef: string | undefined,
): Promise<string | undefined> {
  if (!triggerName || !repoRef || !appTokenServices) {
    return undefined;
  }

  const service = appTokenServices.get(triggerName);
  if (!service) {
    return undefined;
  }

  const trigger = config.triggers.find(
    (t) => t.name === triggerName && t.kind === "github",
  );
  if (!trigger) {
    return undefined;
  }

  const triggerConfig = trigger as Record<string, unknown>;
  if (!isPlainObject(triggerConfig.app)) {
    return undefined;
  }

  const parsed = parseRepoRef(repoRef);
  if (!parsed) {
    return undefined;
  }

  return service.getInstallationTokenForRepo(parsed.owner, parsed.repo);
}

async function resolveTriggerTokenForContext(
  config: AppConfig,
  context: ReviewOrchestrationContext,
  appTokenServices?: ReadonlyMap<string, GithubAppTokenService>,
): Promise<string | undefined> {
  return resolveGithubAppInstallationToken(
    config,
    appTokenServices,
    context.reviewEvent.triggerName,
    context.reviewEvent.repoRef,
  );
}

export function createOutputPublisherResolverFromConfig(
  config: AppConfig,
  options: OutputPublisherConfigOptions = {},
): ReviewOutputPublisherResolver {
  return async (context, runtime) => {
    const pullNumber = extractPullNumber(context.payload, context.reviewEvent);
    const baseDir = options.baseDir ?? process.cwd();
    const tokenPromises = new Map<string, Promise<string | undefined>>();
    const channelToken = (name: string): Promise<string | undefined> => {
      const channel = config.outputs.channels.find(
        (entry) => entry.name === name,
      );
      if (
        !channel?.kind.startsWith("github_") ||
        channel.token_env !== undefined ||
        channel.token !== undefined
      )
        return Promise.resolve(undefined);
      const eventTrigger = config.triggers.find(
        (entry) =>
          entry.name === context.reviewEvent.triggerName &&
          entry.kind === "github",
      );
      const triggerName =
        readString(channel, "trigger") ??
        eventTrigger?.name ??
        config.triggers.find((entry) => entry.kind === "github")?.name;
      const explicitOwner = readString(channel, "owner");
      const explicitRepo = readString(channel, "repo");
      const repoRef =
        explicitOwner && explicitRepo
          ? `${explicitOwner}/${explicitRepo}`
          : (explicitRepo ??
            (triggerName
              ? resolveWorkspaceRepoRef(
                  config,
                  triggerName,
                  context.reviewEvent.workspaceId,
                )
              : undefined) ??
            context.reviewEvent.repoRef);
      const key = JSON.stringify([triggerName, repoRef]);
      let token = tokenPromises.get(key);
      if (!token) {
        token = resolveGithubAppInstallationToken(
          config,
          options.appTokenServices,
          triggerName,
          repoRef,
        );
        tokenPromises.set(key, token);
      }
      return token;
    };
    const resolutionAnalyzer = options.resolutionAnalyzerFactory?.(
      runtime?.sourceRoot ?? baseDir,
      context,
      runtime?.materializeSourceFile,
    );
    // Construct the model client only after directory rules leave an unmatched author.
    let identityGuesser: ChannelAuthorGuesser | undefined;
    const authorGuesser: ChannelAuthorGuesser = (input, users) => {
      identityGuesser ??=
        options.authorGuesserFactory?.(context) ??
        createConfiguredAuthorGuesser(config, context.reviewEvent.workspaceId);
      return identityGuesser(input, users);
    };
    const feedbackContext = options.feedbackStore ? { store: options.feedbackStore,
      ...(runtime?.feedbackDiff ? { diff: runtime.feedbackDiff } : {}),
      runId: runtime?.runId ?? context.runId ?? "", payload: context.payload } : undefined;
    const linePublishers = (
      await Promise.all(
        resolveOutputChannelNames(config, context, "line_comments").map(
          async (name): Promise<OutputPublisherEntry | undefined> => {
            const publisher = createOutputPublisherFromConfig(
              config,
              name,
              pullNumber,
              context.reviewEvent.workspaceId,
              context.reviewEvent,
              baseDir,
              await channelToken(name),
              resolutionAnalyzer,
              authorGuesser,
              options.cardActionIssuer,
              feedbackContext,
              runtime?.specialistAgents,
              runtime?.specialistStatus,
            );
            return publisher
              ? {
                  name,
                  kind: config.outputs.channels.find((c) => c.name === name)
                    ?.kind,
                  publisher,
                }
              : undefined;
          },
        ),
      )
    ).filter((entry): entry is OutputPublisherEntry => Boolean(entry));
    const summaryPublishers = (
      await Promise.all(
        resolveOutputChannelNames(config, context, "summary").map(
          async (name): Promise<OutputPublisherEntry | undefined> => {
            const publisher = createOutputPublisherFromConfig(
              config,
              name,
              pullNumber,
              context.reviewEvent.workspaceId,
              context.reviewEvent,
              baseDir,
              await channelToken(name),
              resolutionAnalyzer,
              authorGuesser,
              options.cardActionIssuer,
              feedbackContext,
              runtime?.specialistAgents,
              runtime?.specialistStatus,
            );
            return publisher
              ? {
                  name,
                  kind: config.outputs.channels.find((c) => c.name === name)
                    ?.kind,
                  publisher,
                }
              : undefined;
          },
        ),
      )
    ).filter((entry): entry is OutputPublisherEntry => Boolean(entry));

    const publicationRecovery = context.publicationRecovery;
    const compositeOptions =
      publicationRecovery
        ? {
            ...(publicationRecovery?.remote
              ? { remote: publicationRecovery.remote }
              : {}),
            ...(publicationRecovery?.skipChannels
              ? { skipChannels: new Set(publicationRecovery.skipChannels) }
              : {}),
            ...(publicationRecovery && context.signal
              ? { signal: context.signal }
              : {}),
            ...(publicationRecovery?.onChannelStart
              ? { onChannelStart: publicationRecovery.onChannelStart }
              : {}),
            ...(publicationRecovery?.onChannelResult
              ? { onChannelResult: publicationRecovery.onChannelResult }
              : {}),
          }
        : undefined;
    return createCompositeOutputPublisher(
      linePublishers,
      summaryPublishers,
      compositeOptions,
    );
  };
}

function resolveWorkspaceRepoRef(
  config: AppConfig,
  triggerName: string,
  workspaceId?: string,
): string | undefined {
  if (workspaceId) {
    const instance = config.workspaces.instances[workspaceId];
    return instance?.source_repo?.trigger === triggerName
      ? instance.source_repo.repo
      : undefined;
  }

  for (const instance of Object.values(config.workspaces.instances)) {
    if (instance.source_repo?.trigger === triggerName) {
      return instance.source_repo.repo;
    }
  }

  return undefined;
}

function parseRepoRef(
  repoRef: string | undefined,
): { owner: string; repo: string } | undefined {
  if (!repoRef) {
    return undefined;
  }

  const [owner, repo, ...extra] = repoRef.split("/");
  if (!owner || !repo || extra.length > 0) {
    return undefined;
  }

  return { owner, repo };
}

function isGitRemoteTriggerKind(kind: string): boolean {
  return (
    kind === "gitea" ||
    kind === "forgejo" ||
    kind === "github" ||
    kind === "gitlab"
  );
}

function buildGitRemoteUrl(
  baseUrl: string | undefined,
  repoRef: string | undefined,
): string | undefined {
  if (!baseUrl || !repoRef) {
    return undefined;
  }

  const normalizedBaseUrl = baseUrl.replace(/\/+$/u, "");
  const normalizedRepoRef = repoRef.replace(/^\/+|\/+$/gu, "");
  if (!normalizedBaseUrl || !normalizedRepoRef) {
    return undefined;
  }

  return `${normalizedBaseUrl}/${normalizedRepoRef}.git`;
}

export function createVcsAdapterFromConfig(
  config: AppConfig,
  repositoryDir: string,
  triggerName?: string,
  repoRef?: string,
  options?: {
    readonly resolvedToken?: string;
    readonly tokenProvider?: () =>
      Promise<string | undefined> | string | undefined;
    readonly alwaysFetch?: boolean;
    readonly fixedReviewOnly?: boolean;
  },
): GitVcsAdapter | P4VcsAdapter | SvnVcsAdapter {
  const p4Trigger = triggerName
    ? config.triggers.find((t) => t.name === triggerName && t.kind === "p4")
    : config.triggers.find((t) => t.kind === "p4");
  if (p4Trigger) {
    const triggerConfig = p4Trigger as Record<string, unknown>;
    const port = triggerConfig.port as string | undefined;
    const workspace = triggerConfig.workspace as string | undefined;
    const depot = triggerConfig.depot_path as string | undefined;
    const streams = triggerConfig.streams as string[] | undefined;
    const watchPath = triggerConfig.watch_path as string[] | undefined;
    const includeCrFile = triggerConfig.include_cr_file as string[] | undefined;
    const excludeCrFile = triggerConfig.exclude_cr_file as string[] | undefined;

    const password =
      resolveSecretField(triggerConfig, "password", "password_env") ??
      resolveSecretField(triggerConfig, "ticket", "ticket_env");
    const user = resolveSecretField(triggerConfig, "user", "user_env");

    // Scope binding: the event repoRef is the authoritative depot scope
    // (routing-derived receipts carry the per-scope depot path; legacy
    // payloads may override depot_path). Configured depot/streams[0] is only
    // the fallback when the event carries no usable scope.
    const scopeDepot =
      repoRef !== undefined && repoRef.startsWith("//") ? repoRef : undefined;
    const boundDepot = scopeDepot ?? streams?.[0] ?? depot;
    return createP4VcsAdapter({
      repositoryDir: resolve(repositoryDir),
      ...(port ? { port } : {}),
      ...(user ? { user } : {}),
      ...(password ? { password } : {}),
      ...(workspace && !options?.fixedReviewOnly ? { workspace } : {}),
      ...(boundDepot ? { depot: boundDepot } : {}),
      ...(watchPath ? { watchPath } : {}),
      ...(includeCrFile ? { includeCrFile } : {}),
      ...(excludeCrFile ? { excludeCrFile } : {}),
    });
  }

  const svnTrigger = triggerName
    ? config.triggers.find((t) => t.name === triggerName && t.kind === "svn")
    : config.triggers.find((t) => t.kind === "svn");
  if (svnTrigger) {
    const triggerConfig = svnTrigger as Record<string, unknown>;
    const repositoryUrl =
      typeof triggerConfig.repository_url === "string"
        ? triggerConfig.repository_url.trim()
        : undefined;
    const username =
      resolveSecretField(triggerConfig, "username", "username_env") ??
      resolveSecretField(triggerConfig, "user", "user_env");
    const password = resolveSecretField(
      triggerConfig,
      "password",
      "password_env",
    );
    const watchPath = triggerConfig.watch_path as string[] | undefined;
    const includeCrFile = triggerConfig.include_cr_file as string[] | undefined;
    const excludeCrFile = triggerConfig.exclude_cr_file as string[] | undefined;
    const trustServerCert = triggerConfig.trust_server_cert === true;

    // Scope binding: routing-derived svn events carry the project-root
    // scope URL (repository_url + prefix) as repoRef; bind the adapter to
    // it so log/diff run against the project scope, not the repo root.
    const scopeUrl =
      repoRef !== undefined &&
      repositoryUrl !== undefined &&
      (repoRef === repositoryUrl ||
        repoRef.startsWith(`${repositoryUrl.replace(/\/+$/u, "")}/`))
        ? repoRef
        : undefined;
    return createSvnVcsAdapter({
      repositoryDir: resolve(repositoryDir),
      ...(scopeUrl !== undefined
        ? { repositoryUrl: scopeUrl }
        : repositoryUrl !== undefined
          ? { repositoryUrl }
          : {}),
      ...(username ? { username } : {}),
      ...(password ? { password } : {}),
      ...(trustServerCert ? { trustServerCert } : {}),
      ...(watchPath ? { watchPath } : {}),
      ...(includeCrFile ? { includeCrFile } : {}),
      ...(excludeCrFile ? { excludeCrFile } : {}),
    });
  }

  const gitTrigger = triggerName
    ? config.triggers.find(
        (t) => t.name === triggerName && isGitRemoteTriggerKind(t.kind),
      )
    : undefined;
  const gitTriggerConfig = gitTrigger as Record<string, unknown> | undefined;
  const gitTriggerKind = gitTriggerConfig?.kind as string | undefined;
  const triggerBaseUrl = gitTriggerConfig?.base_url as string | undefined;
  const effectiveBaseUrl =
    triggerBaseUrl ??
    (gitTriggerKind === "github" ? "https://github.com" : undefined);
  const remoteUrl = buildGitRemoteUrl(effectiveBaseUrl, repoRef);
  const token =
    gitTriggerConfig !== undefined
      ? resolveSecretField(gitTriggerConfig, "token", "token_env")
      : undefined;
  const resolvedGitToken = token ?? options?.resolvedToken;

  return createGitVcsAdapter({
    repositoryDir: resolve(repositoryDir),
    allowDeepen: config.review.git?.allow_deepen ?? false,
    ...(remoteUrl ? { remoteUrl } : {}),
    ...(options?.fixedReviewOnly ? { skipPullRequestRefs: true } : {}),
    ...(resolvedGitToken ? { token: resolvedGitToken } : {}),
    ...(options?.tokenProvider ? { tokenProvider: options.tokenProvider } : {}),
    ...(options?.alwaysFetch ? { alwaysFetch: true } : {}),
  });
}

export function buildSourceRootResolver(
  baseDir: string,
): (reviewEvent: ReviewEvent) => string {
  return (reviewEvent: ReviewEvent) => {
    const repoRef = reviewEvent.repoRef.replace(/[/:]/g, "_");
    return resolve(
      baseDir,
      "workspaces",
      reviewEvent.workspaceId,
      "source",
      repoRef,
    );
  };
}

function toGatewayProviders(
  providers: AppConfig["llm"]["providers"],
): readonly LlmGatewayProviderConfig[] {
  return providers.map((p) => ({
    id: p.id,
    kind: p.kind as ModelProviderKind,
    ...resolveModelProviderFields(p),
  }));
}

export function blindAuditChain(analysis: Pick<ReturnType<typeof resolveAnalysisSelection>, "modelChain" | "reviewRouting">,
  primaryChain?: string): string | undefined {
  const routing = analysis.reviewRouting;
  const configured = routing.evaluation?.blind_audit_model_chain;
  if (configured) return configured;
  if (!primaryChain || primaryChain === analysis.modelChain) return analysis.modelChain;
  if (routing.enabled && (primaryChain === routing.simple_model_chain || primaryChain === routing.complex_model_chain))
    return primaryChain;
  return undefined;
}

// Inherit the selected review route and agent. The queue fallback is the primary run's
// attempt count when neither the provider nor the gateway declares a retry policy.
export function specialistRequestPolicy(config: AppConfig, analysis: ReturnType<typeof resolveAnalysisSelection>, provider: string) {
  const evaluation = analysis.reviewRouting.evaluation;
  return {
    timeoutMs: (evaluation?.specialist_timeout_seconds ?? (analysis.agent ?? config.agent).timeout_seconds) * 1000,
    maxAttempts: evaluation?.specialist_max_attempts ?? config.llm.per_provider_overrides?.[provider]?.max_attempts ??
      config.llm.retry?.max_attempts ?? resolveTriggerRetryConfig(config)?.attempts ?? DEFAULT_MAX_ATTEMPTS,
  };
}

function toGatewayRetry(
  config: AppConfig["llm"]["retry"],
): LlmGatewayRetryConfig | undefined {
  if (!config) return undefined;
  return {
    ...(config.max_attempts !== undefined
      ? { maxAttempts: config.max_attempts }
      : {}),
    ...(config.respect_retry_after !== undefined
      ? { respectRetryAfter: config.respect_retry_after }
      : {}),
    ...(config.backoff
      ? {
          backoff: {
            kind: config.backoff.kind,
            ...(config.backoff.base_ms !== undefined
              ? { baseMs: config.backoff.base_ms }
              : {}),
            ...(config.backoff.max_ms !== undefined
              ? { maxMs: config.backoff.max_ms }
              : {}),
            ...(config.backoff.jitter !== undefined
              ? { jitter: config.backoff.jitter }
              : {}),
          },
        }
      : {}),
    ...(config.give_up_after_seconds !== undefined
      ? { giveUpAfterSeconds: config.give_up_after_seconds }
      : {}),
  };
}

function toGatewayBudget(
  config: AppConfig["llm"]["budget"],
): LlmGatewayBudgetConfig | undefined {
  if (!config) return undefined;
  return {
    ...(config.per_run_usd !== undefined
      ? { perRunUsd: config.per_run_usd }
      : {}),
    ...(config.per_repo_daily_usd !== undefined
      ? { perRepoDailyUsd: config.per_repo_daily_usd }
      : {}),
  };
}

function toGatewayPerProviderOverrides(
  overrides: AppConfig["llm"]["per_provider_overrides"],
): Readonly<Record<string, LlmGatewayPerProviderOverride>> | undefined {
  if (!overrides) return undefined;

  const result: Record<string, LlmGatewayPerProviderOverride> = {};
  for (const [key, value] of Object.entries(overrides)) {
    if (!value) continue;

    const entry: LlmGatewayPerProviderOverride = {
      ...(value.max_attempts !== undefined
        ? { maxAttempts: value.max_attempts }
        : {}),
      ...(value.give_up_after_seconds !== undefined
        ? { giveUpAfterSeconds: value.give_up_after_seconds }
        : {}),
    };

    if (Object.keys(entry).length > 0) {
      result[key] = entry;
    }
  }

  return Object.keys(result).length > 0 ? result : undefined;
}

function toGatewayFallbackChain(
  chain: LlmModelChain,
): readonly LlmGatewayFallbackEntry[] {
  return chain.map((entry) => ({
    provider: entry.provider,
    model: entry.model,
    role: entry.role,
  }));
}

export function normalizeModelCatalogOverrides(
  raw: Readonly<Record<string, Record<string, unknown>>>,
): Readonly<Record<string, ModelCatalogOverrideFields>> {
  const keyMap: Readonly<Record<string, string>> = {
    ...MODEL_CATALOG_HINT_KEY_MAP,
    ...MODEL_CATALOG_FIELD_KEY_MAP,
  };
  const result: Record<string, ModelCatalogOverrideFields> = {};
  for (const [modelKey, fields] of Object.entries(raw)) {
    const normalized: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(fields)) {
      normalized[keyMap[key] ?? key] = value;
    }
    result[modelKey] = normalized as ModelCatalogOverrideFields;
  }
  return result;
}

function buildGatewayModelPricing(
  catalogService: ModelCatalogService,
  config: AppConfig,
): Record<string, ModelPricing> {
  const pricing: Record<string, ModelPricing> = {};
  for (const entry of Object.values(config.llm.model_chain).flat()) {
    const key = `${entry.provider}/${entry.model}`;
    if (pricing[key]) continue;
    // The generation pins the resolved entry, including request overrides.
    const model = resolveModelSpecFromChain(config.llm.providers, [entry]);
    const enriched = catalogService.enrichModelSpec(model);
    const extracted = extractModelPricing(enriched);
    if (
      extracted.costInputPerMTok !== undefined ||
      extracted.costOutputPerMTok !== undefined ||
      extracted.costCacheReadPerMTok !== undefined ||
      extracted.costCacheWritePerMTok !== undefined
    ) {
      pricing[key] = extracted;
    }
  }
  return pricing;
}

function toCompressionConfig(
  compression: AppConfig["compression"],
): CompressionConfig | undefined {
  if (!compression) return undefined;

  let perModelOverrides:
    Readonly<Record<string, { readonly triggerTokens?: number }>> | undefined;
  if (compression.per_model_overrides) {
    const entries: Record<string, { readonly triggerTokens?: number }> = {};
    for (const [key, value] of Object.entries(
      compression.per_model_overrides,
    )) {
      if (
        value &&
        typeof value === "object" &&
        value.trigger_tokens !== undefined
      ) {
        entries[key] = { triggerTokens: value.trigger_tokens };
      }
    }
    if (Object.keys(entries).length > 0) {
      perModelOverrides = entries;
    }
  }

  return {
    ...(compression.trigger_tokens !== undefined
      ? { triggerTokens: compression.trigger_tokens }
      : {}),
    ...(compression.max_input_ratio !== undefined
      ? { maxInputRatio: compression.max_input_ratio }
      : {}),
    ...(compression.keep_hunks_top_k !== undefined
      ? { keepHunksTopK: compression.keep_hunks_top_k }
      : {}),
    ...(compression.context_lines !== undefined
      ? { contextLines: compression.context_lines }
      : {}),
    ...(compression.summarize_model_role !== undefined
      ? { summarizeModelRole: compression.summarize_model_role }
      : {}),
    ...(perModelOverrides ? { perModelOverrides } : {}),
  };
}

function toDefaultCompressionConfig(model: ModelSpec): CompressionConfig {
  const contextWindow = model.contextWindow;
  const ratioLimit = contextWindow
    ? Math.max(8192, Math.floor(contextWindow * 0.6))
    : 131072;
  return {
    triggerTokens: Math.min(131072, ratioLimit),
    maxInputRatio: 0.6,
    keepHunksTopK: 30,
    contextLines: 5,
  };
}

function resolveSummarizeModelFromChain(
  config: AppConfig,
  chain: LlmModelChain,
): ModelSpec | undefined {
  const summarizeRole = config.compression?.summarize_model_role ?? "light";
  const providers = config.llm.providers;
  if (providers.length === 0) return undefined;

  const entry =
    chain.find((candidate) => candidate.role === summarizeRole) ?? chain[0];
  return entry ? resolveModelSpecFromChain(providers, [entry]) : undefined;
}

async function createAppTokenServices(
  config: AppConfig,
): Promise<Map<string, GithubAppTokenService>> {
  const services = new Map<string, GithubAppTokenService>();
  for (const trigger of config.triggers) {
    if (trigger.kind !== "github") {
      continue;
    }
    const triggerConfig = trigger as Record<string, unknown>;
    if (!isPlainObject(triggerConfig.app)) {
      continue;
    }
    try {
      const auth = await resolveGithubAppTriggerAuth(triggerConfig, resolveEnv);
      services.set(trigger.name, createGithubAppTokenService(auth));
    } catch (error) {
      throw new Error(
        `Failed to initialize GitHub App token service for trigger "${trigger.name}": ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
  }
  return services;
}

/** Resources bootstrap opens and must release when a later build step fails. */
interface BootstrapOpenedResources {
  store: StoreDb | undefined;
  closeSearch?: () => Promise<void>;
  closeReviewMetrics?: () => Promise<void>;
  closeReviewShadow?: () => Promise<void>;
  closeCandidateShadow?: () => Promise<void>;
  closeSpecialistShadow?: () => Promise<void>;
  closeBlindAudit?: () => Promise<void>;
  closeFeedbackAnalysis?: () => Promise<void>;
  closeLongTasks?: () => Promise<void>;
  sessionStore: ConfigStore | undefined;
  configStore: ConfigStore | undefined;
  reviewApiRateStore: ConfigStore | undefined;
  catalogBackend: ModelCatalogBackend | undefined;
  closeAutoCommit: (() => Promise<void>) | undefined;
}

/**
 * Expired-admin-session sweep cadence (P2). Session reads already treat
 * expired rows as absent, so the periodic sweep only bounds table growth.
 */
const ADMIN_SESSION_SWEEP_INTERVAL_MS = 15 * 60 * 1000;

function logBootstrapCloseFailure(resource: string, error: unknown): void {
  console.warn(
    JSON.stringify({
      level: "warn",
      msg: "failed to release resource after bootstrap failure",
      resource,
      error: error instanceof Error ? error.message : String(error),
    }),
  );
}

export async function bootstrapServerApp(
  options: BootstrapServerOptions,
): Promise<ServerAppOptions> {
  // A failure mid-build must not leak what earlier steps opened: release in
  // reverse creation order, then rethrow the original error.
  const opened: BootstrapOpenedResources = {
    store: undefined,
    sessionStore: undefined,
    configStore: undefined,
    reviewApiRateStore: undefined,
    catalogBackend: undefined,
    closeAutoCommit: undefined,
  };
  try {
    return await bootstrapServerAppCore(options, opened);
  } catch (error) {
    if (opened.closeAutoCommit !== undefined) {
      await opened
        .closeAutoCommit()
        .catch((closeError: unknown) =>
          logBootstrapCloseFailure("autoCommit", closeError),
        );
    }
    if (opened.sessionStore !== undefined) {
      await opened.sessionStore
        .close()
        .catch((closeError: unknown) =>
          logBootstrapCloseFailure("sessionStore", closeError),
        );
    }
    if (opened.configStore !== undefined) {
      await opened.configStore
        .close()
        .catch((closeError: unknown) =>
          logBootstrapCloseFailure("configStore", closeError),
        );
    }
    if (opened.reviewApiRateStore !== undefined) {
      await opened.reviewApiRateStore.close().catch((closeError: unknown) =>
        logBootstrapCloseFailure("reviewApiRateStore", closeError));
    }
    if (opened.catalogBackend?.close !== undefined) {
      await opened.catalogBackend
        .close()
        .catch((closeError: unknown) =>
          logBootstrapCloseFailure("catalogBackend", closeError),
        );
    }
    await opened.closeReviewMetrics?.().catch((closeError: unknown) => logBootstrapCloseFailure("reviewMetrics", closeError));
    await opened.closeReviewShadow?.().catch((closeError: unknown) => logBootstrapCloseFailure("reviewShadow", closeError));
    await opened.closeCandidateShadow?.().catch((closeError: unknown) => logBootstrapCloseFailure("candidateShadow", closeError));
    await opened.closeSpecialistShadow?.().catch((closeError: unknown) => logBootstrapCloseFailure("specialistShadow", closeError));
    await opened.closeBlindAudit?.().catch((closeError: unknown) => logBootstrapCloseFailure("blindAudit", closeError));
    await opened.closeFeedbackAnalysis?.().catch((closeError: unknown) => logBootstrapCloseFailure("feedbackAnalysis", closeError));
    await opened.closeLongTasks?.().catch((closeError: unknown) => logBootstrapCloseFailure("reviewLongTasks", closeError));
    await opened.closeSearch?.().catch((closeError: unknown) => logBootstrapCloseFailure("searchObservations", closeError));
    if (opened.store !== undefined) {
      await closeStoreDb(opened.store).catch((closeError: unknown) =>
        logBootstrapCloseFailure("store", closeError),
      );
    }
    throw error;
  }
}

async function bootstrapServerAppCore(
  options: BootstrapServerOptions,
  opened: BootstrapOpenedResources,
): Promise<ServerAppOptions> {
  const {
    config,
    baseSystemPrompt,
    baseDir = process.cwd(),
    jobHandler,
  } = options;

  // IM authorization directory: background-refreshed corporate-directory
  // snapshots backing scope matchers (departments/tags/extattr/chats).
  // Constructed unconditionally; started only when a store exists (the
  // receive path is the only consumer).
  let imAuthorizationDirectory: ImAuthorizationDirectory | undefined;

  // --- Runtime config manager (P4): immutable generations replace the
  // process-frozen config object. File-only mode keeps a single generation
  // exactly matching the pre-P4 behavior; database mode adopts the durable
  // head at startup (a broken revision stops bootstrap) and re-reads the
  // head at every admission boundary. The fallback covers hand-built test
  // configs that skip the schema parse.
  const configSources: AppConfig["config_sources"] = config.config_sources ?? {
    database: { enabled: false, backend: "storage", namespace: "default" },
    runtime: { refresh_interval_seconds: 5 },
  };
  let runtimeConfigStore: ConfigStore | undefined;
  const reviewMetricsHooks: { onConfig?: () => void } = {};
  if (configSources.database.enabled) {
    if (configSources.database.backend === "redis") {
      const urlEnv = config.storage.cache.redis?.url_env;
      const redisUrl = urlEnv ? resolveEnv(urlEnv) : undefined;
      if (!redisUrl) {
        throw new TypeError(
          "config_sources.database.backend 'redis' requires storage.cache.redis.url_env to resolve to a Redis URL.",
        );
      }
      runtimeConfigStore = await createRedisConfigStore({
        connection: { url: redisUrl },
      });
    } else {
      runtimeConfigStore = await createConfigStoreFromDatabaseConfig(
        config.storage.database,
        resolveEnv,
      );
    }
    opened.configStore = runtimeConfigStore;
  }
  const requireV2 = options.requireV2 === true || resolveEnv("AICR_REQUIRE_AGENT_V2") === "1";
  const runtimeConfig = new RuntimeConfigManager({
    fileConfig: config,
    ...(options.configDocument
      ? {
          fileDocument: options.configDocument.document,
          fileDigest: options.configDocument.digest,
        }
      : {}),
    ...(runtimeConfigStore ? { store: runtimeConfigStore } : {}),
    namespace: configSources.database.namespace,
    baseDir,
    ...(requireV2 ? { validateActiveConfig: assertV2RuntimePolicy } : {}),
    ...(configSecretSealing ? { secretSealing: configSecretSealing } : {}),
  });
  if (runtimeConfigStore !== undefined) {
    await runtimeConfig.admission();
    await runtimeConfig.legacyImport();
    await runtimeConfig.heartbeat();
    // Background refresh only accelerates generation swaps; every admission
    // re-reads the durable head regardless (H15).
    let refreshRunning: Promise<void> | undefined;
    const refreshTimer = setInterval(() => {
      if (refreshRunning) return;
      const refresh = runtimeConfig.status().draining ? Promise.resolve()
        : runtimeConfig.admission().then(() => reviewMetricsHooks.onConfig?.());
      refreshRunning = refresh
        .catch((error: unknown) => {
          if (!runtimeConfig.status().draining) throw error;
        })
        .finally(() => runtimeConfig.heartbeat())
        .catch((error: unknown) => {
          console.warn(
            JSON.stringify({
              level: "warn",
              msg: "runtime config background refresh failed; admissions will retry",
              error: admissionUnavailableReason(error),
            }),
          );
        }).finally(() => { refreshRunning = undefined; });
    }, configSources.runtime.refresh_interval_seconds * 1000);
    refreshTimer.unref();
    const closeConfigStore = runtimeConfigStore.close.bind(runtimeConfigStore);
    let configStoreClosed = false;
    runtimeConfigStore.close = async () => {
      if (configStoreClosed) return;
      configStoreClosed = true;
      clearInterval(refreshTimer);
      await refreshRunning;
      await runtimeConfig.drain();
      await closeConfigStore();
    };
  }
  const currentConfig = (): AppConfig => runtimeConfig.current().config;
  if (requireV2) assertV2RuntimePolicy(currentConfig());
  // File-owned configuration still needs shared rate counters when enabled.
  const reviewApiFileRateStore = !runtimeConfigStore && config.review_api?.enabled === true
    ? await createConfigStoreFromDatabaseConfig(config.storage.database, resolveEnv) : undefined;
  opened.reviewApiRateStore = reviewApiFileRateStore;
  const reviewApiRateStore = runtimeConfigStore ?? reviewApiFileRateStore;
  const piPackageRoot = resolve(baseDir, "data", "pi-packages");
  const fileOnlyPackages = [config.agent, config.workspaces.defaults.agent, ...Object.values(config.workspaces.instances).map(workspace => workspace.agent)]
    .some(agent => Object.keys(agent?.packages ?? {}).some(name => !Object.hasOwn(PI_RELEASE_PACKAGES, name)));
  const piFileStore = !runtimeConfigStore && fileOnlyPackages
    ? await createSqliteConfigStore({ path: resolve(piPackageRoot, "state.sqlite") }) : undefined;
  if (piFileStore) opened.configStore = piFileStore;
  const piStore = runtimeConfigStore ?? piFileStore;
  const piPackages = piStore ? createPiPackageService({ root: resolve(piPackageRoot, "artifacts"), store: piStore,
    namespace: configSources.database.namespace, readConfig: async () => (await runtimeConfig.admission()).config }) : undefined;

  // Generation-scoped caches (H01/H02/H06): model routes and GitHub App token
  // services are rebuilt per generation, so a published revision swaps the
  // effective clients and trigger credentials on the next request.
  interface ModelRoute {
    readonly llm: LlmGatewayChatClient;
    readonly model: ModelSpec;
    readonly agentModelChain: readonly ModelSpec[];
    readonly compression?: CompressionConfig;
    readonly summarizeModel?: ModelSpec;
    readonly summarizeClient?: ChatCompletionClient;
  }
  const generationModelRoutes = new WeakMap<
    RuntimeConfigGeneration,
    Map<string, ModelRoute>
  >();
  const dailyBudgetTracker = new DailyBudgetTracker();
  const rateLimiter = createMultiProviderRateLimiter(() =>
    runtimeConfig.withoutGeneration(
      () =>
        runtimeConfig.current().config.queue.rate_limit?.per_provider_rps ?? {},
    ),
  );
  const generationAppTokenServices = new WeakMap<
    RuntimeConfigGeneration,
    Promise<ReadonlyMap<string, GithubAppTokenService>>
  >();
  const appTokenServicesFor = (
    generation: RuntimeConfigGeneration,
  ): Promise<ReadonlyMap<string, GithubAppTokenService>> => {
    let services = generationAppTokenServices.get(generation);
    if (services === undefined) {
      services = createAppTokenServices(generation.config);
      generationAppTokenServices.set(generation, services);
    }
    return services;
  };

  const workspaceRuntime = runtimeConfig.current().workspaceRuntime;

  // Fixed dispatcher sources (P4/H06): each admission re-resolves trigger
  // profiles from the CURRENT generation, so publishing a revision that
  // adds/removes/re-credentials triggers applies to the next request without
  // remounting any Hono route.
  const gitWebhookConfigs = async (
    kind: "gitea" | "forgejo" | "github" | "gitlab",
  ): Promise<readonly VcsWebhookConfig[]> => {
    const generation = runtimeConfig.current();
    const tokenServices = await appTokenServicesFor(generation);
    const withFeedback = (webhook: VcsWebhookConfig) => {
      const trigger = generation.config.triggers.find(entry => entry.name === webhook.triggerName);
      if (trigger && trigger.enabled !== false && trigger.review_feedback === undefined && feedbackStore && webhook.webhookSecret?.trim()) {
        return { ...webhook, receiveReportReply: async (item: Parameters<typeof receiveVcsReply>[2]) =>
          generation === await runtimeConfig.admission() && receiveVcsReply(feedbackStore, trigger, item) };
      }
      if (!trigger?.review_feedback?.enabled) return webhook;
      if (!feedbackStore || !webhook.webhookSecret?.trim()) throw new Error("Review feedback requires storage and webhook verification");
      const current = async () => generation === await runtimeConfig.admission();
      const snapshot = generation.snapshotId ?? (generation.fileDigest ? `file:${generation.fileDigest}` : undefined);
      return bindReviewFeedback(trigger, webhook, feedbackStore, current,
        analysisQueue && configSecretSealing && snapshot ? async (target, event, text) => {
          const rows = await readReviewFeedback(feedbackStore, trigger, bindReviewFeedback(trigger, webhook, feedbackStore), target);
          if (!rows.some(row => row.findingId && row.reportVersion && analysisKey(row.event) === analysisKey(event)) ||
              !await current()) return;
          if (await enqueueFeedbackAnalysis(analysisQueue, feedbackStore.namespace, configSecretSealing,
            snapshot, target, event, text)) notifyAnalysis();
        } : undefined);
    };
    if (kind === "gitea")
      return resolveGiteaLikeWebhookConfigs(
        generation.config,
        "gitea",
        undefined,
        tokenServices,
        generation.workspaceRuntime,
      ).map(withFeedback);
    if (kind === "forgejo")
      return resolveGiteaLikeWebhookConfigs(
        generation.config,
        "forgejo",
        undefined,
        tokenServices,
        generation.workspaceRuntime,
      ).map(withFeedback);
    if (kind === "github")
      return resolveGenericWebhookConfigs(
        generation.config,
        "github",
        undefined,
        tokenServices,
        generation.workspaceRuntime,
      ).map(withFeedback);
    return resolveGenericWebhookConfigs(
      generation.config,
      "gitlab",
      undefined,
      undefined,
      generation.workspaceRuntime,
    ).map(withFeedback);
  };
  const giteaConfigs = () => gitWebhookConfigs("gitea");
  const forgejoConfigs = () => gitWebhookConfigs("forgejo");
  const githubConfigs = () => gitWebhookConfigs("github");
  const gitlabConfigs = () => gitWebhookConfigs("gitlab");
  const p4Configs = () =>
    resolveP4TriggerConfigs(
      runtimeConfig.current().config,
      undefined,
      runtimeConfig.current().workspaceRuntime,
    );
  const svnConfigs = () =>
    resolveSvnTriggerConfigs(
      runtimeConfig.current().config,
      undefined,
      runtimeConfig.current().workspaceRuntime,
    );

  const adminAuthConfig = resolveAdminAuthConfig(
    config as unknown as Record<string, unknown>,
    resolveEnv,
  );
  const catalogConfig = config.llm?.model_catalog;
  const catalogEnabled = !!catalogConfig?.enabled;
  const reflectionConfig = config.review.reflection;
  const catalogNeedsStore =
    catalogEnabled && catalogConfig!.cache.backend === "sqlite";
  const reflectionNeedsStore =
    !!reflectionConfig &&
    reflectionConfig.enabled !== false &&
    reflectionConfig.mode !== "off";
  const initialConfig = runtimeConfig.current().config;
  const routingNeedsStore = [initialConfig.review.routing, initialConfig.workspaces.defaults.review?.routing,
    ...Object.values(initialConfig.workspaces.instances).map(workspace => workspace.review?.routing),
    ...(initialConfig.routing?.rules ?? []).filter(rule => rule.enabled).map(rule => rule.analysis?.review?.routing),
  ].some(routing => routing?.enabled === true || routing?.orchestration?.enabled === true);
  const feedbackNeedsStore = initialConfig.triggers.some(trigger => trigger.enabled !== false && trigger.review_feedback?.enabled);
  const needsStore =
    feedbackNeedsStore ||
    !!adminAuthConfig ||
    catalogNeedsStore ||
    reflectionNeedsStore ||
    routingNeedsStore ||
    runtimeConfig.current().config.review_api?.enabled === true ||
    runtimeConfig.mode === "database";
  const searchObservationStoreConfigured = initialConfig.observability?.review_metrics !== undefined;
  compileReviewApiTokenIndex(runtimeConfig.current().config, configSources.database.namespace, resolveEnv);

  let store: StoreDb | undefined;
  let sessionStore: ConfigStore | undefined;
  let observability: ObservabilityApiOptions | undefined;
  // Operator cancellation must also work for IM deployments without Web Admin.
  const liveRunRegistry: LiveRunRegistry = createLiveRunRegistry();

  const replyTriggers = initialConfig.triggers.filter(t => t.enabled !== false && t.review_feedback === undefined);
  const acceptsReportReplies = replyTriggers.length > 0 && initialConfig.outputs.channels.some(channel => {
    if (channel.kind === "feishu_app" || channel.kind === "telegram_bot") {
      return Object.values(initialConfig.im?.connections ?? {}).some(c => c.enabled !== false && c.kind === channel.kind);
    }
    return (channel.kind.endsWith("_pr_review") || channel.kind === "gitlab_mr_review" ||
      channel.kind.endsWith("_problem_issue")) && replyTriggers.some(t =>
      (!channel.trigger || t.name === channel.trigger) && resolveSecretField(t, "webhook_secret", "webhook_secret_env")?.trim());
  });
  if (needsStore || searchObservationStoreConfigured || acceptsReportReplies) {
    try {
      if (config.storage.database.kind === "postgres") {
        const pgConfig = (config.storage.database.postgres ?? {}) as Record<
          string,
          unknown
        >;
        const pgUrlEnv =
          typeof pgConfig.url_env === "string" ? pgConfig.url_env : undefined;
        const pgUrl =
          (pgUrlEnv ? resolveEnv(pgUrlEnv) : undefined) ??
          (typeof pgConfig.url === "string" ? pgConfig.url : undefined);
        if (!pgUrl) {
          throw new TypeError(
            "storage.database.kind 'postgres' requires storage.database.postgres.url_env to resolve to a PostgreSQL URL.",
          );
        }
        store = await createStoreDb({
          kind: "postgres",
          url: pgUrl,
          migrationMode: config.storage.database.migrate,
        });
      } else {
        store = await createStoreDb({
          kind: "sqlite",
          path: config.storage.database.sqlite.path,
          migrationMode: config.storage.database.migrate,
        });
      }
    } catch (error) {
      if (needsStore && (!runtimeConfigStore || catalogNeedsStore || reflectionNeedsStore || routingNeedsStore || feedbackNeedsStore))
        throw error;
      console.warn(
        JSON.stringify({
          level: "warn",
          msg: needsStore ? "Statistics store unavailable; configuration administration remains available."
            : "Optional observation and reply storage unavailable; process metrics remain available.",
        }),
      );
    }
  }
  opened.store = store;
  const feedbackStore = store && (store.kind === "postgres" || !store.sqlite.memory)
    ? createReviewFeedbackStore(store, configSources.database.namespace) : undefined;
  const receiveFeedback = feedbackStore
    ? createImFeedbackReceiver(feedbackStore, async () => (await runtimeConfig.admission()).config) : undefined;
  const searchObservations = store && (store.kind === "postgres" || !store.sqlite.memory)
    ? createSearchObservationStore(store, configSources.database.namespace) : undefined;
  const searchCollector = searchObservations ? createSearchObservationCollector(searchObservations.append) : undefined;
  const tgrepConfig = resolveSearchTgrepConfig(config.search);
  const searchRetentionDays = () => runtimeConfig.current().config.observability?.review_metrics?.retention_days ?? 30;
  if (searchObservations && searchCollector) opened.closeSearch = async () => {
    await searchCollector.close();
    await searchObservations.close();
  };
  const minimumRoutingSamples = (workspace?: string) => {
    const current = currentConfig();
    const routing = workspace ? resolveAnalysisSelection(current, workspace).reviewRouting : current.review.routing;
    return routing?.evaluation?.min_effective_samples_per_tier ?? DEFAULT_MIN_EFFECTIVE_ROUTING_SAMPLES;
  };
  const modelRequestStore = store && (store.kind === "postgres" || !store.sqlite.memory)
    ? createReviewModelRequestStore(store, configSources.database.namespace) : undefined;
  if (requireV2 && !modelRequestStore) {
    throw new ConfigError("store_unavailable", "V2-only operation requires persistent review and model request storage.");
  }
  const routeDecisionStore = store ? createReviewRouteDecisionStore(store, configSources.database.namespace) : undefined;
  const shadowQueue = store && (store.kind === "postgres" || !store.sqlite.memory)
    ? createReviewRouteShadowStore(store, configSources.database.namespace) : undefined;
  let notifyShadow = () => {};
  const candidateQueue = store && shadowQueue ? createCandidateShadowStore(store, configSources.database.namespace) : undefined;
  let notifyCandidate = () => {};
  const specialistQueue = store && shadowQueue ? createSpecialistShadowStore(store, configSources.database.namespace) : undefined;
  const blindQueue = store && shadowQueue ? createBlindAuditStore(store, configSources.database.namespace) : undefined;
  let notifySpecialist = () => {};
  let notifyBlind = () => {};
  const analysisQueue = store && feedbackStore ? createFeedbackAnalysisStore(store, feedbackStore.namespace) : undefined;
  let notifyAnalysis = () => {};
  const reviewApiRequests = store ? createReviewApiRequestStore(store) : undefined;
  let classifierSystemPrompt: Promise<string> | undefined;

  const generationCatalogs = new WeakMap<
    RuntimeConfigGeneration,
    ModelCatalogService
  >();
  const catalogBackends = new Map<string, Promise<ModelCatalogBackend>>();
  let catalogBackendToClose: ModelCatalogBackend | undefined;
  await runtimeConfig.setGenerationPreparer(async (generation) => {
    const config = generation.config;
    for (const trigger of config.triggers) {
      if (trigger.enabled === false || !trigger.review_feedback?.enabled) continue;
      if (!feedbackStore) throw new Error("Review feedback requires persistent storage");
      if (!resolveSecretField(trigger, "webhook_secret", "webhook_secret_env")?.trim()) {
        throw new Error("Review feedback requires a resolved webhook secret");
      }
    }
    const catalogConfig = config.llm.model_catalog;
    if (!catalogConfig?.enabled) return;
    let backendPromise = catalogBackends.get(catalogConfig.cache.backend);
    if (!backendPromise) {
      backendPromise = (async () => {
        if (catalogConfig.cache.backend === "sqlite") {
          if (!store)
            throw new ConfigError(
              "store_unavailable",
              "The configured catalog requires an available statistics store.",
            );
          return createStoreModelCatalogBackend(store);
        }
        if (catalogConfig.cache.backend === "memory")
          return createMemoryModelCatalogBackend();
        const backend = await createRedisModelCatalogBackend(
          toRedisModelCatalogBackendOptions(config),
        );
        catalogBackendToClose = backend;
        opened.catalogBackend = backend;
        return backend;
      })().catch((error) => {
        catalogBackends.delete(catalogConfig.cache.backend);
        throw error;
      });
      catalogBackends.set(catalogConfig.cache.backend, backendPromise);
    }
    const catalogBackend = await backendPromise;
    const providerHints: ModelCatalogProviderHint[] = config.llm.providers.map(
      (provider) => {
        const raw = provider as Record<string, unknown>;
        const hint: {
          id: string;
          catalogProvider?: string;
          catalogId?: string;
        } = { id: provider.id };
        if (typeof raw.catalog_provider === "string")
          hint.catalogProvider = raw.catalog_provider;
        if (typeof raw.catalog_id === "string") hint.catalogId = raw.catalog_id;
        return hint;
      },
    );
    const catalogService = createModelCatalogService({
      enabled: true,
      sourceUrl: catalogConfig.source_url,
      refreshIntervalHours: catalogConfig.refresh_interval_hours,
      fetchTimeoutMs: catalogConfig.fetch_timeout_ms,
      offline: catalogConfig.offline,
      applyToModelSpec: catalogConfig.apply_to_model_spec,
      providerHints,
      overrides: normalizeModelCatalogOverrides(
        (catalogConfig.overrides ?? {}) as Record<
          string,
          Record<string, unknown>
        >,
      ),
      ...(catalogBackend ? { backend: catalogBackend } : {}),
      bundledSnapshotPath: getModelCatalogBundledSnapshotPath(),
      fetcher: createHttpModelCatalogFetcher(),
    });
    await catalogService.ensureRefreshed();
    // Capture every configured model before activation. Shared cache refreshes
    // must not change a pinned generation's later fallback or summary lookup.
    const specs = Object.values(config.llm.model_chain)
      .flat()
      .map((entry) => resolveModelSpecFromChain(config.llm.providers, [entry]));
    if (config.llm.providers.length > 0)
      specs.push(resolveModelSpecFromChain(config.llm.providers, []));
    catalogService.freezeModels(specs);
    let models = Object.fromEntries(
      specs.map((spec) => [
        JSON.stringify(spec),
        catalogService.enrichModelSpec(spec),
      ]),
    );
    if (runtimeConfigStore && generation.snapshotId) {
      const key = `catalog/${generation.snapshotId}`;
      let record = await runtimeConfigStore.readRuntimeState(
        configSources.database.namespace,
        key,
      );
      if (!record)
        record = await runtimeConfigStore.writeRuntimeState({
          namespace: configSources.database.namespace,
          key,
          expectedVersion: null,
          snapshotId: null,
          value: { models, hash: hashStructured([models]) },
          now: Date.now(),
        });
      record ??= await runtimeConfigStore.readRuntimeState(
        configSources.database.namespace,
        key,
      );
      if (
        !isPlainObject(record?.value) ||
        !isPlainObject(record.value.models) ||
        record.value.hash !== hashStructured([record.value.models])
      ) {
        throw new ConfigError(
          "snapshot_invalid",
          "Pinned catalog metadata is corrupt.",
        );
      }
      models = record.value.models as Record<string, ModelSpec>;
    }
    generationCatalogs.set(generation, {
      ...catalogService,
      enrichModelSpec(spec) {
        const frozen = models[JSON.stringify(spec)];
        if (!frozen)
          throw new ConfigError(
            "snapshot_invalid",
            "Pinned catalog metadata does not contain the configured model.",
          );
        return structuredClone(frozen);
      },
    });
  });

  function createModelRouteFor(
    generation: RuntimeConfigGeneration,
    name: string,
    workspaceId?: string,
  ): ModelRoute {
    const generationConfig = generation.config;
    const catalogService = generationCatalogs.get(generation);
    // Gateway retry/budget/per-provider overrides and pricing are
    // database-manageable globals: resolve them per generation so a
    // published revision actually changes the next task's client config.
    const retryConfig = toGatewayRetry(generationConfig.llm.retry);
    const budgetConfig = toGatewayBudget(generationConfig.llm.budget);
    const perProviderOverrides = toGatewayPerProviderOverrides(
      generationConfig.llm.per_provider_overrides,
    );
    const gatewayModelPricing = catalogService
      ? buildGatewayModelPricing(catalogService, generationConfig)
      : undefined;
    const chain = resolveModelChain(generationConfig, name);
    const enrich = (candidate: ModelSpec): ModelSpec =>
      catalogService ? catalogService.enrichModelSpec(candidate) : candidate;
    const model = enrich(
      resolveModelSpecFromChain(generationConfig.llm.providers, chain),
    );
    const agentModelChain =
      chain.length > 0
        ? chain.map((entry, index) =>
            index === 0
              ? model
              : enrich(
                  resolveModelSpecFromChain(generationConfig.llm.providers, [
                    entry,
                  ]),
                ),
          )
        : [model];
    const llm = createResilientChatClient({
      dailyBudgetTracker,
      beforeRequest: (model) => rateLimiter.acquireAsync(model.providerId),
      ...(workspaceId ? { workspaceId } : {}),
      clientFactory: createLlmClientFromModelSpec,
      providers: toGatewayProviders(generationConfig.llm.providers),
      fallbackChain: toGatewayFallbackChain(chain),
      ...(retryConfig ? { retry: retryConfig } : {}),
      ...(budgetConfig ? { budget: budgetConfig } : {}),
      ...(perProviderOverrides ? { perProviderOverrides } : {}),
      ...(gatewayModelPricing ? { modelPricing: gatewayModelPricing } : {}),
    });
    const summaryCandidate = resolveSummarizeModelFromChain(
      generationConfig,
      chain,
    );
    const summarizeModel = summaryCandidate
      ? enrich(summaryCandidate)
      : undefined;
    return {
      llm,
      model,
      agentModelChain,
      compression:
        toCompressionConfig(generationConfig.compression) ??
        toDefaultCompressionConfig(model),
      ...(summarizeModel ? { summarizeModel, summarizeClient: llm } : {}),
    };
  }
  function patchBudget(value: number | "unlimited" | undefined) {
    return value === "unlimited" ? value : Math.floor((value ?? 0) * 1_000_000);
  }
  function getModelRouteFor(
    generation: RuntimeConfigGeneration,
    name: string,
    workspaceId?: string,
  ): ModelRoute {
    let routes = generationModelRoutes.get(generation);
    if (!routes) {
      routes = new Map<string, ModelRoute>();
      generationModelRoutes.set(generation, routes);
    }
    const key = JSON.stringify([name, workspaceId ?? null]);
    let route = routes.get(key);
    if (!route) {
      route = createModelRouteFor(generation, name, workspaceId);
      routes.set(key, route);
    }
    return route;
  }
  const modelOptionsResolver = (workspaceId?: string) => {
    const generation = runtimeConfig.current();
    return getModelRouteFor(
      generation,
      resolveModelChainNames(generation.config, workspaceId).modelChain,
      workspaceId,
    );
  };
  const triageModelOptionsResolver = (workspaceId?: string) => {
    const generation = runtimeConfig.current();
    const { llm, model } = getModelRouteFor(
      generation,
      resolveModelChainNames(generation.config, workspaceId).triageModelChain,
      workspaceId,
    );
    return { llm, model };
  };
  const defaultRoute = modelOptionsResolver();
  // Resolve every configured workspace while the catalog backend is open.
  for (const workspaceId of Object.keys(config.workspaces.instances)) {
    modelOptionsResolver(workspaceId);
    triageModelOptionsResolver(workspaceId);
  }

  const sourceRootResolver = (reviewEvent: ReviewEvent): string =>
    runtimeConfig.current().workspaceRuntime.layoutForEvent(reviewEvent)
      .sourceRoot;
  const runtimeDirsResolver = (reviewEvent: ReviewEvent) =>
    runtimeConfig.current().workspaceRuntime.layoutForEvent(reviewEvent);
  const agentAdapter = resolveAgentAdapterFromConfig(config);

  if (adminAuthConfig && store) {
    // B09: soft-delete must judge liveness by the CURRENT generation's
    // definitions (dynamic config included) plus durable bindings, never by
    // a stale static snapshot that would bury wildcard-rule projects.
    const generationConfig = currentConfig();
    const activeProjectIdentities =
      buildActiveProjectIdentities(generationConfig);
    const matchDefinitionIds = Object.entries(
      generationConfig.workspaces.instances,
    )
      .filter(([, instance]) => instance.match !== undefined)
      .map(([id]) => id);
    const bindingDefinitionIds =
      runtimeConfigStore !== undefined
        ? new Set(
            (
              await runtimeConfigStore.listWorkspaceBindings(
                configSources.database.namespace,
              )
            )
              .filter((binding) => binding.state === "active")
              .map((binding) => binding.definitionId),
          )
        : new Set<string>();
    const protectedIds = [
      ...new Set([...matchDefinitionIds, ...bindingDefinitionIds]),
    ];
    await softDeleteMissingProjects(
      store,
      activeProjectIdentities,
      protectedIds,
    );
    await hardDeleteExpiredProjects(
      store,
      config.storage.retention.deleted_project_grace_days,
    );
  }

  if (adminAuthConfig) {
    // Durable admin sessions ride the deployment database (P2 item 97):
    // sha256-hashed tokens, TTL at read time, logout visible to every replica.
    // Dynamic-config mode shares the runtime config store handle instead of
    // opening a second connection to the same backend (P5 decoupling: admin
    // sessions and config management no longer require the stats store).
    sessionStore =
      runtimeConfigStore ??
      (await createConfigStoreFromDatabaseConfig(
        config.storage.database,
        resolveEnv,
      ));
    if (sessionStore !== runtimeConfigStore) {
      opened.sessionStore = sessionStore;
    }
    // Bounded sweep of expired session rows (P2): production never called
    // cleanupExpiredSessions, so admin_sessions grew without bound. The
    // timer is unref'd �?it must never hold the process open �?and closing
    // the store stops the sweep (close owns the lifecycle).
    const sessions = sessionStore;
    const sessionSweep = setInterval(() => {
      void cleanupExpiredSessions({ config: adminAuthConfig, sessions }).catch(
        (error: unknown) => {
          console.warn(
            JSON.stringify({
              level: "warn",
              msg: "failed to sweep expired admin sessions",
              error: error instanceof Error ? error.message : String(error),
            }),
          );
        },
      );
    }, ADMIN_SESSION_SWEEP_INTERVAL_MS);
    sessionSweep.unref();
    const closeSessions = sessionStore.close.bind(sessionStore);
    sessionStore.close = async () => {
      clearInterval(sessionSweep);
      await closeSessions();
    };
    const routingOptions = store ? { store, namespace: configSources.database.namespace,
      minimumEffectiveSamples: minimumRoutingSamples, retentionDays: searchRetentionDays } : undefined;
    const improvementReports = store ? createImprovementReportsReader({
      store,
      namespace: configSources.database.namespace,
      baseDir,
      currentConfig: () => runtimeConfig.admission().then(
        (generation) => generation.config,
        () => runtimeConfig.withoutGeneration(() => runtimeConfig.current().config),
      ),
      actionsEnabled: () => Boolean(observability?.agentOrchestration),
    }) : undefined;
    observability = {
      ...(store ? { store } : {}),
      ...(specialistQueue ? { specialistAgents: specialistQueue.agents } : {}),
      outputChannelNames: () => new Map(runtimeConfig.current().config.outputs.channels.map(
        channel => [contentHashOf(channel.name), channel.name])),
      ...(store ? { hostedDelivery: createAgentOrchestrationStore(store, configSources.database.namespace).deliveryDetailsForRuns } : {}),
      ...(routingOptions ? { routingStats: createRoutingStatsReader(routingOptions), routingSeries: createRoutingSeriesReader(routingOptions) } : {}),
      ...(improvementReports ? { improvementReports } : {}),
      ...(feedbackStore ? { quality: createQualityReader(feedbackStore, async () => {
        const generation = await runtimeConfig.admission();
        return {
          config: generation.config,
          active: async () => generation === await runtimeConfig.admission(),
          webhook: trigger => triggerAdmitsNewWork(generation.config, trigger)
            ? bindReviewFeedback(trigger, buildWebhookConfigFromTrigger(generation.config, trigger, undefined,
              generation.workspaceRuntime), feedbackStore) : undefined,
        };
      }, adminAuthConfig.username, analysisQueue) } : {}),
      searchStats: () => tgrepIndexManager.statistics(),
      ...(searchObservations ? { searchWindow: createSearchWindowReader(searchObservations, searchRetentionDays, tgrepConfig.enabled && tgrepConfig.incremental === true),
        searchSeries: createSearchSeriesReader(searchObservations, searchRetentionDays) } : {}),
      adminAuth: adminAuthConfig,
      sessionStore,
      liveRuns: liveRunRegistry,
    };
  }

  const reflectionEnabled = !!store;

  const builtinPackageAllowed = (source: AppConfig, name: keyof typeof PI_RELEASE_PACKAGES, workspaceId?: string): boolean => {
    const selected = mergePiPackagePolicies([
      { owner: "global", policy: source.agent },
      { owner: "workspace-defaults", policy: source.workspaces.defaults.agent },
      ...(workspaceId ? [{ owner: `workspace:${workspaceId}`, policy: source.workspaces.instances[workspaceId]?.agent }] : []),
    ]).find(entry => entry.name === name);
    return selected?.enabled === true && selected.phases.includes("complex_review") &&
      selected.version === PI_RELEASE_PACKAGES[name] && selected.resources.extensions === undefined;
  };

  const webSearchFromConfig = (source: AppConfig, searchAllowed = true, preserveEmptyProviders = false) => ({
    enabled: searchAllowed && (source.agent.web_search?.enabled ?? false),
    ...(source.agent.web_search !== undefined &&
    (preserveEmptyProviders || source.agent.web_search.providers.length > 0)
      ? { providers: source.agent.web_search.providers }
      : {}),
    ...(source.agent.web_search !== undefined &&
    source.agent.web_search.exclude.length > 0
      ? { exclude: source.agent.web_search.exclude }
      : {}),
    ...(source.agent.web_search?.timeout_seconds !== undefined
      ? { timeoutSeconds: source.agent.web_search.timeout_seconds }
      : {}),
    ...(source.agent.web_search !== undefined &&
    Object.keys(source.agent.web_search.credentials).length > 0
      ? { credentials: source.agent.web_search.credentials }
      : {}),
    ...(source.agent.web_search?.searxng
      ? {
          searxng: {
            ...(source.agent.web_search.searxng.endpoint !== undefined
              ? { endpoint: source.agent.web_search.searxng.endpoint }
              : {}),
            ...(source.agent.web_search.searxng.categories !== undefined
              ? { categories: source.agent.web_search.searxng.categories }
              : {}),
            ...(source.agent.web_search.searxng.engines !== undefined
              ? { engines: source.agent.web_search.searxng.engines }
              : {}),
            ...(source.agent.web_search.searxng.language !== undefined
              ? { language: source.agent.web_search.searxng.language }
              : {}),
            ...(source.agent.web_search.searxng.safesearch !== undefined
              ? { safesearch: source.agent.web_search.searxng.safesearch }
              : {}),
          },
        }
      : {}),
  });

  const contextCompactionFromConfig = (source: AppConfig) => ({
    auto: source.agent.context_compaction?.auto ?? true,
    ...(source.agent.context_compaction?.threshold_percent !== undefined
      ? { thresholdPercent: source.agent.context_compaction.threshold_percent }
      : {}),
    ...(source.agent.context_compaction?.trigger_tokens !== undefined
      ? { thresholdTokens: source.agent.context_compaction.trigger_tokens }
      : {}),
    ...(source.agent.context_compaction?.prune !== undefined
      ? { prune: source.agent.context_compaction.prune }
      : {}),
  });

  // P4 execution plan: one resolver, one pinned generation per task (H03–H08).
  // Everything config-derived that a run consumes resolves here �?model route,
  // workspace-layer agent/sandbox selection, review policy (include/exclude/
  // max_files), output language, web search �?so a mid-flight publish can
  // never mix generations inside one run.
  const resolveRunOptions = async (
    context: ReviewOrchestrationContext,
  ): Promise<Partial<ServerReviewOrchestrationOptions>> => {
    if (requireV2 && !context.hostedDag) throw new ConfigError("routing_invalid", "A v2 review node must be claimed before execution.");
    const generation =
      context.configSnapshotId === undefined
        ? await runtimeConfig.captureForTask()
        : await runtimeConfig.resolveGeneration(context.configSnapshotId);
    const generationConfig = generation.config;
    const workspaceId = context.reviewEvent.workspaceId;
    const analysis = resolveAnalysisSelection(
      generationConfig,
      workspaceId,
      executionRoute(generationConfig, context.reviewEvent),
    );
    const reviewPolicy = analysis.review as AppConfig["review"];
    const executionConfig: AppConfig = {
      ...generationConfig,
      review: reviewPolicy,
      workspaces: {
        ...generationConfig.workspaces,
        instances: {
          ...generationConfig.workspaces.instances,
          [workspaceId]: {
            ...generationConfig.workspaces.instances[workspaceId],
            review: reviewPolicy,
          },
        },
      },
    };
    const agentConfig = {
      ...generationConfig,
      agent: analysis.agent ?? generationConfig.agent,
    };
    const selectedAgentAdapter = resolveAgentAdapterFromConfig(agentConfig);
    const route = getModelRouteFor(
      generation,
      analysis.modelChain,
      reviewMemoryScope(context.reviewEvent),
    );
    const tokenServices = await appTokenServicesFor(generation);
    const billingScope = reviewMemoryScope(context.reviewEvent);
    const budget = generationConfig.llm.budget;
    let runSpend = 0;
    const checkBudget = () => {
      if (budget?.per_run_usd && runSpend >= budget.per_run_usd)
        throw new LlmBudgetExceededError(
          "per_run",
          budget.per_run_usd,
          runSpend,
        );
      const dailySpend = dailyBudgetTracker.getDailySpend(billingScope);
      if (budget?.per_repo_daily_usd && dailySpend >= budget.per_repo_daily_usd)
        throw new LlmBudgetExceededError(
          "per_repo_daily",
          budget.per_repo_daily_usd,
          dailySpend,
        );
    };
    const budgetedClient = <T extends ChatCompletionResult>(
      client: { complete(input: ChatCompletionInput): Promise<T> },
    ) => ({
      async complete(input: ChatCompletionInput): Promise<T> {
        checkBudget();
        const result = await client.complete(input);
        const cost = (result as { estimatedCostUsd?: number }).estimatedCostUsd;
        if (typeof cost === "number" && Number.isFinite(cost) && cost > 0)
          runSpend += cost;
        return result;
      },
    });
    const runClient = budgetedClient(route.llm);
    let cumulative: ReturnType<typeof taskBudget> | undefined;
    if (context.runSource === "auto_commit" && context.runId && selectedAgentAdapter?.kind === "builtin" &&
        reviewPolicy && (reviewPolicy.max_task_seconds || reviewPolicy.max_task_tokens || reviewPolicy.max_task_requests)) {
      if (!modelRequestStore) throw new Error("Cumulative review budgets require durable model receipts.");
      const key = { workspaceId, runId: context.runId };
      cumulative = taskBudget(reviewPolicy, await modelRequestStore.readRun(key), await modelRequestStore.firstRequestAt(key) ?? Date.now());
    }
    let selectReviewRoute: ServerReviewOrchestrationOptions["selectReviewRoute"];
    if (analysis.reviewRouting.enabled) {
      if (!routeDecisionStore) throw new Error("Review routing requires the business database.");
      const classifier = getModelRouteFor(generation, analysis.reviewRouting.classifier_model_chain!, billingScope);
      classifierSystemPrompt ??= loadSystemPromptTemplate(fileURLToPath(new URL("../../../prompts/system/task-classifier.system.md", import.meta.url)));
      const choose = createReviewRouteSelector({
        configurationIdentity: generation.snapshotId ?? generation.fileDigest ?? hashStructured([generationConfig]),
        routing: analysis.reviewRouting, defaultChain: analysis.modelChain, store: routeDecisionStore,
        systemPrompt: await classifierSystemPrompt,
        classifier: { ...classifier, llm: budgetedClient(classifier.llm) },
        budgetLimitUsd: budget?.per_run_usd ?? budget?.per_repo_daily_usd,
        ...(modelRequestStore ? { classifierJournal: scope => {
          const journal = modelRequestStore.journal(scope);
          return cumulative ? cumulative.wrap(journal) : journal;
        } } : {}),
        ...(shadowQueue && selectedAgentAdapter?.kind === "builtin" ? { shadow: { queue: shadowQueue, notify: () => notifyShadow() } } : {}),
      });
      selectReviewRoute = async (input) => {
        const selection = await choose(input);
        if (!selection) return undefined;
        if (selection.recovered) runSpend += selection.promotion?.settledUsage?.estimatedCostUsd ?? selection.classification.costUsd ?? 0;
        const modelOptionsFor = (chain: string) => {
          const selected = getModelRouteFor(generation, chain, billingScope);
          const llm = budgetedClient(selected.llm);
          return { ...selected, llm, primaryReviewChain: chain, summarizeModel: selected.summarizeModel,
            summarizeClient: selected.summarizeModel ? llm : undefined };
        };
        const promote = selection.promote;
        return {
          selection,
          modelOptions: { ...modelOptionsFor(selection.chain),
            ...(promote ? { builtinDelegateEvidence: false, builtinLensEnabled: false, builtinPackages: [] } : {}) },
          ...(promote ? { promote: async (evidence: ReviewRoutePromotion) => modelOptionsFor(await promote(evidence)) } : {}),
        };
      };
    }
    return {
      ...route,
      llm: runClient,
      primaryReviewChain: analysis.modelChain,
      ...(cumulative ? { taskBudget: cumulative } : {}),
      async currentReviewCache() {
        context.signal?.throwIfAborted();
        const current = await runtimeConfig.withoutGeneration(() => runtimeConfig.admission());
        if ((current.snapshotId ?? current.fileDigest) !== (generation.snapshotId ?? generation.fileDigest) ||
            !allowsPatchSource(current, context.reviewEvent) ||
            !current.config.triggers.some(t => t.name === context.reviewEvent.triggerName && t.enabled !== false)) {
          return false;
        }
        return true;
      },
      ...(candidateQueue && configSecretSealing && selectedAgentAdapter?.kind === "builtin" &&
        analysis.reviewRouting.evaluation?.enabled && patchBudget(analysis.reviewRouting.evaluation.candidate_daily_budget_usd) !== 0 ? {
          async scheduleCandidateShadow(input) {
            if (await enqueueCandidateShadow(candidateQueue, configSecretSealing, route.model, input,
              analysis.reviewRouting.evaluation?.candidate_context_enabled)) notifyCandidate();
          },
        } : {}),
      ...(specialistQueue && configSecretSealing &&
        analysis.reviewRouting.evaluation?.enabled && patchBudget(analysis.reviewRouting.evaluation.specialist_daily_budget_usd) !== 0 ? {
          async scheduleSpecialistShadow(input) {
            if (await enqueueSpecialistShadow(specialistQueue, configSecretSealing, route.model, input,
              analysis.reviewRouting.evaluation?.specialist_data_paths,
              analysis.reviewRouting.evaluation?.specialist_extended,
              analysis.reviewRouting.evaluation?.specialist_max_roles,
              specialistRequestPolicy(generationConfig, analysis, route.model.providerId).timeoutMs)) notifySpecialist();
          },
        } : {}),
      ...(blindQueue && configSecretSealing && analysis.reviewRouting.evaluation?.enabled &&
        analysis.reviewRouting.evaluation.blind_audit_enabled && patchBudget(analysis.reviewRouting.evaluation.blind_audit_daily_budget_usd) !== 0 ? {
          async scheduleBlindAudit(input, primaryChain) {
            const chain = blindAuditChain(analysis, primaryChain);
            if (!chain) return;
            const audit = getModelRouteFor(generation, chain, "blind-audit:" + workspaceId);
            if (await enqueueBlindAudit(blindQueue, configSecretSealing, audit.model, input,
              analysis.reviewRouting.evaluation?.blind_audit_sample_rate ?? DEFAULT_BLIND_AUDIT_SAMPLE_RATE,
              agentConfig.agent.timeout_seconds * 1000, chain)) notifyBlind();
          },
        } : {}),
      ...(selectReviewRoute ? { selectReviewRoute } : {}),
      ...(route.summarizeModel ? { summarizeClient: runClient } : {}),
      beforeAgentCall: async (model) => {
        checkBudget();
        await rateLimiter.acquireAsync(model.providerId);
      },
      restoreBuiltinSpend: (cost) => { runSpend = Math.max(runSpend, cost); },
      onAgentCost: (cost) => {
        if (!Number.isFinite(cost) || cost <= 0) return;
        runSpend += cost;
        dailyBudgetTracker.recordSpend(billingScope, cost);
      },
      baseSystemPromptResolver: async (id: string) => {
        try {
          const workspace = resolveWorkspaceConfig(generationConfig, id);
          // A named prompts.system reference replaces the built-in base and
          // wins over the workspace prompt file (managed config over file).
          const promptName = workspace.prompt?.system_prompt;
          if (promptName !== undefined) {
            const document = generationConfig.prompts.system[promptName];
            if (document !== undefined) {
              return markdownDocumentBody(document);
            }
          }
          const promptFile = workspace.prompt?.base_system_prompt_file;
          if (promptFile) {
            return await loadSystemPromptTemplate(resolve(baseDir, promptFile));
          }
        } catch {
          // workspace not found or file not readable �?fall back to global prompt
        }
        return undefined;
      },
      extraSystemPromptResolver: (id: string) => {
        try {
          const workspace = resolveWorkspaceConfig(generationConfig, id);
          const extraName = workspace.prompt?.extra_system_prompt;
          if (extraName !== undefined) {
            const document = generationConfig.prompts.system[extraName];
            if (document !== undefined) {
              return markdownDocumentBody(document);
            }
          }
        } catch {
          // workspace not found �?no extra prompt
        }
        return undefined;
      },
      forceSkillsResolver: (id: string) => {
        try {
          return resolveWorkspaceConfig(generationConfig, id).prompt
            ?.force_skills;
        } catch {
          return undefined;
        }
      },
      sourceRootResolver: (reviewEvent: ReviewEvent) =>
        generation.workspaceRuntime.layoutForEvent(reviewEvent).sourceRoot,
      runtimeDirsResolver: (reviewEvent: ReviewEvent) =>
        generation.workspaceRuntime.layoutForEvent(reviewEvent),
      vcs: createVcsAdapterFromConfig(executionConfig, baseDir),
      vcsFactory: async (
        sourceRoot: string,
        vcsContext: ReviewOrchestrationContext,
      ) => {
        const resolvedToken = await resolveTriggerTokenForContext(
          generationConfig,
          vcsContext,
          tokenServices,
        );
        return createVcsAdapterFromConfig(
          executionConfig,
          sourceRoot,
          vcsContext.reviewEvent.triggerName,
          vcsContext.reviewEvent.repoRef,
          resolvedToken !== undefined ? { resolvedToken } : undefined,
        );
      },
      outputChannelKindsResolver: (reviewContext) =>
        resolveOutputChannelKindsForContext(executionConfig, reviewContext),
      outputPublisherResolver: createOutputPublisherResolverFromConfig(
        executionConfig,
        {
          baseDir,
          ...(feedbackStore ? { feedbackStore } : {}),
          appTokenServices: tokenServices,
          ...(store !== undefined
            ? {
                cardActionIssuer: {
                  store,
                  namespace: configSources.database.namespace,
                  // Keep the issuing run's generation for audit and GC. A click's
                  // new request captures the current admission generation.
                  currentSnapshotId: () =>
                    runtimeConfig.mode === "file-only"
                      ? null
                      : generation.snapshotId,
                },
              }
            : {}),
          authorGuesserFactory: () =>
            createConfiguredAuthorGuesser(generationConfig, workspaceId, {
              enrich: (candidate) =>
                generationCatalogs
                  .get(generation)
                  ?.enrichModelSpec(candidate) ?? candidate,
              billingScope,
              dailyBudgetTracker,
              beforeRequest: async (candidate) => {
                checkBudget();
                await rateLimiter.acquireAsync(candidate.providerId);
              },
              onCost: (cost) => {
                if (Number.isFinite(cost) && cost > 0) runSpend += cost;
              },
            }),
          resolutionAnalyzerFactory: (sourceRoot, analyzerContext, materializeSourceFile) => {
            const triageRoute = getModelRouteFor(
              generation,
              resolveAnalysisSelection(
                generationConfig,
                analyzerContext.reviewEvent.workspaceId,
                executionRoute(generationConfig, analyzerContext.reviewEvent),
              ).triageModelChain,
              reviewMemoryScope(analyzerContext.reviewEvent),
            );
            return createProblemResolutionAnalyzer({
              ...triageRoute,
              llm: budgetedClient(triageRoute.llm),
              sourceRoot,
              materializeSourceFile,
              logContext: {
                runId: analyzerContext.runId,
                workspaceId: analyzerContext.reviewEvent.workspaceId,
                headSha: analyzerContext.reviewEvent.headSha,
              },
            });
          },
        },
      ),
      // H03/H04: workspace-layer agent and sandbox selection via the merged
      // analysis selection; an explicit container sandbox that fails
      // preflight rejects this run instead of downgrading to native.
      sandboxFactory: selectedAgentAdapter
        ? () =>
            createSandboxBackendFromSandboxConfig(
              analysis.sandbox ?? generationConfig.agent.sandbox,
            )
        : undefined,
      agentAdapter: selectedAgentAdapter,
      agentTimeoutMs: agentConfig.agent.timeout_seconds * 1000,
      reviewProgressHints: agentConfig.agent.review_progress_hints !== false,
      agentAutoApprove: agentConfig.agent.auto_approve,
      contextCompaction: contextCompactionFromConfig(agentConfig),
      webSearch: webSearchFromConfig(agentConfig, selectedAgentAdapter?.kind !== "builtin" || builtinPackageAllowed(generationConfig, "pi-web-access", workspaceId), selectedAgentAdapter?.kind === "builtin"),
      builtinDelegateEvidence: selectedAgentAdapter?.kind === "builtin" && builtinPackageAllowed(generationConfig, "pi-subagents", workspaceId),
      builtinLensEnabled: selectedAgentAdapter?.kind === "builtin" && builtinPackageAllowed(generationConfig, "pi-lens", workspaceId),
      ...(selectedAgentAdapter?.kind === "builtin" && piPackages ? { builtinPackages: await piPackages.select(generationConfig, workspaceId),
        restoreBuiltinPackages: (items) => piPackages.restorePinned(items, workspaceId) } : {}),
      tgrepSearch: (input) => tgrepIndexManager.prepare(input),
      tgrepQueryPlanSampleRate: generationConfig.observability?.review_metrics?.query_plan_sample_rate ?? 0,
      onTgrepBypass: (workspace, reason) => tgrepIndexManager.recordBypass(workspace, reason),
      ignoreLabelsResolver: (id: string) => {
        if (id === workspaceId)
          return reviewPolicy.labels?.ignore ?? ["aicr:ignore", "aicr-ignore"];
        try {
          const workspace = resolveWorkspaceConfig(generationConfig, id);
          return (
            workspace.review?.labels?.ignore ??
            generationConfig.review.labels?.ignore ?? [
              "aicr:ignore",
              "aicr-ignore",
            ]
          );
        } catch {
          return (
            generationConfig.review.labels?.ignore ?? [
              "aicr:ignore",
              "aicr-ignore",
            ]
          );
        }
      },
      contextRepositoriesResolver: (id: string) => {
        try {
          return resolveWorkspaceConfig(generationConfig, id)
            .context_repositories;
        } catch {
          return undefined;
        }
      },
      reviewPolicyResolver: (id: string) => {
        const merged =
          id === workspaceId
            ? reviewPolicy
            : (resolveAnalysisSelection(generationConfig, id, undefined)
                .review as AppConfig["review"]);
        return {
          include: merged.include,
          exclude: merged.exclude,
          max_files: merged.max_files,
        };
      },
      reviewConfig: reviewPolicy,
      configVersion: {
        configSnapshotId: generation.snapshotId,
        databaseRevision: generation.databaseRevision,
        fileDigest: generation.fileDigest,
        ...(executionRoute(generationConfig, context.reviewEvent)
          ? {
              routeId: executionRoute(generationConfig, context.reviewEvent)!
                .id,
            }
          : {}),
      },
      memoryHintsResolver: async (scope: string) => {
        const reflection = reviewPolicy.reflection;
        if (
          !store ||
          !reflection ||
          reflection.enabled === false ||
          reflection.mode === "off"
        )
          return [];
        const entries = await readReflectionMemory(store, scope, {
          limit: reflection.memory?.max_entries ?? 100,
        });
        let bytes = 0;
        const bounded = entries.filter((entry) => {
          bytes += Buffer.byteLength(entry.content, "utf8");
          return bytes <= (reflection.memory?.max_size_kb ?? Infinity) * 1024;
        });
        return buildMemoryHintsForPrompt(bounded);
      },
      ...(toCompressionConfig(analysis.compression as AppConfig["compression"])
        ? {
            compression: toCompressionConfig(
              analysis.compression as AppConfig["compression"],
            )!,
          }
        : {}),
      ...(reviewPolicy.output_language !== undefined
        ? { outputLanguage: reviewPolicy.output_language }
        : {}),
      ...(reviewPolicy.log_thinking !== undefined
        ? { logThinking: reviewPolicy.log_thinking }
        : {}),
    };
  };

  const executionConcurrency = new ExecutionConcurrency(() =>
    runtimeConfig.withoutGeneration(() => ({
      global: runtimeConfig.current().config.queue.workers?.concurrency ?? 4,
      workspace:
        runtimeConfig.current().config.queue.workers
          ?.per_workspace_concurrency ?? 1,
    })),
  );
  let reviewRunDag: ReturnType<typeof createReviewRunDag> | undefined;
  const orchestrationOptions: ServerReviewOrchestrationOptions = {
    executionConcurrency,
    baseSystemPrompt,
    sourceRootResolver,
    runtimeDirsResolver,
    vcs: createVcsAdapterFromConfig(config, baseDir),
    ...defaultRoute,
    ...(specialistQueue ? { specialistProgress: async (workspaceId: string, id: string) =>
      (await specialistQueue.agents([{ workspaceId, id }])).get(id) } : {}),
    modelOptionsResolver,
    optionsResolver: resolveRunOptions,
    ...(store && modelRequestStore ? { runWithReviewDag: (context, options) => reviewRunDag
      ? reviewRunDag.run(context, options)
      : runReviewOrchestration(context, { ...options, runWithReviewDag: undefined }) } : {}),
    ...(modelRequestStore ? { builtinModelRequestJournal: (workspaceId, runId) =>
      modelRequestStore.journal({ workspaceId, runId }) } : {}),
    executionScope: async (context, run) => {
      const generation =
        context.configSnapshotId === undefined
          ? await runtimeConfig.captureForTask()
          : await runtimeConfig.resolveGeneration(context.configSnapshotId);
      return runtimeConfig.withGeneration(generation, run);
    },
    dryRun: false,
    // Bootstrap-time fallbacks below apply only when a run somehow bypasses
    // optionsResolver (e.g. a custom caller); every server path resolves the
    // pinned generation per task instead.
    outputChannelKindsResolver: (reviewContext) =>
      resolveOutputChannelKindsForContext(config, reviewContext),
    outputPublisherResolver: createOutputPublisherResolverFromConfig(config, {
      baseDir,
      ...(feedbackStore ? { feedbackStore } : {}),
      ...(store !== undefined
        ? {
            cardActionIssuer: {
              store,
              namespace: configSources.database.namespace,
              currentSnapshotId: () =>
                runtimeConfig.mode === "file-only"
                  ? null
                  : runtimeConfig.current().snapshotId,
            },
          }
        : {}),
      resolutionAnalyzerFactory: (sourceRoot, context, materializeSourceFile) =>
        createProblemResolutionAnalyzer({
          ...triageModelOptionsResolver(context.reviewEvent.workspaceId),
          sourceRoot,
          materializeSourceFile,
          logContext: {
            runId: context.runId,
            workspaceId: context.reviewEvent.workspaceId,
            headSha: context.reviewEvent.headSha,
          },
        }),
    }),
    sandboxFactory: agentAdapter
      ? () => createSandboxBackendFromConfig(config)
      : undefined,
    agentAdapter,
    agentTimeoutMs: config.agent.timeout_seconds * 1000,
    reviewProgressHints: config.agent.review_progress_hints !== false,
    contextCompaction: contextCompactionFromConfig(config),
    webSearch: webSearchFromConfig(config, agentAdapter?.kind !== "builtin" || builtinPackageAllowed(config, "pi-web-access"), agentAdapter?.kind === "builtin"),
    builtinDelegateEvidence: agentAdapter?.kind === "builtin" && builtinPackageAllowed(config, "pi-subagents"),
    builtinLensEnabled: agentAdapter?.kind === "builtin" && builtinPackageAllowed(config, "pi-lens"),
    tgrepSearch: (input) => tgrepIndexManager.prepare(input),
    tgrepQueryPlanSampleRate: config.observability?.review_metrics?.query_plan_sample_rate ?? 0,
    onTgrepBypass: (workspace, reason) => tgrepIndexManager.recordBypass(workspace, reason),
    ignoreLabelsResolver: (workspaceId) => {
      try {
        const workspace = resolveWorkspaceConfig(config, workspaceId);
        return (
          workspace.review?.labels?.ignore ??
          config.review.labels?.ignore ?? ["aicr:ignore", "aicr-ignore"]
        );
      } catch {
        return config.review.labels?.ignore ?? ["aicr:ignore", "aicr-ignore"];
      }
    },
    contextRepositoriesResolver: (workspaceId: string) => {
      try {
        return resolveWorkspaceConfig(config, workspaceId).context_repositories;
      } catch {
        return undefined;
      }
    },
    ...(reflectionEnabled
      ? {
          memoryHintsResolver: async (
            workspaceId: string,
          ): Promise<readonly string[]> => {
            try {
              const entries = await readReflectionMemory(store!, workspaceId, {
                limit: 100,
              });
              return buildMemoryHintsForPrompt(entries);
            } catch {
              return [];
            }
          },
        }
      : {}),
    ...(reflectionEnabled
      ? {
          postRunCallback: async (
            result: ReviewOrchestrationResult,
            ctx: ReviewOrchestrationContext,
          ): Promise<void> => {
            const workspaceId = reviewMemoryScope(ctx.reviewEvent);
            const runId =
              ctx.runId ?? ctx.reviewEvent.headSha ?? String(Date.now());
            // H05 reflection layering: the run's own generation decides mode
            // and retention, not whatever revision is current at completion.
            const generationConfig = (
              await runtimeConfig.resolveGeneration(
                ctx.configSnapshotId ?? null,
              )
            ).config;
            const reflectionPolicy = (
              resolveAnalysisSelection(
                generationConfig,
                ctx.reviewEvent.workspaceId,
                executionRoute(generationConfig, ctx.reviewEvent),
              ).review as AppConfig["review"]
            ).reflection;
            if (
              !reflectionPolicy ||
              reflectionPolicy.enabled === false ||
              reflectionPolicy.mode === "off"
            ) {
              return;
            }
            const reflectionInput = {
              workspaceId,
              runId,
              status: result.status,
              skipReason: result.skipReason,
              problems: result.outputState.problems,
              summaries: result.outputState.summaries,
              changedFiles: result.changedFiles,
            };
            const reflections = [
              ...extractReflections(reflectionInput),
              ...extractRepositoryConventions(reflectionInput),
            ];

            if (reflections.length > 0) {
              const now = new Date();
              const retentionDays =
                reflectionPolicy?.memory?.retention_days ?? 90;
              const expiresAt = new Date(
                now.getTime() + retentionDays * 86_400_000,
              );
              const toEntries = (rs: readonly ExtractedReflection[]) =>
                rs.map((r: ExtractedReflection) => ({
                  workspaceId,
                  fingerprint: r.fingerprint,
                  content: r.content,
                  sourceRunId: runId,
                  createdAt: now,
                  expiresAt,
                }));
              await writeReflectionMemory(store!, toEntries(reflections));

              if (
                reflectionPolicy?.mode === "thorough" &&
                result.outputState.problems.length > 0
              ) {
                const allEntries = await readReflectionMemory(
                  store!,
                  workspaceId,
                  { limit: 200 },
                );
                const currentCategories = [
                  ...new Set(
                    result.outputState.problems.map(
                      (p: { category?: string }) =>
                        p.category ?? "uncategorized",
                    ),
                  ),
                ];
                const crossRunReflections = extractCrossRunPatterns(
                  workspaceId,
                  currentCategories,
                  allEntries.map((e) => ({
                    fingerprint: e.fingerprint,
                    occurrenceCount: e.occurrenceCount ?? 1,
                  })),
                );
                if (crossRunReflections.length > 0) {
                  await writeReflectionMemory(
                    store!,
                    toEntries(crossRunReflections),
                  );
                }
              }

              const maxEntries = reflectionPolicy?.memory?.max_entries;
              if (maxEntries || reflectionPolicy.memory?.max_size_kb) {
                await compactReflectionMemory(store!, workspaceId, {
                  retentionDays,
                  ...(maxEntries ? { maxEntries } : {}),
                  ...(reflectionPolicy.memory?.max_size_kb
                    ? { maxBytes: reflectionPolicy.memory.max_size_kb * 1024 }
                    : {}),
                });
              }
            }
          },
        }
      : {}),
    ...(config.review.output_language
      ? { outputLanguage: config.review.output_language }
      : {}),
    ...(config.review.log_thinking === false ? { logThinking: false } : {}),
    liveRuns: liveRunRegistry,
    // Durable in-flight marker rows: IM `running` reads the database (A15d).
    ...(store
      ? {
          onExecutionStart: async (
            info: Parameters<
              NonNullable<ServerReviewOrchestrationOptions["onExecutionStart"]>
            >[0],
          ) => {
            const { insertReviewRunOnce } = await import("@aicr/store");
            await insertReviewRunOnce(
              store,
              {
                id: info.runId,
                reviewEventJson: JSON.stringify(info.reviewEvent),
                eventId: info.runId,
                workspaceId: info.reviewEvent.workspaceId,
                triggerName: info.reviewEvent.triggerName ?? null,
                repoRef: info.reviewEvent.repoRef ?? null,
                provider: info.model.providerId,
                providerModel: info.model.modelId,
                status: "analyzing",
                startedAt: new Date(),
                targetKind: info.reviewEvent.targetKind ?? null,
                targetUrl: info.reviewEvent.url ?? null,
                branch: info.reviewEvent.branch ?? null,
                headSha: info.reviewEvent.headSha ?? null,
              },
              true,
            ).catch((error: unknown) => {
              console.warn(
                JSON.stringify({
                  msg: "im_lifecycle_row_failed",
                  runId: info.runId,
                  error: String(error),
                }),
              );
            });
          },
        }
      : {}),
  };

  const rawQueue = await createQueueFromConfig(config);
  const runtimeQueue = runtimeConfigStore
    ? createRuntimeQueue(
        rawQueue,
        runtimeConfigStore,
        configSources.database.namespace,
        runtimeConfig,
      )
    : undefined;
  const queue = runtimeQueue?.queue ?? rawQueue;
  const deferralManager = new ReviewDeferralManager({
    ...(store ? { store } : {}),
    queuedTimeoutFor: async (target) => {
      const saved = (
        await runtimeConfig.resolveGeneration(target.configSnapshotId ?? null)
      ).config;
      return resolveAutoCommitPolicy(
        saved.review.auto_commit,
        saved.workspaces?.defaults?.review?.auto_commit,
        saved.workspaces?.instances?.[target.reviewEvent.workspaceId]?.review
          ?.auto_commit,
      ).queuedTimeoutMs;
    },
  });

  let worker: QueueWorker | undefined;
  let imReviewServiceRef:
    | {
        wake: (job: {
          readonly requestId: string;
          readonly configSnapshotId?: string | undefined;
        }) => Promise<string>;
      }
    | undefined;
  const createWorker = (): QueueWorker => {
    const workersConfig = config.queue.workers;
    return createQueueWorker(
      async (job) => {
        const data = job.data as { kind?: string } | null | undefined;
        if (
          data !== null &&
          typeof data === "object" &&
          (data as { kind?: string }).kind === "im_review" &&
          imReviewServiceRef !== undefined
        ) {
          // Strict IM wake-up branch (spec §5): the job only wakes the request
          // worker; duplicate wake-ups no-op behind the request lease.
          const payload = data as {
            kind: "im_review";
            requestId: string;
            configSnapshotId?: string;
          };
          const outcome = await imReviewServiceRef.wake({
            requestId: payload.requestId,
            ...(payload.configSnapshotId !== undefined
              ? { configSnapshotId: payload.configSnapshotId }
              : {}),
          });
          if (outcome === "version_mismatch")
            throw new Error(
              `im wake-up config version mismatch: ${payload.requestId}`,
            );
          return;
        }
        if (!jobHandler)
          throw new Error(`no handler registered for queue job ${job.id}`);
        const generation = await runtimeConfig.resolveGeneration(
          job.configVersion?.configSnapshotId ?? null,
        );
        await runtimeConfig.withGeneration(generation, () => jobHandler(job));
      },
      {
        queue,
        executionConcurrency,
        beforePoll: () => runtimeConfig.admission(),
        concurrency: () =>
          runtimeConfig.current().config.queue.workers?.concurrency ?? 4,
        perWorkspaceConcurrency: () =>
          runtimeConfig.current().config.queue.workers
            ?.per_workspace_concurrency ?? 1,
        lockTtlSeconds: workersConfig?.lock_ttl_seconds ?? 1800,
      },
    );
  };
  if (jobHandler) {
    worker = createWorker();
  }

  // Sweep only the previous process's markers, before any worker can start.
  if (store) {
    const { failActiveReviewRuns } = await import("@aicr/store");
    await failActiveReviewRuns(store, RESTART_SWEEP_ERROR);
  }
  const apiNamespace = configSources.database.namespace;
  if (requireV2 && store && await createReviewLongTaskStore(store, apiNamespace).hasPending()) {
    throw new ConfigError("routing_invalid", "Drain the sequential review queue before starting v2-only operation.");
  }
  const agentQueue = store && modelRequestStore && reviewApiRequests ? createAgentOrchestrationStore(store, apiNamespace) : undefined;
  const improvementPromptPath = fileURLToPath(new URL("../../../prompts/system/agent-improvement-loop.system.md", import.meta.url));
  let improvementPrompt: Promise<string> | undefined;
  const loadImprovementPrompt = () => improvementPrompt ??= loadSystemPromptTemplate(improvementPromptPath);
  const useReviewDag = (generation: RuntimeConfigGeneration, event: ReviewEvent, resumePublication = false) => {
    if (requireV2 && resumePublication) return true;
    const policy = resolveAnalysisSelection(generation.config, event.workspaceId,
      executionRoute(generation.config, event)).reviewRouting.orchestration;
    const enabled = policy?.enabled === true && policy.mode === "execute";
    if (requireV2 && !enabled) throw new ConfigError("routing_invalid", "This workspace requires an enabled v2 review execution profile.");
    return enabled;
  };
  const hostedReview = agentQueue && modelRequestStore ? createHostedReviewDag({
    queue: agentQueue,
    ledger: modelRequestStore,
    async improvement(generation, event) {
      const policy = generation.config.agent.improvement_loop;
      if (!policy?.model_chain || !policy.knowledge_dir) return undefined;
      const prompt = await loadImprovementPrompt();
      return { library: contentHashOf([apiNamespace, resolve(baseDir, policy.knowledge_dir), reviewMemoryScope(event)]),
        promptDigest: contentHashOf(prompt) };
    },
  }) : undefined;
  if (store && hostedReview) reviewRunDag = createReviewRunDag({ store, start: hostedReview, config: runtimeConfig, enabled: useReviewDag, requireV2 });
  const autoCommitPipeline = await createAutoCommitPipeline({
    config,
    baseDir,
    orchestrationOptions,
    workspaceRuntime,
    runtimeConfig,
    appTokenServicesFor,
    ...(store ? { reviewStore: store } : {}),
    ...(hostedReview && agentQueue ? { dag: { queue: agentQueue, start: hostedReview, enabled: useReviewDag } } : {}),
  });
  opened.closeAutoCommit = autoCommitPipeline.close;
  const reviewApiRuntime = reviewApiRequests && reviewApiRateStore && store
    ? createReviewApiRuntime({
        namespace: apiNamespace,
        store: reviewApiRequests,
        config: runtimeConfig,
        useDag: useReviewDag,
        sessionCheckpoints: createReviewApiSessionCheckpointStore(store),
        ...(hostedReview ? { hostedReview } : {}),
        ...(configSecretSealing ? { sessionSealing: configSecretSealing,
          gitArtifacts: createReviewApiGitArtifacts(createReviewApiGitArtifactStore(store), configSecretSealing) } : {}),
        resolveEnv,
        ...(config.server.path_prefix ? { pathPrefix: config.server.path_prefix } : {}),
        async adapterFor(generation, event) {
          const token = await resolveGithubAppInstallationToken(generation.config, await appTokenServicesFor(generation),
            event.triggerName, event.repoRef);
          return createVcsAdapterFromConfig(generation.config, generation.workspaceRuntime.layoutForEvent(event).sourceRoot,
            event.triggerName, event.repoRef, { fixedReviewOnly: true, ...(token === undefined ? {} : { resolvedToken: token }) });
        },
        orchestration: orchestrationOptions,
        nextAllowedAt(workspaceId) {
          const schedule = autoCommitPipeline.runtime.policyFor(workspaceId).schedule;
          return schedule ? nextAllowedInstant(schedule, Date.now()) : undefined;
        },
        async onResult(result, context, startedAt) {
          context.signal?.throwIfAborted();
          await persistReviewRunToStore(store!, context.runId!, context.reviewEvent,
            summarizeReviewOrchestrationForWebhook(result), Date.now() - startedAt, startedAt, { strict: true, idempotent: true });
        },
        onError: () => console.warn(JSON.stringify({ level: "warn", msg: "API review execution failed" })),
      })
    : undefined;
  const longTaskQueue = store && modelRequestStore && reviewApiRuntime ? createReviewLongTaskStore(store, apiNamespace) : undefined;
  let reviewDagPreview: ServerAppOptions["reviewDagPreview"];
  if (agentQueue && modelRequestStore) {
    const scratchRoot = resolve(baseDir, "data", "review-long-tasks", "tmp");
    await mkdir(scratchRoot, { recursive: true, mode: 0o700 });
    const taskOptions: Pick<Parameters<typeof createAgentOrchestrationRuntime>[0], "config" | "source" | "model" | "modelPolicy" | "sandbox"> = {
      config: runtimeConfig, source: reviewApiRuntime?.prepareFixedWork ?? (async () => "unavailable_source"),
      model(generation, chain, workspaceId) {
        const selected = getModelRouteFor(generation, chain, workspaceId);
        return { name: chain, members: selected.agentModelChain, gateway: selected.llm };
      },
      modelPolicy(generation, scope) {
        const limit = generation.config.llm.budget?.per_repo_daily_usd;
        return { async rateLimit(model) {
          const spent = dailyBudgetTracker.getDailySpend(scope);
          if (limit && spent >= limit) throw new LlmBudgetExceededError("per_repo_daily", limit, spent);
          await rateLimiter.acquireAsync(model.providerId);
        }, recordAgentCost: cost => dailyBudgetTracker.recordSpend(scope, cost) };
      },
      sandbox(generation, event) {
        const analysis = resolveAnalysisSelection(generation.config, event.workspaceId, executionRoute(generation.config, event));
        return createSandboxBackendFromSandboxConfig(analysis.sandbox ?? generation.config.agent.sandbox);
      },
    };
    const tasks = longTaskQueue ? createReviewLongTaskRuntime({ queue: longTaskQueue, ledger: modelRequestStore }) : undefined;
    let orchestrationPrompts: ReturnType<Parameters<typeof createAgentOrchestrationRuntime>[0]["prompts"]> | undefined;
    const agentOrchestration = createAgentOrchestrationRuntime({ ...taskOptions, queue: agentQueue, scratchRoot, ledger: modelRequestStore,
      ...(autoCommitPipeline.dag ? { batchReview: autoCommitPipeline.dag } : {}),
      ...(reviewRunDag ? { reviewRunSource: reviewRunDag.source } : {}),
      async imImprovementSource(run, generation, signal) {
        const request = await findImReviewRequest(store!, apiNamespace, run.source.requestId, { signal });
        if (!request || request.workspaceId !== run.workspaceId || request.runId !== run.runId ||
          request.resolvedRevision !== run.source.revision || request.configSnapshotId !== generation.snapshotId ||
          !["succeeded", "partial", "publication_unknown", "failed", "rejected"].includes(request.state)) return undefined;
        const sourceKind = generation.config.triggers.find(trigger => trigger.name === request.sourceTrigger)?.kind;
        return { event: imReviewEvent(request), async authorized({ config }) {
          if (!config.workspaces.instances[request.workspaceId] || !config.triggers.some(trigger =>
            trigger.name === request.sourceTrigger && trigger.kind === sourceKind && trigger.enabled !== false)) return false;
          return currentImRequestAuthorized(config, request, imAuthorizationDirectory);
        } };
      },
      memory: createAgentFileMemory(resolve(baseDir, "data", "agent-memory", contentHashOf(apiNamespace))),
      improvement: { baseDir, namespace: apiNamespace, prompt: loadImprovementPrompt,
        maintainExports: options.maintainImprovementExports === true,
        model(generation, chain, scope) {
          const route = getModelRouteFor(generation, chain, scope);
          return { name: chain, members: route.agentModelChain, gateway: route.llm };
        } },
      policy: (generation, event) => resolveAnalysisSelection(generation.config, event.workspaceId,
        executionRoute(generation.config, event)).reviewRouting.orchestration,
      prompts: () => (orchestrationPrompts ??= Promise.all([
        loadSystemPromptTemplate(fileURLToPath(new URL("../../../prompts/system/agent-planner.system.md", import.meta.url))),
        loadSystemPromptTemplate(fileURLToPath(new URL("../../../prompts/system/agent-node.system.md", import.meta.url))),
        loadSystemPromptTemplate(fileURLToPath(new URL("../../../prompts/system/long-task-verify.system.md", import.meta.url))),
      ]).then(([planner, step, verify]) => ({ planner, step, verify }))),
      onError: () => { console.warn(JSON.stringify({ level: "warn", msg: "Agent orchestration scheduling failed." })); },
    });
    opened.closeLongTasks = () => agentOrchestration.close();
    reviewDagPreview = agentOrchestration.previewForLocalReview;
    if (observability) observability = { ...observability, ...(tasks ? { longTasks: tasks } : {}), agentOrchestration };
  }
  let reviewApiTimer: ReturnType<typeof setInterval> | undefined;
  const historyMaintenance = createHistoryMaintenance({
    store,
    ...(modelRequestStore ? { purgeModelRequests: modelRequestStore.purgeBefore } : {}),
    ...(routeDecisionStore ? { purgeReviewRoutes: async (cutoff: number) => {
      await routeDecisionStore.purgeBefore(cutoff);
      await candidateQueue?.purgeBefore(cutoff);
      await specialistQueue?.purgeBefore(cutoff);
      await blindQueue?.purgeBefore(cutoff);
      await analysisQueue?.purgeBefore(cutoff);
    } } : {}),
    ...(agentQueue ? { purgeCompletedLongTasks: async (before: number) => {
      await longTaskQueue?.purgeTerminalBefore(before);
      await agentQueue.purgeTerminalBefore(before);
    } } : {}),
    batches: autoCommitPipeline.store,
    policy: () =>
      runtimeConfig.withoutGeneration(() =>
        resolveHistoryRetention(
          runtimeConfig.current().config.storage.retention,
        ),
      ),
  });
  opened.closeAutoCommit = async () => {
    await historyMaintenance.stop();
    await autoCommitPipeline.close();
  };
  await historyMaintenance.sweep();
  if (observability)
    observability = {
      ...observability,
      onBatchRequeued: () =>
        runtimeConfig.withoutGeneration(() =>
          autoCommitPipeline.scheduler.kick(),
        ),
      beforeHistoryRead: historyMaintenance.sweep,
      historyRetention: () =>
        runtimeConfig.withoutGeneration(() =>
          resolveHistoryRetention(
            runtimeConfig.current().config.storage.retention,
          ),
        ),
    };
  let sweepRunning: Promise<void> | undefined;
  const sweepTimer = runtimeConfigStore
    ? setInterval(() => {
        if (sweepRunning) return;
        sweepRunning = runtimeConfig
          .withoutGeneration(async () => {
            await runtimeConfig.admission();
            await runtimeConfig.heartbeat();
            await runtimeConfig.sweepSnapshots([
              autoCommitPipeline.store,
              deferralManager,
              ...(runtimeQueue ? [runtimeQueue] : []),
              ...(shadowQueue ? [shadowQueue] : []),
              ...(longTaskQueue ? [longTaskQueue] : []),
              ...(agentQueue ? [agentQueue] : []),
              ...(reviewApiRequests
                ? [{ listActiveConfigSnapshotIds: () => reviewApiRequests.listActiveConfigSnapshotIds(configSources.database.namespace) }]
                : []),
              ...(store
                ? [
                    {
                      listActiveConfigSnapshotIds: () =>
                        listImActiveConfigSnapshotIds(
                          store,
                          configSources.database.namespace,
                        ),
                    },
                  ]
                : []),
            ]);
          })
          .catch((error: unknown) =>
            console.warn(
              JSON.stringify({
                level: "warn",
                msg: "config snapshot collection deferred",
                error: admissionUnavailableReason(error),
              }),
            ),
          )
          .finally(() => {
            sweepRunning = undefined;
          });
      }, 60_000)
    : undefined;
  sweepTimer?.unref();

  // Queue-timeout sweep (review.auto_commit.queued_timeout_hours, default
  // 72h): queued batches and pending members past the per-workspace bound
  // become terminally skipped and their webhook events flip to the `timeout`
  // decision, so a stuck queue can never accumulate forever, show stale queue
  // entries, or replay ancient work after a long downtime.
  const QUEUED_TIMEOUT_SWEEP_INTERVAL_MS = 10 * 60_000;
  let queuedTimeoutRunning: Promise<void> | undefined;
  let imReviewService: ManualReviewService | undefined;
  const runQueuedTimeoutSweep = async (): Promise<void> => {
    try {
      await imReviewService?.expireQueued();
      await deferralManager.expireQueued();
      const now = Date.now();
      const workspaceIds = new Set<string>(
        Object.keys(runtimeConfig.current().config.workspaces?.instances ?? {}),
      );
      // Declared workspaces resolve their own bound (instance, then defaults,
      // then global, then the built-in 72h). Only a config without any workspace
      // instance falls back to one unscoped pass; an unscoped pass cannot honor
      // a per-workspace disabled timeout, so it must not run alongside
      // declared instances.
      const scopes: (string | undefined)[] =
        workspaceIds.size > 0 ? [...workspaceIds] : [undefined];
      const timedOut: string[] = [];
      const timedOutBatches: { batchId: string; runId: string }[] = [];
      for (const workspaceId of scopes) {
        const timeoutMs =
          workspaceId === undefined
            ? resolveAutoCommitPolicy(
                (
                  runtimeConfig.current().config as unknown as {
                    review?: {
                      auto_commit?: Parameters<
                        typeof resolveAutoCommitPolicy
                      >[0];
                    };
                  }
                ).review?.auto_commit,
                (
                  runtimeConfig.current().config as unknown as {
                    workspaces?: {
                      defaults?: {
                        review?: {
                          auto_commit?: Parameters<
                            typeof resolveAutoCommitPolicy
                          >[0];
                        };
                      };
                    };
                  }
                ).workspaces?.defaults?.review?.auto_commit,
                undefined,
              ).queuedTimeoutMs
            : autoCommitPipeline.runtime.policyFor(workspaceId).queuedTimeoutMs;
        if (timeoutMs === null) continue;
        const cutoff = now - timeoutMs;
        // Batches first: their members become terminal, so the receipt-stamp
        // pass below can flip the owning receipts' webhook events in the
        // same sweep run.
        timedOutBatches.push(
          ...(await autoCommitPipeline.store.timeoutStaleBatches(
            cutoff,
            workspaceId,
          )),
        );
        timedOut.push(
          ...(await autoCommitPipeline.store.timeoutStaleQueue(
            cutoff,
            now,
            workspaceId,
          )),
        );
      }
      // Mirror the batch outcome onto in-flight run markers so Recent Runs
      // surfaces the timeout instead of a stale analyzing row.
      if (store && timedOutBatches.length > 0) {
        for (const batch of timedOutBatches) {
          await updateRunStatus(store, batch.runId, "timeout", {
            error: "queued_timeout",
            onlyIfActive: true,
          }).catch(() => undefined);
        }
        console.warn(
          JSON.stringify({
            level: "warn",
            msg: "auto-commit queue timeout sweep skipped stale batches",
            batches: timedOutBatches.length,
          }),
        );
      }
      if (store && timedOut.length > 0) {
        // Routing-stage intake events carry detail.routingId; the sweep's
        // formal receipt ids must be mapped back to their routing intakes
        // before the mirror flip, or those events stay `queued` forever.
        const routingIds = await autoCommitPipeline.store
          .listRoutingIntakeIdsForReceipts(timedOut)
          .catch(() => [] as readonly string[]);
        const events = await markWebhookEventsTimedOut(
          store,
          timedOut,
          routingIds,
        );
        console.warn(
          JSON.stringify({
            level: "warn",
            msg: "auto-commit queue timeout sweep marked stale entries",
            receipts: timedOut.length,
            routingIntakes: routingIds.length,
            events,
          }),
        );
      }
    } catch (error) {
      console.warn(
        JSON.stringify({
          level: "warn",
          msg: "auto-commit queue timeout sweep failed; retrying next interval",
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    }
  };
  const startQueuedTimeoutSweep = () => {
    queuedTimeoutRunning ??= runQueuedTimeoutSweep().finally(() => { queuedTimeoutRunning = undefined; });
  };
  const queuedTimeoutTimer = setInterval(startQueuedTimeoutSweep, QUEUED_TIMEOUT_SWEEP_INTERVAL_MS);
  queuedTimeoutTimer.unref();
  const firstQueuedTimeout = setTimeout(startQueuedTimeoutSweep, 30_000);
  firstQueuedTimeout.unref();
  const stopQueuedTimeoutSweep = () => {
    clearInterval(queuedTimeoutTimer);
    clearTimeout(firstQueuedTimeout);
    return queuedTimeoutRunning;
  };
  const closeAutoCommitAfterSweep = opened.closeAutoCommit;
  opened.closeAutoCommit = async () => {
    await stopQueuedTimeoutSweep();
    await closeAutoCommitAfterSweep?.();
  };

  const authConfig = resolveAuthConfig(config);

  const triggerRetry = resolveTriggerRetryConfig(config);
  const fileTriage = resolveIssueTriageOptions(
    config,
    triageModelOptionsResolver().llm,
    triageModelOptionsResolver().model,
  );

  const concurrencyTimer = setInterval(
    () => executionConcurrency.refresh(),
    1000,
  );
  concurrencyTimer.unref();

  // Sweep unused Git search snapshots (architecture §3.17).
  const snapshotLeases = store && searchObservations ? createSearchSnapshotLeaseStore(store, configSources.database.namespace) : undefined;
  const searchSweepPeriod = () => (currentConfig().observability?.review_metrics?.cache_scan_interval_seconds ?? 3600) * 1000;
  const tgrepIndexManager = new TgrepIndexManager({
    config: {
      ...tgrepConfig,
      ...(tgrepConfig.dataDir !== undefined
        ? { dataDir: resolve(baseDir, tgrepConfig.dataDir) }
        : {}),
    },
    ...(searchCollector ? { observe: searchCollector.observe } : {}),
    ...(snapshotLeases ? { snapshotLeases } : {}),
    ...(searchObservations ? { observeCapacity: async (sample) => {
      await searchObservations.recordCapacity({ ...sample, complete: !sample.incomplete }, Math.floor(searchSweepPeriod() * 0.9));
    } } : {}),
  });
  let searchPurge: Promise<void> | undefined;
  const tgrepSweep = async (): Promise<void> => {
    if (searchObservations && !searchPurge) {
      searchPurge = searchObservations.purgeBefore(Date.now() - searchRetentionDays() * OBSERVABILITY_DAY_MS)
        .catch(() => console.warn(JSON.stringify({ level: "warn", msg: "code search observation retention sweep failed" })))
        .finally(() => { searchPurge = undefined; });
    }
    try {
      await tgrepIndexManager.sweepAndMeasure(
        resolve(baseDir, currentConfig().workspaces.root ?? "workspaces"),
      );
    } catch (error) {
      console.warn(
        JSON.stringify({
          level: "warn",
          msg: "tgrep cache sweep failed",
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    }
    await snapshotLeases?.prune().catch(() => {
      console.warn(JSON.stringify({ level: "warn", msg: "tgrep snapshot lease retention sweep failed" }));
    });
  };
  let tgrepSweepTimer: ReturnType<typeof setTimeout> | undefined;
  let tgrepSweepRunning: Promise<void> | undefined;
  let searchSweepStopped = false;
  let scheduledSweepPeriod = 0;
  const scheduleTgrepSweep = (immediate = false): void => {
    if (searchSweepStopped || tgrepSweepRunning) return;
    const period = searchSweepPeriod();
    if (tgrepSweepTimer && scheduledSweepPeriod === period) return;
    if (tgrepSweepTimer) clearTimeout(tgrepSweepTimer);
    scheduledSweepPeriod = period;
    tgrepSweepTimer = setTimeout(() => {
      tgrepSweepTimer = undefined;
      tgrepSweepRunning = tgrepSweep().finally(() => { tgrepSweepRunning = undefined; scheduleTgrepSweep(); });
    }, immediate ? 0 : period);
    tgrepSweepTimer.unref();
  };
  scheduleTgrepSweep(true);

  const shareReviewMetrics = searchObservations
    ? createSharedReviewSeries(searchObservations, configSources.database.namespace, minimumRoutingSamples, searchRetentionDays) : async () => [];
  const reviewMetrics = createReviewMetricsRuntime({ namespace: configSources.database.namespace,
    config: () => currentConfig().observability?.review_metrics,
    readCurrentConfig: () => runtimeConfig.withoutGeneration(async () => (await runtimeConfig.admission()).config.observability?.review_metrics),
    env: resolveEnv, processSeries: () => tgrepIndexManager.metricSeries(), sharedSeries: shareReviewMetrics,
    claimSharedExport: period => searchObservations?.claimMetricsPublication(period) ?? Promise.resolve(false),
  });
  reviewMetricsHooks.onConfig = () => { scheduleTgrepSweep(); reviewMetrics.synchronize(); };
  opened.closeReviewMetrics = async () => {
    searchSweepStopped = true;
    if (tgrepSweepTimer) clearTimeout(tgrepSweepTimer);
    await Promise.all([reviewMetrics.stop(), tgrepSweepRunning, searchPurge]);
  };
  reviewMetrics.synchronize();

  let imReviewTimer: ReturnType<typeof setInterval> | undefined;
  let imReviewRunning: Promise<void> | undefined;
  const socialReadiness = new SocialImReadinessService({
    getConfig: currentConfig,
    env: resolveEnv,
  });
  let slackSockets: SlackSocketModeService | undefined;
  if (store) socialReadiness.start();
  if (analysisQueue && modelRequestStore && feedbackStore) {
    const worker = createReviewRouteShadowWorker({
      queue: analysisQueue,
      log: () => { console.warn(JSON.stringify({ level: "warn", msg: "Could not process feedback analysis." })); },
      prepare: job => prepareFeedbackAnalysis(job, feedbackStore.namespace, configSecretSealing,
        modelRequestStore.journal({ workspaceId: job.workspaceId, runId: job.executionId }), async target => {
          const generation = await runtimeConfig.withoutGeneration(() => runtimeConfig.admission());
          if ((generation.snapshotId ?? `file:${generation.fileDigest}`) !== job.configSnapshotId) return undefined;
          const current = generation.config;
          const trigger = current.triggers.find(entry => entry.name === target.triggerName);
          const policy = trigger?.review_feedback?.analysis;
          if (!trigger?.review_feedback?.enabled || !triggerAdmitsNewWork(current, trigger) ||
              policy?.mode !== "shadow" || !policy.model_chain || !policy.daily_budget_usd) return undefined;
          const webhook = buildWebhookConfigFromTrigger(current, trigger, undefined, generation.workspaceRuntime);
          const rows = await readReviewFeedback(feedbackStore, trigger, bindReviewFeedback(trigger, webhook, feedbackStore), target);
          const row = rows.find(entry => entry.event.analysisDigest && analysisKey(entry.event) === job.runId);
          if (!row?.findingId || !row.reportVersion || generation !== await runtimeConfig.admission()) return undefined;
          const { model, llm } = getModelRouteFor(generation, policy.model_chain, `feedback-analysis:${job.workspaceId}`);
          return { budgetMicros: Math.floor(policy.daily_budget_usd * 1_000_000), ...feedbackBudget(current), model, llm,
            findingId: row.findingId, reportVersion: row.reportVersion };
        }),
    });
    opened.closeFeedbackAnalysis = worker.close;
    notifyAnalysis = worker.wake;
    worker.wake();
  }
  for (const [kind, queue] of [["candidate", candidateQueue], ["specialist", specialistQueue], ["blind", blindQueue]] as const) {
    if (!queue || !modelRequestStore) continue;
    const worker = createReviewRouteShadowWorker({
      queue,
      log: msg => { console.warn(JSON.stringify({ level: "warn", msg })); },
      prepare: job => preparePatchShadow(kind, job, configSecretSealing,
        modelRequestStore.journal({ workspaceId: job.workspaceId, runId: job.executionId }),
        async (event, snapshot, auditChain) => {
          const active = await runtimeConfig.withoutGeneration(() => runtimeConfig.admission());
          const trigger = active.config.triggers.find(item => item.name === event.triggerName);
          if ((active.snapshotId ?? `file:${active.fileDigest}`) !== snapshot || !trigger || trigger.enabled === false ||
              (trigger.kind !== event.provider && event.provider !== "manual" && event.provider !== "scheduled")) return undefined;
          const origin = event.requestOrigin;
          if (origin?.kind === "api_request") {
            const fixed = await reviewApiRuntime?.prepareFixedWork(active, { requestId: origin.requestId, runId: job.runId,
              workspaceId: job.workspaceId, signal: AbortSignal.timeout(5000) });
            if (!fixed || typeof fixed === "string" || fixed.revision !== event.headSha ||
                fixed.event.triggerName !== event.triggerName || fixed.event.repoRef !== event.repoRef) return undefined;
          } else if (origin?.kind === "im_command") {
            const request = await findImReviewRequest(store!, apiNamespace, origin.requestId);
            if (!request || request.workspaceId !== job.workspaceId || request.runId !== job.runId ||
                request.sourceTrigger !== trigger.name || request.repoRef !== event.repoRef ||
                request.resolvedRevision !== event.headSha || request.configSnapshotId !== active.snapshotId ||
                !(await currentImRequestAuthorized(active.config, request, imAuthorizationDirectory))) return undefined;
          } else if (!allowsPatchSource(active, event)) return undefined;
          const analysis = resolveAnalysisSelection(active.config, job.workspaceId, executionRoute(active.config, event));
          const evaluation = analysis.reviewRouting.evaluation;
          const budget = kind === "blind" ? (evaluation?.blind_audit_enabled ? evaluation.blind_audit_daily_budget_usd : 0) :
            kind === "candidate" ? evaluation?.candidate_daily_budget_usd : evaluation?.specialist_daily_budget_usd;
          const budgetMicros = patchBudget(budget);
          if (!evaluation?.enabled || budgetMicros === 0) return undefined;
          const scope = kind === "blind" ? "blind-audit" : kind === "candidate" ? "candidate-verification" : "specialist-review";
          const chain = kind === "blind" ? blindAuditChain(analysis, auditChain) : analysis.modelChain;
          if (!chain || (auditChain !== undefined && chain !== auditChain)) return undefined;
          const { model, llm } = getModelRouteFor(active, chain, `${scope}:${job.workspaceId}`);
          return { model, llm, budgetMicros, extended: evaluation.specialist_extended === true,
            ...(kind === "specialist" ? specialistRequestPolicy(active.config, analysis, model.providerId) : {}),
            ...(kind === "blind" ? { blindRate: evaluation.blind_audit_sample_rate ?? DEFAULT_BLIND_AUDIT_SAMPLE_RATE,
              timeoutMs: (analysis.agent ?? active.config.agent).timeout_seconds * 1000 } : {}),
            ...(evaluation.specialist_max_roles ? { maxRoles: evaluation.specialist_max_roles } : {}),
            allowContext: evaluation.candidate_context_enabled === true,
            ...(kind === "specialist" && options.trustedReviewChecks ? { ci: options.trustedReviewChecks } : {}) };
        }),
    });
    if (kind === "candidate") {
      opened.closeCandidateShadow = worker.close;
      notifyCandidate = worker.wake;
    } else if (kind === "blind") {
      opened.closeBlindAudit = worker.close;
      notifyBlind = worker.wake;
    } else {
      opened.closeSpecialistShadow = worker.close;
      notifySpecialist = worker.wake;
    }
    worker.wake();
  }
  if (shadowQueue) {
    const worker = createReviewRouteShadowWorker({
      queue: shadowQueue,
      log: msg => { console.warn(JSON.stringify({ level: "warn", msg })); },
      async prepare(job, signal) {
        const parsed = shadowSourceSchema.safeParse(job.source);
        if (!parsed.success || parsed.data.event.workspaceId !== job.workspaceId || parsed.data.event.requestOrigin) return "unavailable_source";
        const source = parsed.data;
        const event = source.event;
        const active = await runtimeConfig.admission();
        if (!active.config.triggers.some(trigger => trigger.name === event.triggerName && trigger.enabled !== false)) return "disabled";
        if (!source.apiRequestId && !allowsPatchSource(active, event)) return "authorization_revoked";

        const fileOnly = job.configSnapshotId.startsWith("file:");
        const generation = fileOnly
          ? (active.snapshotId === null && `file:${active.fileDigest}` === job.configSnapshotId ? active : undefined)
          : await runtimeConfig.resolveGeneration(job.configSnapshotId).catch(() => undefined);
        if (!generation) return "unavailable_config";
        if (!source.apiRequestId && !allowsPatchSource(generation, event)) return "authorization_revoked";
        const apiShadow = source.apiRequestId
          ? await reviewApiRuntime?.prepareShadow(generation, { requestId: source.apiRequestId, runId: job.runId, event, signal }) ?? "disabled"
          : undefined;
        if (typeof apiShadow === "string") return apiShadow;
        const currentPath = active.workspaceRuntime.layoutForEvent({ ...event, resolution: undefined }).sourceRoot;
        if (currentPath !== generation.workspaceRuntime.layoutForEvent(event).sourceRoot) return "unavailable_source";
        const current = resolveAnalysisSelection(active.config, job.workspaceId, executionRoute(active.config, event)).reviewRouting.evaluation;
        const pinned = resolveAnalysisSelection(generation.config, job.workspaceId, executionRoute(generation.config, event)).reviewRouting.evaluation;
        if (!current?.enabled || !pinned?.enabled) return "disabled";
        const budgetMicros = Math.floor(Math.min(current.shadow_daily_budget_usd ?? 0, pinned.shadow_daily_budget_usd ?? 0) * 1_000_000);
        if (budgetMicros <= 0) return "shadow_budget";
        const route = getModelRouteFor(generation, source.chain, `routing-evaluation:${job.workspaceId}`);
        const pricing = (route.agentModelChain ?? [route.model]).map(maxModelRequestMicros);
        if (pricing.some(amount => amount === undefined)) return "unpriced_model";
        const maxRequest = Math.max(1, ...pricing.map(amount => amount ?? 0));
        if (budgetMicros < maxRequest) return "shadow_budget";
        const reservationMicros = Math.min(budgetMicros, maxRequest * 8);
        const overrides = await resolveRunOptions({ reviewEvent: event, provider: event.provider, eventName: source.eventName,
          payload: null, configSnapshotId: fileOnly ? null : job.configSnapshotId, signal, ...(requireV2 ? { hostedDag: true } : {}) });
        if (overrides.agentAdapter?.kind !== "builtin") return "disabled";
        const referenceOptions = { ...orchestrationOptions, ...overrides, ...route,
          ...(apiShadow ? { vcsFactory: apiShadow.vcsFactory } : {}),
          builtinPackages: [], builtinLensEnabled: false, builtinDelegateEvidence: false };
        // Direct summarization is separate from the Pi request broker, so this lane uses Pi compaction.
        delete referenceOptions.summarizeModel;
        delete referenceOptions.summarizeClient;
        delete referenceOptions.webSearch;
        return { budgetMicros, reservationMicros, maxConcurrent: Math.min(current.shadow_max_concurrency ?? 1,
          pinned.shadow_max_concurrency ?? 1), execute: (evaluateSignal: AbortSignal) =>
          executeShadowReview(job, source, referenceOptions, reservationMicros,
            model => rateLimiter.acquireAsync(model.providerId), evaluateSignal, apiShadow?.authorized ?? (async () => {
              const latest = await runtimeConfig.withoutGeneration(() => runtimeConfig.admission());
              if (!allowsPatchSource(latest, event)) return false;
              const policy = resolveAnalysisSelection(latest.config, job.workspaceId, executionRoute(latest.config, event)).reviewRouting.evaluation;
              return !!policy?.enabled && Math.floor((policy.shadow_daily_budget_usd ?? 0) * 1_000_000) >= reservationMicros &&
                latest.workspaceRuntime.layoutForEvent({ ...event, resolution: undefined }).sourceRoot === currentPath;
            })) };
      },
    });
    opened.closeReviewShadow = worker.close;
    notifyShadow = worker.wake;
    worker.wake();
  }

  const adminReviews = new Map<
    string,
    { controller: AbortController; task: Promise<void> }
  >();
  let draining: Promise<void> | undefined;
  const beginDrain = (): Promise<void> => {
    if (draining) return draining;
    runtimeConfig.stopAdmission();
    socialReadiness.dispose();
    deferralManager.stop();
    if (sweepTimer) clearInterval(sweepTimer);
    clearInterval(concurrencyTimer);
    const queuedTimeoutDrain = stopQueuedTimeoutSweep();
    searchSweepStopped = true;
    if (tgrepSweepTimer) clearTimeout(tgrepSweepTimer);
    if (imReviewTimer) clearInterval(imReviewTimer);
    if (reviewApiTimer) clearInterval(reviewApiTimer);
    for (const run of adminReviews.values())
      run.controller.abort(new ReviewCancelledError());
    draining = Promise.all([
      opened.closeReviewShadow?.(),
      opened.closeCandidateShadow?.(),
      opened.closeSpecialistShadow?.(),
      opened.closeBlindAudit?.(),
      opened.closeFeedbackAnalysis?.(),
      opened.closeLongTasks?.(),
      slackSockets?.stop(),
      sweepRunning,
      queuedTimeoutDrain,
      imReviewRunning,
      imReviewService?.stop(),
      reviewApiRuntime?.worker.close(),
      ...[...adminReviews.values()].map((run) => run.task),
      historyMaintenance.stop(),
      tgrepSweepRunning,
      searchPurge,
      reviewMetrics.stop(),
      worker?.stop(),
      autoCommitPipeline.scheduler.stopAndDrain(),
    ]).then(() => {});
    return draining;
  };

  if (store !== undefined) {
    imAuthorizationDirectory = new ImAuthorizationDirectory({
      getConfig: currentConfig,
      env: (name: string) => resolveEnv(name),
    });
    imAuthorizationDirectory.start();
  }
  const imQueryService = new ImQueryService({
    store: store!,
    getConfig: currentConfig,
  });
  let imReplyService: ImReplyService | undefined;
  if (store !== undefined) {
    imReplyService = new ImReplyService({
      store,
      getConfig: currentConfig,
      env: (name: string) => resolveEnv(name),
    });
    imReplyService.start();
    imReviewService = new ManualReviewService({
      store,
      namespace: configSources.database.namespace,
      reauthorize: (request) =>
        runtimeConfig.admission().then(({ config }) => currentImRequestAuthorized(config, request, imAuthorizationDirectory)),
      canScan: () => executionConcurrency.available,
      blockedWorkspaceIds: () => executionConcurrency.blockedWorkspaceIds(),
      batchLimit: 10,
      getConfig: async (snapshotId) =>
        (
          await runtimeConfig.resolveGeneration(
            snapshotId === "file-only" ? null : snapshotId,
          )
        ).config,
      createAdapter: async (pinnedConfig, request) => {
        if (
          !pinnedConfig.triggers.some(
            (trigger) => trigger.name === request.sourceTrigger,
          ) ||
          pinnedConfig.workspaces.instances[request.workspaceId] === undefined
        )
          return undefined;
        const generation = await runtimeConfig.resolveGeneration(
          request.configSnapshotId === "file-only"
            ? null
            : request.configSnapshotId,
        );
        const event = createReviewEvent({
          provider: "manual",
          workspaceId: request.workspaceId,
          triggerName: request.sourceTrigger,
          targetKind: "commit",
          repoRef: request.repoRef,
          headSha: request.requestedRevision,
          author: {},
          reason: "im:command",
        });
        const sourceRoot =
          generation.workspaceRuntime.layoutForEvent(event).sourceRoot;
        const appTokens = await appTokenServicesFor(generation);
        const token = await resolveGithubAppInstallationToken(
          pinnedConfig,
          appTokens,
          request.sourceTrigger,
          request.repoRef,
        );
        return createVcsAdapterFromConfig(
          pinnedConfig,
          sourceRoot,
          request.sourceTrigger,
          request.repoRef,
          token !== undefined ? { resolvedToken: token } : undefined,
        );
      },
      dispatch: async (handoff) => {
        // Durable wake-up handoff (R10–R12): the job id dedups a re-dispatch
        // of the same dispatchSeq, and the version record captures the
        // REQUEST's generation — never the background current one.
        try {
          const generation = await runtimeConfig.resolveGeneration(
            handoff.configSnapshotId === "file-only"
              ? null
              : handoff.configSnapshotId,
          );
          await runtimeConfig.withGeneration(generation, () =>
            queue.enqueue(
              {
                kind: "im_review" as const,
                requestId: handoff.requestId,
                dispatchSeq: handoff.dispatchSeq,
                configSnapshotId: handoff.configSnapshotId,
              },
              {
                id: handoff.jobId,
                workspaceId: handoff.workspaceId,
                triggerName: handoff.triggerName,
                maxAttempts: 1,
              },
            ),
          );
        } catch (error) {
          // The request table owns retry truth: a failed wake-up enqueue only
          // costs promptness; the due scan re-drives the request.
          console.warn(
            JSON.stringify({
              msg: "im_wake_enqueue_failed",
              requestId: handoff.requestId,
              jobId: handoff.jobId,
              error: String(error),
            }),
          );
        }
        // R13: exactly one shared permit per execution — the queue worker
        // branch already holds it, the timer scan acquires it here.
        await executeImReviewDispatch(handoff, executionConcurrency);
      },
      executeReview: createImReviewExecutor({ store, orchestrationOptions,
        async prepareDag({ event, request, resume, signal }, checkGrant) {
          const generation = await runtimeConfig.resolveGeneration(request.configSnapshotId === "file-only" ? null : request.configSnapshotId);
          if (!useReviewDag(generation, event, resume !== undefined)) return undefined;
          if (!hostedReview || !request.resolvedRevision) throw new Error("The v2 review requires a persisted fixed source.");
          return hostedReview({ owner: "im_command", requestId: request.requestId, runId: request.runId,
            admissionId: request.requestId, revision: request.resolvedRevision,
            fixedSource: [request.sourceTrigger, request.repoRef, request.baseRevision, request.resolvedRevision],
            event, generation, fence: request.fence, preview: false, resumePublication: resume !== undefined,
            async authorize() {
              signal.throwIfAborted();
              await checkGrant();
              const active = await findImReviewRequest(store, apiNamespace, request.requestId, { signal });
              if (active?.fence !== request.fence || !active.leaseUntil || active.leaseUntil.getTime() <= Date.now() ||
                (active.state !== "running" && active.state !== "publishing")) throw new Error("The IM request lease was lost.");
            },
          });
        },
      }),
    });
    const scanService = imReviewService;
    const scanImReviews = () => {
      if (imReviewRunning) return;
      imReviewRunning = scanService
        .scan({ detached: true })
        .then(() => {})
        .catch((error) => {
          console.warn(
            JSON.stringify({
              msg: "im_review_scan_failed",
              error: String(error),
            }),
          );
        })
        .finally(() => {
          imReviewRunning = undefined;
        });
    };
    imReviewTimer = setInterval(scanImReviews, 10_000);
    imReviewTimer.unref();
    scanImReviews();
    // The IM service needs a queue consumer for its wake-up jobs. In the
    // jobHandler-injection mode the caller keeps owning the returned worker's
    // lifecycle; `aicr serve` starts one here so wake-ups dispatch promptly.
    imReviewServiceRef = imReviewService;
    if (!worker) {
      worker = createWorker();
      worker.start();
    }
  }

  // Operator cancellation coordinator (IM `aicr cancel`, admin operations):
  // composes the auto-commit scheduler abort, the IM worker abort, and the
  // store-side terminal transitions.
  const reviewCancellation = createReviewCancellationService({
    cancelDeferred: (matches) =>
      deferralManager.cancelPending((target, at) =>
        matches(target.reviewEvent, at),
      ),
    ...(store !== undefined ? { store } : {}),
    ...(autoCommitPipeline
      ? { autoCommitStore: autoCommitPipeline.store }
      : {}),
    cancelRunningBatch: (batchId) =>
      autoCommitPipeline.scheduler.cancelRunningBatch(batchId),
    cancelRunningRun: (runId: string) => {
      const pending = adminReviews.get(runId);
      if (pending) pending.controller.abort(new ReviewCancelledError());
      return liveRunRegistry.cancel(runId) || pending !== undefined;
    },
    ...(imReviewService !== undefined
      ? {
          cancelRunningImRequest: (requestId: string) =>
            (imReviewService as ManualReviewService).cancelRunning(requestId),
        }
      : {}),
    imNamespace: configSources.database.namespace,
    ...(reviewApiRequests ? { reviewApi: { namespace: apiNamespace, store: reviewApiRequests } } : {}),
  });
  const imCancellationHandler =
    createImCancelCommandHandler(reviewCancellation);
  if (observability)
    observability = {
      ...observability,
      cancellation: reviewCancellation,
      requeueBatch: async (batchId) => {
        const outcome = await reviewCancellation.requeueBatch(batchId);
        if (outcome.status === "requeued") autoCommitPipeline.scheduler.kick();
        return outcome;
      },
      reReviewRun: async (sourceRunId) => {
        if (store === undefined)
          return {
            status: "unavailable" as const,
            detail: "store unavailable",
          };
        const row = await getReviewRunById(store, sourceRunId);
        if (
          row === undefined ||
          row.repoRef === null ||
          row.triggerName === null
        ) {
          return {
            status: "not_found" as const,
            detail: `run ${sourceRunId} not found or lacks repo identity`,
          };
        }
        if ((ACTIVE_RUN_STATUSES as readonly string[]).includes(row.status)) {
          return {
            status: "conflict" as const,
            detail: `run ${sourceRunId} is still in flight (${row.status})`,
          };
        }
        const generation = runtimeConfig.current();
        const trigger = generation.config.triggers.find(
          (entry) => entry.name === row.triggerName,
        );
        if (trigger === undefined) {
          return {
            status: "unsupported" as const,
            detail: `trigger ${row.triggerName} no longer exists`,
          };
        }
        let event: ReviewEvent | undefined;
        try {
          event = adminReReviewEvent(row, trigger.kind);
        } catch {
          return {
            status: "unsupported" as const,
            detail: "stored event is invalid",
          };
        }
        if (!event)
          return {
            status: "unsupported" as const,
            detail:
              "this historical run has no replayable event; submit a new review command",
          };
        const replayEvent = event;
        const freshRunId = randomUUID();
        const controller = new AbortController();
        const { insertReviewRunOnce } = await import("@aicr/store");
        await insertReviewRunOnce(store, {
          id: freshRunId,
          eventId: freshRunId,
          workspaceId: row.workspaceId,
          triggerName: row.triggerName,
          repoRef: row.repoRef,
          provider: null,
          providerModel: null,
          status: "queued",
          reviewEventJson: JSON.stringify(replayEvent),
          headSha: replayEvent.headSha ?? null,
          targetKind: replayEvent.targetKind,
          targetUrl: replayEvent.url ?? null,
        });
        // Out-of-band execution through the shared admission so the re-review
        // respects global/per-workspace concurrency like any other run.
        const task = executionConcurrency
          .run(
            row.workspaceId,
            async () => {
              const startMs = Date.now();
              try {
                const result = await runReviewOrchestration(
                  {
                    reviewEvent: replayEvent,
                    payload: {},
                    provider: trigger.kind,
                    eventName: "admin.rereview",
                    runId: freshRunId,
                    runSource: "admin_rereview",
                    persistReviewLifecycle: true,
                    signal: controller.signal,
                    configSnapshotId: generation.snapshotId,
                  },
                  orchestrationOptions,
                );
                controller.signal.throwIfAborted();
                await persistReviewRunToStore(
                  store,
                  freshRunId,
                  replayEvent,
                  summarizeReviewOrchestrationForWebhook(result),
                  Date.now() - startMs,
                  startMs,
                );
              } catch (error) {
                await persistFailedRunToStore(
                  store,
                  freshRunId,
                  replayEvent,
                  Date.now() - startMs,
                  startMs,
                  error,
                );
              }
            },
            controller.signal,
          )
          .catch(async (error: unknown) => {
            await persistFailedRunToStore(
              store,
              freshRunId,
              replayEvent,
              0,
              Date.now(),
              error,
            );
            console.warn(
              JSON.stringify({
                msg: "admin_rereview_failed",
                sourceRunId,
                runId: freshRunId,
                error: String(error),
              }),
            );
          })
          .finally(() => {
            adminReviews.delete(freshRunId);
          });
        adminReviews.set(freshRunId, { controller, task });
        return {
          status: "accepted" as const,
          detail: `re-review started for ${row.repoRef}`,
          runId: freshRunId,
        };
      },
    };

  if (store) {
    slackSockets = new SlackSocketModeService({
      store,
      namespace: configSources.database.namespace,
      getConfig: currentConfig,
      getConfigGeneration: () => {
        const generation = runtimeConfig.current();
        return {
          config: generation.config,
          snapshotId:
            runtimeConfig.mode === "database" ? generation.snapshotId : null,
          fileDigest: generation.fileDigest ?? "unknown",
        };
      },
      env: resolveEnv,
      socialClient: (config, name) => socialReadiness.client(config, name),
      ...(receiveFeedback ? { receiveFeedback } : {}),
      reviewReady: () =>
        !draining &&
        runtimeConfig.mode === "database" &&
        imReviewService !== undefined,
    });
    slackSockets.start();
  }

  piPackages?.start();
  if (reviewApiRuntime) {
    const tick = () => {
      if (runtimeConfig.current().config.review_api?.enabled !== true) return;
      void runtimeConfig.withoutGeneration(() => reviewApiRuntime.worker.tick()).catch(() =>
        console.warn(JSON.stringify({ level: "warn", msg: "API review scan deferred" })));
    };
    reviewApiTimer = setInterval(tick, 3_000);
    reviewApiTimer.unref();
  }
  return {
    // Fixed dispatcher sources (P4/H06): index.ts resolves these per request
    // against the current generation; trigger changes apply to the next
    // admission without remounting routes.
    gitea: giteaConfigs,
    forgejo: forgejoConfigs,
    github: githubConfigs,
    ...(feedbackStore ? {
      async backfillReviewFeedback(target, archive, signal) {
        const generation = await runtimeConfig.admission();
        const trigger = generation.config.triggers.find(entry => entry.name === target.triggerName);
        if (!trigger?.review_feedback?.enabled || !triggerAdmitsNewWork(generation.config, trigger)) return;
        const webhook = buildWebhookConfigFromTrigger(generation.config, trigger, undefined, generation.workspaceRuntime);
        return backfillReviewFeedback(feedbackStore, trigger, webhook, target, archive,
          async () => generation === await runtimeConfig.admission(), signal);
      },
      async compareReviewFindings(target, previous, current) {
        const generation = await runtimeConfig.admission();
        const trigger = generation.config.triggers.find(entry => entry.name === target.triggerName);
        if (!trigger?.review_feedback?.enabled || !triggerAdmitsNewWork(generation.config, trigger)) return;
        const webhook = buildWebhookConfigFromTrigger(generation.config, trigger, undefined, generation.workspaceRuntime);
        const result = await readFindingComparison(feedbackStore, trigger, bindReviewFeedback(trigger, webhook, feedbackStore),
          target, previous, current);
        return generation === await runtimeConfig.admission() ? result : undefined;
      },
      async readReviewFeedback(target) {
        const generation = await runtimeConfig.admission();
        const current = generation.config;
        const trigger = current.triggers.find(entry => entry.name === target.triggerName);
        if (!trigger?.review_feedback?.enabled || !triggerAdmitsNewWork(current, trigger)) return [];
        const webhook = buildWebhookConfigFromTrigger(current, trigger, undefined, generation.workspaceRuntime);
        const rows = await readReviewFeedback(feedbackStore, trigger, bindReviewFeedback(trigger, webhook, feedbackStore), target, current);
        return generation === await runtimeConfig.admission() ? rows : [];
      },
    } : {}),
    gitlab: gitlabConfigs,
    p4: p4Configs,
    svn: svnConfigs,
    reviewOrchestration: orchestrationOptions,
    issueTriage:
      runtimeConfig.mode === "file-only"
        ? fileTriage && {
            ...fileTriage,
            modelOptionsResolver: triageModelOptionsResolver,
          }
        : (event: ReviewEvent) => {
            const generation = runtimeConfig.current();
            if (
              generation.config.workspaces.instances[event.workspaceId]?.triage
                ?.enabled !== true
            )
              return undefined;
            const analysis = resolveAnalysisSelection(
              generation.config,
              event.workspaceId,
              executionRoute(generation.config, event),
            );
            const route = getModelRouteFor(
              generation,
              analysis.triageModelChain,
              reviewMemoryScope(event),
            );
            return resolveIssueTriageOptions(
              generation.config,
              route.llm,
              route.model,
              event.triggerName,
            );
          },
    queue,
    ...(worker ? { worker } : {}),
    ...(config.server.path_prefix
      ? { pathPrefix: config.server.path_prefix }
      : {}),
    ...(authConfig ? { auth: authConfig } : {}),
    asyncTriggers: true,
    deduplicator: createReviewDeduplicator(),
    ...(triggerRetry ? { triggerRetry } : {}),
    // Automatic commit events persist as receipts and run through the
    // scheduler; PR/issue/comment/manual flows run on the async path below.
    autoCommit: autoCommitPipeline.runtime,
    ...(reviewDagPreview ? { reviewDagPreview } : {}),
    autoCommitStore: autoCommitPipeline.store,
    beginDrain,
    closeAutoCommit: async () => {
      await beginDrain();
      await piPackages?.close();
      await piFileStore?.close();
      await runtimeConfig.drain();
      await deferralManager.drain();
      await opened.closeSearch?.();
      await autoCommitPipeline.close();
      await runtimeConfigStore?.close();
      await reviewApiFileRateStore?.close();
      await queue.close?.();
      await catalogBackendToClose?.close?.();
    },
    // Runtime config manager (P4): admission barrier + generation pinning.
    runtimeConfig,
    reviewMetricsPrometheus: () => reviewMetrics.prometheus(false),
    searchMetrics: () => {
      const base = tgrepIndexManager.prometheus();
      if (!searchCollector) return base;
      const { pending, dropped, unconfirmed, writeFailures } = searchCollector.status();
      return `${base}\n# TYPE aicr_tgrep_observation_pending gauge\naicr_tgrep_observation_pending ${pending}
# TYPE aicr_tgrep_observation_dropped_total counter\naicr_tgrep_observation_dropped_total ${dropped}
# TYPE aicr_tgrep_observation_unconfirmed_total counter\naicr_tgrep_observation_unconfirmed_total ${unconfirmed}
# TYPE aicr_tgrep_observation_write_failures_total counter\naicr_tgrep_observation_write_failures_total ${writeFailures}`;
    },
    reviewApi: { namespace: apiNamespace, admission: () => runtimeConfig.admission(), resolveEnv,
      rateLimit: reviewApiRateStore ? createReviewApiRateLimiter(reviewApiRateStore, apiNamespace) : null,
      ...reviewApiRuntime?.handlers },
    // Config admin API surface (P5) �?mounted only with admin auth plus the
    // config store; independent of the stats store.
    ...(adminAuthConfig && runtimeConfigStore
      ? {
          configApi: {
            store: runtimeConfigStore,
            adminAuth: adminAuthConfig,
            sessionStore: sessionStore ?? runtimeConfigStore,
            namespace: configSources.database.namespace,
            fileConfig: (options.configDocument?.document ??
              {}) as AppConfigInput,
            fileDigest: options.configDocument?.digest ?? "",
            formatVersion: CONFIG_BUILTIN_AGENT_FORMAT,
            manager: runtimeConfig,
            ...(requireV2 ? { requireV2, validateEffective: assertV2RuntimePolicy } : {}),
            ...(piPackages ? { piPackageStatus: piPackages.status, controlPiPackage: piPackages.control } : {}),
            envLookup: resolveEnv,
            builtinPrompts: [
              {
                id: "code-reviewer",
                name: "Built-in code reviewer (prompts/system/code-reviewer.system.md)",
                document: baseSystemPrompt,
              },
            ],
            builtinTemplatesBaseDir: resolve(baseDir, "templates", "builtin"),
            ...(configSecretSealing
              ? { secretSealing: configSecretSealing }
              : {}),
          },
        }
      : {}),
    // PR/MR events prefer their own `review.pull_request.schedule`; when no
    // layer sets it they fall back to the resolved auto-commit schedule, and
    // every other async target kind uses the auto-commit schedule directly.
    getExecutionSchedule: (workspaceId: string, targetKind?: string) => {
      const generationConfig = currentConfig();
      if (targetKind === "pull_request") {
        const pullRequestSchedule = resolvePullRequestSchedule(
          generationConfig.review.pull_request,
          generationConfig.workspaces.defaults.review?.pull_request,
          generationConfig.workspaces.instances[workspaceId]?.review
            ?.pull_request,
        );
        if (pullRequestSchedule) {
          return pullRequestSchedule;
        }
      }
      return autoCommitPipeline.runtime.policyFor(workspaceId).schedule;
    },
    // Receive-side branch allowlist for automatic commit events, from the
    // same layered policy (`review.auto_commit.include_branches`).
    getAutoCommitBranches: (workspaceId: string) =>
      autoCommitPipeline.runtime.policyFor(workspaceId).includeBranches,
    // Receive-side target-branch allowlist for PR/MR analysis
    // (`review.pull_request.include_target_branches`).
    getPullRequestTargetBranches: (workspaceId: string) =>
      resolvePullRequestTargetBranches(
        currentConfig().review.pull_request,
        currentConfig().workspaces.defaults.review?.pull_request,
        currentConfig().workspaces.instances[workspaceId]?.review?.pull_request,
      ),
    // Window-deferred async events persist here so a restart resumes them.
    deferralManager,
    ...(observability ? { observability: { ...observability, reviewMetrics } } : {}),
    ...(sessionStore ? { sessionStore } : {}),
    liveRuns: liveRunRegistry,
    ...(store ? { store } : {}),
    // IM callbacks need the inbox store plus the live generation's
    // connection table; file-only generations still serve the file config.
    // The authorization directory resolves scope matchers (departments/tags/
    // extattr/chat membership) from cached platform snapshots.
    ...(store
      ? {
          ...(imAuthorizationDirectory !== undefined
            ? { imDirectory: imAuthorizationDirectory }
            : {}),
          ...(imReplyService !== undefined
            ? { closeImReplies: () => imReplyService!.stop() }
            : {}),
          imCallbacks: {
            ...(receiveFeedback ? { receiveFeedback } : {}),
            store,
            namespace: configSources.database.namespace,
            getConfig: currentConfig,
            getConfigGeneration: () => {
              const generation = runtimeConfig.current();
              return {
                config: generation.config,
                snapshotId:
                  runtimeConfig.mode === "database"
                    ? generation.snapshotId
                    : null,
                fileDigest: generation.fileDigest ?? "unknown",
              };
            },
            env: (name: string) => resolveEnv(name),
            directory: imAuthorizationDirectory,
            socialClient: (config, name) =>
              socialReadiness.client(config, name),
            reviewReady: () =>
              !draining &&
              runtimeConfig.mode === "database" &&
              imReviewService !== undefined,
            query: imQueryService,
            cancellation: imCancellationHandler,
          } satisfies ImCallbackRoutesOptions,
        }
      : {}),
    // IM long-connection WebSocket clients (start in background; the
    // service reconnects on disconnect and reconciles on config change).
    ...(store
      ? {
          startImLongConnections: async () => {
            const service = new ImLongConnectionService({
              ...(receiveFeedback ? { receiveFeedback } : {}),
              getConfig: currentConfig,
              env: (name: string) => resolveEnv(name),
              namespace: configSources.database.namespace,
              onAdmitMessage: async (message) => {
                const parse = parseImCommand(
                  stripImMentionPrefix(message.text),
                );
                if (parse.kind === "invalid") {
                  await message.reply(invalidImCommandReply(parse.reason));
                  return;
                }
                if (parse.kind !== "command") return;
                // help is self-contained: no binding required, reply directly.
                if (parse.command.kind === "help") {
                  await message.reply(IM_HELP_TEXT);
                  return;
                }
                const generation = runtimeConfig.current();
                const config = generation.config;
                const result = await processImCommand({
                  store,
                  config,
                  namespace: configSources.database.namespace,
                  connectionName: message.connectionName,
                  connectionIdentity: imConnectionIdentityKey(
                    message.connectionIdentity,
                  ),
                  deliveryKey: message.deliveryKey,
                  payloadDigest: message.payloadDigest,
                  actor: message.actor,
                  conversation: message.conversation,
                  command: parse.command,
                  now: new Date(),
                  configSnapshotId: generation.snapshotId ?? "file-only",
                  configFileDigest: generation.fileDigest ?? "unknown",
                  ...(imAuthorizationDirectory !== undefined
                    ? { directory: imAuthorizationDirectory }
                    : {}),
                  query: imQueryService,
                  cancellation: imCancellationHandler,
                });
                if (result.replyText !== undefined)
                  await message.reply(result.replyText);
              },
            });
            await service.reconcile();
            imReplyService?.setLongConnectionSender(
              (name, chatId, text, isGroup) =>
                service.sendWecomProactive(name, chatId, text, isGroup),
            );
            service.startPeriodicReconcile();
            return service;
          },
        }
      : {}),
  };
}

function resolveIssueTriageOptions(
  config: AppConfig,
  llmClient: ChatCompletionClient,
  model: ModelSpec,
  triggerName?: string,
): IssueTriageRuntimeOptions | undefined {
  const anyTriageEnabled = Object.values(config.workspaces.instances).some(
    (instance) => instance.triage?.enabled === true,
  );
  if (!anyTriageEnabled) {
    return undefined;
  }

  const giteaTrigger = config.triggers.find(
    (t) =>
      (t.kind === "gitea" || t.kind === "forgejo") &&
      (triggerName === undefined || t.name === triggerName),
  );
  if (!giteaTrigger) {
    return undefined;
  }

  const triggerConfig = giteaTrigger as Record<string, unknown>;
  const baseUrl =
    (triggerConfig.base_url as string | undefined) ?? config.server.base_url;
  const token = resolveSecretField(triggerConfig, "token", "token_env");

  if (!baseUrl) {
    return undefined;
  }

  const workspacePolicies: Record<string, WorkspaceIssueTriagePolicy> = {};
  for (const [workspaceId, instance] of Object.entries(
    config.workspaces.instances,
  )) {
    const triageConfig = instance.triage;
    if (triageConfig?.enabled !== true) {
      continue;
    }

    workspacePolicies[workspaceId] = {
      ...(triageConfig.events ? { events: triageConfig.events } : {}),
      ...(triageConfig.actions ? { actions: triageConfig.actions } : {}),
      ...(triageConfig.categories_close
        ? { categoriesClose: triageConfig.categories_close }
        : {}),
      ...(triageConfig.dry_run !== undefined
        ? { dryRun: triageConfig.dry_run }
        : {}),
      ...(triageConfig.custom_prompt
        ? { customPrompt: triageConfig.custom_prompt }
        : {}),
    };
  }

  const giteaClient = new GiteaApiClient({
    baseUrl,
    ...(token ? { token } : {}),
  });

  return {
    llm: llmClient,
    model,
    giteaClient,
    workspacePolicies,
  };
}

/**
 * Automatic-commit pipeline (design §7): one persistent store following the
 * queue backend, the receive-path runtime, and the single debounced
 * scheduler loop. The scheduler starts on construction like the queue
 * worker; its leases, reservations, and outbox claims expire, so process
 * kill is a safe stop and restart resumes without member loss.
 */
async function createAutoCommitPipeline(deps: {
  readonly config: AppConfig;
  readonly baseDir: string;
  readonly orchestrationOptions: ServerReviewOrchestrationOptions;
  readonly reviewStore?: StoreDb;
  readonly dag?: Omit<Parameters<typeof createAutoCommitDag>[0], "store" | "config">;
  readonly appTokenServices?: ReadonlyMap<string, GithubAppTokenService>;
  readonly workspaceRuntime: WorkspaceRuntime;
  /** P4 generation source: policies, adapters, and profiles read the CURRENT generation. */
  readonly runtimeConfig: RuntimeConfigManager;
  readonly appTokenServicesFor?: (
    generation: RuntimeConfigGeneration,
  ) => Promise<ReadonlyMap<string, GithubAppTokenService>>;
}): Promise<{
  readonly runtime: AutoCommitRuntime;
  readonly scheduler: AutoCommitScheduler;
  readonly store: AutoCommitStore;
  readonly dag?: ReturnType<typeof createAutoCommitDag>;
  readonly close: () => Promise<void>;
}> {
  const { config, orchestrationOptions, workspaceRuntime, runtimeConfig } =
    deps;
  const store = await createAutoCommitStoreFromConfig(config);
  const dag = deps.dag && createAutoCommitDag({ ...deps.dag, store, config: runtimeConfig });
  if (config.queue.kind === "memory" || config.queue.kind === "rabbitmq") {
    console.warn(
      JSON.stringify({
        level: "warn",
        msg: "auto-commit store is in-memory: a 202 receipt only proves this process accepted the event; receipts do not survive restart",
        queueBackend: config.queue.kind,
      }),
    );
  }

  const getPolicyLayers = (workspaceId: string) => {
    const generationConfig = runtimeConfig.current().config;
    return {
      global: generationConfig.review.auto_commit,
      defaults: generationConfig.workspaces.defaults.review?.auto_commit,
      instance:
        generationConfig.workspaces.instances[workspaceId]?.review?.auto_commit,
    };
  };

  const schedulerHolder: { scheduler?: AutoCommitScheduler } = {};
  const runtime = new AutoCommitRuntime({
    store,
    getPolicyLayers,
    // H08: every receipt seals the admission generation's snapshot id.
    getConfigSnapshotId: () => runtimeConfig.current().snapshotId,
    withAdmissionPin: (id, accept) =>
      runtimeConfig.withAdmissionPin(id, accept),
    onAccepted: () =>
      runtimeConfig.withoutGeneration(() => schedulerHolder.scheduler?.kick()),
  });

  // Adapter caches are generation-scoped: a published revision must not
  // reuse an adapter bound to the previous config's trigger credentials.
  const adapterCaches = new WeakMap<
    RuntimeConfigGeneration,
    Map<string, GitVcsAdapter | P4VcsAdapter | SvnVcsAdapter>
  >();
  const getAdapterCacheFor = (
    generation: RuntimeConfigGeneration,
  ): Map<string, GitVcsAdapter | P4VcsAdapter | SvnVcsAdapter> => {
    let cache = adapterCaches.get(generation);
    if (cache === undefined) {
      cache = new Map<string, GitVcsAdapter | P4VcsAdapter | SvnVcsAdapter>();
      adapterCaches.set(generation, cache);
    }
    return cache;
  };

  const getAdapter = async (
    stream: StreamKeyInput,
    configSnapshotId?: string | null,
  ) => {
    const generation = await runtimeConfig.resolveGeneration(
      configSnapshotId ?? null,
    );
    const generationConfig = generation.config;
    const generationWorkspaceRuntime = generation.workspaceRuntime;
    const trigger = generationConfig.triggers.find(
      (entry) => entry.name === stream.triggerName,
    );
    if (!trigger) {
      return undefined;
    }
    const adapterCache = getAdapterCacheFor(generation);
    // The namespace prefixes provider identity; the remainder is the
    // original-case repo/depot reference the adapter needs for remote URLs.
    const repoRef = stream.sourceNamespace.slice(
      stream.sourceNamespace.indexOf(":") + 1,
    );
    // The cache key must include the workspace: two workspaces watching the
    // same trigger+repo each get their own adapter bound to their own clone
    // directory �?sharing one adapter would clone workspace B's events into
    // workspace A's directory. The snapshot id joins the key so a new
    // generation never reuses an adapter bound to the previous config.
    const cacheKey = `${stream.workspaceId} ${stream.triggerName} ${repoRef} ${generation.snapshotId ?? ""}`;
    let adapter = adapterCache.get(cacheKey);
    if (!adapter) {
      // The metadata adapter must clone into the per-workspace source root �?      // the same layout buildSourceRootResolver produces �?never baseDir
      // (process cwd): inside the runtime image cwd is the read-only /app,
      // so a clone attempt there fails with EACCES and poisons the receipt
      // with a terminal metadata error. The adapter is long-lived, so it
      // re-fetches on every sync (alwaysFetch) and resolves GitHub App
      // installation tokens lazily per sync (tokenProvider) �?a cached static
      // token expires after an hour and would break every later expansion.
      // Metadata queries precede admission and have no branch/template
      // context. Keep caches independent of event-dependent work_path.
      const metadataDir =
        generationConfig.workspaces.instances[stream.workspaceId]?.match ===
        undefined
          ? generationWorkspaceRuntime.layoutForEvent({
              triggerName: stream.triggerName,
              workspaceId: stream.workspaceId,
              repoRef,
            }).sourceRoot
          : resolve(
              generationWorkspaceRuntime.workspacesRoot,
              ".metadata",
              hashStructured([
                stream.triggerName,
                stream.workspaceId,
                stream.vcs,
                repoRef,
              ]),
            );
      adapter = createVcsAdapterFromConfig(
        generationConfig,
        metadataDir,
        stream.triggerName,
        repoRef || undefined,
        {
          alwaysFetch: true,
          tokenProvider: async () => {
            const tokenServices = await (deps.appTokenServicesFor?.(
              generation,
            ) ?? Promise.resolve(deps.appTokenServices));
            return resolveGithubAppInstallationToken(
              generationConfig,
              tokenServices,
              stream.triggerName,
              repoRef || undefined,
            );
          },
        },
      );
      adapterCache.set(cacheKey, adapter);
    }
    return typeof adapter.listCommitMetadataPage === "function"
      ? (adapter as VcsAdapter & {
          listCommitMetadataPage: NonNullable<
            VcsAdapter["listCommitMetadataPage"]
          >;
        })
      : undefined;
  };

  // Stage C resolver (architecture §3.10): converts durable p4/svn routing receipts
  // into formal receipts during the scheduler tick. Adapter lookups are
  // cached per trigger �?the p4/svn metadata queries hit the server
  // directly, no per-scope adapter instances needed.
  const routingAdapterCache = new Map<
    string,
    GitVcsAdapter | P4VcsAdapter | SvnVcsAdapter
  >();
  const routingResolver = new RoutingReceiptResolver({
    runtimeConfig,
    store,
    config,
    runtime,
    workspaceRuntime,
    adapterFor: (triggerName, provider) => {
      if (provider !== "p4" && provider !== "svn") {
        return undefined;
      }
      const generation = runtimeConfig.current();
      let adapter = routingAdapterCache.get(
        `${generation.snapshotId ?? ""} ${triggerName}`,
      );
      if (!adapter) {
        const metadataDir = resolve(
          generation.workspaceRuntime.workspacesRoot,
          ".metadata",
          hashStructured(["routing", triggerName, provider]),
        );
        adapter = createVcsAdapterFromConfig(
          generation.config,
          metadataDir,
          triggerName,
          undefined,
          {},
        );
        routingAdapterCache.set(
          `${generation.snapshotId ?? ""} ${triggerName}`,
          adapter,
        );
      }
      return adapter;
    },
    profileFor: (triggerName, provider) => {
      const generation = runtimeConfig.current();
      if (provider === "p4") {
        const profile = resolveP4TriggerConfigs(
          generation.config,
          triggerName,
          generation.workspaceRuntime,
        )[0];
        return profile
          ? {
              workspaceId: profile.workspaceId,
              ...(profile.streams ? { scopes: profile.streams } : {}),
              ...(profile.depot ? { depotPath: profile.depot } : {}),
            }
          : undefined;
      }
      if (provider === "svn") {
        const profile = resolveSvnTriggerConfigs(
          generation.config,
          triggerName,
          generation.workspaceRuntime,
        )[0];
        return profile
          ? {
              workspaceId: profile.workspaceId,
              repositoryUrl: profile.repositoryUrl,
              ...(profile.projectRoots
                ? { projectRoots: profile.projectRoots }
                : {}),
            }
          : undefined;
      }
      return undefined;
    },
  });

  const executeBatch = createAutoCommitBatchExecutor({
    ...(configSecretSealing ? { sealing: configSecretSealing } : {}),
    store,
    orchestrationOptions,
    ...(dag ? { prepareDag: dag.prepare } : {}),
    persistResult: async (runId, result) => {
      const reviewStore = deps.reviewStore;
      if (!reviewStore) return;
      // One atomic dedup + write includes usage and rollup rows. A
      // recovered completed checkpoint can safely retry this accounting.
      await persistReviewRunToStore(
        reviewStore,
        runId,
        result.reviewEvent,
        result.reviewRun,
        result.durationMs,
        result.startedAt,
        { strict: true, idempotent: true },
      );
    },
  });
  const scheduler = new AutoCommitScheduler({
    store,
    getPolicy: (workspaceId) => runtime.policyFor(workspaceId),
    getAdapter,
    routingResolver,
    executeBatch,
    executionConcurrency: orchestrationOptions.executionConcurrency,
    // Terminal rejections (e.g. review.max_patch_bytes exceeded after the
    // automatic recovery) persist a failed run row so Recent Runs shows the
    // reason; the admin retry endpoint deletes the marker on re-arm.
    onBatchTerminal: async (context, error) => {
      await persistRejectedAutoCommitRun(
        deps.reviewStore,
        context.batch.runId,
        reviewEventForBatch(context),
        context.batch.attempt,
        error,
      );
    },
    // Queue-timeout guard outcome mirror: the scheduler's recovery/dispatch
    // guards terminally skip over-aged batches; their run rows flip to
    // `timeout` so Recent Runs and `aicr running` reflect reality.
    onBatchTimedOut: async (_batchId, runId) => {
      if (deps.reviewStore) {
        await updateRunStatus(deps.reviewStore, runId, "timeout", {
          error: "queued_timeout",
          onlyIfActive: true,
        }).catch(() => undefined);
      }
    },
    onBatchCancelled: async (_batchId, runId) => {
      if (deps.reviewStore) {
        const { cancelActiveReviewRun } = await import("@aicr/store");
        await cancelActiveReviewRun(deps.reviewStore, runId);
      }
    },
    // H17: concurrency re-reads at the claim boundary from the current
    // generation; lowering the limit never cancels running batches.
    globalConcurrency: () =>
      runtimeConfig.withoutGeneration(
        () => runtimeConfig.current().config.queue.workers?.concurrency ?? 4,
      ),
    perWorkspaceConcurrency: () =>
      runtimeConfig.withoutGeneration(
        () =>
          runtimeConfig.current().config.queue.workers
            ?.per_workspace_concurrency ?? 1,
      ),
  });
  schedulerHolder.scheduler = scheduler;
  // Boot-time queue-timeout pass BEFORE the scheduler starts: reclaiming the
  // previous process's batches and re-arming dead batches is by design, but a
  // long downtime must not replay ancient reviews. Terminal-skip queued
  // batches past each workspace's queued_timeout bound first, so the first
  // dispatch tick can only pick up work inside the bound.
  try {
    const workspaceIds = Object.keys(
      config.workspaces?.instances ?? {},
    ) as readonly string[];
    const scopes: (string | undefined)[] =
      workspaceIds.length > 0 ? [...workspaceIds] : [undefined];
    let skipped = 0;
    for (const workspaceId of scopes) {
      const timeoutMs =
        workspaceId === undefined
          ? resolveAutoCommitPolicy(
              (
                config as unknown as {
                  review?: {
                    auto_commit?: Parameters<typeof resolveAutoCommitPolicy>[0];
                  };
                }
              ).review?.auto_commit,
              (
                config as unknown as {
                  workspaces?: {
                    defaults?: {
                      review?: {
                        auto_commit?: Parameters<
                          typeof resolveAutoCommitPolicy
                        >[0];
                      };
                    };
                  };
                }
              ).workspaces?.defaults?.review?.auto_commit,
              undefined,
            ).queuedTimeoutMs
          : runtime.policyFor(workspaceId).queuedTimeoutMs;
      if (timeoutMs === null) continue;
      const stale = await store.timeoutStaleBatches(
        Date.now() - timeoutMs,
        workspaceId,
      );
      skipped += stale.length;
      if (deps.reviewStore) {
        for (const batch of stale) {
          await updateRunStatus(deps.reviewStore, batch.runId, "timeout", {
            error: "queued_timeout",
            onlyIfActive: true,
          }).catch(() => undefined);
        }
      }
    }
    if (skipped > 0) {
      console.warn(
        JSON.stringify({
          level: "warn",
          msg: "auto-commit boot sweep skipped stale queued batches (queued_timeout)",
          batches: skipped,
        }),
      );
    }
  } catch (error) {
    console.warn(
      JSON.stringify({
        level: "warn",
        msg: "auto-commit boot sweep failed; periodic sweep will retry",
        error: error instanceof Error ? error.message : String(error),
      }),
    );
  }
  scheduler.start();
  return {
    ...(dag ? { dag } : {}),
    runtime,
    scheduler,
    store,
    close: async () => {
      await scheduler.stopAndDrain();
      store.close?.();
    },
  };
}

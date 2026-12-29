import { statfs } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { dirname, join } from "node:path";

import { createAdminControlPlaneHandler, createAdminSessionManager, DASHBOARD_ASSETS } from "@aicr/dashboard";
import { makeSourceRef, reconcileTemporaryScopes, sweepTemporaryKnowledge } from "@aicr/knowledge";
import { createLocalAuthBundle, type LocalAuthConfig } from "@aicr/plugin-auth-local";
import { createBillionContextRecallTools, prepareBillionContextCandidate, supportsBillionContextIsolation } from "@aicr/plugin-context-billion-context";
import { createPiAgentEngine } from "@aicr/plugin-engine-pi";
import { createHost, type PluginHost } from "@aicr/plugin-host";
import { createCodeGraphPlugin } from "@aicr/plugin-knowledge-codegraph";
import { createLlmWikiBundle } from "@aicr/plugin-knowledge-llm-wiki";
import { resolveBuiltinSpecialistRoles, TARGETED_SUBAGENT_ROLES, createDagPlanner, createRootCauseJoiner, readBuiltinSpecialistPrompt } from "@aicr/plugin-policy-specialists";
import {
  createSdkError,
  digestStructured,
  ErrorCode,
  Port,
  type AttemptId,
  type BodyRef,
  type Call,
  type GenerationId,
  type InstanceId,
  type PermissionHandle,
  type Receipt,
  type WorkspaceId,
  type WorkspaceUid,
} from "@aicr/plugin-sdk";
import { type KnowledgeComparisonDashboardView, type SkillRoutingDashboardView } from "@aicr/plugin-sdk/browser";
import { ContextBackend, DEFAULT_CONTEXT_EXECUTION_CONFIG } from "@aicr/plugin-sdk/context";
import { HttpRequestBody } from "@aicr/plugin-sdk/contracts/ingress";
import { DEFAULT_SKILL_ROUTE_CONFIG, type SkillSummaryRetention } from "@aicr/plugin-sdk/skills";
import { createFilesystemBlobStore } from "@aicr/plugin-storage-filesystem";
import { createPostgresStorageBundle } from "@aicr/plugin-storage-postgres";
import { createSqliteStorageBundle } from "@aicr/plugin-storage-sqlite";
import { createObservabilityBundle } from "@aicr/plugin-telemetry-observability";
import { createPinnedFileTools } from "@aicr/plugin-tools-files";
import { addReadOnlyMcpTools, addSearchTools, createControlledWebSearchTool, createOfficialMcpBackend, createPiWebSearchBackend, createPinnedCodeSearchTool } from "@aicr/plugin-tools-search-and-mcp";
import {
  checkSampleRatioMismatch,
  computeWeightedMissSelectionEstimate,
  AgentResourceManager,
  coverageNotice,
  createMachineApiHandler,
  REVIEW_DETAIL_COLLECTIONS,
  RESULT_OPERATIONS, DELIVERY_OPERATIONS,
  ReviewPipeline,
  WorkspaceSkillSummaryManager,
  type ReviewRunRecord,
} from "@aicr/review";
import {
  BackgroundBudgetLedger,
  assertStorageEligibleForPrivateContent,
  DEFAULT_DEPLOYMENT_MODEL_SLOTS,
  DEFAULT_REVIEW_WORKERS,
  DEFAULT_WORKSPACE_MODEL_SLOTS,
  ModelCapacityLedger,
  createLiveDetailsHandler,
  createRuntimeConfig,
  createQueueWorker,
  loadPluginPlatformConfig,
  LoopGuardLedger,
  PluginDataManager,
  readConfigSecret,
  resolveBackgroundBudgetPolicy,
  resolveWorkspacePlatformConfig,
  TimelineStore,
  type ApprovedDestination,
  type EffectiveWorkspacePlatformConfig,
  type PluginPlatformConfig,
} from "@aicr/runtime";

import { createHealthHandler } from "../health/health-handler.js";
import {
  createPluginHttpRouter,
  type MountedRouteSummary,
  type PluginHttpRouter,
} from "../http/plugin-http-router.js";
import { configureBackgroundReplies } from "../workers/background-replies.js";
import { createBackgroundWorker, type BackgroundWorkerHandle } from "../workers/background-worker.js";
import { cleanupBackgroundRetries } from "@aicr/runtime";
import { sweepTrials, type EvaluationSample } from "../workers/chain-evaluation.js";
import { createBudgetedBackgroundModel } from "../workers/budgeted-model.js";
import { configureIssueDiagnosis, ISSUE_DIAGNOSIS } from "../workers/issue-diagnosis.js";
import { configureKnowledgeAudit, type AuditRepository } from "../workers/knowledge-audit.js";
import { configureKnowledgeRecovery } from "../workers/knowledge-recovery.js";
import { configureKnowledgeMaintenance } from "../workers/knowledge-maintenance.js";
import { configureKnowledgeRead } from "../workers/knowledge-read.js";
import { configureReviewFeedback } from "../workers/review-feedback.js";
import { configureReviewEvaluation } from "../workers/review-evaluation.js";
import { configureSkillDrafts } from "../workers/skill-drafts.js";
import { configureSkillSummaryRefresh } from "../workers/skill-summary-refresh.js";
import { appVersion, configureDiagnostics } from "./diagnostics.js";
import { configureModelObservations } from "./model-observations.js";
import { createOperations } from "./operations.js";
import { createAdminObservabilityService } from "./admin-observability.js";
import { configureOutputChannels } from "./output-channels.js";
import { scoreWithHostedPlugins } from "./hosted-knowledge-scorer.js";
import { registeredModelProtocols } from "@aicr/plugin-model-providers";
import { resolveModelCapabilities } from "./model-capabilities.js";
import { configureModelBindings, type ModelEndpointOptions } from "./model-bindings.js";
import { configureRevisionSources } from "./revision-sources.js";
import { workspaceStorage } from "./workspace-storage.js";
import { workspaceUsage } from "./workspace-usage.js";
import { outsideP4View, pollActivations, pollP4, recoveredP4Run } from "./p4-polling.js";
import { configureRepositorySearch } from "./repository-search.js";
import { configureReviewToolHooks } from "./review-tool-hooks.js";
import { configureResultHooks, HOOK_ATTEMPTS } from "./result-delivery-hooks.js";
import { configureHookPerformance } from "./hook-performance.js";
import { configureDiagramView } from "./diagram-view.js";
import { purgeDeliveryDetails } from "./delivery-retention.js";
import { configureHookTrials, HOOK_TRIAL_DETAILS } from "./hook-trials.js";
import { configuredReviewOperators, createReviewOperatorConfirmation } from "./review-operator.js";
import { mountConfiguredPlugins } from "./configured-plugins.js";
import { loadTrustedDeploymentPlugins } from "./plugin-artifacts.js";
import { mountDatasetBlobs } from "./plugin-dataset-blobs.js";
import { createPluginInventory } from "./builtin-plugins.js";
import { createPluginInstallations } from "./plugin-installations.js";
import { listenHttp } from "./listen-http.js";

/**
 * Unified Thin Plugin Platform Server Bootstrap.
 *
 * Zero hardcoded platform webhook/IM/tool URLs: every external platform HTTP route is
 * declared by its own plugin via `Port.Trigger.routes()` and mounted dynamically through
 * `PluginHost` + `PluginHttpRouter`. Never loads the offline `@aicr/runtime/migration` importer.
 */

export interface PluginPlatformServerOptions {
  readonly dataDir: string;
  /** PostgreSQL replicas in one deployment share this namespace. */
  readonly postgresNamespace?: string;
  readonly configPath?: string;
  readonly platformConfig?: PluginPlatformConfig;
  readonly repositories?: Readonly<Record<string, string>>;
  readonly auth: LocalAuthConfig;
  readonly modelEndpoint?: ModelEndpointOptions;
  readonly outputDestination?: ApprovedDestination;
  readonly retentionMs?: number;
  readonly backgroundSweepIntervalMs?: number;
  readonly host?: string;
  readonly port?: number;
  readonly now?: () => number;
}

export interface PluginPlatformServerHandle {
  readonly server: Server;
  readonly url: string;
  readonly port: number;
  readonly dbPath: string;
  readonly schemaVersion: "platform-v1";
  readonly platformConfig?: PluginPlatformConfig | undefined;
  resolveWorkspaceConfig(workspaceId: string): EffectiveWorkspacePlatformConfig | undefined;
  readonly pluginHost: PluginHost;
  readonly pluginRouter: PluginHttpRouter;
  readonly backgroundWorker: BackgroundWorkerHandle;
  readonly rawBodyStore: ReadonlyMap<string, unknown>;
  syncPluginRoutes(): Promise<readonly MountedRouteSummary[]>;
  readonly pipeline: ReviewPipeline;
  readonly timelineStore: TimelineStore;
  readonly pluginDataManager: PluginDataManager;
  readonly wiki: ReturnType<typeof createLlmWikiBundle>;
  readonly codegraph: ReturnType<typeof createCodeGraphPlugin>;
  readonly observability: ReturnType<typeof createObservabilityBundle>;
  readonly auth: ReturnType<typeof createLocalAuthBundle>;
  readonly storage: ReturnType<typeof createSqliteStorageBundle> | ReturnType<typeof createPostgresStorageBundle>;
  readonly blobStore: ReturnType<typeof createFilesystemBlobStore>;
  beginDrain(): Promise<void>;
  stop(): Promise<void>;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(body));
}

export async function createPluginPlatformServer(
  options: PluginPlatformServerOptions,
): Promise<PluginPlatformServerHandle> {
  const now = options.now ?? Date.now;
  let draining = false;
  let loadedConfig =
    options.platformConfig ??
    (options.configPath ? await loadPluginPlatformConfig(options.configPath) : undefined);
  let configuredAt = pollActivations(loadedConfig, now());
  function activateConfig(next: PluginPlatformConfig) {
    configuredAt = pollActivations(next, now(), configuredAt);
    loadedConfig = next;
  }
  const configDir = options.configPath ? dirname(options.configPath) : process.cwd();
  const reviewOperators = [...options.auth.users, ...configuredReviewOperators(loadedConfig)];
  if (new Set(reviewOperators.map(({ username }) => username)).size !== reviewOperators.length) {
    throw createSdkError(ErrorCode.Conflict, "errors.skill_operator_name_duplicate");
  }
  const resolveWorkspaceConfig = (workspaceId: string): EffectiveWorkspacePlatformConfig | undefined =>
    loadedConfig ? resolveWorkspacePlatformConfig(loadedConfig, workspaceId) : undefined;
  const workspaces = Object.keys(loadedConfig?.plugin_platform.workspaces ?? {});
  if (workspaces.length === 0 || !loadedConfig?.plugin_platform.defaults.model_chains) workspaces.push("default");
  for (const workspace of new Set(workspaces)) {
    const policy = resolveWorkspaceConfig(workspace)?.skills.optimization;
    if (policy?.analyze && (policy.draft_missing || policy.propose) && !policy.model_chain) {
      throw createSdkError(ErrorCode.InvalidContract, "errors.skill_draft_model_required", { args: { workspace } });
    }
  }
  const telemetryConfig = loadedConfig?.plugin_platform.telemetry;
  const telemetryToken = telemetryConfig?.token_env ? readConfigSecret(loadedConfig, telemetryConfig.token_env)?.trim() : undefined;
  if (telemetryConfig?.token_env && !telemetryToken) throw createSdkError(ErrorCode.Denied, "errors.otlp_credential_missing");
  const observability = createObservabilityBundle({
    ...(telemetryConfig ? { otlpEndpointUrl: telemetryConfig.otlp_traces_endpoint } : {}),
    ...(telemetryToken ? { otlpHeaders: { authorization: `Bearer ${telemetryToken}` } } : {}),
  });
  const reviewRetentionDays = (workspaceId: string) => options.retentionMs !== undefined
    ? options.retentionMs / 86_400_000
    : resolveWorkspaceConfig(workspaceId)?.retention.execution_details_days ?? 7;
  const enabledRoles = (workspaceId: string) => {
    const config = resolveWorkspaceConfig(workspaceId)?.specialists;
    const roles = resolveBuiltinSpecialistRoles(config?.enabled_roles ?? [], config?.role_overrides);
    return { roles, maxParallel: config?.max_parallel ?? 8, maxPerReview: config?.max_per_review ?? 6, chainModels: config?.chain_models ?? {} };
  };
  const contextBackend = (workspaceId: string) => {
    const binding = resolveWorkspaceConfig(workspaceId)?.engine.session_context_plugin ?? ContextBackend.Pi;
    if (binding !== ContextBackend.Pi && binding !== ContextBackend.BillionContext) {
      throw createSdkError(ErrorCode.InvalidContract, "errors.context_backend_not_configured", { args: { workspaceId, binding } });
    }
    if (binding === ContextBackend.BillionContext && !supportsBillionContextIsolation()) {
      throw createSdkError(ErrorCode.Denied, "errors.billion_context_isolation_unavailable", { args: { workspaceId } });
    }
    return binding;
  };
  for (const workspaceId of workspaces) {
    enabledRoles(workspaceId);
    contextBackend(workspaceId);
  }
  const dbPath = join(options.dataDir, "platform.sqlite");
  const storageConfig = loadedConfig?.plugin_platform.storage;
  let storage: PluginPlatformServerHandle["storage"];
  if (storageConfig?.backend === "postgres") {
    const connectionString = process.env[storageConfig.connection_env];
    if (!connectionString?.trim()) throw new Error(`Missing PostgreSQL connection variable ${storageConfig.connection_env}`);
    const postgres = createPostgresStorageBundle({ connectionString, ...(options.now ? { now: options.now } : {}),
      ...(options.postgresNamespace ? { namespace: options.postgresNamespace } : {}) });
    try {
      await postgres.ensureSchema();
      storage = postgres;
    } catch (error) {
      await postgres.close();
      throw error;
    }
  } else {
    storage = createSqliteStorageBundle({ dbPath, ...(options.now ? { now: options.now } : {}) });
  }
  const blobStore = createFilesystemBlobStore({
    rootDir: join(options.dataDir, "blobs"),
    now,
  });
  const skillSummaries = new WorkspaceSkillSummaryManager(storage.stateStore, {
    blobs: blobStore.blobStore, purgeBackend: blobStore.purgeAdapter,
  }, now);
  const auth = createLocalAuthBundle({ ...options.auth, users: reviewOperators, now });
  const confirmReviewOperator = createReviewOperatorConfirmation(auth, now);
  const pluginHost = createHost({ now, assertHookInstallation: (id, call) => installations.requireActive(id, call) });
  const rawBodyStore = new Map<string, { readonly bytes: Buffer; readonly ref: BodyRef; readonly call: Call }>();
  pluginHost.registerHostBinding({ workspaceId: "*", port: Port.RequestBodyReader, binding: HttpRequestBody.Binding, version: 1,
    impl: {
      async read(ref, call) {
        const stored = rawBodyStore.get(ref.id);
        if (!stored || stored.ref.digest !== ref.digest || stored.call.operationId !== call.operationId ||
            stored.call.scope.workspaceId !== call.scope.workspaceId || stored.call.scope.instanceId !== call.scope.instanceId ||
            stored.call.scope.generation !== call.scope.generation || stored.call.signal.aborted || call.signal.aborted) {
          throw createSdkError(ErrorCode.Denied, "errors.request_body_scope_mismatch");
        }
        return { base64: stored.bytes.toString("base64") };
      },
    },
  });

  const activator: { prepare?: (next: PluginPlatformConfig) => Promise<() => void> } = {};
  function validateSlots(models: ReturnType<typeof configureModelBindings>, config: EffectiveWorkspacePlatformConfig) {
    const aliases = Object.values(config.resolvedChains).flatMap((chain) => chain.candidates.map(({ binding }) => binding));
    models.pin(config.workspaceId, [...new Set(aliases)]);
  }
  const runtime = loadedConfig ? createRuntimeConfig({
    baseline: loadedConfig, store: storage.configStore, modelProtocols: registeredModelProtocols, capabilities: resolveModelCapabilities,
    ...(options.configPath ? { readBaseline: () => loadPluginPlatformConfig(options.configPath!) } : {}),
    validateModels(next, affected) {
      const models = configureModelBindings(next, options.modelEndpoint);
      for (const id of affected) validateSlots(models, resolveWorkspacePlatformConfig(next, id));
    },
    async prepare(next) {
      if (activator.prepare) return activator.prepare(next);
      return () => activateConfig(next);
    },
    async inFlight(affected, call) {
      let count = 0;
      let cursor: string | undefined;
      do {
        const page = await storage.stateStore.scan<ReviewRunRecord>({ collection: "review_run", limit: 256, ...(cursor ? { cursor } : {}) }, call);
        count += page.items.filter(({ value }) => affected.includes(value.workspaceUid) &&
          (value.status === "running" || value.status === "queued")).length;
        cursor = page.next;
      } while (cursor);
      return count;
    },
  }) : undefined;
  const refreshConfig = async () => {
    const call = makeSystemCall();
    if (runtime) return runtime.refresh(call);
    // Never run a managed deployment without its file baseline and authorization data.
    const head = await storage.configStore.head(call);
    if (head && (await storage.configStore.get(head, call))?.managed) {
      throw createSdkError(ErrorCode.Denied, "errors.config_baseline_required");
    }
  };
  await refreshConfig().catch(async (error: unknown) => {
    await Promise.all([storage.close(), observability.shutdown()]);
    throw error;
  });

  const makeSources = (config: PluginPlatformConfig | undefined) => configureRevisionSources({
    ...(config ? { config } : {}), configDir, dataDir: options.dataDir,
    ...(options.repositories ? { repositories: options.repositories } : {}),
    now,
  });

  let sources = makeSources(loadedConfig);
  const vcs: typeof sources = {
    submittedChanges: (...args) => sources.submittedChanges(...args),
    bindingDigest: (...args) => sources.bindingDigest(...args),
    readBody: (...args) => sources.readBody(...args),
    gitRoot: (...args) => sources.gitRoot(...args),
    toolsFor: (...args) => sources.toolsFor(...args),
    source: {
      resolve: (...args) => sources.source.resolve(...args),
      listChanges: (...args) => sources.source.listChanges(...args),
      diff: (...args) => sources.source.diff(...args),
      diffStream: (...args) => sources.source.diffStream!(...args),
      listTree: (...args) => sources.source.listTree(...args),
      statMany: (...args) => sources.source.statMany(...args),
      readMany: (...args) => sources.source.readMany(...args),
      readRange: (...args) => sources.source.readRange(...args),
      fileStream: (...args) => sources.source.fileStream!(...args),
      materialize: (...args) => sources.source.materialize(...args),
      release: (...args) => sources.source.release(...args),
      changeStatus: (...args) => sources.source.changeStatus!(...args),
    },
  };
  let modelBindings = configureModelBindings(loadedConfig, options.modelEndpoint);
  const modelPrice: typeof modelBindings.modelPrice = (...args) => modelBindings.modelPrice(...args);
  const diagnosisPolicy = loadedConfig?.plugin_platform.host.issue_diagnosis;
  const diagnostics = configureDiagnostics({ stateStore: storage.stateStore, now, policy: diagnosisPolicy });
  const observations = configureModelObservations({ store: storage.stateStore, now,
    async onFailure(row, call) {
      // Keep usage and failures visible without recursively diagnosing the diagnostic worker.
      if (row.dimension === ISSUE_DIAGNOSIS) return;
      await diagnostics.recordIssue({ workspaceUid: row.workspaceUid, eventId: row.physicalCallId,
        category: "model", stage: row.role, reasonCode: row.error ?? "model_failed", at: row.startedAt,
        model: row.executedModel, ...(row.runId ? { runId: row.runId } : {}) }, call);
    },
  });
  const modelProvider: typeof modelBindings.modelProvider = {
    capabilities: (...args) => modelBindings.modelProvider.capabilities(...args),
    validate: (...args) => modelBindings.modelProvider.validate(...args),
    complete: (request, call) => observations.complete(modelBindings.modelProvider,
      modelPrice(call.scope.workspaceUid ?? call.scope.workspaceId, request.modelRef), request, call),
    stream: (...args) => modelBindings.modelProvider.stream(...args),
    classifyError: (...args) => modelBindings.modelProvider.classifyError(...args),
    normalizeUsage: (...args) => modelBindings.modelProvider.normalizeUsage(...args),
  };

  const wiki = createLlmWikiBundle({ stateStore: storage.stateStore, now });
  const codegraph = createCodeGraphPlugin({ rootDir: join(options.dataDir, "codegraph"), now });
  const knowledgeRead = configureKnowledgeRead({
    resolveConfig: resolveWorkspaceConfig, bindingDigest: vcs.bindingDigest,
    isAuthorized: (workspace) => pluginHost.isAuthorized(workspace),
    authorizationGeneration: () => pluginHost.getActiveGeneration() ?? "builtin",
    stateStore: storage.stateStore, queue: storage.queue, wiki, graph: codegraph, source: vcs.source,
    telemetry: observability.telemetry, now,
  });

  const timelineStore = new TimelineStore({
    stateStore: storage.stateStore,
    blobStore: blobStore.blobStore,
    now,
    retentionDays: reviewRetentionDays,
    compactFinished: (workspace) => resolveWorkspaceConfig(workspace)?.retention.compact_finished === true,
    detailCollections: [...REVIEW_DETAIL_COLLECTIONS, HOOK_ATTEMPTS, "review_hook_open", HOOK_TRIAL_DETAILS, "review_diagram_feedback"],
    onPurgeRun: (meta, condition, call) => purgeDeliveryDetails(storage.stateStore, meta, condition, call),
    onSetRunScopeExpiry: (scope, exp) => blobStore.keyService.shortenScopeExpiry(scope, exp),
    onDestroyRunScope: (scope) => blobStore.keyService.revokeAndDestroyScopeKey(scope),
    authorizeContentScope: (scope, call) => skillRefresh.selection.assertAccess(scope, call),
  });

  const budgetLedger = new BackgroundBudgetLedger(storage.stateStore, now);
  const modelCapacity = new ModelCapacityLedger(storage.stateStore, loadedConfig?.plugin_platform.model_slots ?? DEFAULT_DEPLOYMENT_MODEL_SLOTS, now);
  function repositoriesFor(config: PluginPlatformConfig | undefined) {
    const auditRepositories: AuditRepository[] = [];
    for (const [workspace, binding] of Object.entries(config?.plugin_platform.workspaces ?? {})) {
    for (const [kind, repositories] of [
      ["git", binding.git_repositories], ["svn", binding.svn_repositories], ["p4", binding.p4_repositories],
    ] as const) {
      for (const repo of Object.keys(repositories ?? {})) auditRepositories.push({ workspaceUid: workspace as WorkspaceUid, repo, kind });
    }
  }
    return auditRepositories;
  }
  const auditRepositories = repositoriesFor(loadedConfig);
  const backgroundReplies = configureBackgroundReplies({
    store: storage.stateStore, blobs: blobStore.blobStore, now,
    destroyScope: (scope) => blobStore.keyService.revokeAndDestroyScopeKey(scope),
  });
  const knowledgeAudit = configureKnowledgeAudit({
    refreshConfig, backgroundReplies,
    modelRevision: (workspace) => modelBindings.pin(workspace, []),
    assertBindingRevision: (workspace, revision) => modelBindings.assertRevision(workspace, revision),
    repositories: auditRepositories, resolveConfig: resolveWorkspaceConfig, stateStore: storage.stateStore, queue: storage.queue,
    isAuthorized: (workspace) => pluginHost.isAuthorized(workspace),
    source: vcs.source, bindingDigest: vcs.bindingDigest, readBody: vcs.readBody, wiki, budgetLedger, modelProvider, modelCapacity, modelPrice, now,
  });
  const resourceManager = new AgentResourceManager({ stateStore: storage.stateStore, blobStore: blobStore.blobStore, now });
  const skillSummaryRetentionBackend: SkillSummaryRetention = {
    async purge(target, _cursor, call) {
      await blobStore.purgeAdapter.deleteScope({ scope: target.scope });
      return {
        id: `purge-${target.skillId}-${target.revocationSeq}`,
        operationId: call.operationId,
        state: "confirmed",
        at: now(),
        digest: digestStructured(target),
      };
    },
    async verify(target) {
      const clean = await blobStore.purgeAdapter.verifyPurged({ scope: target.scope });
      return {
        clean,
        remainingCount: clean ? 0 : 1,
        backendId: blobStore.purgeAdapter.backendId,
        verifiedAt: now(),
      };
    },
  };
  const skillRefresh = configureSkillSummaryRefresh({
    refreshConfig, backgroundReplies, modelRevision: (workspace) => modelBindings.pin(workspace, []),
    resolveConfig: resolveWorkspaceConfig, resources: resourceManager, summaries: skillSummaries,
    retentionBackends: [skillSummaryRetentionBackend],
    isAuthorized: (workspace) => pluginHost.isAuthorized(workspace),
    bindingDigest: vcs.bindingDigest, source: vcs.source, stateStore: storage.stateStore, queue: storage.queue,
    modelProvider, budgetLedger, modelCapacity, modelPrice, now,
  });
  const evaluationModel = (workspaceUid: WorkspaceUid, config: EffectiveWorkspacePlatformConfig,
    beforeSend?: (call: Call) => void | Promise<void>, purpose: "evaluation" | "experiment" = "evaluation",
    sample?: EvaluationSample, account?: "knowledge") => createBudgetedBackgroundModel({
    refreshConfig, backgroundReplies,
    sample, timeline: timelineStore, bindingRevision: () => modelBindings.pin(workspaceUid, []),
    ...(account && { currentKnowledgeConfig: () => resolveWorkspaceConfig(workspaceUid) }),
    workspaceUid, purpose, config: config.background_budget, workspaceConfig: config, stateStore: storage.stateStore,
    modelProvider, budgetLedger: account ? budgetLedger.forKnowledge(config.knowledge.budget_mode) : budgetLedger,
    modelCapacity, modelPrice, now, ...(beforeSend ? { beforeSend } : {}),
  });
  const diagnosisLedger = new BackgroundBudgetLedger(storage.stateStore, now, "issue_diagnosis_budget");
  const diagnosis = configureIssueDiagnosis({
    store: storage.stateStore, queue: storage.queue, now, diagnostics, observations, backgroundReplies, resolveConfig: resolveWorkspaceConfig,
    authorized: workspace => !draining && pluginHost.isAuthorized(workspace),
    model: (workspaceUid, config, beforeSend) => createBudgetedBackgroundModel({
      refreshConfig, backgroundReplies, beforeSend, bindingRevision: () => modelBindings.pin(workspaceUid, []),
      workspaceUid, purpose: "maintenance", workspaceConfig: config, stateStore: storage.stateStore,
      // The diagnosis account also uses the shared model slots.
      config: { model_cost_ratio: 0, zero_review_extra_allowance_micros: diagnosisPolicy?.daily_cost_micros ?? Infinity,
        concurrency_ratio: config.background_budget.concurrency_ratio, model_slots: config.background_budget.model_slots },
      modelProvider, budgetLedger: diagnosisLedger, modelCapacity, modelPrice, now,
    }),
  });
  const feedback = configureReviewFeedback({
    repositories: (workspaceUid) => outputChannels.feedbackRepositories.get(workspaceUid) ?? [],
    currentFeedbackTarget: (...args) => outputChannels.currentFeedbackTarget(...args),
    stateStore: storage.stateStore, queue: storage.queue, now, resolveConfig: resolveWorkspaceConfig,
    refreshConfig,
    bindingRevision: (workspaceUid) => modelBindings.pin(workspaceUid, []),
    assertBindingRevision: (workspaceUid, revision) => modelBindings.assertRevision(workspaceUid, revision),
    async classificationUsage(workspaceUid, from, to, call, runId) {
      const rows = await observations.window([workspaceUid], from, to - 1, call);
      return rows.filter((row) => row.dimension === "feedback_classification" && (!runId || row.runId === runId))
        .map((row) => row.usage);
    },
    authorizeRepository(workspaceUid, provider, repositoryId) {
      return pluginHost.isAuthorized(workspaceUid as unknown as WorkspaceId, (provider + "-webhook") as InstanceId) &&
        configuredWebhooks.get(workspaceUid + "/" + provider + "-webhook")?.has(repositoryId) === true;
    },
    classificationModel(workspaceUid, beforeSend) {
      const config = resolveWorkspaceConfig(workspaceUid);
      if (!config?.feedback.classification_chain) return undefined;
      return evaluationModel(workspaceUid, config, beforeSend);
    },
  });
  async function authorizeSkillEvidence(run: ReviewRunRecord, call: Call) {
    const skills = resolveWorkspaceConfig(run.workspaceUid)?.skills;
    if (!run.resourceSnapshot || !run.skillAuditModel || !skills?.routing_enabled || !skills.model_routing_ratio || !skills.shadow_selection_ratio ||
        skills.audit_chain !== run.skillAuditModel || !pluginHost.isAuthorized(call.scope.workspaceId) ||
        (run.knowledgePlan && vcs.bindingDigest(run.revisions, call) !== run.knowledgePlan.binding)) {
      throw createSdkError(ErrorCode.Denied, "errors.skill_audit_binding_changed");
    }
    modelBindings.assertRevision(run.workspaceUid, run.modelBindingsRevision);
    await resourceManager.assertSnapshotAccess(run.resourceSnapshot, run.workspaceUid, call);
  }
  const skillDrafts = configureSkillDrafts({
    store: storage.stateStore, timeline: timelineStore, resources: resourceManager, now,
    async authorizeEvidence(run, call) {
      if (run.workspaceUid !== "default" && !loadedConfig?.plugin_platform.workspaces[run.workspaceUid]) {
        throw createSdkError(ErrorCode.Denied, "errors.skill_workspace_denied");
      }
      await authorizeSkillEvidence(run, call);
    },
    readRun: (runId, call) => pipeline.readComparisonRun(runId, call),
    policy(workspaceUid) {
      const config = resolveWorkspaceConfig(workspaceUid);
      const policy = config?.skills.optimization;
      if (!config || !policy?.analyze || (!policy.draft_missing && !policy.propose) || !policy.model_chain) return undefined;
      return { modelRef: policy.model_chain, locale: config.language, draftMissing: policy.draft_missing, propose: policy.propose };
    },
    model(workspaceUid, authorize) {
      const config = resolveWorkspaceConfig(workspaceUid);
      if (!config) throw createSdkError(ErrorCode.Denied, "errors.skill_draft_binding_changed");
      return evaluationModel(workspaceUid, config, authorize, "experiment");
    },
  });
  const reviewEvaluation = configureReviewEvaluation({
    stateStore: storage.stateStore, queue: storage.queue, timeline: timelineStore, knowledge: knowledgeRead,
    scoreKnowledge(evidence, call) {
      const config = resolveWorkspaceConfig(call.scope.workspaceUid ?? call.scope.workspaceId);
      return scoreWithHostedPlugins({ host: pluginHost, installations: mountedInstallations,
        bindings: config?.knowledge.evaluation.scorers ?? [], evidence, assertInstalled: installations.requireActive, now }, call);
    },
    skillSelection: skillRefresh.selection, source: vcs.source, readBody: vcs.readBody, now,
    readComparisonRun: (runId, call) => pipeline.readComparisonRun(runId, call),
    prepareKnowledgeUpdateComparison: (runId, arm, call) => pipeline.prepareKnowledgeUpdateComparison(runId, arm, call),
    prepareSharedSkillComparison: (runId, call) => pipeline.prepareSharedSkillComparison(runId, call),
    analyzeSkillAudit: (workspaceUid) => resolveWorkspaceConfig(workspaceUid)?.skills.optimization.analyze === true,
    skillDrafts,
    routingModel(run, binding, sample) {
      const config = resolveWorkspaceConfig(run.workspaceUid);
      if (!config?.review_routing.enabled || !config.review_routing.eval_candidates.length || !binding) return;
      return evaluationModel(run.workspaceUid, config, async (call) => {
        await refreshConfig();
        modelBindings.assertRevision(run.workspaceUid, run.modelBindingsRevision);
        if (!pluginHost.isAuthorized(call.scope.workspaceId) || binding !== vcs.bindingDigest(run.revisions, call)) {
          throw createSdkError(ErrorCode.Denied, "errors.review_context_source_revoked");
        }
        if (run.resourceSnapshot) await resourceManager.assertSnapshotAccess(run.resourceSnapshot, run.workspaceUid, call);
      }, "evaluation", sample);
    },
    backgroundModel(workspaceUid, sample, beforeSend) {
      const config = resolveWorkspaceConfig(workspaceUid);
      if (!config?.skills.routing_enabled || !config.skills.model_routing_ratio || !config.skills.shadow_selection_ratio) return undefined;
      return evaluationModel(workspaceUid, config, beforeSend, "evaluation", sample);
    },
    skillAuditModel(run, assertInput) {
      const config = resolveWorkspaceConfig(run.workspaceUid);
      if (!config || !run.resourceSnapshot || !run.skillAuditModel || config.skills.audit_chain !== run.skillAuditModel) return undefined;
      async function authorize(call: Call) {
        await authorizeSkillEvidence(run, call);
        await assertInput(call);
      }
      return { model: evaluationModel(run.workspaceUid, config, authorize), authorize };
    },
    specialistModel(workspaceUid, study, sample, run) {
      const config = resolveWorkspaceConfig(workspaceUid);
      if (!config?.specialists.enabled_roles.includes(study.roleId)) return undefined;
      const model = config.specialists.chain_models[study.chain] ?? config.specialists.chain_models["default"];
      if (model && study.modelRef !== model) return;
      return evaluationModel(workspaceUid, config, async (call) => {
        await refreshConfig();
        modelBindings.assertRevision(workspaceUid, run.modelBindingsRevision);
        if (!pluginHost.isAuthorized(call.scope.workspaceId) || !resolveWorkspaceConfig(workspaceUid)?.specialists.enabled_roles.includes(study.roleId) ||
            (run.knowledgePlan && vcs.bindingDigest(run.revisions, call) !== run.knowledgePlan.binding)) {
          throw createSdkError(ErrorCode.Denied, "errors.specialist_access_revoked");
        }
        if (run.resourceSnapshot) await resourceManager.assertSnapshotAccess(run.resourceSnapshot, workspaceUid, call);
      }, "evaluation", sample);
    },
    knowledgeAuditModel(workspaceUid, modelRef, revision, authorize, sample) {
      const config = resolveWorkspaceConfig(workspaceUid);
      if (sample && !config?.knowledge.evaluation.eval_candidates.length) return;
      if (!config?.knowledge.evaluation.agreement_audit_percent || config.knowledge.evaluation.audit_chain !== modelRef) return undefined;
      modelBindings.assertRevision(workspaceUid, revision);
      return evaluationModel(workspaceUid, config, (call) => {
        modelBindings.assertRevision(workspaceUid, revision);
        authorize(call);
      }, "evaluation", sample, "knowledge");
    },
  });
  const loopGuard = new LoopGuardLedger(storage.stateStore);
  const pluginDataManager = new PluginDataManager({
    store: storage.stateStore,
    now,
    retentionDays: (workspaceUid) => workspaceUid === "default" || loadedConfig?.plugin_platform.workspaces[workspaceUid]
      ? resolveWorkspaceConfig(workspaceUid)?.retention.plugin_uninstall_days : undefined,
    onShortenKeyExpiry: (scope, cutoffMs) => blobStore.keyService.shortenScopeExpiry(scope, cutoffMs),
    onDestroyKey: (scope) => blobStore.keyService.revokeAndDestroyScopeKey(scope),
  });

  const makeOutputs = (config: PluginPlatformConfig | undefined): ReturnType<typeof configureOutputChannels> => configureOutputChannels({
    ...(config ? { config } : {}),
    configDir,
    stateStore: storage.stateStore,
    host: pluginHost,
    assertInstalled: (installationId, call) => installations.requireActive(installationId, call),
    readReport: (resultRef, call) => pipeline.readCommittedReport(resultRef, call),
    ...(options.outputDestination ? { injectedDestination: options.outputDestination } : {}),
    now,
  });
  let outputChannels = makeOutputs(loadedConfig);
  const tgrepExecutable = loadedConfig?.plugin_platform.host.tgrep_executable;
  const excludedPushBranches = new Set(loadedConfig?.plugin_platform.host.excluded_push_branches);
  const repositorySearch = configureRepositorySearch({
    ...(tgrepExecutable ? { executable: tgrepExecutable } : {}),
    configDir, dataDir: options.dataDir, stateStore: storage.stateStore, vcs, now, makeCall: makeSystemCall,
    isEnabled: (workspace) => resolveWorkspaceConfig(workspace)?.tgrep_enabled ?? true,
    isAuthorized: (workspace) => pluginHost.isAuthorized(workspace),
  });
  const toolHooks = configureReviewToolHooks(pluginHost);
  const hookPerformance = configureHookPerformance({ store: storage.stateStore, now });
  const hookTrials = configureHookTrials({
    store: storage.stateStore, now,
    revision: (workspace) => digestStructured([runtime?.generation() ?? null,
      pluginHost.getHookRevision(workspace as WorkspaceId, [...RESULT_OPERATIONS, ...DELIVERY_OPERATIONS]) ?? null]),
    async authorized(workspace, subject, call) {
      if (!pluginHost.isAuthorized(workspace as WorkspaceId)) return false;
      for (const action of ["config:write", "review:read"]) {
        const decision = await auth.authorizer.decide({ subject, action, resource: `workspace:${workspace}/operations` }, call);
        if (decision.effect !== "allow") return false;
      }
      return true;
    },
  });
  function configuredMcpServers(config: PluginPlatformConfig | undefined, workspace: string) {
    return Object.entries(config?.plugin_platform.workspaces[workspace]?.mcp_servers ?? {}).map(([serverId, binding]) => {
      const token = binding.token_env ? readConfigSecret(config, binding.token_env)?.trim() : undefined;
      if (binding.token_env && !token) throw createSdkError(ErrorCode.Denied, "errors.mcp_credential_missing", { args: { serverId } });
      return {
        serverId, url: binding.endpoint, approvedTools: binding.tools, maxResponseBytes: binding.max_response_bytes,
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      };
    });
  }
  const resolveExternalToolsRevision = (workspaceUid: WorkspaceUid) => {
    const workspace = loadedConfig?.plugin_platform.workspaces[workspaceUid];
    if (!workspace?.web_search && !Object.keys(workspace?.mcp_servers ?? {}).length) return undefined;
    return digestStructured([workspace?.mcp_servers ?? {}, workspace?.web_search ?? null]);
  };
  const maintenanceOptions: Parameters<typeof configureKnowledgeMaintenance>[0] = {
    refreshConfig, backgroundReplies, modelRevision: (workspace) => modelBindings.pin(workspace, []),
    resolveConfig: resolveWorkspaceConfig, stateStore: storage.stateStore, wiki,
    source: vcs.source, readBody: vcs.readBody, modelProvider, budgetLedger, modelCapacity, modelPrice,
    authorize(run, call) {
      modelBindings.assertRevision(run.workspaceUid, run.modelBindingsRevision, !run.modelPolicy && run.configVersion === "cfg-v1");
      const binding = vcs.bindingDigest(run.revisions, call);
      if (!pluginHost.isAuthorized(call.scope.workspaceId) || (run.knowledgePlan && run.knowledgePlan.binding !== binding)) {
        throw createSdkError(ErrorCode.Denied, "errors.knowledge_binding_changed");
      }
      return binding;
    },
    now,
  };
  const pipeline: ReviewPipeline = new ReviewPipeline({
    createAgentEngine: ({ contextBackend: binding, authorizeContextRead, scopeSessionTools, ...engine }) => {
      if (binding === ContextBackend.BillionContext) {
        return createPiAgentEngine({ ...engine, dispatcherCalculatesOutput: true, contextBackend: binding, prepareContextCandidate: prepareBillionContextCandidate,
          createContextTools: (getBranch, requestCompaction) =>
            scopeSessionTools(createBillionContextRecallTools(getBranch, authorizeContextRead, requestCompaction)) });
      }
      if (binding !== ContextBackend.Pi) throw createSdkError(ErrorCode.InvalidContract, "errors.context_backend_not_configured", { args: { binding } });
      return createPiAgentEngine({ ...engine, dispatcherCalculatesOutput: true });
    },
    acquireFormalModelSlot: (workspaceUid, maxActiveMs, call) => modelCapacity.acquireFormal({
      workspaceUid, maxActiveMs, workspaceSlots: resolveWorkspaceConfig(workspaceUid)?.background_budget.model_slots ?? DEFAULT_WORKSPACE_MODEL_SLOTS,
    }, call),
    resolveContextConfig: (workspaceUid) => resolveWorkspaceConfig(workspaceUid)?.context ?? DEFAULT_CONTEXT_EXECUTION_CONFIG,
    resolveContextBackend: contextBackend,
    resolveContextSourceBinding(revisions, call) {
      if (!pluginHost.isAuthorized(call.scope.workspaceId)) throw createSdkError(ErrorCode.Denied, "errors.review_context_source_revoked");
      return vcs.bindingDigest(revisions, call);
    },
    resolveModelPolicy(workspaceUid) {
      const config = resolveWorkspaceConfig(workspaceUid);
      if (!config) return undefined;
      return {
        chains: config.resolvedChains, pools: { ...modelBindings.pools(workspaceUid), ...config.model_chain.rate_limit_pools },
        policies: config.rate_limit_pool_policies, maxAttempts: config.model_chain.retry.max_attempts,
        guardAttempts: config.loop_guard.max_logical_decision_attempts, locale: config.language,
        routing: config.review_routing, delegationTiers: config.engine.delegation_complexity_tiers,
        selector: config.skills.routing_chain, evaluateSpecialists: !!config.specialists.eval_candidates.length,
      };
    },
    modelLimits: modelPrice,
    resolveModelChain(workspaceUid) {
      const config = resolveWorkspaceConfig(workspaceUid);
      const chain = config?.model_chain;
      if (!config || !chain?.requestedChain) return undefined;
      const selected = config.resolvedChains[chain.requestedChain]!;
      return { ...selected, rateLimitPools: { ...modelBindings.pools(workspaceUid), ...chain.rate_limit_pools } };
    },
    indexFeedbackReport: feedback.indexReport,
    recordIssue: diagnostics.recordIssue,
    configGeneration: () => runtime?.generation() ?? null,
    refreshConfig,
    pinModelBindings: (...args) => modelBindings.pin(...args),
    assertModelBindings: (...args) => modelBindings.assertRevision(...args),
    specialistPolicy: { planner: createDagPlanner(), joiner: createRootCauseJoiner(), resolve: enabledRoles,
      promptFor: readBuiltinSpecialistPrompt, delegationRoles: TARGETED_SUBAGENT_ROLES },
    resolveDelegationLimit(workspaceUid) {
      const config = resolveWorkspaceConfig(workspaceUid)?.engine;
      return config?.allow_delegation ? config.max_delegations : 0;
    },
    stateStore: storage.stateStore,
    blobStore: blobStore.blobStore,
    queue: storage.queue,
    authorizer: auth.authorizer,
    revisionSource: vcs.source,
    resourceManager,
    scheduleSkillRefresh: skillRefresh.schedule,
    scheduleRoutingEvaluation: reviewEvaluation.scheduleRouting,
    scheduleKnowledgeEvaluation: reviewEvaluation.scheduleKnowledge,
    scheduleSpecialistShadows: reviewEvaluation.scheduleSpecialistShadows,
    skillEvaluation: reviewEvaluation.skills,
    comparisonModel(run) {
      const config = resolveWorkspaceConfig(run.workspaceUid);
      return config ? evaluationModel(run.workspaceUid, config, undefined, "evaluation", undefined,
        run.comparison?.knowledge ? "knowledge" : undefined) : undefined;
    },
    scheduleComparisonResult: reviewEvaluation.scheduleComparisonResult,
    scheduleUnavailableComparison: reviewEvaluation.scheduleUnavailableComparison,
    skillSelection: skillRefresh.selection,
    readVcsBody: vcs.readBody,
    modelProvider,
    pinIndexedSearch: repositorySearch.pin,
    pinToolHooks: toolHooks.pin,
    resultHooks: configureResultHooks(pluginHost, storage.stateStore, now, hookPerformance.record, hookTrials, storage.queue),
    openToolHooks: toolHooks.open,
    resolveExternalToolsRevision,
    allowManualSkill: (workspace) => reviewOperators.some(({ disabled, role, workspaces }) =>
      !disabled && (role === "platform_admin" || (role !== "workspace_viewer" && workspaces.includes(workspace)))) && pluginHost.isAuthorized(workspace),
    isWorkspaceAuthorized: (workspace) => pluginHost.isAuthorized(workspace),
    createToolsForRun: (revisions, workspaceUid, indexedSearchBinding, collectImpact = false) => {
      const source = vcs.toolsFor(revisions);
      const bundle = createPinnedFileTools({
        collectImpact,
        source,
        revisions,
        readBody: vcs.readBody,
      });
      const externalToolsRevision = resolveExternalToolsRevision(workspaceUid);
      const assertExternalToolAccess = (call: Call) => {
        if ((call.scope.workspaceUid ?? call.scope.workspaceId) !== workspaceUid ||
            !pluginHost.isAuthorized(call.scope.workspaceId) || resolveExternalToolsRevision(workspaceUid) !== externalToolsRevision) {
          throw createSdkError(ErrorCode.Denied, "errors.review_external_tools_changed");
        }
      };
      const beforeExternalRequest = async (call: Call) => {
        await refreshConfig();
        assertExternalToolAccess(call);
        await storage.stateStore.commit({ preconditions: [], mutations: [] }, call);
        assertExternalToolAccess(call);
      };
      const mcpServers = configuredMcpServers(loadedConfig, workspaceUid).map((binding) =>
        ({ ...binding, beforeRequest: beforeExternalRequest }));
      const configuredSearch = loadedConfig?.plugin_platform.workspaces[workspaceUid]?.web_search;
      const search = createPinnedCodeSearchTool({ source, revisions, readBody: vcs.readBody,
        ...(indexedSearchBinding ? { index: repositorySearch.forReview(revisions, indexedSearchBinding) } : {}),
      });
      const web = configuredSearch ? createControlledWebSearchTool({
        ...createPiWebSearchBackend({ baseUrl: configuredSearch.searxng_base_url, workRoot: join(options.dataDir, "web-search") }),
        beforeRequest: beforeExternalRequest,
      }) : undefined;
      return {
        provider: addReadOnlyMcpTools(addSearchTools(bundle.provider, web ? [search, web] : [search]), mcpServers),
        getStagedFindings: () => bundle.stagedFindings,
        getStagedSummary: () => bundle.stagedSummaries[bundle.stagedSummaries.length - 1],
        getSkipReason: () => bundle.skipReasons[bundle.skipReasons.length - 1],
        readToolResult: (ref) => bundle.readToolResult(ref),
      };
    },
    knowledgeRead,
    ...(loadedConfig ? {
      resolveResourceConfig: (workspaceUid) => resolveWorkspaceConfig(workspaceUid)!.agent_resources,
      resolveTrustedIntegrationRef: (workspaceUid) => resolveWorkspaceConfig(workspaceUid)!.knowledge.trusted_integration_ref,
      resolveSkillRouting(workspaceUid) {
        const config = resolveWorkspaceConfig(workspaceUid)!.skills;
        const percent = (ratio: number) => Math.round(ratio * 10_000) / 100;
        return {
          forceSkills: config.force_skills,
          ...(config.routing_enabled && config.model_routing_ratio && config.shadow_selection_ratio && config.audit_chain
            ? { auditModel: config.audit_chain } : {}),
          config: {
            ...DEFAULT_SKILL_ROUTE_CONFIG,
            enabled: config.routing_enabled,
            model_routing_percent: percent(config.model_routing_ratio),
            auto_summary_enabled: config.summary_generation.enabled,
            shadow_selection_percent: percent(config.shadow_selection_ratio),
            full_paired_percent: percent(config.full_paired_eval_ratio),
            agreed_audit_percent: percent(config.consistent_spot_check_ratio),
          },
        };
      },
    } : {}),
    maintainKnowledge: configureKnowledgeMaintenance(maintenanceOptions),
    resolveOutputTargets: (...args) => outputChannels.resolution.resolveOutputTargets!(...args),
    resolveOutputPlugin: (...args) => outputChannels.resolution.resolveOutputPlugin!(...args),
    timelineStore,
    telemetry: observability.telemetry,
    budgetLedger,
    loopGuard,
    ...(loadedConfig ? { resolveGuardConfig: (workspaceUid) => resolveWorkspaceConfig(workspaceUid)!.loop_guard } : {}),
    now,
  });

  function makeSystemCall(): Call {
    const signal = new AbortController().signal;
    const deadlineMs = now() + 30_000;
    return {
      callId: `sys-${now()}`,
      logicalCallId: "sys-maintenance",
      operationId: `sys-op-${now()}`,
      attemptId: "att-0" as AttemptId,
      permissionHandle: "perm-system" as PermissionHandle,
      scope: {
        workspaceId: "system" as WorkspaceId,
        workspaceUid: "system" as WorkspaceUid,
        instanceId: "host-worker" as InstanceId,
        generation: (pluginHost.getActiveGeneration() ?? "gen-0") as GenerationId,
        deadlineMs,
        signal,
      },
      fence: 0,
      deadlineMs,
      signal,
    };
  }

  const installations = createPluginInstallations(storage.stateStore, pluginDataManager, now, blobStore.purgeAdapter.backendId);
  const knownWorkspaces = [...new Set(workspaces)];
  const envTtlRaw = Number.parseInt(process.env["AICR_ADMIN_SESSION_TTL_SECONDS"] ?? "", 10);
  const adminSessionTtlSeconds =
    loadedConfig?.plugin_platform.admin?.session_ttl_seconds
    ?? (Number.isSafeInteger(envTtlRaw) && envTtlRaw >= 60 ? envTtlRaw : undefined);
  const adminSessions = createAdminSessionManager({
    stateStore: storage.stateStore,
    authenticator: auth.authenticator,
    requestVerifier: auth.requestVerifier,
    authorizer: auth.authorizer,
    ...(adminSessionTtlSeconds !== undefined ? { sessionTtlSeconds: adminSessionTtlSeconds } : {}),
    tokenAudience: "admin-api",
    listKnownWorkspaces: () => knownWorkspaces,
    isPrincipalValid(principal, credentialDigest) {
      if (auth.isPrincipalRevoked(`${principal.domain}:${principal.externalId}`)) return false;
      if (principal.domain === "local") {
        const userStatus = auth.getUserStatus(principal.externalId);
        if (!userStatus?.active) return false;
        if (credentialDigest && userStatus.credentialDigest !== credentialDigest) return false;
      }
      return true;
    },
    getCredentialDigest(principal) {
      return principal.domain === "local" ? auth.getUserStatus(principal.externalId)?.credentialDigest : undefined;
    },
    now,
  });
  const ingressHooks: {
    sweep?: (call: Call) => Promise<void>;
    record?: (event: Parameters<NonNullable<Parameters<typeof createPluginHttpRouter>[0]["onIngressEvent"]>>[0]) => Promise<void>;
  } = {};
  const backgroundWorker = createBackgroundWorker({
    async pollSources() {
      await refreshConfig();
      const config = loadedConfig;
      for (const [workspace, ws] of Object.entries(config?.plugin_platform.workspaces ?? {})) {
        for (const [repo, binding] of Object.entries(ws.p4_repositories ?? {})) {
          if (!binding.polling) continue;
          await pollP4({
            store: storage.stateStore, vcs, workspace, repo, binding, now, pipeline,
            active: () => !draining && loadedConfig === config && pluginHost.isAuthorized(workspace as WorkspaceId, "p4-hook" as InstanceId),
            async record(event) { await ingressHooks.record?.(event); },
          }, makeSystemCall()).catch(() => {
            // State reads and competing checkpoints can fail outside a cycle.
            // Keep polling the remaining repositories independently.
            console.error("source_poll_checkpoint_failed");
          });
        }
      }
    },
    timelineStore,
    pluginDataManager,
    blobStore: blobStore.blobStore,
    purgeBackends: [blobStore.purgeAdapter],
    async sweepSkills(call) {
      await Promise.all([skillSummaries.sweepStaged(call), skillDrafts.sweep(call)]);
    },
    sweepRepositorySearch: repositorySearch.sweep,
    sweepCodeGraph: async () => { await codegraph.sweepStaleIndexes(7 * 86_400_000); },
    scheduleKnowledgeAudits: (call) => knowledgeAudit.enqueueDue(call),
    sweepPluginInstallations: refreshPluginInstallations,
    sweepAdminSessions: async (call) => { await adminSessions.sweepExpired(call); },
    sweepIngressEvents: async (call) => {
      await ingressHooks.sweep?.(call);
      await backgroundReplies.sweep(call);
      await hookPerformance.sweep(call);
      await hookTrials.sweep(call);
      if (await observations.sweep(call)) {
        await sweepTrials(storage.stateStore, now(), call);
        await cleanupBackgroundRetries(storage.stateStore, call, now());
      }
    },
    async sweepTemporaryKnowledge(call) {
      if (vcs.source.changeStatus) {
        await reconcileTemporaryScopes({
          store: storage.stateStore,
          now,
          async checkChangeStatus(scopeRec, scopedCall) {
            const integrationRef = resolveWorkspaceConfig(scopeRec.workspaceUid)?.knowledge.trusted_integration_ref ?? "refs/heads/main";
            return vcs.source.changeStatus!({
              repo: scopeRec.repositoryId,
              changeRef: makeSourceRef(integrationRef, scopeRec.lastRevision, scopeRec.scopeKey),
            }, scopedCall);
          },
        }, call);
      }
      await sweepTemporaryKnowledge({
        store: storage.stateStore, purge: wiki.purgeTemporaryScope, now,
        retentionDays: (workspace) => workspace === "default" || loadedConfig?.plugin_platform.workspaces[workspace]
          ? resolveWorkspaceConfig(workspace)?.knowledge.unmerged_isolation.ttl_days : undefined,
      }, call);
    },
    makeSystemCall,
    ...(options.backgroundSweepIntervalMs !== undefined ? { intervalMs: options.backgroundSweepIntervalMs } : {}),
    now,
  });
  const reviewWorkers = loadedConfig?.plugin_platform.review_workers ?? DEFAULT_REVIEW_WORKERS;
  const refreshedWorker = (work: Parameters<typeof createQueueWorker>[0], onError: Parameters<typeof createQueueWorker>[1]) =>
    createQueueWorker(async (holder) => {
      await refreshConfig();
      return work(holder);
    }, onError);
  const workers = [
    ...(diagnosisPolicy?.enabled ? [refreshedWorker(() => diagnosis.processNext(knownWorkspaces, makeSystemCall),
      () => console.error("issue_diagnosis_worker_failed"))] : []),
    ...Array.from({ length: reviewWorkers }, () => refreshedWorker(
      (holderId) => pipeline.processNextJob(holderId), () => console.error("review_queue_worker_failed"),
    )),
    refreshedWorker((holderId) => pipeline.processNextDelivery(holderId), () => console.error("delivery_queue_worker_failed")),
    refreshedWorker((holderId) => pipeline.processNextJob(holderId, "comparison"), () => console.error("review_comparison_worker_failed")),
    refreshedWorker((holderId) => pipeline.processNextKnowledgeMaintenance(holderId), () => console.error("review_knowledge_worker_failed")),
    refreshedWorker((holderId) => knowledgeRead.processNext(holderId, makeSystemCall()), () => console.error("knowledge_codegraph_worker_failed")),
    refreshedWorker((holderId) => skillRefresh.processNext(holderId, makeSystemCall()), () => console.error("skill_summary_worker_failed")),
    refreshedWorker((holderId) => feedback.processNext(holderId, makeSystemCall()), () => console.error("feedback_worker_failed")),
    refreshedWorker((holderId) => reviewEvaluation.processNext(holderId, makeSystemCall()), () => console.error("review_evaluation_worker_failed")),
    refreshedWorker((holderId) => knowledgeAudit.processNext(holderId, makeSystemCall()), () => console.error("knowledge_audit_worker_failed")),
  ];
  const stopWorkers = () => Promise.all([backgroundWorker.stop(), ...workers.map((worker) => worker.stop())]);

  const machineApi = createMachineApiHandler({
    pipeline,
    requestVerifier: auth.requestVerifier,
    timelineStore,
    tokenAudience: "machine-api",
  });

  const liveDetails = createLiveDetailsHandler({
    getDiagram: configureDiagramView({ pipeline, vcs, store: storage.stateStore, authorizer: auth.authorizer, refreshConfig,
      authorized: (workspace) => pluginHost.isAuthorized(workspace as WorkspaceId) }),
    timelineStore,
    hookAttempts: { store: storage.stateStore, collection: HOOK_ATTEMPTS },
    requestVerifier: auth.requestVerifier,
    authorizer: auth.authorizer,
    authenticateRequest: (req, call) => adminSessions.authenticateRequest(req, call),
    enforceCsrf: (req, authMode) => adminSessions.enforceCsrf(req, authMode),
    listRuns: (workspaceUid, principal, cursor) => pipeline.listRuns(workspaceUid, principal, cursor),
    async getRunSummary(runId, workspaceUid, principal, call) {
      const { run, deliveries } = await pipeline.getRun(runId, workspaceUid, principal);
      const finishedAt = run.report?.committedAt ?? (["failed", "cancelled"].includes(run.status) ? run.updatedAt : undefined);
      const retention = finishedAt !== undefined ? await timelineStore.retentionInfo(runId, finishedAt, call) : undefined;
      const expiresAt = retention?.expiresAt;
      const expired = expiresAt !== undefined && now() >= expiresAt;
      return {
        runId: run.runId,
        workspaceUid: run.workspaceUid,
        status: run.status,
        repositoryId: run.revisions.repositoryId,
        targetId: run.intent.targetId,
        baseRevision: run.revisions.baseRevision,
        headRevision: run.revisions.headRevision,
        resourceSnapshotId: run.resourceSnapshotId,
        configVersion: run.configVersion, routing: run.routing, specialistSelection: run.specialistSelection,
        requestedChain: run.modelChain?.requestedChain, limitExceptions: run.plan?.limitExceptions,
        createdAt: run.createdAt,
        updatedAt: run.updatedAt,
        ...(expiresAt !== undefined ? { expiresAt } : {}),
        expired,
        usage: {
          totalInputTokens: run.report?.totalInputTokens ?? 0,
          totalOutputTokens: run.report?.totalOutputTokens ?? 0,
          totalCostMicros: run.report?.totalCostMicros ?? 0,
          currency: run.report?.currency ?? "USD",
          pricingStatus: run.report ? "exact" : "pending",
        },
        ...(retention?.compact && { compact: true }),
        snapshot: !retention?.compact && run.resourceSnapshot ? {
          manifestId: run.resourceSnapshot.manifest.id,
          pins: run.resourceSnapshot.manifest.pins,
          assetCount: run.resourceSnapshot.assets.length,
          gaps: run.resourceSnapshot.gaps ?? [],
        } : null,
        report: run.report ?? null,
        // Required coverage can fail before a report exists. Never forward raw exception text.
        ...(run.status === "failed" && run.coverageGaps?.length ? {
          coverageFailure: { gaps: run.coverageGaps, notice: coverageNotice(run.coverageGaps, run.modelPolicy?.locale) },
        } : {}),
        deliveries,
        knowledge: {
          plan: run.knowledgePlan ? {
            primary: run.knowledgePlan.primary,
            members: run.knowledgePlan.members,
            mode: run.knowledgePlan.mode,
            snapshots: run.knowledgePlan.snapshots,
          } : null,
          strategyUse: run.knowledgeStrategyUse ?? null,
        },
      };
    },
    cancelRun: (runId, workspaceUid, principal) =>
      pipeline.cancelReview({ runId, workspaceUid, principal, reason: "admin_cancelled" }),
    listInputs: (runId, workspaceUid, principal) => pipeline.listReviewInputs(runId, workspaceUid, principal),
    submitInput: (runId, workspaceUid, principal, body) => pipeline.submitReviewInput(runId, workspaceUid, principal, body),
    listManualSkills: (runId, workspaceUid, principal, target) => pipeline.listManualReviewSkills(runId, workspaceUid, principal, target),
    submitManualSkill: async (runId, workspaceUid, viewer, command, confirmation, call) =>
      pipeline.submitManualReviewSkill(runId, workspaceUid, await confirmReviewOperator(runId, viewer, confirmation, call), command),
    revokeManualSkill: async (runId, workspaceUid, viewer, operationId, command, confirmation, call) =>
      pipeline.revokeManualReviewSkill(runId, workspaceUid, await confirmReviewOperator(runId, viewer, confirmation, call), operationId, command),
    renderPrometheusMetrics: () => observability.renderPrometheusText(),
    tokenAudience: "admin-api",
  });

  const { configuredWebhooks: initialWebhooks, sharedWebhookRoutes: initialShared, deployedInstances, deployed } = await (async () => {
    const bootCall = makeSystemCall();
    await storage.stateStore.migrate({ schema: "aicr.platform", expected: 1 }, bootCall);
    const blobCapabilities = await blobStore.blobStore.capabilities?.(bootCall);
    if (!blobCapabilities) throw createSdkError(ErrorCode.Denied, "errors.storage_ineligible_for_private_content");
    assertStorageEligibleForPrivateContent(blobCapabilities);
    await pluginDataManager.runUnattendedPurgeSweep([blobStore.purgeAdapter], bootCall);
    const deployed = await loadTrustedDeploymentPlugins(loadedConfig, configDir,
      (workspace, instance, plugin) => installations.loadable(workspace, instance, plugin, bootCall));
    const deployedInstances = await installations.bind(deployed.instances, bootCall);
    if (deployedInstances.some(({ datasets }) => datasets.length)) {
      for (const { datasets, workspaceId, instanceId } of deployedInstances) {
        for (const dataset of datasets) mountDatasetBlobs({ host: pluginHost, dataset, workspaceId, instanceId,
          blobStore: blobStore.blobStore, getUploadScope: blobStore.getUploadScope, assertInstalled: installations.requireActive,
          recordWrite: (owner, call) => pluginDataManager.recordPostSwitchWrite(owner, call) });
      }
    }
    const validateOutputs = outputChannels.mount(deployedInstances, deployed.entries);
    const mountedPlugins = await mountConfiguredPlugins({
      host: pluginHost, deployed: { ...deployed, instances: [...deployedInstances] },
      ...(loadedConfig ? { config: loadedConfig } : {}), readBody: (id) => rawBodyStore.get(id)?.bytes,
    });
    validateOutputs();
    return {
      configuredWebhooks: mountedPlugins.authorized,
      sharedWebhookRoutes: mountedPlugins.sharedRoutes,
      deployedInstances,
      deployed,
    };
  })().catch(async (error: unknown) => {
    await pluginHost.dispose();
    await Promise.all([storage.close(), observability.shutdown()]);
    throw error;
  });
  let configuredWebhooks = initialWebhooks;
  let sharedWebhookRoutes = initialShared;
  const installedRoutes = new Map(deployedInstances.map((spec) => [`${spec.workspaceId}/${spec.instanceId}`, spec.installationId]));
  async function routeInstallation(route: MountedRouteSummary, call: Call) {
    const id = installedRoutes.get(`${route.workspaceId}/${route.instanceId}`);
    return id ? installations.requireActive(id, call) : undefined;
  }
  const pluginRouter = createPluginHttpRouter({
    pluginHost,
    async assertRouteActive(route, call) { await routeInstallation(route, call); },
    storeRawBody: (id, bytes, ref, call) => rawBodyStore.set(id, { bytes, ref, call }),
    deleteRawBody: (id) => rawBodyStore.delete(id),
    defaultVerifier: auth.requestVerifier,
    acceptsMachineKey: (route) => {
      const key = route.workspaceId + "/" + route.instanceId;
      return (route.contributionId === "p4" || route.contributionId === "svn") &&
        (configuredWebhooks.has(key) || sharedWebhookRoutes.has(key));
    },
    onIngressEvent: (event) => ingressHooks.record?.(event),
    onIntents: async (intents, ctx, call): Promise<Receipt> => {
      if (draining) {
        return {
          id: `draining-${call.operationId}`,
          operationId: call.operationId,
          state: "rejected",
          at: now(),
          digest: digestStructured({ draining: true }),
          reasonCode: "host_draining",
        };
      }
      if (intents.length === 0) {
        const key = ctx.route.workspaceId + "/" + ctx.route.instanceId;
        const provider = String(ctx.route.contributionId);
        const shared = sharedWebhookRoutes.has(key);
        if (ctx.route.authMode !== "none" && (shared || configuredWebhooks.has(key))) {
          const matched = [];
          for (const entry of pluginHost.listContributions(Port.Feedback, { generation: call.scope.generation })) {
            if (!entry.impl.normalizeInbound || String(entry.contributionId) !== provider ||
                entry.instanceId !== provider + "-webhook" || !pluginHost.isAuthorized(entry.workspaceId, entry.instanceId)) continue;
            if (shared ? !ctx.principal.scopes.includes("verified_ws:" + entry.workspaceId)
              : ctx.route.workspaceId !== entry.workspaceId || ctx.route.instanceId !== entry.instanceId) continue;
            const workspaceUid = entry.workspaceId as unknown as WorkspaceUid;
            const applicationId = resolveWorkspaceConfig(workspaceUid)?.feedback.application_ids?.[provider];
            if (!applicationId) continue;
            const event = await entry.impl.normalizeInbound({ envelope: ctx.envelope, principal: ctx.principal, applicationId }, call);
            if (!event || (event.repositoryId && !configuredWebhooks.get(entry.workspaceId + "/" + entry.instanceId)?.has(event.repositoryId))) continue;
            matched.push({ event, workspaceUid, workspaceId: entry.workspaceId, instanceId: entry.instanceId });
          }
          if (matched.length > 1) throw createSdkError(ErrorCode.Conflict, "errors.feedback_ambiguous_workspace");
          if (matched.length === 1) {
            const { workspaceUid, workspaceId, event, instanceId } = matched[0]!;
            if (call.scope.generation !== pluginHost.getActiveGeneration()) throw createSdkError(ErrorCode.Denied, "errors.feedback_route_changed");
            return feedback.accept(workspaceUid, provider, event, { ...call, scope: { ...call.scope, workspaceUid, workspaceId, instanceId } });
          }
        }
        return {
          id: `ignored-${call.operationId}`,
          operationId: call.operationId,
          state: "confirmed",
          at: now(),
          digest: digestStructured({ ignored: true }),
          reasonCode: "no_intents",
        };
      }
      const routeKey = `${ctx.route.workspaceId}/${ctx.route.instanceId}`;
      const isSharedRoute = sharedWebhookRoutes.has(routeKey);
      const ingressInstallation = await routeInstallation(ctx.route, call);
      let deduplicatedAll = true;
      const runIds: string[] = [];
      for (const intent of intents) {
        const targetWs = (isSharedRoute ? intent.workspaceId : ctx.route.workspaceId) as WorkspaceId;
        const targetInstance = (isSharedRoute ? intent.sourceInstanceId : ctx.route.instanceId) as InstanceId;
        const allowedRepositories = configuredWebhooks.get(`${targetWs}/${targetInstance}`);
        if (!pluginHost.isAuthorized(targetWs, targetInstance) ||
            intent.workspaceId !== targetWs ||
            intent.sourceInstanceId !== targetInstance ||
            (allowedRepositories && !allowedRepositories.has(intent.repositoryId)) ||
            (isSharedRoute && !allowedRepositories)) {
          throw createSdkError(ErrorCode.Denied, "errors.webhook_repository_not_authorized");
        }
        // Shared hooks must resolve and authorize the actual repository first.
        // Git adapters strip refs/heads/ but keep the namespace on tags.
        if (allowedRepositories && intent.targetKind === "push" && intent.action === "review" &&
            intent.branch && excludedPushBranches.has(intent.branch)) continue;
        // Normalization strips refs/heads/. A branch can itself be named
        // refs/tags/foo, so only the verified envelope can identify a tag.
        const signedPush = allowedRepositories && ctx.route.authMode === "signature" &&
          ctx.principal.authStrength === "signature" && intent.targetKind === "push" && intent.action === "review" &&
          !intent.isFork && (!isSharedRoute || ctx.principal.scopes.includes("verified_ws:" + targetWs));
        const raw = signedPush && rawBodyStore.get(ctx.envelope.bodyRef.id)?.bytes;
        const ref: unknown = raw ? JSON.parse(raw.toString("utf8")).ref : undefined;
        const tag = typeof ref === "string" && ref.startsWith("refs/tags/") && ref === intent.branch ? ref : undefined;
        if (allowedRepositories) ctx.markAuthorized(intent, tag ? "tag" :
          typeof ref === "string" && ref.startsWith("refs/heads/") ? "branch" : undefined);
        const workspaceUid = targetWs as unknown as WorkspaceUid;
        if (allowedRepositories && ctx.route.contributionId === "p4") {
          const recovered = await recoveredP4Run(storage.stateStore, intent, call);
          if (recovered) {
            runIds.push(recovered);
            continue;
          }
        }
        const principal = allowedRepositories && !ctx.machineKey && ctx.route.authMode !== "none"
          ? { ...ctx.principal, scopes: [...ctx.principal.scopes, "review:create", `workspace:${workspaceUid}`] }
          : ctx.principal;
        const res = await pipeline.submitReview({
          workspaceUid,
          principal,
          ingress: call,
          ...(signedPush && typeof ref === "string" && (tag || ref.startsWith("refs/heads/")) ? { verifiedPushRef: ref } : {}),
          ...(tag ? { verifiedGitTagRef: tag } : {}),
          ...(ingressInstallation ? { ingressInstallation } : {}),
          intent: allowedRepositories && intent.operationId ? { ...intent, operationId: ctx.envelope.bodyRef.digest } : intent,
          targetRef: {
            ...(intent.baseRef ? { base: intent.baseRef } : {}),
            head: intent.headRef,
            ...(intent.isFork !== undefined ? { isFork: intent.isFork } : {}),
          },
        }).catch((error: unknown) => {
          if (ctx.route.contributionId !== "p4" || !outsideP4View(error)) throw error;
        });
        if (!res) continue;
        runIds.push(res.runId);
        if (!res.deduplicated) deduplicatedAll = false;
      }
      return {
        id: runIds[0] ?? `ignored-${call.operationId}`,
        operationId: call.operationId,
        state: "confirmed",
        at: now(),
        digest: digestStructured({ runIds }),
        ...(!runIds.length ? { reasonCode: ctx.route.contributionId === "p4" ? "p4_outside_view" : "excluded_push_branch" }
          : deduplicatedAll ? { reasonCode: "deduplicated" } : {}),
      };
    },
    now,
  });
  await pluginRouter.syncFromHost().catch(async (error: unknown) => {
    await pluginHost.dispose();
    await Promise.all([storage.close(), observability.shutdown()]);
    throw error;
  });

  let mountedInstallations = deployedInstances;
  let reloading: Promise<void> | undefined;
  let pendingRoutes: { previous: GenerationId; remaining: typeof deployedInstances } | undefined;
  function refreshPluginInstallations() {
    const reload = async () => {
      if (!pendingRoutes) {
        const previous = pluginHost.getActiveGeneration();
        if (!previous || !mountedInstallations.length) return;
        const systemCall = makeSystemCall();
        const active = await Promise.all(mountedInstallations.map((spec) =>
          installations.loadable(spec.workspaceId, spec.instanceId, spec.manifest.id, systemCall)));
        const remaining = mountedInstallations.filter((_, index) => active[index]);
        if (remaining.length === mountedInstallations.length) return;
        await mountConfiguredPlugins({
          host: pluginHost, deployed: { ...deployed, instances: remaining }, expectedGeneration: previous,
          ...(loadedConfig ? { config: loadedConfig } : {}), readBody: (id) => rawBodyStore.get(id)?.bytes,
        });
        pendingRoutes = { previous, remaining };
      }
      await pluginRouter.syncFromHost();
      mountedInstallations = pendingRoutes.remaining;
      const { previous } = pendingRoutes;
      pendingRoutes = undefined;
      await pluginHost.drain(previous);
    };
    // Both flows swap the host generation. An uninstall may not invalidate the
    // prepared generation between the durable config commit and activation.
    reloading ??= (runtime ? runtime.withActivation(reload) : reload()).finally(() => { reloading = undefined; });
    return reloading;
  }

  // Prepare the complete replacement before the store CAS. The activation
  // callback contains no await, so a request cannot see half of a revision.
  activator.prepare = async (next) => {
    const updatedModels = configureModelBindings(next, options.modelEndpoint);
    const nextWorkspaces = Object.keys(next.plugin_platform.workspaces);
    for (const workspace of nextWorkspaces.length ? nextWorkspaces : ["default"]) {
      const config = resolveWorkspacePlatformConfig(next, workspace);
      validateSlots(updatedModels, config);
      // Construction checks destination and credential transport without dialing the server.
      for (const binding of configuredMcpServers(next, workspace)) createOfficialMcpBackend(binding);
      const search = next.plugin_platform.workspaces[workspace]?.web_search;
      if (search) createPiWebSearchBackend({ baseUrl: search.searxng_base_url, workRoot: join(options.dataDir, "web-search") });
      resolveBuiltinSpecialistRoles(config.specialists.enabled_roles, config.specialists.role_overrides);
      const engine = config.engine.session_context_plugin;
      if (engine !== ContextBackend.Pi && (engine !== ContextBackend.BillionContext || !supportsBillionContextIsolation())) {
        throw createSdkError(ErrorCode.InvalidContract, "errors.context_backend_not_configured");
      }
      const policy = config.skills.optimization;
      if (policy.analyze && (policy.draft_missing || policy.propose) && !policy.model_chain) {
        throw createSdkError(ErrorCode.InvalidContract, "errors.skill_draft_model_required");
      }
    }
    const updatedOutputs = makeOutputs(next);
    updatedOutputs.mount(mountedInstallations, deployed.entries)();
    const repositories = repositoriesFor(next);
    const changed = (config: PluginPlatformConfig | undefined, routes: boolean) => digestStructured(
      Object.entries(config?.plugin_platform.workspaces ?? {}).map(([id, ws]) => [id,
        ...(routes ? [ws.webhooks, config && resolveWorkspacePlatformConfig(config, id).feedback.application_ids,
          config && resolveWorkspacePlatformConfig(config, id).feedback.tenant_ids, ws.svn_repositories, ws.p4_repositories]
          : [ws.git_repositories, ws.svn_repositories, ws.p4_repositories])]),
    );
    const updatedSources = changed(next, false) === changed(loadedConfig, false) ? sources : makeSources(next);
    const previous = pluginHost.getActiveGeneration();
    const mounted = changed(next, true) !== changed(loadedConfig, true) ? await mountConfiguredPlugins({
      host: pluginHost, config: next, stageOnly: true, deployed: { ...deployed, instances: [...mountedInstallations] },
      ...(previous ? { expectedGeneration: previous } : {}), readBody: (id) => rawBodyStore.get(id)?.bytes,
    }) : undefined;
    const staged = mounted?.staged;
    const discard = async () => { if (staged) await pluginHost.drain(staged); };
    const activateRoutes = staged ? await pluginRouter.prepareRoutes(staged).catch(async (error: unknown) => {
      await discard();
      throw error;
    }) : undefined;
    return Object.assign(() => {
      if (staged && mounted) {
        pluginHost.activatePrepared({ generation: staged, expectedGeneration: previous });
        activateRoutes?.();
        configuredWebhooks = mounted.authorized;
        sharedWebhookRoutes = mounted.sharedRoutes;
        if (previous) void pluginHost.drain(previous).catch(() => console.error("plugin_generation_drain_failed"));
      }
      activateConfig(next);
      modelBindings = updatedModels;
      outputChannels = updatedOutputs;
      sources = updatedSources;
      auditRepositories.splice(0, auditRepositories.length, ...repositories);
    }, { discard });
  };

  async function buildSkillRoutingSummary(workspaceUid: WorkspaceUid, call: Call): Promise<SkillRoutingDashboardView> {
    const config = resolveWorkspaceConfig(workspaceUid);
    const defaultPct = Math.round((loadedConfig?.plugin_platform.defaults.skills.model_routing_ratio ?? 0.75) * 100);
    const effectivePct = Math.round((config?.skills.model_routing_ratio ?? 0.75) * 100);
    const [evalList, samples, budget] = await Promise.all([
      reviewEvaluation.getToday(workspaceUid, call),
      reviewEvaluation.getSkillSamplesToday(workspaceUid, call),
      budgetLedger.getSnapshot(workspaceUid, resolveBackgroundBudgetPolicy(config?.background_budget), call),
    ]);
    const selectionRows = evalList.filter((e) => e.kind === "skill_selection");
    const routingRow = selectionRows.find((e) => e.arm === "routing");
    const rulesRow = selectionRows.find((e) => e.arm === "rules");
    const routingReviews = rulesRow?.comparable ?? 0; // when formal=routing, shadow arm is "rules"
    const rulesReviews = routingRow?.comparable ?? 0; // when formal=rules, shadow arm is "routing"
    const totalReviews = Math.max(samples.reviews, routingReviews + rulesReviews);
    const diffAudit = evalList.find((e) => e.kind === "skill_common_audit" && e.arm === "different");
    const sameAudit = evalList.find((e) => e.kind === "skill_common_audit" && e.arm === "same");
    const sameProb = config?.skills.consistent_spot_check_ratio ?? 0.1;
    const weighted = computeWeightedMissSelectionEstimate({
      diffAudited: diffAudit?.comparable ?? 0,
      diffMissed: diffAudit?.missedByBoth ?? 0,
      diffSampleProb: 1,
      sameAudited: sameAudit?.comparable ?? 0,
      sameMissed: sameAudit?.missedByBoth ?? 0,
      sameSampleProb: sameProb > 0 ? sameProb : 0.1,
    });
    const srm = checkSampleRatioMismatch({
      observedRouting: routingReviews,
      observedRules: rulesReviews,
      targetRatio: effectivePct / 100,
    });
    const selectorModel = config?.skills.routing_chain ?? config?.model_chain.primary ?? "default";
    return {
      workspaceUid,
      windowLabel: budget.utcDate,
      configVersion: runtime?.generation() ?? "file",
      routingEnabled: config?.skills.routing_enabled ?? true,
      defaultRoutingPercent: defaultPct,
      effectiveRoutingPercent: effectivePct,
      configSource: config?.sources["skills.model_routing_ratio"] ?? "default",
      totalReviews,
      uniqueChanges: samples.pinnedChanges,
      routingReviews,
      rulesReviews,
      auditedReviews: (diffAudit?.comparable ?? 0) + (sameAudit?.comparable ?? 0),
      validLabels: samples.verifiedChecks,
      costDeltaStatus: budget.unknownCostCalls > 0 ? "pending" : budget.formalSettledCalls ? "exact" : "unknown",
      srmDetected: srm.srmDetected,
      srmPValue: srm.pValue,
      ciLower95: null,
      ciUpper95: null,
      schemes: [
        {
          groupId: "rules",
          label: "rules",
          retrievalMode: "none",
          retrievalModel: "none",
          selectorModel: "none",
          reviews: rulesReviews,
          audited: 0,
          recallDeltaText: "baseline",
        },
        {
          groupId: "routing",
          label: "routing",
          retrievalMode: config?.skills.summary_generation.enabled ? "author_and_summary" : "author",
          retrievalModel: config?.skills.summary_generation.model_chain ?? "none",
          selectorModel,
          reviews: routingReviews,
          audited: (diffAudit?.comparable ?? 0) + (sameAudit?.comparable ?? 0),
          recallDeltaText: samples.pinnedChanges <= 1 ? "insufficient" : "0pp",
          insufficientEvidence: samples.pinnedChanges <= 1,
        },
      ],
      weightedMiss: {
        comparableRuns: routingReviews + rulesReviews,
        auditedRuns: (diffAudit?.comparable ?? 0) + (sameAudit?.comparable ?? 0),
        diffAudited: weighted.diffAudited,
        diffMissed: weighted.diffMissed,
        diffSampleProb: weighted.diffSampleProb,
        sameAudited: weighted.sameAudited,
        sameMissed: weighted.sameMissed,
        sameSampleProb: weighted.sameSampleProb,
        estimatedMissRate: weighted.estimatedMissRate,
      },
    };
  }

  async function buildKnowledgeComparisonSummary(workspaceUid: WorkspaceUid, call: Call): Promise<KnowledgeComparisonDashboardView> {
    const config = resolveWorkspaceConfig(workspaceUid);
    const enabledKbs = config?.knowledge.enabled_kbs ?? ["@aicr/plugin-knowledge-llm-wiki"];
    const evalList = await reviewEvaluation.getToday(workspaceUid, call);
    const updAblation = evalList.find((e) => e.kind === "knowledge_update_ablation");
    const updReview = evalList.find((e) => e.kind === "knowledge_update_review");
    const totalOpps = updAblation?.updateOpportunities ?? 0;
    const adoptedCount = updAblation?.updatesRetrieved ?? 0;
    const addedDefects = updReview?.baselineOnly ?? 0;
    const lostDefects = updReview?.candidateOnly ?? 0;
    const activeScopes = await storage.stateStore.scan<{ policyVersion: number; status: string; topK: number; rrfK: number; packing?: string; trial?: { percent: number } }>(
      { collection: "knowledge_retrieval_strategy", prefix: `${encodeURIComponent(workspaceUid)}:`, limit: 10 },
      call,
    );
    const firstPolicy = activeScopes.items[0];
    const decisions = firstPolicy ? await knowledgeRead.optimizer.listDecisions(firstPolicy.key, call) : [];
    return {
      workspaceUid,
      purpose: "code_review",
      sampleSetId: "live",
      modelLabel: config?.model_chain.primary ?? "default",
      snapshotLabel: enabledKbs.join(" · "),
      defaultBaselineId: "source_only",
      combinedSchemeId: "wiki_plus_codegraph",
      benchmarkDefectIds: [],
      schemes: [
        { schemeId: "source_only", label: "source_only", detectedDefectIds: [], totalCostMicros: null, medianLatencyMs: null, totalTokens: null },
        { schemeId: "llm-wiki", label: "Wiki", detectedDefectIds: [], totalCostMicros: null, medianLatencyMs: null, totalTokens: null },
        { schemeId: "codegraph", label: "CodeGraph", detectedDefectIds: [], totalCostMicros: null, medianLatencyMs: null, totalTokens: null },
        { schemeId: "wiki_plus_codegraph", label: "Wiki + CodeGraph", detectedDefectIds: [], totalCostMicros: null, medianLatencyMs: null, totalTokens: null },
      ],
      learningImpact: {
        status: totalOpps === 0 ? "no_applicable_opportunities" : (updReview?.comparable ?? 0) === 0 ? "insufficient_evidence"
          : addedDefects > lostDefects ? "confirmed_gain" : addedDefects < lostDefects ? "regressed" : "no_gain",
        uniqueOpportunities: totalOpps,
        adoptedCorrectlyCount: adoptedCount,
        adoptionRate: totalOpps > 0 ? Number((adoptedCount / totalOpps).toFixed(6)) : null,
        pairedAddedDefects: addedDefects,
        pairedLostDefects: lostDefects,
        pairedNetDefectDelta: addedDefects - lostDefects,
      },
      instances: enabledKbs.map((id) => ({
        backendId: id.includes("codegraph") ? "codegraph" : "llm-wiki",
        status: "active",
        version: appVersion,
      })),
      ...(firstPolicy ? {
        strategyPolicy: {
          scopeKey: firstPolicy.key,
          policyVersion: firstPolicy.value.policyVersion,
          status: firstPolicy.value.status,
          topK: firstPolicy.value.topK,
          rrfK: firstPolicy.value.rrfK,
          packing: firstPolicy.value.packing ?? "prefix",
          ...(firstPolicy.value.trial ? { canaryPercent: firstPolicy.value.trial.percent } : {}),
          decisions: decisions.map((d) => ({
            trialId: d.trialId,
            policyVersion: d.policyVersion,
            reason: d.reason,
            decidedAt: d.decidedAt,
          })),
        },
      } : {}),
    };
  }

  const workspaceFiles = workspaceStorage({
    accounting: { stateStore: storage.stateStore, configStore: storage.configStore, systemCall: makeSystemCall },
    dataDir: options.dataDir, configDir, scopeUsage: blobStore.scopeUsage, now,
    ...(options.configPath && { configPath: options.configPath }),
  });
  const usage = workspaceUsage(storage.stateStore, workspaceFiles, now, () => configuredAt);
  const adminObservability = createAdminObservabilityService({
    stateStore: storage.stateStore,
    overviewRuns: usage.overviewRuns,
    get configuredAt() { return configuredAt; },
    queue: storage.queue,
    pipeline,
    budgetLedger,
    modelCapacity,
    get platformConfig() { return loadedConfig; },
    resolveWorkspaceConfig,
    listMountedRoutes: (workspaceUid, call, context) => inventory.listMountedRoutes(workspaceUid, call, context),
    get sharedWebhookRoutes() { return sharedWebhookRoutes; },
    getActiveGeneration: async () => runtime?.generation() ?? null,
    isDraining: () => draining,
    reviewWorkers,
    storageBackend: storageConfig?.backend ?? "sqlite",
    now,
  });
  ingressHooks.record = (event) => adminObservability.recordIngressEvent(event, makeSystemCall());
  ingressHooks.sweep = async (call) => { await adminObservability.sweepIngressEvents(call); };

  const operations = createOperations({
    hookPerformance, hookTrials, timelineStore, authorizer: auth.authorizer,
    knowledgeRecovery: configureKnowledgeRecovery({ ...maintenanceOptions, queue: storage.queue }),
    stateStore: storage.stateStore, now, observations, feedback, diagnostics, resolveWorkspaceConfig, knowledgeAudit,
    skillDrafts, search: repositorySearch, repositories: (workspace) => Object.keys(loadedConfig?.plugin_platform.workspaces[workspace]?.git_repositories ?? {}),
  });
  const inventory = createPluginInventory({
    host: pluginHost, installations, mounted: () => mountedInstallations,
    routes: () => pluginRouter.listMountedRoutes(), shared: () => sharedWebhookRoutes, webhooks: () => configuredWebhooks,
  });
  const adminControlPlane = createAdminControlPlaneHandler({
    operations, audit: diagnostics.audit,
    configStore: storage.configStore,
    runtimeConfig: runtime?.admin ?? {
      generation: () => null,
      async handle() { throw createSdkError(ErrorCode.Denied, "errors.config_baseline_required"); },
    },
    stateStore: storage.stateStore,
    authenticator: auth.authenticator,
    sessionManager: adminSessions,
    configBaselineVersion: loadedConfig?.plugin_platform.schema_version ?? "1.0.0",
    listKnownWorkspaces: () => knownWorkspaces,
    requestVerifier: auth.requestVerifier,
    authorizer: auth.authorizer,
    getOverview: adminObservability.getOverview,
    getGlobalOverview: adminObservability.getGlobalOverview,
    listWorkspaces: (authWs, principal) => adminObservability.listWorkspaces(authWs, principal),
    workspaceRuns: usage.listRuns,
    workspacePage: async (allowed, principal, query, call) => {
      const config = loadedConfig;
      const summaries = await adminObservability.listWorkspaces(allowed, principal, false);
      const global = principal.scopes.includes("platform_admin") &&
        Object.keys(config?.plugin_platform.workspaces ?? {}).every((id) => allowed.includes(id));
      return usage.page(summaries, config, query, global, call);
    },
    getModels: (ws, authWs) => adminObservability.getModelsView(ws, authWs),
    listEvents: adminObservability.listIngressEvents,
    queueOps: {
      inspect: adminObservability.getQueueView,
      ...(storage.queue.retryDeadJob ? { retryDeadJob: (input, call) => storage.queue.retryDeadJob!(input, call) } : {}),
      ...(storage.queue.cancelJob ? { cancelJob: (input, call) => storage.queue.cancelJob!(input, call) } : {}),
    },
    getSkillRoutingSummary: buildSkillRoutingSummary,
    getKnowledgeComparison: (ws, _baseline, call) => buildKnowledgeComparisonSummary(ws, call),
    knowledgeVersions: {
      async list(_ws, entryId, scope, call) {
        const latest = await wiki.store.readLatest({ scope, id: entryId }, call);
        if (!latest) return [];
        const versions = [];
        for (let v = 1; v <= latest.version; v++) {
          const item = await wiki.store.readVersion({ scope, id: entryId, version: v }, call);
          if (item) versions.push(item);
        }
        return versions;
      },
      async restore(_ws, entryId, scope, targetVersion, call) {
        const current = await wiki.store.readLatest({ scope, id: entryId }, call);
        const target = await wiki.store.readVersion({ scope, id: entryId, version: targetVersion }, call);
        if (!current || !target) throw createSdkError(ErrorCode.NotFound, "errors.knowledge_restore_version_missing");
        return wiki.store.commit({
          operationId: `admin-restore:${scope}:${entryId}:v${targetVersion}:${now()}`,
          expectedVersion: current.version,
          inputDigest: digestStructured({ restore: targetVersion, entryId }),
          payload: { ...target, createdAt: now() },
        }, call);
      },
    },
    listPlugins: inventory.listPlugins,
    listMountedRoutes: inventory.listMountedRoutes,
    pluginData: {
      describe: installations.describe,
      preview: (input, call) => installations.preview(input, mountedInstallations, call),
      operation: installations.operation,
      async uninstall(input, call) {
        const result = await installations.uninstall(input, mountedInstallations, call);
        void refreshPluginInstallations().catch(() => {});
        return result;
      },
    },
    getEffectiveConfig: resolveWorkspaceConfig,
    listTemplates: () => adminObservability.listTemplates(),
    skillSuggestions: skillDrafts,
    getBudgetSummary: () => ({
      formal: "$0.00",
      limit: "$0.00",
      settled: "$0.00",
      reserved: "$0.00",
    }),
    getBudgetReservations: (workspaceUid, call, filter) => {
      const ledger = filter.account === "diagnosis" ? diagnosisLedger :
        filter.account === "knowledge" ? budgetLedger.forKnowledge("unlimited") : budgetLedger;
      return ledger.listReservations(workspaceUid,
        resolveBackgroundBudgetPolicy(resolveWorkspaceConfig(workspaceUid)?.background_budget).currency, call, filter);
    },
    getRetentionSummary: (workspaceUid) => ({
      pending: 0,
      verified: 0,
      days: reviewRetentionDays(workspaceUid),
    }),
    async getWorkspaceOperations(workspaceUid, call) {
      const config = resolveWorkspaceConfig(workspaceUid);
      const [budget, purge, evaluation, audits, capacity, skillEvaluationSamples, skillRouting, knowledgeComparison] = await Promise.all([
        budgetLedger.getSnapshot(workspaceUid, resolveBackgroundBudgetPolicy(config?.background_budget), call),
        pluginDataManager.getPurgeSummary(call),
        reviewEvaluation.getToday(workspaceUid, call),
        knowledgeAudit.getProgress(workspaceUid, call),
        modelCapacity.getSnapshot(workspaceUid, config?.background_budget.model_slots ?? DEFAULT_WORKSPACE_MODEL_SLOTS, call),
        reviewEvaluation.getSkillSamplesToday(workspaceUid, call),
        buildSkillRoutingSummary(workspaceUid, call),
        buildKnowledgeComparisonSummary(workspaceUid, call),
      ]);
      const disk = await statfs(options.dataDir).catch(() => undefined);
      return { budget, knowledgeBudgetMode: config?.knowledge.budget_mode ?? "unlimited", ...(disk ? { disk: { totalBytes: disk.blocks * disk.bsize, availableBytes: disk.bavail * disk.bsize } } : {}),
        retention: { ...purge, days: config?.retention.plugin_uninstall_days ?? 7 }, evaluation, audits,
        modelCapacity: capacity, skillEvaluationSamples, skillRouting, knowledgeComparison };
    },
    tokenAudience: "admin-api",
  });

  const handleHealth = createHealthHandler({
    dataDir: options.dataDir,
    schemaVersion: "platform-v1",
    configLoaded: () => loadedConfig !== undefined,
    configuredWorkspaces: () => (loadedConfig ? Object.keys(loadedConfig.plugin_platform.workspaces) : []),
    registeredPlugins: inventory.registeredPlugins,
    mountedRoutes: () => pluginRouter.listMountedRoutes(),
    isDraining: () => draining,
  });

  const router = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = parsed.pathname;

    if (req.method === "GET" && pathname === "/healthz" && await handleHealth(pathname, res)) {
      return;
    }

    try {
      await refreshConfig();
    } catch {
      sendJson(res, 503, { code: "configuration_unavailable", ready: false });
      return;
    }

    if (req.method === "GET" && pathname === "/readyz" && await handleHealth(pathname, res)) return;

    // All external platform webhooks, IM callbacks & VCS hooks are dynamically mounted by plugins:
    if (await pluginRouter.handle(req, res)) {
      return;
    }

    if (pathname === "/metrics" || pathname === "/api/admin/runs" || pathname.startsWith("/api/admin/runs/")) {
      await liveDetails(req, res);
      return;
    }

    if (pathname === "/api/reviews" || pathname.startsWith("/api/reviews/")) {
      await machineApi(req, res);
      return;
    }

    if (pathname === "/" || pathname === "/admin" || pathname === "/favicon.svg" || DASHBOARD_ASSETS.has(pathname) || pathname.startsWith("/api/admin/")) {
      await adminControlPlane(req, res);
      return;
    }

    sendJson(res, 404, { code: "NOT_FOUND", message: "route_not_found" });
  };

  const server: Server = createServer((req, res) => {
    void router(req, res).catch(() => {
      if (!res.headersSent) {
        sendJson(res, 500, { code: "INTERNAL_ERROR" });
      }
    });
  });

  const bindHost = options.host ?? "127.0.0.1";
  const port = await listenHttp(server, bindHost, options.port);
  const url = `http://${bindHost}:${port}`;
  backgroundWorker.start();
  for (const worker of workers) worker.start();

  let stopped = false;

  return {
    server,
    url,
    port,
    dbPath,
    schemaVersion: "platform-v1",
    get platformConfig() { return loadedConfig; },
    resolveWorkspaceConfig,
    pluginHost,
    pluginRouter,
    backgroundWorker,
    rawBodyStore,
    syncPluginRoutes: () => pluginRouter.syncFromHost(),
    pipeline,
    timelineStore,
    pluginDataManager,
    wiki,
    codegraph,
    observability,
    auth,
    storage,
    blobStore,
    async beginDrain(): Promise<void> {
      draining = true;
      await stopWorkers();
    },
    async stop(): Promise<void> {
      if (stopped) return;
      stopped = true;
      draining = true;
      await stopWorkers();
      if (server.listening) {
        await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
      }
      await hookTrials.flush();
      await workspaceFiles.stop();
      await pluginHost.dispose();
      await Promise.all([storage.close(), observability.shutdown()]);
    },
  };
}

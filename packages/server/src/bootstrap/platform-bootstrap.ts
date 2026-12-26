import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";

import { createAdminControlPlaneHandler, createAdminSessionManager, DASHBOARD_ASSETS } from "@aicr/dashboard";
import { makeSourceRef, reconcileTemporaryScopes, sweepTemporaryKnowledge } from "@aicr/knowledge";
import { createLocalAuthBundle, type LocalAuthConfig } from "@aicr/plugin-auth-local";
import { createBillionContextRecallTools, prepareBillionContextCandidate, supportsBillionContextIsolation } from "@aicr/plugin-context-billion-context";
import { createPiAgentEngine } from "@aicr/plugin-engine-pi";
import { createHost, type PluginHost } from "@aicr/plugin-host";
import { createCodeGraphPlugin } from "@aicr/plugin-knowledge-codegraph";
import { createLlmWikiBundle } from "@aicr/plugin-knowledge-llm-wiki";
import { BUILTIN_SPECIALIST_ROLES, TARGETED_SUBAGENT_ROLES, createDagPlanner, createRootCauseJoiner, readBuiltinSpecialistPrompt } from "@aicr/plugin-policy-specialists";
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
import { PluginDataAction, PluginDataPermission, type AdminContributionView, type KnowledgeComparisonDashboardView, type SkillRoutingDashboardView } from "@aicr/plugin-sdk/browser";
import { ContextBackend, DEFAULT_CONTEXT_EXECUTION_CONFIG } from "@aicr/plugin-sdk/context";
import { HttpRequestBody } from "@aicr/plugin-sdk/contracts/ingress";
import { DEFAULT_SKILL_ROUTE_CONFIG, type SkillSummaryRetention } from "@aicr/plugin-sdk/skills";
import { createFilesystemBlobStore } from "@aicr/plugin-storage-filesystem";
import { createPostgresStorageBundle } from "@aicr/plugin-storage-postgres";
import { createSqliteStorageBundle } from "@aicr/plugin-storage-sqlite";
import { createObservabilityBundle } from "@aicr/plugin-telemetry-observability";
import { createPinnedFileTools } from "@aicr/plugin-tools-files";
import { addReadOnlyMcpTools, addSearchTools, createControlledWebSearchTool, createPiWebSearchBackend, createPinnedCodeSearchTool } from "@aicr/plugin-tools-search-and-mcp";
import {
  checkSampleRatioMismatch,
  computeWeightedMissSelectionEstimate,
  AgentResourceManager,
  createMachineApiHandler,
  REVIEW_DETAIL_COLLECTIONS,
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
  createQueueWorker,
  loadPluginPlatformConfig,
  LoopGuardLedger,
  PluginDataManager,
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
import { createBackgroundWorker, type BackgroundWorkerHandle } from "../workers/background-worker.js";
import { createBudgetedBackgroundModel } from "../workers/budgeted-model.js";
import { configureKnowledgeAudit, type AuditRepository } from "../workers/knowledge-audit.js";
import { configureKnowledgeMaintenance } from "../workers/knowledge-maintenance.js";
import { configureKnowledgeRead } from "../workers/knowledge-read.js";
import { configureReviewEvaluation } from "../workers/review-evaluation.js";
import { configureSkillDrafts } from "../workers/skill-drafts.js";
import { configureSkillSummaryRefresh } from "../workers/skill-summary-refresh.js";
import { createAdminObservabilityService } from "./admin-observability.js";
import { configureOutputChannels } from "./output-channels.js";
import { scoreWithHostedPlugins } from "./hosted-knowledge-scorer.js";
import { configureModelBindings, type ModelEndpointOptions } from "./model-bindings.js";
import { configureRevisionSources } from "./revision-sources.js";
import { configureRepositorySearch } from "./repository-search.js";
import { configureReviewToolHooks } from "./review-tool-hooks.js";
import { configuredReviewOperators, createReviewOperatorConfirmation } from "./review-operator.js";
import { mountConfiguredPlugins } from "./configured-plugins.js";
import { loadTrustedDeploymentPlugins } from "./plugin-artifacts.js";
import { mountDatasetBlobs } from "./plugin-dataset-blobs.js";
import { canUninstallTrigger, createPluginInstallations } from "./plugin-installations.js";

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
  readonly modelEndpoint: ModelEndpointOptions;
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
  readonly platformConfig?: PluginPlatformConfig;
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

const BUILTIN_ADMIN_PLUGINS: readonly AdminContributionView[] = [
  {
    pluginId: "@aicr/plugin-storage-sqlite",
    version: "1.1.0",
    fields: [{ key: "dbPath", kind: "text", labelKey: "fields.dbPath", required: true }],
    cards: [],
    actions: [],
  },
  {
    pluginId: "@aicr/plugin-storage-filesystem",
    version: "1.1.0",
    fields: [{ key: "rootDir", kind: "text", labelKey: "fields.rootDir", required: true }],
    cards: [],
    actions: [],
  },
  {
    pluginId: "@aicr/plugin-knowledge-llm-wiki",
    version: "1.1.0",
    fields: [],
    cards: [],
    actions: [],
  },
  {
    pluginId: "@aicr/plugin-knowledge-codegraph",
    version: "1.1.0",
    fields: [],
    cards: [],
    actions: [],
  },
  {
    pluginId: "@aicr/plugin-output-http",
    version: "1.1.0",
    fields: [{ key: "destination", kind: "text", labelKey: "fields.destination", required: true }],
    cards: [],
    actions: [],
  },
  {
    pluginId: "@aicr/plugin-telemetry-observability",
    version: "1.1.0",
    fields: [],
    cards: [],
    actions: [],
  },
];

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
  const loadedConfig =
    options.platformConfig ??
    (options.configPath ? await loadPluginPlatformConfig(options.configPath) : undefined);
  const configDir = options.configPath ? dirname(options.configPath) : process.cwd();
  const reviewOperators = [...options.auth.users, ...configuredReviewOperators(loadedConfig)];
  if (new Set(reviewOperators.map(({ username }) => username)).size !== reviewOperators.length) {
    throw createSdkError(ErrorCode.Conflict, "errors.skill_operator_name_duplicate");
  }
  const resolveWorkspaceConfig = (workspaceId: string): EffectiveWorkspacePlatformConfig | undefined =>
    loadedConfig ? resolveWorkspacePlatformConfig(loadedConfig, workspaceId) : undefined;
  for (const workspace of new Set(["default", ...Object.keys(loadedConfig?.plugin_platform.workspaces ?? {})])) {
    const policy = resolveWorkspaceConfig(workspace)?.skills.optimization;
    if (policy?.analyze && (policy.draft_missing || policy.propose) && !policy.model_chain) {
      throw createSdkError(ErrorCode.InvalidContract, "errors.skill_draft_model_required", { args: { workspace } });
    }
  }
  const telemetryConfig = loadedConfig?.plugin_platform.telemetry;
  const telemetryToken = telemetryConfig?.token_env ? process.env[telemetryConfig.token_env]?.trim() : undefined;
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
    const roles = (config?.enabled_roles ?? []).map((id) => {
      const role = BUILTIN_SPECIALIST_ROLES.find((candidate) => candidate.roleId === id);
      if (!role || (role.mode === "shadow" && role.executor !== "single_model")) {
        throw new Error(`Unsupported specialist for workspace ${workspaceId}: ${id}`);
      }
      return role;
    });
    return { roles, maxParallel: config?.max_parallel ?? 4, chainModels: config?.chain_models ?? {} };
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
  for (const workspaceId of ["default", ...Object.keys(loadedConfig?.plugin_platform.workspaces ?? {})]) {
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
  const pluginHost = createHost({ now });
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

  const vcs = configureRevisionSources({
    ...(loadedConfig ? { config: loadedConfig } : {}), configDir, dataDir: options.dataDir,
    ...(options.repositories ? { repositories: options.repositories } : {}),
    now,
  });

  const modelBindings = configureModelBindings(loadedConfig, options.modelEndpoint);
  const { modelProvider, modelPrice } = modelBindings;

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
    detailCollections: REVIEW_DETAIL_COLLECTIONS,
    onSetRunScopeExpiry: (scope, exp) => blobStore.keyService.shortenScopeExpiry(scope, exp),
    onDestroyRunScope: (scope) => blobStore.keyService.revokeAndDestroyScopeKey(scope),
    authorizeContentScope: (scope, call) => skillRefresh.selection.assertAccess(scope, call),
  });

  const budgetLedger = new BackgroundBudgetLedger(storage.stateStore, now);
  const modelCapacity = new ModelCapacityLedger(storage.stateStore, loadedConfig?.plugin_platform.model_slots ?? DEFAULT_DEPLOYMENT_MODEL_SLOTS, now);
  const auditRepositories: AuditRepository[] = [];
  for (const [workspace, binding] of Object.entries(loadedConfig?.plugin_platform.workspaces ?? {})) {
    for (const [kind, repositories] of [
      ["git", binding.git_repositories], ["svn", binding.svn_repositories], ["p4", binding.p4_repositories],
    ] as const) {
      for (const repo of Object.keys(repositories ?? {})) auditRepositories.push({ workspaceUid: workspace as WorkspaceUid, repo, kind });
    }
  }
  const knowledgeAudit = configureKnowledgeAudit({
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
    resolveConfig: resolveWorkspaceConfig, resources: resourceManager, summaries: skillSummaries,
    retentionBackends: [skillSummaryRetentionBackend],
    isAuthorized: (workspace) => pluginHost.isAuthorized(workspace),
    bindingDigest: vcs.bindingDigest, source: vcs.source, stateStore: storage.stateStore, queue: storage.queue,
    modelProvider, budgetLedger, modelCapacity, modelPrice, now,
  });
  const evaluationModel = (workspaceUid: WorkspaceUid, config: EffectiveWorkspacePlatformConfig,
    beforeSend?: (call: Call) => void | Promise<void>, purpose: "evaluation" | "experiment" = "evaluation") => createBudgetedBackgroundModel({
    workspaceUid, purpose, config: config.background_budget, stateStore: storage.stateStore,
    modelProvider, budgetLedger, modelCapacity, modelPrice, now, ...(beforeSend ? { beforeSend } : {}),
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
    backgroundModel(workspaceUid) {
      const config = resolveWorkspaceConfig(workspaceUid);
      if (!config?.skills.routing_enabled || !config.skills.model_routing_ratio || !config.skills.shadow_selection_ratio) return undefined;
      return evaluationModel(workspaceUid, config);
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
    specialistModel(workspaceUid, study) {
      const config = resolveWorkspaceConfig(workspaceUid);
      if (!config?.specialists.enabled_roles.includes(study.roleId)) return undefined;
      const model = config.specialists.chain_models[study.chain];
      const allowed = model ? [model] : [config.model_chain.primary, ...config.model_chain.fallbacks];
      return allowed.includes(study.modelRef) ? evaluationModel(workspaceUid, config) : undefined;
    },
    knowledgeAuditModel(workspaceUid, modelRef, revision, authorize) {
      const config = resolveWorkspaceConfig(workspaceUid);
      if (!config?.knowledge.evaluation.agreement_audit_percent || config.knowledge.evaluation.audit_chain !== modelRef) return undefined;
      modelBindings.assertRevision(workspaceUid, revision);
      return evaluationModel(workspaceUid, config, (call) => {
        modelBindings.assertRevision(workspaceUid, revision);
        authorize(call);
      });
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

  const outputChannels = configureOutputChannels({
    ...(loadedConfig ? { config: loadedConfig } : {}),
    configDir,
    stateStore: storage.stateStore,
    host: pluginHost,
    assertInstalled: (installationId, call) => installations.requireActive(installationId, call),
    readReport: (resultRef, call) => pipeline.readCommittedReport(resultRef, call),
    ...(options.outputDestination ? { injectedDestination: options.outputDestination } : {}),
    now,
  });
  const tgrepExecutable = loadedConfig?.plugin_platform.host.tgrep_executable;
  const repositorySearch = configureRepositorySearch({
    ...(tgrepExecutable ? { executable: tgrepExecutable } : {}),
    configDir, dataDir: options.dataDir, stateStore: storage.stateStore, vcs, now, makeCall: makeSystemCall,
    isEnabled: (workspace) => resolveWorkspaceConfig(workspace)?.tgrep_enabled ?? true,
    isAuthorized: (workspace) => pluginHost.isAuthorized(workspace),
  });
  const toolHooks = configureReviewToolHooks(pluginHost);
  const resolveExternalToolsRevision = (workspaceUid: WorkspaceUid) => {
    const workspace = loadedConfig?.plugin_platform.workspaces[workspaceUid];
    if (!workspace?.web_search && !Object.keys(workspace?.mcp_servers ?? {}).length) return undefined;
    return digestStructured([workspace?.mcp_servers ?? {}, workspace?.web_search ?? null]);
  };
  const pipeline: ReviewPipeline = new ReviewPipeline({
    createAgentEngine: ({ contextBackend: binding, authorizeContextRead, scopeSessionTools, ...engine }) => {
      if (binding === ContextBackend.BillionContext) {
        return createPiAgentEngine({ ...engine, contextBackend: binding, prepareContextCandidate: prepareBillionContextCandidate,
          createContextTools: (getBranch, requestCompaction) =>
            scopeSessionTools(createBillionContextRecallTools(getBranch, authorizeContextRead, requestCompaction)) });
      }
      if (binding !== ContextBackend.Pi) throw createSdkError(ErrorCode.InvalidContract, "errors.context_backend_not_configured", { args: { binding } });
      return createPiAgentEngine(engine);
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
    resolveModelChain(workspaceUid) {
      const chain = resolveWorkspaceConfig(workspaceUid)?.model_chain;
      return chain ? { primary: chain.primary, fallbacks: chain.fallbacks,
        rateLimitPools: { ...modelBindings.pools(workspaceUid), ...chain.rate_limit_pools },
        maxAttempts: chain.retry.max_attempts } : undefined;
    },
    pinModelBindings: modelBindings.pin,
    assertModelBindings: modelBindings.assertRevision,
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
    scheduleKnowledgeEvaluation: reviewEvaluation.scheduleKnowledge,
    scheduleSpecialistShadows: reviewEvaluation.scheduleSpecialistShadows,
    skillEvaluation: reviewEvaluation.skills,
    comparisonModel(run) {
      const config = resolveWorkspaceConfig(run.workspaceUid);
      return config ? evaluationModel(run.workspaceUid, config) : undefined;
    },
    scheduleComparisonResult: reviewEvaluation.scheduleComparisonResult,
    scheduleUnavailableComparison: reviewEvaluation.scheduleUnavailableComparison,
    skillSelection: skillRefresh.selection,
    readVcsBody: vcs.readBody,
    modelProvider,
    pinIndexedSearch: repositorySearch.pin,
    pinToolHooks: toolHooks.pin,
    openToolHooks: toolHooks.open,
    resolveExternalToolsRevision,
    allowManualSkill: (workspace) => reviewOperators.some(({ disabled, role, workspaces }) =>
      !disabled && (role === "platform_admin" || (role !== "workspace_viewer" && workspaces.includes(workspace)))) && pluginHost.isAuthorized(workspace),
    isWorkspaceAuthorized: (workspace) => pluginHost.isAuthorized(workspace),
    createToolsForRun: (revisions, workspaceUid, indexedSearchBinding) => {
      const source = vcs.toolsFor(revisions);
      const bundle = createPinnedFileTools({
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
        assertExternalToolAccess(call);
        await storage.stateStore.commit({ preconditions: [], mutations: [] }, call);
        assertExternalToolAccess(call);
      };
      const mcpServers = Object.entries(loadedConfig?.plugin_platform.workspaces[workspaceUid]?.mcp_servers ?? {}).map(([serverId, binding]) => {
        const token = binding.token_env ? process.env[binding.token_env]?.trim() : undefined;
        if (binding.token_env && !token) throw createSdkError(ErrorCode.Denied, "errors.mcp_credential_missing", { args: { serverId } });
        return {
          serverId, url: binding.endpoint, approvedTools: binding.tools, maxResponseBytes: binding.max_response_bytes,
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          beforeRequest: beforeExternalRequest,
        };
      });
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
      resolveResourceConfig: (workspaceUid) => resolveWorkspacePlatformConfig(loadedConfig, workspaceUid).agent_resources,
      resolveTrustedIntegrationRef: (workspaceUid) => resolveWorkspacePlatformConfig(loadedConfig, workspaceUid).knowledge.trusted_integration_ref,
      resolveSkillRouting(workspaceUid) {
        const config = resolveWorkspacePlatformConfig(loadedConfig, workspaceUid).skills;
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
    maintainKnowledge: configureKnowledgeMaintenance({
      resolveConfig: resolveWorkspaceConfig, stateStore: storage.stateStore, wiki,
      source: vcs.source, readBody: vcs.readBody, modelProvider, budgetLedger, modelCapacity, modelPrice,
      authorize(run, call) {
        modelBindings.assertRevision(run.workspaceUid, run.modelBindingsRevision);
        const binding = vcs.bindingDigest(run.revisions, call);
        if (!pluginHost.isAuthorized(call.scope.workspaceId) || (run.knowledgePlan && run.knowledgePlan.binding !== binding)) {
          throw createSdkError(ErrorCode.Denied, "errors.knowledge_binding_changed");
        }
        return binding;
      },
      now,
    }),
    ...outputChannels.resolution,
    timelineStore,
    telemetry: observability.telemetry,
    budgetLedger,
    loopGuard,
    ...(loadedConfig ? { resolveGuardConfig: (workspaceUid) => resolveWorkspacePlatformConfig(loadedConfig, workspaceUid).loop_guard } : {}),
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
  const knownWorkspaces = ["default", ...Object.keys(loadedConfig?.plugin_platform.workspaces ?? {})];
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
    sweepIngressEvents: async (call) => { await ingressHooks.sweep?.(call); },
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
  const workers = [
    ...Array.from({ length: reviewWorkers }, () => createQueueWorker(
      (holderId) => pipeline.processNextJob(holderId), () => console.error("review_queue_worker_failed"),
    )),
    createQueueWorker((holderId) => pipeline.processNextDelivery(holderId), () => console.error("delivery_queue_worker_failed")),
    createQueueWorker((holderId) => pipeline.processNextJob(holderId, "comparison"), () => console.error("review_comparison_worker_failed")),
    createQueueWorker((holderId) => pipeline.processNextKnowledgeMaintenance(holderId), () => console.error("review_knowledge_worker_failed")),
    createQueueWorker((holderId) => knowledgeRead.processNext(holderId, makeSystemCall()), () => console.error("knowledge_codegraph_worker_failed")),
    createQueueWorker((holderId) => skillRefresh.processNext(holderId, makeSystemCall()), () => console.error("skill_summary_worker_failed")),
    createQueueWorker((holderId) => reviewEvaluation.processNext(holderId, makeSystemCall()), () => console.error("review_evaluation_worker_failed")),
    createQueueWorker((holderId) => knowledgeAudit.processNext(holderId, makeSystemCall()), () => console.error("knowledge_audit_worker_failed")),
  ];
  const stopWorkers = () => Promise.all([backgroundWorker.stop(), ...workers.map((worker) => worker.stop())]);

  const machineApi = createMachineApiHandler({
    pipeline,
    requestVerifier: auth.requestVerifier,
    timelineStore,
    tokenAudience: "machine-api",
  });

  const liveDetails = createLiveDetailsHandler({
    timelineStore,
    requestVerifier: auth.requestVerifier,
    authorizer: auth.authorizer,
    authenticateRequest: (req, call) => adminSessions.authenticateRequest(req, call),
    enforceCsrf: (req, authMode) => adminSessions.enforceCsrf(req, authMode),
    listRuns: (workspaceUid, principal, cursor) => pipeline.listRuns(workspaceUid, principal, cursor),
    async getRunSummary(runId, workspaceUid, principal, call) {
      const { run, deliveries } = await pipeline.getRun(runId, workspaceUid, principal);
      const finishedAt = run.report?.committedAt;
      const expiresAt = finishedAt ? await timelineStore.retentionCutoff(runId, finishedAt, call) : undefined;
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
        snapshot: run.resourceSnapshot ? {
          manifestId: run.resourceSnapshot.manifest.id,
          pins: run.resourceSnapshot.manifest.pins,
          assetCount: run.resourceSnapshot.assets.length,
          gaps: run.resourceSnapshot.gaps ?? [],
        } : null,
        report: run.report ?? null,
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

  const { configuredWebhooks, sharedWebhookRoutes, deployedInstances, deployed } = await (async () => {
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
        const workspaceUid = targetWs as unknown as WorkspaceUid;
        const principal = allowedRepositories && ctx.route.authMode !== "none"
          ? { ...ctx.principal, scopes: [...ctx.principal.scopes, "review:create", `workspace:${workspaceUid}`] }
          : ctx.principal;
        const res = await pipeline.submitReview({
          workspaceUid,
          principal,
          ingress: call,
          ...(ingressInstallation ? { ingressInstallation } : {}),
          intent: allowedRepositories && intent.operationId ? { ...intent, operationId: ctx.envelope.bodyRef.digest } : intent,
          targetRef: {
            ...(intent.baseRef ? { base: intent.baseRef } : {}),
            head: intent.headRef,
            ...(intent.isFork !== undefined ? { isFork: intent.isFork } : {}),
          },
        });
        runIds.push(res.runId);
        if (!res.deduplicated) deduplicatedAll = false;
      }
      return {
        id: runIds[0] ?? call.operationId,
        operationId: call.operationId,
        state: "confirmed",
        at: now(),
        digest: digestStructured({ runIds }),
        ...(deduplicatedAll ? { reasonCode: "deduplicated" } : {}),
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
    reloading ??= (async () => {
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
    })().finally(() => { reloading = undefined; });
    return reloading;
  }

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
      configVersion: (await storage.configStore.history(undefined, call)).items[0]?.generation ?? "v1",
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
        version: "1.1.0",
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

  const adminObservability = createAdminObservabilityService({
    stateStore: storage.stateStore,
    queue: storage.queue,
    pipeline,
    budgetLedger,
    modelCapacity,
    ...(loadedConfig ? { platformConfig: loadedConfig } : {}),
    resolveWorkspaceConfig,
    listMountedRoutes: () => pluginRouter.listMountedRoutes(),
    sharedWebhookRoutes,
    getActiveGeneration: async (call) => (await storage.configStore.history(undefined, call)).items[0]?.generation ?? null,
    isDraining: () => draining,
    reviewWorkers,
    storageBackend: storageConfig?.backend ?? "sqlite",
    now,
  });
  ingressHooks.record = (event) => adminObservability.recordIngressEvent(event, makeSystemCall());
  ingressHooks.sweep = async (call) => { await adminObservability.sweepIngressEvents(call); };

  const adminControlPlane = createAdminControlPlaneHandler({
    configStore: storage.configStore,
    stateStore: storage.stateStore,
    authenticator: auth.authenticator,
    sessionManager: adminSessions,
    configBaselineVersion: loadedConfig?.plugin_platform.schema_version ?? "1.0.0",
    listKnownWorkspaces: () => knownWorkspaces,
    requestVerifier: auth.requestVerifier,
    authorizer: auth.authorizer,
    getOverview: (ws, principal, authWs, call) => adminObservability.getOverview(ws, principal, authWs, call),
    listWorkspaces: (authWs, principal) => adminObservability.listWorkspaces(authWs, principal),
    getModels: (ws, authWs) => adminObservability.getModelsView(ws, authWs),
    listEvents: (input, call) => adminObservability.listIngressEvents({
      workspaceUid: input.workspaceUid,
      includeAllWorkspaces: input.workspaceUid === "default",
      allowedWorkspaces: input.authorizedWorkspaces,
      ...(input.status ? { status: input.status } : {}),
      ...(input.limit ? { limit: input.limit } : {}),
      ...(input.cursor ? { cursor: input.cursor } : {}),
    }, call),
    queueOps: {
      inspect: ({ workspaceUid, canManage, status, limit }, call) =>
        adminObservability.getQueueView(workspaceUid, canManage, status, limit, call),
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
    async listPlugins(workspaceUid, call) {
      if (!call) return BUILTIN_ADMIN_PLUGINS;
      const scoped = mountedInstallations.filter(({ workspaceId, instanceId }) =>
        workspaceUid === String(workspaceId) && pluginHost.isAuthorized(workspaceId, instanceId));
      const views = await Promise.all(scoped.map(async (instance) => {
        const { manifest, instanceId, installationId } = instance;
        const record = await installations.describe(installationId, call);
        const actions = canUninstallTrigger(instance, mountedInstallations) ? [{
          id: PluginDataAction.Uninstall, labelKey: "plugins.preview_uninstall", permission: PluginDataPermission.Uninstall,
          requiresPreview: true, dangerous: true,
        }] : [];
        return record.status === "active"
          ? [{ pluginId: manifest.id, instanceId, installationId, version: manifest.version, fields: [], cards: [], actions }]
          : [];
      }));
      return [...BUILTIN_ADMIN_PLUGINS, ...views.flat()];
    },
    async listMountedRoutes(workspaceUid, call, context) {
      const scopeMode = context?.scope ?? "all";
      const allowedWs = new Set(context?.authorizedWorkspaces ?? [workspaceUid]);
      const routes = pluginRouter.listMountedRoutes().filter((route) => {
        const isShared = sharedWebhookRoutes.has(`${route.workspaceId}/${route.instanceId}`);
        if (isShared) return true;
        if (scopeMode === "workspace") return String(route.workspaceId) === workspaceUid;
        return allowedWs.has(String(route.workspaceId));
      });
      return (await Promise.all(routes.map(async (route) => {
        const id = installedRoutes.get(`${route.workspaceId}/${route.instanceId}`);
        if (id) {
          // Describe each route's installation within its owning workspace scope,
          // because scope=all aggregates routes across all authorized workspaces.
          const routeCall: Call = {
            ...call,
            scope: {
              ...call.scope,
              workspaceId: route.workspaceId,
              workspaceUid: String(route.workspaceId) as WorkspaceUid,
            },
          };
          try {
            if ((await installations.describe(id, routeCall)).status !== "active") return [];
          } catch {
            return [];
          }
        }
        const isShared = sharedWebhookRoutes.has(`${route.workspaceId}/${route.instanceId}`);
        return [{
          method: route.method,
          path: route.path,
          workspaceId: String(route.workspaceId),
          instanceId: String(route.instanceId),
          contributionId: String(route.contributionId),
          authMode: route.authMode,
          scope: isShared ? "shared" as const : "workspace" as const,
        }];
      }))).flat();
    },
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
      return { budget, retention: { ...purge, days: config?.retention.plugin_uninstall_days ?? 7 }, evaluation, audits,
        modelCapacity: capacity, skillEvaluationSamples, skillRouting, knowledgeComparison };
    },
    tokenAudience: "admin-api",
  });

  const handleHealth = createHealthHandler({
    schemaVersion: "platform-v1",
    configLoaded: () => loadedConfig !== undefined,
    configuredWorkspaces: () => (loadedConfig ? Object.keys(loadedConfig.plugin_platform.workspaces) : []),
    registeredPlugins: () => BUILTIN_ADMIN_PLUGINS.map((p) => p.pluginId),
    mountedRoutes: () => pluginRouter.listMountedRoutes(),
    isDraining: () => draining,
  });

  const router = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = parsed.pathname;

    if (req.method === "GET" && handleHealth(pathname, res)) {
      return;
    }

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
    void router(req, res).catch((err: unknown) => {
      if (!res.headersSent) {
        sendJson(res, 500, { code: "INTERNAL_ERROR", message: err instanceof Error ? err.message : String(err) });
      }
    });
  });

  const bindHost = options.host ?? "127.0.0.1";
  const bindPort = options.port ?? 0;
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(bindPort, bindHost, () => {
      server.removeListener("error", rejectListen);
      resolveListen();
    });
  });
  const port = (server.address() as AddressInfo).port;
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
    ...(loadedConfig ? { platformConfig: loadedConfig } : {}),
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
      await pluginHost.dispose();
      await Promise.all([storage.close(), observability.shutdown()]);
    },
  };
}

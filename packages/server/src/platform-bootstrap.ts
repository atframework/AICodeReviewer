import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";

import { createAdminControlPlaneHandler } from "@aicr/dashboard";
import { createLocalAuthBundle, type LocalAuthConfig } from "@aicr/plugin-auth-local";
import { createHost, type PluginHost } from "@aicr/plugin-host";
import { createCodeGraphPlugin } from "@aicr/plugin-knowledge-codegraph";
import { createLlmWikiBundle } from "@aicr/plugin-knowledge-llm-wiki";
import { createOpenAiCompatibleProvider } from "@aicr/plugin-model-openai-compatible";
import { createHttpDelivery } from "@aicr/plugin-output-http";
import type { BindingId } from "@aicr/plugin-sdk";
import type { AdminContributionView } from "@aicr/plugin-sdk/browser";
import { createFilesystemBlobStore } from "@aicr/plugin-storage-filesystem";
import { createSqliteStorageBundle } from "@aicr/plugin-storage-sqlite";
import { createObservabilityBundle } from "@aicr/plugin-telemetry-observability";
import { createPinnedFileTools } from "@aicr/plugin-tools-files";
import { createGitRevisionSource } from "@aicr/plugin-vcs-git";
import { createMachineApiHandler, ReviewPipeline } from "@aicr/review";
import {
  BackgroundBudgetLedger,
  createLiveDetailsHandler,
  createRestrictedEgress,
  loadPluginPlatformConfig,
  LoopGuardLedger,
  PluginDataManager,
  resolveWorkspacePlatformConfig,
  TimelineStore,
  type ApprovedDestination,
  type EffectiveWorkspacePlatformConfig,
  type PluginPlatformConfig,
} from "@aicr/runtime";

/**
 * Unified New Plugin Platform Server Bootstrap (P13).
 *
 * Boots from a brand-new empty SQLite WAL database + AES-256-GCM encrypted BlobStore +
 * independent deletion ledger with ZERO legacy table dependencies and NEVER loads the
 * standalone offline legacy importer (`@aicr/runtime/migration`).
 */

export interface PluginPlatformServerOptions {
  readonly dataDir: string;
  readonly configPath?: string;
  readonly platformConfig?: PluginPlatformConfig;
  readonly repositories: Readonly<Record<string, string>>;
  readonly auth: LocalAuthConfig;
  readonly modelEndpoint: {
    readonly baseUrl: string;
    readonly apiKey: string;
    readonly inputPerMTokMicros?: number;
    readonly outputPerMTokMicros?: number;
    readonly cacheReadPerMTokMicros?: number;
  };
  readonly outputDestination?: ApprovedDestination;
  readonly retentionMs?: number;
  readonly host?: string;
  readonly port?: number;
  readonly now?: () => number;
}

export interface PluginPlatformServerHandle {
  readonly url: string;
  readonly port: number;
  readonly dbPath: string;
  readonly schemaVersion: "platform-v1";
  readonly platformConfig?: PluginPlatformConfig;
  resolveWorkspaceConfig(workspaceId: string): EffectiveWorkspacePlatformConfig | undefined;
  readonly pluginHost: PluginHost;
  readonly pipeline: ReviewPipeline;
  readonly timelineStore: TimelineStore;
  readonly pluginDataManager: PluginDataManager;
  readonly wiki: ReturnType<typeof createLlmWikiBundle>;
  readonly codegraph: ReturnType<typeof createCodeGraphPlugin>;
  readonly observability: ReturnType<typeof createObservabilityBundle>;
  readonly auth: ReturnType<typeof createLocalAuthBundle>;
  readonly storage: ReturnType<typeof createSqliteStorageBundle>;
  readonly blobStore: ReturnType<typeof createFilesystemBlobStore>;
  stop(): Promise<void>;
}

const BUILTIN_ADMIN_PLUGINS: readonly AdminContributionView[] = [
  {
    pluginId: "@aicr/plugin-storage-sqlite",
    version: "1.0.0",
    fields: [{ key: "dbPath", kind: "text", labelKey: "fields.dbPath", required: true }],
    cards: [],
    actions: [],
  },
  {
    pluginId: "@aicr/plugin-storage-filesystem",
    version: "1.0.0",
    fields: [{ key: "rootDir", kind: "text", labelKey: "fields.rootDir", required: true }],
    cards: [],
    actions: [],
  },
  {
    pluginId: "@aicr/plugin-knowledge-llm-wiki",
    version: "1.0.0",
    fields: [],
    cards: [],
    actions: [],
  },
  {
    pluginId: "@aicr/plugin-knowledge-codegraph",
    version: "1.0.0",
    fields: [],
    cards: [],
    actions: [],
  },
  {
    pluginId: "@aicr/plugin-output-http",
    version: "1.0.0",
    fields: [{ key: "destination", kind: "text", labelKey: "fields.destination", required: true }],
    cards: [],
    actions: [],
  },
  {
    pluginId: "@aicr/plugin-telemetry-observability",
    version: "1.0.0",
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
  const loadedConfig =
    options.platformConfig ??
    (options.configPath ? await loadPluginPlatformConfig(options.configPath) : undefined);
  const configuredRetentionDays = loadedConfig?.plugin_platform.defaults.retention.execution_details_days ?? 7;
  const effectiveRetentionMs = options.retentionMs ?? configuredRetentionDays * 24 * 3600 * 1000;
  const dbPath = join(options.dataDir, "platform.sqlite");
  const storage = createSqliteStorageBundle({ dbPath, now });
  const blobStore = createFilesystemBlobStore({
    rootDir: join(options.dataDir, "blobs"),
    now,
  });
  const auth = createLocalAuthBundle({ ...options.auth, now });
  const pluginHost = createHost({ now });

  const defaultDestinationId = (options.outputDestination?.id ?? ("webhook-sink" as BindingId));
  const destinations = new Map<string, ApprovedDestination>();
  if (options.outputDestination) {
    destinations.set(defaultDestinationId, options.outputDestination);
  }

  const outputResultStore = new Map<string, string>();
  const egress = createRestrictedEgress(
    {
      destinations,
      resolveCredential: async () => ({ authorization: "Bearer platform-egress" }),
      renderPayload: async ({ resultRef }) => outputResultStore.get(resultRef) ?? "{}",
      checkAuthorized: () => {},
      now,
    },
    defaultDestinationId,
  );

  const gitVcs = createGitRevisionSource({
    repositories: options.repositories,
    now,
  });

  const modelProvider = createOpenAiCompatibleProvider({
    baseUrl: options.modelEndpoint.baseUrl,
    apiKey: options.modelEndpoint.apiKey,
    inputPerMTokMicros: options.modelEndpoint.inputPerMTokMicros ?? 2_000_000,
    outputPerMTokMicros: options.modelEndpoint.outputPerMTokMicros ?? 6_000_000,
    cacheReadPerMTokMicros: options.modelEndpoint.cacheReadPerMTokMicros ?? 500_000,
  });

  const wiki = createLlmWikiBundle({ stateStore: storage.stateStore, now });
  const codegraph = createCodeGraphPlugin({});
  const outputPlugin = createHttpDelivery(
    {
      destination: defaultDestinationId,
      credential: "cred-default" as BindingId,
      method: "POST",
      template: "default" as BindingId,
    },
    egress,
  );
  const observability = createObservabilityBundle();

  const timelineStore = new TimelineStore({
    stateStore: storage.stateStore,
    blobStore: blobStore.blobStore,
    now,
    onSetRunScopeExpiry: (scope, exp) => blobStore.keyService.shortenScopeExpiry(scope, exp),
    onDestroyRunScope: (scope) => blobStore.keyService.revokeAndDestroyScopeKey(scope),
  });

  const budgetLedger = new BackgroundBudgetLedger(storage.stateStore, now);
  const loopGuard = new LoopGuardLedger(storage.stateStore);
  const pluginDataManager = new PluginDataManager({
    store: storage.stateStore,
    now,
    onShortenKeyExpiry: (scope, cutoffMs) => blobStore.keyService.shortenScopeExpiry(scope, cutoffMs),
    onDestroyKey: (scope) => blobStore.keyService.revokeAndDestroyScopeKey(scope),
  });

  const pipeline = new ReviewPipeline({
    stateStore: storage.stateStore,
    blobStore: blobStore.blobStore,
    queue: storage.queue,
    authorizer: auth.authorizer,
    revisionSource: gitVcs.source,
    readVcsBody: (id) => gitVcs.readCachedBody(id),
    modelProvider,
    createToolsForRun: (revisions) => {
      const bundle = createPinnedFileTools({
        source: gitVcs.source,
        revisions,
        readBody: (id) => gitVcs.readCachedBody(id),
      });
      return {
        provider: bundle.provider,
        getStagedFindings: () => bundle.stagedFindings,
        getStagedSummary: () => bundle.stagedSummaries[bundle.stagedSummaries.length - 1],
        getSkipReason: () => bundle.skipReasons[bundle.skipReasons.length - 1],
        readToolResult: (ref) => bundle.readToolResult(ref),
      };
    },
    knowledgeRetriever: wiki.retriever,
    outputPlugin,
    outputResultStore,
    timelineStore,
    budgetLedger,
    loopGuard,
    now,
  });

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
    renderPrometheusMetrics: () => observability.renderPrometheusText(),
    tokenAudience: "admin-api",
  });

  const adminControlPlane = createAdminControlPlaneHandler({
    configStore: storage.configStore,
    requestVerifier: auth.requestVerifier,
    authorizer: auth.authorizer,
    listPlugins: () => BUILTIN_ADMIN_PLUGINS,
    listTemplates: () => [
      { owner: "@aicr/plugin-output-im-render", name: "im-summary", locales: ["zh-CN", "en"], parityOk: true },
      { owner: "common", name: "review-system", locales: ["zh-CN", "en"], parityOk: true },
    ],
    listSkillSuggestions: () => [],
    getBudgetSummary: () => ({
      formal: "$0.00",
      limit: "$0.00",
      settled: "$0.00",
      reserved: "$0.00",
    }),
    getRetentionSummary: () => ({
      pending: 0,
      verified: 0,
      days: Math.round(effectiveRetentionMs / (24 * 3600 * 1000)),
    }),
    tokenAudience: "admin-api",
  });

  const resolveWorkspaceConfig = (workspaceId: string): EffectiveWorkspacePlatformConfig | undefined =>
    loadedConfig ? resolveWorkspacePlatformConfig(loadedConfig, workspaceId) : undefined;

  const router = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = parsed.pathname;

    if (req.method === "GET" && pathname === "/healthz") {
      sendJson(res, 200, {
        ok: true,
        mode: "plugin-platform",
        schemaVersion: "platform-v1",
        emptyDbBoot: true,
        legacyImporterLoaded: false,
        configLoaded: loadedConfig !== undefined,
        configuredWorkspaces: loadedConfig ? Object.keys(loadedConfig.plugin_platform.workspaces) : [],
        registeredPlugins: BUILTIN_ADMIN_PLUGINS.map((p) => p.pluginId),
      });
      return;
    }

    if (req.method === "GET" && pathname === "/api/admin/effective-config") {
      const workspaceId = parsed.searchParams.get("workspace") ?? "default";
      const resolved = resolveWorkspaceConfig(workspaceId);
      if (!resolved) {
        sendJson(res, 404, { code: "NOT_FOUND", message: "platform_config_not_loaded" });
        return;
      }
      sendJson(res, 200, resolved);
      return;
    }

    if (pathname === "/metrics" || pathname.startsWith("/api/admin/runs/")) {
      await liveDetails(req, res);
      return;
    }

    if (pathname.startsWith("/api/reviews")) {
      await machineApi(req, res);
      return;
    }

    if (pathname === "/" || pathname === "/admin" || pathname.startsWith("/api/admin/")) {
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

  return {
    url,
    port,
    dbPath,
    schemaVersion: "platform-v1",
    ...(loadedConfig ? { platformConfig: loadedConfig } : {}),
    resolveWorkspaceConfig,
    pluginHost,
    pipeline,
    timelineStore,
    pluginDataManager,
    wiki,
    codegraph,
    observability,
    auth,
    storage,
    blobStore,
    async stop(): Promise<void> {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
      await pluginHost.dispose();
      storage.close();
    },
  };
}

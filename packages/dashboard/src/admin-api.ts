import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";

import {
  createSdkError,
  digestStructured,
  ErrorCode,
  SdkError,
  type AttemptId,
  type Call,
  type GenerationId,
  type InstanceId,
  type PermissionHandle,
  type WorkspaceId,
  type WorkspaceUid,
} from "@aicr/plugin-sdk";
import {
  PluginDataAction,
  PluginDataPermission,
  type AdminConfigHistoryView,
  type AdminContributionView,
  type AdminIngressEventView,
  type AdminModelsView,
  type AdminMountedRouteView,
  type AdminOverviewView,
  type AdminPluginDataOperation,
  type AdminPluginDataPreview,
  type AdminPluginDataRequest,
  type AdminQueueView,
  type AdminTemplateView,
  type AdminWorkspaceSummaryView,
  type KnowledgeComparisonDashboardView,
  type LocaleCode,
  type SkillRoutingDashboardView,
  type SkillSuggestionSummary,
  type WorkspaceOperationsView,
} from "@aicr/plugin-sdk/browser";
import type { Authenticator, Authorizer } from "@aicr/plugin-sdk/contracts/auth";
import type { Principal, RequestVerifier } from "@aicr/plugin-sdk/contracts/ingress";
import type { ConfigStore, StateStore } from "@aicr/plugin-sdk/contracts/storage";

import {
  createAdminSessionManager,
  type AdminSessionManager,
} from "./admin-sessions.js";
import {
  renderDashboardHtml,
  renderLoginHtml,
  type DashboardRenderState,
} from "./renderer.js";

export interface AdminControlPlaneOptions {
  readonly configStore: ConfigStore;
  readonly stateStore?: StateStore;
  readonly authenticator?: Authenticator;
  readonly sessionManager?: AdminSessionManager;
  readonly sessionTtlSeconds?: number;
  readonly requestVerifier: RequestVerifier;
  readonly authorizer: Authorizer;
  readonly configBaselineVersion?: string;
  readonly listKnownWorkspaces?: () => readonly string[];
  readonly listPlugins: (workspaceUid?: WorkspaceUid, call?: Call) => readonly AdminContributionView[] | Promise<readonly AdminContributionView[]>;
  readonly listMountedRoutes?: (
    workspaceUid: WorkspaceUid,
    call: Call,
    context?: { readonly scope: "all" | "workspace"; readonly principal: Principal; readonly authorizedWorkspaces: readonly string[] },
  ) => readonly AdminMountedRouteView[] | Promise<readonly AdminMountedRouteView[]>;
  readonly getOverview?: (
    workspaceUid: WorkspaceUid,
    principal: Principal,
    authorizedWorkspaces: readonly string[],
    call: Call,
  ) => Promise<AdminOverviewView>;
  readonly listWorkspaces?: (
    authorizedWorkspaces: readonly string[],
    principal: Principal,
    call: Call,
  ) => Promise<readonly AdminWorkspaceSummaryView[]>;
  readonly getModels?: (
    workspaceUid: WorkspaceUid,
    authorizedWorkspaces: readonly string[],
    call: Call,
  ) => AdminModelsView | Promise<AdminModelsView>;
  readonly listEvents?: (
    input: {
      readonly workspaceUid: WorkspaceUid;
      readonly authorizedWorkspaces: readonly string[];
      readonly status?: string;
      readonly limit?: number;
      readonly cursor?: string;
    },
    call: Call,
  ) => Promise<{ readonly items: readonly AdminIngressEventView[]; readonly next?: string }>;
  readonly queueOps?: {
    inspect(
      input: { readonly workspaceUid: WorkspaceUid; readonly canManage: boolean; readonly status?: string; readonly limit?: number },
      call: Call,
    ): Promise<AdminQueueView>;
    retryDeadJob?(input: { readonly jobId: string; readonly workspaceUid: WorkspaceUid }, call: Call): Promise<unknown>;
    cancelJob?(input: { readonly jobId: string; readonly workspaceUid: WorkspaceUid }, call: Call): Promise<unknown>;
  };
  readonly pluginData?: {
    describe(installationId: string, call: Call): Promise<object>;
    preview(input: AdminPluginDataRequest, call: Call): Promise<AdminPluginDataPreview>;
    operation(operationId: string, call: Call): Promise<AdminPluginDataOperation>;
    uninstall(input: AdminPluginDataOperation["request"], call: Call): Promise<AdminPluginDataOperation>;
  };
  readonly getEffectiveConfig?: (workspaceUid: WorkspaceUid) => object | undefined;
  readonly listTemplates: () => readonly AdminTemplateView[];
  readonly skillSuggestions?: {
    list(workspaceUid: WorkspaceUid, call: Call): Promise<readonly SkillSuggestionSummary[]>;
    read(suggestionId: string, call: Call, actor: string): Promise<(SkillSuggestionSummary & { readonly diff: string }) | undefined>;
    verifyManualEdit?(suggestionId: string, actualTrustedContent: string, expectedContentDigest: string, call: Call):
      Promise<{ readonly matched: boolean; readonly status: string; readonly verifiedAgainstTrustedDigest: string }>;
  };
  readonly getSkillRoutingSummary?: (workspaceUid: WorkspaceUid, call: Call) => Promise<SkillRoutingDashboardView>;
  readonly getKnowledgeComparison?: (workspaceUid: WorkspaceUid, baseline: string | undefined, call: Call) => Promise<KnowledgeComparisonDashboardView>;
  readonly knowledgeVersions?: {
    list(workspaceUid: WorkspaceUid, entryId: string, scope: string, call: Call): Promise<readonly unknown[]>;
    restore(workspaceUid: WorkspaceUid, entryId: string, scope: string, targetVersion: number, call: Call): Promise<unknown>;
  };
  readonly getBudgetSummary: () => DashboardRenderState["budget"];
  readonly getRetentionSummary: (workspaceUid: WorkspaceUid) => DashboardRenderState["retention"];
  readonly getWorkspaceOperations?: (workspaceUid: WorkspaceUid, call: Call) => Promise<WorkspaceOperationsView>;
  readonly tokenAudience?: string;
}

const PLUGIN_DATA_PATH = /^\/api\/admin\/workspaces\/([^/]+)\/plugin-data\/([^/]+)(?:\/([^/]+))?$/u;
const QUEUE_ACTION_PATH = /^\/api\/admin\/queue\/([^/]+)\/(retry|cancel)$/u;
const PLUGIN_DATA_BODY_BYTES = 64 * 1024;
const LOGIN_BODY_BYTES = 8 * 1024;
const PLUGIN_DATA_ID = /^[a-zA-Z0-9._-]{1,128}$/u;

export const DASHBOARD_ASSETS: ReadonlySet<string> = new Set([
  "/assets/login.js",
  "/assets/live-review.js",
  "/assets/ops-panels.js",
  "/assets/plugin-data-panel.js",
  "/assets/eval-panels.js",
]);

function readJson(req: IncomingMessage, maxBytes = Infinity): Promise<Record<string, unknown>> {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    req.on("data", (c: Buffer) => {
      bytes += c.length;
      if (bytes <= maxBytes) chunks.push(c);
      else {
        chunks.length = 0;
        rejectPromise(createSdkError(ErrorCode.InvalidContract, "errors.admin_request_body_too_large"));
      }
    });
    req.on("end", () => {
      try {
        if (bytes > maxBytes) return;
        const s = Buffer.concat(chunks).toString("utf8");
        const value: unknown = s ? JSON.parse(s) : {};
        if (!value || typeof value !== "object" || Array.isArray(value)) {
          throw createSdkError(ErrorCode.InvalidContract, "errors.admin_request_object_required");
        }
        resolvePromise(value as Record<string, unknown>);
      } catch {
        rejectPromise(createSdkError(ErrorCode.InvalidContract, "errors.admin_request_json_invalid"));
      }
    });
    req.on("error", rejectPromise);
  });
}

function pluginDataRequest(body: Record<string, unknown>): AdminPluginDataRequest {
  const { action, installationId } = body;
  if (action !== PluginDataAction.Uninstall || typeof installationId !== "string" || !PLUGIN_DATA_ID.test(installationId)) {
    throw createSdkError(ErrorCode.InvalidContract, "errors.plugin_data_operation_invalid");
  }
  return { action, installationId };
}

function sendJson(res: ServerResponse, status: number, body: unknown, extraHeaders: Readonly<Record<string, string>> = {}): void {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    ...extraHeaders,
  });
  res.end(JSON.stringify(body));
}

/**
 * Unified Admin Control Plane HTTP Handler:
 * - Unauthenticated `GET /` & `GET /admin` render ONLY the minimal bilingual `#login-view` (zero metadata leak).
 * - Persistent Cookie sessions (`POST /api/admin/login`, `POST /api/admin/logout`, `GET /api/admin/session`) + Bearer Token dual auth + same-origin CSRF guard.
 * - Full 11-tab operational APIs (overview, workspaces, models, events, queue, routes, plugins, templates, config preview/publish/rollback/history, skills, knowledge, operations).
 * - Skill auto-apply `/apply` strictly returns HTTP 405.
 */
export function createAdminControlPlaneHandler(options: AdminControlPlaneOptions) {
  const audience = options.tokenAudience ?? "admin-api";
  const baselineVersion = options.configBaselineVersion ?? "1.0.0";
  const sessionManager: AdminSessionManager = options.sessionManager ?? createAdminSessionManager({
    ...(options.stateStore ? { stateStore: options.stateStore } : {}),
    ...(options.authenticator ? { authenticator: options.authenticator } : {}),
    requestVerifier: options.requestVerifier,
    authorizer: options.authorizer,
    ...(options.sessionTtlSeconds !== undefined ? { sessionTtlSeconds: options.sessionTtlSeconds } : {}),
    tokenAudience: audience,
    ...(options.listKnownWorkspaces ? { listKnownWorkspaces: options.listKnownWorkspaces } : {}),
  });

  async function readActiveGeneration(call: Call): Promise<string | null> {
    const history = await options.configStore.history(undefined, call);
    return history.items[0]?.generation ?? null;
  }

  function makeCall(workspaceUid: WorkspaceUid, generation: string | null = null): Call {
    const signal = new AbortController().signal;
    const deadlineMs = Date.now() + 60_000;
    const opId = `adm-${randomUUID()}`;
    return {
      callId: `call-${randomUUID()}`,
      logicalCallId: opId,
      operationId: opId,
      attemptId: "att-0" as AttemptId,
      permissionHandle: `perm-${workspaceUid}` as PermissionHandle,
      scope: {
        workspaceId: workspaceUid as unknown as WorkspaceId,
        workspaceUid,
        instanceId: "admin-api" as InstanceId,
        generation: (generation ?? "gen-0") as GenerationId,
        deadlineMs,
        signal,
      },
      fence: 0,
      deadlineMs,
      signal,
    };
  }

  async function requireAuthenticated(req: IncomingMessage, workspaceUid: WorkspaceUid) {
    const call = makeCall(workspaceUid);
    const auth = await sessionManager.authenticateRequest(req, call);
    if (!auth) {
      throw new Error(`${ErrorCode.Denied}: missing_token`);
    }
    sessionManager.enforceCsrf(req, auth.authMode);
    return { auth, principal: auth.principal, call };
  }

  async function requireAuth(req: IncomingMessage, workspaceUid: WorkspaceUid, action: string, resource: string) {
    const { auth, principal, call } = await requireAuthenticated(req, workspaceUid);
    const decision = await options.authorizer.decide({ subject: principal, action, resource }, call);
    if (decision.effect !== "allow") {
      throw new Error(`${ErrorCode.Denied}: ${decision.reasonCode}`);
    }
    return { auth, principal, call };
  }

  async function authorizeSkillSuggestions(req: IncomingMessage, workspaceUid: WorkspaceUid) {
    const { principal, call } = await requireAuth(req, workspaceUid, "config:read", `workspace:${workspaceUid}/skills`);
    const review = await options.authorizer.decide({
      subject: principal,
      action: "review:read",
      resource: `workspace:${workspaceUid}/reviews`,
    }, call);
    if (review.effect !== "allow") throw createSdkError(ErrorCode.Denied, "errors.skill_suggestions_denied");
    return { principal, call };
  }

  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = req.method ?? "GET";
    const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = parsed.pathname;
    const workspaceUid = ((req.headers["x-aicr-workspace"] as string | undefined) ?? parsed.searchParams.get("workspace") ?? "default") as WorkspaceUid;

    try {
      if (method === "GET" && DASHBOARD_ASSETS.has(pathname)) {
        const content = readFileSync(new URL(`.${pathname.slice("/assets".length)}`, import.meta.url));
        res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-cache" });
        res.end(content);
        return;
      }
      if (method === "GET" && pathname === "/favicon.svg") {
        const candidates = [
          fileURLToPath(new URL("./favicon.svg", import.meta.url)),
          fileURLToPath(new URL("../src/favicon.svg", import.meta.url)),
        ];
        const found = candidates.find((p) => existsSync(p));
        const svg = found ? readFileSync(found, "utf8") : '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"></svg>';
        res.writeHead(200, { "content-type": "image/svg+xml; charset=utf-8", "cache-control": "public, max-age=3600" });
        res.end(svg);
        return;
      }

      // Login / Logout / Session endpoints (A1)
      if (method === "POST" && pathname === "/api/admin/login") {
        const body = await readJson(req, LOGIN_BODY_BYTES);
        const result = await sessionManager.login(req, {
          username: body["username"],
          password: body["password"],
        }, makeCall("default" as WorkspaceUid));
        if (!result.ok) {
          sendJson(
            res,
            result.status,
            { code: result.code, message: result.message },
            result.retryAfterSeconds ? { "retry-after": String(result.retryAfterSeconds) } : {},
          );
          return;
        }
        sendJson(res, 200, result.session, { "set-cookie": result.cookieHeader });
        return;
      }

      if (method === "POST" && pathname === "/api/admin/logout") {
        const call = makeCall("default" as WorkspaceUid);
        // Enforce CSRF when a session cookie is being logged out
        if (req.headers.cookie?.includes("aicr_admin_session=")) {
          sessionManager.enforceCsrf(req, "cookie");
        }
        const out = await sessionManager.logout(req, call);
        sendJson(res, 200, { ok: true, authenticated: false, revoked: out.revoked }, { "set-cookie": out.cookieHeader });
        return;
      }

      if (method === "GET" && pathname === "/api/admin/session") {
        const call = makeCall(workspaceUid);
        let auth;
        try {
          auth = await sessionManager.authenticateRequest(req, call);
        } catch {
          sendJson(res, 401, { code: ErrorCode.Denied, message: "unauthenticated" });
          return;
        }
        if (!auth) {
          sendJson(res, 401, { code: ErrorCode.Denied, message: "unauthenticated" });
          return;
        }
        const info = await sessionManager.buildSessionInfo(auth, call);
        sendJson(res, 200, info);
        return;
      }

      // Login-gated Admin HTML page (`GET /` and `GET /admin`)
      if (method === "GET" && (pathname === "/admin" || pathname === "/")) {
        const locale: LocaleCode = parsed.searchParams.get("locale") === "en" ? "en" : "zh-CN";
        const authCall = makeCall(workspaceUid);
        let auth = null;
        try {
          auth = await sessionManager.authenticateRequest(req, authCall);
        } catch {
          auth = null;
        }
        if (!auth) {
          // STRICT SECURITY GATE: zero plugins, routes, templates, workspaces, generations, or stats!
          res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
          res.end(renderLoginHtml({ locale }));
          return;
        }
        const sessionInfo = await sessionManager.buildSessionInfo(auth, authCall);
        const requestedWs = parsed.searchParams.get("workspace");
        const selectedWs = (requestedWs && sessionInfo.workspaces.includes(requestedWs)
          ? requestedWs
          : sessionInfo.workspaces[0] ?? "default") as WorkspaceUid;
        const scopedCall = makeCall(selectedWs);
        const [activeGeneration, plugins, mountedRoutes] = await Promise.all([
          readActiveGeneration(scopedCall),
          options.listPlugins(selectedWs, scopedCall),
          options.listMountedRoutes
            ? options.listMountedRoutes(selectedWs, scopedCall, {
                scope: "all",
                principal: auth.principal,
                authorizedWorkspaces: sessionInfo.workspaces,
              })
            : Promise.resolve([]),
        ]);
        const html = renderDashboardHtml({
          locale,
          activeGeneration,
          configBaselineVersion: baselineVersion,
          session: sessionInfo,
          selectedWorkspace: selectedWs,
          plugins,
          mountedRoutes,
          templates: options.listTemplates(),
          budget: options.getBudgetSummary(),
          retention: options.getRetentionSummary(selectedWs),
          loadWorkspaceOperations: options.getWorkspaceOperations !== undefined,
          managePluginData: options.pluginData !== undefined,
        });
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
        res.end(html);
        return;
      }

      // Stage A2 Observability & Operations endpoints
      if (method === "GET" && pathname === "/api/admin/overview") {
        const { auth, principal, call } = await requireAuth(req, workspaceUid, "config:read", `workspace:${workspaceUid}/overview`);
        const sessionInfo = await sessionManager.buildSessionInfo(auth, call);
        if (options.getOverview) {
          sendJson(res, 200, await options.getOverview(workspaceUid, principal, sessionInfo.workspaces, call));
          return;
        }
        const activeGeneration = await readActiveGeneration(call);
        sendJson(res, 200, {
          workspaceUid,
          activeGeneration,
          configBaselineVersion: baselineVersion,
          health: {
            status: "ok",
            schemaVersion: "platform-v1",
            configLoaded: options.getEffectiveConfig?.(workspaceUid) !== undefined,
            storageBackend: "sqlite",
            mountedRouteCount: 0,
            authorizedWorkspaceCount: sessionInfo.workspaces.length,
          },
          runs: { total: 0, queued: 0, running: 0, completed: 0, failed: 0, cancelled: 0, successRate: null, totalFindings: 0, recent: [] },
          queue: { queued: 0, leased: 0, running: 0, retrying: 0, dead: 0, completed: 0 },
          capacity: { modelSlots: 0, formal: 0, waiting: 0, maintenance: 0, evaluation: 0, experiment: 0, reviewWorkers: 0 },
          budget: { utcDate: new Date().toISOString().slice(0, 10), currency: "USD", formalSettledMicros: 0, totalBackgroundLimitMicros: 0, backgroundSettledMicros: 0, backgroundReservedMicros: 0, unknownCostCalls: 0 },
          alerts: [],
        } satisfies AdminOverviewView);
        return;
      }

      if (method === "GET" && pathname === "/api/admin/workspaces") {
        const { auth, principal, call } = await requireAuthenticated(req, workspaceUid);
        const sessionInfo = await sessionManager.buildSessionInfo(auth, call);
        const workspaces = options.listWorkspaces
          ? await options.listWorkspaces(sessionInfo.workspaces, principal, call)
          : sessionInfo.workspaces.map((ws) => ({
              workspaceId: ws,
              language: "zh-CN" as const,
              repositories: [],
              modelChain: { primary: "default", fallbacks: [], specialistChains: {} },
              primaryKb: "@aicr/plugin-knowledge-llm-wiki",
              enabledKbs: ["@aicr/plugin-knowledge-llm-wiki"],
              outputChannelCount: 0,
              enabledOutputChannelCount: 0,
              webhookProviders: [],
              lastRun: null,
            }));
        sendJson(res, 200, { workspaces });
        return;
      }

      if (method === "GET" && pathname === "/api/admin/models") {
        const { auth, call } = await requireAuth(req, workspaceUid, "config:read", `workspace:${workspaceUid}/models`);
        const sessionInfo = await sessionManager.buildSessionInfo(auth, call);
        const view = options.getModels
          ? await options.getModels(workspaceUid, sessionInfo.workspaces, call)
          : { workspaceUid, bindings: [], slots: [] };
        sendJson(res, 200, view);
        return;
      }

      if (method === "GET" && pathname === "/api/admin/events") {
        const { auth, call } = await requireAuth(req, workspaceUid, "config:read", `workspace:${workspaceUid}/events`);
        const sessionInfo = await sessionManager.buildSessionInfo(auth, call);
        const statusFilter = parsed.searchParams.get("status") ?? undefined;
        const limitRaw = Number.parseInt(parsed.searchParams.get("limit") ?? "50", 10);
        const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 200) : 50;
        const cursor = parsed.searchParams.get("cursor") ?? undefined;
        const result = options.listEvents
          ? await options.listEvents({
              workspaceUid,
              authorizedWorkspaces: sessionInfo.workspaces,
              ...(statusFilter ? { status: statusFilter } : {}),
              limit,
              ...(cursor ? { cursor } : {}),
            }, call)
          : { items: [] };
        sendJson(res, 200, result);
        return;
      }

      if (method === "GET" && pathname === "/api/admin/queue") {
        const { principal, call } = await requireAuth(req, workspaceUid, "config:read", `workspace:${workspaceUid}/queue`);
        const writeDecision = await options.authorizer.decide(
          { subject: principal, action: "config:write", resource: `workspace:${workspaceUid}/queue` },
          call,
        );
        const statusFilter = parsed.searchParams.get("status") ?? undefined;
        const limitRaw = Number.parseInt(parsed.searchParams.get("limit") ?? "50", 10);
        const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 200) : 50;
        const result = options.queueOps
          ? await options.queueOps.inspect({
              workspaceUid,
              canManage: writeDecision.effect === "allow",
              ...(statusFilter ? { status: statusFilter } : {}),
              limit,
            }, call)
          : { workspaceUid, summary: { queued: 0, leased: 0, running: 0, retrying: 0, dead: 0, completed: 0 }, items: [], canManage: writeDecision.effect === "allow" };
        sendJson(res, 200, result);
        return;
      }

      const queueActionMatch = method === "POST" ? QUEUE_ACTION_PATH.exec(pathname) : null;
      if (queueActionMatch && options.queueOps) {
        const jobId = decodeURIComponent(queueActionMatch[1]!);
        const op = queueActionMatch[2]!;
        const { call } = await requireAuth(req, workspaceUid, "config:write", `workspace:${workspaceUid}/queue`);
        if (op === "retry" && options.queueOps.retryDeadJob) {
          const receipt = await options.queueOps.retryDeadJob({ jobId, workspaceUid }, call);
          sendJson(res, 200, { ok: true, jobId, action: "retry", receipt });
          return;
        }
        if (op === "cancel" && options.queueOps.cancelJob) {
          const receipt = await options.queueOps.cancelJob({ jobId, workspaceUid }, call);
          sendJson(res, 200, { ok: true, jobId, action: "cancel", receipt });
          return;
        }
        sendJson(res, 404, { code: ErrorCode.NotFound, message: "queue_action_unsupported" });
        return;
      }

      if (method === "GET" && pathname === "/api/admin/config/history") {
        const { call } = await requireAuth(req, workspaceUid, "config:read", `workspace:${workspaceUid}/config`);
        const cursor = parsed.searchParams.get("cursor") ?? undefined;
        const page = await options.configStore.history(cursor, call);
        const activeGeneration = page.items[0]?.generation ?? (await readActiveGeneration(call));
        const view: AdminConfigHistoryView = {
          activeGeneration,
          configBaselineVersion: baselineVersion,
          items: page.items.map((snap) => ({
            generation: snap.generation,
            revision: snap.revision,
            digest: snap.digest,
            publishedAt: snap.publishedAt,
            payloadKeys: Object.keys(snap.payload),
          })),
          ...(page.next ? { next: page.next } : {}),
        };
        sendJson(res, 200, view);
        return;
      }

      if (method === "GET" && pathname === "/api/admin/effective-config") {
        await requireAuth(req, workspaceUid, "config:read", `workspace:${workspaceUid}/config`);
        const config = options.getEffectiveConfig?.(workspaceUid);
        sendJson(res, config ? 200 : 404, config ?? { code: ErrorCode.NotFound, message: "platform_config_not_loaded" });
        return;
      }

      if (method === "GET" && pathname === "/api/admin/operations" && options.getWorkspaceOperations) {
        const { call } = await requireAuth(req, workspaceUid, "config:read", `workspace:${workspaceUid}/operations`);
        sendJson(res, 200, await options.getWorkspaceOperations(workspaceUid, call));
        return;
      }

      if (method === "GET" && pathname === "/api/admin/routes") {
        const { auth, principal, call } = await requireAuth(req, workspaceUid, "config:read", `workspace:${workspaceUid}/routes`);
        const sessionInfo = await sessionManager.buildSessionInfo(auth, call);
        const scopeParam = parsed.searchParams.get("scope") === "workspace" ? "workspace" : "all";
        const routes = await options.listMountedRoutes?.(workspaceUid, call, {
          scope: scopeParam,
          principal,
          authorizedWorkspaces: sessionInfo.workspaces,
        }) ?? [];
        sendJson(res, 200, { routes });
        return;
      }

      if (method === "GET" && pathname === "/api/admin/plugins") {
        const { principal, call } = await requireAuth(req, workspaceUid, "config:read", `workspace:${workspaceUid}/plugins`);
        const [plugins, activeGeneration] = await Promise.all([
          options.listPlugins(workspaceUid, call),
          readActiveGeneration(call),
        ]);
        const decision = await options.authorizer.decide({
          subject: principal,
          action: PluginDataPermission.Uninstall,
          resource: `workspace:${workspaceUid}/plugin-data`,
        }, call);
        sendJson(res, 200, {
          activeGeneration,
          plugins: decision.effect === "allow"
            ? plugins
            : plugins.map((plugin) => ({ ...plugin, actions: plugin.actions.filter(({ permission }) => permission !== PluginDataPermission.Uninstall) })),
        });
        return;
      }

      const pluginData = options.pluginData;
      const pluginDataPath = pluginData && PLUGIN_DATA_PATH.exec(pathname);
      if (pluginData && pluginDataPath) {
        const workspace = decodeURIComponent(pluginDataPath[1]!) as WorkspaceUid;
        if (!PLUGIN_DATA_ID.test(workspace)) throw createSdkError(ErrorCode.InvalidContract, "errors.plugin_data_workspace_invalid");
        const segment = pluginDataPath[2]!;
        const operationId = pluginDataPath[3];
        const resource = `workspace:${workspace}/plugin-data`;
        if (method === "GET" && segment === "operations" && operationId && PLUGIN_DATA_ID.test(operationId)) {
          const { call } = await requireAuth(req, workspace, PluginDataPermission.Read, resource);
          sendJson(res, 200, await pluginData.operation(operationId, call));
          return;
        }
        if (method === "GET" && !operationId && PLUGIN_DATA_ID.test(segment)) {
          const { call } = await requireAuth(req, workspace, PluginDataPermission.Read, resource);
          sendJson(res, 200, await pluginData.describe(segment, call));
          return;
        }
        if (method === "POST" && !operationId && (segment === "preview" || segment === "operations")) {
          const { call } = await requireAuth(req, workspace, PluginDataPermission.Uninstall, resource);
          const body = await readJson(req, PLUGIN_DATA_BODY_BYTES);
          const input = pluginDataRequest(body);
          if (segment === "preview") {
            sendJson(res, 200, await pluginData.preview(input, call));
            return;
          }
          const { operationId: opId, expectedVersion, fingerprint } = body;
          if (typeof opId !== "string" || !PLUGIN_DATA_ID.test(opId) || typeof expectedVersion !== "number" ||
              !Number.isSafeInteger(expectedVersion) || expectedVersion < 1 || typeof fingerprint !== "string" || fingerprint.length > 128) {
            throw createSdkError(ErrorCode.InvalidContract, "errors.plugin_data_operation_invalid");
          }
          sendJson(res, 200, await pluginData.uninstall({ ...input, operationId: opId, expectedVersion, fingerprint }, call));
          return;
        }
        sendJson(res, 404, { code: ErrorCode.NotFound, message: "not_found" });
        return;
      }

      if (method === "GET" && pathname === "/api/admin/templates") {
        await requireAuth(req, workspaceUid, "config:read", `workspace:${workspaceUid}/templates`);
        sendJson(res, 200, { templates: options.listTemplates() });
        return;
      }

      if (method === "POST" && pathname === "/api/admin/config/preview") {
        const { call } = await requireAuth(req, workspaceUid, "config:write", `workspace:${workspaceUid}/config`);
        const body = await readJson(req);
        const payload = (body["payload"] as Record<string, unknown> | undefined) ?? {};
        const operationId = typeof body["operationId"] === "string" ? body["operationId"] : `prev-${randomUUID()}`;
        const inputDigest = digestStructured(payload);
        const activeGeneration = await readActiveGeneration(call);
        const staged = await options.configStore.stage({ operationId, expectedVersion: activeGeneration, inputDigest, payload }, call);
        const prev = activeGeneration ? await options.configStore.get(activeGeneration, call) : null;
        const changedKeys = [...new Set([...Object.keys(prev?.payload ?? {}), ...Object.keys(payload)])].filter(
          (k) => JSON.stringify(prev?.payload[k]) !== JSON.stringify(payload[k]),
        );
        sendJson(res, 200, { candidateId: staged.candidateId, digest: staged.digest, expectedGeneration: activeGeneration, changedKeys });
        return;
      }

      if (method === "POST" && pathname === "/api/admin/config/publish") {
        const { call } = await requireAuth(req, workspaceUid, "config:publish", `workspace:${workspaceUid}/config`);
        const body = await readJson(req);
        const candidateId = String(body["candidateId"] ?? "");
        const expectedGeneration = (body["expectedGeneration"] as string | null | undefined) ?? null;
        const receipt = await options.configStore.publish({ candidateId, expectedGeneration }, call);
        sendJson(res, 200, { generation: receipt.id, receipt });
        return;
      }

      if (method === "POST" && pathname === "/api/admin/config/rollback") {
        const { call } = await requireAuth(req, workspaceUid, "config:publish", `workspace:${workspaceUid}/config`);
        const body = await readJson(req);
        const targetGeneration = String(body["targetGeneration"] ?? "");
        const targetSnap = await options.configStore.get(targetGeneration, call);
        if (!targetSnap) {
          sendJson(res, 404, { code: ErrorCode.NotFound, message: "target_generation_not_found" });
          return;
        }
        const activeGeneration = await readActiveGeneration(call);
        const staged = await options.configStore.stage(
          { operationId: `rb-${randomUUID()}`, expectedVersion: activeGeneration, inputDigest: targetSnap.digest, payload: targetSnap.payload },
          call,
        );
        const receipt = await options.configStore.publish({ candidateId: staged.candidateId, expectedGeneration: activeGeneration }, call);
        sendJson(res, 200, { generation: receipt.id, rolledBackTo: targetGeneration, receipt });
        return;
      }

      // Explicitly forbid any automated skill application endpoint (T64, T65)!
      if (/^\/api\/admin\/(?:workspaces\/[^/]+\/)?skills\/optimizations\/[^/]+\/apply$/u.test(pathname)) {
        sendJson(res, 405, { code: ErrorCode.Denied, message: "skill_suggestions_cannot_be_auto_applied" });
        return;
      }

      const skillSummaryMatch = /^\/api\/admin\/workspaces\/([^/]+)\/skills\/routing\/summary$/u.exec(pathname);
      if (method === "GET" && skillSummaryMatch && options.getSkillRoutingSummary) {
        const ws = decodeURIComponent(skillSummaryMatch[1]!) as WorkspaceUid;
        const { call } = await authorizeSkillSuggestions(req, ws);
        sendJson(res, 200, await options.getSkillRoutingSummary(ws, call));
        return;
      }

      const kbCompareMatch = /^\/api\/admin\/workspaces\/([^/]+)\/knowledge\/comparison$/u.exec(pathname);
      if (method === "GET" && kbCompareMatch && options.getKnowledgeComparison) {
        const ws = decodeURIComponent(kbCompareMatch[1]!) as WorkspaceUid;
        const { call } = await requireAuth(req, ws, "config:read", `workspace:${ws}/knowledge`);
        sendJson(res, 200, await options.getKnowledgeComparison(ws, parsed.searchParams.get("baseline") ?? undefined, call));
        return;
      }

      const kbVerMatch = /^\/api\/admin\/workspaces\/([^/]+)\/knowledge\/entries\/([^/]+)\/(versions|restore)$/u.exec(pathname);
      if (kbVerMatch && options.knowledgeVersions) {
        const ws = decodeURIComponent(kbVerMatch[1]!) as WorkspaceUid;
        const entryId = decodeURIComponent(kbVerMatch[2]!);
        const op = kbVerMatch[3]!;
        if (op === "versions" && method === "GET") {
          const { call } = await requireAuth(req, ws, "config:read", `workspace:${ws}/knowledge`);
          const scope = parsed.searchParams.get("scope") ?? "";
          sendJson(res, 200, { entryId, versions: await options.knowledgeVersions.list(ws, entryId, scope, call) });
          return;
        }
        if (op === "restore" && method === "POST") {
          const { call } = await requireAuth(req, ws, "config:write", `workspace:${ws}/knowledge`);
          const body = await readJson(req);
          const scope = String(body["scope"] ?? "");
          const targetVersion = Number(body["targetVersion"]);
          if (!scope || !Number.isSafeInteger(targetVersion) || targetVersion < 1) {
            throw createSdkError(ErrorCode.InvalidContract, "errors.knowledge_restore_invalid");
          }
          sendJson(res, 200, await options.knowledgeVersions.restore(ws, entryId, scope, targetVersion, call));
          return;
        }
      }

      const verifyMatch = /^\/api\/admin\/(?:workspaces\/([^/]+)\/)?skills\/optimizations\/([^/]+)\/verify$/u.exec(pathname);
      if (method === "POST" && verifyMatch && options.skillSuggestions?.verifyManualEdit) {
        const ws = (verifyMatch[1] ? decodeURIComponent(verifyMatch[1]) : workspaceUid) as WorkspaceUid;
        const id = decodeURIComponent(verifyMatch[2]!);
        const { call } = await authorizeSkillSuggestions(req, ws);
        const body = await readJson(req);
        const actualContent = typeof body["actualTrustedContent"] === "string" ? body["actualTrustedContent"] : "";
        const expectedDigest = typeof body["expectedContentDigest"] === "string" ? body["expectedContentDigest"] : "";
        if (!actualContent || !expectedDigest) {
          throw createSdkError(ErrorCode.InvalidContract, "errors.skill_verify_payload_invalid");
        }
        sendJson(res, 200, await options.skillSuggestions.verifyManualEdit(id, actualContent, expectedDigest, call));
        return;
      }

      if (method === "GET" && pathname === "/api/admin/skills/optimizations") {
        const { call } = await authorizeSkillSuggestions(req, workspaceUid);
        const items = await options.skillSuggestions?.list(workspaceUid, call) ?? [];
        sendJson(res, 200, { items: items.map(({ suggestionId, kind, status, rationale }) => ({ suggestionId, kind, status, rationale })) });
        return;
      }

      const diffMatch = /^\/api\/admin\/skills\/optimizations\/([^/]+)\/diff$/u.exec(pathname);
      if (method === "GET" && diffMatch) {
        const { call, principal } = await authorizeSkillSuggestions(req, workspaceUid);
        const id = decodeURIComponent(diffMatch[1]!);
        const found = await options.skillSuggestions?.read(id, call, `${principal.domain}:${principal.externalId}`);
        if (!found) {
          sendJson(res, 404, { code: ErrorCode.NotFound, message: "suggestion_not_found" });
          return;
        }
        sendJson(res, 200, { suggestionId: found.suggestionId, kind: found.kind, diff: found.diff, rationale: found.rationale });
        return;
      }

      sendJson(res, 404, { code: ErrorCode.NotFound, message: "not_found" });
    } catch (err) {
      if (err instanceof SdkError) {
        const status = err.messageKey === "errors.auth_token_expired" ? 401
          : err.code === ErrorCode.Denied ? 403
            : err.code === ErrorCode.Conflict ? 409
              : err.code === ErrorCode.NotFound ? 404
                : err.code === ErrorCode.InvalidContract ? 400
                  : err.code === ErrorCode.Expired ? 410
                    : err.code === ErrorCode.RateLimited ? 429 : 500;
        sendJson(res, status, { code: err.code, message: err.messageKey });
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      const status = msg.includes(ErrorCode.Denied) ? 403 : msg.includes(ErrorCode.Conflict) ? 409 : msg.includes(ErrorCode.NotFound) ? 404 : 500;
      sendJson(res, status, { code: status === 403 ? ErrorCode.Denied : status === 409 ? ErrorCode.Conflict : ErrorCode.InternalError, message: msg });
    }
  };
}

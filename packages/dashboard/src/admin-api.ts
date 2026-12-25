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
  PluginDataAction, PluginDataPermission,
  type AdminContributionView, type AdminPluginDataOperation, type AdminPluginDataPreview, type AdminPluginDataRequest, type LocaleCode,
} from "@aicr/plugin-sdk/browser";
import type { Authorizer } from "@aicr/plugin-sdk/contracts/auth";
import type { RequestVerifier } from "@aicr/plugin-sdk/contracts/ingress";
import type { ConfigStore } from "@aicr/plugin-sdk/contracts/storage";
import type { KnowledgeComparisonDashboardView, SkillRoutingDashboardView, SkillSuggestionSummary, WorkspaceOperationsView } from "@aicr/plugin-sdk/browser";

import { renderDashboardHtml, type DashboardRenderState } from "./renderer.js";

export interface AdminControlPlaneOptions {
  readonly configStore: ConfigStore;
  readonly requestVerifier: RequestVerifier;
  readonly authorizer: Authorizer;
  readonly listPlugins: (workspaceUid?: WorkspaceUid, call?: Call) => readonly AdminContributionView[] | Promise<readonly AdminContributionView[]>;
  readonly listMountedRoutes?: (workspaceUid: WorkspaceUid, call: Call) => readonly { readonly method: string; readonly path: string; readonly contributionId: string }[] |
    Promise<readonly { readonly method: string; readonly path: string; readonly contributionId: string }[]>;
  readonly pluginData?: {
    describe(installationId: string, call: Call): Promise<object>;
    preview(input: AdminPluginDataRequest, call: Call): Promise<AdminPluginDataPreview>;
    operation(operationId: string, call: Call): Promise<AdminPluginDataOperation>;
    uninstall(input: AdminPluginDataOperation["request"], call: Call): Promise<AdminPluginDataOperation>;
  };
  readonly getEffectiveConfig?: (workspaceUid: WorkspaceUid) => object | undefined;
  readonly listTemplates: () => DashboardRenderState["templates"];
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
const PLUGIN_DATA_BODY_BYTES = 64 * 1024;
const PLUGIN_DATA_ID = /^[a-zA-Z0-9._-]{1,128}$/u;
export const DASHBOARD_ASSETS: ReadonlySet<string> = new Set([
  "/assets/live-review.js",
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

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

/**
 * Unified Admin Control Plane HTTP Handler (P12):
 * - Serves declarative bilingual UI (`GET /admin?locale=zh-CN|en`)
 * - Plugin discovery (`GET /api/admin/plugins`), unified templates (`GET /api/admin/templates`)
 * - Staged Config Preview / CAS Publish / Rollback (`POST /api/admin/config/{preview,publish,rollback}`)
 * - Skill suggestion view & diff export ONLY (explicitly returns 405 on any `/apply` attempt!)
 */
export function createAdminControlPlaneHandler(options: AdminControlPlaneOptions) {
  const audience = options.tokenAudience ?? "admin-api";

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

  async function requireAuth(req: IncomingMessage, workspaceUid: WorkspaceUid, action: string, resource: string) {
    const authHeader = req.headers.authorization ?? "";
    const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    if (!token || !options.requestVerifier.verifyToken) {
      throw new Error(`${ErrorCode.Denied}: missing_token`);
    }
    const call = makeCall(workspaceUid);
    let principal;
    try {
      principal = await options.requestVerifier.verifyToken({ tokenHandle: token, audience }, call);
    } catch (error) {
      if (error instanceof SdkError && error.code === ErrorCode.Expired) {
        throw createSdkError(ErrorCode.Denied, "errors.auth_token_expired");
      }
      throw error;
    }
    const decision = await options.authorizer.decide({ subject: principal, action, resource }, call);
    if (decision.effect !== "allow") {
      throw new Error(`${ErrorCode.Denied}: ${decision.reasonCode}`);
    }
    return { principal, call };
  }

  async function authorizeSkillSuggestions(req: IncomingMessage, workspaceUid: WorkspaceUid) {
    const { principal, call } = await requireAuth(req, workspaceUid, "config:read", `workspace:${workspaceUid}/skills`);
    const review = await options.authorizer.decide({ subject: principal, action: "review:read",
      resource: `workspace:${workspaceUid}/reviews` }, call);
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

      // Declarative bilingual Admin HTML page (zh-CN / en)
      if (method === "GET" && (pathname === "/admin" || pathname === "/")) {
        const locale: LocaleCode = parsed.searchParams.get("locale") === "en" ? "en" : "zh-CN";
        const activeGeneration = await readActiveGeneration(makeCall(workspaceUid));
        const html = renderDashboardHtml({
          locale,
          activeGeneration,
          plugins: await options.listPlugins(),
          templates: options.listTemplates(),
          budget: options.getBudgetSummary(),
          retention: options.getRetentionSummary(workspaceUid),
          loadWorkspaceOperations: options.getWorkspaceOperations !== undefined,
          managePluginData: options.pluginData !== undefined,
        });
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
        res.end(html);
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
        const { call } = await requireAuth(req, workspaceUid, "config:read", `workspace:${workspaceUid}/routes`);
        sendJson(res, 200, { routes: await options.listMountedRoutes?.(workspaceUid, call) ?? [] });
        return;
      }

      if (method === "GET" && pathname === "/api/admin/plugins") {
        const { principal, call } = await requireAuth(req, workspaceUid, "config:read", `workspace:${workspaceUid}/plugins`);
        const [plugins, activeGeneration] = await Promise.all([
          options.listPlugins(workspaceUid, call),
          readActiveGeneration(call),
        ]);
        const decision = await options.authorizer.decide({ subject: principal, action: PluginDataPermission.Uninstall,
          resource: `workspace:${workspaceUid}/plugin-data` }, call);
        sendJson(res, 200, { activeGeneration, plugins: decision.effect === "allow" ? plugins :
          plugins.map((plugin) => ({ ...plugin, actions: plugin.actions.filter(({ permission }) => permission !== PluginDataPermission.Uninstall) })) });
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
          const { operationId, expectedVersion, fingerprint } = body;
          if (typeof operationId !== "string" || !PLUGIN_DATA_ID.test(operationId) || typeof expectedVersion !== "number" ||
              !Number.isSafeInteger(expectedVersion) || expectedVersion < 1 || typeof fingerprint !== "string" || fingerprint.length > 128) {
            throw createSdkError(ErrorCode.InvalidContract, "errors.plugin_data_operation_invalid");
          }
          sendJson(res, 200, await pluginData.uninstall({ ...input, operationId, expectedVersion, fingerprint }, call));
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

      // Skill routing dashboard summary (skill-comparison.svg)
      const skillSummaryMatch = /^\/api\/admin\/workspaces\/([^/]+)\/skills\/routing\/summary$/u.exec(pathname);
      if (method === "GET" && skillSummaryMatch && options.getSkillRoutingSummary) {
        const ws = decodeURIComponent(skillSummaryMatch[1]!) as WorkspaceUid;
        const { call } = await authorizeSkillSuggestions(req, ws);
        sendJson(res, 200, await options.getSkillRoutingSummary(ws, call));
        return;
      }

      // Knowledge comparison dashboard summary (knowledge-comparison.svg)
      const kbCompareMatch = /^\/api\/admin\/workspaces\/([^/]+)\/knowledge\/comparison$/u.exec(pathname);
      if (method === "GET" && kbCompareMatch && options.getKnowledgeComparison) {
        const ws = decodeURIComponent(kbCompareMatch[1]!) as WorkspaceUid;
        const { call } = await requireAuth(req, ws, "config:read", `workspace:${ws}/knowledge`);
        sendJson(res, 200, await options.getKnowledgeComparison(ws, parsed.searchParams.get("baseline") ?? undefined, call));
        return;
      }

      // Knowledge entry immutable versions & restore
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

      // Post-manual-edit re-verification of a skill suggestion/draft (NEVER mutates repository files!)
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
        const status = err.messageKey === "errors.auth_token_expired" ? 401 :
          err.code === ErrorCode.Denied ? 403 : err.code === ErrorCode.Conflict ? 409 :
          err.code === ErrorCode.NotFound ? 404 : err.code === ErrorCode.InvalidContract ? 400 : err.code === ErrorCode.Expired ? 410 : 500;
        sendJson(res, status, { code: err.code, message: err.messageKey });
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      const status = msg.includes(ErrorCode.Denied) ? 403 : msg.includes(ErrorCode.Conflict) ? 409 : msg.includes(ErrorCode.NotFound) ? 404 : 500;
      sendJson(res, status, { code: status === 403 ? ErrorCode.Denied : status === 409 ? ErrorCode.Conflict : ErrorCode.InternalError, message: msg });
    }
  };
}

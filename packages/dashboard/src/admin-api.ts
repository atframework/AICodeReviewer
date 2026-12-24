import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";

import {
  digestStructured,
  ErrorCode,
  type AttemptId,
  type Call,
  type GenerationId,
  type InstanceId,
  type PermissionHandle,
  type WorkspaceId,
  type WorkspaceUid,
} from "@aicr/plugin-sdk";
import type { AdminContributionView, LocaleCode } from "@aicr/plugin-sdk/browser";
import type { Authorizer } from "@aicr/plugin-sdk/contracts/auth";
import type { RequestVerifier } from "@aicr/plugin-sdk/contracts/ingress";
import type { ConfigStore } from "@aicr/plugin-sdk/contracts/storage";

import { renderDashboardHtml, type DashboardRenderState } from "./renderer.js";

export interface AdminControlPlaneOptions {
  readonly configStore: ConfigStore;
  readonly requestVerifier: RequestVerifier;
  readonly authorizer: Authorizer;
  readonly listPlugins: () => readonly AdminContributionView[];
  readonly listMountedRoutes?: () => readonly { readonly method: string; readonly path: string; readonly contributionId: string }[];
  readonly listTemplates: () => DashboardRenderState["templates"];
  readonly listSkillSuggestions: () => readonly { readonly suggestionId: string; readonly kind: string; readonly status: string; readonly rationale: string; readonly diff: string }[];
  readonly getBudgetSummary: () => DashboardRenderState["budget"];
  readonly getRetentionSummary: () => DashboardRenderState["retention"];
  readonly tokenAudience?: string;
}

function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      try {
        const s = Buffer.concat(chunks).toString("utf8");
        resolvePromise(s ? (JSON.parse(s) as Record<string, unknown>) : {});
      } catch (err) {
        rejectPromise(err);
      }
    });
    req.on("error", rejectPromise);
  });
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
  let currentGeneration: string | null = null;

  function makeCall(workspaceUid: WorkspaceUid): Call {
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
        generation: (currentGeneration ?? "gen-0") as GenerationId,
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
    const principal = await options.requestVerifier.verifyToken({ tokenHandle: token, audience }, call);
    const decision = await options.authorizer.decide({ subject: principal, action, resource }, call);
    if (decision.effect !== "allow") {
      throw new Error(`${ErrorCode.Denied}: ${decision.reasonCode}`);
    }
    return { principal, call };
  }

  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = req.method ?? "GET";
    const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = parsed.pathname;
    const workspaceUid = ((req.headers["x-aicr-workspace"] as string | undefined) ?? parsed.searchParams.get("workspace") ?? "default") as WorkspaceUid;

    try {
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
        const html = renderDashboardHtml({
          locale,
          activeGeneration: currentGeneration,
          plugins: options.listPlugins(),
          ...(options.listMountedRoutes ? { mountedRoutes: options.listMountedRoutes() } : {}),
          templates: options.listTemplates(),
          skillSuggestions: options.listSkillSuggestions(),
          budget: options.getBudgetSummary(),
          retention: options.getRetentionSummary(),
        });
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
        res.end(html);
        return;
      }

      if (method === "GET" && pathname === "/api/admin/plugins") {
        await requireAuth(req, workspaceUid, "config:read", `workspace:${workspaceUid}/plugins`);
        sendJson(res, 200, { activeGeneration: currentGeneration, plugins: options.listPlugins() });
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
        const staged = await options.configStore.stage({ operationId, expectedVersion: currentGeneration, inputDigest, payload }, call);
        const prev = currentGeneration ? await options.configStore.get(currentGeneration, call) : null;
        const changedKeys = [...new Set([...Object.keys(prev?.payload ?? {}), ...Object.keys(payload)])].filter(
          (k) => JSON.stringify(prev?.payload[k]) !== JSON.stringify(payload[k]),
        );
        sendJson(res, 200, { candidateId: staged.candidateId, digest: staged.digest, expectedGeneration: currentGeneration, changedKeys });
        return;
      }

      if (method === "POST" && pathname === "/api/admin/config/publish") {
        const { call } = await requireAuth(req, workspaceUid, "config:publish", `workspace:${workspaceUid}/config`);
        const body = await readJson(req);
        const candidateId = String(body["candidateId"] ?? "");
        const expectedGeneration = (body["expectedGeneration"] as string | null | undefined) ?? null;
        const receipt = await options.configStore.publish({ candidateId, expectedGeneration }, call);
        currentGeneration = receipt.id;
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
        const staged = await options.configStore.stage(
          { operationId: `rb-${randomUUID()}`, expectedVersion: currentGeneration, inputDigest: targetSnap.digest, payload: targetSnap.payload },
          call,
        );
        const receipt = await options.configStore.publish({ candidateId: staged.candidateId, expectedGeneration: currentGeneration }, call);
        currentGeneration = receipt.id;
        sendJson(res, 200, { generation: receipt.id, rolledBackTo: targetGeneration, receipt });
        return;
      }

      // Explicitly forbid any automated skill application endpoint (T64, T65)!
      if (/^\/api\/admin\/skills\/optimizations\/[^/]+\/apply$/u.test(pathname)) {
        sendJson(res, 405, { code: ErrorCode.Denied, message: "skill_suggestions_cannot_be_auto_applied" });
        return;
      }

      const diffMatch = /^\/api\/admin\/skills\/optimizations\/([^/]+)\/diff$/u.exec(pathname);
      if (method === "GET" && diffMatch) {
        await requireAuth(req, workspaceUid, "config:read", `workspace:${workspaceUid}/skills`);
        const id = decodeURIComponent(diffMatch[1]!);
        const found = options.listSkillSuggestions().find((s) => s.suggestionId === id);
        if (!found) {
          sendJson(res, 404, { code: ErrorCode.NotFound, message: "suggestion_not_found" });
          return;
        }
        sendJson(res, 200, { suggestionId: found.suggestionId, kind: found.kind, diff: found.diff, rationale: found.rationale });
        return;
      }

      sendJson(res, 404, { code: ErrorCode.NotFound, message: "not_found" });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const status = msg.includes(ErrorCode.Denied) ? 403 : msg.includes(ErrorCode.Conflict) ? 409 : msg.includes(ErrorCode.NotFound) ? 404 : 500;
      sendJson(res, status, { code: status === 403 ? ErrorCode.Denied : status === 409 ? ErrorCode.Conflict : ErrorCode.InternalError, message: msg });
    }
  };
}

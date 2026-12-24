import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

import {
  ErrorCode,
  type AttemptId,
  type Call,
  type GenerationId,
  type InstanceId,
  type PermissionHandle,
  type WorkspaceId,
  type WorkspaceUid,
} from "@aicr/plugin-sdk";
import type { Authorizer } from "@aicr/plugin-sdk/contracts/auth";
import type { Principal, RequestVerifier } from "@aicr/plugin-sdk/contracts/ingress";

import type { TimelineStore } from "../timeline/timeline-store.js";

export interface LiveDetailsServerOptions {
  readonly timelineStore: TimelineStore;
  readonly requestVerifier: RequestVerifier;
  readonly authorizer: Authorizer;
  readonly renderPrometheusMetrics?: () => string;
  readonly tokenAudience?: string;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(body));
}

function mapStatus(err: unknown): { readonly status: number; readonly code: string; readonly message: string } {
  const message = err instanceof Error ? err.message : String(err);
  if (message.includes(ErrorCode.Denied)) return { status: 403, code: ErrorCode.Denied, message };
  if (message.includes(ErrorCode.Expired)) return { status: 410, code: ErrorCode.Expired, message };
  if (message.includes(ErrorCode.NotFound)) return { status: 404, code: ErrorCode.NotFound, message };
  return { status: 500, code: ErrorCode.InternalError, message };
}

/**
 * Live Execution Details, Cross-Replica SSE Stream (`Last-Event-ID`), Audited Content Fetch
 * & Low-Cardinality Prometheus `/metrics` HTTP Handler (P11, T04, T94).
 */
export function createLiveDetailsHandler(options: LiveDetailsServerOptions) {
  const audience = options.tokenAudience ?? "admin-api";

  function makeCall(workspaceUid: WorkspaceUid): Call {
    const signal = new AbortController().signal;
    const deadlineMs = Date.now() + 60_000;
    const opId = `live-${randomUUID()}`;
    return {
      callId: `call-${randomUUID()}`,
      logicalCallId: opId,
      operationId: opId,
      attemptId: "att-0" as AttemptId,
      permissionHandle: `perm-${workspaceUid}` as PermissionHandle,
      scope: {
        workspaceId: workspaceUid as unknown as WorkspaceId,
        workspaceUid,
        instanceId: "live-details" as InstanceId,
        generation: "gen-1" as GenerationId,
        deadlineMs,
        signal,
      },
      fence: 0,
      deadlineMs,
      signal,
    };
  }

  async function authenticateAndAuthorize(req: IncomingMessage, workspaceUid: WorkspaceUid, runId: string): Promise<Principal> {
    const authHeader = req.headers.authorization ?? "";
    const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    if (!token || !options.requestVerifier.verifyToken) {
      throw new Error(`${ErrorCode.Denied}: missing_auth_token`);
    }
    const call = makeCall(workspaceUid);
    const principal = await options.requestVerifier.verifyToken({ tokenHandle: token, audience }, call);
    const decision = await options.authorizer.decide(
      { subject: principal, action: "review:read", resource: `workspace:${workspaceUid}/runs/${runId}` },
      call,
    );
    if (decision.effect !== "allow") {
      throw new Error(`${ErrorCode.Denied}: ${decision.reasonCode}`);
    }
    return principal;
  }

  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = req.method ?? "GET";
    const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = parsed.pathname;

    // Prometheus scrape endpoint (low-cardinality metrics only, zero runId labels)
    if (method === "GET" && pathname === "/metrics" && options.renderPrometheusMetrics) {
      res.writeHead(200, { "content-type": "text/plain; version=0.0.4; charset=utf-8", "cache-control": "no-store" });
      res.end(options.renderPrometheusMetrics());
      return;
    }

    const workspaceUid = ((req.headers["x-aicr-workspace"] as string | undefined) ?? parsed.searchParams.get("workspace") ?? "default") as WorkspaceUid;

    try {
      // GET /api/admin/runs/:runId/timeline
      const tlMatch = /^\/api\/admin\/runs\/([^/]+)\/timeline$/u.exec(pathname);
      if (method === "GET" && tlMatch) {
        const runId = decodeURIComponent(tlMatch[1]!);
        const principal = await authenticateAndAuthorize(req, workspaceUid, runId);
        const afterSeq = Number.parseInt(parsed.searchParams.get("afterSeq") ?? "0", 10) || 0;
        const result = await options.timelineStore.readTimeline(
          { runId, workspaceUid, actor: `${principal.domain}:${principal.externalId}`, afterSeq },
          makeCall(workspaceUid),
        );
        // Group parent-child node hierarchy for 3-pane UI rendering
        const nodes = [...new Set(result.events.map((e) => e.nodeId))];
        sendJson(res, 200, { runId, nodes, ...result });
        return;
      }

      // GET /api/admin/runs/:runId/stream — SSE with Last-Event-ID cross-replica resume!
      const sseMatch = /^\/api\/admin\/runs\/([^/]+)\/stream$/u.exec(pathname);
      if (method === "GET" && sseMatch) {
        const runId = decodeURIComponent(sseMatch[1]!);
        const principal = await authenticateAndAuthorize(req, workspaceUid, runId);
        const lastEventHeader = req.headers["last-event-id"] as string | undefined;
        const afterSeq = Number.parseInt(lastEventHeader ?? parsed.searchParams.get("afterSeq") ?? "0", 10) || 0;
        const result = await options.timelineStore.readTimeline(
          { runId, workspaceUid, actor: `${principal.domain}:${principal.externalId}`, afterSeq },
          makeCall(workspaceUid),
        );
        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-store",
          connection: "keep-alive",
        });
        for (const ev of result.events) {
          res.write(`id: ${ev.seq}\nevent: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
        }
        res.end();
        return;
      }

      // GET /api/admin/runs/:runId/content/:ref — Audited secret-redacted blob fetch (no-store + 410 on expiry!)
      const contentMatch = /^\/api\/admin\/runs\/([^/]+)\/content\/([^/]+)$/u.exec(pathname);
      if (method === "GET" && contentMatch) {
        const runId = decodeURIComponent(contentMatch[1]!);
        const bodyRef = decodeURIComponent(contentMatch[2]!);
        const principal = await authenticateAndAuthorize(req, workspaceUid, runId);
        const content = await options.timelineStore.readContent(
          { runId, workspaceUid, actor: `${principal.domain}:${principal.externalId}`, bodyRef },
          makeCall(workspaceUid),
        );
        res.writeHead(200, {
          "content-type": "text/plain; charset=utf-8",
          "cache-control": "no-store",
        });
        res.end(content);
        return;
      }

      sendJson(res, 404, { code: ErrorCode.NotFound, message: "not_found" });
    } catch (err) {
      const mapped = mapStatus(err);
      sendJson(res, mapped.status, { code: mapped.code, message: mapped.message });
    }
  };
}

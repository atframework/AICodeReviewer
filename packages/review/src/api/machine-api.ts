import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

import {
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
import type { Principal, RequestVerifier, ReviewIntent } from "@aicr/plugin-sdk/contracts/ingress";
import type { TimelineStore } from "@aicr/runtime";

import type { ReviewOutputTarget, ReviewPipeline } from "../pipeline/review-pipeline.js";

export interface MachineApiHandlerOptions {
  readonly pipeline: ReviewPipeline;
  readonly requestVerifier: RequestVerifier;
  readonly timelineStore: TimelineStore;
  readonly tokenAudience?: string;
}

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        resolvePromise(raw ? (JSON.parse(raw) as Record<string, unknown>) : {});
      } catch (err) {
        rejectPromise(err);
      }
    });
    req.on("error", rejectPromise);
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown, extraHeaders: Record<string, string> = {}): void {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    ...extraHeaders,
  });
  res.end(JSON.stringify(body));
}

function mapErrorStatus(err: unknown): { readonly status: number; readonly code: string; readonly message: string } {
  const message = err instanceof Error ? err.message : String(err);
  if (message.includes(ErrorCode.Denied)) return { status: 403, code: ErrorCode.Denied, message };
  if (message.includes(ErrorCode.Conflict)) return { status: 409, code: ErrorCode.Conflict, message };
  if (message.includes(ErrorCode.NotFound)) return { status: 404, code: ErrorCode.NotFound, message };
  if (message.includes(ErrorCode.Expired)) return { status: 410, code: ErrorCode.Expired, message };
  if (message.includes(ErrorCode.InvalidContract)) return { status: 400, code: ErrorCode.InvalidContract, message };
  return { status: 500, code: ErrorCode.InternalError, message };
}

/**
 * Real Machine API HTTP handler (`POST /api/reviews`, `GET /api/reviews/:id`,
 * `POST /api/reviews/:id/cancel`, `GET /api/reviews/:id/timeline`).
 */
export function createMachineApiHandler(options: MachineApiHandlerOptions) {
  const audience = options.tokenAudience ?? "machine-api";

  function buildCall(workspaceUid: WorkspaceUid): Call {
    const signal = new AbortController().signal;
    const deadlineMs = Date.now() + 60_000;
    const opId = `api-${randomUUID()}`;
    return {
      callId: `call-${randomUUID()}`,
      logicalCallId: opId,
      operationId: opId,
      attemptId: "att-0" as AttemptId,
      permissionHandle: `perm-${workspaceUid}` as PermissionHandle,
      scope: {
        workspaceId: workspaceUid as unknown as WorkspaceId,
        workspaceUid,
        instanceId: "machine-api" as InstanceId,
        generation: "gen-1" as GenerationId,
        deadlineMs,
        signal,
      },
      fence: 0,
      deadlineMs,
      signal,
    };
  }

  async function authenticate(req: IncomingMessage, workspaceUid: WorkspaceUid): Promise<Principal> {
    const authHeader = req.headers.authorization ?? "";
    const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    if (!token || !options.requestVerifier.verifyToken) {
      throw new Error(`${ErrorCode.Denied}: missing_bearer_token`);
    }
    return options.requestVerifier.verifyToken({ tokenHandle: token, audience }, buildCall(workspaceUid));
  }

  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = req.method ?? "GET";
    const parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = parsedUrl.pathname;
    const workspaceHeader = (req.headers["x-aicr-workspace"] as string | undefined) ?? parsedUrl.searchParams.get("workspace") ?? "default";
    const workspaceUid = workspaceHeader as WorkspaceUid;

    try {
      const principal = await authenticate(req, workspaceUid);

      // POST /api/reviews
      if (method === "POST" && pathname === "/api/reviews") {
        const body = await readJsonBody(req);
        const requested = body["intent"] as ReviewIntent | undefined;
        const requestKey = req.headers["idempotency-key"];
        const eventId = typeof requested?.sourceEventId === "string" && requested.sourceEventId.trim()
          ? requested.sourceEventId : typeof requestKey === "string" ? requestKey.trim() : "";
        const targetRef = (body["targetRef"] as Record<string, unknown> | undefined) ?? {};
        const modelRef = typeof body["modelRef"] === "string" ? body["modelRef"] : undefined;
        const outputTarget = body["outputTarget"] as ReviewOutputTarget | undefined;
        if (!requested?.repositoryId || typeof requested.sourceInstanceId !== "string" || !requested.sourceInstanceId.trim() || !eventId) {
          sendJson(res, 400, { code: ErrorCode.InvalidContract, message: "errors.review_admission_identity_required" });
          return;
        }
        const intent: ReviewIntent = { ...requested, sourceEventId: eventId };
        const result = await options.pipeline.submitReview({
          workspaceUid,
          principal,
          intent,
          targetRef,
          ...(modelRef !== undefined ? { modelRef } : {}),
          ...(outputTarget ? { outputTarget } : {}),
        });
        if (result.deduplicated) {
          try {
            await options.pipeline.getRun(result.runId, workspaceUid, principal);
          } catch (error) {
            if (!(error instanceof SdkError) || error.code !== ErrorCode.Denied) throw error;
            const { run: _run, ...receipt } = result;
            sendJson(res, 200, receipt);
            return;
          }
        }
        sendJson(res, result.deduplicated ? 200 : 202, result);
        return;
      }

      // POST /api/reviews/:runId/cancel
      const cancelMatch = /^\/api\/reviews\/([^/]+)\/cancel$/u.exec(pathname);
      if (method === "POST" && cancelMatch) {
        const runId = decodeURIComponent(cancelMatch[1]!);
        const body = await readJsonBody(req);
        const reason = typeof body["reason"] === "string" ? body["reason"] : "user_requested";
        const result = await options.pipeline.cancelReview({ runId, workspaceUid, principal, reason });
        sendJson(res, 200, result);
        return;
      }

      // GET /api/reviews/:runId/timeline
      const timelineMatch = /^\/api\/reviews\/([^/]+)\/timeline$/u.exec(pathname);
      if (method === "GET" && timelineMatch) {
        const runId = decodeURIComponent(timelineMatch[1]!);
        // Verify read permission via getRun first
        await options.pipeline.getRun(runId, workspaceUid, principal);
        const afterSeqParam = parsedUrl.searchParams.get("afterSeq");
        const afterSeq = afterSeqParam ? Number.parseInt(afterSeqParam, 10) : 0;
        const result = await options.timelineStore.readTimeline(
          { runId, workspaceUid, actor: `${principal.domain}:${principal.externalId}`, afterSeq },
          buildCall(workspaceUid),
        );
        sendJson(res, 200, result);
        return;
      }

      // GET /api/reviews/:runId
      const getMatch = /^\/api\/reviews\/([^/]+)$/u.exec(pathname);
      if (method === "GET" && getMatch) {
        const runId = decodeURIComponent(getMatch[1]!);
        const result = await options.pipeline.getRun(runId, workspaceUid, principal);
        sendJson(res, 200, result);
        return;
      }

      sendJson(res, 404, { code: ErrorCode.NotFound, message: "route_not_found" });
    } catch (err) {
      const mapped = mapErrorStatus(err);
      sendJson(res, mapped.status, { code: mapped.code, message: mapped.message });
    }
  };
}

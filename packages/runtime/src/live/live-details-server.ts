import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { TLSSocket } from "node:tls";
import { setTimeout as wait } from "node:timers/promises";

import {
  createSdkError,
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
import type { Authorizer } from "@aicr/plugin-sdk/contracts/auth";
import type { Principal, RequestVerifier } from "@aicr/plugin-sdk/contracts/ingress";
import {
  liveHookAttemptSchema, liveHookPolicySchema, liveHookStepSchema,
  type LiveHookAttempt, type LiveHookPage, type LiveHookStep,
} from "@aicr/plugin-sdk/contracts/live";
import type { StateStore } from "@aicr/plugin-sdk/contracts/storage";

import { redactSecrets, type TimelineStore } from "../timeline/timeline-store.js";

const STREAM_WINDOW_MS = 15_000;
const STREAM_POLL_MS = 500;
const STREAM_HEARTBEAT_MS = 5_000;
const INPUT_BODY_LIMIT_BYTES = 200_000;
const HOOK_PAGE_SIZE = 20;

export interface LiveDetailsServerOptions {
  readonly getDiagram?: (runId: string, workspaceUid: WorkspaceUid, principal: Principal, call: Call,
    source?: { findingId: string; edge: string }) => Promise<unknown>;
  readonly timelineStore: TimelineStore;
  readonly hookAttempts?: { readonly store: StateStore; readonly collection: string };
  readonly requestVerifier: RequestVerifier;
  readonly authorizer: Authorizer;
  readonly authenticateRequest?: (req: IncomingMessage, call: Call) => Promise<{
    readonly principal: Principal;
    readonly authMode: "cookie" | "bearer";
  } | null>;
  readonly enforceCsrf?: (req: IncomingMessage, authMode: "cookie" | "bearer") => void;
  readonly listRuns?: (workspaceUid: WorkspaceUid, principal: Principal, cursor?: string) => Promise<unknown>;
  readonly getRunSummary?: (runId: string, workspaceUid: WorkspaceUid, principal: Principal, call: Call) => Promise<Record<string, unknown> | undefined>;
  readonly cancelRun?: (runId: string, workspaceUid: WorkspaceUid, principal: Principal, call: Call) => Promise<unknown>;
  readonly listInputs?: (runId: string, workspaceUid: WorkspaceUid, principal: Principal) => Promise<unknown>;
  readonly submitInput?: (runId: string, workspaceUid: WorkspaceUid, principal: Principal, body: unknown) => Promise<unknown>;
  readonly listManualSkills?: (runId: string, workspaceUid: WorkspaceUid, principal: Principal,
    target: { readonly nodeId: string; readonly planVersion: number; readonly expectedLeaf: string }) => Promise<unknown>;
  readonly submitManualSkill?: (runId: string, workspaceUid: WorkspaceUid, principal: Principal,
    command: unknown, confirmation: unknown, call: Call) => Promise<unknown>;
  readonly revokeManualSkill?: (runId: string, workspaceUid: WorkspaceUid, principal: Principal, operationId: string,
    command: unknown, confirmation: unknown, call: Call) => Promise<unknown>;
  readonly renderPrometheusMetrics?: () => string | Promise<string>;
  readonly tokenAudience?: string;
}

function projectAttempt(raw: Record<string, unknown>, recordVersion: number, details: boolean): LiveHookAttempt | undefined {
  const parsed = liveHookAttemptSchema.safeParse(raw);
  if (!parsed.success) return;
  const attempt = parsed.data;
  if (attempt.destination) attempt.destination = redactSecrets(attempt.destination).redacted;
  if (attempt.channel) attempt.channel = redactSecrets(attempt.channel).redacted;
  const errors = raw["afterErrors"];
  const summary = { ...attempt, recordVersion, observerFailures: Array.isArray(errors) ? errors.length : 0 };
  if (!details) return summary;
  const policy = liveHookPolicySchema.safeParse(raw);
  const rows = raw["steps"];
  if (!policy.success || !Array.isArray(rows)) return summary;
  const steps = new Map<number, LiveHookStep>();
  let droppedSteps = (attempt.droppedSteps ?? 0) + Math.max(0, rows.length - 96);
  for (const rawStep of rows.slice(0, 96)) {
    const step = liveHookStepSchema.safeParse(rawStep);
    if (!step.success) {
      droppedSteps++;
      continue;
    }
    const data = step.data;
    data.instanceId = redactSecrets(data.instanceId).redacted;
    if (attempt.operation !== "delivery.prepare" || data.phase !== "before" || data.decision !== "patch") delete data.changes;
    if (!steps.has(data.seq)) steps.set(data.seq, data);
  }
  return { ...summary, droppedSteps, policy: { ...policy.data, steps: [...steps.values()].sort((a, b) => a.seq - b.seq) } };
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(body));
}

function mapStatus(err: unknown): { readonly status: number; readonly code: string; readonly message: string } {
  if (err instanceof SdkError) {
    if (err.messageKey === "errors.auth_token_expired") return { status: 401, code: ErrorCode.Denied, message: err.messageKey };
    if (err.messageKey === "errors.skill_disclosure_revoked" || err.messageKey === "errors.skill_workspace_denied" || err.messageKey === "errors.content_scope_revoked") {
      return { status: 410, code: "CONTENT_SCOPE_REVOKED", message: err.messageKey };
    }
    if (err.code === ErrorCode.Denied) return { status: 403, code: err.code, message: err.messageKey };
    if (err.code === ErrorCode.Expired) return { status: 410, code: err.code, message: err.messageKey };
    if (err.code === ErrorCode.Conflict) return { status: 409, code: err.code, message: err.messageKey };
    if (err.code === ErrorCode.NotFound) return { status: 404, code: err.code, message: err.messageKey };
    if (err.code === ErrorCode.RateLimited) return { status: 429, code: err.code, message: err.messageKey };
    if (err.code === ErrorCode.InvalidContract) return { status: 400, code: err.code, message: err.messageKey };
  }
  const message = err instanceof Error ? err.message : String(err);
  if (message.includes(ErrorCode.Denied)) return { status: 403, code: ErrorCode.Denied, message };
  if (message.includes(ErrorCode.Expired)) return { status: 410, code: ErrorCode.Expired, message };
  if (message.includes(ErrorCode.Conflict)) return { status: 409, code: ErrorCode.Conflict, message };
  if (message.includes(ErrorCode.NotFound)) return { status: 404, code: ErrorCode.NotFound, message };
  if (message.includes(ErrorCode.RateLimited)) return { status: 429, code: ErrorCode.RateLimited, message };
  if (message.includes(ErrorCode.InvalidContract)) return { status: 400, code: ErrorCode.InvalidContract, message };
  return { status: 500, code: ErrorCode.InternalError, message };
}

async function readInputBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  if (req.headers["content-type"]?.split(";")[0] !== "application/json") {
    req.resume();
    throw createSdkError(ErrorCode.InvalidContract, "errors.review_input_media_type");
  }
  for await (const chunk of req.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    bytes += chunk.length;
    if (bytes > INPUT_BODY_LIMIT_BYTES) {
      req.resume();
      throw createSdkError(ErrorCode.InvalidContract, "errors.review_input_body_too_large");
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    throw createSdkError(ErrorCode.InvalidContract, "errors.review_input_invalid");
  }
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

  async function authenticateAndAuthorize(req: IncomingMessage, workspaceUid: WorkspaceUid, runId: string, action = "review:read"): Promise<Principal> {
    const call = makeCall(workspaceUid);
    let principal: Principal;
    if (options.authenticateRequest) {
      const auth = await options.authenticateRequest(req, call);
      if (!auth) {
        throw new Error(`${ErrorCode.Denied}: missing_auth_token`);
      }
      principal = auth.principal;
      options.enforceCsrf?.(req, auth.authMode);
    } else {
      const authHeader = req.headers.authorization ?? "";
      const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
      if (!token || !options.requestVerifier.verifyToken) {
        throw new Error(`${ErrorCode.Denied}: missing_auth_token`);
      }
      try {
        principal = await options.requestVerifier.verifyToken({ tokenHandle: token, audience }, call);
      } catch (error) {
        if (error instanceof SdkError && error.code === ErrorCode.Expired) {
          throw createSdkError(ErrorCode.Denied, "errors.auth_token_expired");
        }
        throw error;
      }
    }
    const decision = await options.authorizer.decide(
      { subject: principal, action, resource: `workspace:${workspaceUid}/runs/${runId}` },
      call,
    );
    if (decision.effect !== "allow") {
      throw new Error(`${ErrorCode.Denied}: ${decision.reasonCode}`);
    }
    return principal;
  }

  async function hookPage(req: IncomingMessage, workspaceUid: WorkspaceUid, runId: string, cursor: string | undefined,
    limit: number, source: NonNullable<LiveDetailsServerOptions["hookAttempts"]>): Promise<LiveHookPage> {
    const principal = await authenticateAndAuthorize(req, workspaceUid, runId);
    const call = makeCall(workspaceUid);
    if (cursor !== undefined && !liveHookAttemptSchema.shape.attemptId.safeParse(cursor).success) {
      throw createSdkError(ErrorCode.InvalidContract, "errors.hook_cursor_invalid");
    }
    // This checks run ownership and the same immutable expiry as the timeline, even after analysis ends.
    await options.timelineStore.readTimeline({
      runId, workspaceUid, actor: principal.domain + ":" + principal.externalId,
      afterSeq: Number.MAX_SAFE_INTEGER, limit: 1, continuation: cursor !== undefined,
    }, call);
    const details = (await options.authorizer.decide({
      subject: principal, action: "config:read", resource: "workspace:" + workspaceUid + "/runs/" + runId,
    }, call)).effect === "allow";
    const prefix = runId + ":";
    const rows = await source.store.scan<Record<string, unknown>>({
      collection: source.collection, prefix, limit, ...(cursor && { cursor: prefix + cursor }),
    }, call);
    const items: LiveHookAttempt[] = [];
    let missing = 0;
    for (const { key, value, version } of rows.items) {
      if (value?.["runId"] !== runId || value["workspaceUid"] !== workspaceUid) continue;
      const item = projectAttempt(value, version, details);
      if (item && key === prefix + item.attemptId) items.push(item);
      else missing++;
    }
    const next = rows.next?.slice(prefix.length);
    if (rows.next && (!rows.next.startsWith(prefix) || !liveHookAttemptSchema.shape.attemptId.safeParse(next).success || next === cursor)) {
      throw createSdkError(ErrorCode.InvalidContract, "errors.hook_cursor_invalid");
    }
    return { runId, details, items, missing, ...(next && { next }) };
  }

  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = req.method ?? "GET";
    const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = parsed.pathname;

    // Prometheus scrape endpoint (low-cardinality metrics only, zero runId labels)
    if (method === "GET" && pathname === "/metrics" && options.renderPrometheusMetrics) {
      res.writeHead(200, { "content-type": "text/plain; version=0.0.4; charset=utf-8", "cache-control": "no-store" });
      res.end(await options.renderPrometheusMetrics());
      return;
    }

    const workspaceUid = ((req.headers["x-aicr-workspace"] as string | undefined) ?? parsed.searchParams.get("workspace") ?? "default") as WorkspaceUid;

    const hooks = /^\/api\/admin\/runs\/([^/]+)\/hooks(\/stream)?$/u.exec(pathname);
    if (method === "GET" && hooks && options.hookAttempts) {
      // An attempt can acquire its outcome or observer diagnostics after its first page.
      // Resume a broken traversal by ID. A completed traversal resets the cursor so the
      // next snapshot also picks up those changes and out-of-order inserts on other replicas.
      const stop = new AbortController();
      const close = () => stop.abort();
      res.once("close", close);
      const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(STREAM_WINDOW_MS)]);
      try {
        const runId = decodeURIComponent(hooks[1]!);
        const limit = Number(parsed.searchParams.get("limit"));
        const size = Number.isSafeInteger(limit) && limit > 0 ? Math.min(limit, HOOK_PAGE_SIZE) : HOOK_PAGE_SIZE;
        let cursor = (req.headers["last-event-id"] as string | undefined) ?? parsed.searchParams.get("cursor") ?? undefined;
        do {
          const page = await hookPage(req, workspaceUid, runId, cursor, size, options.hookAttempts);
          signal.throwIfAborted();
          if (!hooks[2]) return sendJson(res, 200, page);
          if (!res.headersSent) res.writeHead(200, {
            "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", "x-accel-buffering": "no",
          });
          cursor = page.next;
          if (!res.write(`id: ${cursor ?? ""}\nevent: hooks.page\ndata: ${JSON.stringify(page)}\n\n`)) await once(res, "drain", { signal });
        } while (cursor && !signal.aborted);
      } catch (error) {
        if (!res.destroyed) {
          const { status, code } = mapStatus(error);
          if (!res.headersSent) return sendJson(res, status, { code });
          res.write(`event: subscription.closed\ndata: ${JSON.stringify({ status, code })}\n\n`);
        }
      } finally {
        res.off("close", close);
      }
      if (!res.destroyed) res.end();
      return;
    }

    try {
      const diagram = /^\/api\/admin\/runs\/([^/]+)\/diagram(\/source)?$/u.exec(pathname);
      if (method === "GET" && diagram && options.getDiagram) {
        const runId = decodeURIComponent(diagram[1]!);
        const principal = await authenticateAndAuthorize(req, workspaceUid, runId);
        if (diagram[2] && ([...parsed.searchParams.keys()].some((key) => !["workspace", "findingId", "edge"].includes(key)) ||
            ["findingId", "edge"].some((key) => parsed.searchParams.getAll(key).length !== 1))) {
          throw createSdkError(ErrorCode.InvalidContract, "errors.diagram_source_invalid");
        }
        const call = makeCall(workspaceUid);
        const actor = principal.domain + ":" + principal.externalId;
        await options.timelineStore.readTimeline({
          runId, workspaceUid, actor,
          afterSeq: Number.MAX_SAFE_INTEGER, limit: 1, continuation: true,
        }, call);
        const view = await options.getDiagram(runId, workspaceUid, principal, call, diagram[2] ? {
          findingId: parsed.searchParams.get("findingId") ?? "", edge: parsed.searchParams.get("edge") ?? "",
        } : undefined);
        // Recheck retention after loading the view. Audit only a fixed reference, never paths or source text.
        await options.timelineStore.recordPrivateExport(runId, diagram[2] ? "diagram-source" : "diagram", actor, call);
        sendJson(res, 200, view);
        return;
      }
      if (method === "GET" && pathname === "/api/admin/runs" && options.listRuns) {
        const principal = await authenticateAndAuthorize(req, workspaceUid, "");
        const page = await options.listRuns(workspaceUid, principal, parsed.searchParams.get("cursor") ?? undefined);
        sendJson(res, 200, page);
        return;
      }
      const inputsMatch = /^\/api\/admin\/runs\/([^/]+)\/inputs$/u.exec(pathname);
      if (inputsMatch && ((method === "GET" && options.listInputs) || (method === "POST" && options.submitInput))) {
        const runId = decodeURIComponent(inputsMatch[1]!);
        const principal = await authenticateAndAuthorize(req, workspaceUid, runId);
        await options.timelineStore.readTimeline({
          runId, workspaceUid, actor: `${principal.domain}:${principal.externalId}`, afterSeq: Number.MAX_SAFE_INTEGER, limit: 1, continuation: true,
        }, makeCall(workspaceUid));
        if (method === "GET") sendJson(res, 200, await options.listInputs!(runId, workspaceUid, principal));
        else sendJson(res, 202, await options.submitInput!(runId, workspaceUid, principal, await readInputBody(req)));
        return;
      }
      const skillMatch = /^\/api\/admin\/runs\/([^/]+)\/(skills|skill-invocations)(?:\/([^/]+))?$/u.exec(pathname);
      if (skillMatch && ((skillMatch[2] === "skills" && !skillMatch[3] && method === "GET" && options.listManualSkills) ||
          (skillMatch[2] === "skill-invocations" && (skillMatch[3] ? method === "DELETE" && options.revokeManualSkill
            : method === "POST" && options.submitManualSkill)))) {
        const runId = decodeURIComponent(skillMatch[1]!);
        const principal = await authenticateAndAuthorize(req, workspaceUid, runId);
        const call = makeCall(workspaceUid);
        await options.timelineStore.readTimeline({
          runId, workspaceUid, actor: `${principal.domain}:${principal.externalId}`, afterSeq: Number.MAX_SAFE_INTEGER, limit: 1, continuation: true,
        }, call);
        if (method === "GET") {
          const nodeId = parsed.searchParams.get("nodeId") ?? "";
          const expectedLeaf = parsed.searchParams.get("expectedLeaf") ?? "";
          const planVersion = Number(parsed.searchParams.get("planVersion"));
          if (!nodeId || nodeId.length > 128 || !expectedLeaf || expectedLeaf.length > 128 || !Number.isSafeInteger(planVersion) || planVersion < 1) {
            throw createSdkError(ErrorCode.InvalidContract, "errors.review_input_invalid");
          }
          sendJson(res, 200, await options.listManualSkills!(runId, workspaceUid, principal, { nodeId, planVersion, expectedLeaf }));
        } else {
          const address = req.socket.remoteAddress;
          const forwardedProto = String(req.headers["x-forwarded-proto"] ?? "").split(",")[0]?.trim().toLowerCase();
          if (!(req.socket instanceof TLSSocket && req.socket.encrypted) &&
              forwardedProto !== "https" &&
              address !== "127.0.0.1" && address !== "::1" && address !== "::ffff:127.0.0.1") {
            req.resume();
            throw createSdkError(ErrorCode.Denied, "errors.skill_operator_confirmation_transport");
          }
          const body = await readInputBody(req) as { readonly command?: unknown; readonly confirmation?: unknown } | null;
          if (method === "DELETE") {
            sendJson(res, 200, await options.revokeManualSkill!(runId, workspaceUid, principal, decodeURIComponent(skillMatch[3]!),
              body?.command, body?.confirmation, call));
          } else {
            sendJson(res, 202, await options.submitManualSkill!(runId, workspaceUid, principal, body?.command, body?.confirmation, call));
          }
        }
        return;
      }
      // Retained non-body run summary & sub-views (remain accessible even after 7-day execution body expiry!)
      const summaryMatch = /^\/api\/admin\/runs\/([^/]+)(?:\/(usage|snapshot|report|knowledge))?$/u.exec(pathname);
      if (method === "GET" && summaryMatch && options.getRunSummary) {
        const runId = decodeURIComponent(summaryMatch[1]!);
        const section = summaryMatch[2];
        const principal = await authenticateAndAuthorize(req, workspaceUid, runId);
        const call = makeCall(workspaceUid);
        const summary = await options.getRunSummary(runId, workspaceUid, principal, call);
        if (!summary) {
          sendJson(res, 404, { code: ErrorCode.NotFound, message: "run_not_found" });
          return;
        }
        if (section === "usage") sendJson(res, 200, { runId, usage: summary["usage"] ?? {} });
        else if (section === "snapshot") sendJson(res, 200, { runId, snapshot: summary["snapshot"] ?? null });
        else if (section === "report") sendJson(res, 200, {
          runId, report: summary["report"] ?? null, deliveries: summary["deliveries"] ?? [],
          ...(summary["coverageFailure"] ? { coverageFailure: summary["coverageFailure"] } : {}),
        });
        else if (section === "knowledge") sendJson(res, 200, { runId, knowledge: summary["knowledge"] ?? null });
        else sendJson(res, 200, summary);
        return;
      }

      // POST /api/admin/runs/:runId/cancel (separate review:cancel authorization)
      const cancelMatch = /^\/api\/admin\/runs\/([^/]+)\/cancel$/u.exec(pathname);
      if (method === "POST" && cancelMatch && options.cancelRun) {
        const runId = decodeURIComponent(cancelMatch[1]!);
        const principal = await authenticateAndAuthorize(req, workspaceUid, runId, "review:cancel");
        const result = await options.cancelRun(runId, workspaceUid, principal, makeCall(workspaceUid));
        sendJson(res, 200, result);
        return;
      }

      // GET /api/admin/runs/:runId/timeline
      const tlMatch = /^\/api\/admin\/runs\/([^/]+)\/timeline$/u.exec(pathname);
      if (method === "GET" && tlMatch) {
        const runId = decodeURIComponent(tlMatch[1]!);
        const principal = await authenticateAndAuthorize(req, workspaceUid, runId);
        const afterSeq = Number.parseInt(parsed.searchParams.get("afterSeq") ?? "0", 10) || 0;
        const limitParam = Number.parseInt(parsed.searchParams.get("limit") ?? "", 10);
        const limit = Number.isFinite(limitParam) && limitParam > 0 ? Math.min(limitParam, 500) : undefined;
        const result = await options.timelineStore.readTimeline(
          { runId, workspaceUid, actor: `${principal.domain}:${principal.externalId}`, afterSeq, ...(limit ? { limit } : {}) },
          makeCall(workspaceUid),
        );
        const nodes = [...new Set(result.events.map((e) => e.nodeId))];
        const lastSeq = result.events.at(-1)?.seq ?? afterSeq;
        sendJson(res, 200, { runId, nodes, lastSeq, ...result });
        return;
      }

      // GET /api/admin/runs/:runId/stream — SSE with Last-Event-ID cross-replica resume!
      const sseMatch = /^\/api\/admin\/runs\/([^/]+)\/stream$/u.exec(pathname);
      if (method === "GET" && sseMatch) {
        const runId = decodeURIComponent(sseMatch[1]!);
        const lastEventHeader = req.headers["last-event-id"] as string | undefined;
        let afterSeq = Number.parseInt(lastEventHeader ?? parsed.searchParams.get("afterSeq") ?? "0", 10) || 0;
        let heartbeatAt = Date.now();
        const closed = new AbortController();
        const finish = () => closed.abort();
        res.once("close", finish);
        const signal = AbortSignal.any([closed.signal, AbortSignal.timeout(STREAM_WINDOW_MS)]);
        const send = async (text: string) => {
          signal.throwIfAborted();
          if (!res.write(text)) await once(res, "drain", { signal });
        };
        try {
          do {
            const principal = await authenticateAndAuthorize(req, workspaceUid, runId);
            const result = await options.timelineStore.readTimeline(
              { runId, workspaceUid, actor: `${principal.domain}:${principal.externalId}`, afterSeq, continuation: res.headersSent },
              makeCall(workspaceUid),
            );
            if (!res.headersSent) {
              res.writeHead(200, {
                "content-type": "text/event-stream; charset=utf-8",
                "cache-control": "no-store",
                "x-accel-buffering": "no",
              });
              res.flushHeaders();
            }
            for (const ev of result.events) {
              const eventType = /^[a-z][a-z0-9_.-]*$/u.test(ev.type) ? ev.type : "timeline";
              await send(`id: ${ev.seq}\nevent: ${eventType}\ndata: ${JSON.stringify(ev)}\n\n`);
              afterSeq = ev.seq;
            }
            if (result.finished && !result.hasMore) break;
            if (Date.now() - heartbeatAt >= STREAM_HEARTBEAT_MS) {
              await send(": heartbeat\n\n");
              heartbeatAt = Date.now();
            }
            if (!result.hasMore) await wait(STREAM_POLL_MS, undefined, { signal });
          } while (!signal.aborted);
        } catch (error) {
          if (!signal.aborted && !res.headersSent) throw error;
          if (!signal.aborted && !res.destroyed) {
            const { status, code } = mapStatus(error);
            res.write(`event: subscription.closed\ndata: ${JSON.stringify({ status, code })}\n\n`);
          }
        } finally {
          res.off("close", finish);
        }
        if (!res.destroyed) res.end();
        return;
      }

      // GET /api/admin/runs/:runId/content/:ref — Audited secret-redacted blob fetch (supports HTTP Range + 410 on expiry/scope revocation!)
      const contentMatch = /^\/api\/admin\/runs\/([^/]+)\/content\/([^/]+)$/u.exec(pathname);
      if (method === "GET" && contentMatch) {
        const runId = decodeURIComponent(contentMatch[1]!);
        const bodyRef = decodeURIComponent(contentMatch[2]!);
        const principal = await authenticateAndAuthorize(req, workspaceUid, runId);
        const content = await options.timelineStore.readContent(
          { runId, workspaceUid, actor: `${principal.domain}:${principal.externalId}`, bodyRef },
          makeCall(workspaceUid),
        );
        const buf = Buffer.from(content, "utf8");
        const rangeHeader = req.headers.range;
        if (typeof rangeHeader === "string" && rangeHeader.startsWith("bytes=")) {
          const m = /^bytes=(\d+)-(\d*)$/u.exec(rangeHeader.trim());
          if (m) {
            const start = Number.parseInt(m[1]!, 10);
            const end = m[2] ? Math.min(Number.parseInt(m[2], 10), buf.byteLength - 1) : buf.byteLength - 1;
            if (start < buf.byteLength && end >= start) {
              const slice = buf.subarray(start, end + 1);
              res.writeHead(206, {
                "content-type": "text/plain; charset=utf-8",
                "cache-control": "no-store",
                "accept-ranges": "bytes",
                "content-range": `bytes ${start}-${end}/${buf.byteLength}`,
                "content-length": String(slice.byteLength),
              });
              res.end(slice);
              return;
            }
          }
        }
        res.writeHead(200, {
          "content-type": "text/plain; charset=utf-8",
          "cache-control": "no-store",
          "accept-ranges": "bytes",
        });
        res.end(buf);
        return;
      }

      sendJson(res, 404, { code: ErrorCode.NotFound, message: "not_found" });
    } catch (err) {
      const mapped = mapStatus(err);
      sendJson(res, mapped.status, { code: mapped.code, message: mapped.message });
    }
  };
}

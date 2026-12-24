import { createHash, randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

import type { PluginHost } from "@aicr/plugin-host";
import {
  createSdkError,
  ErrorCode,
  Port,
  type AttemptId,
  type BodyRef,
  type Call,
  type ContributionId,
  type GenerationId,
  type InstanceId,
  type PermissionHandle,
  type Receipt,
  type WorkspaceId,
  type WorkspaceUid,
} from "@aicr/plugin-sdk";
import type {
  Envelope,
  Principal,
  RequestVerifier,
  ReviewIntent,
  Route,
  Trigger,
} from "@aicr/plugin-sdk/contracts/ingress";

/**
 * Dynamic Plugin HTTP Router (C01).
 *
 * Zero hardcoded platform routes: discovers every `Port.Trigger` (and optional paired
 * `Port.RequestVerifier`) from `PluginHost`, invokes `trigger.routes(call)`, compiles
 * parameterised path matchers (e.g. `/hooks/:provider/:connection`),
 * rejects colliding `(method, pattern)` registrations, enforces body limits, content
 * types, signature/token verification, timeouts, and live revocation / generation reload.
 */

export interface MountedPluginRoute {
  readonly method: Route["method"];
  readonly path: string;
  readonly normalizedPattern: string;
  readonly workspaceId: WorkspaceId;
  readonly instanceId: InstanceId;
  readonly contributionId: ContributionId;
  readonly authMode: Route["authMode"];
  readonly maxBodyBytes: number;
  readonly timeoutMs: number;
  readonly contentTypes: readonly string[];
  readonly paramNames: readonly string[];
  readonly regex: RegExp;
  readonly trigger: Trigger;
  readonly verifier?: RequestVerifier;
}

export interface MountedRouteSummary {
  readonly method: Route["method"];
  readonly path: string;
  readonly workspaceId: WorkspaceId;
  readonly instanceId: InstanceId;
  readonly contributionId: ContributionId;
  readonly authMode: Route["authMode"];
}

export interface PluginHttpRouterOptions {
  readonly pluginHost: PluginHost;
  /** Shared raw-body lookup store so trigger plugins can decode `envelope.bodyRef.id`. */
  readonly storeRawBody: (bodyId: string, bytes: Buffer) => void;
  readonly deleteRawBody?: (bodyId: string) => void;
  /** Optional fallback request verifier when a trigger plugin doesn't register its own verifier. */
  readonly defaultVerifier?: RequestVerifier;
  /** Called for each normalized `ReviewIntent` produced by a trigger plugin. */
  readonly onIntents: (
    intents: readonly ReviewIntent[],
    context: {
      readonly route: MountedRouteSummary;
      readonly envelope: Envelope;
      readonly principal: Principal;
    },
    call: Call,
  ) => Promise<Receipt>;
  readonly now?: () => number;
}

export interface PluginHttpRouter {
  /** Reloads all mounted HTTP routes from the active (or specified) `PluginHost` generation. */
  syncFromHost(generation?: GenerationId): Promise<readonly MountedRouteSummary[]>;
  /** Lists all currently mounted plugin-contributed HTTP routes. */
  listMountedRoutes(): readonly MountedRouteSummary[];
  /** Attempts to dispatch an HTTP request; returns `true` if matched (handled), `false` if no plugin owns this route. */
  handle(req: IncomingMessage, res: ServerResponse): Promise<boolean>;
}

function compileRoutePattern(rawPath: string): {
  readonly normalizedPattern: string;
  readonly paramNames: readonly string[];
  readonly regex: RegExp;
} {
  const trimmed = rawPath.trim();
  if (!trimmed.startsWith("/")) {
    throw createSdkError(ErrorCode.InvalidContract, "errors.invalid_route_path", { args: { path: rawPath } });
  }
  const cleanPath = trimmed.length > 1 ? trimmed.replace(/\/+$/u, "") : trimmed;
  const segments = cleanPath.split("/").slice(1);
  const paramNames: string[] = [];
  const normSegments: string[] = [];
  const regexParts: string[] = [];

  for (const seg of segments) {
    if (seg.startsWith(":")) {
      const paramName = seg.slice(1);
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(paramName)) {
        throw createSdkError(ErrorCode.InvalidContract, "errors.invalid_route_param", { args: { path: rawPath, param: seg } });
      }
      paramNames.push(paramName);
      normSegments.push(":*");
      regexParts.push("([^/]+)");
    } else {
      normSegments.push(seg);
      regexParts.push(seg.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"));
    }
  }

  return {
    normalizedPattern: `/${normSegments.join("/")}`,
    paramNames,
    regex: new RegExp(`^/${regexParts.join("/")}$`, "u"),
  };
}

function normalizeHeaders(req: IncomingMessage): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (typeof v === "string") headers[k.toLowerCase()] = v;
    else if (Array.isArray(v)) headers[k.toLowerCase()] = v.join(", ");
  }
  return headers;
}

function sendJson(res: ServerResponse, status: number, body: unknown, extraHeaders: Readonly<Record<string, string>> = {}): void {
  if (res.headersSent) return;
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    ...extraHeaders,
  });
  res.end(JSON.stringify(body));
}

function readBoundedBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let failed = false;
    req.on("data", (chunk: Buffer) => {
      if (failed) return;
      total += chunk.byteLength;
      if (total > maxBytes) {
        failed = true;
        rejectPromise(createSdkError(ErrorCode.InvalidContract, "errors.request_body_too_large", { args: { maxBytes } }));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!failed) resolvePromise(Buffer.concat(chunks));
    });
    req.on("error", (err) => {
      if (!failed) rejectPromise(err);
    });
  });
}

export function createPluginHttpRouter(options: PluginHttpRouterOptions): PluginHttpRouter {
  const now = options.now ?? Date.now;
  let mounted: MountedPluginRoute[] = [];

  function makeCall(workspaceId: WorkspaceId, instanceId: InstanceId, generation: GenerationId, timeoutMs: number): Call {
    const controller = new AbortController();
    const deadlineMs = now() + timeoutMs;
    const opId = `http-${randomUUID()}`;
    return {
      callId: `call-${randomUUID()}`,
      logicalCallId: opId,
      operationId: opId,
      attemptId: "att-0" as AttemptId,
      permissionHandle: `perm-${workspaceId}` as PermissionHandle,
      scope: {
        workspaceId,
        workspaceUid: workspaceId as unknown as WorkspaceUid,
        instanceId,
        generation,
        deadlineMs,
        signal: controller.signal,
      },
      fence: 0,
      deadlineMs,
      signal: controller.signal,
    };
  }

  function toSummary(r: MountedPluginRoute): MountedRouteSummary {
    return {
      method: r.method,
      path: r.path,
      workspaceId: r.workspaceId,
      instanceId: r.instanceId,
      contributionId: r.contributionId,
      authMode: r.authMode,
    };
  }

  return {
    async syncFromHost(generation?: GenerationId): Promise<readonly MountedRouteSummary[]> {
      const genId = generation ?? options.pluginHost.getActiveGeneration();
      if (!genId) {
        mounted = [];
        return [];
      }

      const triggers = options.pluginHost.listContributions(Port.Trigger, { generation: genId });
      const verifiers = options.pluginHost.listContributions(Port.RequestVerifier, { generation: genId });
      const verifierByInstance = new Map<string, RequestVerifier>();
      const verifierByWorkspace = new Map<string, RequestVerifier>();
      for (const v of verifiers) {
        verifierByInstance.set(`${v.workspaceId}/${v.instanceId}`, v.impl);
        verifierByWorkspace.set(v.workspaceId, v.impl);
      }

      const nextRoutes: MountedPluginRoute[] = [];
      const seenKeys = new Map<string, string>();

      for (const t of triggers) {
        const call = makeCall(t.workspaceId, t.instanceId, genId, 10_000);
        const declared = await t.impl.routes(call);
        const verifier =
          verifierByInstance.get(`${t.workspaceId}/${t.instanceId}`) ??
          verifierByWorkspace.get(t.workspaceId) ??
          options.defaultVerifier;

        for (const r of declared) {
          const compiled = compileRoutePattern(r.path);
          const collisionKey = `${r.method}:${compiled.normalizedPattern}`;
          const existingOwner = seenKeys.get(collisionKey);
          if (existingOwner) {
            throw createSdkError(ErrorCode.Conflict, "errors.duplicate_plugin_route", {
              args: {
                method: r.method,
                path: r.path,
                existingOwner,
                conflictingOwner: `${t.workspaceId}/${t.instanceId}`,
              },
            });
          }
          seenKeys.set(collisionKey, `${t.workspaceId}/${t.instanceId}`);
          nextRoutes.push({
            method: r.method,
            path: r.path,
            normalizedPattern: compiled.normalizedPattern,
            workspaceId: t.workspaceId,
            instanceId: t.instanceId,
            contributionId: t.contributionId,
            authMode: r.authMode,
            maxBodyBytes: r.maxBodyBytes,
            timeoutMs: r.timeoutMs,
            contentTypes: r.contentTypes,
            paramNames: compiled.paramNames,
            regex: compiled.regex,
            trigger: t.impl,
            ...(verifier ? { verifier } : {}),
          });
        }
      }

      mounted = nextRoutes;
      return mounted.map(toSummary);
    },

    listMountedRoutes(): readonly MountedRouteSummary[] {
      return mounted.filter((r) => options.pluginHost.isAuthorized(r.workspaceId, r.instanceId)).map(toSummary);
    },

    async handle(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
      const method = (req.method ?? "GET").toUpperCase();
      const parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      const rawPath = parsedUrl.pathname.length > 1 ? parsedUrl.pathname.replace(/\/+$/u, "") : parsedUrl.pathname;

      let matched: MountedPluginRoute | undefined;
      let matchGroups: RegExpExecArray | null = null;
      for (const candidate of mounted) {
        if (candidate.method !== method) continue;
        const exec = candidate.regex.exec(rawPath);
        if (exec) {
          matched = candidate;
          matchGroups = exec;
          break;
        }
      }

      if (!matched || !matchGroups) {
        return false;
      }

      // Live revocation check (immediate cutoff even before generation reload!)
      if (!options.pluginHost.isAuthorized(matched.workspaceId, matched.instanceId)) {
        sendJson(res, 403, {
          code: ErrorCode.Denied,
          message: "plugin_route_authorization_revoked",
        });
        return true;
      }

      const headers = normalizeHeaders(req);
      // Expose matched URL params cleanly in normalized headers for plugin decode
      for (let i = 0; i < matched.paramNames.length; i += 1) {
        const paramName = matched.paramNames[i]!;
        const value = decodeURIComponent(matchGroups[i + 1] ?? "");
        headers[`x-aicr-route-param-${paramName.toLowerCase()}`] = value;
      }
      // Preserve query string for callback verification endpoints (e.g., WeCom/Feishu GET echo)
      if (parsedUrl.search) {
        headers["x-aicr-query"] = parsedUrl.search.slice(1);
      }

      // Content-Type validation for requests with a body
      if (method !== "GET" && method !== "DELETE" && matched.contentTypes.length > 0) {
        const incomingCt = (headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
        const allowed = matched.contentTypes.map((c) => c.toLowerCase());
        if (!allowed.includes("*/*") && (!incomingCt || !allowed.includes(incomingCt))) {
          sendJson(res, 415, {
            code: ErrorCode.InvalidContract,
            message: `unsupported_content_type:${incomingCt || "missing"}`,
          });
          return true;
        }
      }

      let rawBody: Buffer;
      try {
        rawBody = await readBoundedBody(req, matched.maxBodyBytes);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes("request_body_too_large")) {
          sendJson(res, 413, { code: ErrorCode.InvalidContract, message: "request_body_too_large" });
          return true;
        }
        sendJson(res, 400, { code: ErrorCode.InvalidContract, message: msg });
        return true;
      }

      const bodyId = `body-${randomUUID()}`;
      const bodyDigest = `sha256:${createHash("sha256").update(rawBody).digest("hex")}`;
      const bodyRef: BodyRef = {
        id: bodyId,
        kind: "http_request_body",
        digest: bodyDigest,
        byteLength: rawBody.byteLength,
        mediaType: (headers["content-type"] ?? "application/octet-stream").split(";")[0]!.trim(),
        scope: `workspace:${matched.workspaceId}`,
      };
      options.storeRawBody(bodyId, rawBody);

      const genId = options.pluginHost.getActiveGeneration() ?? ("gen-0" as GenerationId);
      const call = makeCall(matched.workspaceId, matched.instanceId, genId, matched.timeoutMs);

      try {
        const runWithTimeout = async <T>(work: Promise<T>): Promise<T> => {
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            return await Promise.race([
              work,
              new Promise<never>((_res, rej) => {
                timer = setTimeout(
                  () => rej(createSdkError(ErrorCode.Timeout, "errors.plugin_route_timeout")),
                  matched!.timeoutMs,
                );
              }),
            ]);
          } finally {
            if (timer) clearTimeout(timer);
          }
        };

        // 1. Authenticate / verify signature BEFORE invoking plugin `normalize()`
        let principal: Principal;
        if (matched.authMode === "none") {
          principal = {
            domain: "public",
            externalId: req.socket.remoteAddress ?? "anonymous",
            authStrength: "signature",
            scopes: ["trigger:invoke"],
          };
        } else if (matched.authMode === "signature") {
          if (!matched.verifier?.verifyRaw) {
            sendJson(res, 401, { code: ErrorCode.Denied, message: "missing_signature_verifier" });
            return true;
          }
          principal = await runWithTimeout(
            matched.verifier.verifyRaw({ bodyRef, headers, at: now() }, call),
          );
        } else {
          // authMode === "token"
          const authHeader = headers["authorization"] ?? "";
          const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
          const tokenHandle =
            bearer || headers["x-gitlab-token"] || headers["x-aicr-token"] || "";
          if (!tokenHandle || !matched.verifier?.verifyToken) {
            sendJson(res, 401, { code: ErrorCode.Denied, message: "missing_or_invalid_token" });
            return true;
          }
          principal = await runWithTimeout(
            matched.verifier.verifyToken({ tokenHandle, audience: matched.instanceId }, call),
          );
        }

        // 2. Construct immutable Envelope & call plugin `normalize()`
        const envelope: Envelope = {
          sourceInstanceId: matched.instanceId,
          receivedAt: now(),
          method,
          path: rawPath,
          headers,
          bodyRef,
          ...(req.socket.remoteAddress ? { remoteAddress: req.socket.remoteAddress } : {}),
        };

        const intents = await runWithTimeout(matched.trigger.normalize({ envelope, principal }, call));
        const receipt = await runWithTimeout(
          options.onIntents(intents, { route: toSummary(matched), envelope, principal }, call),
        );
        const reply = await runWithTimeout(matched.trigger.ack(receipt, call));
        sendJson(res, reply.status, reply.body, reply.headers);
        return true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes(ErrorCode.Denied) || msg.includes("invalid_signature") || msg.includes("unauthorized")) {
          sendJson(res, 401, { code: ErrorCode.Denied, message: msg });
        } else if (msg.includes(ErrorCode.Timeout)) {
          sendJson(res, 504, { code: ErrorCode.Timeout, message: msg });
        } else if (msg.includes(ErrorCode.Conflict)) {
          sendJson(res, 409, { code: ErrorCode.Conflict, message: msg });
        } else if (msg.includes(ErrorCode.InvalidContract)) {
          sendJson(res, 400, { code: ErrorCode.InvalidContract, message: msg });
        } else {
          sendJson(res, 500, { code: ErrorCode.InternalError, message: msg });
        }
        return true;
      } finally {
        options.deleteRawBody?.(bodyId);
      }
    },
  };
}

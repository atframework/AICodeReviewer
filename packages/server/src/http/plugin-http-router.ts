import { createHash, randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

import { DASHBOARD_ASSETS } from "@aicr/dashboard";
import type { PluginHost } from "@aicr/plugin-host";
import {
  createSdkError,
  ErrorCode,
  Port,
  SdkError,
  type AttemptId,
  type BodyRef,
  type Call,
  type ContributionId,
  type GenerationId,
  type HookOperation,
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

const HOST_ROUTES = ["/", "/admin", "/healthz", "/readyz", "/metrics", "/favicon.svg", ...DASHBOARD_ASSETS];
const HOST_ROUTE_PREFIXES = ["/api/admin", "/api/reviews"];
const ROUTE_REVOKED = "plugin_route_authorization_revoked";
const ROUTE_FAILURE_STATUS: Partial<Record<ErrorCode, number>> = {
  [ErrorCode.Denied]: 401,
  [ErrorCode.HookDenied]: 403,
  [ErrorCode.Timeout]: 504,
  [ErrorCode.Conflict]: 409,
  [ErrorCode.InvalidContract]: 400,
};
const INGRESS_HOOK_PATCH_FIELDS = new Set<string>();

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
  readonly generation: GenerationId;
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

export interface IngressEventReport {
  readonly at: number;
  readonly durationMs: number;
  readonly workspaceId: WorkspaceId;
  readonly instanceId: InstanceId;
  readonly contributionId: ContributionId;
  readonly method: string;
  readonly path: string;
  readonly repositoryId?: string;
  readonly eventType?: string;
  readonly status: "accepted" | "deduplicated" | "ignored" | "rejected";
  readonly reasonCode?: string;
  readonly runId?: string;
  readonly httpStatus: number;
}

export interface PluginHttpRouterOptions {
  readonly pluginHost: PluginHost;
  readonly assertRouteActive?: (route: MountedRouteSummary, call: Call) => Promise<void>;
  /** Shared raw-body lookup store so trigger plugins can decode `envelope.bodyRef.id`. */
  readonly storeRawBody: (bodyId: string, bytes: Buffer, ref: BodyRef, call: Call) => void;
  readonly deleteRawBody?: (bodyId: string) => void;
  /** Platform token verifier for token routes that do not declare their own. */
  readonly defaultVerifier?: RequestVerifier;
  /** Only host-configured VCS receivers may accept the legacy CLI machine key. */
  readonly acceptsMachineKey?: (route: MountedRouteSummary) => boolean;
  /** Called for each normalized `ReviewIntent` produced by a trigger plugin. */
  readonly onIntents: (
    intents: readonly ReviewIntent[],
    context: {
      readonly route: MountedRouteSummary;
      readonly envelope: Envelope;
      readonly principal: Principal;
      readonly machineKey: boolean;
      /** Host-only, after resolving the verified workspace and repository. */
      readonly markAuthorized: (intent: ReviewIntent, refKind?: "branch" | "tag") => void;
    },
    call: Call,
  ) => Promise<Receipt>;
  readonly onIngressEvent?: (event: IngressEventReport) => void | Promise<void>;
  readonly now?: () => number;
}

export interface PluginHttpRouter {
  /** Reloads all mounted HTTP routes from the active (or specified) `PluginHost` generation. */
  prepareRoutes(generation: GenerationId): Promise<() => void>;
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

function routeSegmentsOverlap(pattern: string, prefix: string): boolean {
  const segments = pattern.split("/");
  const required = prefix.split("/");
  return segments.length >= required.length && required.every((part, index) =>
    segments[index] === ":*" || part === ":*" || segments[index] === part);
}

function normalizeHeaders(req: IncomingMessage): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.headers)) {
    const name = k.toLowerCase();
    if (name.startsWith("x-aicr-route-param-") || name === "x-aicr-query") continue;
    if (typeof v === "string") headers[name] = v;
    else if (Array.isArray(v)) headers[name] = v.join(", ");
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
  res.end(typeof body === "string" && extraHeaders["content-type"] === "text/plain; charset=utf-8" ? body : JSON.stringify(body));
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

  function makeCall(workspaceId: WorkspaceId, instanceId: InstanceId, generation: GenerationId, timeoutMs: number, signal = AbortSignal.timeout(timeoutMs)): Call {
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
        signal,
      },
      fence: 0,
      deadlineMs,
      signal,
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

      const activate = await this.prepareRoutes(genId);
      activate();
      return mounted.map(toSummary);
    },

    async prepareRoutes(genId) {
      const triggers = options.pluginHost.listContributions(Port.Trigger, { generation: genId });
      const verifiers = options.pluginHost.listContributions(Port.RequestVerifier, { generation: genId });
      const verifierByInstance = new Map<string, RequestVerifier[]>();
      for (const v of verifiers) {
        const key = `${v.workspaceId}/${v.instanceId}`;
        const entries = verifierByInstance.get(key) ?? [];
        entries.push(v.impl);
        verifierByInstance.set(key, entries);
      }

      const nextRoutes: MountedPluginRoute[] = [];
      for (const t of triggers) {
        const call = makeCall(t.workspaceId, t.instanceId, genId, 10_000);
        const declared = await t.impl.routes(call);
        for (const r of declared) {
          const candidates = (verifierByInstance.get(`${t.workspaceId}/${t.instanceId}`) ?? []).filter((verifier) =>
            r.authMode === "signature" ? verifier.verifyRaw : r.authMode === "token" && verifier.verifyToken);
          if (candidates.length > 1) {
            throw createSdkError(ErrorCode.Conflict, "errors.plugin_route_verifier_ambiguous", { args: { path: r.path } });
          }
          const verifier = candidates[0] ?? (r.authMode === "token" ? options.defaultVerifier : undefined);
          const compiled = compileRoutePattern(r.path);
          if (HOST_ROUTES.some((path) => compiled.regex.test(path)) ||
              HOST_ROUTE_PREFIXES.some((prefix) => routeSegmentsOverlap(compiled.normalizedPattern, prefix))) {
            throw createSdkError(ErrorCode.Conflict, "errors.plugin_route_reserved", { args: { path: r.path } });
          }
          const existing = nextRoutes.find((route) => route.method === r.method &&
            routeSegmentsOverlap(compiled.normalizedPattern, route.normalizedPattern) && routeSegmentsOverlap(route.normalizedPattern, compiled.normalizedPattern));
          if (existing) {
            throw createSdkError(ErrorCode.Conflict, "errors.duplicate_plugin_route", {
              args: {
                method: r.method,
                path: r.path,
                existingOwner: `${existing.workspaceId}/${existing.instanceId}`,
                conflictingOwner: `${t.workspaceId}/${t.instanceId}`,
              },
            });
          }
          nextRoutes.push({
            generation: genId,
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

      return () => { mounted = nextRoutes; };
    },

    listMountedRoutes(): readonly MountedRouteSummary[] {
      const active = options.pluginHost.getActiveGeneration();
      return mounted.filter((r) => r.generation === active && options.pluginHost.isAuthorized(r.workspaceId, r.instanceId)).map(toSummary);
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

      const started = performance.now();
      async function reportIngress(event: Omit<IngressEventReport, "durationMs">): Promise<void> {
        if (!options.onIngressEvent) return;
        try {
          await options.onIngressEvent({ ...event, durationMs: Math.round(performance.now() - started) });
        } catch {
          // Auxiliary redacted event telemetry must never break ingress replies.
        }
      }

      // Live revocation check (immediate cutoff even before generation reload!)
      if (!options.pluginHost.isAuthorized(matched.workspaceId, matched.instanceId)) {
        await reportIngress({
          at: now(), workspaceId: matched.workspaceId, instanceId: matched.instanceId, contributionId: matched.contributionId,
          method, path: rawPath, status: "rejected", reasonCode: ROUTE_REVOKED, httpStatus: 403,
        });
        sendJson(res, 403, {
          code: ErrorCode.Denied,
          message: ROUTE_REVOKED,
        });
        return true;
      }
      if (options.assertRouteActive) {
        try {
          await options.assertRouteActive(toSummary(matched), makeCall(matched.workspaceId, matched.instanceId, matched.generation, matched.timeoutMs));
        } catch (error) {
          const denied = error instanceof SdkError && error.code === ErrorCode.Denied;
          const httpStatus = denied ? 403 : 503;
          const reasonCode = denied ? ROUTE_REVOKED : "plugin_route_binding_unavailable";
          await reportIngress({
            at: now(), workspaceId: matched.workspaceId, instanceId: matched.instanceId, contributionId: matched.contributionId,
            method, path: rawPath, status: "rejected", reasonCode, httpStatus,
          });
          sendJson(res, httpStatus, { code: denied ? ErrorCode.Denied : ErrorCode.TransportError,
            message: reasonCode });
          return true;
        }
      }

      const headers = normalizeHeaders(req);
      try {
        for (let i = 0; i < matched.paramNames.length; i += 1) {
          const paramName = matched.paramNames[i]!;
          headers[`x-aicr-route-param-${paramName.toLowerCase()}`] = decodeURIComponent(matchGroups[i + 1] ?? "");
        }
      } catch {
        sendJson(res, 400, { code: ErrorCode.InvalidContract, message: "invalid_route_parameter" });
        return true;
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
        if (err instanceof SdkError && err.messageKey === "errors.request_body_too_large") {
          sendJson(res, 413, { code: ErrorCode.InvalidContract, message: "request_body_too_large" });
          return true;
        }
        sendJson(res, 400, { code: ErrorCode.InvalidContract, message: "request_body_unavailable" });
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
      const route = matched;
      if (route.generation !== options.pluginHost.getActiveGeneration()) {
        sendJson(res, 503, { code: ErrorCode.Conflict, message: "plugin_routes_reloading" });
        return true;
      }
      const pinId = `plugin-http-${randomUUID()}`;
      let authorized: Pick<IngressEventReport, "workspaceId" | "instanceId" | "repositoryId" | "eventType"> | undefined;

      try {
        const pin = options.pluginHost.acquireRunPin(pinId, route.workspaceId, route.generation);
        const timeout = AbortSignal.timeout(route.timeoutMs);
        const signal = AbortSignal.any([pin.signal, timeout]);
        const call = makeCall(route.workspaceId, route.instanceId, pin.generation, route.timeoutMs, signal);
        options.storeRawBody(bodyId, rawBody, bodyRef, call);
        const stopped = () => timeout.aborted ? createSdkError(ErrorCode.Timeout, "errors.plugin_route_timeout")
          : createSdkError(ErrorCode.Denied, ROUTE_REVOKED);
        const check = async () => {
          try {
            await options.assertRouteActive?.(toSummary(route), call);
          } catch (error) {
            if (error instanceof SdkError && error.code === ErrorCode.Denied) throw stopped();
            throw error;
          }
          if (signal.aborted || !options.pluginHost.isAuthorized(route.workspaceId, route.instanceId)) throw stopped();
        };
        const dispatch = async <T>(work: () => Promise<T>): Promise<T> => {
          await check();
          let stop: () => void = () => {};
          try {
            const aborted = new Promise<never>((_resolve, reject) => { stop = () => reject(stopped()); });
            signal.addEventListener("abort", stop, { once: true });
            signal.throwIfAborted();
            const result = await Promise.race([aborted, Promise.resolve().then(work)]);
            await check();
            return result;
          } finally {
            signal.removeEventListener("abort", stop);
          }
        };
        const hookInput = { method, route: route.path, authMode: route.authMode, bodyBytes: bodyRef.byteLength, bodyDigest };
        async function paired<T>(operation: HookOperation, work: () => Promise<T>, receipt?: (value: T) => string): Promise<T> {
          let actual: T | undefined;
          const outcome = await dispatch(() => options.pluginHost.runPairedOperation(operation, hookInput, {
            ...call, operationId: `${call.operationId}/${operation}`,
          }, async () => {
            actual = await dispatch(work);
            // Provide outcome metadata without copying credentials, verified
            // identities or normalized request bodies into observer hooks.
            return { receiptId: receipt?.(actual) };
          }, { allowedPatchFields: INGRESS_HOOK_PATCH_FIELDS, receiptRef: ({ receiptId }) => receiptId }));
          if (outcome.state !== "ok") {
            if (outcome.error) throw new SdkError(outcome.error);
            throw createSdkError(ErrorCode.InternalError, "errors.ingress_hook_outcome_missing");
          }
          return actual!;
        }

        // 1. Authenticate / verify signature BEFORE invoking plugin `normalize()`
        let machineKey = false;
        const principal = await paired<Principal>("ingress.verify", async () => {
          if (route.authMode === "none") {
            return { domain: "public", externalId: req.socket.remoteAddress ?? "anonymous", authStrength: "signature", scopes: ["trigger:invoke"] };
          }
          if (route.authMode === "signature") {
            if (!route.verifier?.verifyRaw) throw createSdkError(ErrorCode.Denied, "errors.missing_signature_verifier");
            return route.verifier.verifyRaw({ bodyRef, headers, at: now() }, call);
          }
          const authHeader = headers["authorization"] ?? "";
          const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
          const token = bearer || headers["x-gitlab-token"] || headers["x-aicr-token"];
          machineKey = !token && Boolean(headers["x-api-key"]) && route.verifier === options.defaultVerifier &&
            options.acceptsMachineKey?.(toSummary(route)) === true;
          const tokenHandle = token || (machineKey && headers["x-api-key"]);
          if (!tokenHandle || !route.verifier?.verifyToken) throw createSdkError(ErrorCode.Denied, "errors.missing_or_invalid_token");
          if (machineKey) delete headers["x-api-key"];
          return route.verifier.verifyToken({ tokenHandle, audience: machineKey ? "machine-api" : route.instanceId }, call);
        });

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

        const intents = await paired("ingress.normalize", () => route.trigger.normalize({ envelope, principal }, call));
        // A machine key carries explicit grants. A shared trigger cannot grant it
        // additional workspaces just because the submitted repository exists.
        if (machineKey && (!principal.scopes.includes("review:create") ||
          intents.some((intent) => !principal.scopes.includes("workspace:*") && !principal.scopes.includes("workspace:" + intent.workspaceId)))) {
          throw createSdkError(ErrorCode.Denied, "errors.review_create_denied");
        }
        const receipt = await paired("ingress.accept",
          () => options.onIntents(intents, {
            route: toSummary(route), envelope, principal, machineKey,
            markAuthorized(intent, refKind) {
              if (route.authMode === "none" || intents.length !== 1 || intents[0] !== intent) return;
              authorized = {
                workspaceId: intent.workspaceId as WorkspaceId,
                instanceId: intent.sourceInstanceId as InstanceId,
                repositoryId: intent.repositoryId,
                eventType: `${intent.targetKind}:${intent.action}` + (refKind ? ":" + refKind : ""),
              };
            },
          }, call),
          (accepted) => accepted.id,
        );
        const reply = await dispatch(() => route.trigger.ack(receipt, call));
        const firstIntent = intents[0];
        const eventStatus: IngressEventReport["status"] =
          receipt.state === "rejected" ? "rejected"
            : intents.length === 0 || receipt.reasonCode === "excluded_push_branch" || receipt.reasonCode === "p4_outside_view" ? "ignored"
              : receipt.reasonCode === "deduplicated" ? "deduplicated"
                : "accepted";
        await reportIngress({
          at: now(),
          workspaceId: (firstIntent?.workspaceId ?? route.workspaceId) as WorkspaceId,
          instanceId: (firstIntent?.sourceInstanceId ?? route.instanceId) as InstanceId,
          contributionId: route.contributionId,
          method,
          path: rawPath,
          ...(firstIntent?.repositoryId ? { repositoryId: firstIntent.repositoryId } : {}),
          ...(firstIntent?.targetKind ? { eventType: `${firstIntent.targetKind}:${firstIntent.action}` } : {}),
          status: eventStatus,
          ...(receipt.reasonCode ? { reasonCode: receipt.reasonCode } : {}),
          ...(eventStatus !== "ignored" && receipt.state === "confirmed" ? { runId: receipt.id } : {}),
          httpStatus: reply.status,
        });
        sendJson(res, reply.status, reply.body, reply.headers);
        return true;
      } catch (err) {
        if (!options.pluginHost.isAuthorized(route.workspaceId, route.instanceId) ||
            (err instanceof SdkError && err.messageKey === ROUTE_REVOKED)) {
          await reportIngress({
            at: now(), workspaceId: route.workspaceId, instanceId: route.instanceId, contributionId: route.contributionId,
            method, path: rawPath, status: "rejected", reasonCode: ROUTE_REVOKED, httpStatus: 403,
          });
          sendJson(res, 403, { code: ErrorCode.Denied, message: ROUTE_REVOKED });
        } else {
          const code = err instanceof SdkError ? err.code : ErrorCode.InternalError;
          const httpStatus = ROUTE_FAILURE_STATUS[code] ?? 500;
          const reasonCode = err instanceof SdkError ? err.messageKey : "plugin_route_failed";
          const target = authorized && code !== ErrorCode.Denied && code !== ErrorCode.HookDenied &&
            route.generation === options.pluginHost.getActiveGeneration() &&
            options.pluginHost.isAuthorized(authorized.workspaceId, authorized.instanceId) ? authorized : undefined;
          await reportIngress({
            at: now(), workspaceId: route.workspaceId, instanceId: route.instanceId, contributionId: route.contributionId,
            ...target,
            method, path: rawPath, status: "rejected", reasonCode, httpStatus,
          });
          sendJson(res, httpStatus, { code, message: reasonCode });
        }
        return true;
      } finally {
        options.deleteRawBody?.(bodyId);
        await options.pluginHost.releaseRunPin(pinId);
      }
    },
  };
}

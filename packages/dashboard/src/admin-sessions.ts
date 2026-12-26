import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { TLSSocket } from "node:tls";

import {
  createSdkError,
  ErrorCode,
  SdkError,
  type Call,
} from "@aicr/plugin-sdk";
import type { Authenticator, Authorizer } from "@aicr/plugin-sdk/contracts/auth";
import type { Principal, RequestVerifier } from "@aicr/plugin-sdk/contracts/ingress";
import type { StateStore } from "@aicr/plugin-sdk/contracts/storage";

export const ADMIN_SESSION_COOKIE = "aicr_admin_session";
export const ADMIN_SESSIONS_COLLECTION = "admin_sessions";
export const ADMIN_AUTH_AUDIT_COLLECTION = "admin_auth_audit";
export const DEFAULT_ADMIN_SESSION_TTL_SECONDS = 28_800;

const DEFAULT_THROTTLE_WINDOW_MS = 60_000;
const DEFAULT_MAX_FAILED_ATTEMPTS = 5;
const MUTATING_METHODS = new Set(["POST", "PUT", "DELETE", "PATCH"]);

export interface PersistedAdminSession {
  readonly sessionHash: string;
  readonly principal: Principal;
  readonly role: string;
  readonly workspaces: readonly string[];
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly credentialDigest?: string;
}

export interface AdminSessionPrincipalView {
  readonly domain: string;
  readonly externalId: string;
  readonly displayName: string;
}

export interface AdminSessionInfo {
  readonly authenticated: true;
  readonly authMode: "cookie" | "bearer";
  readonly principal: AdminSessionPrincipalView;
  readonly role: string;
  readonly workspaces: readonly string[];
  readonly expiresAt: number | null;
}

export interface AuthenticatedAdminRequest {
  readonly principal: Principal;
  readonly authMode: "cookie" | "bearer";
  readonly expiresAt?: number;
  readonly sessionHash?: string;
}

export interface AdminLoginSuccess {
  readonly ok: true;
  readonly sessionId: string;
  readonly cookieHeader: string;
  readonly session: AdminSessionInfo;
}

export interface AdminLoginFailure {
  readonly ok: false;
  readonly status: 400 | 401 | 429;
  readonly code: string;
  readonly message: string;
  readonly retryAfterSeconds?: number;
}

export interface AdminSessionManagerOptions {
  readonly stateStore?: StateStore;
  readonly authenticator?: Authenticator;
  readonly requestVerifier: RequestVerifier;
  readonly authorizer: Authorizer;
  readonly sessionTtlSeconds?: number;
  readonly tokenAudience?: string;
  readonly listKnownWorkspaces?: () => readonly string[];
  readonly isPrincipalValid?: (principal: Principal, credentialDigest?: string) => boolean;
  readonly getCredentialDigest?: (principal: Principal) => string | undefined;
  readonly now?: () => number;
  readonly throttleWindowMs?: number;
  readonly maxFailedAttempts?: number;
}

export interface AdminSessionManager {
  authenticateRequest(req: IncomingMessage, call: Call): Promise<AuthenticatedAdminRequest | null>;
  enforceCsrf(req: IncomingMessage, authMode: "cookie" | "bearer"): void;
  buildSessionInfo(auth: AuthenticatedAdminRequest, call: Call): Promise<AdminSessionInfo>;
  login(
    req: IncomingMessage,
    credentials: { readonly username?: unknown; readonly password?: unknown },
    call: Call,
  ): Promise<AdminLoginSuccess | AdminLoginFailure>;
  logout(req: IncomingMessage, call: Call): Promise<{ readonly cookieHeader: string; readonly revoked: boolean }>;
  sweepExpired(call: Call): Promise<number>;
}

export function hashSessionId(sessionId: string): string {
  return createHash("sha256").update(sessionId, "utf8").digest("hex");
}

export function parseCookies(header: string | undefined): Record<string, string> {
  if (!header) return {};
  const result: Record<string, string> = {};
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const rawVal = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      result[key] = decodeURIComponent(rawVal);
    } catch {
      result[key] = rawVal;
    }
  }
  return result;
}

export function isSecureHttpRequest(req: IncomingMessage): boolean {
  if (req.socket instanceof TLSSocket && req.socket.encrypted) return true;
  const forwarded = req.headers["x-forwarded-proto"];
  const first = (Array.isArray(forwarded) ? forwarded[0] : forwarded)?.split(",")[0]?.trim().toLowerCase();
  return first === "https";
}

export function buildSessionCookieHeader(value: string, maxAgeSeconds: number, secure: boolean): string {
  const safeAge = Math.max(0, Math.floor(maxAgeSeconds));
  const attrs = [
    `${ADMIN_SESSION_COOKIE}=${encodeURIComponent(value)}`,
    "HttpOnly",
    "SameSite=Lax",
    "Path=/",
    `Max-Age=${safeAge}`,
  ];
  if (secure) attrs.push("Secure");
  return attrs.join("; ");
}

function firstHeaderValue(raw: string | string[] | undefined): string {
  const str = Array.isArray(raw) ? raw[0] : raw;
  return str?.split(",")[0]?.trim() ?? "";
}

function hostHasExplicitPort(host: string): boolean {
  if (host.startsWith("[")) {
    const closeIdx = host.indexOf("]");
    return closeIdx > 0 && host[closeIdx + 1] === ":";
  }
  return host.includes(":");
}

function expectedRequestHosts(req: IncomingMessage): {
  readonly exact: Set<string>;
  readonly portlessProxiedHostnames: Set<string>;
} {
  const exact = new Set<string>();
  const portlessProxiedHostnames = new Set<string>();
  const forwardedPort = firstHeaderValue(req.headers["x-forwarded-port"]);
  const validPort = /^\d{1,5}$/u.test(forwardedPort) ? forwardedPort : "";
  const isProxied = Boolean(
    req.headers["x-forwarded-host"] || req.headers["x-forwarded-proto"] || req.headers["x-forwarded-for"],
  );
  const add = (raw: string | string[] | undefined) => {
    const str = Array.isArray(raw) ? raw[0] : raw;
    if (!str) return;
    for (const part of str.split(",")) {
      const normalized = part.trim().toLowerCase();
      if (!normalized) continue;
      exact.add(normalized);
      if (!hostHasExplicitPort(normalized)) {
        if (validPort) {
          exact.add(`${normalized}:${validPort}`);
        } else if (isProxied) {
          // Reverse proxies such as Caddy (`header_up Host {host}`) or Nginx
          // (`proxy_set_header Host $host`) strip non-default external ports
          // from Host/X-Forwarded-Host without emitting X-Forwarded-Port.
          portlessProxiedHostnames.add(normalized);
        }
      }
    }
  };
  add(req.headers.host);
  add(req.headers["x-forwarded-host"]);
  return { exact, portlessProxiedHostnames };
}

function matchesRequestOrigin(rawOriginOrReferer: string, req: IncomingMessage): boolean {
  if (!rawOriginOrReferer || rawOriginOrReferer === "null") return false;
  let parsed: URL;
  try {
    parsed = new URL(rawOriginOrReferer);
  } catch {
    return false;
  }
  const secure = isSecureHttpRequest(req);
  if (secure && parsed.protocol !== "https:") return false;
  if (!secure && parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  const { exact, portlessProxiedHostnames } = expectedRequestHosts(req);
  if (exact.size === 0) return false;
  if (exact.has(parsed.host.toLowerCase())) return true;
  // When a reverse proxy stripped the external port (no X-Forwarded-Port),
  // require hostname match PLUS the CORS-preflighted X-AICR-CSRF header and
  // non-cross/same-site Sec-Fetch-Site so another port on the same host cannot
  // bypass same-origin checks via simple cross-origin forms or fetches.
  const secFetchSite = firstHeaderValue(req.headers["sec-fetch-site"]).toLowerCase();
  const safeFetchSite = !secFetchSite || secFetchSite === "same-origin";
  if (
    safeFetchSite &&
    req.headers["x-aicr-csrf"] === "1" &&
    portlessProxiedHostnames.has(parsed.hostname.toLowerCase())
  ) {
    return true;
  }
  return false;
}

/**
 * Enforces same-origin / CSRF protection for cookie-authenticated mutating HTTP requests.
 */
export function verifySameOriginCsrf(req: IncomingMessage): { readonly ok: boolean; readonly reason?: string } {
  const secFetchSite = String(req.headers["sec-fetch-site"] ?? "").trim().toLowerCase();
  if (secFetchSite === "cross-site") {
    return { ok: false, reason: "cross_site_fetch" };
  }
  const origin = req.headers.origin;
  if (typeof origin === "string" && origin.length > 0) {
    return matchesRequestOrigin(origin, req)
      ? { ok: true }
      : { ok: false, reason: "origin_mismatch" };
  }
  const referer = req.headers.referer;
  if (typeof referer === "string" && referer.length > 0) {
    return matchesRequestOrigin(referer, req)
      ? { ok: true }
      : { ok: false, reason: "referer_mismatch" };
  }
  if (req.headers["x-aicr-csrf"] === "1") {
    return { ok: true };
  }
  return { ok: false, reason: "missing_origin_and_csrf_header" };
}

export function extractRoleFromPrincipal(principal: Principal): string {
  const scopes = new Set(principal.scopes);
  if (scopes.has("platform_admin")) return "platform_admin";
  if (scopes.has("workspace_admin")) return "workspace_admin";
  if (scopes.has("review_operator")) return "review_operator";
  if (scopes.has("workspace_viewer")) return "workspace_viewer";
  return "custom";
}

function remoteClientKey(req: IncomingMessage): string {
  const xff = req.headers["x-forwarded-for"];
  const first = (Array.isArray(xff) ? xff[0] : xff)?.split(",")[0]?.trim();
  return first || req.socket.remoteAddress || "unknown";
}

export function createAdminSessionManager(options: AdminSessionManagerOptions): AdminSessionManager {
  const now = options.now ?? Date.now;
  const audience = options.tokenAudience ?? "admin-api";
  const ttlSeconds = Math.max(60, Math.floor(options.sessionTtlSeconds ?? DEFAULT_ADMIN_SESSION_TTL_SECONDS));
  const throttleWindowMs = options.throttleWindowMs ?? DEFAULT_THROTTLE_WINDOW_MS;
  const maxFailedAttempts = options.maxFailedAttempts ?? DEFAULT_MAX_FAILED_ATTEMPTS;
  const failedBuckets = new Map<string, { count: number; expiresAt: number }>();

  async function writeAuthAudit(
    record: { readonly username: string; readonly outcome: "success" | "denied" | "throttled" | "logout"; readonly reason?: string; readonly remoteIp: string },
    call: Call,
  ): Promise<void> {
    if (!options.stateStore) return;
    const at = now();
    const key = `${String(at).padStart(16, "0")}:${randomUUID()}`;
    try {
      await options.stateStore.commit({
        preconditions: [],
        mutations: [{
          collection: ADMIN_AUTH_AUDIT_COLLECTION,
          op: "put",
          key,
          value: { ...record, at },
        }],
      }, call);
    } catch {
      // Never leak credentials or crash auth flow on auxiliary audit write contention
    }
  }

  async function resolveAuthorizedWorkspaces(principal: Principal, call: Call): Promise<readonly string[]> {
    // Named chains can be authorized only for real workspaces. A synthetic
    // default would fail the entire global view when its bindings are resolved.
    const candidates = new Set<string>(options.listKnownWorkspaces?.() ?? ["default"]);
    for (const scope of principal.scopes) {
      if (scope.startsWith("workspace:") && scope !== "workspace:*") {
        const ws = scope.slice("workspace:".length);
        if (ws && ws !== "default") candidates.add(ws);
      }
    }
    const authorized: string[] = [];
    for (const ws of [...candidates].sort((a, b) => (a === "default" ? -1 : b === "default" ? 1 : a.localeCompare(b)))) {
      const cfgDecision = await options.authorizer.decide(
        { subject: principal, action: "config:read", resource: `workspace:${ws}/config` },
        call,
      );
      if (cfgDecision.effect === "allow") {
        authorized.push(ws);
        continue;
      }
      const revDecision = await options.authorizer.decide(
        { subject: principal, action: "review:read", resource: `workspace:${ws}/runs/` },
        call,
      );
      if (revDecision.effect === "allow") {
        authorized.push(ws);
      }
    }
    return authorized;
  }

  function pruneThrottleBuckets(at: number): void {
    for (const [key, bucket] of failedBuckets) {
      if (bucket.expiresAt <= at) failedBuckets.delete(key);
    }
  }

  function checkThrottle(clientIp: string, username: string, at: number): number | null {
    pruneThrottleBuckets(at);
    const keys = [`ip:${clientIp}`, `user:${clientIp}:${username}`];
    for (const key of keys) {
      const bucket = failedBuckets.get(key);
      if (bucket && bucket.count >= maxFailedAttempts && bucket.expiresAt > at) {
        return Math.max(1, Math.ceil((bucket.expiresAt - at) / 1000));
      }
    }
    return null;
  }

  function recordFailure(clientIp: string, username: string, at: number): void {
    for (const key of [`ip:${clientIp}`, `user:${clientIp}:${username}`]) {
      const existing = failedBuckets.get(key);
      if (!existing || existing.expiresAt <= at) {
        failedBuckets.set(key, { count: 1, expiresAt: at + throttleWindowMs });
      } else {
        existing.count += 1;
      }
    }
  }

  function clearFailure(clientIp: string, username: string): void {
    failedBuckets.delete(`user:${clientIp}:${username}`);
  }

  return {
    async authenticateRequest(req, call): Promise<AuthenticatedAdminRequest | null> {
      const authHeader = req.headers.authorization ?? "";
      const bearerToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
      if (bearerToken && options.requestVerifier.verifyToken) {
        try {
          const principal = await options.requestVerifier.verifyToken({ tokenHandle: bearerToken, audience }, call);
          return {
            principal,
            authMode: "bearer",
            ...(principal.expiresAt !== undefined ? { expiresAt: principal.expiresAt } : {}),
          };
        } catch (error) {
          if (error instanceof SdkError && error.code === ErrorCode.Expired) {
            throw createSdkError(ErrorCode.Denied, "errors.auth_token_expired");
          }
          throw error;
        }
      }

      if (!options.stateStore) return null;
      const cookies = parseCookies(req.headers.cookie);
      const rawSessionId = cookies[ADMIN_SESSION_COOKIE];
      if (!rawSessionId || rawSessionId.length > 256) return null;
      const sessionHash = hashSessionId(rawSessionId);
      const row = await options.stateStore.read<PersistedAdminSession>(
        { collection: ADMIN_SESSIONS_COLLECTION, key: sessionHash },
        call,
      );
      if (!row) return null;
      const rec = row.value;
      const at = now();
      const stillValid =
        at < rec.expiresAt &&
        (options.isPrincipalValid ? options.isPrincipalValid(rec.principal, rec.credentialDigest) : true);
      if (!stillValid) {
        await options.stateStore.commit({
          preconditions: [],
          mutations: [{ collection: ADMIN_SESSIONS_COLLECTION, op: "delete", key: sessionHash }],
        }, call).catch(() => {});
        return null;
      }
      return {
        principal: rec.principal,
        authMode: "cookie",
        expiresAt: rec.expiresAt,
        sessionHash,
      };
    },

    enforceCsrf(req, authMode): void {
      if (authMode !== "cookie") return;
      const method = (req.method ?? "GET").toUpperCase();
      if (!MUTATING_METHODS.has(method)) return;
      const check = verifySameOriginCsrf(req);
      if (!check.ok) {
        throw createSdkError(ErrorCode.Denied, `errors.csrf_rejected:${check.reason ?? "invalid_origin"}`);
      }
    },

    async buildSessionInfo(auth, call): Promise<AdminSessionInfo> {
      const workspaces = await resolveAuthorizedWorkspaces(auth.principal, call);
      return {
        authenticated: true,
        authMode: auth.authMode,
        principal: {
          domain: auth.principal.domain,
          externalId: auth.principal.externalId,
          displayName: auth.principal.displayName ?? auth.principal.externalId,
        },
        role: extractRoleFromPrincipal(auth.principal),
        workspaces,
        expiresAt: auth.expiresAt ?? null,
      };
    },

    async login(req, credentials, call): Promise<AdminLoginSuccess | AdminLoginFailure> {
      const username = typeof credentials.username === "string" ? credentials.username.trim() : "";
      const password = typeof credentials.password === "string" ? credentials.password : "";
      const remoteIp = remoteClientKey(req);
      const at = now();

      if (!username || !password || username.length > 128 || Buffer.byteLength(password, "utf8") > 1024) {
        return { ok: false, status: 400, code: ErrorCode.InvalidContract, message: "errors.invalid_credentials_payload" };
      }

      const retryAfterSeconds = checkThrottle(remoteIp, username, at);
      if (retryAfterSeconds !== null) {
        await writeAuthAudit({ username, outcome: "throttled", reason: "too_many_failed_attempts", remoteIp }, call);
        return {
          ok: false,
          status: 429,
          code: ErrorCode.RateLimited,
          message: "errors.login_throttled",
          retryAfterSeconds,
        };
      }

      if (!options.authenticator?.respond || !options.stateStore) {
        return { ok: false, status: 401, code: ErrorCode.Denied, message: "errors.login_unavailable" };
      }

      const txId = `login-${randomUUID()}`;
      const beginStep = await options.authenticator.begin({ transactionId: txId, returnTarget: "/admin" }, call);
      if (beginStep.kind !== "challenge") {
        recordFailure(remoteIp, username, at);
        await writeAuthAudit({ username, outcome: "denied", reason: "challenge_failed", remoteIp }, call);
        return { ok: false, status: 401, code: ErrorCode.Denied, message: "errors.invalid_credentials" };
      }

      const respondStep = await options.authenticator.respond(
        { challengeId: beginStep.challengeId, responseHandle: JSON.stringify({ username, password }) },
        call,
      );
      if (respondStep.kind !== "verified") {
        recordFailure(remoteIp, username, at);
        await writeAuthAudit({ username, outcome: "denied", reason: respondStep.kind === "denied" ? respondStep.reasonCode : "not_verified", remoteIp }, call);
        return { ok: false, status: 401, code: ErrorCode.Denied, message: "errors.invalid_credentials" };
      }

      clearFailure(remoteIp, username);
      const sessionId = randomBytes(32).toString("base64url");
      const sessionHash = hashSessionId(sessionId);
      const expiresAt = at + ttlSeconds * 1000;
      const role = extractRoleFromPrincipal(respondStep.principal);
      const workspaces = await resolveAuthorizedWorkspaces(respondStep.principal, call);
      const credentialDigest = options.getCredentialDigest?.(respondStep.principal);
      const record: PersistedAdminSession = {
        sessionHash,
        principal: respondStep.principal,
        role,
        workspaces,
        createdAt: at,
        expiresAt,
        ...(credentialDigest ? { credentialDigest } : {}),
      };

      await options.stateStore.commit({
        preconditions: [{ collection: ADMIN_SESSIONS_COLLECTION, key: sessionHash, expectedVersion: null }],
        mutations: [{ collection: ADMIN_SESSIONS_COLLECTION, op: "put", key: sessionHash, value: record }],
      }, call);

      await writeAuthAudit({ username, outcome: "success", remoteIp }, call);
      const cookieHeader = buildSessionCookieHeader(sessionId, ttlSeconds, isSecureHttpRequest(req));
      return {
        ok: true,
        sessionId,
        cookieHeader,
        session: {
          authenticated: true,
          authMode: "cookie",
          principal: {
            domain: respondStep.principal.domain,
            externalId: respondStep.principal.externalId,
            displayName: respondStep.principal.displayName ?? respondStep.principal.externalId,
          },
          role,
          workspaces,
          expiresAt,
        },
      };
    },

    async logout(req, call): Promise<{ readonly cookieHeader: string; readonly revoked: boolean }> {
      const cookies = parseCookies(req.headers.cookie);
      const rawSessionId = cookies[ADMIN_SESSION_COOKIE];
      let revoked = false;
      if (rawSessionId && options.stateStore) {
        const sessionHash = hashSessionId(rawSessionId);
        const existing = await options.stateStore.read<PersistedAdminSession>(
          { collection: ADMIN_SESSIONS_COLLECTION, key: sessionHash },
          call,
        );
        if (existing) {
          await options.stateStore.commit({
            preconditions: [],
            mutations: [{ collection: ADMIN_SESSIONS_COLLECTION, op: "delete", key: sessionHash }],
          }, call);
          revoked = true;
          await options.authenticator?.logout({ sessionId: sessionHash }, call).catch(() => {});
          await writeAuthAudit({
            username: existing.value.principal.externalId,
            outcome: "logout",
            remoteIp: remoteClientKey(req),
          }, call);
        }
      }
      return {
        cookieHeader: buildSessionCookieHeader("", 0, isSecureHttpRequest(req)),
        revoked,
      };
    },

    async sweepExpired(call): Promise<number> {
      if (!options.stateStore) return 0;
      const at = now();
      let deleted = 0;
      let cursor: string | undefined;
      do {
        const page = await options.stateStore.scan<PersistedAdminSession>(
          { collection: ADMIN_SESSIONS_COLLECTION, ...(cursor ? { cursor } : {}), limit: 200 },
          call,
        );
        const expiredKeys = page.items
          .filter((row) => at >= row.value.expiresAt || (options.isPrincipalValid ? !options.isPrincipalValid(row.value.principal, row.value.credentialDigest) : false))
          .map((row) => row.key);
        if (expiredKeys.length > 0) {
          await options.stateStore.commit({
            preconditions: [],
            mutations: expiredKeys.map((key) => ({ collection: ADMIN_SESSIONS_COLLECTION, op: "delete", key })),
          }, call);
          deleted += expiredKeys.length;
        }
        cursor = page.next;
      } while (cursor);
      return deleted;
    },
  };
}

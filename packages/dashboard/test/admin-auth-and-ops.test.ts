import { createHash } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createLocalAuthBundle, hashApiToken, hashPassword } from "@aicr/plugin-auth-local";
import { createSqliteStorageBundle } from "@aicr/plugin-storage-sqlite";

import {
  ADMIN_AUTH_AUDIT_COLLECTION,
  ADMIN_SESSION_COOKIE,
  ADMIN_SESSIONS_COLLECTION,
  createAdminControlPlaneHandler,
  createAdminSessionManager,
  hashSessionId,
} from "../src/index.js";

const TMP_ROOT = resolve("build/tmp/admin-auth-and-ops-tests");

function extractCookieValue(setCookie: string | null): string {
  if (!setCookie) return "";
  const match = new RegExp(`${ADMIN_SESSION_COOKIE}=([^;]+)`, "u").exec(setCookie);
  return match?.[1] ? decodeURIComponent(match[1]) : "";
}

describe("Stage A1 — Admin Login Gate, Persistent Sessions, CSRF, Workspace Scope & Bearer Compatibility", () => {
  let testDir: string;
  const servers: Server[] = [];

  beforeEach(() => {
    testDir = join(TMP_ROOT, `run-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    mkdirSync(testDir, { recursive: true });
  });

  afterEach(async () => {
    while (servers.length > 0) {
      const s = servers.pop()!;
      await new Promise<void>((r) => s.close(() => r()));
    }
    rmSync(testDir, { recursive: true, force: true });
  });

  it("enforces zero metadata leak on unauthenticated / and /admin, persists SHA-256 sessions across restarts, invalidates on logout, blocks CSRF, enforces cross-workspace 403, and preserves Bearer auth", async () => {
    const dbPath = join(testDir, "sessions.sqlite");
    const adminPassword = "S3cur3-Admin-Password!";
    const scopedPassword = "Scoped-User-Pass!";
    const sha256Password = "Sha256-Legacy-Compatible!";
    const sha256Encoded = `sha256:${createHash("sha256").update(sha256Password, "utf8").digest("hex")}`;
    const bearerToken = "tok_admin_bearer_compat";
    const scopedBearer = "tok_scoped_bearer";

    const users = [
      { username: "rootadmin", passwordHash: hashPassword(adminPassword), role: "platform_admin" as const, workspaces: ["default", "payments", "docs"] },
      { username: "payadmin", passwordHash: hashPassword(scopedPassword), role: "workspace_admin" as const, workspaces: ["payments"] },
      { username: "shaadmin", passwordHash: sha256Encoded, role: "platform_admin" as const, workspaces: ["default", "payments"] },
    ];
    const apiTokens = [
      { tokenId: "adm-bearer", tokenSha256: hashApiToken(bearerToken), audience: "admin-api", workspaces: ["default", "payments", "docs"], scopes: ["platform_admin"] },
      { tokenId: "operator", tokenSha256: hashApiToken("tok_operator"), audience: "admin-api", workspaces: ["payments"], scopes: ["review_operator"] },
      { tokenId: "config", tokenSha256: hashApiToken("tok_config"), audience: "admin-api", workspaces: ["payments"], scopes: ["config:read"] },
      { tokenId: "view", tokenSha256: hashApiToken("tok_view"), audience: "admin-api", workspaces: ["payments"], scopes: ["workspace_viewer"] },
      { tokenId: "pay-bearer", tokenSha256: hashApiToken(scopedBearer), audience: "admin-api", workspaces: ["payments"], scopes: ["workspace_admin"] },
    ];

    async function bootInstance() {
      const sqlite = createSqliteStorageBundle({ dbPath });
      const auth = createLocalAuthBundle({ users, apiTokens });
      const sessionManager = createAdminSessionManager({
        stateStore: sqlite.stateStore,
        authenticator: auth.authenticator,
        requestVerifier: auth.requestVerifier,
        authorizer: auth.authorizer,
        sessionTtlSeconds: 28_800,
        listKnownWorkspaces: () => ["default", "payments", "docs"],
        isPrincipalValid(principal, digest) {
          if (auth.isPrincipalRevoked(`${principal.domain}:${principal.externalId}`)) return false;
          if (principal.domain === "local") {
            const st = auth.getUserStatus(principal.externalId);
            if (!st?.active) return false;
            if (digest && st.credentialDigest !== digest) return false;
          }
          return true;
        },
        getCredentialDigest: (p) => (p.domain === "local" ? auth.getUserStatus(p.externalId)?.credentialDigest : undefined),
      });
      const server = createServer(
        createAdminControlPlaneHandler({
          configStore: sqlite.configStore,
          stateStore: sqlite.stateStore,
          authenticator: auth.authenticator,
          sessionManager,
          requestVerifier: auth.requestVerifier,
          authorizer: auth.authorizer,
          listKnownWorkspaces: () => ["default", "payments", "docs"],
          operations: async ({ workspace, path }) => ({ workspace, path }),
          listPlugins: () => [
            { pluginId: "secret.internal.plugin", version: "1.0.0", fields: [], cards: [], actions: [],
              mountedWorkspaces: ["docs"], status: "mounted" },
            { pluginId: "docs.internal.plugin", workspaceUid: "docs", version: "1.0.0", fields: [], cards: [], actions: [] },
          ],
          listMountedRoutes: () => [
            { method: "POST", path: "/webhooks/github", contributionId: "github", workspaceId: "default", scope: "shared", authMode: "signature" },
          ],
          listTemplates: () => [
            { owner: "secret-owner", name: "secret-template", locales: ["zh-CN", "en"], parityOk: true },
          ],
          getBudgetReservations: async (workspaceUid, _call, input) => ({ workspaceUid, ...input }),
          getBudgetSummary: () => ({ formal: "$999.00", limit: "$300.00", settled: "$10.00", reserved: "$2.00" }),
          getRetentionSummary: () => ({ pending: 2, verified: 9, days: 7 }),
        }),
      );
      servers.push(server);
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      const port = (server.address() as AddressInfo).port;
      return {
        url: `http://127.0.0.1:${port}`,
        sqlite,
        auth,
        close: async () => {
          await new Promise<void>((r) => server.close(() => r()));
          sqlite.close();
        },
      };
    }

    const inst1 = await bootInstance();
    try {
      // 1. Unauthenticated GET / and GET /admin MUST leak ZERO metadata!
      for (const path of ["/", "/admin", "/admin?locale=zh-CN", "/admin?locale=en"]) {
        const res = await fetch(`${inst1.url}${path}`);
        expect(res.status).toBe(200);
        const html = await res.text();
        expect(html).toContain('id="login-view"');
        expect(html).not.toContain("secret.internal.plugin");
        expect(html).not.toContain("/webhooks/github");
        expect(html).not.toContain("secret-template");
        expect(html).not.toContain("payments");
        expect(html).not.toContain("$999.00");
        expect(html).not.toContain("gen-1");
        expect(html).not.toContain("uninitialized");
      }

      // 2. Unauthenticated /api/admin/session returns 401
      expect((await fetch(`${inst1.url}/api/admin/session`)).status).toBe(401);

      // 3. Wrong password returns 401 and sets no cookie; password is NEVER stored in audit
      const badLogin = await fetch(`${inst1.url}/api/admin/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username: "rootadmin", password: "WRONG_PASSWORD_TEXT" }),
      });
      expect(badLogin.status).toBe(401);
      expect(badLogin.headers.get("set-cookie")).toBeNull();

      // 4. Valid login (HTTPS forwarded header -> Secure cookie attribute!)
      const loginRes = await fetch(`${inst1.url}/api/admin/login`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-proto": "https" },
        body: JSON.stringify({ username: "rootadmin", password: adminPassword }),
      });
      expect(loginRes.status).toBe(200);
      const setCookie = loginRes.headers.get("set-cookie");
      expect(setCookie).toContain(`${ADMIN_SESSION_COOKIE}=`);
      expect(setCookie).toContain("HttpOnly");
      expect(setCookie).toContain("SameSite=Lax");
      expect(setCookie).toContain("Path=/");
      expect(setCookie).toContain("Max-Age=28800");
      expect(setCookie).toContain("Secure");

      const rawSessionId = extractCookieValue(setCookie);
      expect(rawSessionId.length).toBeGreaterThanOrEqual(32);

      // Verify StateStore stores ONLY SHA-256 hash (never raw session ID or plaintext password!)
      const rows = inst1.sqlite.db.prepare("SELECT row_key, value_json FROM state_rows WHERE collection = ?").all(ADMIN_SESSIONS_COLLECTION) as { row_key: string; value_json: string }[];
      expect(rows).toHaveLength(1);
      expect(rows[0]!.row_key).toBe(hashSessionId(rawSessionId));
      expect(rows[0]!.value_json).not.toContain(rawSessionId);
      expect(rows[0]!.value_json).not.toContain(adminPassword);

      const auditRows = inst1.sqlite.db.prepare("SELECT value_json FROM state_rows WHERE collection = ?").all(ADMIN_AUTH_AUDIT_COLLECTION) as { value_json: string }[];
      expect(auditRows.length).toBeGreaterThanOrEqual(2);
      for (const a of auditRows) {
        expect(a.value_json).not.toContain("WRONG_PASSWORD_TEXT");
        expect(a.value_json).not.toContain(adminPassword);
        expect(a.value_json).not.toContain(rawSessionId);
      }

      // Also verify sha256-hashed password compatibility!
      const shaLogin = await fetch(`${inst1.url}/api/admin/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username: "shaadmin", password: sha256Password }),
      });
      expect(shaLogin.status).toBe(200);

      // 5. Cookie-authenticated GET /admin renders full dashboard without "uninitialized"
      const cookieHeader = `${ADMIN_SESSION_COOKIE}=${rawSessionId}`;
      const dashHtml = await (await fetch(`${inst1.url}/admin?locale=zh-CN`, { headers: { cookie: cookieHeader } })).text();
      expect(dashHtml).not.toContain("secret.internal.plugin");
      expect(dashHtml).not.toContain("/webhooks/github");
      const list = (path: string) => fetch(inst1.url + "/api/admin/" + path + "?limit=20", { headers: { cookie: cookieHeader } });
      expect(await (await list("plugins")).json()).toMatchObject({ plugins: [{ pluginId: "secret.internal.plugin" }] });
      expect(await (await list("routes")).json()).toMatchObject({ routes: [{ path: "/webhooks/github" }] });
      const header = dashHtml.slice(dashHtml.indexOf("<header"), dashHtml.indexOf("</header>"));
      expect(header).toContain("AICodeReviewer 管理后台");
      expect(header).not.toMatch(/基线|active-generation|v1\.0\.0/u);
      const config = dashHtml.slice(dashHtml.indexOf('id="tab-config"'));
      expect(config).toContain('data-testid="config-file-baseline">v1.0.0</dd>');
      expect(config).toContain('data-testid="active-generation">无生效版本</dd>');
      expect(dashHtml).not.toContain("uninitialized");

      // 6. Cookie-authenticated mutating requests MUST pass CSRF check!
      // 6a. Cross-site Origin -> 403 rejected!
      const csrfEvil = await fetch(`${inst1.url}/api/admin/config/preview`, {
        method: "POST",
        headers: { cookie: cookieHeader, "content-type": "application/json", origin: "https://evil.example" },
        body: JSON.stringify({ payload: { a: 1 } }),
      });
      expect(csrfEvil.status).toBe(403);

      // 6b. Missing Origin, Referer, and CSRF header -> 403 rejected!
      const csrfMissing = await fetch(`${inst1.url}/api/admin/config/preview`, {
        method: "POST",
        headers: { cookie: cookieHeader, "content-type": "application/json" },
        body: JSON.stringify({ payload: { a: 1 } }),
      });
      expect(csrfMissing.status).toBe(403);

      // 6c. Same-origin Origin header -> 200 accepted!
      const csrfOk = await fetch(`${inst1.url}/api/admin/config/preview`, {
        method: "POST",
        headers: { cookie: cookieHeader, "content-type": "application/json", origin: inst1.url },
        body: JSON.stringify({ payload: { rolloutPercent: 80 } }),
      });
      expect(csrfOk.status).toBe(200);

      // 6d. Reverse-proxied custom HTTPS port (X-Forwarded-Port AND Caddy/Nginx portless Host)
      const csrfFwdPortOk = await fetch(`${inst1.url}/api/admin/config/preview`, {
        method: "POST",
        headers: {
          cookie: cookieHeader,
          "content-type": "application/json",
          "x-forwarded-proto": "https",
          "x-forwarded-host": "aicr.example.com",
          "x-forwarded-port": "6023",
          origin: "https://aicr.example.com:6023",
        },
        body: JSON.stringify({ payload: { rolloutPercent: 81 } }),
      });
      expect(csrfFwdPortOk.status).toBe(200);

      const csrfFwdWrongPort = await fetch(`${inst1.url}/api/admin/config/preview`, {
        method: "POST",
        headers: {
          cookie: cookieHeader,
          "content-type": "application/json",
          "x-forwarded-proto": "https",
          "x-forwarded-host": "aicr.example.com",
          "x-forwarded-port": "6023",
          origin: "https://aicr.example.com:9999",
        },
        body: JSON.stringify({ payload: { rolloutPercent: 81 } }),
      });
      expect(csrfFwdWrongPort.status).toBe(403);

      // Portless proxy (Caddy `{host}` / Nginx `$host`) requires matching hostname + HTTPS + X-AICR-CSRF: 1
      const csrfPortlessProxyOk = await fetch(`${inst1.url}/api/admin/config/preview`, {
        method: "POST",
        headers: {
          cookie: cookieHeader,
          "content-type": "application/json",
          "x-forwarded-proto": "https",
          "x-forwarded-host": "aicr.example.com",
          "x-aicr-csrf": "1",
          "sec-fetch-site": "same-origin",
          origin: "https://aicr.example.com:6023",
        },
        body: JSON.stringify({ payload: { rolloutPercent: 82 } }),
      });
      expect(csrfPortlessProxyOk.status).toBe(200);

      const csrfPortlessNoHeader = await fetch(`${inst1.url}/api/admin/config/preview`, {
        method: "POST",
        headers: {
          cookie: cookieHeader,
          "content-type": "application/json",
          "x-forwarded-proto": "https",
          "x-forwarded-host": "aicr.example.com",
          origin: "https://aicr.example.com:6023",
        },
        body: JSON.stringify({ payload: { rolloutPercent: 82 } }),
      });
      expect(csrfPortlessNoHeader.status).toBe(403);

      const csrfPortlessSameSiteBlocked = await fetch(`${inst1.url}/api/admin/config/preview`, {
        method: "POST",
        headers: {
          cookie: cookieHeader,
          "content-type": "application/json",
          "x-forwarded-proto": "https",
          "x-forwarded-host": "aicr.example.com",
          "x-aicr-csrf": "1",
          "sec-fetch-site": "same-site",
          origin: "https://aicr.example.com:6023",
        },
        body: JSON.stringify({ payload: { rolloutPercent: 82 } }),
      });
      expect(csrfPortlessSameSiteBlocked.status).toBe(403);

      const csrfPortlessDowngrade = await fetch(`${inst1.url}/api/admin/config/preview`, {
        method: "POST",
        headers: {
          cookie: cookieHeader,
          "content-type": "application/json",
          "x-forwarded-proto": "https",
          "x-forwarded-host": "aicr.example.com",
          "x-aicr-csrf": "1",
          origin: "http://aicr.example.com:6023",
        },
        body: JSON.stringify({ payload: { rolloutPercent: 82 } }),
      });
      expect(csrfPortlessDowngrade.status).toBe(403);

      // 7. Scoped workspace user: allowed on payments, 403 on docs!
      const scopedLogin = await fetch(`${inst1.url}/api/admin/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username: "payadmin", password: scopedPassword }),
      });
      expect(scopedLogin.status).toBe(200);
      const scopedCookie = `${ADMIN_SESSION_COOKIE}=${extractCookieValue(scopedLogin.headers.get("set-cookie"))}`;
      const scopedSess = await (await fetch(`${inst1.url}/api/admin/session`, { headers: { cookie: scopedCookie } })).json() as { workspaces: string[] };
      expect(scopedSess.workspaces).toEqual(["payments"]);
      const operator = { authorization: "Bearer tok_operator", "x-aicr-workspace": "payments" };
      for (const path of ["workspaces", "overview", "models", "plugins?workspace=all&limit=20", "feedback/access", "budget/reservations"]) {
        expect((await fetch(inst1.url + "/api/admin/" + path, { headers: operator })).status, path).toBe(403);
      }
      const viewer = { authorization: "Bearer tok_view", "x-aicr-workspace": "payments" };
      const receipts = inst1.url + "/api/admin/budget/reservations";
      expect(await (await fetch(receipts, { headers: viewer })).json()).toEqual({ workspaceUid: "payments", offset: 0 });
      for (const query of ["account=", "account=other", "account=diagnosis&account=diagnosis", "account=diagnosis&offset=-1",
        "account=knowledge&account=diagnosis", "account=knowledge&offset=-1"]) {
        expect((await fetch(receipts + "?" + query, { headers: viewer })).status, query).toBe(400);
      }
      for (const account of ["diagnosis", "knowledge"]) {
        const url = receipts + "?account=" + account;
        expect(await (await fetch(url + "&utcDate=2026-03-02&physicalCallId=call1&offset=50", { headers: viewer })).json())
          .toEqual({ account, workspaceUid: "payments", utcDate: "2026-03-02", physicalCallId: "call1", offset: 50 });
        expect((await fetch(url, { headers: operator })).status).toBe(403);
        expect((await fetch(url, { headers: { ...viewer, authorization: "Bearer tok_config" } })).status).toBe(403);
        expect((await fetch(url + "&workspace=docs", { headers: { cookie: scopedCookie } })).status).toBe(403);
        expect((await fetch(url + "&workspace=docs", { headers: viewer })).status).toBe(403);
        expect(await (await fetch(url + "&workspace=payments", { headers: { cookie: scopedCookie } })).json())
          .toEqual({ account, workspaceUid: "payments", offset: 0 });
      }
      const plugins = await (await fetch(inst1.url + "/api/admin/plugins?workspace=all&limit=20", { headers: viewer }))
        .json() as { total: number; plugins: { key: string }[] };
      expect(plugins).toMatchObject({ total: 1, plugins: [{ status: "registered" }] });
      expect(JSON.stringify(plugins)).not.toContain("docs");
      const detail = await fetch(inst1.url + "/api/admin/plugins?workspace=all&detail=" + plugins.plugins[0]!.key, { headers: viewer });
      expect(await detail.json()).toMatchObject({ plugin: { mountedWorkspaces: [] } });
      const routes = await fetch(inst1.url + "/api/admin/routes?workspace=all&limit=20", { headers: viewer });
      expect(await routes.json()).toMatchObject({ total: 0, routes: [] });
      expect((await fetch(inst1.url + "/api/admin/feedback/access", { headers: viewer })).status).toBe(403);
      for (const path of ["knowledge/recovery", "feedback/access"]) {
        const url = inst1.url + "/api/admin/" + path + "?workspace=payments";
        const post = (headers: Record<string, string>) => fetch(url, { method: "POST", headers, body: "{}" });
        expect((await post(viewer)).status).toBe(403);
        expect((await post({ cookie: scopedCookie, origin: "https://untrusted.invalid" })).status).toBe(403);
        expect((await post({ cookie: cookieHeader, origin: inst1.url, "x-aicr-workspace": "docs" })).status).toBe(403);
        expect(await (await post({ cookie: scopedCookie, origin: inst1.url })).json()).toEqual({ workspace: "payments", path });
      }
      expect((await fetch(`${inst1.url}/api/admin/overview?workspace=payments`, { headers: { cookie: scopedCookie } })).status).toBe(200);
      expect((await fetch(`${inst1.url}/api/admin/overview?workspace=docs`, { headers: { cookie: scopedCookie } })).status).toBe(403);

      // 8. Bearer token compatibility (no CSRF header required on mutating Bearer call!)
      const bearerSession = await fetch(`${inst1.url}/api/admin/session`, {
        headers: { authorization: `Bearer ${bearerToken}` },
      });
      expect(bearerSession.status).toBe(200);
      expect(await bearerSession.json()).toMatchObject({ authenticated: true, authMode: "bearer", role: "platform_admin" });

      const bearerWrite = await fetch(`${inst1.url}/api/admin/config/preview`, {
        method: "POST",
        headers: { authorization: `Bearer ${bearerToken}`, "content-type": "application/json" },
        body: JSON.stringify({ payload: { ok: true } }),
      });
      expect(bearerWrite.status).toBe(200);
      expect((await fetch(`${inst1.url}/api/admin/overview?workspace=docs`, { headers: { authorization: `Bearer ${scopedBearer}` } })).status).toBe(403);

      // 9. Throttling after repeated failures
      for (let i = 0; i < 5; i++) {
        await fetch(`${inst1.url}/api/admin/login`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.77" },
          body: JSON.stringify({ username: "payadmin", password: "wrong" }),
        });
      }
      const throttled = await fetch(`${inst1.url}/api/admin/login`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.77" },
        body: JSON.stringify({ username: "payadmin", password: scopedPassword }),
      });
      expect(throttled.status).toBe(429);
      expect(Number(throttled.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);

      // 10. Simulate FULL PROCESS RESTART against the same SQLite DB -> session MUST persist!
      await inst1.close();
      const inst2 = await bootInstance();
      try {
        const afterRestartSession = await fetch(`${inst2.url}/api/admin/session`, { headers: { cookie: cookieHeader } });
        expect(afterRestartSession.status).toBe(200);
        expect(await afterRestartSession.json()).toMatchObject({
          authenticated: true,
          authMode: "cookie",
          principal: { externalId: "rootadmin" },
          role: "platform_admin",
        });

        // 11. Logout -> clears cookie AND old cookie is IMMEDIATELY invalid!
        const logoutRes = await fetch(`${inst2.url}/api/admin/logout`, {
          method: "POST",
          headers: { cookie: cookieHeader, "x-aicr-csrf": "1" },
        });
        expect(logoutRes.status).toBe(200);
        expect(logoutRes.headers.get("set-cookie")).toContain("Max-Age=0");

        expect((await fetch(`${inst2.url}/api/admin/session`, { headers: { cookie: cookieHeader } })).status).toBe(401);
        expect((await fetch(`${inst2.url}/api/admin/plugins`, { headers: { cookie: cookieHeader } })).status).toBe(403);
        const postLogoutHtml = await (await fetch(`${inst2.url}/admin`, { headers: { cookie: cookieHeader } })).text();
        expect(postLogoutHtml).toContain('id="login-view"');
      } finally {
        await inst2.close();
      }
    } finally {
      // ensure closed if assertions threw before manual close
    }
  });
});

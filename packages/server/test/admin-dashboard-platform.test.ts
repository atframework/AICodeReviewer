import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { hashApiToken, hashPassword } from "@aicr/plugin-auth-local";
import {
  type AttemptId,
  type Call,
  type GenerationId,
  type InstanceId,
  type PermissionHandle,
  type WorkspaceId,
  type WorkspaceUid,
} from "@aicr/plugin-sdk";

import { createPluginPlatformServer } from "../src/bootstrap/platform-bootstrap.js";
import { configureDiagnostics } from "../src/bootstrap/diagnostics.js";

const TMP_ROOT = resolve("build/tmp/admin-dashboard-platform-tests");

function makeCall(workspace: string): Call {
  const signal = new AbortController().signal;
  const deadlineMs = Date.now() + 60_000;
  return {
    callId: "c-test",
    logicalCallId: "l-test",
    operationId: `op-${Date.now()}`,
    attemptId: "att-0" as AttemptId,
    permissionHandle: `perm-${workspace}` as PermissionHandle,
    scope: {
      workspaceId: workspace as WorkspaceId,
      workspaceUid: workspace as WorkspaceUid,
      instanceId: "test" as InstanceId,
      generation: "gen-0" as GenerationId,
      deadlineMs,
      signal,
    },
    fence: 0,
    deadlineMs,
    signal,
  };
}

describe("Stage A1+A2 — Full Platform Admin Control Plane, Redacted Ops APIs, Shared+Workspace Routes & Zero-Mismatch Bilingual Templates", () => {
  let testDir: string;

  beforeEach(() => {
    testDir = join(TMP_ROOT, `run-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    mkdirSync(testDir, { recursive: true });
    process.env["AICR_TEST_GH_WEBHOOK_SECRET"] = "whsec_test_secret_12345";
    process.env["AICR_TEST_MODEL_API_KEY"] = "sk-SUPER-SECRET-MODEL-KEY-NEVER-EXPOSE";
  });

  afterEach(() => {
    delete process.env["AICR_TEST_GH_WEBHOOK_SECRET"];
    delete process.env["AICR_TEST_MODEL_API_KEY"];
    rmSync(testDir, { recursive: true, force: true });
  });

  it("serves login gate, dual-auth live/ops APIs, shared+workspace routes, redacted model bindings, queue retry/cancel, ingress events, config history, and 100% parityOk bilingual templates", async () => {
    const configPath = join(testDir, "platform.yaml");
    writeFileSync(
      configPath,
      `plugin_platform:
  schema_version: "1.0.0"
  admin:
    session_ttl_seconds: 7200
  host:
    model_bindings:
      complex-model:
        provider: openai_compatible
        endpoint: "https://models.example.invalid/v1"
        model: "glm-5.4"
        api_key_env: AICR_TEST_MODEL_API_KEY
        workspaces: [default, payments-core, docs-sandbox]
        input_per_mtok_micros: 2000000
        output_per_mtok_micros: 6000000
      simple-model:
        provider: openai_compatible
        endpoint: "https://models.example.invalid/v1"
        model: "glm-5.3-flash"
        api_key_env: AICR_TEST_MODEL_API_KEY
        workspaces: [default, payments-core]
        input_per_mtok_micros: 500000
        output_per_mtok_micros: 1500000
  defaults:
    language: "zh-CN"
    model_chain:
      primary: complex-model
      fallbacks: [simple-model]
    skills:
      routing_chain: simple-model
      audit_chain: complex-model
    knowledge:
      maintenance_chain: complex-model
      periodic_audit:
        extractor_chain: simple-model
  workspaces:
    payments-core:
      language: "zh-CN"
      webhooks:
        - provider: github
          secret_env: AICR_TEST_GH_WEBHOOK_SECRET
          repositories: ["org/payments"]
    docs-sandbox:
      language: "en"
      model_chain:
        fallbacks: []
      skills:
        routing_chain: complex-model
      knowledge:
        periodic_audit:
          extractor_chain: complex-model
      webhooks:
        - provider: github
          secret_env: AICR_TEST_GH_WEBHOOK_SECRET
          repositories: ["org/docs"]
`,
      "utf8",
    );

    const adminPass = "Platform-Admin-Pass-2026!";
    const bearer = "tok_full_platform_admin";
    const dataDir = join(testDir, "data");
    const server = await createPluginPlatformServer({
      dataDir,
      configPath,
      auth: {
        users: [
          {
            username: "opsadmin",
            passwordHash: hashPassword(adminPass),
            role: "platform_admin",
            workspaces: ["default", "payments-core", "docs-sandbox"],
          },
          {
            username: "payonly",
            passwordHash: hashPassword("PayOnly123!"),
            role: "workspace_admin",
            workspaces: ["payments-core"],
          },
        ],
        apiTokens: [
          {
            tokenId: "adm",
            tokenSha256: hashApiToken(bearer),
            audience: "admin-api",
            workspaces: ["default", "payments-core", "docs-sandbox"],
            scopes: ["platform_admin"],
          },
        ],
      },
      modelEndpoint: { baseUrl: "http://127.0.0.1:19999", apiKey: "unused" },
    });

    try {
      // 1. Unauthenticated GET /admin returns login gate with zero leaked metadata
      const loginHtml = await (await fetch(`${server.url}/admin?locale=zh-CN`)).text();
      expect(loginHtml).toContain('id="login-view"');
      expect(loginHtml).not.toContain("payments-core");
      expect(loginHtml).not.toContain("/webhooks/github");
      expect(loginHtml).not.toContain("sk-SUPER-SECRET-MODEL-KEY");

      // 2. Login as opsadmin -> Cookie works on both admin-api AND live-details (/api/admin/runs)
      const loginRes = await fetch(`${server.url}/api/admin/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username: "opsadmin", password: adminPass }),
      });
      expect(loginRes.status).toBe(200);
      expect(loginRes.headers.get("set-cookie")).toContain("Max-Age=7200");
      const cookie = loginRes.headers.get("set-cookie")!.split(";")[0]!;

      const runsRes = await fetch(`${server.url}/api/admin/runs?workspace=payments-core`, { headers: { cookie } });
      expect(runsRes.status).toBe(200);

      // 3. GET /api/admin/routes aggregates BOTH shared (/webhooks/github) and workspace routes!
      const routesAll = await (await fetch(`${server.url}/api/admin/routes?workspace=all`, { headers: { cookie } })).json() as {
        readonly routes: readonly { readonly path: string; readonly scope: string; readonly workspaceId: string }[];
      };
      expect(routesAll.routes.some((r) => r.path === "/webhooks/github" && r.scope === "shared")).toBe(true);
      expect(routesAll.routes.some((r) => r.path === "/webhooks/payments-core/github" && r.scope === "workspace")).toBe(true);
      expect(routesAll.routes.some((r) => r.path === "/webhooks/docs-sandbox/github" && r.scope === "workspace")).toBe(true);

      const routesWsOnly = await (await fetch(`${server.url}/api/admin/routes?workspace=payments-core&scope=workspace`, { headers: { cookie } })).json() as {
        readonly routes: readonly { readonly path: string; readonly scope: string }[];
      };
      expect(routesWsOnly.routes.some((r) => r.path === "/webhooks/github" && r.scope === "shared")).toBe(true);
      expect(routesWsOnly.routes.some((r) => r.path === "/webhooks/payments-core/github" && r.scope === "workspace")).toBe(true);
      expect(routesWsOnly.routes.some((r) => r.path === "/webhooks/docs-sandbox/github")).toBe(false);
      const currentRoutes = await fetch(`${server.url}/api/admin/routes?workspace=payments-core`, { headers: { cookie } });
      expect(await currentRoutes.json()).toEqual(routesWsOnly);
      const inventory = await (await fetch(`${server.url}/api/admin/plugins?workspace=all`, { headers: { cookie } })).json() as {
        readonly plugins: readonly { pluginId: string; kind: string; status: string; mountedWorkspaces: string[] }[];
      };
      expect(inventory.plugins.map((row) => row.pluginId)).toEqual(expect.arrayContaining([
        "@aicr/plugin-auth-local", "@aicr/plugin-storage-postgres", "@aicr/plugin-vcs-p4", "@aicr/plugin-model-providers",
        "@aicr/plugin-engine-pi", "@aicr/plugin-policy-specialists", "@aicr/plugin-integration-feishu", "@aicr/plugin-search-tgrep",
        "@aicr/plugin-output-http", "@aicr/plugin-knowledge-llm-wiki", "@aicr/plugin-telemetry-observability",
      ]));
      expect(inventory.plugins.find((row) => row.pluginId === "@aicr/plugin-integration-github")).toMatchObject({
        kind: "builtin", status: "mounted", mountedWorkspaces: ["docs-sandbox", "payments-core"],
      });

      // 4. GET /api/admin/templates: ALL built-in templates have ["zh-CN", "en"] and parityOk === true (0 MISMATCH)!
      const tplRes = await (await fetch(`${server.url}/api/admin/templates`, { headers: { cookie } })).json() as {
        readonly templates: readonly { readonly owner: string; readonly name: string; readonly locales: readonly string[]; readonly parityOk: boolean; readonly previews?: Record<string, string> }[];
      };
      expect(tplRes.templates.length).toBeGreaterThanOrEqual(24);
      expect(tplRes.templates.every((t) => t.parityOk === true && t.locales.includes("zh-CN") && t.locales.includes("en"))).toBe(true);
      expect(tplRes.templates.some((t) => t.owner === "@aicr/plugin-knowledge-llm-wiki" && t.name === "maintenance" && Boolean(t.previews?.["zh-CN"]))).toBe(true);
      expect(tplRes.templates.some((t) => t.owner === "@aicr/plugin-policy-specialists" && t.name === "migration" && Boolean(t.previews?.["zh-CN"]))).toBe(true);
      expect(tplRes.templates.some((t) => t.owner === "aicr.policy.skills" && t.name === "summary" && Boolean(t.previews?.["zh-CN"]))).toBe(true);

      // 5. GET /api/admin/models: strictly redacted, ZERO API key plaintext!
      const modelsRaw = await (await fetch(`${server.url}/api/admin/models?workspace=payments-core`, { headers: { cookie } })).text();
      expect(modelsRaw).not.toContain("sk-SUPER-SECRET-MODEL-KEY");
      const models = JSON.parse(modelsRaw) as {
        readonly bindings: readonly { readonly alias: string; readonly credentialEnv?: string; readonly credentialInjected: boolean }[];
        readonly slots: readonly { readonly slot: string; readonly tier: string; readonly binding: string | null }[];
      };
      expect(models.bindings.find((b) => b.alias === "complex-model")).toMatchObject({
        credentialEnv: "AICR_TEST_MODEL_API_KEY",
        credentialInjected: true,
      });
      expect(models.slots.find((s) => s.slot === "primary")).toMatchObject({ tier: "complex", binding: "complex-model" });
      expect(models.slots.find((s) => s.slot === "skill_routing")).toMatchObject({ tier: "simple", binding: "simple-model" });

      // 6. GET /api/admin/overview & GET /api/admin/workspaces
      const overview = await (await fetch(`${server.url}/api/admin/overview?workspace=payments-core`, { headers: { cookie } })).json() as {
        readonly activeGeneration: string | null;
        readonly configBaselineVersion: string;
        readonly health: { readonly status: string; readonly mountedRouteCount: number; readonly authorizedWorkspaceCount: number };
      };
      expect(overview.activeGeneration).toBeNull();
      expect(overview.configBaselineVersion).toBe("1.0.0");
      expect(overview.health.status).toBe("ok");
      expect(overview.health.mountedRouteCount).toEqual(routesAll.routes.length);
      expect(overview.health.authorizedWorkspaceCount).toBe(3);

      const wsList = await (await fetch(`${server.url}/api/admin/workspaces`, { headers: { cookie } })).json() as {
        readonly workspaces: readonly { readonly workspaceId: string; readonly language: string; readonly webhookProviders: readonly string[] }[];
      };
      expect(wsList.workspaces.map((w) => w.workspaceId)).toEqual(["default", "docs-sandbox", "payments-core"]);
      expect(wsList.workspaces.find((w) => w.workspaceId === "docs-sandbox")?.language).toBe("en");

      // 7. Ingress event capture (rejected unsigned webhook -> sanitized record in GET /api/admin/events!)
      const rejectedHook = await fetch(`${server.url}/webhooks/github`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-hub-signature-256": "sha256=invalid_sig_value" },
        body: JSON.stringify({ secret_probe: "DO_NOT_RECORD" }),
      });
      expect(rejectedHook.status).toBe(401);
      const eventsRaw = await (await fetch(`${server.url}/api/admin/events?workspace=default`, { headers: { cookie } })).text();
      expect(eventsRaw).not.toContain("invalid_sig_value");
      expect(eventsRaw).not.toContain("DO_NOT_RECORD");
      const events = JSON.parse(eventsRaw) as { readonly items: readonly { readonly path: string; readonly status: string; readonly httpStatus: number }[] };
      expect(events.items.some((e) => e.path === "/webhooks/github" && e.status === "rejected" && e.httpStatus === 401)).toBe(true);

      // 8. Task queue inspection + dead-letter retry (with CSRF guard on Cookie POST!)
      const wsCall = makeCall("payments-core");
      const enq = await server.storage.queue.enqueue({
        topic: "test.deadletter",
        key: "dl-1",
        payload: { runId: "run-dead-1" },
        dueAt: Date.now() - 1000,
      }, wsCall);
      const lease = await server.storage.queue.claim({ topics: ["test.deadletter"], holderId: "test-worker", ttlMs: 30_000 }, wsCall);
      expect(lease).not.toBeNull();
      await server.storage.queue.deadLetter({ leaseId: lease!.leaseId, fence: lease!.fence, reasonCode: "simulated_failure" }, wsCall);

      const qBefore = await (await fetch(`${server.url}/api/admin/queue?workspace=payments-core`, { headers: { cookie } })).json() as {
        readonly summary: { readonly dead: number };
        readonly items: readonly { readonly jobId: string; readonly status: string; readonly runId?: string }[];
      };
      expect(qBefore.summary.dead).toBe(1);
      expect(qBefore.items.find((j) => j.jobId === enq.id)).toMatchObject({ status: "dead", runId: "run-dead-1" });

      // Retry without CSRF header -> 403!
      expect((await fetch(`${server.url}/api/admin/queue/${enq.id}/retry?workspace=payments-core`, { method: "POST", headers: { cookie } })).status).toBe(403);
      // Retry with same-origin CSRF -> 200 & job moves back to retrying/queued!
      const retryOk = await fetch(`${server.url}/api/admin/queue/${enq.id}/retry?workspace=payments-core`, {
        method: "POST",
        headers: { cookie, origin: server.url },
      });
      expect(retryOk.status).toBe(200);
      const qAfter = await (await fetch(`${server.url}/api/admin/queue?workspace=payments-core`, { headers: { cookie } })).json() as {
        readonly summary: { readonly dead: number; readonly retrying: number };
      };
      expect(qAfter.summary.dead).toBe(0);
      expect(qAfter.summary.retrying).toBe(1);

      // 9. Preview and confirm a real workspace edit, then read its effective source and history.
      const p1 = await (await fetch(`${server.url}/api/admin/config/preview?workspace=payments-core`, {
        method: "POST",
        headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
        body: JSON.stringify({ payload: { language: "en" } }),
      })).json() as { readonly candidateId: string; readonly expectedGeneration: string | null; readonly digest: string };
      const published = await fetch(`${server.url}/api/admin/config/publish?workspace=payments-core`, {
        method: "POST",
        headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
        body: JSON.stringify({ candidateId: p1.candidateId, expectedGeneration: p1.expectedGeneration, digest: p1.digest }),
      });
      expect(published.status).toBe(200);
      const effective = await fetch(`${server.url}/api/admin/effective-config?workspace=payments-core`, { headers: { cookie } });
      expect(await effective.json()).toMatchObject({ generation: "gen-1", language: "en", sources: { language: "db" } });
      const hist = await (await fetch(`${server.url}/api/admin/config/history?workspace=payments-core`, { headers: { cookie } })).json() as {
        readonly activeGeneration: string;
        readonly items: readonly { readonly generation: string; readonly payloadKeys: readonly string[] }[];
      };
      expect(hist.activeGeneration).toBe("gen-1");
      expect(hist.items[0]).toMatchObject({ generation: "gen-1", payloadKeys: ["language"], scope: "workspace", legacy: false });

      // 10. Scoped user cannot see docs-sandbox in workspaces or routes
      const payLogin = await fetch(`${server.url}/api/admin/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username: "payonly", password: "PayOnly123!" }),
      });
      const payCookie = payLogin.headers.get("set-cookie")!.split(";")[0]!;
      const payRoutes = await (await fetch(`${server.url}/api/admin/routes?workspace=payments-core`, { headers: { cookie: payCookie } })).json() as {
        readonly routes: readonly { readonly path: string }[];
      };
      expect(payRoutes.routes.some((r) => r.path === "/webhooks/docs-sandbox/github")).toBe(false);
      expect((await fetch(`${server.url}/api/admin/models?workspace=docs-sandbox`, { headers: { cookie: payCookie } })).status).toBe(403);
      const payOverview = await (await fetch(server.url + "/api/admin/overview?workspace=payments-core",
        { headers: { cookie: payCookie } })).json() as typeof overview;
      expect(payOverview.health).toMatchObject({ authorizedWorkspaceCount: 1, mountedRouteCount: payRoutes.routes.length });
      expect(payOverview.health.mountedRouteCount).toBeLessThan(overview.health.mountedRouteCount);
      const denied = await fetch(`${server.url}/api/admin/config/export.yaml?workspace=payments-core&scope=host`, { headers: { cookie: payCookie } });
      expect(denied.status).toBe(403);
      const scoped = await fetch(`${server.url}/api/admin/plugins?workspace=all`, { headers: { cookie: payCookie } });
      expect(scoped.status).toBe(200);
      const scopedPlugins = await scoped.json() as typeof inventory;
      expect(scopedPlugins.plugins.find((p) => p.pluginId === "@aicr/plugin-integration-github")?.mountedWorkspaces).toEqual(["payments-core"]);
      expect(JSON.stringify(scopedPlugins)).not.toContain("docs-sandbox");
      const listPage = async (path: string) => {
        const response = await fetch(server.url + "/api/admin/" + path, { headers: { cookie: payCookie } });
        expect(response.status).toBe(200);
        const raw = await response.text();
        expect(raw).not.toContain("docs-sandbox");
        return JSON.parse(raw) as { total: number; plugins: { key: string; pluginId: string }[] };
      };
      expect(await listPage("routes?workspace=all&limit=20")).toMatchObject({ total: payRoutes.routes.length });
      expect(await listPage("plugins?workspace=all&limit=20&q=docs-sandbox")).toMatchObject({ total: 0 });
      const github = (await listPage("plugins?workspace=all&limit=20&q=github")).plugins
        .find(({ pluginId }) => pluginId === "@aicr/plugin-integration-github")!;
      expect(await listPage("plugins?workspace=all&detail=" + github.key))
        .toMatchObject({ plugin: { mountedWorkspaces: ["payments-core"] } });
      for (const resource of ["plugins", "routes"]) {
        const forbidden = await fetch(`${server.url}/api/admin/${resource}?workspace=docs-sandbox`, { headers: { cookie: payCookie } });
        expect(forbidden.status).toBe(403);
      }

      const diagnostics = configureDiagnostics({ stateStore: server.storage.stateStore, now: Date.now });
      const issue = (workspaceUid: string) => diagnostics.recordIssue({
        workspaceUid, category: "tool", eventId: "fixture", reasonCode: "permission.revoked", stage: "read",
      }, makeCall(workspaceUid));
      const visible = await issue("payments-core");
      const hidden = await issue("docs-sandbox");
      const api = (path: string, body?: object) => fetch(server.url + "/api/admin/" + path, {
        headers: { cookie: payCookie, origin: server.url, "content-type": "application/json" },
        ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
      });
      const cards = await (await api("improvements?workspace=all&category=tool")).json();
      expect(cards).toMatchObject({ total: 1, items: [{ cardId: visible.cardId }] });
      expect(JSON.stringify(cards)).not.toContain(hidden.cardId);
      const empty = await (await api("improvements?workspace=all&project=docs-sandbox")).json();
      expect(empty).toMatchObject({ items: [], total: 0, summary: { total: 0, open: 0, recurred: 0 } });
      expect((await api("improvements/" + visible.cardId + "/resolve?workspace=all", { version: 1 })).status).toBe(403);
      expect((await api("improvements?workspace=docs-sandbox")).status).toBe(403);
      expect((await api("improvements/" + hidden.cardId + "?workspace=payments-core")).status).toBe(403);
      const fix = { note: "fixed", verification: "replayed", verifiedVersion: "1.2.0", version: 1 };
      const resolve = (card: string) => api("improvements/" + card + "/resolve?workspace=payments-core", fix);
      expect((await resolve(hidden.cardId)).status).toBe(403);
      expect(await (await resolve(visible.cardId)).json()).toMatchObject({ status: "resolved", version: 2 });
      expect((await resolve(visible.cardId)).status).toBe(409);
      const log = await (await api("audit?workspace=all&type=improvement")).json();
      expect(log).toMatchObject({ total: 1, items: [{ target: visible.cardId, action: "resolve" }] });
      const active = await (await api("improvements/" + visible.cardId + "/reopen?workspace=payments-core", { version: 2 })).json() as { version: number };
      expect(active.version).toBe(3);
      const batch = (items: { cardId: string; version: number }[]) => api("improvements/batch/reply?workspace=payments-core", {
        items, note: "contacted maintainer, password=must-not-surface",
      });
      const item = { cardId: visible.cardId, version: 3 };
      expect((await batch([item, { cardId: hidden.cardId, version: 1 }])).status).toBe(403);
      expect((await batch([item, item])).status).toBe(400);
      expect(await (await batch([item])).json()).toEqual({ updated: 1 });
      expect((await batch([item])).status).toBe(409);
      const matched = await (await api("improvements?workspace=all&source=tools&category=tool&severity=medium&query=maintainer")).json();
      expect(matched).toMatchObject({ total: 1, summary: { total: 1, open: 1 }, items: [{ version: 4 }] });
      expect(JSON.stringify(matched)).not.toContain("must-not-surface");
      const evidence = await (await api("improvements/" + visible.cardId + "?workspace=payments-core")).json();
      expect(evidence).toMatchObject({ receipts: [{ sequence: 1 }], records: [] });
      expect(await (await api("improvements/" + visible.cardId + "/task?workspace=payments-core", { version: 4, note: "fix parser" })).json())
        .toMatchObject({ version: 5 });
      const task = await (await api("improvements/" + visible.cardId + "?workspace=payments-core")).json();
      expect(task).toMatchObject({ assessment: { task: { state: "pending" } } });
      expect((await api("audit?workspace=docs-sandbox")).status).toBe(403);
      expect(await (await api("audit?workspace=all&type=config")).json()).toMatchObject({
        items: expect.arrayContaining([expect.objectContaining({ action: "publish", target: "gen-1" })]),
      });
    } finally {
      await server.stop();
    }
  });
});

import { createHash, createHmac } from "node:crypto";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createLocalAuthBundle, hashApiToken } from "@aicr/plugin-auth-local";
import {
  createGraphRagKnowledgeSample,
  createLangfuseSample,
  createLdapAuthSample,
  createObjectProtocolBlobStoreSample,
  createOidcAuthSample,
  createRestrictedProcessSandboxSample,
  createSag2KnowledgeSample,
  createSamlAuthSample,
} from "@aicr/plugin-protocol-samples";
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
import { validateBilingualParity } from "@aicr/plugin-sdk/resources";
import { FakeClock } from "@aicr/plugin-sdk/testing";
import { createSqliteStorageBundle } from "@aicr/plugin-storage-sqlite";

import { createAdminControlPlaneHandler } from "../src/admin-api.js";
import { DASHBOARD_LOCALES } from "../src/locales.js";

const TMP_ROOT = resolve("build/tmp/p12-dashboard-samples");

function makeCall(): Call {
  const signal = new AbortController().signal;
  const deadlineMs = Date.now() + 60_000;
  return {
    callId: "call-p12",
    logicalCallId: "log-p12",
    operationId: "op-p12",
    attemptId: "att-1" as AttemptId,
    permissionHandle: "perm-p12" as PermissionHandle,
    scope: {
      workspaceId: "payments" as WorkspaceId,
      workspaceUid: "payments" as WorkspaceUid,
      instanceId: "inst-p12" as InstanceId,
      generation: "gen-1" as GenerationId,
      deadlineMs,
      signal,
    },
    fence: 1,
    deadlineMs,
    signal,
  };
}

describe("P12 — Decoupled Bilingual Dashboard, Admin Control Plane & All 9 Backend Protocol Verification Samples", () => {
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

  it("Dashboard browser boundary, bilingual parity, Admin API preview/publish/rollback & skill auto-apply 405 block", async () => {
    // 1. Browser renderer MUST NOT import any node:* built-ins!
    const rendererSrc = readFileSync(resolve("packages/dashboard/src/renderer.ts"), "utf8");
    expect(rendererSrc).not.toMatch(/from\s+["']node:/u);
    expect(validateBilingualParity(DASHBOARD_LOCALES["zh-CN"], DASHBOARD_LOCALES.en).ok).toBe(true);

    const sqlite = createSqliteStorageBundle({ dbPath: join(testDir, "admin.sqlite") });
    const adminToken = "tok_admin_payments";
    const configReaderToken = "tok_config_reader_payments";
    const suggestion = { suggestionId: "sug-1", kind: "paths", status: "verified_isolated", rationale: "Expand gateway path" };
    const auth = createLocalAuthBundle({
      users: [],
      apiTokens: [
        { tokenId: "adm-1", tokenSha256: hashApiToken(adminToken), audience: "admin-api", workspaces: ["payments"], scopes: ["workspace_admin"] },
        { tokenId: "cfg-1", tokenSha256: hashApiToken(configReaderToken), audience: "admin-api", workspaces: ["payments"], scopes: ["config:read"] },
      ],
    });

    const server = createServer(
      createAdminControlPlaneHandler({
        configStore: sqlite.configStore,
        requestVerifier: auth.requestVerifier,
        authorizer: auth.authorizer,
        listPlugins: () => [
          {
            pluginId: "external.vendor.custom-output",
            version: "2.1.0",
            fields: [{ key: "endpointUrl", kind: "text", labelKey: "fields.endpointUrl", required: true }],
            cards: [],
            actions: [],
          },
        ],
        listTemplates: () => [{ owner: "aicr.output.im-render", name: "im-summary", locales: ["zh-CN", "en"], parityOk: true }],
        skillSuggestions: {
          list: async (workspace) => workspace === "payments" ? [suggestion] : [],
          read: async (id, call) => id === suggestion.suggestionId && call.scope.workspaceUid === "payments"
            ? { ...suggestion, diff: "+ src/gateway/**" } : undefined,
        },
        getBudgetSummary: () => ({ formal: "$100.00", limit: "$20.00", settled: "$12.00", reserved: "$5.00" }),
        getRetentionSummary: () => ({ pending: 1, verified: 3, days: 7 }),
      }),
    );
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as AddressInfo).port;

    try {
      // Unauthenticated GET /admin MUST render ONLY the bilingual login gate with ZERO metadata leak!
      const unauthZhHtml = await (await fetch(`http://127.0.0.1:${port}/admin?locale=zh-CN`)).text();
      expect(unauthZhHtml).toContain('id="login-view"');
      expect(unauthZhHtml).not.toContain("external.vendor.custom-output");
      expect(unauthZhHtml).not.toContain("im-summary");
      expect(unauthZhHtml).not.toContain(suggestion.rationale);
      expect(unauthZhHtml).not.toContain(suggestion.suggestionId);

      const hdrs = { "content-type": "application/json", authorization: `Bearer ${adminToken}`, "x-aicr-workspace": "payments" };

      // Authenticated bilingual Admin UI renders dynamically registered external plugin without hardcoded enums!
      const zhHtml = await (await fetch(`http://127.0.0.1:${port}/admin?locale=zh-CN`, { headers: { authorization: `Bearer ${adminToken}` } })).text();
      expect(zhHtml).toContain("AICodeReviewer 管理后台");
      expect(zhHtml).not.toContain("external.vendor.custom-output");
      const inventory = await fetch(`http://127.0.0.1:${port}/api/admin/plugins?limit=20`, { headers: hdrs });
      expect(await inventory.json()).toMatchObject({ plugins: [{ pluginId: "external.vendor.custom-output" }] });
      expect(zhHtml).toContain("系统不自动应用或提交代码");
      expect(zhHtml).not.toContain("uninitialized");
      expect(zhHtml).not.toContain(suggestion.rationale);
      expect(zhHtml).not.toContain(suggestion.suggestionId);

      const enHtml = await (await fetch(`http://127.0.0.1:${port}/admin?locale=en`, { headers: { authorization: `Bearer ${adminToken}` } })).text();
      expect(enHtml).toContain("AICodeReviewer Admin Console");
      expect(enHtml).toContain("never auto-applies or commits skill changes");
      expect(enHtml).not.toContain("uninitialized");

      // Config preview -> CAS publish gen-1 -> publish gen-2 -> conflict on stale gen -> rollback to gen-1 (gen-3)
      const prev1 = (await (await fetch(`http://127.0.0.1:${port}/api/admin/config/preview`, { method: "POST", headers: hdrs, body: JSON.stringify({ payload: { rolloutPercent: 75 } }) })).json()) as { readonly candidateId: string; readonly expectedGeneration: string | null };
      const pub1 = (await (await fetch(`http://127.0.0.1:${port}/api/admin/config/publish`, { method: "POST", headers: hdrs, body: JSON.stringify({ candidateId: prev1.candidateId, expectedGeneration: prev1.expectedGeneration }) })).json()) as { readonly generation: string };
      expect(pub1.generation).toBe("gen-1");

      // Stale CAS publish returns 409 Conflict!
      const staleResp = await fetch(`http://127.0.0.1:${port}/api/admin/config/publish`, { method: "POST", headers: hdrs, body: JSON.stringify({ candidateId: prev1.candidateId, expectedGeneration: null }) });
      expect(staleResp.status).toBe(409);

      const prev2 = (await (await fetch(`http://127.0.0.1:${port}/api/admin/config/preview`, { method: "POST", headers: hdrs, body: JSON.stringify({ payload: { rolloutPercent: 50 } }) })).json()) as { readonly candidateId: string; readonly expectedGeneration: string | null };
      const pub2 = (await (await fetch(`http://127.0.0.1:${port}/api/admin/config/publish`, { method: "POST", headers: hdrs, body: JSON.stringify({ candidateId: prev2.candidateId, expectedGeneration: prev2.expectedGeneration }) })).json()) as { readonly generation: string };
      expect(pub2.generation).toBe("gen-2");

      const rb = (await (await fetch(`http://127.0.0.1:${port}/api/admin/config/rollback`, { method: "POST", headers: hdrs, body: JSON.stringify({ targetGeneration: "gen-1" }) })).json()) as { readonly generation: string; readonly rolledBackTo: string };
      expect(rb.generation).toBe("gen-3");
      expect(rb.rolledBackTo).toBe("gen-1");

      const skills = `http://127.0.0.1:${port}/api/admin/skills/optimizations`;
      const listed = await fetch(skills, { headers: hdrs });
      expect(listed.status).toBe(200);
      expect(await listed.json()).toEqual({ items: [suggestion] });
      expect((await fetch(skills)).status).toBe(403);
      expect((await fetch(skills, { headers: { ...hdrs, authorization: `Bearer ${configReaderToken}` } })).status).toBe(403);
      expect((await fetch(skills, { headers: { ...hdrs, "x-aicr-workspace": "other" } })).status).toBe(403);
      const diffResp = await fetch(`http://127.0.0.1:${port}/api/admin/skills/optimizations/sug-1/diff`, { headers: hdrs });
      expect(diffResp.status).toBe(200);
      expect(diffResp.headers.get("cache-control")).toBe("no-store");
      expect(await diffResp.json()).toMatchObject({ diff: "+ src/gateway/**", rationale: suggestion.rationale });
      const applyResp = await fetch(`http://127.0.0.1:${port}/api/admin/skills/optimizations/sug-1/apply`, { method: "POST", headers: hdrs });
      expect(applyResp.status).toBe(405);
    } finally {
      sqlite.close();
    }
  });

  it("verifies all 9 first-release backend protocol samples (LDAP, SAML, OIDC, Langfuse, S3, RustFS, Restricted-Process Sandbox, SAG2, GraphRAG)", async () => {
    const clock = new FakeClock(Date.parse("2026-04-10T12:00:00Z"));
    const call = makeCall();

    // 1. LDAP
    const ldap = createLdapAuthSample(new Map([["alice", { dn: "uid=alice,ou=eng", password: "pw1", groups: ["workspace_admin"] }]]));
    await ldap.begin({ methodId: "ldap-bind", transactionId: "tx-ldap" }, call);
    expect((await ldap.respond({ challengeId: "tx-ldap", responseHandle: JSON.stringify({ uid: "alice", password: "pw1" }) }, call)).kind).toBe("verified");
    expect((await ldap.respond({ challengeId: "tx-ldap", responseHandle: JSON.stringify({ uid: "alice", password: "pw1" }) }, call)).kind).toBe("denied"); // replay blocked!

    // 2. SAML
    const saml = createSamlAuthSample({ idpSecret: "saml-sec", expectedAudience: "aicr", now: () => clock.now() });
    const exp = clock.now() + 60_000;
    const samlSig = createHmac("sha256", "saml-sec").update(`a1:alice:aicr:${exp}`).digest("hex");
    const samlPayload = JSON.stringify({ assertionId: "a1", subject: "alice", audience: "aicr", notOnOrAfter: exp, groups: ["workspace_viewer"], signatureHex: samlSig });
    expect((await saml.respond({ challengeId: "c", responseHandle: samlPayload }, call)).kind).toBe("verified");
    expect((await saml.respond({ challengeId: "c", responseHandle: samlPayload }, call)).kind).toBe("denied"); // replay blocked!

    // 3. OIDC
    const oidc = createOidcAuthSample({ issuer: "https://oidc.local", clientId: "aicr-web", signingSecret: "oidc-sec", now: () => clock.now() });
    const step = await oidc.begin({ methodId: "oidc-pkce", transactionId: "tx-oidc" }, call);
    const nonce = new URL((step as { readonly url: string }).url).searchParams.get("nonce")!;
    const oidcSig = createHmac("sha256", "oidc-sec").update(`j1:https://oidc.local:sub1:${nonce}:${exp}`).digest("hex");
    expect((await oidc.respond({ challengeId: "tx-oidc", responseHandle: JSON.stringify({ jti: "j1", iss: "https://oidc.local", aud: "aicr-web", sub: "sub1", nonce, exp, groups: ["workspace_admin"], sigHex: oidcSig }) }, call)).kind).toBe("verified");

    // 4. Langfuse (trace redaction + pinned prompt pull)
    const lf = createLangfuseSample({ prompts: new Map([["review-v1", { version: "1.2", template: "Check security." }]]) });
    await lf.telemetry.trace([{ name: "span-1", rawPrompt: "SECRET_PROMPT" }], call);
    expect(JSON.stringify(lf.exportedSpans[0])).not.toContain("SECRET_PROMPT");
    expect((await lf.promptSource.resolve({ resource: "review-v1", version: "1.2", locale: "en" }, call)).version).toBe("1.2");

    // 5 & 6. S3 & RustFS BlobStore conformance
    for (const backendId of ["s3-sample", "rustfs-sample"] as const) {
      const store = createObjectProtocolBlobStoreSample(backendId, () => clock.now());
      expect((await store.capabilities(call)).eligibleForPrivateContent).toBe(true);
      const up = await store.begin({ scope: "ws:pay", mediaType: "text/plain" }, call);
      const body = Buffer.from("0123456789abcdef", "utf8");
      const p = await store.part({ uploadId: up.uploadId, index: 1, digest: createHash("sha256").update(body).digest("hex"), body }, call);
      const comp = await store.complete({ uploadId: up.uploadId, parts: [p.partRef], condition: "if_not_exists" }, call);
      const chunks: Buffer[] = [];
      for await (const c of store.read({ version: comp.version, range: { start: 4, end: 8, unit: "bytes" } }, call)) chunks.push(Buffer.from(c));
      expect(Buffer.concat(chunks).toString("utf8")).toBe("4567");
      await store.delete(comp.version, call);
      expect(await store.head(comp.version, call)).toBeNull();
    }

    // 7. OS Restricted-Process Sandbox (refuses container downgrade!)
    const rp = createRestrictedProcessSandboxSample();
    const rpCaps = await rp.probe({}, call);
    await expect(
      rp.negotiate({ required: { requiredIsolation: "container", allowNetwork: false, maxMemoryBytes: 1024, maxCpuSeconds: 5, maxProcesses: 4, timeoutMs: 5000 }, available: rpCaps }, call),
    ).rejects.toThrow(ErrorCode.SandboxUnavailable);

    // 8. SAG2 multi-hop + Scorer + revocation
    const sag2 = createSag2KnowledgeSample([
      { id: "h1", hop: 1, text: "Hop 1 caller", sourcePath: "src/a.ts" },
      { id: "h2", hop: 2, text: "Hop 2 callee", sourcePath: "src/b.ts" },
    ]);
    const sagSnap = await sag2.retriever.pin({ scope: "ws", revision: "r1" }, call);
    const h1 = await sag2.retriever.search({ query: "caller", snapshot: sagSnap, limit: { currency: "USD" } }, call);
    const h2 = await sag2.retriever.expand({ hit: h1.items[0]!, limit: { currency: "USD", maxCalls: 2 } }, call);
    expect(h2).toHaveLength(1);
    sag2.revokeSource("src/b.ts");
    expect(await sag2.retriever.expand({ hit: h1.items[0]!, limit: { currency: "USD", maxCalls: 2 } }, call)).toHaveLength(0);
    const sagScore = await sag2.scorer.score({ trial: { trialId: "t", caseId: "c", changeId: "ch1", arm: "sag2", status: "completed", usageRefs: [], costMicros: 1, durationMs: 1 }, labels: { caseId: "c", checklistIds: [], confirmedDefectIds: [] } }, call);
    expect(sagScore.points[0]?.value).toBe(0.5);

    // 9. GraphRAG community summary + cascading source revocation!
    const grag = createGraphRagKnowledgeSample([
      { id: "comm-1", summary: "Auth subsystem overview", sourcePaths: ["src/auth.ts", "src/secret.ts"] },
    ]);
    const gSnap = await grag.retriever.pin({ scope: "ws", revision: "r1" }, call);
    expect((await grag.retriever.search({ query: "auth", snapshot: gSnap, limit: { currency: "USD" } }, call)).items).toHaveLength(1);
    grag.revokeSource("src/secret.ts");
    expect((await grag.retriever.search({ query: "auth", snapshot: gSnap, limit: { currency: "USD" } }, call)).items).toHaveLength(0);
  });
});

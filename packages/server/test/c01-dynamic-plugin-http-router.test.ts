import { execFileSync } from "node:child_process";
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";

import { hashApiToken } from "@aicr/plugin-auth-local";
import { createHost, readPluginArtifact } from "@aicr/plugin-host";
import {
  createSdkError,
  Decision,
  definePlugin,
  digestStructured,
  ErrorCode,
  Hook,
  Port,
  SDK_VERSION,
  type ContributionId,
  type GenerationId,
  type InstanceId,
  type Receipt,
  type WorkspaceId,
} from "@aicr/plugin-sdk";
import { HttpRequestBody, type Principal, type RequestVerifier, type ReviewIntent, type Trigger } from "@aicr/plugin-sdk/contracts/ingress";
import type { PluginLockfile, PluginManifest } from "@aicr/plugin-sdk/manifest";
import { parsePluginPlatformConfig } from "@aicr/runtime";
import { afterEach, describe, expect, it } from "vitest";

import { createPluginHttpRouter } from "../src/http/plugin-http-router.js";
import { createPluginPlatformServer, type PluginPlatformServerHandle } from "../src/index.js";

function makeManifest(id: string, provides: PluginManifest["provides"]): PluginManifest {
  return {
    id,
    version: "1.0.0",
    sdk: `^${SDK_VERSION}`,
    wire: [1],
    entry: "./dist/index.js",
    provides,
    requires: [],
    hooks: [],
    permissions: ["ingress:webhook"],
    templates: [],
    prompts: [],
    locales: {},
    data: [],
  };
}

function makeLock(entries: readonly { readonly id: string; readonly digest: string }[]): PluginLockfile {
  return {
    lockVersion: 1,
    sdkVersion: SDK_VERSION,
    plugins: entries.map((e) => ({
      pluginId: e.id,
      version: "1.0.0",
      digest: e.digest,
      trust: "in_process",
      allowedPermissions: ["ingress:webhook"],
      allowedWorkspaces: ["payments"],
      allowedDestinations: [],
    })),
  };
}

describe("C01 — Dynamic Plugin HTTP Router (Zero Hardcoded Platform URLs)", () => {
  const servers: Server[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const s = servers.pop()!;
      await new Promise<void>((r) => s.close(() => r()));
    }
  });

  it("dynamically mounts third-party Trigger routes with :params, enforces HMAC/body/CT limits, hot-reloads on generation change, and cuts off on revocation", async () => {
    const host = createHost();
    const rawBodies = new Map<string, Buffer>();
    const admittedIntents: ReviewIntent[] = [];
    const secret = "acme-webhook-secret";

    const acmeTriggerPlugin = definePlugin({
      async activate(ctx) {
        const trigger: Trigger = {
          async routes() {
            return [
              {
                method: "POST",
                path: "/webhooks/acme-custom/:repo",
                contentTypes: ["application/json"],
                maxBodyBytes: 256,
                authMode: "signature",
                timeoutMs: 5_000,
              },
            ];
          },
          async normalize({ envelope, principal }) {
            const raw = rawBodies.get(envelope.bodyRef.id);
            const json = raw ? (JSON.parse(raw.toString("utf8")) as { readonly sha: string; readonly id: string }) : { sha: "", id: "" };
            const repoParam = envelope.headers["x-aicr-route-param-repo"] ?? "unknown";
            return [
              {
                sourceInstanceId: envelope.sourceInstanceId,
                sourceEventId: json.id,
                workspaceId: "payments",
                repositoryId: `acme/${repoParam}`,
                targetKind: "commit",
                targetId: json.sha,
                headRef: json.sha,
                action: "review",
                operator: principal,
                payloadDigest: envelope.bodyRef.digest,
              },
            ];
          },
          async ack(receipt) {
            return { status: 202, body: { accepted: true, receiptId: receipt.id, pluginOwned: true } };
          },
        };
        const verifier: RequestVerifier = {
          async verifyRaw({ bodyRef, headers }): Promise<Principal> {
            const raw = rawBodies.get(bodyRef.id) ?? Buffer.alloc(0);
            const sig = headers["x-acme-sig"] ?? "";
            const expected = `sha256=${createHmac("sha256", secret).update(raw).digest("hex")}`;
            if (sig.length !== expected.length || !timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) {
              throw createSdkError(ErrorCode.Denied, "errors.invalid_signature");
            }
            return { domain: "acme", externalId: "acme-bot", authStrength: "signature", scopes: ["trigger:invoke"] };
          },
          async replayKey(envelope) {
            return { key: envelope.bodyRef.digest, expiresAt: Date.now() + 60_000 };
          },
        };
        ctx.provide(Port.Trigger, "acme-webhook" as ContributionId, trigger);
        ctx.provide(Port.RequestVerifier, "acme-verifier" as ContributionId, verifier);
      },
    });

    const manifest1 = makeManifest("acme.integration.custom", [
      { port: Port.Trigger, id: "acme-webhook" as ContributionId, version: 1 },
      { port: Port.RequestVerifier, id: "acme-verifier" as ContributionId, version: 1 },
    ]);
    const d1 = `sha256:${"a".repeat(64)}`;
    await host.stage({
      generation: "gen-1" as GenerationId,
      lockfile: makeLock([{ id: "acme.integration.custom", digest: d1 }]),
      instances: [
        {
          workspaceId: "payments" as WorkspaceId,
          instanceId: "inst-acme" as InstanceId,
          manifest: manifest1,
          digest: d1,
          config: {},
          plugin: acmeTriggerPlugin,
        },
      ],
    });
    await host.publish({ generation: "gen-1" as GenerationId, expectedGeneration: null });

    const router = createPluginHttpRouter({
      pluginHost: host,
      storeRawBody: (id, buf) => rawBodies.set(id, buf),
      deleteRawBody: (id) => rawBodies.delete(id),
      onIntents: async (intents, _ctx, call): Promise<Receipt> => {
        admittedIntents.push(...intents);
        return {
          id: `rcpt-${admittedIntents.length}`,
          operationId: call.operationId,
          state: "confirmed",
          at: Date.now(),
          digest: digestStructured(intents),
        };
      },
    });

    const routes1 = await router.syncFromHost();
    expect(routes1).toHaveLength(1);
    expect(routes1[0]?.path).toBe("/webhooks/acme-custom/:repo");

    const server = createServer((req, res) => {
      void router.handle(req, res).then((handled) => {
        if (!handled) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ code: "NOT_FOUND" }));
        }
      });
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    // 1. Valid signed request routes dynamically to the plugin with extracted :repo parameter
    const payload = JSON.stringify({ id: "evt-1", sha: "deadbeef" });
    const sig = `sha256=${createHmac("sha256", secret).update(payload).digest("hex")}`;
    const okResp = await fetch(`${baseUrl}/webhooks/acme-custom/ledger-svc`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-acme-sig": sig },
      body: payload,
    });
    expect(okResp.status).toBe(202);
    expect(await okResp.json()).toMatchObject({ accepted: true, pluginOwned: true });
    expect(admittedIntents).toHaveLength(1);
    expect(admittedIntents[0]?.repositoryId).toBe("acme/ledger-svc");

    // 2. Invalid signature returns 401 BEFORE normalize()
    const badSigResp = await fetch(`${baseUrl}/webhooks/acme-custom/ledger-svc`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-acme-sig": "sha256=bad" },
      body: payload,
    });
    expect(badSigResp.status).toBe(401);
    expect(admittedIntents).toHaveLength(1);

    // 3. Wrong Content-Type returns 415
    const badCtResp = await fetch(`${baseUrl}/webhooks/acme-custom/ledger-svc`, {
      method: "POST",
      headers: { "content-type": "text/plain", "x-acme-sig": sig },
      body: payload,
    });
    expect(badCtResp.status).toBe(415);

    // 4. Oversized body (>256 bytes) returns 413
    const hugeBody = JSON.stringify({ id: "evt-big", sha: "x".repeat(400) });
    const bigResp = await fetch(`${baseUrl}/webhooks/acme-custom/ledger-svc`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-acme-sig": sig },
      body: hugeBody,
    });
    expect(bigResp.status).toBe(413);

    // 5. Revoking plugin authorization immediately blocks requests with 403
    host.revokeAuthorization({ workspaceId: "payments" as WorkspaceId, instanceId: "inst-acme" as InstanceId, reason: "security" });
    const revokedResp = await fetch(`${baseUrl}/webhooks/acme-custom/ledger-svc`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-acme-sig": sig },
      body: payload,
    });
    expect(revokedResp.status).toBe(403);
    expect(router.listMountedRoutes()).toHaveLength(0);

    // 6. Hot reload onto an empty generation removes the route completely -> 404
    await host.stage({
      generation: "gen-2" as GenerationId,
      lockfile: makeLock([]),
      instances: [],
    });
    await host.publish({ generation: "gen-2" as GenerationId, expectedGeneration: "gen-1" as GenerationId });
    await router.syncFromHost();
    const goneResp = await fetch(`${baseUrl}/webhooks/acme-custom/ledger-svc`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-acme-sig": sig },
      body: payload,
    });
    expect(goneResp.status).toBe(404);
    await host.dispose();
  });

  it.each([
    ["paths with equivalent parameters", "/callbacks/im/:connection", "/callbacks/im/:connId", "errors.duplicate_plugin_route"],
    ["overlapping static and dynamic paths", "/callbacks/im/:connection", "/callbacks/im/payments", "errors.duplicate_plugin_route"],
    ["paths overlapping a host route", "/callbacks/im/:connection", "/api/:section/:entry", "errors.plugin_route_reserved"],
  ])("rejects %s", async (_scenario, path1, path2, errorKey) => {
    const host = createHost();
    const makeDupPlugin = (contribId: string, path: string) =>
      definePlugin({
        async activate(ctx) {
          ctx.provide(Port.Trigger, contribId as ContributionId, {
            async routes() {
              return [{ method: "POST", path, contentTypes: ["application/json"], maxBodyBytes: 1024, authMode: "none", timeoutMs: 1000 }];
            },
            async normalize() {
              return [];
            },
            async ack(r) {
              return { status: 202, body: r };
            },
          });
        },
      });

    const m1 = makeManifest("p.one", [{ port: Port.Trigger, id: "t1" as ContributionId, version: 1 }]);
    const m2 = makeManifest("p.two", [{ port: Port.Trigger, id: "t2" as ContributionId, version: 1 }]);
    const dOne = `sha256:${"1".repeat(64)}`;
    const dTwo = `sha256:${"2".repeat(64)}`;
    await host.stage({
      generation: "gen-dup" as GenerationId,
      lockfile: makeLock([
        { id: "p.one", digest: dOne },
        { id: "p.two", digest: dTwo },
      ]),
      instances: [
        { workspaceId: "payments" as WorkspaceId, instanceId: "i1" as InstanceId, manifest: m1, digest: dOne, config: {}, plugin: makeDupPlugin("t1", path1) },
        { workspaceId: "payments" as WorkspaceId, instanceId: "i2" as InstanceId, manifest: m2, digest: dTwo, config: {}, plugin: makeDupPlugin("t2", path2) },
      ],
    });
    await host.publish({ generation: "gen-dup" as GenerationId, expectedGeneration: null });

    const router = createPluginHttpRouter({
      pluginHost: host,
      storeRawBody: () => {},
      onIntents: async (_i, _c, call) => ({ id: "r", operationId: call.operationId, state: "confirmed", at: Date.now(), digest: "d" }),
    });

    await expect(router.syncFromHost()).rejects.toThrow(errorKey);
    await host.dispose();
  });

  it("admits an SDK trigger into the formal server and keeps the active request on its original generation", async () => {
    const dir = resolve("build/tmp");
    mkdirSync(dir, { recursive: true });
    const root = mkdtempSync(join(dir, "c01-plugin-route-"));
    const repo = join(root, "repo");
    mkdirSync(repo);
    const paused = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let platform: PluginPlatformServerHandle | undefined;
    try {
      const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8", windowsHide: true }).trim();
      git("init", "-b", "main");
      git("config", "user.name", "AICR fixture");
      git("config", "user.email", "fixture@example.invalid");
      writeFileSync(join(repo, "app.ts"), "export const timeout = 30;\n");
      git("add", ".");
      git("commit", "-m", "fixture base");
      const baseRef = git("rev-parse", "HEAD");
      writeFileSync(join(repo, "app.ts"), "export const timeout = 3;\n");
      git("commit", "-am", "change timeout");
      const headRef = git("rev-parse", "HEAD");

      let sends = 0;
      const provider = createServer(async (req, res) => {
        for await (const _chunk of req) { /* Drain the fixture request before replying. */ }
        sends++;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: randomUUID(), choices: [{ finish_reason: "stop", message: { content: "Fixture review completed." } }],
          usage: { prompt_tokens: 20, completion_tokens: 4, total_tokens: 24 } }));
      });
      servers.push(provider);
      await new Promise<void>((ready) => provider.listen(0, "127.0.0.1", ready));
      const workspaceId = "payments";
      const instanceId = "custom-intake";
      const token = randomUUID();
      const readToken = randomUUID();
      const config = parsePluginPlatformConfig('plugin_platform:\n  schema_version: "1.0.0"\n  storage:\n    backend: sqlite\n  defaults: {}');
      config.plugin_platform.workspaces[workspaceId] = { git_repositories: { project: repo } };
      const service = await createPluginPlatformServer({ platformConfig: config, dataDir: join(root, "data"),
        modelEndpoint: { baseUrl: `http://127.0.0.1:${(provider.address() as AddressInfo).port}`, apiKey: "fixture" },
        auth: { users: [], apiTokens: [
          { tokenId: "trigger", tokenSha256: hashApiToken(token), audience: instanceId, scopes: ["review:create"], workspaces: [workspaceId] },
          { tokenId: "reader", tokenSha256: hashApiToken(readToken), audience: "machine-api", scopes: ["review:read"], workspaces: [workspaceId] },
        ] },
      });
      platform = service;
      const id = "custom-review";
      const manifest = { ...makeManifest("fixture.trigger", [{ port: Port.Trigger, id, version: 1 }]), hooks: [
        { operation: "ingress.accept" as const, phase: "before" as const, order: 0, timeoutMs: 1000, required: true, permissions: [] },
        { operation: "ingress.accept" as const, phase: "after" as const, order: 0, timeoutMs: 1000, required: false, permissions: [] },
      ] };
      const digest = `sha256:${"3".repeat(64)}`;
      const afterStates: string[] = [];
      let denyAcceptance = false;
      const signatureId = "unrelated-signature";
      const verifierManifest = makeManifest("fixture.verifier", [{ port: Port.RequestVerifier, id: signatureId, version: 1 }]);
      const verifierDigest = `sha256:${"4".repeat(64)}`;
      const verifier = definePlugin({
        async activate(ctx) {
          ctx.provide(Port.RequestVerifier, signatureId, {
            async verifyRaw() { throw new Error("An unrelated verifier must never be invoked"); },
            async replayKey(envelope) { return { key: envelope.bodyRef.digest, expiresAt: Date.now() + 10_000 }; },
          });
        },
      });
      const mount = async (generation: string, previous: string | null) => {
        const contribution = definePlugin({
          async activate(ctx) {
            ctx.on(Hook.IngressAcceptBefore, async () => denyAcceptance
              ? { action: Decision.Deny, reasonCode: "errors.fixture_acceptance_denied" } : { action: Decision.Pass });
            ctx.on(Hook.IngressAcceptAfter, async (event) => {
              expect(event.operationId.endsWith("/ingress.accept")).toBe(true);
              expect(JSON.stringify(event)).not.toContain(token);
              afterStates.push(event.outcome.state);
              if (generation === "new" && event.outcome.state === "ok") throw new Error("Fixture observer failed after admission");
            });
            ctx.provide(Port.Trigger, id, {
              async routes() {
                return [
                  { method: "POST", path: "/integration/custom/:target", contentTypes: ["application/json"], maxBodyBytes: 2048, authMode: "token", timeoutMs: 10_000 },
                  { method: "POST", path: "/integration/signed/:target", contentTypes: ["application/json"], maxBodyBytes: 2048, authMode: "signature", timeoutMs: 10_000 },
                ];
              },
              async normalize({ envelope, principal }, call) {
                expect(call.scope.generation).toBe(generation);
                if (generation === "old") { paused.resolve(); await release.promise; }
                const target = envelope.headers["x-aicr-route-param-target"]!;
                return [{ workspaceId, sourceInstanceId: instanceId, sourceEventId: target, repositoryId: "project", targetKind: "commit",
                  targetId: target, baseRef, headRef, action: "review", operator: principal, payloadDigest: envelope.bodyRef.digest }];
              },
              async ack(receipt, call) {
                expect(call.scope.generation).toBe(generation);
                return { status: 202, body: { runId: receipt.id, generation } };
              },
            });
          },
        });
        await service.pluginHost.stage({ generation, lockfile: makeLock([{ id: manifest.id, digest }, { id: verifierManifest.id, digest: verifierDigest }]),
          instances: [{ workspaceId, instanceId, manifest, digest, config: {}, plugin: contribution },
            { workspaceId, instanceId: signatureId, manifest: verifierManifest, digest: verifierDigest, config: {}, plugin: verifier }],
        });
        await service.pluginHost.publish({ generation, expectedGeneration: previous });
      };
      await mount("old", null);
      await service.syncPluginRoutes();
      const missingVerifier = await fetch(`${service.url}/integration/signed/rejected`, { method: "POST",
        headers: { "content-type": "application/json" }, body: "{}" });
      expect(missingVerifier.status).toBe(401);
      expect(await missingVerifier.json()).toMatchObject({ message: "errors.missing_signature_verifier" });
      const send = (target: string) => fetch(`${service.url}/integration/custom/${target}`, { method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "x-aicr-route-param-target": "client_value" }, body: "{}" });
      const first = send("first");
      await Promise.race([paused.promise, first.then((response) => { throw new Error(`Trigger returned ${response.status} before normalizing`); })]);
      await mount("new", "old");
      expect((await send("before-sync")).status).toBe(503);
      await service.syncPluginRoutes();
      await service.pluginHost.drain("old");
      expect(service.pluginHost.getGenerationState("old")).toBe("draining");
      release.resolve();
      const second = await send("second");
      const responses = await Promise.all([first, second]);
      expect(responses.map(({ status }) => status)).toEqual([202, 202]);
      const runs = await Promise.all(responses.map((response) => response.json() as Promise<{ runId: string; generation: string }>));
      expect(runs.map(({ generation }) => generation)).toEqual(["old", "new"]);
      for (const [index, { runId }] of runs.entries()) {
        await expect.poll(async () => {
          const response = await fetch(`${service.url}/api/reviews/${runId}`, { headers: { authorization: `Bearer ${readToken}`, "x-aicr-workspace": workspaceId } });
          return (await response.json() as { run: { status: string; intent: { targetId: string } } }).run;
        }, { timeout: 10_000 }).toMatchObject({ status: "completed", intent: { targetId: index === 0 ? "first" : "second" } });
      }
      expect(sends).toBe(2);
      expect(service.pluginHost.getGenerationState("old")).toBe("disposed");
      denyAcceptance = true;
      const denied = await send("denied-before-admission");
      expect(denied.status).toBe(403);
      expect(await denied.json()).toMatchObject({ message: "errors.fixture_acceptance_denied" });
      expect(afterStates).toEqual(["ok", "ok", "denied"]);
      expect(sends).toBe(2);
      service.pluginHost.revokeAuthorization({ workspaceId, instanceId, reason: "fixture_revocation" });
      expect((await send("denied")).status).toBe(403);
    } finally {
      release.resolve();
      await platform?.stop();
      rmSync(root, { recursive: true, force: true });
    }
  }, 25_000);

  async function verifyCheckedDeployment(backend: "sqlite" | "postgres") {
    const dir = resolve("build/tmp");
    mkdirSync(dir, { recursive: true });
    const root = mkdtempSync(join(dir, "c01-deployment-plugin-"));
    let platform: PluginPlatformServerHandle | undefined;
    let replica: PluginPlatformServerHandle | undefined;
    const workspaceId = `payments-${randomUUID()}`;
    const otherWorkspace = `orders-${randomUUID()}`;
    const entered = join(root, "normalize-entered");
    const releaseNormalize = join(root, "normalize-release");
    try {
      const staging = join(root, "package");
      mkdirSync(staging);
      const marker = join(root, "loaded");
      const key = randomUUID();
      const manifest = { ...makeManifest("fixture.deployment", [
        { port: Port.Trigger, id: "callback", version: 1 }, { port: Port.RequestVerifier, id: "signature", version: 1 },
      ]), entry: "./entry.mjs", configSchema: "./config.schema.json", requires: [{ port: Port.RequestBodyReader, version: 1 }],
        permissions: ["ingress:webhook", HttpRequestBody.Permission] };
      writeFileSync(join(staging, "aicr.plugin.json"), JSON.stringify(manifest));
      writeFileSync(join(staging, "config.schema.json"), JSON.stringify({
        $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", properties: { path: { type: "string" } },
        required: ["path"], additionalProperties: false,
      }));
      writeFileSync(join(staging, "reply.mjs"), 'export const response = "SDK deployment package";');
      writeFileSync(join(staging, "entry.mjs"), `import { existsSync, writeFileSync } from "node:fs";
import { createHmac } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import { response } from "./reply.mjs";
writeFileSync(${JSON.stringify(marker)}, "activated");
export default { async activate(ctx) {
  const reader = ctx.use(${JSON.stringify(Port.RequestBodyReader)}, ${JSON.stringify(HttpRequestBody.Binding)});
  let previous;
  ctx.provide("requestVerifier", "signature", {
    async verifyRaw({ bodyRef, headers }, call) {
      if (previous) {
        let denied = false;
        try { await reader.read(previous, call); } catch (error) { denied = error.message.includes("request_body_scope_mismatch"); }
        if (!denied) throw new Error("Previous request bytes were accessible.");
      }
      const { base64 } = await reader.read(bodyRef, call);
      const signature = createHmac("sha256", ${JSON.stringify(key)}).update(Buffer.from(base64, "base64")).digest("hex");
      if (signature !== headers["x-fixture-signature"]) throw new Error("The verifier received different bytes.");
      previous = bodyRef;
      return { domain: "fixture", externalId: "sender", authStrength: "signature", scopes: ["trigger:invoke"] };
    },
    async replayKey(envelope) { return { key: envelope.bodyRef.digest, expiresAt: Date.now() + 1000 }; },
  });
  ctx.provide("trigger", "callback", {
    async routes() { return [{ method: "POST", path: ctx.config.path, contentTypes: ["application/json"], maxBodyBytes: 2048, authMode: "signature", timeoutMs: 10000 }]; },
    async normalize({ envelope }, call) {
      if (envelope.headers["x-fixture-hold"] === "true") {
        writeFileSync(${JSON.stringify(entered)}, "ready");
        while (!existsSync(${JSON.stringify(releaseNormalize)})) {
          await setTimeout(20, undefined, { signal: call.signal });
        }
      }
      return [];
    },
    async ack(receipt) { return { status: 202, body: { response, state: receipt.state } }; },
  });
} };`);
      const artifact = readPluginArtifact(staging);
      const lockPath = join(root, "plugins.lock.json");
      const lock = makeLock([{ id: manifest.id, digest: artifact.digest }]);
      lock.plugins[0]!.allowedPermissions.push(HttpRequestBody.Permission);
      lock.plugins[0]!.allowedWorkspaces.splice(0, 1, workspaceId, otherWorkspace);
      writeFileSync(lockPath, JSON.stringify(lock));
      const artifacts = join(root, "plugin-artifacts");
      mkdirSync(artifacts);
      const installed = join(artifacts, artifact.digest.slice("sha256:".length));
      renameSync(staging, installed);
      const token = randomUUID();
      const configPath = join(root, "platform.yml");
      const configure = (workspace: string, config: object, alongside = false) => writeFileSync(configPath, `plugin_platform:
  schema_version: "1.0.0"
  storage:
    backend: ${backend}${backend === "postgres" ? "\n    connection_env: AICR_PG_TEST_URL" : ""}
  defaults: {}
  workspaces:
    ${workspace}:
      plugin_instances:
        deployed-trigger:
          plugin_id: fixture.deployment
          version: "1.0.0"
          config: ${JSON.stringify(config)}
${alongside ? `    ${otherWorkspace}:
      plugin_instances:
        deployed-trigger:
          plugin_id: fixture.deployment
          version: "1.0.0"
          config: { path: /integration/other }` : ""}
`);
      const options = { configPath, dataDir: join(root, "data"), postgresNamespace: workspaceId,
        modelEndpoint: { baseUrl: "http://127.0.0.1:1", apiKey: "fixture" },
        auth: { users: [], apiTokens: [
          { tokenId: "admin", tokenSha256: hashApiToken(`${token}-admin`), audience: "admin-api",
            scopes: ["config:read", "plugin-data:read", "plugin-data:uninstall"], workspaces: [workspaceId, otherWorkspace] },
          { tokenId: "viewer", tokenSha256: hashApiToken(`${token}-viewer`), audience: "admin-api",
            scopes: ["config:read", "plugin-data:read"], workspaces: [workspaceId] },
        ] },
      };
      const path = "/integration/deployed";
      configure("not-approved", { path });
      await expect(createPluginPlatformServer(options)).rejects.toThrow("errors.deployment_plugin_not_approved");
      configure(workspaceId, { path: 12 });
      await expect(createPluginPlatformServer(options)).rejects.toThrow("errors.plugin_config_schema_mismatch");
      configure(workspaceId, { path });
      writeFileSync(join(installed, "reply.mjs"), 'export const response = "changed after review";');
      await expect(createPluginPlatformServer(options)).rejects.toThrow("errors.plugin_digest_mismatch");
      expect(existsSync(marker)).toBe(false);
      writeFileSync(join(installed, "reply.mjs"), 'export const response = "SDK deployment package";');
      platform = await createPluginPlatformServer(options);
      expect(existsSync(marker)).toBe(true);
      for (const body of ['{ "request": 1 }\r\n', '{"request":2}']) {
        const signature = createHmac("sha256", key).update(body).digest("hex");
        const result = await fetch(`${platform.url}${path}`, { method: "POST", body,
          headers: { "x-fixture-signature": signature, "content-type": "application/json" } });
        expect(result.status).toBe(202);
        expect(await result.json()).toEqual({ response: "SDK deployment package", state: "confirmed" });
      }
      const list = async (workspace: string) => {
        const response = await fetch(`${platform!.url}/api/admin/plugins`, { headers: { authorization: `Bearer ${token}-admin`, "x-aicr-workspace": workspace } });
        expect(response.status).toBe(200);
        const { plugins } = await response.json() as { plugins: { pluginId: string; installationId?: string }[] };
        return plugins.find(({ pluginId }) => pluginId === manifest.id);
      };
      const installation = await list(workspaceId);
      expect(installation?.installationId).toMatch(/^[a-f0-9-]{36}$/u);
      expect(await list(otherWorkspace)).toBeUndefined();
      const originalGeneration = platform.pluginHost.getActiveGeneration();
      await platform.stop();
      const movedPath = "/integration/deployed-updated";
      configure(workspaceId, { path: movedPath }, true);
      platform = await createPluginPlatformServer(options);
      expect(await list(workspaceId)).toEqual(installation);
      expect((await list(otherWorkspace))?.installationId).not.toBe(installation?.installationId);
      expect(platform.pluginHost.getActiveGeneration()).not.toBe(originalGeneration);
      const body = '{"request":3}';
      const signature = createHmac("sha256", key).update(body).digest("hex");
      const result = await fetch(`${platform.url}${movedPath}`, { method: "POST", body,
        headers: { "x-fixture-signature": signature, "content-type": "application/json" } });
      expect(result.status).toBe(202);

      if (backend === "postgres") replica = await createPluginPlatformServer(options);
      const peer = replica ?? platform;
      const installationId = installation!.installationId!;
      const route = `/api/admin/workspaces/${workspaceId}/plugin-data`;
      const request = (origin: string, path: string, input?: object, role = "admin") =>
        fetch(`${origin}${path}`, {
          headers: { authorization: `Bearer ${token}-${role}`, "content-type": "application/json" },
          ...(input ? { method: "POST", body: JSON.stringify(input) } : {}),
        });
      const get = await request(peer.url, `${route}/${installationId}`);
      expect(get.status).toBe(200);
      expect(await get.json()).toMatchObject({ installationId, status: "active" });
      expect((await request(peer.url, `/api/admin/workspaces/${otherWorkspace}/plugin-data/${installationId}`)).status).toBe(404);
      const action = { installationId, action: "uninstall" };
      expect((await request(peer.url, `${route}/preview`, action, "viewer")).status).toBe(403);
      const previewResponse = await request(peer.url, `${route}/preview`, action);
      expect(previewResponse.status).toBe(200);
      const preview = await previewResponse.json() as { expectedVersion: number; fingerprint: string };
      const operation = { ...action, ...preview, operationId: "remove-trigger" };
      expect((await request(platform.url, `${route}/operations`, { ...operation, fingerprint: "changed" })).status).toBe(409);
      const before = platform.pluginHost.getActiveGeneration()!;
      const held = fetch(`${peer.url}${movedPath}`, { method: "POST", body, headers: {
        "x-fixture-signature": signature, "content-type": "application/json", "x-fixture-hold": "true",
      } });
      await expect.poll(() => existsSync(entered)).toBe(true);
      const writes = await Promise.all([request(platform.url, `${route}/operations`, operation),
        request(peer.url, `${route}/operations`, operation)]);
      expect(writes.map(({ status }) => status)).toEqual([200, 200]);
      const results = await Promise.all(writes.map((response) => response.json()));
      expect(results[0]).toEqual(results[1]);
      expect(results[0]).toMatchObject({ state: "uninstalled", uninstalledAt: expect.any(Number) });
      writeFileSync(releaseNormalize, "released");
      const halted = await held;
      expect(halted.status).toBe(403);
      expect(await halted.json()).toMatchObject({ message: "plugin_route_authorization_revoked" });
      const send = (origin: string, target: string) => fetch(`${origin}${target}`, { method: "POST", body,
        headers: { "x-fixture-signature": signature, "content-type": "application/json" } });
      expect([403, 404]).toContain((await send(peer.url, movedPath)).status);
      await expect.poll(async () => (await send(peer.url, "/integration/other")).status).toBe(202);
      await expect.poll(() => platform!.pluginHost.getGenerationState(before)).toBe("disposed");

      await platform.stop();
      platform = await createPluginPlatformServer(options);
      expect(await list(workspaceId)).toBeUndefined();
      expect((await send(platform.url, movedPath)).status).toBe(404);
      expect((await send(platform.url, "/integration/other")).status).toBe(202);
      const receipt = await request(platform.url, `${route}/operations/remove-trigger`);
      expect(receipt.status).toBe(200);
      expect(await receipt.json()).toEqual(results[0]);
      const after = await request(platform.url, `${route}/${installationId}`);
      expect(after.status).toBe(200);
      expect(await after.json()).toMatchObject({ installationId, status: "uninstalled" });
    } finally {
      writeFileSync(releaseNormalize, "released");
      await Promise.all([platform?.stop(), replica?.stop()]);
      rmSync(root, { recursive: true, force: true });
    }
  }

  it("checks a deployment package and durably uninstalls one workspace trigger (SQLite)", () => verifyCheckedDeployment("sqlite"), 25_000);
  it.skipIf(!process.env["AICR_PG_TEST_URL"])("checks a deployment package and durably uninstalls one workspace trigger across replicas (PostgreSQL)",
    () => verifyCheckedDeployment("postgres"), 25_000);
});

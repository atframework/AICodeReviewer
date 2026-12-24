import { createHmac, timingSafeEqual } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { createHost } from "@aicr/plugin-host";
import {
  createSdkError,
  definePlugin,
  digestStructured,
  ErrorCode,
  Port,
  SDK_VERSION,
  type ContributionId,
  type GenerationId,
  type InstanceId,
  type Receipt,
  type WorkspaceId,
} from "@aicr/plugin-sdk";
import type { Principal, RequestVerifier, ReviewIntent, Trigger } from "@aicr/plugin-sdk/contracts/ingress";
import type { PluginLockfile, PluginManifest } from "@aicr/plugin-sdk/manifest";
import { afterEach, describe, expect, it } from "vitest";

import { createPluginHttpRouter } from "../src/http/plugin-http-router.js";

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

  it("rejects duplicate (method, normalizedPath) route registration across two plugins with Conflict", async () => {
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
        { workspaceId: "payments" as WorkspaceId, instanceId: "i1" as InstanceId, manifest: m1, digest: dOne, config: {}, plugin: makeDupPlugin("t1", "/callbacks/im/:connection") },
        { workspaceId: "payments" as WorkspaceId, instanceId: "i2" as InstanceId, manifest: m2, digest: dTwo, config: {}, plugin: makeDupPlugin("t2", "/callbacks/im/:connId") },
      ],
    });
    await host.publish({ generation: "gen-dup" as GenerationId, expectedGeneration: null });

    const router = createPluginHttpRouter({
      pluginHost: host,
      storeRawBody: () => {},
      onIntents: async (_i, _c, call) => ({ id: "r", operationId: call.operationId, state: "confirmed", at: Date.now(), digest: "d" }),
    });

    await expect(router.syncFromHost()).rejects.toThrow(ErrorCode.Conflict);
    await host.dispose();
  });
});

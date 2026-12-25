import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { hashApiToken } from "@aicr/plugin-auth-local";
import { readPluginArtifact } from "@aicr/plugin-host";
import { Port, SDK_VERSION, type WorkspaceUid } from "@aicr/plugin-sdk";
import { PluginDataAction, PluginDataPermission, type AdminPluginDataOperation, type AdminPluginDataPreview } from "@aicr/plugin-sdk/browser";
import { PluginDataBlob } from "@aicr/plugin-sdk/contracts/storage";
import { createTestCall, createTestScope } from "@aicr/plugin-sdk/testing";
import type { PurgeJobRecord } from "@aicr/runtime";
import { expect, it } from "vitest";

import { createPluginPlatformServer, type PluginPlatformServerHandle } from "../src/index.js";

async function verifyUnattendedDatasetPurge(backend: "sqlite" | "postgres") {
  mkdirSync(resolve("build/tmp"), { recursive: true });
  const root = mkdtempSync(resolve("build/tmp/c01-plugin-dataset-"));
  const namespace = randomUUID();
  const workspaces = [`payments-${namespace}`, `orders-${namespace}`];
  const [payments, orders] = workspaces as [string, string];
  const dataset = "reports";
  const port = "callback";
  const operationId = randomUUID();
  const token = randomUUID();
  const signature = randomUUID();
  const dayMs = 86_400_000;
  let now = Date.parse("2026-06-01T00:00:00Z");
  let service: PluginPlatformServerHandle | undefined;
  let replica: PluginPlatformServerHandle | undefined;
  try {
    const staging = join(root, "staging");
    const artifacts = join(root, "plugin-artifacts");
    mkdirSync(staging);
    mkdirSync(artifacts);
    const manifest = { id: "fixture.private-report", version: "1.0.0", sdk: `^${SDK_VERSION}`, wire: [1], entry: "./entry.mjs",
      provides: [{ port: Port.Trigger, id: port, version: 1 }, { port: Port.RequestVerifier, id: port, version: 1 }],
      requires: [{ port: Port.BlobStore, version: 1 }], permissions: ["ingress:webhook", PluginDataBlob.Permission],
      data: [{ id: dataset, kind: "durable", storage: "filesystem", schemaVersion: 1 }],
    };
    writeFileSync(join(staging, "aicr.plugin.json"), JSON.stringify(manifest));
    writeFileSync(join(staging, "entry.mjs"), `import { createHash } from "node:crypto";
export default { async activate(ctx) {
  const id = ${JSON.stringify(dataset)};
  const store = ctx.use(${JSON.stringify(Port.BlobStore)}, id);
  const replies = new Map();
  ctx.provide(${JSON.stringify(Port.RequestVerifier)}, ${JSON.stringify(port)}, {
    async verifyRaw({ headers }) {
      if (headers["x-fixture-signature"] !== ${JSON.stringify(signature)}) throw new Error("Bad fixture signature");
      return { domain: "fixture", externalId: "reporter", authStrength: "signature", scopes: ["trigger:invoke"] };
    },
    async replayKey(envelope) { return { key: envelope.bodyRef.digest, expiresAt: Date.now() + 1000 }; },
  });
  ctx.provide(${JSON.stringify(Port.Trigger)}, ${JSON.stringify(port)}, {
    async routes() { return [{ method: "POST", path: "/dataset/" + ctx.scope.workspaceId,
      contentTypes: ["application/json"], maxBodyBytes: 256, authMode: "signature", timeoutMs: 10000 }]; },
    async normalize({ envelope }, call) {
      if (envelope.headers["x-fixture-probe"]) {
        const meta = await store.head(envelope.headers["x-fixture-probe"], call);
        replies.set(call.operationId, { readable: Boolean(meta) });
      } else {
        const body = Buffer.from("Private fixture report for " + ctx.scope.workspaceId);
        const upload = await store.begin({ scope: id, mediaType: "text/plain" }, call);
        const { partRef } = await store.part({ uploadId: upload.uploadId, index: 1,
          digest: createHash("sha256").update(body).digest("hex"), body }, call);
        const { version } = await store.complete({ uploadId: upload.uploadId, parts: [partRef] }, call);
        replies.set(call.operationId, { version });
      }
      return [];
    },
    async ack(_receipt, call) {
      const body = replies.get(call.operationId);
      replies.delete(call.operationId);
      return { status: 202, body };
    },
  });
} };`);
    const { digest } = readPluginArtifact(staging);
    renameSync(staging, join(artifacts, digest.slice("sha256:".length)));
    writeFileSync(join(root, "plugins.lock.json"), JSON.stringify({ lockVersion: 1, sdkVersion: SDK_VERSION, plugins: [{
      pluginId: manifest.id, version: manifest.version, digest, trust: "in_process", allowedWorkspaces: workspaces,
      allowedPermissions: manifest.permissions,
    }] }));
    const configPath = join(root, "platform.json");
    const instances = { private: { plugin_id: manifest.id, version: manifest.version } };
    const configure = (workspaceRetention = 1) => writeFileSync(configPath, JSON.stringify({ plugin_platform: {
      schema_version: "1.0.0", defaults: { retention: { plugin_uninstall_days: 2 } },
      storage: { backend, ...(backend === "postgres" ? { connection_env: "AICR_PG_TEST_URL" } : {}) },
      workspaces: {
        [payments]: { plugin_instances: instances, retention: { plugin_uninstall_days: workspaceRetention } },
        [orders]: { plugin_instances: instances },
      },
    } }));
    configure();
    const options = { configPath, dataDir: join(root, "data"), postgresNamespace: namespace, now: () => now, backgroundSweepIntervalMs: 100,
      modelEndpoint: { baseUrl: "http://127.0.0.1:1", apiKey: "unused" }, auth: { users: [], apiTokens: [{
        tokenId: "admin", tokenSha256: hashApiToken(token), audience: "admin-api" as const, workspaces,
        scopes: ["config:read", PluginDataPermission.Read, PluginDataPermission.Uninstall],
      }] },
    };
    service = await createPluginPlatformServer(options);
    function callback(workspace: string, probe?: string) {
      return fetch(`${service!.url}/dataset/${workspace}`, { method: "POST", body: "{}", headers: {
        "content-type": "application/json", "x-fixture-signature": signature, ...(probe ? { "x-fixture-probe": probe } : {}),
      } });
    }
    const versions = [];
    for (const workspace of workspaces) {
      const result = await callback(workspace);
      expect(result.status).toBe(202);
      versions.push((await result.json() as { readonly version: string }).version);
    }
    const [privateVersion, otherVersion] = versions as [string, string];
    expect(privateVersion).not.toBe(otherVersion);
    expect(await (await callback(orders, privateVersion)).json()).toEqual({ readable: false });
    expect(await (await callback(orders, otherVersion)).json()).toEqual({ readable: true });

    const adminHeaders = { authorization: `Bearer ${token}`, "content-type": "application/json", "x-aicr-workspace": payments };
    const plugins = await fetch(`${service.url}/api/admin/plugins`, { headers: adminHeaders });
    const installationId = (await plugins.json() as { plugins: { instanceId: string; installationId: string }[] })
      .plugins.find(({ instanceId }) => instanceId === "private")?.installationId;
    expect(installationId).toBeTypeOf("string");
    const path = `/api/admin/workspaces/${payments}/plugin-data`;
    const uninstall = { action: PluginDataAction.Uninstall, installationId };
    const post = (resource: string, payload: object, on = service!) => fetch(`${on.url}${path}/${resource}`, {
      method: "POST", headers: adminHeaders, body: JSON.stringify(payload),
    });
    const preview = await post("preview", uninstall);
    expect(preview.status).toBe(200);
    const plan = await preview.json() as AdminPluginDataPreview;
    expect(plan.datasets).toEqual([{ id: dataset, retentionDays: 1 }]);
    if (backend === "postgres") replica = await createPluginPlatformServer(options);
    const request = { ...plan, operationId };
    const [receipt, concurrent] = await Promise.all([post("operations", request), post("operations", request, replica)]);
    expect(receipt.status).toBe(200);
    const operation = await receipt.json() as AdminPluginDataOperation;
    expect(operation.datasets).toEqual([{ id: dataset, purgeAt: now + dayMs }]);
    expect(concurrent.status).toBe(200);
    expect(await concurrent.json()).toEqual(operation);
    await replica?.stop();
    await service.stop();

    // A configuration increase on restart preserves the existing cutoff.
    configure(2);
    now += dayMs - 1;
    service = await createPluginPlatformServer(options);
    expect((await callback(payments)).status).toBe(404);
    expect(await (await callback(orders, otherVersion)).json()).toEqual({ readable: true });
    const call = createTestCall({ scope: createTestScope({ workspaceUid: payments as WorkspaceUid, deadlineMs: now + dayMs }) });
    const retained = await service.blobStore.blobStore.head(privateVersion, call);
    expect(retained).not.toBeNull();
    now++;
    await expect.poll(async () => {
      const jobs = await service!.storage.stateStore.scan<PurgeJobRecord>({ collection: "purge_job" }, call);
      return jobs.items.find(({ value }) => value.installationId === installationId)?.value;
    }, { timeout: 6_000 }).toMatchObject({ state: "verified_purged", backendChecks: { filesystem: "verified" } });
    expect(await service.blobStore.purgeAdapter.verifyPurged({ scope: retained!.scope })).toBe(true);
    expect(await service.blobStore.blobStore.head(privateVersion, call)).toBeNull();
    expect(await (await callback(orders, otherVersion)).json()).toEqual({ readable: true });
    expect(await (await fetch(`${service.url}${path}/operations/${operationId}`, { headers: adminHeaders })).json()).toEqual(operation);
  } finally {
    await replica?.stop();
    await service?.stop();
    rmSync(root, { recursive: true, force: true });
  }
}

it("T85: uninstall seals an approved SDK dataset and purges it after restart (SQLite)", () => verifyUnattendedDatasetPurge("sqlite"), 30_000);
it.skipIf(!process.env["AICR_PG_TEST_URL"])("T85: uninstall applies the same dataset lifecycle on PostgreSQL",
  () => verifyUnattendedDatasetPurge("postgres"), 30_000);

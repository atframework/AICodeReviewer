import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";

import { hashApiToken } from "@aicr/plugin-auth-local";
import { readPluginArtifact } from "@aicr/plugin-host";
import { Port, SDK_VERSION } from "@aicr/plugin-sdk";
import { expect, it } from "vitest";

import { createPluginPlatformServer, type PluginPlatformServerHandle } from "../src/index.js";

async function verifyHostedOutput(backend: "sqlite" | "postgres") {
  mkdirSync(resolve("build/tmp"), { recursive: true });
  const root = mkdtempSync(resolve("build/tmp/c01-hosted-output-"));
  const repo = join(root, "repo");
  const workspace = `hosted-output-${randomUUID()}`;
  const channel = "quality-gate";
  const port = "gate-output";
  const workspaceToken = randomUUID();
  let platform: PluginPlatformServerHandle | undefined;
  let allowConfirmation = false;
  const received: { id: string; report: { reportId: string; summary: string } }[] = [];
  const statusIds: string[] = [];
  const upstream = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req as AsyncIterable<Buffer>) chunks.push(chunk);
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    res.setHeader("content-type", "application/json");
    if (path === "/delivery") {
      received.push({ id: String(req.headers["x-aicr-intent-id"]), report: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
      res.writeHead(202).end("{}");
    } else if (path.startsWith("/receipt/")) {
      const id = decodeURIComponent(path.slice("/receipt/".length));
      statusIds.push(id);
      res.end(JSON.stringify({ state: allowConfirmation ? "confirmed" : "unknown", remoteRef: `accepted-${id}` }));
    } else {
      res.end(JSON.stringify({ id: randomUUID(), choices: [{ finish_reason: "stop", message: { content: "Approved fixture report." } }],
        usage: { prompt_tokens: 30, completion_tokens: 10, total_tokens: 40 } }));
    }
  });
  try {
    await new Promise<void>((ready) => upstream.listen(0, "127.0.0.1", ready));
    const baseUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
    mkdirSync(repo);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8", windowsHide: true }).trim();
    git("init", "-b", "main");
    git("config", "user.name", "Output Fixture");
    git("config", "user.email", "fixture@example.invalid");
    writeFileSync(join(repo, "app.ts"), "export const timeout = 30;\n");
    git("add", ".");
    git("commit", "-m", "Base");
    const base = git("rev-parse", "HEAD");
    writeFileSync(join(repo, "app.ts"), "export const timeout = 90;\n");
    git("commit", "-am", "Change timeout");
    const head = git("rev-parse", "HEAD");

    const staging = join(root, "artifact");
    const artifacts = join(root, "plugin-artifacts");
    mkdirSync(staging);
    mkdirSync(artifacts);
    const manifest = { id: "fixture.quality-gate", version: "1.0.0", sdk: `^${SDK_VERSION}`, wire: [1], entry: "./entry.mjs", configSchema: "./config.schema.json",
      provides: [{ port: Port.Output, id: port, version: 1 }], requires: [{ port: Port.Egress, version: 1 }] };
    writeFileSync(join(staging, "aicr.plugin.json"), JSON.stringify(manifest));
    writeFileSync(join(staging, "config.schema.json"), JSON.stringify({ type: "object", additionalProperties: false,
      required: ["destination", "useForeignReport"], properties: { destination: { type: "string" }, useForeignReport: { type: "boolean" } } }));
    writeFileSync(join(staging, "entry.mjs"), `export default { async activate(ctx) {
  const binding = ctx.config.destination;
  const egress = ctx.use(${JSON.stringify(Port.Egress)}, binding);
  const intentKey = (intent) => ({ intentId: intent.id, digest: intent.digest });
  ctx.provide(${JSON.stringify(Port.Output)}, ${JSON.stringify(port)}, {
    async prepare(input, call) {
      return egress.prepare({ resultRef: ctx.config.useForeignReport ? "rpt-other" : input.resultRef,
        destination: binding, credential: binding, method: "POST", template: "review-report" }, call);
    },
    async send(intent, call) { return egress.dispatch(intentKey(intent), call); },
    async reconcile(intent, call) { return egress.status(intentKey(intent), call); },
  });
} };`);
    const { digest } = readPluginArtifact(staging);
    renameSync(staging, join(artifacts, digest.slice("sha256:".length)));
    const lock = (allowedDestinations: readonly string[]) => writeFileSync(join(root, "plugins.lock.json"), JSON.stringify({
      lockVersion: 1, sdkVersion: SDK_VERSION, plugins: [{ pluginId: manifest.id, version: manifest.version,
        digest, trust: "in_process", allowedWorkspaces: [workspace], allowedDestinations }],
    }));
    const configPath = join(root, "platform.json");
    const configure = (useForeignReport = false) => writeFileSync(configPath, JSON.stringify({ plugin_platform: {
      schema_version: "1.0.0", defaults: {}, storage: { backend, ...(backend === "postgres" ? { connection_env: "AICR_PG_TEST_URL" } : {}) },
      workspaces: { [workspace]: { git_repositories: { fixture: repo }, plugin_instances: { gate: {
        plugin_id: manifest.id, version: manifest.version, config: { destination: channel, useForeignReport },
      } }, outputs: { channels: [{ id: channel, plugin_id: manifest.id, binding: { instance_id: "gate", contribution_id: port },
        endpoint: `${baseUrl}/delivery`, status_endpoint: `${baseUrl}/receipt/{{intentId}}`, allow_private_network: true,
        reconcile_enabled: true }] } } },
    } }));
    const options = { configPath, dataDir: join(root, "data"), postgresNamespace: workspace, modelEndpoint: { baseUrl, apiKey: "fixture" }, auth: {
      users: [], apiTokens: [{ tokenId: "review", tokenSha256: hashApiToken(workspaceToken), audience: "machine-api" as const,
        workspaces: [workspace], scopes: ["review:create", "review:read"] }],
    } };
    const headers = { authorization: `Bearer ${workspaceToken}`, "x-aicr-workspace": workspace, "content-type": "application/json" };
    const submit = async (id: string) => {
      const response = await fetch(`${platform!.url}/api/reviews`, { method: "POST", headers, body: JSON.stringify({
        intent: { sourceInstanceId: "output-fixture", sourceEventId: id, repositoryId: "fixture",
          targetKind: "commit", targetId: id, action: "review" }, targetRef: { base, head },
      }) });
      expect(response.status).toBe(202);
      return (await response.json() as { runId: string }).runId;
    };
    const delivery = async (runId: string) => {
      const result = await fetch(`${platform!.url}/api/reviews/${runId}`, { headers });
      expect(result.status).toBe(200);
      return (await result.json() as { deliveries: { state: string; attempts: number; reasonCode?: string; receipt?: { reasonCode?: string } }[] }).deliveries[0];
    };
    configure();
    lock([]);
    await expect(createPluginPlatformServer(options)).rejects.toThrow("errors.output_hosted_binding_not_approved");
    lock([channel]);
    platform = await createPluginPlatformServer(options);
    const first = await submit("first");
    await expect.poll(async () => (await delivery(first))?.receipt?.reasonCode, { timeout: 10_000 }).toBe("accepted_async_202");
    expect(received).toEqual([{ id: expect.any(String), report: expect.objectContaining({ reportId: `rpt-${first}`,
      summary: "Approved fixture report." }) }]);
    await platform.stop();
    allowConfirmation = true;
    platform = await createPluginPlatformServer(options);
    await expect.poll(async () => (await delivery(first))?.state, { timeout: 10_000 }).toBe("confirmed");
    expect(statusIds).toContain(received[0]?.id);
    expect(received).toHaveLength(1);

    allowConfirmation = false;
    const second = await submit("second");
    await expect.poll(async () => (await delivery(second))?.state, { timeout: 10_000 }).toBe("unknown");
    await expect.poll(() => received.length).toBe(2);
    await platform.stop();
    const previousQueries = statusIds.length;
    configure(true);
    platform = await createPluginPlatformServer(options);
    const denied = await submit("different-binding");
    await expect.poll(async () => (await delivery(denied))?.reasonCode, { timeout: 10_000 }).toBe("errors.output_hosted_operation_denied");
    expect(await delivery(second)).toMatchObject({ state: "unknown", attempts: 1 });
    expect(statusIds).toHaveLength(previousQueries);
    expect(received).toHaveLength(2);
  } finally {
    await platform?.stop();
    await new Promise<void>((ready) => upstream.close(() => ready()));
    rmSync(root, { recursive: true, force: true });
  }
}

it("C01/T90: an approved SDK output uses the SQLite outbox and reconciles the original write", () => verifyHostedOutput("sqlite"), 50_000);
it.skipIf(!process.env["AICR_PG_TEST_URL"])("C01/T90: the same approved SDK output uses the PostgreSQL outbox", () => verifyHostedOutput("postgres"), 50_000);

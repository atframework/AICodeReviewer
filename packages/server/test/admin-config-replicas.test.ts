import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";

import { afterEach, expect, it, vi } from "vitest";

import { hashApiToken } from "@aicr/plugin-auth-local";
import { parsePluginPlatformConfig } from "@aicr/runtime";
import { createPluginPlatformServer } from "../src/index.js";

afterEach(() => vi.unstubAllEnvs());

interface Candidate {
  readonly candidateId: string;
  readonly digest: string;
  readonly scope: string;
  readonly expectedGeneration: string | null;
  readonly inFlight: number;
}

function gitFixture(dir: string) {
  const repo = join(dir, "repo");
  mkdirSync(repo);
  const git = (...args: string[]) => execFileSync("git", ["-c", "core.autocrlf=false", "-c", "user.name=AICR", "-c", "user.email=test@example.invalid", ...args],
    { cwd: repo, encoding: "utf8", windowsHide: true }).trim();
  git("init", "-b", "main");
  writeFileSync(join(repo, "README.md"), "initial\n");
  git("add", ".");
  git("commit", "-m", "base");
  const base = git("rev-parse", "HEAD");
  function change(text: string) {
    writeFileSync(join(repo, "README.md"), text + "\n");
    git("commit", "-am", text);
    return { base, head: git("rev-parse", "HEAD") };
  }
  return { repo, change };
}

for (const backend of ["sqlite", "postgres"]) {
  it.skipIf(backend === "postgres" && !process.env.AICR_PG_TEST_URL)(
    "publishes across " + backend + " replicas, pins in-flight requests and restores webhooks after restart", async () => {
      const root = resolve("build/tmp");
      mkdirSync(root, { recursive: true });
      const dir = mkdtempSync(join(root, "config-live-"));
      const { repo, change } = gitFixture(dir);
      const token = randomUUID();
      const machine = randomUUID();
      vi.stubEnv("AICR_CONFIG_SECRETS_KEY", randomBytes(32).toString("hex"));

      const sent: Array<{ model: string; reasoning_effort?: string }> = [];
      let release!: () => void;
      const wait = new Promise<void>((done) => { release = done; });
      const gateway = createServer(async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          model: string; reasoning_effort: string; tools?: { function: { description: string; name: string } }[];
        };
        sent.push({ model: body.model, reasoning_effort: body.reasoning_effort });
        const first = sent.length === 1;
        if (first) await wait;
        const tool = body.tools?.find((item) => item.function.description.startsWith("[aicr.publish_summary]"));
        const calls = first && tool ? [{ id: "summary", type: "function",
          function: { name: tool.function.name, arguments: JSON.stringify({ summary: "done" }) } }] : undefined;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({
          id: randomUUID(), model: body.model, choices: [{ finish_reason: calls ? "tool_calls" : "stop",
            message: { content: calls ? "" : "done", ...(calls ? { tool_calls: calls } : {}) } }],
          usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
        }));
      });
      await new Promise<void>((done) => gateway.listen(0, "127.0.0.1", done));
      const endpoint = "http://127.0.0.1:" + (gateway.address() as AddressInfo).port;
      const bindings = Object.fromEntries(["alpha", "beta"].map((alias) => [alias, {
        provider: "openai_compatible", model: "wire-" + alias, endpoint, workspaces: ["one"],
        supported_reasoning_efforts: ["effort-" + alias], input_per_mtok_micros: 10, output_per_mtok_micros: 20,
      }]));
      const chain = (binding: string) => [{ binding, reasoning_effort: "effort-" + binding }];
      const config = parsePluginPlatformConfig(JSON.stringify({ plugin_platform: {
        schema_version: "1.0.0", host: { model_bindings: bindings },
        storage: backend === "postgres" ? { backend, connection_env: "AICR_PG_TEST_URL" } : { backend },
        defaults: { model_chains: { primary_chain: chain("alpha") }, model_chain: { primary: "primary_chain" } },
        workspaces: { one: { git_repositories: { repo } } },
      } }));
      const options = {
        dataDir: join(dir, "state"), postgresNamespace: "live-" + randomUUID(), platformConfig: config,
        auth: { users: [], apiTokens: [
          { tokenId: "ops", tokenSha256: hashApiToken(token), audience: "admin-api", scopes: ["platform_admin"], workspaces: ["default", "one"] },
          { tokenId: "review", tokenSha256: hashApiToken(machine), audience: "machine-api", scopes: ["review:create", "review:read"], workspaces: ["one"] },
        ] },
        modelEndpoint: { baseUrl: endpoint, apiKey: "fixture" },
      };
      type Replica = Awaited<ReturnType<typeof createPluginPlatformServer>>;
      const peers: Replica[] = [];
      async function replica() {
        const server = await createPluginPlatformServer(options);
        peers.push(server);
        return server;
      }
      function admin(server: Replica, action: string, body?: object) {
        const headers = { authorization: "Bearer " + token, "content-type": "application/json" };
        return fetch(server.url + "/api/admin/" + action + "?workspace=one", {
          headers, ...(body ? { body: JSON.stringify(body), method: "POST" } : {}),
        });
      }
      async function preview(server: Replica, payload: object) {
        const res = await admin(server, "config/preview", payload);
        expect(res.status).toBe(200);
        const candidate = await res.json() as Candidate;
        expect(candidate.candidateId).toBeTruthy();
        return candidate;
      }
      async function publish(server: Replica, candidate: Candidate, endpoint = "publish") {
        const res = await admin(server, "config/" + endpoint, candidate);
        expect(await res.json()).toMatchObject({ generation: expect.stringMatching(/^gen-/u) });
        expect(res.status).toBe(200);
      }
      const headers = { authorization: "Bearer " + machine, "content-type": "application/json", "x-aicr-workspace": "one" };
      async function submit(server: Replica, id: string) {
        const result = await fetch(server.url + "/api/reviews", { method: "POST", headers,
          body: JSON.stringify({ intent: { sourceInstanceId: "local", sourceEventId: id, repositoryId: "repo",
            targetKind: "manual", targetId: id, action: "review" }, targetRef: change(id) }) });
        expect(result.status).toBe(202);
        return (await result.json() as { runId: string }).runId;
      }
      async function completed(server: Replica, runId: string) {
        await expect.poll(async () => {
          const response = await fetch(server.url + "/api/reviews/" + runId, { headers });
          const body = await response.json() as { run: { status: string; errorCode?: string } };
          return body.run.errorCode ?? body.run.status;
        }, { timeout: 7000 }).toBe("completed");
      }
      const hook = (server: Replica) => fetch(server.url + "/webhooks/one/github", {
        method: "POST", headers: { "content-type": "application/json" }, body: "{}",
      });
      try {
        const a = await replica();
        const b = await replica();
        // The CLI admin may carry the legacy default scope even when all named
        // chains grant access only to the actual configured workspaces.
        expect(await (await admin(a, "session")).json()).toMatchObject({ workspaces: ["one"] });
        const global = await fetch(a.url + "/api/admin/global/analytics?workspace=all", {
          headers: { authorization: "Bearer " + token },
        });
        expect(global.status).toBe(200);
        expect(await global.json()).toMatchObject({ workspaces: [{ workspaceUid: "one" }] });
        const run = await submit(a, "accepted");
        await expect.poll(async () => {
          const status = await (await fetch(a.url + "/api/reviews/" + run, { headers })).json() as {
            run: { status: string; errorCode?: string; errorMessage?: string };
          };
          return sent.length || [status.run.status, status.run.errorCode, status.run.errorMessage];
        }, { timeout: 4500 }).toBe(1);
        const candidate = await preview(b, { scope: "defaults", payload: { model_chains: { primary_chain: chain("beta") } } });
        expect(candidate.inFlight).toBeGreaterThanOrEqual(1);
        await publish(b, candidate);
        expect(await (await admin(a, "effective-config")).json()).toMatchObject({
          generation: "gen-1", model_chain: { primary: "beta" },
        });
        release();
        await completed(b, run);
        expect(sent.length).toBeGreaterThanOrEqual(2);
        expect(sent.every((event) => event.model === "wire-alpha" && event.reasoning_effort === "effort-alpha")).toBe(true);
        const later = await submit(a, "new");
        await completed(a, later);
        expect(sent.at(-1)).toEqual({ model: "wire-beta", reasoning_effort: "effort-beta" });

        const secret = randomUUID();
        const webhook = { provider: "github", repositories: ["org/project"], secret };
        expect((await hook(a)).status).toBe(404);
        const add = await preview(b, { payload: { webhooks: [webhook] } });
        expect(JSON.stringify(add)).not.toContain(secret);
        expect((await hook(a)).status).toBe(404);
        await publish(a, add);
        expect((await hook(b)).status).toBe(401);
        expect(await (await admin(b, "config/export.yaml")).text()).not.toContain(secret);
        const invalidMcp = await preview(a, { payload: { mcp_servers: { tools: {
          endpoint: "ftp://fixture.invalid", tools: ["read"],
        } } } });
        expect((await admin(b, "config/publish", invalidMcp)).status).toBe(400);
        expect(await (await admin(a, "effective-config")).json()).toMatchObject({ generation: "gen-2" });
        const invalid = await preview(a, { payload: { webhooks: [webhook, webhook] } });
        expect((await admin(b, "config/publish", invalid)).status).toBe(400);
        expect((await hook(b)).status).toBe(401);
        const stale = await preview(a, { action: "reset-baseline" });
        await publish(b, await preview(b, { scope: "defaults", action: "reset-baseline" }), "reset-baseline");
        expect((await admin(a, "config/reset-baseline", stale)).status).toBe(409);
        await Promise.all([a.stop(), b.stop()]);

        if (backend === "sqlite") {
          const { platformConfig: _baseline, ...withoutConfig } = options;
          await expect(createPluginPlatformServer(withoutConfig)).rejects.toThrow("config_baseline_required");
        }
        const restored = await replica();
        expect((await hook(restored)).status).toBe(401);
        expect(restored.resolveWorkspaceConfig("one")?.model_chain.primary).toBe("alpha");
        await publish(restored, await preview(restored, { action: "reset-baseline" }), "reset-baseline");
        expect((await hook(restored)).status).toBe(404);
        const history = await (await admin(restored, "config/history")).json() as { activeGeneration: string };
        expect(history.activeGeneration).toBe("gen-4");
      } finally {
        release();
        await Promise.all(peers.map((peer) => peer.stop()));
        await new Promise<void>((done) => gateway.close(() => done()));
        rmSync(dir, { recursive: true });
      }
    }, 30_000,
  );
}

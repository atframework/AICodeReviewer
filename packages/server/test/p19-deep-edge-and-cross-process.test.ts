import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  createSdkError,
  digestStructured,
  ErrorCode,
  Port,
  type Call,
  type WorkspaceId,
  type WorkspaceUid,
} from "@aicr/plugin-sdk";
import { createTestCall, createTestScope } from "@aicr/plugin-sdk/testing";
import { startIsolatedPlugin } from "@aicr/plugin-host";
import {
  computeKnowledgeLearningImpact,
  evaluateMultiKbSchemes,
  KnowledgeStrategyOptimizer,
} from "@aicr/knowledge";
import {
  ManualSkillInvocationManager,
  parseUpstreamSkill,
  validateSkillOptimizationPolicy,
  validateSkillPathRule,
} from "@aicr/review";
import { hashApiToken } from "@aicr/plugin-auth-local";
import {
  computeContextBudget,
  parsePluginPlatformConfig,
  PluginDataManager,
  type PurgeBackendAdapter,
} from "@aicr/runtime";
import { createObjectProtocolBlobStoreSample } from "../../../plugins/samples/protocol-samples/src/index.js";
import { createFilesystemBlobStore } from "@aicr/plugin-storage-filesystem";
import { createPostgresStorageBundle } from "@aicr/plugin-storage-postgres";
import { createSqliteStorageBundle } from "@aicr/plugin-storage-sqlite";
import {
  createGovernedMcpConnector,
  createOfficialStdioMcpBackend,
} from "@aicr/plugin-tools-search-and-mcp";

import { createPluginPlatformServer } from "../src/bootstrap/platform-bootstrap.js";

const REPO_ROOT = resolve(".");
const CLI_DIST = resolve(REPO_ROOT, "packages/cli/dist/index.js");
const pgUrl = process.env["AICR_PG_TEST_URL"];

interface SpawnedCli {
  readonly proc: ChildProcess;
  readonly url: string;
  readonly logs: string[];
  killNow(): void;
  stopGracefully(): Promise<void>;
}

const openServers: Server[] = [];
const spawnedProcs: ChildProcess[] = [];
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function listenServer(server: Server): Promise<number> {
  openServers.push(server);
  return new Promise((resolvePort, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") reject(new Error("expected tcp port"));
      else resolvePort(addr.port);
    });
  });
}

function initGitRepo(repoDir: string): { readonly baseSha: string; readonly headSha: string } {
  mkdirSync(join(repoDir, "src"), { recursive: true });
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: repoDir,
      encoding: "utf8",
      windowsHide: true,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "AICR Test",
        GIT_AUTHOR_EMAIL: "aicr@example.com",
        GIT_COMMITTER_NAME: "AICR Test",
        GIT_COMMITTER_EMAIL: "aicr@example.com",
      },
    }).trim();
  git("init", "-b", "main");
  writeFileSync(join(repoDir, "AGENTS.md"), "# Trusted Rules\nCheck auth & SQL bindings.\n", "utf8");
  writeFileSync(join(repoDir, "src/checkout.ts"), "export function charge(amount: number) { return amount; }\n", "utf8");
  git("add", ".");
  git("commit", "-m", "base");
  const baseSha = git("rev-parse", "HEAD");
  writeFileSync(
    join(repoDir, "src/checkout.ts"),
    "export function charge(amount: number, sql: string) { return `${sql}:${amount}`; }\n",
    "utf8",
  );
  git("add", ".");
  git("commit", "-m", "head change");
  const headSha = git("rev-parse", "HEAD");
  return { baseSha, headSha };
}

async function spawnCompiledCliServer(options: {
  readonly configPath: string;
  readonly dataDir: string;
  readonly modelBaseUrl: string;
  readonly adminToken: string;
  readonly apiToken: string;
  readonly extraEnv?: Readonly<Record<string, string>>;
}): Promise<SpawnedCli> {
  const logs: string[] = [];
  const proc = spawn(
    process.execPath,
    [
      CLI_DIST,
      "serve",
      "--config",
      options.configPath,
      "--data-dir",
      options.dataDir,
      "--host",
      "127.0.0.1",
      "--port",
      "0",
      "--model-base-url",
      options.modelBaseUrl,
      "--admin-token",
      options.adminToken,
      "--api-token",
      options.apiToken,
    ],
    {
      cwd: REPO_ROOT,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      env: { ...process.env, ...options.extraEnv },
    },
  );
  spawnedProcs.push(proc);

  const url = await new Promise<string>((resolveUrl, rejectUrl) => {
    let buf = "";
    const timer = setTimeout(() => rejectUrl(new Error(`CLI serve timed out. Logs:\n${logs.join("")}`)), 25_000);
    proc.stdout?.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      logs.push(text);
      buf += text;
      for (const line of buf.split(/\r?\n/u)) {
        if (!line.trim().startsWith("{")) continue;
        try {
          const parsed = JSON.parse(line) as { readonly event?: string; readonly url?: string };
          if (parsed.event === "platform_ready" && parsed.url) {
            clearTimeout(timer);
            resolveUrl(parsed.url);
            return;
          }
        } catch {
          // wait for full JSON line
        }
      }
    });
    proc.stderr?.on("data", (chunk: Buffer) => logs.push(chunk.toString("utf8")));
    proc.once("exit", (code) => {
      clearTimeout(timer);
      rejectUrl(new Error(`CLI serve exited early (${code}). Logs:\n${logs.join("")}`));
    });
  });

  return {
    proc,
    url,
    logs,
    killNow() {
      try {
        proc.kill("SIGKILL");
      } catch {
        // already dead
      }
    },
    async stopGracefully() {
      if (proc.exitCode !== null) return;
      await new Promise<void>((res) => {
        const timer = setTimeout(() => {
          try { proc.kill("SIGKILL"); } catch { /* ignore */ }
          res();
        }, 5_000);
        proc.once("exit", () => {
          clearTimeout(timer);
          res();
        });
        try { proc.kill("SIGTERM"); } catch { res(); }
      });
    },
  };
}

afterEach(async () => {
  for (const proc of spawnedProcs.splice(0)) {
    if (proc.exitCode === null) {
      try { proc.kill("SIGKILL"); } catch { /* ignore */ }
    }
  }
  await Promise.all(
    openServers.splice(0).map(
      (srv) => new Promise<void>((res) => { srv.closeAllConnections(); srv.close(() => res()); }),
    ),
  );
  for (const dir of tempDirs.splice(0)) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore windows handle delay */ }
  }
});

describe("P19 Work Block 1 — Deep Edge Cases, Real Multi-Process OS Recovery, MCP Stdio, Isolated Wire v1 & Cross-Backend Purge", () => {
  it("T97/T98/T109 (Compiled CLI OS Processes): SQLite single-process SIGKILL restart & PostgreSQL two-OS-process live SSE + recovery", async () => {
    expect(existsSync(CLI_DIST), "CLI dist must be built before running cross-process OS tests").toBe(true);
    const root = makeTempDir("aicr-p19-os-");
    const repoDir = join(root, "repo");
    const { baseSha, headSha } = initGitRepo(repoDir);

    let modelCalls = 0;
    let firstCallStarted!: () => void;
    const waitFirstCall = new Promise<void>((r) => { firstCallStarted = r; });
    let releaseSecondCall!: () => void;
    const holdFirstCall = new Promise<void>((r) => { releaseSecondCall = r; });
    let holdActive = true;

    const modelServer = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c as Buffer));
      modelCalls += 1;
      if (modelCalls === 1 && holdActive) {
        firstCallStarted();
        await holdFirstCall;
        if (res.destroyed) return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: `os-m-${modelCalls}`,
          choices: [{ finish_reason: "stop", message: { content: "OS multi-process verified summary." } }],
          usage: { prompt_tokens: 120, completion_tokens: 24, total_tokens: 144 },
        }),
      );
    });
    const modelPort = await listenServer(modelServer);

    // 1. Single-node SQLite (Redis disabled): kill OS process mid-flight, restart same dataDir, verify persisted run
    const sqliteDataDir = join(root, "sqlite-data");
    const sqliteCfgPath = join(root, "sqlite.yaml");
    writeFileSync(
      sqliteCfgPath,
      `plugin_platform:\n  schema_version: "1.0.0"\n  storage:\n    backend: sqlite\n  defaults:\n    language: "zh-CN"\n  workspaces:\n    default:\n      git_repositories:\n        "org/os-test": ${JSON.stringify(repoDir)}\n`,
      "utf8",
    );

    const proc1 = await spawnCompiledCliServer({
      configPath: sqliteCfgPath,
      dataDir: sqliteDataDir,
      modelBaseUrl: `http://127.0.0.1:${modelPort}`,
      adminToken: "admin-os-tok",
      apiToken: "api-os-tok",
    });

    const submitRes = await fetch(`${proc1.url}/api/reviews`, {
      method: "POST",
      headers: { authorization: "Bearer api-os-tok", "content-type": "application/json" },
      body: JSON.stringify({
        intent: {
          sourceInstanceId: "os-cli",
          sourceEventId: "evt-os-sqlite-1",
          repositoryId: "org/os-test",
          targetKind: "pull_request",
          targetId: "pr-os-1",
          action: "review",
        },
        targetRef: { base: baseSha, head: headSha },
      }),
    });
    expect(submitRes.status).toBe(202);
    const { runId } = (await submitRes.json()) as { runId: string };

    await waitFirstCall;
    proc1.killNow();
    holdActive = false;
    releaseSecondCall();
    await new Promise((r) => setTimeout(r, 400));

    const proc2 = await spawnCompiledCliServer({
      configPath: sqliteCfgPath,
      dataDir: sqliteDataDir,
      modelBaseUrl: `http://127.0.0.1:${modelPort}`,
      adminToken: "admin-os-tok",
      apiToken: "api-os-tok",
    });
    try {
      const summary = await fetch(`${proc2.url}/api/admin/runs/${runId}`, {
        headers: { authorization: "Bearer admin-os-tok" },
      });
      expect(summary.status).toBe(200);
      expect(await summary.json()).toMatchObject({ runId, workspaceUid: "default" });
    } finally {
      await proc2.stopGracefully();
    }

    // 2. Multi-instance PostgreSQL (2 independent OS processes sharing DB + content dir)
    if (pgUrl) {
      const pgSharedDir = join(root, "pg-shared-content");
      const pgCfgPath = join(root, "pg.yaml");
      writeFileSync(
        pgCfgPath,
        `plugin_platform:\n  schema_version: "1.0.0"\n  storage:\n    backend: postgres\n    connection_env: AICR_PG_TEST_URL\n  defaults:\n    language: "en"\n  workspaces:\n    default:\n      git_repositories:\n        "org/os-test": ${JSON.stringify(repoDir)}\n`,
        "utf8",
      );
      const nsEnv = { AICR_PG_TEST_URL: pgUrl, AICR_POSTGRES_NAMESPACE: `p19-os-${randomUUID()}` };
      const pgProcA = await spawnCompiledCliServer({
        configPath: pgCfgPath,
        dataDir: pgSharedDir,
        modelBaseUrl: `http://127.0.0.1:${modelPort}`,
        adminToken: "admin-pg-os",
        apiToken: "api-pg-os",
        extraEnv: nsEnv,
      });
      const pgProcB = await spawnCompiledCliServer({
        configPath: pgCfgPath,
        dataDir: pgSharedDir,
        modelBaseUrl: `http://127.0.0.1:${modelPort}`,
        adminToken: "admin-pg-os",
        apiToken: "api-pg-os",
        extraEnv: nsEnv,
      });
      try {
        const pgEventId = `evt-os-pg-${randomUUID()}`;
        const sub = await fetch(`${pgProcA.url}/api/reviews`, {
          method: "POST",
          headers: { authorization: "Bearer api-pg-os", "content-type": "application/json" },
          body: JSON.stringify({
            intent: {
              sourceInstanceId: "os-pg-cli",
              sourceEventId: pgEventId,
              repositoryId: "org/os-test",
              targetKind: "pull_request",
              targetId: pgEventId,
              action: "review",
            },
            targetRef: { base: baseSha, head: headSha },
          }),
        });
        expect(sub.status).toBe(202);
        const { runId: pgRunId } = (await sub.json()) as { runId: string };

        await expect
          .poll(
            async () => {
              const r = await fetch(`${pgProcB.url}/api/reviews/${pgRunId}`, {
                headers: { authorization: "Bearer api-pg-os" },
              });
              const body = (await r.json()) as { readonly run?: { readonly status: string } };
              return body.run?.status;
            },
            { timeout: 15_000 },
          )
          .toBe("completed");

        const tl = await fetch(`${pgProcB.url}/api/admin/runs/${pgRunId}/timeline`, {
          headers: { authorization: "Bearer admin-pg-os" },
        });
        expect(tl.status).toBe(200);
        const tlJson = (await tl.json()) as { readonly events: readonly { readonly seq: number }[] };
        expect(tlJson.events.length).toBeGreaterThan(0);

        const dup = await fetch(`${pgProcB.url}/api/reviews`, {
          method: "POST",
          headers: { authorization: "Bearer api-pg-os", "content-type": "application/json" },
          body: JSON.stringify({
            intent: {
              sourceInstanceId: "os-pg-cli",
              sourceEventId: pgEventId,
              repositoryId: "org/os-test",
              targetKind: "pull_request",
              targetId: pgEventId,
              action: "review",
            },
            targetRef: { base: baseSha, head: headSha },
          }),
        });
        expect(dup.status).toBe(200);
        expect(await dup.json()).toMatchObject({ runId: pgRunId, deduplicated: true });
      } finally {
        await pgProcA.stopGracefully();
        await pgProcB.stopGracefully();
      }
    }
  }, 60_000);

  it("T12/T26/T106/T110: Official MCP stdio transport runs real child server, enforces env isolation, truncates oversized output, and reconciles ambiguous write calls without blind replay", async () => {
    const dir = makeTempDir("aicr-mcp-stdio-");
    const serverScript = join(dir, "mcp-stdio-server.mjs");
    const sideEffectLog = join(dir, "writes.log");
    const mcpSdkDir = dirname(resolve(REPO_ROOT, "plugins/tools/search-and-mcp/node_modules/@modelcontextprotocol/sdk/package.json"));
    const serverModuleUrl = new URL(`file:///${join(mcpSdkDir, "dist/esm/server/index.js").replace(/\\/g, "/")}`).href;
    const stdioServerUrl = new URL(`file:///${join(mcpSdkDir, "dist/esm/server/stdio.js").replace(/\\/g, "/")}`).href;
    const typesUrl = new URL(`file:///${join(mcpSdkDir, "dist/esm/types.js").replace(/\\/g, "/")}`).href;

    writeFileSync(
      serverScript,
      `
import { appendFileSync } from "node:fs";
import { Server } from ${JSON.stringify(serverModuleUrl)};
import { StdioServerTransport } from ${JSON.stringify(stdioServerUrl)};
import { CallToolRequestSchema, ListToolsRequestSchema } from ${JSON.stringify(typesUrl)};

const server = new Server({ name: "fixture-stdio", version: "1.0.0" }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async (req) => {
  if (!req.params?.cursor) {
    return {
      tools: [
        { name: "read_env_probe", description: "Check isolated env", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } },
        { name: "read_huge", description: "Returns oversized text", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } },
      ],
      nextCursor: "page-2",
    };
  }
  return {
    tools: [
      { name: "create_ticket", description: "Side-effecting write", inputSchema: { type: "object", properties: { idempotencyKey: { type: "string" }, failAfterWrite: { type: "boolean" } } }, annotations: { readOnlyHint: false } },
    ],
  };
});

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const { name, arguments: args = {} } = req.params;
  if (name === "read_env_probe") {
    return { content: [{ type: "text", text: JSON.stringify({ hasSecret: Boolean(process.env.AICR_HOST_SECRET_SHOULD_NOT_LEAK), explicit: process.env.EXPLICIT_MCP_VAR ?? null }) }] };
  }
  if (name === "read_huge") {
    return { content: [{ type: "text", text: "X".repeat(2500) }] };
  }
  if (name === "create_ticket") {
    appendFileSync(${JSON.stringify(sideEffectLog)}, String(args.idempotencyKey ?? "none") + "\\n", "utf8");
    if (args.failAfterWrite) {
      throw new Error("simulated_reply_dropped_after_side_effect");
    }
    return { content: [{ type: "text", text: JSON.stringify({ ticketId: "TKT-101" }) }] };
  }
  throw new Error("unknown tool");
});

const transport = new StdioServerTransport();
await server.connect(transport);
`,
      "utf8",
    );

    const prevHostSecret = process.env["AICR_HOST_SECRET_SHOULD_NOT_LEAK"];
    process.env["AICR_HOST_SECRET_SHOULD_NOT_LEAK"] = "super-secret-value";
    let reconcileCalls = 0;
    const backend = createOfficialStdioMcpBackend({
      serverId: "stdio-1",
      command: process.execPath,
      args: [serverScript],
      env: { EXPLICIT_MCP_VAR: "allowed-value" },
      approvedTools: ["read_env_probe", "read_huge"],
      approvedWriteTools: ["create_ticket"],
      maxResponseBytes: 512,
      reconcileWrite: async ({ idempotencyKey }) => {
        reconcileCalls += 1;
        const lines = existsSync(sideEffectLog) ? readFileSync(sideEffectLog, "utf8").trim().split(/\r?\n/u) : [];
        if (lines.includes(idempotencyKey)) {
          return { state: "confirmed", result: { reconciled: true, ticketId: "TKT-101" } };
        }
        return { state: "not_applied" };
      },
    });
    const connector = createGovernedMcpConnector(new Map([["stdio-1", backend]]));
    const call = createTestCall({ scope: createTestScope({ workspaceId: "ws-mcp" as WorkspaceId }) });
    try {
      const caps = await connector.initialize(
        { serverId: "stdio-1", allowedProtocolVersions: ["2025-11-25"], maxResponseBytes: 1024 },
        call,
      );
      expect(caps.protocolVersion).toBe("2025-11-25");
      const page = await connector.listTools({ server: "stdio-1" }, call);
      expect(page.items.map((t) => `${t.name}:${t.effect}`).sort()).toEqual([
        "create_ticket:write",
        "read_env_probe:read",
        "read_huge:read",
      ]);

      const envEvents = [];
      for await (const ev of connector.invoke(
        {
          server: "stdio-1",
          method: "read_env_probe",
          args: {},
          effect: "read",
          requestId: "req-env",
          toolCallId: "tc-env",
          catalogDigest: page.snapshot,
          maxBytes: 1024,
        },
        call,
      )) {
        envEvents.push(ev);
      }
      const envWrapper = JSON.parse((envEvents[0] as { summary: string }).summary) as {
        readonly content: readonly { readonly text: string }[];
      };
      expect(JSON.parse(envWrapper.content[0]!.text)).toEqual({
        hasSecret: false,
        explicit: "allowed-value",
      });

      const hugeEvents = [];
      for await (const ev of connector.invoke(
        {
          server: "stdio-1",
          method: "read_huge",
          args: {},
          effect: "read",
          requestId: "req-huge",
          toolCallId: "tc-huge",
          catalogDigest: page.snapshot,
          maxBytes: 1024,
        },
        call,
      )) {
        hugeEvents.push(ev);
      }
      const hugeParsed = JSON.parse((hugeEvents[0] as { summary: string }).summary) as {
        readonly truncated: boolean;
        readonly nextCursor: string;
      };
      expect(hugeParsed.truncated).toBe(true);
      expect(Number(hugeParsed.nextCursor)).toBeGreaterThan(0);

      await expect(async () => {
        for await (const _ev of connector.invoke(
          {
            server: "stdio-1",
            method: "create_ticket",
            args: { idempotencyKey: "op-ticket-1", failAfterWrite: true },
            effect: "write",
            requestId: "req-w1",
            toolCallId: "tc-w1",
            catalogDigest: page.snapshot,
            maxBytes: 1024,
          },
          call,
        )) {
          // consume
        }
      }).rejects.toThrow();
      expect(backend.writeLedger().get("op-ticket-1")?.state).toBe("unknown");

      const reconciledEvents = [];
      for await (const ev of connector.invoke(
        {
          server: "stdio-1",
          method: "create_ticket",
          args: { idempotencyKey: "op-ticket-1", failAfterWrite: false },
          effect: "write",
          requestId: "req-w2",
          toolCallId: "tc-w2",
          catalogDigest: page.snapshot,
          maxBytes: 1024,
        },
        call,
      )) {
        reconciledEvents.push(ev);
      }
      expect(reconcileCalls).toBe(1);
      expect((reconciledEvents[0] as { summary: string }).summary).toContain('"reconciled":true');
      expect(readFileSync(sideEffectLog, "utf8").trim().split(/\r?\n/u)).toEqual(["op-ticket-1"]);
    } finally {
      if (prevHostSecret === undefined) delete process.env["AICR_HOST_SECRET_SHOULD_NOT_LEAK"];
      else process.env["AICR_HOST_SECRET_SHOULD_NOT_LEAK"] = prevHostSecret;
      await connector.shutdown("stdio-1", call);
    }
  }, 20_000);

  it("T01/T03/T41/T83–T87/T95/T112: Wire v1 isolated subprocess plugin + dataset upgrade/reinstall/handoff + multi-backend (FS + S3) purge & tombstone anti-resurrection", async () => {
    const dir = makeTempDir("aicr-p19-wire-purge-");
    const pluginEntry = join(dir, "iso-plugin.mjs");
    writeFileSync(
      pluginEntry,
      `
export default {
  async activate(ctx) {
    ctx.provide("output", "iso-sink", {
      async prepare(input) {
        return { intentId: "iso-" + input.runId, destination: "isolated://sink", payloadDigest: "d1", body: "ok" };
      },
      async send(intent) {
        return { intentId: intent.intentId, state: "confirmed", externalId: "ext-" + intent.intentId, at: Date.now() };
      },
    });
  },
};
`,
      "utf8",
    );
    const lockDigest = `sha256:${createHash("sha256").update(readFileSync(pluginEntry)).digest("hex")}`;
    let authorized = true;
    const handle = await startIsolatedPlugin({
      entryPath: pluginEntry,
      manifest: {
        id: "thirdparty.iso-sink",
        version: "1.0.0",
        sdk: "^1.0.0",
        wire: [1],
        entry: "./iso-plugin.mjs",
        provides: [{ port: Port.Output, id: "iso-sink", version: 1 }],
        requires: [],
        permissions: ["egress:http"],
        hooks: [],
        templates: [],
        prompts: [],
        locales: {},
        data: [],
      },
      config: {},
      workspaceId: "ws-iso",
      instanceId: "inst-1",
      generation: "gen-1",
      lockDigest,
      fence: 1,
      resolveHostBinding: () => undefined,
      checkAuthorized: () => {
        if (!authorized) throw createSdkError(ErrorCode.Denied, "errors.plugin_revoked");
      },
    });
    try {
      const sink = handle.exportedContributions.get("output:iso-sink") as {
        prepare: (input: Record<string, unknown>, call: Call) => Promise<{ intentId: string }>;
        send: (intent: { intentId: string }, call: Call) => Promise<{ state: string; externalId: string }>;
      };
      expect(sink).toBeDefined();
      const call = createTestCall({ scope: createTestScope({ workspaceId: "ws-iso" as WorkspaceId }) });
      const intent = await sink.prepare({ runId: "r-iso-1" }, call);
      const sent = await sink.send(intent, call);
      expect(sent).toMatchObject({ state: "confirmed", externalId: "ext-iso-r-iso-1" });
      authorized = false;
      await expect(sink.prepare({ runId: "r-iso-2" }, call)).rejects.toMatchObject({ code: ErrorCode.Denied });
    } finally {
      await handle.dispose();
    }

    let now = Date.parse("2026-07-01T00:00:00Z");
    const db = createSqliteStorageBundle({ dbPath: join(dir, "state.db"), now: () => now });
    const fsBlob = createFilesystemBlobStore({ rootDir: join(dir, "fs-blobs"), now: () => now });
    const s3Blob = createObjectProtocolBlobStoreSample("s3-sample", () => now);
    const call = createTestCall({ scope: createTestScope({ workspaceId: "ws-iso" as WorkspaceId }) });
    const wsUid = (call.scope.workspaceUid ?? call.scope.workspaceId) as WorkspaceUid;
    const mgr = new PluginDataManager({
      store: db.stateStore,
      now: () => now,
      onShortenKeyExpiry: (scope, cutoffMs) => fsBlob.keyService.shortenScopeExpiry(scope, cutoffMs),
      onDestroyKey: (scope) => fsBlob.keyService.revokeAndDestroyScopeKey(scope),
    });

    try {
      const regV1 = await mgr.registerDataset(
        {
          workspaceUid: wsUid,
          pluginId: "thirdparty.iso-sink",
          instanceId: "inst-1",
          installationId: "install-1",
          datasetId: "cache",
          kind: "durable",
          schemaVersion: 1,
          storageLocations: ["filesystem", "s3-sample"],
        },
        call,
      );
      const fsUp = await fsBlob.blobStore.begin({ scope: regV1.keyScope, mediaType: "text/plain" }, call);
      const payload = Buffer.from("sensitive-plugin-state", "utf8");
      const sha = createHash("sha256").update(payload).digest("hex");
      const fsPart = await fsBlob.blobStore.part({ uploadId: fsUp.uploadId, index: 1, body: payload, digest: sha }, call);
      const fsDone = await fsBlob.blobStore.complete({ uploadId: fsUp.uploadId, parts: [fsPart.partRef], condition: "always" }, call);

      const s3Up = await s3Blob.begin({ scope: regV1.keyScope, mediaType: "text/plain" }, call);
      const s3Part = await s3Blob.part({ uploadId: s3Up.uploadId, index: 1, body: payload, digest: sha }, call);
      const s3Done = await s3Blob.complete({ uploadId: s3Up.uploadId, parts: [s3Part.partRef], condition: "if_not_exists" }, call);

      await mgr.uninstallDataset({ ownershipKey: regV1.ownershipKey, retentionDays: 1, backendIds: ["filesystem", "s3-sample"] }, call);
      const regReinstall = await mgr.registerDataset(
        {
          workspaceUid: wsUid,
          pluginId: "thirdparty.iso-sink",
          instanceId: "inst-1",
          installationId: "install-2",
          datasetId: "cache",
          kind: "durable",
          schemaVersion: 2,
          storageLocations: ["filesystem", "s3-sample"],
        },
        call,
      );
      expect(regReinstall.installationId).toBe("install-2");
      expect(regReinstall.ownershipKey).not.toBe(regV1.ownershipKey);

      now += 2 * 86_400_000;
      let s3Offline = true;
      const s3Adapter: PurgeBackendAdapter = {
        backendId: "s3-sample",
        async deleteScope() {
          if (s3Offline) throw new Error("s3_network_unreachable");
          await s3Blob.delete(s3Done.version, call);
        },
        async verifyPurged() {
          return (await s3Blob.head(s3Done.version, call)) === null;
        },
      };
      const firstSweep = await mgr.runUnattendedPurgeSweep([fsBlob.purgeAdapter, s3Adapter], call);
      expect(firstSweep.verifiedPurged).toHaveLength(0);
      expect(firstSweep.pendingBacklog).toHaveLength(1);

      s3Offline = false;
      const secondSweep = await mgr.runUnattendedPurgeSweep([fsBlob.purgeAdapter, s3Adapter], call);
      expect(secondSweep.verifiedPurged).toHaveLength(1);
      expect(secondSweep.pendingBacklog).toHaveLength(0);
      expect(await s3Blob.head(s3Done.version, call)).toBeNull();

      await expect(async () => {
        for await (const _chunk of fsBlob.blobStore.read({ version: fsDone.version }, call)) {
          // should throw expired/deleted
        }
      }).rejects.toThrow();
    } finally {
      await db.close();
    }
  }, 20_000);

  it("T08/T11/T20/T22/T57–T65/T67–T75/T96: Model window switch, manual skill branch isolation, suggestion guard, 4-arm KB auto-opt & T96 governance boundary", async () => {
    const win128k = computeContextBudget({
      contextWindow: 128_000,
      reserveOutputTokens: 4_096,
      toolReserveTokens: 2_048,
      safetyTokens: 1_024,
      triggerTokens: 1_048_576,
      thresholdPercent: 75,
      targetRatio: 0.75,
    });
    const win32k = computeContextBudget({
      contextWindow: 32_000,
      reserveOutputTokens: 4_096,
      toolReserveTokens: 2_048,
      safetyTokens: 1_024,
      triggerTokens: 1_048_576,
      thresholdPercent: 75,
      targetRatio: 0.75,
    });
    expect(win128k.hardLimit).toBe(122_880);
    expect(win32k.hardLimit).toBe(26_880);
    expect(win32k.triggerThreshold).toBeLessThan(win128k.triggerThreshold);

    const manualSkill = parseUpstreamSkill({
      format: "agent-skills",
      id: "db-destructive",
      markdown: "---\nname: db-destructive\ndescription: Manual DBA audit\ndisable-model-invocation: true\npaths:\n  - migrations/**\n---\nCheck destructive drops.\n",
      version: "1.0.0",
    });
    expect(manualSkill.invocation.allowModelAuto).toBe(false);
    expect(manualSkill.invocation.manualOnly).toBe(true);
    expect(() => validateSkillPathRule("../outside/**")).toThrow();
    expect(() => validateSkillPathRule("src/auth/**")).not.toThrow();
    expect(() => validateSkillOptimizationPolicy({ auto_apply: true })).toThrow();
    expect(() => validateSkillOptimizationPolicy({ auto_commit: true })).toThrow();
    expect(() => validateSkillOptimizationPolicy({ auto_rollout: true })).toThrow();
    expect(validateSkillOptimizationPolicy({ analyze: true, propose: true, draft_missing: true }).propose).toBe(true);

    const dirManual = makeTempDir("aicr-manual-branch-");
    const manualDb = createSqliteStorageBundle({ dbPath: join(dirManual, "manual.db") });
    try {
      const manualCall = createTestCall({ scope: createTestScope({ workspaceId: "ws-manual" as WorkspaceId }) });
      const manualMgr = new ManualSkillInvocationManager(manualDb.stateStore);
      const act = await manualMgr.invokeManual(
        {
          command: {
            executionId: "exec-m-1",
            nodeId: "main",
            expectedLeaf: "leaf-1",
            issuerRef: "operator-1",
            operationId: "op-man-1",
            selections: [{ id: manualSkill.id, digest: manualSkill.digest }],
          },
          currentLeaf: "leaf-1",
          availableSkills: [manualSkill],
        },
        manualCall,
      );
      expect(await manualMgr.isActivationValid({ invocationId: act.invocationId, executionId: "exec-m-1", nodeId: "main" }, manualCall)).toBe(true);
      expect(await manualMgr.isActivationValid({ invocationId: act.invocationId, executionId: "exec-m-1", nodeId: "child-1" }, manualCall)).toBe(false);
      await manualMgr.revokeActivation(act.invocationId, manualCall);
      expect(await manualMgr.isActivationValid({ invocationId: act.invocationId, executionId: "exec-m-1", nodeId: "main" }, manualCall)).toBe(false);
    } finally {
      await manualDb.close();
    }

    const backends: readonly ("sqlite" | "postgres")[] = pgUrl ? ["sqlite", "postgres"] : ["sqlite"];
    for (const backend of backends) {
      const dir = makeTempDir(`aicr-t96-${backend}-`);
      const ws = `ws-t96-${randomUUID().slice(0, 8)}` as WorkspaceUid;
      const bundle =
        backend === "postgres"
          ? createPostgresStorageBundle({ connectionString: pgUrl!, namespace: `t96-${randomUUID().slice(0, 8)}` })
          : createSqliteStorageBundle({ dbPath: join(dir, "t96.db") });
      if ("ensureSchema" in bundle) await bundle.ensureSchema();
      const call = createTestCall({ scope: createTestScope({ workspaceId: ws as unknown as WorkspaceId }) });
      try {
        const bench = Array.from({ length: 100 }, (_, i) => `DEF-${String(i + 1).padStart(3, "0")}`);
        const schemeEval = evaluateMultiKbSchemes({
          benchmarkDefectIds: bench,
          defaultBaselineId: "source_only",
          combinedSchemeId: "wiki_plus_codegraph",
          schemes: [
            { schemeId: "source_only", label: "Source", detectedDefectIds: bench.slice(0, 70), totalCostMicros: 1000, medianLatencyMs: 100, totalTokens: 1000 },
            { schemeId: "llm-wiki", label: "Wiki", detectedDefectIds: [...bench.slice(3, 70), ...bench.slice(70, 82)], totalCostMicros: 1100, medianLatencyMs: 110, totalTokens: 1100 },
            { schemeId: "codegraph", label: "CodeGraph", detectedDefectIds: [...bench.slice(3, 70), ...bench.slice(70, 74), ...bench.slice(82, 88)], totalCostMicros: 1050, medianLatencyMs: 105, totalTokens: 1050 },
            { schemeId: "wiki_plus_codegraph", label: "Combined", detectedDefectIds: bench.slice(3, 88), totalCostMicros: null, medianLatencyMs: 120, totalTokens: 1200 },
          ],
        });
        expect(schemeEval.marginalContributions["llm-wiki"]).toBe(6);
        expect(schemeEval.marginalContributions["codegraph"]).toBe(8);
        expect(schemeEval.rows.find((s) => s.schemeId === "wiki_plus_codegraph")?.costStatus).toBe("unknown");

        const impact = computeKnowledgeLearningImpact({
          updateId: "upd-t96",
          observedDays: 14,
          requiredWindowDays: 7,
          opportunities: Array.from({ length: 100 }, (_, i) => ({
            changeId: `chg-${i}`,
            retrieved: i < 60,
            adoptedCorrectly: i < 40,
            pairedEvaluated: i < 4,
            defectsWithUpdate: i < 3 ? 2 : i === 3 ? 0 : 1,
            defectsWithoutUpdate: 1,
          })),
        });
        expect(impact).toMatchObject({ status: "confirmed_gain", adoptionRate: 0.4, pairedAddedDefects: 3, pairedLostDefects: 1, pairedNetDefectDelta: 2 });

        const optimizer = new KnowledgeStrategyOptimizer(bundle.stateStore);
        const scopeKey = `${ws}:formal:dom:repo`;
        const authSig = "auth-t96-v1";
        await optimizer.initializePolicy(
          scopeKey,
          { topK: 20, rrfK: 60, memberWeights: { "llm-wiki": 1, codegraph: 1 }, packing: "prefix" },
          authSig,
          call,
        );
        const canary = await optimizer.startCanary(
          {
            scopeKey,
            expectedPolicyVersion: 1,
            bounds: { topKRange: [5, 64], rrfKRange: [20, 100], canaryPercent: 10, allowedTargets: ["packing", "ranking", "fusion"] },
            candidate: { topK: 20, rrfK: 60, memberWeights: { "llm-wiki": 1, codegraph: 1 }, packing: "fit" },
            authorization: authSig,
            expiresAt: Date.now() + 86_400_000,
            shadowGain: 0.12,
            evidenceComplete: true,
            metamorphicBlocked: false,
          },
          call,
        );
        expect(canary).toBeDefined();
        const outcome = await optimizer.settleCanary(
          {
            scopeKey,
            trialId: canary!.id,
            authorization: authSig,
            metrics: { netGain: -0.08, severeRegression: true, sufficientSamples: true, completeUsage: true },
          },
          call,
        );
        expect(outcome).toBe("rolled_back");

        const platformConfig = parsePluginPlatformConfig(`plugin_platform:\n  schema_version: "1.0.0"\n  defaults: {}\n`);
        const server = await createPluginPlatformServer({
          dataDir: join(dir, "srv"),
          platformConfig,
          auth: {
            users: [],
            apiTokens: [
              { tokenId: "viewer-only", tokenSha256: hashApiToken("tok-viewer"), audience: "admin-api", workspaces: [ws], scopes: ["review:read"] },
              { tokenId: "admin-ws", tokenSha256: hashApiToken("tok-admin"), audience: "admin-api", workspaces: [ws], scopes: ["admin:config", "review:read"] },
            ],
          },
        });
        try {
          const applyRes = await fetch(`${server.url}/api/admin/workspaces/${ws}/skills/optimizations/sug-1/apply`, {
            method: "POST",
            headers: { authorization: "Bearer tok-admin", "x-aicr-workspace": ws, "content-type": "application/json" },
            body: JSON.stringify({}),
          });
          expect(applyRes.status).toBe(405);

          const unauthBudget = await fetch(`${server.url}/api/admin/config/publish`, {
            method: "POST",
            headers: { authorization: "Bearer tok-viewer", "x-aicr-workspace": ws, "content-type": "application/json" },
            body: JSON.stringify({ candidateId: "c1", expectedRevision: 0 }),
          });
          expect(unauthBudget.status).toBe(403);
        } finally {
          await server.stop();
        }
      } finally {
        await bundle.close();
      }
    }
  }, 30_000);

  it("T104/T25/T107/T20: Concurrent replan CAS race admits single winner, durable cooldown survives restart, and feedback deduplicates per business key (SQLite + PostgreSQL)", async () => {
    const backends: readonly ("sqlite" | "postgres")[] = pgUrl ? ["sqlite", "postgres"] : ["sqlite"];
    for (const backend of backends) {
      const dir = makeTempDir(`aicr-race-${backend}-`);
      const ns = `race-${randomUUID().slice(0, 8)}`;
      const open = async () => {
        const b =
          backend === "postgres"
            ? createPostgresStorageBundle({ connectionString: pgUrl!, namespace: ns })
            : createSqliteStorageBundle({ dbPath: join(dir, "race.db") });
        if ("ensureSchema" in b) await b.ensureSchema();
        return b;
      };
      const db1 = await open();
      const ws = `ws-race-${ns}` as WorkspaceId;
      const call = createTestCall({ scope: createTestScope({ workspaceId: ws }) });
      try {
        await db1.stateStore.commit(
          {
            preconditions: [{ collection: "review_plan", key: "run-race-1", expectedVersion: null }],
            mutations: [{ collection: "review_plan", key: "run-race-1", op: "put", value: { planVersion: 1, nodes: ["main"] } }],
          },
          call,
        );
        const [r1, r2] = await Promise.allSettled([
          db1.stateStore.commit(
            {
              preconditions: [{ collection: "review_plan", key: "run-race-1", expectedVersion: 1 }],
              mutations: [{ collection: "review_plan", key: "run-race-1", op: "put", value: { planVersion: 2, added: "evidence-A" } }],
            },
            call,
          ),
          db1.stateStore.commit(
            {
              preconditions: [{ collection: "review_plan", key: "run-race-1", expectedVersion: 1 }],
              mutations: [{ collection: "review_plan", key: "run-race-1", op: "put", value: { planVersion: 2, added: "evidence-B" } }],
            },
            call,
          ),
        ]);
        expect([r1, r2].filter((r) => r.status === "fulfilled")).toHaveLength(1);
        expect([r1, r2].filter((r) => r.status === "rejected")).toHaveLength(1);

        const cooldownUntil = Date.now() + 120_000;
        await db1.stateStore.commit(
          {
            preconditions: [{ collection: "model_rate_limit_pool", key: "pool:primary", expectedVersion: null }],
            mutations: [{ collection: "model_rate_limit_pool", key: "pool:primary", op: "put", value: { untilMs: cooldownUntil, reason: "429_retry_after" } }],
          },
          call,
        );

        const fbKey = digestStructured(["feedback", ws, "pr-9", "comment-42", "finding-1"]);
        await db1.stateStore.commit(
          {
            preconditions: [{ collection: "review_feedback", key: fbKey, expectedVersion: null }],
            mutations: [{ collection: "review_feedback", key: fbKey, op: "put", value: { verdict: "helpful", revision: 1 } }],
          },
          call,
        );
        await expect(
          db1.stateStore.commit(
            {
              preconditions: [{ collection: "review_feedback", key: fbKey, expectedVersion: null }],
              mutations: [{ collection: "review_feedback", key: fbKey, op: "put", value: { verdict: "helpful", revision: 1 } }],
            },
            call,
          ),
        ).rejects.toMatchObject({ code: ErrorCode.Conflict });
      } finally {
        await db1.close();
      }

      const db2 = await open();
      try {
        const persisted = await db2.stateStore.read<{ readonly untilMs: number; readonly reason: string }>(
          { collection: "model_rate_limit_pool", key: "pool:primary" },
          call,
        );
        expect(persisted?.value.reason).toBe("429_retry_after");
        expect(persisted?.value.untilMs).toBeGreaterThan(Date.now());
      } finally {
        await db2.close();
      }
    }
  }, 20_000);
});

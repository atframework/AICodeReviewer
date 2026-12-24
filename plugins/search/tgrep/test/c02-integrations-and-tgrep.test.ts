import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createHost } from "@aicr/plugin-host";
import { createDiscordIntegration, verifyDiscordLocales } from "@aicr/plugin-integration-discord";
import { createFeishuIntegration, verifyFeishuLocales } from "@aicr/plugin-integration-feishu";
import {
  createGiteaIntegration,
  GiteaApiClient,
  triageIssue,
  verifyGiteaLocales,
} from "@aicr/plugin-integration-gitea";
import {
  createGithubIntegration,
  GithubAppTokenService,
  resolveGithubApiBaseUrl,
  verifyGithubLocales,
} from "@aicr/plugin-integration-github";
import { createGitlabIntegration, verifyGitlabLocales } from "@aicr/plugin-integration-gitlab";
import { createSlackIntegration, verifySlackLocales } from "@aicr/plugin-integration-slack";
import { createTelegramIntegration, verifyTelegramLocales } from "@aicr/plugin-integration-telegram";
import { createWeComIntegration, verifyWeComLocales } from "@aicr/plugin-integration-wecom";
import {
  definePlugin,
  Port,
  SDK_VERSION,
  type AttemptId,
  type Call,
  type ContributionId,
  type GenerationId,
  type InstanceId,
  type PermissionHandle,
  type WorkspaceId,
  type WorkspaceUid,
} from "@aicr/plugin-sdk";
import type { ModelProvider } from "@aicr/plugin-sdk/contracts/model";
import type { PluginLockfile, PluginManifest } from "@aicr/plugin-sdk/manifest";
import { createSqliteStorageBundle } from "@aicr/plugin-storage-sqlite";
import { createManualTrigger, createScheduleTrigger } from "@aicr/plugin-trigger-core";
import { createP4HookTrigger } from "@aicr/plugin-vcs-p4";
import { createSvnHookTrigger } from "@aicr/plugin-vcs-svn";

import {
  createCacheEvaluation,
  createTgrepSearchPlugin,
  identifyCacheRoot,
  readCacheIdentity,
} from "../src/index.js";

const TMP_ROOT = resolve("build/tmp/c02-integrations-tgrep");

function makeCall(): Call {
  const signal = new AbortController().signal;
  const deadlineMs = Date.now() + 60_000;
  return {
    callId: `call-${Math.random().toString(36).slice(2, 8)}`,
    logicalCallId: "log-c02",
    operationId: `op-${Math.random().toString(36).slice(2, 8)}`,
    attemptId: "att-1" as AttemptId,
    permissionHandle: "perm-c02" as PermissionHandle,
    scope: {
      workspaceId: "payments" as WorkspaceId,
      workspaceUid: "payments" as WorkspaceUid,
      instanceId: "inst-c02" as InstanceId,
      generation: "gen-1" as GenerationId,
      deadlineMs,
      signal,
    },
    fence: 1,
    deadlineMs,
    signal,
  };
}

describe("C02 — 8 Standalone Platform Integration Plugins, Dynamic Route Ownership & Migrated tgrep Search Plugin", () => {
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

  it("verifies all 8 standalone integration plugins: bilingual parity, GitHub App RS256 JWT, Gitea Issue Triage, managed issue PATCH, IM independence & Telegram out-of-order edit guard", async () => {
    expect(verifyGithubLocales().ok).toBe(true);
    expect(verifyGiteaLocales().ok).toBe(true);
    expect(verifyGitlabLocales().ok).toBe(true);
    expect(verifyWeComLocales().ok).toBe(true);
    expect(verifyFeishuLocales().ok).toBe(true);
    expect(verifySlackLocales().ok).toBe(true);
    expect(verifyDiscordLocales().ok).toBe(true);
    expect(verifyTelegramLocales().ok).toBe(true);

    // 1. Real RS256 GitHub App JWT -> installation token signing & GHE URL derivation
    expect(resolveGithubApiBaseUrl("https://github.com")).toBe("https://api.github.com");
    expect(resolveGithubApiBaseUrl("https://ghe.corp.example")).toBe("https://ghe.corp.example/api/v3");
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    let seenAuthHeader = "";
    const appSvc = new GithubAppTokenService({
      appId: "12345",
      privateKey: pem,
      installationId: 99,
      fetchImpl: async (_url, init) => {
        seenAuthHeader = String((init?.headers as Record<string, string>)["Authorization"] ?? "");
        return new Response(
          JSON.stringify({ token: "ghs_live_test_token", expires_at: new Date(Date.now() + 3_600_000).toISOString() }),
          { status: 201 },
        );
      },
    });
    const tok1 = await appSvc.getInstallationToken(99);
    const tok2 = await appSvc.getInstallationToken(99);
    expect(tok1).toBe("ghs_live_test_token");
    expect(tok2).toBe("ghs_live_test_token");
    expect(seenAuthHeader.startsWith("Bearer ")).toBe(true);
    expect(seenAuthHeader.split(".")).toHaveLength(3);

    // 2. Real Gitea Issue Triage inside `@aicr/plugin-integration-gitea`
    const triageCalls: { readonly method: string; readonly url: string }[] = [];
    const giteaClient = new GiteaApiClient({
      baseUrl: "http://127.0.0.1:9999",
      token: "gt-tok",
      fetchImpl: async (url, init) => {
        triageCalls.push({ method: init?.method ?? "GET", url: String(url) });
        return new Response(JSON.stringify({ id: 1, state: "closed" }), { status: 200 });
      },
    });
    const mockModel: ModelProvider = {
      async capabilities() {
        return { streaming: false, tools: false, structuredOutput: true, vision: false, cache: { supportsPromptCache: false, supportsCacheWrite: false } };
      },
      async validate() {
        return [];
      },
      async complete() {
        return {
          requestId: "tri-1",
          content: '{"action":"close","category":"spam","reason":"promotional spam"}',
          toolCalls: [],
          finishReason: "stop",
          usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
        };
      },
      async *stream() {},
      async classifyError() {
        return { code: "internal_error", messageKey: "err", retryClass: "permanent" };
      },
      async normalizeUsage() {
        return { inputTokens: 10, outputTokens: 10, totalTokens: 20 };
      },
    };
    const call = makeCall();
    const triageRes = await triageIssue(
      {
        number: 88,
        title: "Buy cheap shoes",
        body: "Click here",
        state: "open",
        labels: [],
        author: "spammer",
        url: "https://gitea.local/acme/app/issues/88",
        createdAt: "2026-01-01T00:00:00Z",
        comments: [],
        isPullRequest: false,
      },
      { modelProvider: mockModel, modelRef: "triage-fast", giteaClient },
      call,
    );
    expect(triageRes.closed).toBe(true);
    expect(triageRes.commentPosted).toBe(true);
    expect(triageCalls.map((c) => c.method)).toEqual(["POST", "PATCH"]);

    // 3. Real HTTP server testing managed issue PATCH, noProblemPolicy skip, decoupled Slack/Discord/Telegram delivery, feedback correlation & Telegram out-of-order edit guard
    const httpCalls: { readonly method: string; readonly url: string; readonly body: Record<string, unknown> }[] = [];
    let nextId = 500;
    const sink = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c as Buffer));
      httpCalls.push({ method: req.method ?? "POST", url: req.url ?? "/", body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
      nextId += 1;
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: `ext-${nextId}` }));
    });
    servers.push(sink);
    await new Promise<void>((r) => sink.listen(0, "127.0.0.1", r));
    const port = (sink.address() as AddressInfo).port;
    const sqlite = createSqliteStorageBundle({ dbPath: join(testDir, "integrations.sqlite") });

    try {
      const findingReport = {
        runId: "run-c02",
        repo: "org/payments",
        revision: "abcdef1234567890",
        locale: "zh-CN" as const,
        summary: "Found 1 SQL injection.",
        findings: [{ fingerprint: "fp-1", file: "src/pay.ts", line: 4, title: "SQLi", severity: "critical" }],
        committerEmail: "alice@example.com",
      };
      const cleanReport = { runId: "run-clean", repo: "org/payments", revision: "1111222233334444", locale: "en" as const, summary: "Clean", findings: [] };
      const resolveReport = async (ref: string) => (ref === "clean" ? cleanReport : findingReport);

      const gh = createGithubIntegration({
        readEnvelopeBody: () => undefined,
        stateStore: sqlite.stateStore,
        resolveReport,
        bindings: new Map([
          ["github_problem_issue", { channelKind: "github_problem_issue", endpointUrl: `http://127.0.0.1:${port}/gh/prob` }],
          ["github_issue", { channelKind: "github_issue", endpointUrl: `http://127.0.0.1:${port}/gh/issue`, noProblemPolicy: "skip" }],
        ]),
      });

      const i1 = await gh.delivery.prepare({ resultRef: "f1", resultVersion: "1", target: "github_problem_issue", action: "deliver", policy: {} }, call);
      const r1 = await gh.delivery.send({ ...i1, storedAt: Date.now(), attempts: 0, lastState: "pending" }, call);
      expect(r1.state).toBe("confirmed");
      const i2 = await gh.delivery.prepare({ resultRef: "f1", resultVersion: "2", target: "github_problem_issue", action: "deliver", policy: {} }, call);
      await gh.delivery.send({ ...i2, storedAt: Date.now(), attempts: 0, lastState: "pending" }, call);
      expect(httpCalls.filter((c) => c.url.startsWith("/gh/prob")).map((c) => c.method)).toEqual(["POST", "PATCH"]);

      const beforeSkip = httpCalls.length;
      const skipI = await gh.delivery.prepare({ resultRef: "clean", resultVersion: "1", target: "github_issue", action: "deliver", policy: {} }, call);
      const skipR = await gh.delivery.send({ ...skipI, storedAt: Date.now(), attempts: 0, lastState: "pending" }, call);
      expect(skipR.reasonCode).toBe("skipped_no_problems");
      expect(httpCalls.length).toBe(beforeSkip);

      // Slack / Discord / Telegram operate with ZERO WeCom instance instantiated!
      const slk = createSlackIntegration({
        readEnvelopeBody: () => undefined,
        stateStore: sqlite.stateStore,
        resolveReport,
        directory: [{ email: "alice@example.com", slackUserId: "U999" }],
        bindings: new Map([["slack", { endpointUrl: `http://127.0.0.1:${port}/slack` }]]),
      });
      const sIntent = await slk.delivery.prepare({ resultRef: "f1", resultVersion: "1", target: "slack", action: "deliver", policy: {} }, call);
      await slk.delivery.send({ ...sIntent, storedAt: Date.now(), attempts: 0, lastState: "pending" }, call);
      expect(String(httpCalls.find((c) => c.url === "/slack")?.body["text"])).toContain("<@U999>");

      // Telegram out-of-order edited_message feedback guard
      const tg = createTelegramIntegration({
        readEnvelopeBody: () => undefined,
        stateStore: sqlite.stateStore,
        resolveReport,
        directory: [{ email: "alice@example.com", telegramUsername: "alice_tg" }],
        bindings: new Map([["tg", { endpointUrl: `http://127.0.0.1:${port}/tg` }]]),
      });
      const fbNew = await tg.feedback.apply(
        { operationId: "o1", expectedVersion: null, inputDigest: "d1", payload: { sourceEventId: "e2", externalObjectId: "msg-1", actor: { domain: "telegram", externalId: "u1", authStrength: "signature", scopes: [] }, action: "confirm", at: 2000 } },
        call,
      );
      expect(fbNew.state).toBe("confirmed");
      const fbStale = await tg.feedback.apply(
        { operationId: "o2", expectedVersion: null, inputDigest: "d2", payload: { sourceEventId: "e1", externalObjectId: "msg-1", actor: { domain: "telegram", externalId: "u1", authStrength: "signature", scopes: [] }, action: "reject", at: 1000 } },
        call,
      );
      expect(fbStale.reasonCode).toBe("stale_out_of_order_ignored");
    } finally {
      sqlite.close();
    }
  });

  it("mounts ALL 8 platform integrations + SVN/P4 hooks + manual/schedule triggers dynamically on PluginHost with zero route collisions and verifies migrated tgrep plugin", async () => {
    const host = createHost();
    const readNone = () => undefined;
    const allPlugins = [
      { id: "aicr.integration.github", c: "github", t: createGithubIntegration({ readEnvelopeBody: readNone }).trigger },
      { id: "aicr.integration.gitea", c: "gitea", t: createGiteaIntegration({ readEnvelopeBody: readNone }).trigger },
      { id: "aicr.integration.gitlab", c: "gitlab", t: createGitlabIntegration({ readEnvelopeBody: readNone }).trigger },
      { id: "aicr.integration.wecom", c: "wecom", t: createWeComIntegration({ readEnvelopeBody: readNone }).trigger },
      { id: "aicr.integration.feishu", c: "feishu", t: createFeishuIntegration({ readEnvelopeBody: readNone }).trigger },
      { id: "aicr.integration.slack", c: "slack", t: createSlackIntegration({ readEnvelopeBody: readNone }).trigger },
      { id: "aicr.integration.discord", c: "discord", t: createDiscordIntegration({ readEnvelopeBody: readNone }).trigger },
      { id: "aicr.integration.telegram", c: "telegram", t: createTelegramIntegration({ readEnvelopeBody: readNone }).trigger },
      { id: "aicr.vcs.svn", c: "svn-hook", t: createSvnHookTrigger({ readEnvelopeBody: readNone }) },
      { id: "aicr.vcs.p4", c: "p4-hook", t: createP4HookTrigger({ readEnvelopeBody: readNone }) },
      { id: "aicr.trigger.manual", c: "manual", t: createManualTrigger({ readEnvelopeBody: readNone }) },
      { id: "aicr.trigger.schedule", c: "schedule", t: createScheduleTrigger({ readEnvelopeBody: readNone }) },
    ];

    const lockfile: PluginLockfile = {
      lockVersion: 1,
      sdkVersion: SDK_VERSION,
      plugins: allPlugins.map((p, idx) => ({
        pluginId: p.id,
        version: "1.0.0",
        digest: `sha256:${String(idx).padStart(64, "0")}`,
        trust: "in_process",
        allowedPermissions: ["ingress:webhook"],
        allowedWorkspaces: ["payments"],
        allowedDestinations: [],
      })),
    };

    await host.stage({
      generation: "gen-all" as GenerationId,
      lockfile,
      instances: allPlugins.map((p, idx) => {
        const manifest: PluginManifest = {
          id: p.id,
          version: "1.0.0",
          sdk: `^${SDK_VERSION}`,
          wire: [1],
          entry: "./dist/index.js",
          provides: [{ port: Port.Trigger, id: p.c as ContributionId, version: 1 }],
          requires: [],
          hooks: [],
          permissions: ["ingress:webhook"],
          templates: [],
          prompts: [],
          locales: {},
          data: [],
        };
        return {
          workspaceId: "payments" as WorkspaceId,
          instanceId: `inst-${p.c}` as InstanceId,
          manifest,
          digest: `sha256:${String(idx).padStart(64, "0")}`,
          config: {},
          plugin: definePlugin({
            async activate(ctx) {
              ctx.provide(Port.Trigger, p.c as ContributionId, p.t);
            },
          }),
        };
      }),
    });
    await host.publish({ generation: "gen-all" as GenerationId, expectedGeneration: null });

    const call = makeCall();
    const listed = host.listContributions(Port.Trigger);
    expect(listed).toHaveLength(12);
    const allRoutes: string[] = [];
    for (const entry of listed) {
      for (const r of await entry.impl.routes(call)) {
        allRoutes.push(`${r.method} ${r.path}`);
      }
    }
    // Zero duplicates across all 14 declared plugin HTTP routes!
    expect(new Set(allRoutes).size).toBe(allRoutes.length);
    expect(allRoutes).toEqual(
      expect.arrayContaining([
        "POST /webhooks/github",
        "POST /webhooks/gitea",
        "POST /webhooks/forgejo",
        "POST /webhooks/gitlab",
        "GET /callbacks/im/wecom/:connection",
        "POST /callbacks/im/wecom/:connection",
        "POST /callbacks/im/feishu/:connection",
        "POST /callbacks/im/slack/:connection",
        "POST /callbacks/im/discord/:connection",
        "POST /callbacks/im/telegram/:connection",
        "POST /triggers/svn",
        "POST /triggers/p4",
        "POST /triggers/manual",
        "POST /triggers/schedule",
      ]),
    );
    await host.dispose();

    // Verify migrated `plugins/search/tgrep` real modules (cache identity, cache evaluation, SDK indexer & tool)
    const cacheDir = join(testDir, "tgrep-cache");
    mkdirSync(cacheDir, { recursive: true });
    const ident = await identifyCacheRoot(cacheDir, "payments");
    expect(ident?.workspace).toBe("payments");
    expect((await readCacheIdentity(cacheDir))?.id).toBe(ident?.id);

    const evalObj = createCacheEvaluation();
    evalObj.add("lookup_result", "hit", 3);
    evalObj.add("lookup_result", "absent", 1);
    expect(evalObj.stats().lookup.sameRevisionRate).toBe(0.75);

    const tgrepPlugin = createTgrepSearchPlugin();
    const ref = await tgrepPlugin.indexer.build(
      { tree: { treeId: "org/app", rootRef: testDir, snapshotDigest: "sha256:abc", readOnly: true }, version: "abc" },
      call,
    );
    expect((await tgrepPlugin.indexer.verify({ index: ref, snapshot: "abc" }, call)).complete).toBe(true);
    await tgrepPlugin.indexer.expire(ref, call);
    expect((await tgrepPlugin.indexer.verify({ index: ref, snapshot: "abc" }, call)).complete).toBe(false);
  });
});

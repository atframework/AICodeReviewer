import { createHmac } from "node:crypto";
import { execFileSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { createOpenAiCompatibleProvider } from "@aicr/plugin-model-openai-compatible";
import providerPlugin, { createModelProviderForKind } from "@aicr/plugin-model-providers";
import { hashPassword } from "@aicr/plugin-auth-local";
import { createCodeGraphPlugin } from "@aicr/plugin-knowledge-codegraph";
import { Port, type AttemptId, type Call, type ContributionId, type GenerationId, type InstanceId, type PermissionHandle, type WorkspaceId, type WorkspaceUid } from "@aicr/plugin-sdk";
import { TestHost } from "@aicr/plugin-sdk/testing";
import type { ModelFrame, ModelRequest } from "@aicr/plugin-sdk/contracts/model";
import { BuiltinTool } from "@aicr/plugin-sdk/contracts/tool";
import { parsePluginPlatformConfig } from "@aicr/runtime";

import { createPluginPlatformServer } from "../src/bootstrap/platform-bootstrap.js";

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

function makeCall(): Call {
  const signal = new AbortController().signal;
  const deadlineMs = Date.now() + 30_000;
  return {
    callId: "c-p18",
    logicalCallId: "lc-p18",
    operationId: "op-p18",
    attemptId: "att-1" as AttemptId,
    permissionHandle: "perm-1" as PermissionHandle,
    scope: {
      workspaceId: "ws-p18" as WorkspaceId,
      workspaceUid: "ws-p18" as WorkspaceUid,
      instanceId: "inst-p18" as InstanceId,
      generation: "gen-1" as GenerationId,
      deadlineMs,
      signal,
    },
    fence: 1,
    deadlineMs,
    signal,
  };
}

async function collectFrames(stream: AsyncIterable<ModelFrame>): Promise<ModelFrame[]> {
  const out: ModelFrame[] = [];
  for await (const frame of stream) out.push(frame);
  return out;
}

function makeSseResponse(chunks: readonly string[]): Response {
  const enc = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(enc.encode(chunk));
      controller.close();
    },
  });
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8" },
  });
}

function createTempGitRepo(): { readonly dir: string; readonly baseSha: string; readonly headSha: string; readonly head2Sha: string } {
  const dir = mkdtempSync(join(tmpdir(), "aicr-p18-git-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const git = (args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
  git(["init", "-b", "main"]);
  git(["config", "user.email", "p18@example.com"]);
  git(["config", "user.name", "P18 Bot"]);
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src/auth.ts"), "export function verify(token: string): boolean {\n  return token.length > 0;\n}\n");
  git(["add", "."]);
  git(["commit", "-m", "base"]);
  const baseSha = git(["rev-parse", "HEAD"]);

  writeFileSync(join(dir, "src/auth.ts"), "export function verify(token: string): boolean {\n  return token === 'hardcoded';\n}\n");
  git(["add", "."]);
  git(["commit", "-m", "head1"]);
  const headSha = git(["rev-parse", "HEAD"]);

  writeFileSync(join(dir, "src/auth.ts"), "export function verify(token: string): boolean {\n  return token.length > 8;\n}\n");
  git(["add", "."]);
  git(["commit", "-m", "head2"]);
  const head2Sha = git(["rev-parse", "HEAD"]);

  return { dir, baseSha, headSha, head2Sha };
}

async function startHttpServer(
  handler: (req: { method: string; url: string; headers: Record<string, string | string[] | undefined>; body: string }) => { status: number; body: unknown },
): Promise<{ readonly url: string; readonly requests: { method: string; url: string; body: string }[] }> {
  const requests: { method: string; url: string; body: string }[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const method = req.method ?? "GET";
      const url = req.url ?? "/";
      requests.push({ method, url, body });
      const reply = handler({ method, url, headers: req.headers, body });
      res.writeHead(reply.status, { "content-type": "application/json" });
      res.end(JSON.stringify(reply.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const port = (server.address() as AddressInfo).port;
  return { url: `http://127.0.0.1:${port}`, requests };
}

describe("P18: SSE streaming, 8 model providers, dynamic IM/VCS triggers, managed problem issues & CodeGraph GC", () => {
  it("mounts one declared contribution per protocol and keeps same-kind accounts distinct", async () => {
    const manifest: unknown = JSON.parse(readFileSync("plugins/model/providers/aicr.plugin.json", "utf8"));
    const host = new TestHost();
    const sent: string[] = [];
    const endpoint = (bindingRef: string) => ({
      kind: "openai_compatible" as const, bindingRef,
      fetchImpl: async (_url: unknown, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as { model: string };
        expect(body.model).toBe("wire-model");
        expect(body).not.toHaveProperty("bindingRef");
        sent.push(bindingRef);
        return Response.json({ id: "response", choices: [{ message: { content: bindingRef }, finish_reason: "stop" }] });
      },
    });
    const mount = (aliases: string[]) => host.mount({
      manifest, plugin: providerPlugin, config: { providers: aliases.map(endpoint) },
    });
    await expect(mount(["a", "a"])).rejects.toThrow("unique_provider_binding_required");
    await expect(mount(["", "b"])).rejects.toThrow("unique_provider_binding_required");
    const mounted = await mount(["a", "b"]);
    const provider = host.resolve(Port.ModelProvider, "openai-compatible" as ContributionId);
    const request: ModelRequest = {
      modelRef: "wire-model", purpose: "review", messages: [{ role: "user", content: "Review" }], limits: { currency: "USD" },
    };
    await expect(provider.complete(request, makeCall())).rejects.toThrow("review_model_binding_denied");
    await expect(provider.validate({ ...request, bindingRef: "unknown" }, makeCall())).rejects.toThrow("review_model_binding_denied");
    expect(await provider.complete({ ...request, bindingRef: "b" }, makeCall())).toMatchObject({ content: "b" });
    await collectFrames(provider.stream({ ...request, bindingRef: "a" }, makeCall()));
    expect(sent).toEqual(["b", "a"]);
    await mounted.dispose();
    const single = await mount(["a"]);
    expect(await host.resolve(Port.ModelProvider, "openai-compatible" as ContributionId).complete(request, makeCall()))
      .toMatchObject({ content: "a" });
    await single.dispose();
  });

  it("parses real incremental SSE frames across OpenAI-compatible, Anthropic, and Gemini providers", async () => {
    const req: ModelRequest = {
      modelRef: "test-model",
      purpose: "review",
      messages: [
        { role: "system", content: "You are a reviewer." },
        { role: "user", content: "Check src/auth.ts" },
      ],
      tools: [{ name: "read_file", description: "Read file", inputSchema: { type: "object", properties: { path: { type: "string" } } } }],
      cacheHint: { stablePrefixSegments: 3 },
      limits: { maxTokens: 512, currency: "USD" },
    };

    // 1. OpenAI-compatible SSE stream
    const openai = createOpenAiCompatibleProvider({
      baseUrl: "http://127.0.0.1:9999",
      apiKey: "sk-test",
      fetchImpl: async (_url, init) => {
        const payload = JSON.parse(String(init?.body)) as { stream?: boolean };
        expect(payload.stream).toBe(true);
        return makeSseResponse([
          `data: ${JSON.stringify({ id: "cmpl-1", choices: [{ delta: { reasoning_content: "thinking..." } }] })}\n\n`,
          `data: ${JSON.stringify({ id: "cmpl-1", choices: [{ delta: { content: "Hello " } }] })}\n\n`,
          `data: ${JSON.stringify({ id: "cmpl-1", choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", function: { name: "read_file", arguments: "{\"path\":" } }] } }] })}\n\n`,
          `data: ${JSON.stringify({ id: "cmpl-1", choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: "\"src/auth.ts\"}" } }] }, finish_reason: "tool_calls" }], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } })}\n\n`,
          "data: [DONE]\n\n",
        ]);
      },
    });
    const oaiFrames = await collectFrames(openai.stream(req, makeCall()));
    expect(oaiFrames.some((f) => f.kind === "reasoning_delta" && f.content === "thinking...")).toBe(true);
    expect(oaiFrames.some((f) => f.kind === "text_delta" && f.content === "Hello ")).toBe(true);
    expect(oaiFrames.some((f) => f.kind === "tool_call" && f.toolName === "read_file" && (f.toolArgs as { path: string }).path === "src/auth.ts")).toBe(true);
    expect(oaiFrames.at(-1)).toMatchObject({ kind: "completed", finishReason: "tool_calls" });

    // 2. Anthropic SSE stream with ephemeral cache_control
    const anthropic = createModelProviderForKind({
      kind: "anthropic",
      baseUrl: "http://127.0.0.1:9999",
      apiKey: "ant-test",
      fetchImpl: async (_url, init) => {
        const payload = JSON.parse(String(init?.body)) as { stream?: boolean; system?: { cache_control?: { type: string } }[] };
        expect(payload.stream).toBe(true);
        expect(payload.system?.[0]?.cache_control?.type).toBe("ephemeral");
        return makeSseResponse([
          `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg_1", usage: { input_tokens: 50, cache_read_input_tokens: 1200 } } })}\n\n`,
          `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Checked." } })}\n\n`,
          `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "tu_1", name: "read_file" } })}\n\n`,
          `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "{\"path\":\"src/auth.ts\"}" } })}\n\n`,
          `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 1 })}\n\n`,
          `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 30 } })}\n\n`,
        ]);
      },
    });
    const antFrames = await collectFrames(anthropic.stream(req, makeCall()));
    expect(antFrames.some((f) => f.kind === "text_delta" && f.content === "Checked.")).toBe(true);
    expect(antFrames.some((f) => f.kind === "tool_call" && f.toolCallId === "tu_1" && f.toolName === "read_file")).toBe(true);
    const antUsage = antFrames.find((f) => f.kind === "usage")?.usage;
    expect(antUsage?.inputTokens).toBe(1250);
    expect(antUsage?.cacheReadTokens).toBe(1200);

    // 3. Gemini (Vertex AI) SSE stream with tools + functionResponse serialization
    const gemini = createModelProviderForKind({
      kind: "vertex_ai",
      baseUrl: "http://127.0.0.1:9999",
      vertexProject: "my-proj",
      vertexLocation: "us-central1",
      apiKey: "ya29.test",
      fetchImpl: async (url, init) => {
        expect(String(url)).toContain("/projects/my-proj/locations/us-central1/publishers/google/models/test-model:streamGenerateContent?alt=sse");
        const payload = JSON.parse(String(init?.body)) as { tools?: { functionDeclarations: { name: string }[] }[]; contents: { parts: Record<string, unknown>[] }[] };
        expect(payload.tools?.[0]?.functionDeclarations?.[0]?.name).toBe("read_file");
        expect(payload.contents.at(-1)?.parts).toContainEqual({ functionResponse: { name: "read_file", response: { ok: true } } });
        return makeSseResponse([
          `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: "Gemini ok" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 200, candidatesTokenCount: 15, cachedContentTokenCount: 150 } })}\n\n`,
        ]);
      },
    });
    const gemFrames = await collectFrames(gemini.stream({
      ...req,
      messages: [
        ...req.messages,
        { role: "assistant", content: "", toolCalls: [{ id: "tc1", name: "read_file", args: { path: "src/auth.ts" } }] },
        { role: "tool", content: "{\"ok\":true}", toolCallId: "tc1" },
      ],
    }, makeCall()));
    expect(gemFrames.some((f) => f.kind === "text_delta" && f.content === "Gemini ok")).toBe(true);
    expect(gemFrames.find((f) => f.kind === "usage")?.usage?.cacheReadTokens).toBe(150);
  });

  it("serializes tools + cachePoint and signs AWS SigV4 requests on Bedrock Converse", async () => {
    let capturedHeaders: Record<string, string> = {};
    let capturedBody: Record<string, unknown> = {};
    const bedrock = createModelProviderForKind({
      kind: "bedrock",
      baseUrl: "http://127.0.0.1:9999",
      awsRegion: "us-west-2",
      awsAccessKeyId: "AKIAIOSFODNN7EXAMPLE",
      awsSecretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      awsSessionToken: "IQoJb3JpZ2luX2VjECSession",
      fetchImpl: async (_url, init) => {
        capturedHeaders = Object.fromEntries(new Headers(init?.headers).entries());
        capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response(JSON.stringify({
          stopReason: "tool_use",
          output: { message: { content: [{ toolUse: { toolUseId: "bdr-tu-1", name: "read_file", input: { path: "src/auth.ts" } } }] } },
          usage: { inputTokens: 300, outputTokens: 40, cacheReadInputTokens: 200, cacheWriteInputTokens: 50 },
        }), { status: 200, headers: { "content-type": "application/json" } });
      },
    });

    const reply = await bedrock.complete({
      modelRef: "anthropic.claude-sonnet-4-5-v1:0",
      purpose: "review",
      messages: [
        { role: "system", content: "System instructions" },
        { role: "user", content: "Review change" },
        { role: "assistant", content: "", toolCalls: [{ id: "previous", name: "read_file", args: { path: "src/auth.ts" } }] },
        { role: "tool", content: "file contents", toolCallId: "previous" },
      ],
      tools: [{ name: "read_file", description: "Read file", inputSchema: { type: "object" } }],
      cacheHint: { stablePrefixSegments: 3 },
      limits: { maxTokens: 1024, currency: "USD" },
    }, makeCall());

    expect(capturedHeaders["authorization"]).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE\/\d{8}\/us-west-2\/bedrock\/aws4_request, SignedHeaders=.*, Signature=[0-9a-f]{64}$/u);
    expect(capturedHeaders["x-amz-date"]).toMatch(/^\d{8}T\d{6}Z$/u);
    expect(capturedHeaders["x-amz-security-token"]).toBe("IQoJb3JpZ2luX2VjECSession");
    expect((capturedBody["system"] as Record<string, unknown>[]).some((b) => "cachePoint" in b)).toBe(true);
    expect((capturedBody["toolConfig"] as { tools: { toolSpec: { name: string } }[] }).tools[0]?.toolSpec.name).toBe("read_file");
    expect((capturedBody["messages"] as unknown[]).at(-1)).toMatchObject({
      role: "user", content: [{ toolResult: { toolUseId: "previous", content: [{ text: "file contents" }] } }],
    });
    expect(reply.toolCalls[0]).toMatchObject({ id: "bdr-tu-1", name: "read_file" });
    expect(reply.usage?.cacheReadTokens).toBe(200);
    expect(reply.usage?.cacheWriteTokens).toBe(50);
  });

  it("mounts IM webhooks + VCS hooks dynamically and reconciles managed problem issues across commits", async () => {
    const repo = createTempGitRepo();
    const dataDir = mkdtempSync(join(tmpdir(), "aicr-p18-srv-"));
    cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));

    let reviewNum = 0;
    const modelServer = await startHttpServer(({ body }) => {
      const parsed = JSON.parse(body) as { messages?: { role?: string }[] };
      const toolResults = (parsed.messages ?? []).filter((m) => m.role === "tool").length;
      if (toolResults === 0) reviewNum++;
      // First review reads src/auth.ts, reports a verified finding, and publishes summary.
      if (reviewNum === 1) {
        if (toolResults === 0) {
          return {
            status: 200,
            body: {
              id: "cmpl-1-read",
              choices: [{
                message: {
                  role: "assistant",
                  content: "",
                  tool_calls: [
                    { id: "tc-1-read", type: "function", function: { name: BuiltinTool.FetchMoreContext, arguments: JSON.stringify({ path: "src/auth.ts", startLine: 1, endLine: 3 }) } },
                  ],
                },
                finish_reason: "tool_calls",
              }],
              usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
            },
          };
        }
        if (toolResults === 1) {
          return {
            status: 200,
            body: {
              id: "cmpl-1-report",
              choices: [{
                message: {
                  role: "assistant",
                  content: "",
                  tool_calls: [
                    { id: "tc-1", type: "function", function: { name: BuiltinTool.ReportProblem, arguments: JSON.stringify({ file: "src/auth.ts", line: 2, severity: "high", title: "Hardcoded secret comparison", description: "Avoid comparing tokens to a hardcoded literal." }) } },
                    { id: "tc-2", type: "function", function: { name: BuiltinTool.PublishSummary, arguments: JSON.stringify({ summary: "Found hardcoded token check." }) } },
                  ],
                },
                finish_reason: "tool_calls",
              }],
              usage: { prompt_tokens: 140, completion_tokens: 40, total_tokens: 180 },
            },
          };
        }
        return {
          status: 200,
          body: {
            id: "cmpl-1-done",
            choices: [{ message: { role: "assistant", content: "Found hardcoded token check." }, finish_reason: "stop" }],
            usage: { prompt_tokens: 160, completion_tokens: 10, total_tokens: 170 },
          },
        };
      }
      // Second review reports 0 findings so managed problem issue reconciles to state: "closed"!
      if (toolResults === 0) {
        return {
          status: 200,
          body: {
            id: "cmpl-2",
            choices: [{
              message: {
                role: "assistant",
                content: "",
                tool_calls: [
                  { id: "tc-3", type: "function", function: { name: BuiltinTool.PublishSummary, arguments: JSON.stringify({ summary: "All previous issues resolved." }) } },
                ],
              },
              finish_reason: "tool_calls",
            }],
            usage: { prompt_tokens: 90, completion_tokens: 20, total_tokens: 110 },
          },
        };
      }
      return {
        status: 200,
        body: {
          id: "cmpl-2-done",
          choices: [{ message: { role: "assistant", content: "All previous issues resolved." }, finish_reason: "stop" }],
          usage: { prompt_tokens: 110, completion_tokens: 10, total_tokens: 120 },
        },
      };
    });

    const forgeServer = await startHttpServer(() => ({ status: 201, body: { id: 101, number: 7 } }));
    const otlpServer = await startHttpServer(() => ({ status: 200, body: {} }));

    const prevSlack = process.env["P18_SLACK_SECRET"];
    const prevForge = process.env["P18_FORGE_TOKEN"];
    process.env["P18_SLACK_SECRET"] = "slack-secret-123";
    process.env["P18_FORGE_TOKEN"] = "ghp_p18_token";
    cleanups.push(() => {
      if (prevSlack === undefined) delete process.env["P18_SLACK_SECRET"]; else process.env["P18_SLACK_SECRET"] = prevSlack;
      if (prevForge === undefined) delete process.env["P18_FORGE_TOKEN"]; else process.env["P18_FORGE_TOKEN"] = prevForge;
    });

    const platformConfig = parsePluginPlatformConfig(`
plugin_platform:
  schema_version: "1.0.0"
  telemetry:
    otlp_traces_endpoint: "${otlpServer.url}/v1/traces"
  defaults:
    language: en
  workspaces:
    team-p18:
      git_repositories:
        org/app: "${repo.dir.replaceAll("\\", "/")}"
      svn_repositories:
        svn/app: "file:///tmp/svn-p18"
      webhooks:
        - provider: slack
          secret_env: P18_SLACK_SECRET
          repositories:
            - org/app
      outputs:
        channels:
          - id: managed-issues
            enabled: true
            plugin_id: "@aicr/plugin-integration-github"
            mode: problem_issue
            endpoint: "${forgeServer.url}"
            repository_id: org/app
            token_env: P18_FORGE_TOKEN
            allow_private_network: true
`);

    const server = await createPluginPlatformServer({
      dataDir,
      platformConfig,
      auth: {
        users: [{
          username: "admin",
          passwordHash: hashPassword("pass123456"),
          workspaces: ["team-p18"],
          role: "workspace_admin",
        }],
      },
      modelEndpoint: { baseUrl: modelServer.url, apiKey: "loopback" },
    });
    cleanups.push(() => server.stop());

    const routes = server.pluginRouter.listMountedRoutes().map((r) => `${r.method} ${r.path}`);
    expect(routes).toContain("POST /webhooks/team-p18/slack");
    expect(routes).toContain("POST /triggers/team-p18/svn");

    // Trigger review #1 via signed Slack webhook route!
    const sendSignedSlack = async (eventId: string, baseRef: string, headRef: string) => {
      const payload = JSON.stringify({
        event_id: eventId,
        workspaceId: "team-p18",
        repositoryId: "org/app",
        baseRef,
        headRef,
        text: "please review this commit",
      });
      const ts = String(Math.floor(Date.now() / 1000));
      const sig = `v0=${createHmac("sha256", "slack-secret-123").update(`v0:${ts}:${payload}`).digest("hex")}`;
      return fetch(`${server.url}/webhooks/team-p18/slack`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-slack-request-timestamp": ts,
          "x-slack-signature": sig,
        },
        body: payload,
      });
    };

    const r1 = await sendSignedSlack("ev-1", repo.baseSha, repo.headSha);
    expect(r1.status).toBe(202);

    // Wait for worker to finish review #1 and deliver managed problem issue
    const waitForForgeCount = async (expected: number) => {
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        if (forgeServer.requests.length >= expected) return;
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new Error(`Timed out waiting for ${expected} forge deliveries (got ${forgeServer.requests.length})`);
    };

    await waitForForgeCount(1);
    const firstIssue = JSON.parse(forgeServer.requests[0]!.body) as { body: string; state: string };
    expect(forgeServer.requests[0]!.url).toBe("/repos/org/app/issues");
    expect(firstIssue.state).toBe("open");
    expect(firstIssue.body).toContain("opened=1 resolved=0 reopened=0 state=open");
    expect(firstIssue.body).toContain("<!-- aicr:publication=");

    // Trigger review #2 where finding is fixed -> managed problem issue transitions to state: "closed"!
    const r2 = await sendSignedSlack("ev-2", repo.headSha, repo.head2Sha);
    expect(r2.status).toBe(202);
    await waitForForgeCount(2);
    const secondIssue = JSON.parse(forgeServer.requests[1]!.body) as { body: string; state: string };
    expect(secondIssue.state).toBe("closed");
    expect(secondIssue.body).toContain("opened=0 resolved=1 reopened=0 state=closed");

    // Verify OTLP traces received `review.model_call` and `review.run`
    await server.observability.telemetry.flush(Date.now() + 3_000, makeCall());
    const otlpPayload = otlpServer.requests.map((r) => r.body).join("\n");
    expect(otlpPayload).toContain("review.model_call");
    expect(otlpPayload).toContain("review.run");
  });

  it("garbage-collects superseded CodeGraph index directories without touching active pinned revisions", async () => {
    const rootDir = mkdtempSync(join(tmpdir(), "aicr-p18-cg-"));
    const tree1 = mkdtempSync(join(tmpdir(), "aicr-p18-tree1-"));
    const tree2 = mkdtempSync(join(tmpdir(), "aicr-p18-tree2-"));
    cleanups.push(() => {
      rmSync(rootDir, { recursive: true, force: true });
      rmSync(tree1, { recursive: true, force: true });
      rmSync(tree2, { recursive: true, force: true });
    });

    writeFileSync(join(tree1, "a.ts"), "export function alpha(): number { return 1; }\n");
    writeFileSync(join(tree2, "a.ts"), "export function alpha(): number { return 2; }\n");

    let clock = 1_000_000;
    const cg = createCodeGraphPlugin({ rootDir, now: () => clock });
    const call = makeCall();
    const scope = `${encodeURIComponent("ws-p18")}:formal:org/app`;

    const idx1 = await cg.indexer.build({ tree: { treeId: "t1", rootRef: tree1, snapshotDigest: "d1", readOnly: true }, version: "rev-1", knowledgeScope: scope }, call);
    clock += 1000;
    // Build a second index for the SAME revision so idx1 is superseded and unpinned
    const idx2 = await cg.indexer.build({ tree: { treeId: "t2", rootRef: tree2, snapshotDigest: "d2", readOnly: true }, version: "rev-1", knowledgeScope: scope }, call);

    clock += 10_000;
    const swept = await cg.sweepStaleIndexes(5_000);
    expect(swept).toBe(1);

    // Active idx2 remains valid and searchable, while superseded idx1 was removed
    const v1 = await cg.indexer.verify({ index: idx1, snapshot: "rev-1" }, call);
    const v2 = await cg.indexer.verify({ index: idx2, snapshot: "rev-1" }, call);
    expect(v1.complete).toBe(false);
    expect(v2.complete).toBe(true);
  });

  it("routes shared /webhooks/github deliveries to the matching authorized workspace and accepts GitHub App output credentials", async () => {
    const repoA = createTempGitRepo();
    const repoB = createTempGitRepo();
    const dataDir = mkdtempSync(join(tmpdir(), "aicr-p18-shared-gh-"));
    cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));

    const modelServer = await startHttpServer(() => ({
      status: 200,
      body: { id: "cmpl-shared", choices: [{ message: { role: "assistant", content: "Clean." }, finish_reason: "stop" }], usage: { prompt_tokens: 40, completion_tokens: 8, total_tokens: 48 } },
    }));

    const prevSecret = process.env["P18_SHARED_GH_SECRET"];
    process.env["P18_SHARED_GH_SECRET"] = "gh-app-shared-secret";
    cleanups.push(() => {
      if (prevSecret === undefined) delete process.env["P18_SHARED_GH_SECRET"]; else process.env["P18_SHARED_GH_SECRET"] = prevSecret;
    });

    const platformConfig = parsePluginPlatformConfig(`
plugin_platform:
  schema_version: "1.0.0"
  defaults:
    language: zh-CN
  workspaces:
    gh-ws-a:
      git_repositories:
        org/repo-a: "${repoA.dir.replaceAll("\\", "/")}"
      webhooks:
        - provider: github
          secret_env: P18_SHARED_GH_SECRET
          repositories: [org/repo-a]
      outputs:
        channels:
          - id: gh-app-comment
            enabled: false
            plugin_id: "@aicr/plugin-integration-github"
            endpoint: "https://api.github.com"
            repository_id: org/repo-a
            app_id: "4249702"
            private_key_env: AICR_GITHUB_APP_PRIVATE_KEY
    gh-ws-b:
      git_repositories:
        org/repo-b: "${repoB.dir.replaceAll("\\", "/")}"
      webhooks:
        - provider: github
          secret_env: P18_SHARED_GH_SECRET
          repositories: [org/repo-b]
`);

    const server = await createPluginPlatformServer({
      dataDir,
      platformConfig,
      auth: { users: [], apiTokens: [] },
      modelEndpoint: { baseUrl: modelServer.url, apiKey: "loopback" },
    });
    cleanups.push(() => server.stop());

    const routes = server.pluginRouter.listMountedRoutes().map((r) => `${r.method} ${r.path}`);
    expect(routes).toContain("POST /webhooks/github");
    expect(routes).toContain("POST /webhooks/gh-ws-a/github");
    expect(routes).toContain("POST /webhooks/gh-ws-b/github");

    const postShared = (deliveryId: string, fullName: string, before: string, after: string) => {
      const body = JSON.stringify({
        ref: "refs/heads/main",
        before,
        after,
        repository: { full_name: fullName },
      });
      const sig = `sha256=${createHmac("sha256", "gh-app-shared-secret").update(body).digest("hex")}`;
      return fetch(`${server.url}/webhooks/github`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-github-event": "push",
          "x-github-delivery": deliveryId,
          "x-hub-signature-256": sig,
        },
        body,
      });
    };

    const okA = await postShared("deliv-a", "org/repo-a", repoA.baseSha, repoA.headSha);
    expect(okA.status).toBe(202);
    const okB = await postShared("deliv-b", "org/repo-b", repoB.baseSha, repoB.headSha);
    expect(okB.status).toBe(202);
    const denied = await postShared("deliv-evil", "org/unlisted", repoA.baseSha, repoA.headSha);
    expect(denied.status).toBe(401);
  });
});

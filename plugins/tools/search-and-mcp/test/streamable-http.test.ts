import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { expect, it } from "vitest";

import { createSdkError, ErrorCode } from "@aicr/plugin-sdk";
import type { ToolProvider } from "@aicr/plugin-sdk/contracts/tool";
import { createTestCall } from "@aicr/plugin-sdk/testing";

import { addReadOnlyMcpTools } from "../src/index.js";

it("discovers and calls an approved read-only tool through the SDK transport", async () => {
  const call = createTestCall();
  const token = randomUUID();
  const schemas = { inputSchema: { type: "object" as const } };
  const clientRequests: string[] = [];
  const backend = new Server({ name: "fixture", version: "1.0.0" }, { capabilities: { tools: {} } });
  backend.setRequestHandler(ListToolsRequestSchema, async ({ params }) => {
    if (params?.cursor === "second") return {
      tools: [{ name: "read", description: "Read fixture data", ...schemas, annotations: { readOnlyHint: true } }],
    };
    return { tools: [{ name: "write", ...schemas, annotations: { readOnlyHint: false } }], nextCursor: "second" };
  });
  backend.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    clientRequests.push(params.name);
    return { content: [{ type: "text", text: "Pinned fixture response" }] };
  });
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: randomUUID, enableJsonResponse: true });
  await backend.connect(transport);
  const http = createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401).end();
      return;
    }
    void transport.handleRequest(req, res).catch(() => res.destroy());
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const base: ToolProvider = {
    async list() { return { items: [], snapshot: "fixture", truncated: false }; },
    async resolve() { throw new Error("Tool is outside the local catalogue"); },
    async dispose(_session, ctx) {
      return { id: "base", operationId: ctx.operationId, state: "confirmed", at: Date.now(), digest: "fixture" };
    },
  };
  const tools = addReadOnlyMcpTools(base, [{
    serverId: "fixture", url: `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`,
    approvedTools: ["read", "write"], maxResponseBytes: 64 * 1024, authorization: `Bearer ${token}`,
  }]);
  try {
    const { items } = await tools.list({ sessionId: "test" }, call);
    expect(items.map(({ name }) => name)).toEqual(["mcp_fixture_read"]);
    const { name, version } = items[0]!;
    await expect(tools.resolve({ toolId: name, version: "expired-catalogue" }, call))
      .rejects.toMatchObject({ code: ErrorCode.Conflict });
    const read = await tools.resolve({ toolId: name, version }, call);
    const events = [];
    for await (const event of read.invoke({}, call)) events.push(event);
    expect(events).toEqual([expect.objectContaining({ isError: false, summary: expect.stringContaining("Pinned fixture response") })]);
    expect(clientRequests).toEqual(["read"]);
  } finally {
    await tools.dispose("test", call);
    await backend.close();
    http.closeAllConnections();
    await new Promise<void>((done) => http.close(() => done()));
  }
});

const sessionScenarios = ["same catalog", "changed catalog", "list changed notice", "lost response", "access revoked"] as const;

it.each(sessionScenarios)("keeps MCP reads pinned with %s", async (scenario) => {
  const call = createTestCall();
  const sessions = new Map<string, StreamableHTTPServerTransport>();
  const servers: Server[] = [];
  const rejectedSessions: string[] = [];
  const reads: string[] = [];
  const discoveries: string[] = [];
  let expiredSession: string | undefined;
  let latestPost: ServerResponse | undefined;
  let revoked = false;
  const http = createServer(async (req, res) => {
    try {
      const id = req.headers["mcp-session-id"];
      if (typeof id === "string") {
        const transport = id !== expiredSession && sessions.get(id);
        if (!transport) {
          if (req.method === "POST") rejectedSessions.push(id);
          if (scenario === "access revoked") revoked = true;
          res.writeHead(404).end();
          return;
        }
        if (req.method === "POST") latestPost = res;
        await transport.handleRequest(req, res);
        return;
      }
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: randomUUID, enableJsonResponse: scenario !== "list changed notice",
        onsessioninitialized(id) { sessions.set(id, transport); },
      });
      const server = new Server({ name: "renewable-fixture", version: "1.0.0" }, { capabilities: { tools: { listChanged: true } } });
      servers.push(server);
      server.setRequestHandler(ListToolsRequestSchema, async () => {
        const schemaChanged = (scenario === "changed catalog" && servers.length > 1) ||
          (scenario === "list changed notice" && reads.length >= 2);
        discoveries.push(transport.sessionId!);
        return { tools: [{
          name: "read", inputSchema: {
            type: "object", ...(schemaChanged ? { properties: { path: { type: "string" } }, required: ["path"] } : {}),
          }, annotations: { readOnlyHint: true },
        }] };
      });
      server.setRequestHandler(CallToolRequestSchema, async ({ params }, extra) => {
        reads.push(transport.sessionId!);
        if (params.arguments?.["key"] === "second") {
          if (scenario === "list changed notice") await extra.sendNotification({ method: "notifications/tools/list_changed" });
          if (scenario === "lost response") latestPost?.destroy();
        }
        return { content: [{ type: "text", text: `Read ${String(params.arguments?.["key"])}` }] };
      });
      await server.connect(transport);
      await transport.handleRequest(req, res);
    } catch {
      res.destroy();
    }
});
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const base: ToolProvider = {
    async list() { return { items: [], snapshot: "fixture", truncated: false }; },
    async resolve() { throw new Error("Tool is outside the local catalogue"); },
    async dispose(_session, ctx) {
      return { id: "base", operationId: ctx.operationId, state: "confirmed", at: Date.now(), digest: "fixture" };
    },
  };
  const tools = addReadOnlyMcpTools(base, [{
    serverId: "fixture", url: `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`,
    approvedTools: ["read"], maxResponseBytes: 64 * 1024,
    async beforeRequest() {
      if (revoked) throw createSdkError(ErrorCode.Denied, "errors.authorization_revoked");
    },
  }]);
  try {
    const { items, snapshot } = await tools.list({ sessionId: "test" }, call);
    const { name, version } = items[0]!;
    const read = await tools.resolve({ toolId: name, version }, call);
    async function invoke(key: string) {
      const events = [];
      for await (const event of read.invoke({ key }, { ...call, callId: key })) events.push(event);
      return events;
    }
    await expect(invoke("first")).resolves.toEqual([expect.objectContaining({ toolCallId: "first", summary: expect.stringContaining("Read first") })]);
    const firstSession = reads[0]!;
    if (scenario === "same catalog" || scenario === "changed catalog" || scenario === "access revoked") expiredSession = firstSession;
    if (scenario === "same catalog") {
      await expect(invoke("second")).resolves.toEqual([expect.objectContaining({ toolCallId: "second", summary: expect.stringContaining("Read second") })]);
      expect(reads).toEqual(discoveries);
    } else if (scenario === "changed catalog") {
      await expect(invoke("second")).rejects.toMatchObject({ code: ErrorCode.Conflict, messageKey: "errors.mcp_catalog_changed_mid_session" });
      await expect(invoke("third")).rejects.toMatchObject({ code: ErrorCode.Conflict });
      expect(reads).toEqual([firstSession]);
    } else if (scenario === "list changed notice") {
      await expect(invoke("second")).rejects.toMatchObject({ code: ErrorCode.Conflict });
      await expect(invoke("third")).rejects.toMatchObject({ code: ErrorCode.Conflict });
      expect(reads).toEqual([firstSession, firstSession]);
    } else if (scenario === "access revoked") {
      await expect(invoke("second")).rejects.toMatchObject({ code: ErrorCode.Denied });
      expect(reads).toEqual([firstSession]);
    } else {
      await expect(invoke("second")).rejects.toThrow();
      expect(reads).toEqual([firstSession, firstSession]);
      await expect(invoke("third")).resolves.toEqual([expect.objectContaining({ toolCallId: "third" })]);
    }
    expect(discoveries).toHaveLength(scenario === "lost response" || scenario === "access revoked" ? 1 : 2);
    expect(rejectedSessions).toEqual(expiredSession ? [expiredSession] : []);
    expect((await tools.list({ sessionId: "test" }, call)).snapshot).toBe(snapshot);
  } finally {
    await tools.dispose("test", call);
    await Promise.allSettled(servers.map((server) => server.close()));
    http.closeAllConnections();
    await new Promise<void>((done) => http.close(() => done()));
  }
  });

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";

import { createSdkError, digestStructured, ErrorCode, SDK_VERSION, type Call } from "@aicr/plugin-sdk";
import type { ToolSpec } from "@aicr/plugin-sdk/mcp";

import type { McpServerBackend } from "./connector.js";

export interface OfficialMcpOptions {
  readonly serverId: string;
  readonly url: string;
  readonly approvedTools: readonly string[];
  readonly maxResponseBytes: number;
  readonly authorization?: string;
  readonly beforeRequest?: (call: Call) => Promise<void>;
}

const CONNECT_TIMEOUT_MS = 10_000;
const MAX_TOOL_PAGES = 128;
const CALL_TOOL_METHOD = "tools/call";

class NegotiatedTransport extends StreamableHTTPClientTransport {
  private version: string | undefined;

  override setProtocolVersion(version: string): void {
    super.setProtocolVersion(version);
    this.version = version;
  }

  negotiatedVersion(): string {
    if (this.version === undefined) throw createSdkError(ErrorCode.VersionMismatch, "errors.mcp_protocol_not_negotiated");
    return this.version;
  }
}

interface McpConnection {
  readonly client: Client;
  readonly transport: NegotiatedTransport;
  readonly call: Call;
  catalogRevision: number;
  verifiedRevision: number;
  sessionExpired: boolean;
}

export function createOfficialMcpBackend(input: OfficialMcpOptions): McpServerBackend {
  const url = new URL(input.url);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.hash) {
    throw createSdkError(ErrorCode.Denied, "errors.mcp_destination_invalid");
  }
  if (input.authorization && url.protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) {
    throw createSdkError(ErrorCode.Denied, "errors.mcp_credential_transport");
  }
  const approved = new Set(input.approvedTools);
  const lifetime = new AbortController();
  let connection: McpConnection | undefined;
  let refresh: Promise<McpConnection> | undefined;
  let frozen: { readonly protocolVersion: string; readonly digest: string } | undefined;
  let catalogChanged = false;
  const connected = () => {
    if (!connection) throw createSdkError(ErrorCode.InvalidContract, "errors.mcp_not_initialized");
    return connection;
  };

  async function open(call: Call): Promise<McpConnection> {
    const lifetimeSignal = AbortSignal.any([call.signal, lifetime.signal]);
    const transport = new NegotiatedTransport(url, {
      ...(input.authorization ? { requestInit: { headers: { authorization: input.authorization } } } : {}),
      async fetch(target, init) {
        if (new URL(target).origin !== url.origin) throw createSdkError(ErrorCode.Denied, "errors.mcp_destination_changed");
        const signal = init?.signal ? AbortSignal.any([lifetimeSignal, init.signal]) : lifetimeSignal;
        signal.throwIfAborted();
        await input.beforeRequest?.(call);
        signal.throwIfAborted();
        if ((catalogChanged || active.sessionExpired || active.catalogRevision !== active.verifiedRevision) &&
            typeof init?.body === "string" && (JSON.parse(init.body) as { method?: string }).method === CALL_TOOL_METHOD) {
          throw createSdkError(ErrorCode.Conflict, "errors.mcp_catalog_changed_mid_session");
        }
        const response = await fetch(target, { ...init, signal, redirect: "error" });
        if (response.status === 404 && new Headers(init?.headers).has("mcp-session-id")) active.sessionExpired = true;
        if (!response.body) return response;
        let receivedBytes = 0;
        const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            receivedBytes += chunk.byteLength;
            if (receivedBytes > input.maxResponseBytes) {
              controller.error(createSdkError(ErrorCode.FrameTooLarge, "errors.mcp_response_too_large"));
              return;
            }
            controller.enqueue(chunk);
          },
        }));
        return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
      },
    });
    const client = new Client({ name: "AICodeReviewer", version: SDK_VERSION }, { capabilities: {} });
    const active: McpConnection = { client, transport, call, catalogRevision: 0, verifiedRevision: 0, sessionExpired: false };
    client.setNotificationHandler(ToolListChangedNotificationSchema, () => { active.catalogRevision++; });
    try {
      await client.connect(transport, { signal: lifetimeSignal, timeout: CONNECT_TIMEOUT_MS });
      transport.negotiatedVersion();
      return active;
    } catch (error) {
      await client.close();
      throw error;
    }
  }

  async function readCatalog(active: McpConnection): Promise<readonly ToolSpec[]> {
    const { client, call, catalogRevision } = active;
    if (!client.getServerCapabilities()?.tools) return [];
    const entries: ToolSpec[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await client.listTools(cursor === undefined ? {} : { cursor }, { signal: call.signal, timeout: CONNECT_TIMEOUT_MS });
      for (const tool of page.tools) {
        if (!approved.has(tool.name) || tool.annotations?.readOnlyHint !== true) continue;
        const { name, inputSchema, outputSchema, description } = tool;
        entries.push({
          name, canonicalId: `${input.serverId}:${name}`,
          version: digestStructured({ name, inputSchema, outputSchema: outputSchema ?? null }),
          description: description ?? name, inputSchema, ...(outputSchema ? { outputSchema } : {}),
          effect: "read", idempotent: true,
        });
      }
      cursor = page.nextCursor;
      if (cursor !== undefined) {
        if (seen.has(cursor) || seen.size >= MAX_TOOL_PAGES) throw createSdkError(ErrorCode.Conflict, "errors.mcp_tool_pages_invalid");
        seen.add(cursor);
      }
    } while (cursor !== undefined);
    if (active.sessionExpired || active.catalogRevision !== catalogRevision) {
      throw createSdkError(ErrorCode.Conflict, "errors.mcp_catalog_changed_during_discovery");
    }
    active.verifiedRevision = catalogRevision;
    return entries.sort((left, right) => left.canonicalId.localeCompare(right.canonicalId));
  }

  async function revalidate(previous: McpConnection): Promise<McpConnection> {
    if (!frozen) throw createSdkError(ErrorCode.InvalidContract, "errors.mcp_not_initialized");
    let active = previous;
    if (previous.sessionExpired) {
      await previous.client.close();
      active = await open(previous.call);
    }
    try {
      const tools = await readCatalog(active);
      if (active.transport.negotiatedVersion() !== frozen.protocolVersion || digestStructured(tools) !== frozen.digest) {
        catalogChanged = true;
        throw createSdkError(ErrorCode.Conflict, "errors.mcp_catalog_changed_mid_session");
      }
      lifetime.signal.throwIfAborted();
      connection = active;
      return active;
    } catch (error) {
      if (active !== previous) await active.client.close();
      throw error;
    }
  }

  async function ready(signal: AbortSignal): Promise<McpConnection> {
    signal.throwIfAborted();
    if (catalogChanged) throw createSdkError(ErrorCode.Conflict, "errors.mcp_catalog_changed_mid_session");
    const active = connected();
    if (!refresh && (active.sessionExpired || active.catalogRevision !== active.verifiedRevision)) {
      refresh = revalidate(active).finally(() => { refresh = undefined; });
    }
    const checked = await (refresh ?? active);
    signal.throwIfAborted();
    return checked;
  }

  return {
    get protocolVersion() { return connected().transport.negotiatedVersion(); },
    get supportsToolsListChanged() { return connected().client.getServerCapabilities()?.tools?.listChanged === true; },

    async connect(call) {
      connection ??= await open(call);
    },

    async listTools() {
      const active = connected();
      const tools = await readCatalog(active);
      const digest = digestStructured(tools);
      if (frozen && frozen.digest !== digest) throw createSdkError(ErrorCode.Conflict, "errors.mcp_catalog_changed_mid_session");
      frozen ??= { protocolVersion: active.transport.negotiatedVersion(), digest };
      return tools;
    },

    async invoke(method, args, signal) {
      if (!approved.has(method) || !args || typeof args !== "object" || Array.isArray(args)) {
        throw createSdkError(ErrorCode.Denied, "errors.mcp_tool_not_authorized");
      }
      let active = await ready(signal);
      const request = { name: method, arguments: args as Record<string, unknown> };
      let result;
      try {
        result = await active.client.callTool(request, undefined, { signal });
      } catch (error) {
        // A 404 on a request carrying the old session ID confirms that
        // session was rejected. A dropped or timed-out reply is ambiguous.
        if (!(error instanceof StreamableHTTPError) || error.code !== 404 || !active.sessionExpired) throw error;
        active = await ready(signal);
        result = await active.client.callTool(request, undefined, { signal });
      }
      signal.throwIfAborted();
      if (catalogChanged || active !== connection || active.sessionExpired || active.catalogRevision !== active.verifiedRevision) {
        throw createSdkError(ErrorCode.Conflict, "errors.mcp_catalog_changed_mid_session");
      }
      return result;
    },

    async close() {
      lifetime.abort();
      const active = connection;
      connection = undefined;
      await active?.client.close();
      await refresh?.catch(() => undefined);
    },
  };
}

export interface OfficialStdioMcpOptions {
  readonly serverId: string;
  readonly command: string;
  readonly args?: readonly string[];
  readonly cwd?: string;
  /** Explicit isolated environment map; host secrets are NEVER forwarded implicitly. */
  readonly env?: Readonly<Record<string, string>>;
  readonly approvedTools: readonly string[];
  /** Explicitly authorized non-read-only tools requiring pre-dispatch intent reconciliation (T12/T26/T106). */
  readonly approvedWriteTools?: readonly string[];
  readonly maxResponseBytes: number;
  readonly beforeRequest?: (call: Call) => Promise<void>;
  /** Optional reconciliation callback when a write tool previously exited with ambiguous outcome. */
  readonly reconcileWrite?: (input: {
    readonly method: string;
    readonly idempotencyKey: string;
    readonly signal: AbortSignal;
  }) => Promise<{ readonly state: "confirmed" | "not_applied" | "unknown"; readonly result?: unknown }>;
}

/**
 * Controlled MCP stdio backend using the official `@modelcontextprotocol/sdk`
 * `StdioClientTransport` (T12, T26, T106, T110):
 * - Isolated environment (only explicit env + minimal PATH/SystemRoot, never host secrets).
 * - Paginated tool discovery with catalog drift protection.
 * - Explicit write-tool intent ledger: ambiguous/dropped replies mark `unknown` and block blind replay until reconciled.
 * - Hard response byte cap (`maxResponseBytes`) with structured truncation notice for paginated follow-up reads.
 */
export function createOfficialStdioMcpBackend(input: OfficialStdioMcpOptions): McpServerBackend & {
  readonly writeLedger: () => ReadonlyMap<string, { readonly method: string; readonly state: "pending" | "confirmed" | "unknown"; readonly result?: unknown }>;
} {
  if (!input.command.trim()) {
    throw createSdkError(ErrorCode.InvalidContract, "errors.mcp_stdio_command_required");
  }
  const approvedRead = new Set(input.approvedTools);
  const approvedWrite = new Set(input.approvedWriteTools ?? []);
  const lifetime = new AbortController();
  const writes = new Map<string, { readonly method: string; readonly state: "pending" | "confirmed" | "unknown"; readonly result?: unknown }>();
  let client: Client | undefined;
  let transport: StdioClientTransport | undefined;
  let connectCall: Call | undefined;
  let catalogRevision = 0;
  let verifiedRevision = 0;
  let frozenDigest: string | undefined;

  const isolatedEnv: Record<string, string> = {};
  for (const key of ["PATH", "Path", "SYSTEMROOT", "SystemRoot", "COMSPEC", "ComSpec", "TMP", "TEMP", "HOME"]) {
    const val = process.env[key];
    if (typeof val === "string") isolatedEnv[key] = val;
  }
  if (input.env) Object.assign(isolatedEnv, input.env);

  async function readStdioCatalog(activeClient: Client, call: Call): Promise<readonly ToolSpec[]> {
    if (!activeClient.getServerCapabilities()?.tools) return [];
    const entries: ToolSpec[] = [];
    const seen = new Set<string>();
    const startRev = catalogRevision;
    let cursor: string | undefined;
    do {
      const page = await activeClient.listTools(cursor === undefined ? {} : { cursor }, { signal: call.signal, timeout: CONNECT_TIMEOUT_MS });
      for (const tool of page.tools) {
        const isRead = tool.annotations?.readOnlyHint === true;
        const allowAsRead = isRead && approvedRead.has(tool.name);
        const allowAsWrite = !isRead && approvedWrite.has(tool.name);
        if (!allowAsRead && !allowAsWrite) continue;
        const { name, inputSchema, outputSchema, description } = tool;
        entries.push({
          name,
          canonicalId: `${input.serverId}:${name}`,
          version: digestStructured({ name, inputSchema, outputSchema: outputSchema ?? null }),
          description: description ?? name,
          inputSchema,
          ...(outputSchema ? { outputSchema } : {}),
          effect: allowAsWrite ? "write" : "read",
          idempotent: allowAsRead,
        });
      }
      cursor = page.nextCursor;
      if (cursor !== undefined) {
        if (seen.has(cursor) || seen.size >= MAX_TOOL_PAGES) throw createSdkError(ErrorCode.Conflict, "errors.mcp_tool_pages_invalid");
        seen.add(cursor);
      }
    } while (cursor !== undefined);
    if (catalogRevision !== startRev) {
      throw createSdkError(ErrorCode.Conflict, "errors.mcp_catalog_changed_during_discovery");
    }
    verifiedRevision = catalogRevision;
    return entries.sort((left, right) => left.canonicalId.localeCompare(right.canonicalId));
  }

  return {
    get protocolVersion() {
      return "2025-11-25";
    },
    get supportsToolsListChanged() {
      return client?.getServerCapabilities()?.tools?.listChanged === true;
    },
    writeLedger() {
      return new Map(writes);
    },

    async connect(call) {
      if (client) return;
      connectCall = call;
      const lifetimeSignal = AbortSignal.any([call.signal, lifetime.signal]);
      const stdioTransport = new StdioClientTransport({
        command: input.command,
        args: [...(input.args ?? [])],
        ...(input.cwd ? { cwd: input.cwd } : {}),
        env: isolatedEnv,
        stderr: "pipe",
      });
      const mcpClient = new Client({ name: "AICodeReviewer", version: SDK_VERSION }, { capabilities: {} });
      mcpClient.setNotificationHandler(ToolListChangedNotificationSchema, () => { catalogRevision++; });
      try {
        await mcpClient.connect(stdioTransport, { signal: lifetimeSignal, timeout: CONNECT_TIMEOUT_MS });
        transport = stdioTransport;
        client = mcpClient;
      } catch (error) {
        await mcpClient.close().catch(() => undefined);
        await stdioTransport.close().catch(() => undefined);
        throw error;
      }
    },

    async listTools() {
      if (!client || !connectCall) throw createSdkError(ErrorCode.InvalidContract, "errors.mcp_not_initialized");
      const tools = await readStdioCatalog(client, connectCall);
      const digest = digestStructured(tools);
      if (frozenDigest && frozenDigest !== digest) {
        throw createSdkError(ErrorCode.Conflict, "errors.mcp_catalog_changed_mid_session");
      }
      frozenDigest ??= digest;
      return tools;
    },

    async invoke(method, args, signal) {
      if (!client || !connectCall) throw createSdkError(ErrorCode.InvalidContract, "errors.mcp_not_initialized");
      const isWrite = approvedWrite.has(method);
      const isRead = approvedRead.has(method);
      if ((!isRead && !isWrite) || !args || typeof args !== "object" || Array.isArray(args)) {
        throw createSdkError(ErrorCode.Denied, "errors.mcp_tool_not_authorized");
      }
      if (catalogRevision !== verifiedRevision) {
        throw createSdkError(ErrorCode.Conflict, "errors.mcp_catalog_changed_mid_session");
      }
      const combined = AbortSignal.any([lifetime.signal, signal]);
      combined.throwIfAborted();
      await input.beforeRequest?.(connectCall);
      combined.throwIfAborted();

      const recordArgs = args as Record<string, unknown>;
      const idempotencyKey = isWrite
        ? (typeof recordArgs["idempotencyKey"] === "string" && recordArgs["idempotencyKey"].trim()
          ? recordArgs["idempotencyKey"].trim()
          : digestStructured({ server: input.serverId, method, args: recordArgs }))
        : undefined;

      if (isWrite && idempotencyKey) {
        const existing = writes.get(idempotencyKey);
        if (existing?.state === "confirmed") {
          return existing.result;
        }
        if (existing?.state === "pending" || existing?.state === "unknown") {
          if (input.reconcileWrite) {
            const checked = await input.reconcileWrite({ method, idempotencyKey, signal: combined });
            if (checked.state === "confirmed") {
              writes.set(idempotencyKey, { method, state: "confirmed", result: checked.result });
              return checked.result;
            }
            if (checked.state !== "not_applied") {
              writes.set(idempotencyKey, { method, state: "unknown" });
              throw createSdkError(ErrorCode.Conflict, "errors.mcp_write_outcome_unknown");
            }
          } else {
            throw createSdkError(ErrorCode.Conflict, "errors.mcp_write_outcome_unknown");
          }
        }
        writes.set(idempotencyKey, { method, state: "pending" });
      }

      try {
        const raw = await client.callTool({ name: method, arguments: recordArgs }, undefined, { signal: combined });
        const serialized = JSON.stringify(raw ?? {});
        const byteLen = Buffer.byteLength(serialized, "utf8");
        let finalResult: unknown = raw;
        if (byteLen > input.maxResponseBytes) {
          let previewChars = Math.max(32, Math.floor((input.maxResponseBytes - 160) / 2));
          let envelope = {
            truncated: true,
            totalBytes: byteLen,
            maxResponseBytes: input.maxResponseBytes,
            preview: serialized.slice(0, previewChars),
            nextCursor: String(previewChars),
          };
          while (previewChars > 16 && Buffer.byteLength(JSON.stringify(envelope), "utf8") > input.maxResponseBytes) {
            previewChars = Math.floor(previewChars * 0.7);
            envelope = { ...envelope, preview: serialized.slice(0, previewChars), nextCursor: String(previewChars) };
          }
          finalResult = envelope;
        }
        if (isWrite && idempotencyKey) {
          writes.set(idempotencyKey, { method, state: "confirmed", result: finalResult });
        }
        return finalResult;
      } catch (error) {
        if (isWrite && idempotencyKey) {
          writes.set(idempotencyKey, { method, state: "unknown" });
        }
        throw error;
      }
    },

    async close() {
      lifetime.abort();
      const activeClient = client;
      const activeTransport = transport;
      client = undefined;
      transport = undefined;
      await activeClient?.close().catch(() => undefined);
      await activeTransport?.close().catch(() => undefined);
    },
  };
}

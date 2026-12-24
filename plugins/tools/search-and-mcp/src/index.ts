import {
  createSdkError,
  definePlugin,
  digestStructured,
  ErrorCode,
  Port,
  type ContributionId,
  type Page,
  type Receipt,
} from "@aicr/plugin-sdk";
import type { RevisionSet, RevisionSource } from "@aicr/plugin-sdk/contracts/source";
import { BuiltinTool, type ToolDefinition, type ToolDescriptor } from "@aicr/plugin-sdk/contracts/tool";
import {
  MCP_PROTOCOL_VERSION,
  type McpConnector,
  type ServerBinding,
  type ServerCaps,
  type ToolEvent,
  type ToolRequest,
  type ToolSpec,
} from "@aicr/plugin-sdk/mcp";

// ---------------------------------------------------------------------------
// 1. Pinned Repository Code Search (`aicr.search_code`)
// ---------------------------------------------------------------------------

export interface CodeSearchToolOptions {
  readonly source: RevisionSource;
  readonly revisions: RevisionSet;
  readonly readBody: (bodyId: string) => Buffer | undefined;
  readonly maxResultBytes?: number;
}

export function createPinnedCodeSearchTool(options: CodeSearchToolOptions): ToolDefinition {
  const maxBytes = options.maxResultBytes ?? 64 * 1024;
  const descriptor: ToolDescriptor = {
    name: BuiltinTool.SearchCode,
    version: "1.0.0",
    description: "Search files in the pinned revision snapshot by substring or regex.",
    inputSchema: {
      type: "object",
      required: ["query"],
      properties: {
        query: { type: "string" },
        pathPrefix: { type: "string" },
        maxHits: { type: "number" },
      },
      additionalProperties: false,
    },
    effects: "read",
    capabilities: ["vcs:read_pinned"],
    maxResultBytes: maxBytes,
    idempotent: true,
  };

  return {
    async describe() {
      return descriptor;
    },
    async *invoke(args, call): AsyncIterable<ToolEvent> {
      const req = (args ?? {}) as { readonly query?: string; readonly pathPrefix?: string; readonly maxHits?: number };
      if (!req.query) throw createSdkError(ErrorCode.InvalidContract, "errors.search_query_required");
      const maxHits = Math.min(Math.max(req.maxHits ?? 20, 1), 100);
      const pinDigest = digestStructured({ repo: options.revisions.repositoryId, rev: options.revisions.headRevision });
      const pin = {
        binding: "primary-vcs",
        repository: options.revisions.repositoryId,
        version: options.revisions.headRevision,
        viewDigest: options.revisions.viewDigest,
        kind: options.revisions.kind,
        proof: { id: "search-pin", kind: "vcs_pin", digest: pinDigest, byteLength: 0, mediaType: "application/json", scope: "search" },
      } as const;

      const tree = await options.source.listTree({ pin, root: req.pathPrefix ?? ".", limit: { currency: "USD", maxCalls: 500 } }, call);
      const fileEntries = tree.items.filter((e) => e.type === "file").slice(0, 100);
      const readRes = await options.source.readMany(
        { pin, items: fileEntries.map((e) => ({ path: e.path, objectId: e.objectId })), limit: { currency: "USD", maxBytes: 4 * 1024 * 1024 } },
        call,
      );

      const hits: { readonly path: string; readonly line: number; readonly preview: string }[] = [];
      const needle = req.query.toLowerCase();
      for (const item of readRes) {
        if (item.state !== "ok") continue;
        const text = options.readBody(item.value.id)?.toString("utf8") ?? "";
        const lines = text.split(/\r?\n/u);
        for (let i = 0; i < lines.length && hits.length < maxHits; i += 1) {
          if (lines[i]!.toLowerCase().includes(needle)) {
            hits.push({ path: item.path, line: i + 1, preview: lines[i]!.slice(0, 200) });
          }
        }
        if (hits.length >= maxHits) break;
      }

      const summary = JSON.stringify({ revision: options.revisions.headRevision, query: req.query, hits });
      yield {
        kind: "result",
        toolCallId: call.callId,
        contentRef: `search-${digestStructured(hits).slice(0, 16)}`,
        isError: false,
        summary: summary.slice(0, maxBytes),
      };
    },
    async cancel(toolCallId, call): Promise<Receipt> {
      return { id: toolCallId, operationId: call.operationId, state: "confirmed", at: Date.now(), digest: digestStructured({ toolCallId }) };
    },
  };
}

// ---------------------------------------------------------------------------
// 2. Controlled Web Search (`web_search`, aligned with pi-web-access constraints)
// ---------------------------------------------------------------------------

export type AllowedWebSearchProvider = "brave" | "exa" | "tavily" | "searxng";

export interface WebSearchResultItem {
  readonly title: string;
  readonly url: string;
  readonly snippet: string;
  readonly source: AllowedWebSearchProvider;
  readonly fetchedAt: number;
  readonly untrustedExternal: true;
}

export interface ControlledWebSearchConfig {
  readonly allowedProviders: readonly AllowedWebSearchProvider[];
  readonly executeProviderQuery: (
    provider: AllowedWebSearchProvider,
    query: string,
    limit: number,
    signal: AbortSignal,
  ) => Promise<readonly Omit<WebSearchResultItem, "source" | "fetchedAt" | "untrustedExternal">[]>;
  readonly now?: () => number;
}

const SENSITIVE_QUERY_RE = /\b(?:gh[pousr]_[A-Za-z0-9]{16,}|sk-[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16}|Bearer\s+\S+)\b/gu;

/**
 * Controlled `web_search` tool enforcing agent-execution.md security boundaries:
 * - Only accepts `{ query, limit, locale, providerHint, deadlineMs }`; rejects custom URLs/fetches!
 * - Strips potential secrets before dispatch; routes ONLY to bound allowlisted providers with fallback.
 * - Marks every result `untrustedExternal: true`.
 */
export function createControlledWebSearchTool(config: ControlledWebSearchConfig): ToolDefinition {
  const now = config.now ?? Date.now;
  const descriptor: ToolDescriptor = {
    name: BuiltinTool.WebSearch,
    version: "1.0.0",
    description: "Run a controlled public web search via allowlisted providers (no direct URL fetch).",
    inputSchema: {
      type: "object",
      required: ["query"],
      properties: {
        query: { type: "string" },
        limit: { type: "number" },
        locale: { type: "string" },
        providerHint: { type: "string", enum: ["brave", "exa", "tavily", "searxng"] },
        deadlineMs: { type: "number" },
      },
      additionalProperties: false,
    },
    effects: "read",
    capabilities: ["egress:web_search"],
    maxResultBytes: 32 * 1024,
    idempotent: true,
  };

  return {
    async describe() {
      return descriptor;
    },
    async *invoke(args, call): AsyncIterable<ToolEvent> {
      const req = (args ?? {}) as Record<string, unknown>;
      if ("url" in req || "fetchUrl" in req || "proxy" in req) {
        throw createSdkError(ErrorCode.Denied, "errors.web_search_direct_url_forbidden");
      }
      const rawQuery = typeof req["query"] === "string" ? req["query"].trim() : "";
      if (!rawQuery) throw createSdkError(ErrorCode.InvalidContract, "errors.web_search_query_required");
      const sanitizedQuery = rawQuery.replace(SENSITIVE_QUERY_RE, "").trim();
      if (!sanitizedQuery) throw createSdkError(ErrorCode.Denied, "errors.web_search_secret_only_query");

      const limit = Math.min(Math.max(typeof req["limit"] === "number" ? req["limit"] : 5, 1), 10);
      const hint = typeof req["providerHint"] === "string" ? (req["providerHint"] as AllowedWebSearchProvider) : undefined;
      if (hint && !config.allowedProviders.includes(hint)) {
        throw createSdkError(ErrorCode.Denied, "errors.web_search_provider_not_allowed", { args: { provider: hint } });
      }
      const ordered = hint
        ? [hint, ...config.allowedProviders.filter((p) => p !== hint)]
        : [...config.allowedProviders];

      let lastErr: unknown;
      for (const provider of ordered) {
        if (call.signal.aborted) throw createSdkError(ErrorCode.Cancelled, "errors.web_search_cancelled");
        try {
          const rawItems = await config.executeProviderQuery(provider, sanitizedQuery, limit, call.signal);
          const items: WebSearchResultItem[] = rawItems.slice(0, limit).map((it) => ({
            ...it,
            source: provider,
            fetchedAt: now(),
            untrustedExternal: true,
          }));
          const summary = JSON.stringify({ provider, query: sanitizedQuery, items });
          yield {
            kind: "result",
            toolCallId: call.callId,
            contentRef: `web-${digestStructured({ provider, sanitizedQuery }).slice(0, 16)}`,
            isError: false,
            summary,
          };
          return;
        } catch (err) {
          lastErr = err;
        }
      }
      throw createSdkError(ErrorCode.TransportError, "errors.web_search_all_providers_failed", { cause: lastErr });
    },
    async cancel(toolCallId, call): Promise<Receipt> {
      return { id: toolCallId, operationId: call.operationId, state: "confirmed", at: now(), digest: digestStructured({ toolCallId }) };
    },
  };
}

// ---------------------------------------------------------------------------
// 3. Governed MCP Connector (T12: pre-turn discovery, frozen catalog, cancel & shutdown)
// ---------------------------------------------------------------------------

export interface McpServerBackend {
  readonly protocolVersion?: string;
  listTools(): Promise<readonly ToolSpec[]>;
  invoke(method: string, args: unknown, signal: AbortSignal): Promise<unknown>;
  close?(): Promise<void>;
}

export function createGovernedMcpConnector(backends: ReadonlyMap<string, McpServerBackend>, now: () => number = Date.now): McpConnector {
  const initialized = new Map<string, { readonly binding: ServerBinding; readonly catalogDigest: string; readonly tools: readonly ToolSpec[]; readonly inFlight: Map<string, AbortController> }>();

  return {
    async initialize(binding): Promise<ServerCaps> {
      const backend = backends.get(binding.serverId);
      if (!backend) {
        throw createSdkError(ErrorCode.NotFound, "errors.mcp_server_not_registered", { args: { serverId: binding.serverId } });
      }
      const proto = backend.protocolVersion ?? MCP_PROTOCOL_VERSION;
      if (!binding.allowedProtocolVersions.includes(proto)) {
        throw createSdkError(ErrorCode.VersionMismatch, "errors.mcp_protocol_version_unsupported", { args: { protocolVersion: proto } });
      }
      const rawTools = await backend.listTools();
      // Reject duplicate tool names and enforce allowlist!
      const seenNames = new Set<string>();
      const filtered: ToolSpec[] = [];
      for (const tool of rawTools) {
        if (seenNames.has(tool.name) || seenNames.has(tool.canonicalId)) {
          throw createSdkError(ErrorCode.DuplicateRegistration, "errors.mcp_duplicate_tool", { args: { tool: tool.name } });
        }
        seenNames.add(tool.name);
        seenNames.add(tool.canonicalId);
        if (binding.toolAllowlist && !binding.toolAllowlist.includes(tool.name) && !binding.toolAllowlist.includes(tool.canonicalId)) {
          continue;
        }
        filtered.push(tool);
      }
      const catalogDigest = digestStructured(filtered.map((t) => ({ id: t.canonicalId, v: t.version, schema: t.inputSchema })));
      initialized.set(binding.serverId, { binding, catalogDigest, tools: filtered, inFlight: new Map() });
      return {
        serverId: binding.serverId,
        protocolVersion: proto,
        supportsToolsListChanged: false,
        supportsCancellation: true,
      };
    },

    async listTools(input): Promise<Page<ToolSpec>> {
      const state = initialized.get(input.server);
      if (!state) {
        throw createSdkError(ErrorCode.InvalidContract, "errors.mcp_not_initialized", { args: { server: input.server } });
      }
      return { items: state.tools, snapshot: state.catalogDigest, truncated: false };
    },

    async *invoke(input: ToolRequest, call): AsyncIterable<ToolEvent> {
      const state = initialized.get(input.server);
      const backend = backends.get(input.server);
      if (!state || !backend) {
        throw createSdkError(ErrorCode.InvalidContract, "errors.mcp_not_initialized", { args: { server: input.server } });
      }
      // Reject catalog drift mid-session! (T12)
      if (input.catalogDigest !== state.catalogDigest) {
        throw createSdkError(ErrorCode.Conflict, "errors.mcp_catalog_changed_mid_session");
      }
      const spec = state.tools.find((t) => t.name === input.method || t.canonicalId === input.method);
      if (!spec) {
        throw createSdkError(ErrorCode.Denied, "errors.mcp_tool_not_authorized", { args: { method: input.method } });
      }
      const ac = new AbortController();
      state.inFlight.set(input.requestId, ac);
      const combined = AbortSignal.any([call.signal, ac.signal]);
      try {
        const result = await backend.invoke(spec.name, input.args, combined);
        const serialized = JSON.stringify(result ?? {});
        const limitBytes = Math.min(input.maxBytes, state.binding.maxResponseBytes);
        if (Buffer.byteLength(serialized, "utf8") > limitBytes) {
          throw createSdkError(ErrorCode.FrameTooLarge, "errors.mcp_response_too_large", { args: { limitBytes } });
        }
        yield {
          kind: "result",
          toolCallId: input.toolCallId,
          contentRef: `mcp-${digestStructured({ req: input.requestId, serialized }).slice(0, 16)}`,
          isError: false,
          summary: serialized,
        };
      } finally {
        state.inFlight.delete(input.requestId);
      }
    },

    async cancel(input, call): Promise<Receipt> {
      const state = initialized.get(input.server);
      state?.inFlight.get(input.requestId)?.abort("mcp_cancelled");
      state?.inFlight.delete(input.requestId);
      return { id: `mcp-cancel-${input.requestId}`, operationId: call.operationId, state: "confirmed", at: now(), digest: digestStructured(input) };
    },

    async shutdown(server, call): Promise<Receipt> {
      const state = initialized.get(server);
      if (state) {
        for (const ac of state.inFlight.values()) ac.abort("mcp_shutdown");
        state.inFlight.clear();
        initialized.delete(server);
      }
      await backends.get(server)?.close?.();
      return { id: `mcp-shut-${server}`, operationId: call.operationId, state: "confirmed", at: now(), digest: digestStructured({ server }) };
    },
  };
}

export default definePlugin<{ readonly webSearch?: ControlledWebSearchConfig; readonly mcpBackends?: ReadonlyMap<string, McpServerBackend> }>({
  async activate(ctx) {
    if (ctx.config.webSearch) {
      ctx.provide(Port.ToolDefinition, "web-search" as ContributionId, createControlledWebSearchTool(ctx.config.webSearch));
    }
    if (ctx.config.mcpBackends) {
      ctx.provide(Port.McpConnector, "default" as ContributionId, createGovernedMcpConnector(ctx.config.mcpBackends));
    }
  },
});

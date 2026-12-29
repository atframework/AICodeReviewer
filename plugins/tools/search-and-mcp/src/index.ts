import {
  createSdkError,
  definePlugin,
  digestStructured,
  ErrorCode,
  Port,
  type ContributionId,
  type Receipt,
  type Call,
} from "@aicr/plugin-sdk";
import type { Entry, SourcePin } from "@aicr/plugin-sdk/agent-resources";
import type { RevisionSet, RevisionSource } from "@aicr/plugin-sdk/contracts/source";
import { BuiltinTool, CODE_SEARCH_HIT_LIMIT, type ToolDefinition, type ToolDescriptor, type ToolProvider } from "@aicr/plugin-sdk/contracts/tool";
import type { ToolEvent } from "@aicr/plugin-sdk/mcp";

import { createGovernedMcpConnector, type McpServerBackend } from "./connector.js";

export { createGovernedMcpConnector, type McpServerBackend } from "./connector.js";

export {
  createOfficialMcpBackend,
  createOfficialStdioMcpBackend,
  type OfficialMcpOptions,
  type OfficialStdioMcpOptions,
} from "./mcp-client.js";
export { addReadOnlyMcpTools } from "./review-tools.js";
export { createPiWebSearchBackend } from "./pi-web-search.js";

// ---------------------------------------------------------------------------
// 1. Pinned Repository Code Search (`aicr.search_code`)
// ---------------------------------------------------------------------------

export interface CodeSearchToolOptions {
  readonly source: Pick<RevisionSource, "listTree" | "readMany">;
  readonly revisions: RevisionSet;
  readonly readBody: (bodyId: string) => Buffer | undefined;
  readonly maxResultBytes?: number;
  readonly index?: {
    readonly assertAccess: (call: Call) => void;
    readonly findCandidates: (request: { readonly query: string; readonly pathPrefix?: string; readonly maxHits: number }, call: Call) => Promise<readonly string[]>;
    readonly statMany: RevisionSource["statMany"];
  };
}

const SEARCH_FILE_PAGE_SIZE = 256;
const SEARCH_PAGE_BYTES = 16 * 1024 * 1024;

async function readFiles(options: CodeSearchToolOptions, pin: SourcePin, entries: readonly Entry[], call: Call) {
  const readRes = await options.source.readMany(
    { pin, items: entries.map(({ path, objectId }) => ({ path, objectId })), limit: { currency: "USD", maxBytes: SEARCH_PAGE_BYTES } },
    call,
  );
  // Body references are consumable. Drain the whole page once, including
  // on a late cancellation or a mismatched response.
  const files = readRes.map(item => ({ path: item.path, bytes: item.state === "ok" ? options.readBody(item.value.id) : undefined }));
  call.signal.throwIfAborted();
  const remainingPaths = new Set(entries.map(({ path }) => path));
  for (const item of readRes) {
    if (!remainingPaths.delete(item.path) || (item.state === "ok" &&
        ((item.value.path !== undefined && item.value.path !== item.path) ||
        (item.value.revision !== undefined && item.value.revision !== pin.version)))) {
      throw createSdkError(ErrorCode.Conflict, "errors.search_unexpected_read_scope");
    }
  }
  return { files, fileReadGaps: remainingPaths.size + files.filter(file => !file.bytes).length };
}

function scanFiles({ files, fileReadGaps }: Awaited<ReturnType<typeof readFiles>>, query: string, maxHits: number) {
  const hits: { readonly path: string; readonly line: number; readonly preview: string }[] = [];
  const needle = query.toLowerCase();
  let filesExamined = 0;
  for (const { path, bytes } of files) {
    if (hits.length >= maxHits) break;
    if (!bytes || bytes.includes(0)) continue;
    filesExamined++;
    const lines = bytes.toString("utf8").split(/\r?\n/u);
    for (let i = 0; i < lines.length && hits.length < maxHits; i += 1) {
      if (lines[i]!.toLowerCase().includes(needle)) hits.push({ path, line: i + 1, preview: lines[i]!.slice(0, 200) });
    }
  }
  return { hits, filesExamined, fileReadGaps };
}

export function createPinnedCodeSearchTool(options: CodeSearchToolOptions): ToolDefinition {
  const maxBytes = options.maxResultBytes ?? 64 * 1024;
  async function readPage(pin: SourcePin, root: string, cursor: string | undefined, call: Call) {
    const tree = await options.source.listTree({ pin, root, ...(cursor !== undefined ? { cursor } : {}),
      limit: { currency: "USD", maxCalls: SEARCH_FILE_PAGE_SIZE },
    }, call);
    if (tree.snapshot !== pin.version) throw createSdkError(ErrorCode.Conflict, "errors.search_revision_changed");
    const page = await readFiles(options, pin, tree.items.filter(entry => entry.type === "file"), call);
    return { ...page, truncated: tree.truncated, next: tree.next };
  }

  // Several searches in one agent turn often differ only in the needle. Share
  // only in-flight pages of immutable Git commits and submitted P4 changes.
  type Flight = { page: ReturnType<typeof readPage>; controller: AbortController; readers: number };
  const pending = new Map<string, Flight>();
  async function pageFor(pin: SourcePin, root: string, cursor: string | undefined, call: Call) {
    call.signal.throwIfAborted();
    const fixed = pin.kind === "p4" && /^@[1-9]\d*$/u.test(pin.version) ||
      pin.kind === "git" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(pin.version);
    if (!fixed) return readPage(pin, root, cursor, call);
    const { signal: parent, ...scope } = call.scope;
    const reader = parent === call.signal ? parent : AbortSignal.any([parent, call.signal]);
    reader.throwIfAborted();
    const key = digestStructured([pin, root, cursor, scope, call.permissionHandle, call.fence, call.queueLease, call.attemptId, call.deadlineMs]);
    let flight = pending.get(key);
    if (!flight) {
      const controller = new AbortController();
      const signal = controller.signal;
      const page = readPage(pin, root, cursor, { ...call, signal, scope: { ...scope, signal } }).finally(() => {
        if (pending.get(key)?.controller === controller) pending.delete(key);
      });
      flight = { page, controller, readers: 0 };
      pending.set(key, flight);
    }
    flight.readers++;
    let abort!: () => void;
    const cancelled = new Promise<never>((_, reject) => { abort = () => reject(reader.reason); });
    if (reader.aborted) abort();
    else reader.addEventListener("abort", abort, { once: true });
    try {
      const page = await Promise.race([flight.page, cancelled]);
      reader.throwIfAborted();
      return page;
    } finally {
      reader.removeEventListener("abort", abort);
      if (--flight.readers === 0 && pending.get(key) === flight) {
        pending.delete(key);
        flight.controller.abort();
      }
    }
  }
  const descriptor: ToolDescriptor = {
    name: BuiltinTool.SearchCode,
    version: "1.0.0",
    description: "Search text at the pinned revision. Index hits are checked against source. Follow nextCursor or narrow the path for more coverage.",
    inputSchema: {
      type: "object",
      required: ["query"],
      properties: {
        query: { type: "string" },
        pathPrefix: { type: "string" },
        maxHits: { type: "integer", minimum: 1, maximum: CODE_SEARCH_HIT_LIMIT.Max },
        cursor: { type: "string", pattern: "^[0-9]+$" },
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
      options.index?.assertAccess(call);
      const req = (args ?? {}) as { readonly query?: string; readonly pathPrefix?: string; readonly maxHits?: number; readonly cursor?: string };
      if (typeof req.query !== "string" || !req.query.trim() || Buffer.byteLength(req.query) > 2048) {
        throw createSdkError(ErrorCode.InvalidContract, "errors.search_query_required");
      }
      const maxHits = req.maxHits ?? CODE_SEARCH_HIT_LIMIT.Default;
      if (!Number.isSafeInteger(maxHits) || maxHits < 1 || maxHits > CODE_SEARCH_HIT_LIMIT.Max ||
          (req.cursor !== undefined && (typeof req.cursor !== "string" || !/^\d{1,12}$/u.test(req.cursor))) ||
          (req.pathPrefix !== undefined && (typeof req.pathPrefix !== "string" || Buffer.byteLength(req.pathPrefix) > 2048))) {
        throw createSdkError(ErrorCode.InvalidContract, "errors.search_scope_invalid");
      }
      const pinDigest = digestStructured({ repo: options.revisions.repositoryId, rev: options.revisions.headRevision });
      const pin = {
        binding: "primary-vcs",
        repository: options.revisions.repositoryId,
        ...(options.revisions.repositoryPath ? { repositoryPath: options.revisions.repositoryPath } : {}),
        version: options.revisions.headRevision,
        viewDigest: options.revisions.viewDigest,
        kind: options.revisions.kind,
        proof: { id: "search-pin", kind: "vcs_pin", digest: pinDigest, byteLength: 0, mediaType: "application/json", scope: "search" },
      } as const;

      let indexed: ReturnType<typeof scanFiles> | undefined;
      if (options.index && req.cursor === undefined) {
        const paths = await options.index.findCandidates({
          query: req.query, maxHits, ...(req.pathPrefix !== undefined ? { pathPrefix: req.pathPrefix } : {}),
        }, call);
        if (paths.length) {
          const stats = await options.index.statMany({ pin, paths, limit: { currency: "USD", maxCalls: maxHits } }, call);
          const entries = stats.flatMap((item) =>
            item.state === "ok" && item.value.type === "file" && item.value.path === item.path && paths.includes(item.path) ? [item.value] : []);
          indexed = scanFiles(await readFiles(options, pin, entries, call), req.query, maxHits);
        }
      }
      // Git archives can intentionally exclude paths. A positive candidate is a
      // shortcut and the cursor starts the authoritative VCS search.
      let result: ReturnType<typeof scanFiles> & { backend: string; truncated: boolean; nextCursor?: string };
      if (indexed?.hits.length) {
        result = { ...indexed, backend: "tgrep", truncated: true, nextCursor: "0" };
      } else {
        const tree = await pageFor(pin, req.pathPrefix ?? ".", req.cursor, call);
        const scan = scanFiles(tree, req.query, maxHits);
        result = { ...scan, backend: "vcs", truncated: tree.truncated || scan.fileReadGaps > 0 || scan.hits.length >= maxHits,
          ...(tree.next !== undefined ? { nextCursor: tree.next } : {}) };
      }
      const summary = JSON.stringify({ revision: pin.version, query: req.query, ...result });
      options.index?.assertAccess(call);
      yield {
        kind: "result",
        toolCallId: call.callId,
        contentRef: `search-${digestStructured(summary).slice(0, 16)}`,
        isError: false,
        summary: Buffer.byteLength(summary) <= maxBytes ? summary : JSON.stringify({
          revision: options.revisions.headRevision, hits: [], truncated: true, reasonCode: "search_result_too_large",
        }),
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
  ) => Promise<readonly Omit<WebSearchResultItem, "source" | "fetchedAt" | "untrustedExternal">[] | string>;
  readonly now?: () => number;
  readonly beforeRequest?: (call: Call) => Promise<void>;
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
      if (!args || typeof args !== "object" || Array.isArray(args)) throw createSdkError(ErrorCode.InvalidContract, "errors.web_search_query_required");
      const req = args as Record<string, unknown>;
      if ("url" in req || "fetchUrl" in req || "proxy" in req) {
        throw createSdkError(ErrorCode.Denied, "errors.web_search_direct_url_forbidden");
      }
      const rawQuery = typeof req["query"] === "string" ? req["query"].trim() : "";
      if (!rawQuery) throw createSdkError(ErrorCode.InvalidContract, "errors.web_search_query_required");
      if (Buffer.byteLength(rawQuery) > 2048) throw createSdkError(ErrorCode.QuotaExceeded, "errors.web_search_query_too_long");
      const sanitizedQuery = rawQuery.replace(SENSITIVE_QUERY_RE, "").trim();
      if (!sanitizedQuery) throw createSdkError(ErrorCode.Denied, "errors.web_search_secret_only_query");

      const requestedLimit = req["limit"] ?? 5;
      if (typeof requestedLimit !== "number" || !Number.isSafeInteger(requestedLimit)) {
        throw createSdkError(ErrorCode.InvalidContract, "errors.web_search_limit_invalid");
      }
      const limit = Math.min(Math.max(requestedLimit, 1), 10);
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
          await config.beforeRequest?.(call);
          const rawItems = await config.executeProviderQuery(provider, sanitizedQuery, limit, call.signal);
          const summary = typeof rawItems === "string"
            ? JSON.stringify({ provider, query: sanitizedQuery, untrustedExternal: true, text: rawItems.slice(0, 4_500), truncated: rawItems.length > 4_500 })
            : JSON.stringify({ provider, query: sanitizedQuery, items: rawItems.slice(0, limit).map((item): WebSearchResultItem => ({
                ...item, source: provider, fetchedAt: now(), untrustedExternal: true,
              })) });
          yield {
            kind: "result",
            toolCallId: call.callId,
            contentRef: `web-${digestStructured({ provider, sanitizedQuery }).slice(0, 16)}`,
            isError: false,
            summary,
          };
          return;
        } catch (err) {
          call.signal.throwIfAborted();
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

export function addSearchTools(base: ToolProvider, definitions: readonly ToolDefinition[]): ToolProvider {
  if (!definitions.length) return base;
  return {
    async list(input, call) {
      const [page, additions] = await Promise.all([
        base.list(input, call), Promise.all(definitions.map((tool) => tool.describe(call))),
      ]);
      const items = [...page.items, ...additions];
      if (new Set(items.map(({ name }) => name)).size !== items.length) {
        throw createSdkError(ErrorCode.DuplicateRegistration, "errors.search_tool_duplicate");
      }
      return { ...page, items, snapshot: digestStructured(items) };
    },
    async resolve(input, call) {
      for (const tool of definitions) {
        const descriptor = await tool.describe(call);
        if (descriptor.name !== input.toolId) continue;
        if (descriptor.version !== input.version) throw createSdkError(ErrorCode.VersionMismatch, "errors.search_tool_version_changed");
        return tool;
      }
      return base.resolve(input, call);
    },
    dispose: (session, call) => base.dispose(session, call),
  };
}

// ---------------------------------------------------------------------------
// 3. Governed MCP Connector (T12: pre-turn discovery, frozen catalog, cancel & shutdown)
// ---------------------------------------------------------------------------

export default definePlugin<{
  readonly codeSearch?: CodeSearchToolOptions;
  readonly webSearch?: ControlledWebSearchConfig;
  readonly mcpBackends?: ReadonlyMap<string, McpServerBackend>;
}>({
  async activate(ctx) {
    if (ctx.config.codeSearch) {
      ctx.provide(Port.ToolDefinition, "search-code" as ContributionId, createPinnedCodeSearchTool(ctx.config.codeSearch));
    }
    if (ctx.config.webSearch) {
      ctx.provide(Port.ToolDefinition, "web-search" as ContributionId, createControlledWebSearchTool(ctx.config.webSearch));
    }
    if (ctx.config.mcpBackends) {
      ctx.provide(Port.McpConnector, "default" as ContributionId, createGovernedMcpConnector(ctx.config.mcpBackends));
    }
  },
});

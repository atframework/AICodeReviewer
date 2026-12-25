import { createSdkError, digestStructured, ErrorCode, type Call, type Page, type Receipt } from "@aicr/plugin-sdk";
import {
  MCP_PROTOCOL_VERSION, type McpConnector, type ServerBinding, type ServerCaps, type ToolEvent, type ToolRequest, type ToolSpec,
} from "@aicr/plugin-sdk/mcp";

export interface McpServerBackend {
  readonly protocolVersion?: string;
  readonly supportsToolsListChanged?: boolean;
  connect?(call: Call): Promise<void>;
  listTools(): Promise<readonly ToolSpec[]>;
  invoke(method: string, args: unknown, signal: AbortSignal): Promise<unknown>;
  close?(): Promise<void>;
}

export function createGovernedMcpConnector(backends: ReadonlyMap<string, McpServerBackend>, now: () => number = Date.now): McpConnector {
  const initialized = new Map<string, { readonly binding: ServerBinding; readonly catalogDigest: string; readonly tools: readonly ToolSpec[]; readonly inFlight: Map<string, AbortController> }>();
  let workspace: string | undefined;
  function authorize(call: Call) {
    const current = call.scope.workspaceUid ?? call.scope.workspaceId;
    if (workspace !== undefined && workspace !== current) throw createSdkError(ErrorCode.Denied, "errors.mcp_workspace_denied");
    return current;
  }

  return {
    async initialize(binding, call): Promise<ServerCaps> {
      workspace = authorize(call);
      const backend = backends.get(binding.serverId);
      if (!backend) {
        throw createSdkError(ErrorCode.NotFound, "errors.mcp_server_not_registered", { args: { serverId: binding.serverId } });
      }
      await backend.connect?.(call);
      const proto = backend.protocolVersion ?? MCP_PROTOCOL_VERSION;
      if (!binding.allowedProtocolVersions.includes(proto)) {
        await backend.close?.();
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
        supportsToolsListChanged: backend.supportsToolsListChanged ?? false,
        supportsCancellation: true,
      };
    },

    async listTools(input, call): Promise<Page<ToolSpec>> {
      authorize(call);
      const state = initialized.get(input.server);
      if (!state) {
        throw createSdkError(ErrorCode.InvalidContract, "errors.mcp_not_initialized", { args: { server: input.server } });
      }
      return { items: state.tools, snapshot: state.catalogDigest, truncated: false };
    },

    async *invoke(input: ToolRequest, call): AsyncIterable<ToolEvent> {
      authorize(call);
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
      if (input.effect !== spec.effect || state.inFlight.has(input.requestId)) {
        throw createSdkError(ErrorCode.InvalidContract, "errors.mcp_tool_request_mismatch");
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
          isError: !!result && typeof result === "object" && "isError" in result && result.isError === true,
          summary: serialized,
        };
      } finally {
        state.inFlight.delete(input.requestId);
      }
    },

    async cancel(input, call): Promise<Receipt> {
      authorize(call);
      const state = initialized.get(input.server);
      state?.inFlight.get(input.requestId)?.abort("mcp_cancelled");
      state?.inFlight.delete(input.requestId);
      return { id: `mcp-cancel-${input.requestId}`, operationId: call.operationId, state: "confirmed", at: now(), digest: digestStructured(input) };
    },

    async shutdown(server, call): Promise<Receipt> {
      authorize(call);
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

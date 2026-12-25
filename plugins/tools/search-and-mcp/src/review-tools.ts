import { randomUUID } from "node:crypto";

import { createSdkError, digestStructured, ErrorCode, type Call } from "@aicr/plugin-sdk";
import type { ToolDescriptor, ToolProvider } from "@aicr/plugin-sdk/contracts/tool";
import { MCP_PROTOCOL_VERSION } from "@aicr/plugin-sdk/mcp";

import { createGovernedMcpConnector } from "./connector.js";
import { createOfficialMcpBackend, type OfficialMcpOptions } from "./mcp-client.js";

interface ToolRoute {
  readonly server: string;
  readonly method: string;
  readonly catalogDigest: string;
  readonly descriptor: ToolDescriptor;
}

export function addReadOnlyMcpTools(base: ToolProvider, configs: readonly OfficialMcpOptions[]): ToolProvider {
  if (configs.length === 0) return base;
  const backends = new Map(configs.map((config) => [config.serverId, createOfficialMcpBackend(config)]));
  const connector = createGovernedMcpConnector(backends);
  const routes = new Map<string, ToolRoute>();
  let catalog: Promise<Awaited<ReturnType<ToolProvider["list"]>>> | undefined;

  async function load(sessionId: string, call: Call) {
    const local = await base.list({ sessionId }, call);
    const seen = new Set(local.items.map(({ name }) => name));
    try {
      for (const config of configs) {
        await connector.initialize({
          serverId: config.serverId, transport: "streamable_http", allowedProtocolVersions: [MCP_PROTOCOL_VERSION],
          toolAllowlist: [...config.approvedTools], maxResponseBytes: config.maxResponseBytes,
          allowRoots: false, allowSampling: false, allowElicitation: false,
        }, call);
        const remote = await connector.listTools({ server: config.serverId }, call);
        for (const spec of remote.items) {
          const label = `mcp_${config.serverId}_${spec.name}`.replace(/[^a-zA-Z0-9_-]/gu, "_");
          const name = label.length > 64 ? `${label.slice(0, 46)}_${digestStructured(spec.canonicalId).slice(0, 16)}` : label;
          if (seen.has(name)) throw createSdkError(ErrorCode.DuplicateRegistration, "errors.mcp_duplicate_alias");
          seen.add(name);
          const descriptor: ToolDescriptor = {
            name, version: spec.version, description: spec.description, inputSchema: spec.inputSchema,
            ...(spec.outputSchema ? { outputSchema: spec.outputSchema } : {}),
            effects: "read", capabilities: ["mcp:read"], maxResultBytes: config.maxResponseBytes, idempotent: true,
          };
          routes.set(name, { server: config.serverId, method: spec.name, catalogDigest: remote.snapshot, descriptor });
        }
      }
      const items = [...local.items, ...[...routes.values()].map(({ descriptor }) => descriptor)];
      return { items, snapshot: digestStructured([local.snapshot, items]), truncated: local.truncated };
    } catch (error) {
      await Promise.allSettled([...backends.values()].map((backend) => backend.close?.()));
      throw error;
    }
  }

  return {
    list(input, call) {
      return catalog ??= load(input.sessionId, call);
    },
    async resolve(input, call) {
      const route = routes.get(input.toolId);
      if (!route) return base.resolve(input, call);
      if (route.descriptor.version !== input.version) throw createSdkError(ErrorCode.Conflict, "errors.mcp_catalog_changed_mid_session");
      const requests = new Map<string, string>();
      return {
        async describe() { return route.descriptor; },
        async *invoke(args, toolCall) {
          const requestId = randomUUID();
          requests.set(toolCall.callId, requestId);
          try {
            yield* connector.invoke({
              server: route.server, method: route.method, args, catalogDigest: route.catalogDigest,
              toolCallId: toolCall.callId, requestId, effect: "read", maxBytes: route.descriptor.maxResultBytes,
            }, toolCall);
          } finally {
            requests.delete(toolCall.callId);
          }
        },
        cancel(toolCallId, toolCall) {
          const requestId = requests.get(toolCallId);
          if (!requestId) throw createSdkError(ErrorCode.NotFound, "errors.mcp_request_not_found");
          return connector.cancel({ server: route.server, requestId }, toolCall);
        },
      };
    },
    async dispose(sessionId, call) {
      await Promise.allSettled(configs.map(({ serverId }) => connector.shutdown(serverId, call)));
      return base.dispose(sessionId, call);
    },
  };
}

import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";
import type { McpToolApprovalRequest } from "pi-mcp-adapter/types";
import type { BuiltinToolDescriptor } from "./builtin-protocol.js";

// The vendor ships this entry as .ts, so importing its declarations would
// compile the vendor source with AICR's flags. Keep this narrow wire contract.
interface HostManagedTransport {
  start(): Promise<void>;
  close(): Promise<void>;
  send(message: { id?: string | number; method?: string; params?: Readonly<Record<string, unknown>> }): Promise<void>;
  onclose?: () => void;
  onmessage?: (message: { jsonrpc: "2.0"; id: string | number; result: unknown } |
    { jsonrpc: "2.0"; id: string | number; error: { code: number; message: string } }) => void;
}
type MakeMcpAdapter = (options: {
  servers: Record<string, { createTransport: () => HostManagedTransport }>;
  onToolCall: (invocation: { dispatch(): Promise<unknown> }) => Promise<unknown>;
}) => { ready(): Promise<void>; close(): Promise<void>; extensionFactory: ExtensionFactory };
const SERVER_NAME = "aicr";
const APPROVAL_EVENT = "pi-mcp-adapter:tool-approval-request";

function builtinToolTransport(tools: ReadonlyMap<string, BuiltinToolDescriptor>,
  call: (name: string, input: unknown) => Promise<unknown>): HostManagedTransport {
  let open = false;
  const transport: HostManagedTransport = {
    async start() { open = true; },
    async close() {
      if (!open) return;
      open = false;
      transport.onclose?.();
    },
    async send(message) {
      if (!open) throw new Error("The AICR MCP transport is closed.");
      const id = message.id;
      if (id === undefined || message.method === undefined) return;
      // Resolve the request separately from send even when the host call is
      // slow, so the adapter can apply its own request timeout and abort.
      const dispatch = async () => {
        switch (message.method) {
          case "initialize":
            return { protocolVersion: message.params?.protocolVersion, serverInfo: { name: "AICR tools", version: "1" },
              capabilities: { tools: {} } };
          case "tools/list":
            return { tools: [...tools].map(([name, tool]) => ({
              name, description: tool.description, inputSchema: { ...tool.inputSchema, type: "object" },
            })) };
          case "tools/call": {
            const tool = typeof message.params?.name === "string" ? tools.get(message.params.name) : undefined;
            if (!tool) throw new Error("Unknown AICR tool.");
            const result = await call(tool.name, message.params?.arguments);
            return { content: [{ type: "text", text: typeof result === "string" ? result : JSON.stringify(result ?? null) }] };
          }
          default: throw new Error("Unsupported built-in MCP method.");
        }
      };
      void dispatch().then(result => {
        if (open) transport.onmessage?.({ jsonrpc: "2.0", id, result });
      }, () => {
        if (open) transport.onmessage?.({ jsonrpc: "2.0", id, error: { code: -32603, message: "The AICR tool could not complete." } });
      });
    },
  };
  return transport;
}

/** Freeze the run's host-authorized tools before Pi exposes them to the model. */
export async function openBuiltinMcp(descriptors: readonly BuiltinToolDescriptor[],
  call: (name: string, input: unknown) => Promise<unknown>): Promise<{ factory: ExtensionFactory; close: () => Promise<void> }> {
  const tools = new Map(descriptors.map(tool => [tool.name.replace(/^aicr\./u, ""), tool]));
  if (tools.size !== descriptors.length || !descriptors.every(tool => /^aicr\.[a-z0-9_]+$/u.test(tool.name))) {
    throw new Error("Invalid built-in MCP tool catalog.");
  }
  // Pi's published package exposes this SDK entry as TypeScript.
  const loader = createJiti(import.meta.url, { fsCache: false });
  const { createHostManagedMcpAdapter } = await loader.import<{ createHostManagedMcpAdapter: MakeMcpAdapter }>(
    "pi-mcp-adapter/host-managed",
  );
  const adapter = createHostManagedMcpAdapter({
    servers: { [SERVER_NAME]: { createTransport: () => builtinToolTransport(tools, call) } },
    onToolCall: invocation => invocation.dispatch(),
  });
  await adapter.ready();
  return { close: adapter.close, factory: pi => {
    pi.events.on(APPROVAL_EVENT, (event: unknown) => {
      const request = event as McpToolApprovalRequest;
      if (request?.serverName === SERVER_NAME && request.origin === "direct" && tools.has(request.originalToolName)) {
        request.claim(() => "allow_once");
      }
    });
    adapter.extensionFactory(pi);
  } };
}

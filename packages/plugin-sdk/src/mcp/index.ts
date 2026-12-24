import { z } from "zod";

import type { Call, Page, Receipt } from "../schemas/index.js";

export const MCP_PROTOCOL_VERSION = "2025-11-25" as const;

export const serverBindingSchema = z.object({
  serverId: z.string().min(1),
  transport: z.enum(["stdio", "streamable_http"]),
  allowedProtocolVersions: z.array(z.string().min(1)).min(1),
  toolAllowlist: z.array(z.string().min(1)).optional(),
  maxResponseBytes: z.number().int().positive().default(1_048_576),
  allowSampling: z.boolean().default(false),
  allowRoots: z.boolean().default(false),
  allowElicitation: z.boolean().default(false),
}).strict();

export type ServerBinding = z.infer<typeof serverBindingSchema>;

export interface ServerCaps {
  readonly serverId: string;
  readonly protocolVersion: string;
  readonly supportsToolsListChanged: boolean;
  readonly supportsCancellation: boolean;
}

export interface ToolSpec {
  readonly name: string;
  readonly canonicalId: string;
  readonly version: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
  readonly outputSchema?: Record<string, unknown>;
  readonly effect: "read" | "write";
  readonly idempotent?: boolean;
}

export interface ToolRequest {
  readonly server: string;
  readonly catalogDigest: string;
  readonly method: string;
  readonly toolCallId: string;
  readonly requestId: string;
  readonly args: unknown;
  readonly effect: "read" | "write";
  readonly maxBytes: number;
}

export type ToolEvent =
  | { readonly kind: "progress"; readonly toolCallId: string; readonly seq: number; readonly message: string }
  | {
      readonly kind: "result";
      readonly toolCallId: string;
      readonly contentRef: string;
      readonly structuredRef?: string;
      readonly isError: boolean;
      readonly summary: string;
    };

export interface McpConnector {
  initialize(input: ServerBinding, call: Call): Promise<ServerCaps>;
  listTools(input: { readonly server: string; readonly cursor?: string }, call: Call): Promise<Page<ToolSpec>>;
  invoke(input: ToolRequest, call: Call): AsyncIterable<ToolEvent>;
  cancel(input: { readonly server: string; readonly requestId: string }, call: Call): Promise<Receipt>;
  shutdown(server: string, call: Call): Promise<Receipt>;
}

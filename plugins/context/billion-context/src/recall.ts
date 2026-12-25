import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { createSdkError, digestStructured, ErrorCode, type Call } from "@aicr/plugin-sdk";
import type { ToolDescriptor, ToolProvider } from "@aicr/plugin-sdk/contracts/tool";
import type { BcpBlockV1 } from "billion-context-pi/contract";

import { isBillionContextSidecar, searchBillionContextBlocks } from "./upstream.js";

export const BillionContextTool = {
  Compress: "compress",
  Decompress: "decompress",
  Search: "search_context",
  Status: "acp_status",
} as const;

const VERSION = "1";
const PAGE_CHARACTERS = 4_096;
const receipt = (id: string, call: Call) => ({
  id, operationId: call.operationId, state: "confirmed" as const, at: Date.now(), digest: digestStructured(id),
});
const descriptor = (name: string, description: string, properties: Record<string, object>, required: readonly string[]): ToolDescriptor => ({
  name, version: VERSION, description, inputSchema: { type: "object", properties, required, additionalProperties: false },
  effects: "read", capabilities: [], maxResultBytes: 32_768, idempotent: true,
});

const tools = [
  descriptor(BillionContextTool.Search, "Search summaries of older approved blocks in this conversation.", { query: { type: "string", minLength: 1, maxLength: 512 } }, ["query"]),
  descriptor(BillionContextTool.Decompress, "Read a page from an approved block in this conversation without changing the current context.", {
    blockId: { type: "string", minLength: 1, maxLength: 128 }, offset: { type: "integer", minimum: 0 },
  }, ["blockId"]),
  descriptor(BillionContextTool.Status, "List currently available blocks in this conversation.", {}, []),
] as const;

function blocksIn(branch: readonly SessionEntry[]) {
  const edited = new Set(branch.flatMap((entry) => entry.type === "context_edit" ? [entry.targetId] : []));
  const result = [];
  for (const entry of branch) {
    if (entry.type !== "compaction" || !entry.details || typeof entry.details !== "object") continue;
    const sidecar = (entry.details as { readonly billionContext?: unknown }).billionContext;
    if (!isBillionContextSidecar(sidecar)) continue;
    // Later summaries can depend on this block as well. Keep only the prefix
    // whose source entries are still valid on the active branch.
    if (sidecar.blocks.some(({ effectiveMessageIds }) => effectiveMessageIds.some((id) => edited.has(id)))) break;
    for (const block of sidecar.blocks) {
      if (block.active) result.push({ id: `${entry.id}/${block.blockId}`, block });
    }
  }
  return result;
}

function recoverText(branch: readonly SessionEntry[], block: BcpBlockV1, offset: number) {
  const entries = new Map(branch.filter((entry) => entry.type === "message").map((entry) => [entry.id, entry.message]));
  const body = block.effectiveMessageIds.map((id) => {
    const message = entries.get(id);
    if (!message || !["user", "assistant", "toolResult"].includes(message.role) || !("content" in message)) {
      throw createSdkError(ErrorCode.Denied, "errors.billion_context_source_unavailable");
    }
    const text = typeof message.content === "string" ? message.content :
      message.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n");
    return `${message.role}\n${text}`;
  }).join("\n\n");
  if (offset > body.length) throw createSdkError(ErrorCode.InvalidContract, "errors.billion_context_offset_invalid");
  const text = body.slice(offset, offset + PAGE_CHARACTERS);
  return { text, ...(offset + text.length < body.length ? { nextOffset: offset + text.length } : {}) };
}

/** Only the authorized Pi node can read messages referenced by an ancestor block. */
export function createBillionContextRecallTools(
  getBranch: () => readonly SessionEntry[],
  authorize: (call: Call) => Promise<void>,
  requestCompaction?: (call: Call) => boolean,
): ToolProvider {
  const catalogue = requestCompaction ? [...tools, {
    ...descriptor(BillionContextTool.Compress, "Ask the host to compact older context after this tool batch is complete.", {}, []),
    effects: "stage" as const,
  }] : tools;
  return {
    async list() { return { items: catalogue, snapshot: VERSION, truncated: false }; },
    async resolve({ toolId, version }) {
      const tool = catalogue.find(({ name }) => name === toolId);
      if (!tool || version !== VERSION) throw createSdkError(ErrorCode.NotFound, "errors.billion_context_tool_not_found");
      return {
        async describe() { return tool; },
        async *invoke(args, call) {
          await authorize(call);
          if (toolId === BillionContextTool.Compress) {
            if (!args || typeof args !== "object" || Array.isArray(args) || Object.keys(args).length) {
              throw createSdkError(ErrorCode.InvalidContract, "errors.billion_context_compression_arguments");
            }
            const summary = JSON.stringify({ state: requestCompaction?.(call) ? "requested" : "unavailable" });
            yield { kind: "result", toolCallId: call.callId, contentRef: digestStructured(summary), summary, isError: false } as const;
            return;
          }
          const branch = getBranch();
          const blocks = blocksIn(branch);
          const params = (args ?? {}) as { query?: unknown; blockId?: unknown; offset?: unknown };
          let result: unknown;
          if (toolId === BillionContextTool.Search) {
            if (typeof params.query !== "string" || !params.query.trim() || params.query.length > 512) {
              throw createSdkError(ErrorCode.InvalidContract, "errors.billion_context_query_invalid");
            }
            const found = await searchBillionContextBlocks(blocks.map(({ block }) => block), params.query, call.signal);
            result = found.map((index) => ({ blockId: blocks[index]!.id, summary: blocks[index]!.block.summary.slice(0, 500) }));
          } else if (toolId === BillionContextTool.Decompress) {
            const selected = blocks.find(({ id }) => id === params.blockId);
            if (!selected) throw createSdkError(ErrorCode.NotFound, "errors.billion_context_block_not_found");
            const offset = params.offset ?? 0;
            if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) {
              throw createSdkError(ErrorCode.InvalidContract, "errors.billion_context_offset_invalid");
            }
            result = { blockId: selected.id, ...recoverText(branch, selected.block, offset) };
          } else {
            result = blocks.slice(-32).map(({ id, block }) => ({ blockId: id, messages: block.effectiveMessageIds.length, tokens: block.compressedTokens }));
          }
          await authorize(call);
          const summary = JSON.stringify(result);
          yield { kind: "result", toolCallId: call.callId, contentRef: digestStructured(summary), summary, isError: false } as const;
        },
        async cancel(id, call) { return receipt(id, call); },
      };
    },
    async dispose(sessionId, call) { return receipt(sessionId, call); },
  };
}

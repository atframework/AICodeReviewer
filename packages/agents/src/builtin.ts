import { createHash } from "node:crypto";
import type { ContextEvent } from "@earendil-works/pi-coding-agent";
import { access } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { AgentAdapter, AgentCompactionOptions } from "./types.js";

export const BUILTIN_WORKER_CONTAINER_PATH = "/app/packages/agents/dist/builtin-worker.js";
export const BUILTIN_AGENT_DIR_NAME = ".pi-agent";

export function builtinCompactionThreshold(contextWindow: number, policy?: AgentCompactionOptions): number {
  return Math.max(1, Math.min(contextWindow, policy?.thresholdTokens ?? 256 * 1024,
    Math.floor(contextWindow * (policy?.thresholdPercent ?? 75) / 100)));
}

// Shorten only byte-identical, successful reads still present in this model context.
// Keep the first response intact for source verification and prefix cache reuse.
export function compactBuiltinReads(messages: ContextEvent["messages"]): ContextEvent["messages"] {
  const tools = new Set(["aicr_get_review_context", "aicr_get_review_commits", "aicr_fetch_more_context", "aicr_search_code"]);
  const calls = new Map<string, string>();
  const seen = new Map<string, number>();
  return messages.map((message, index) => {
    if (message.role === "assistant") {
      for (const item of message.content) {
        if (item.type === "toolCall" && tools.has(item.name)) calls.set(item.id, JSON.stringify([item.name, item.arguments]));
      }
    }
    if (message.role !== "toolResult" || message.isError || !tools.has(message.toolName) || message.content.length !== 1) return message;
    const call = calls.get(message.toolCallId);
    const content = message.content[0];
    if (!call || content?.type !== "text" || content.text.length < 256) return message;
    const key = createHash("sha256").update(call).update("\0").update(content.text).digest("hex");
    const prior = seen.get(key);
    if (prior === undefined) {
      seen.set(key, index + 1);
      return message;
    }
    return { ...message, content: [{ type: "text" as const,
      text: "Identical read. Reuse the full result of " + message.toolName + " at message " + prior + " in this context." }] };
  });
}

export function builtinSettlementSucceeded(settled: boolean, aborted: boolean, stopReason: string | undefined): boolean {
  return settled && !aborted && stopReason !== "aborted" && stopReason !== "error";
}

export function builtinCompactionReserve(contextWindow: number, triggerTokens: number, maxOutputTokens: number): number {
  return Math.max(1, contextWindow - triggerTokens + 1, maxOutputTokens);
}

export function builtinRequestExceedsContext(serialized: string, contextWindow: number, maxOutputTokens: number): boolean {
  // The worker already bounds frames to 16 MiB. Counting the exact UTF-8 payload
  // gives a deterministic, conservative pre-transport estimate without another
  // provider-specific tokenizer or an unbounded message traversal.
  const inputTokens = Math.ceil(Buffer.byteLength(serialized, "utf8") / 4);
  return inputTokens + maxOutputTokens > contextWindow;
}

export function createBuiltinAgentAdapter(): AgentAdapter {
  const worker = fileURLToPath(new URL("../dist/builtin-worker.js", import.meta.url));
  return {
    kind: "builtin",
    async detect() {
      const available = await access(worker).then(() => true, () => false);
      return { available, binary: process.execPath };
    },
    buildCommand() {
      return ["node", worker];
    },
    async materializeConfig(_model, workingDir) {
      return { configFiles: new Map(), envVars: { PI_OFFLINE: "1", JITI_FS_CACHE: "0" }, workingDir };
    },
  };
}

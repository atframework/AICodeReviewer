import { access } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { AgentAdapter, AgentCompactionOptions } from "./types.js";

export const BUILTIN_WORKER_CONTAINER_PATH = "/app/packages/agents/dist/builtin-worker.js";

export function builtinCompactionThreshold(contextWindow: number, policy?: AgentCompactionOptions): number {
  return Math.max(1, Math.min(contextWindow, policy?.thresholdTokens ?? 256 * 1024,
    Math.floor(contextWindow * (policy?.thresholdPercent ?? 75) / 100)));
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

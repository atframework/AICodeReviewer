import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { createAgentAdapter } from "@aicr/agents";
import type { SandboxBackend } from "@aicr/sandbox";
import { runBuiltinAgentProcess } from "./builtin-agent-process.js";

const adapter = createAgentAdapter({ kind: "builtin" });
type ProcessInput = Parameters<typeof runBuiltinAgentProcess>[0];
export async function runBuiltinTaskSession(options: Omit<ProcessInput, "sandbox" | "spawn"> & {
  readonly scratchRoot: string;
  readonly makeSandbox: () => SandboxBackend | Promise<SandboxBackend>;
  readonly signal: AbortSignal;
}) {
  const { scratchRoot, makeSandbox, signal, ...input } = options;
  const cwd = await mkdtemp(join(scratchRoot, "step-"));
  try {
    const sandbox = await makeSandbox();
    try {
      await sandbox.materializeFs({ agentDir: cwd, tmpDir: join(cwd, "tmp") });
      const agentDir = sandbox.kind === "native" ? join(cwd, "pi") : "/workspace/agent/pi";
      return await runBuiltinAgentProcess({ ...input, sandbox,
        spawn: { cwd, signal, timeoutMs: 90_000, command: adapter.buildCommand(input.task, { task: input.task, workingDir: cwd }),
          env: { PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1", JITI_FS_CACHE: "0" } } });
    } finally {
      await sandbox.teardown();
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

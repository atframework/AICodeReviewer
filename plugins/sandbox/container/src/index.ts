import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";

import {
  createSdkError,
  definePlugin,
  digestStructured,
  ErrorCode,
  Port,
  type ContributionId,
  type Receipt,
} from "@aicr/plugin-sdk";
import type {
  ProcessEvent,
  Sandbox,
  SandboxCaps,
  SandboxProfile,
  SandboxRef,
} from "@aicr/plugin-sdk/contracts/source";

export type ContainerEngine = "docker" | "podman";

export interface ContainerExecResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | null;
}

export type ContainerExecRunner = (
  engine: ContainerEngine,
  args: readonly string[],
  options?: { readonly timeoutMs?: number; readonly signal?: AbortSignal },
) => Promise<ContainerExecResult>;

export interface ContainerSandboxConfig {
  readonly engine?: ContainerEngine;
  readonly image?: string;
  readonly allowedPrograms?: readonly string[];
  readonly runner?: ContainerExecRunner;
  readonly now?: () => number;
}

const DEFAULT_ALLOWED_PROGRAMS = ["node", "git", "rg", "tgrep", "sh"];
const DEFAULT_IMAGE = "aicr-sandbox:latest";

async function defaultContainerRunner(
  engine: ContainerEngine,
  args: readonly string[],
  options?: { readonly timeoutMs?: number; readonly signal?: AbortSignal },
): Promise<ContainerExecResult> {
  return new Promise((resolvePromise) => {
    const child = spawn(engine, [...args], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      options?.signal?.removeEventListener("abort", onAbort);
      resolvePromise({ stdout, stderr, exitCode });
    };
    const onAbort = () => child.kill("SIGKILL");
    child.stdout.on("data", (d: Buffer) => { stdout += d.toString("utf8"); });
    child.stderr.on("data", (d: Buffer) => { stderr += d.toString("utf8"); });
    child.on("error", () => finish(1));
    child.on("close", (code) => finish(code));
    if (options?.timeoutMs) timer = setTimeout(() => child.kill("SIGKILL"), options.timeoutMs);
    options?.signal?.addEventListener("abort", onAbort, { once: true });
    if (options?.signal?.aborted) onAbort();
  });
}

export async function preflightContainerEngine(
  engine: ContainerEngine = "docker",
  runner: ContainerExecRunner = defaultContainerRunner,
): Promise<{ readonly engine: ContainerEngine; readonly available: boolean; readonly version?: string }> {
  const res = await runner(engine, ["--version"], { timeoutMs: 5000 });
  if (res.exitCode !== 0) return { engine, available: false };
  const match = /\d+\.\d+\.\d+/u.exec(res.stdout);
  return match?.[0] ? { engine, available: true, version: match[0] } : { engine, available: true };
}

export function createContainerSandbox(config: ContainerSandboxConfig = {}): Sandbox {
  const engine: ContainerEngine = config.engine ?? "docker";
  const image = config.image ?? DEFAULT_IMAGE;
  const allowed = new Set(config.allowedPrograms ?? DEFAULT_ALLOWED_PROGRAMS);
  const runner = config.runner ?? defaultContainerRunner;
  const now = config.now ?? Date.now;

  const active = new Map<string, { readonly profile: SandboxProfile; readonly sourceRoot: string; readonly containerName: string }>();
  const lastOutcome = new Map<string, { readonly exitCode: number; readonly durationMs: number }>();

  return {
    async probe(): Promise<SandboxCaps> {
      return {
        isolationLevel: "container",
        networkIsolation: true,
        readOnlyRoot: true,
        processTreeKill: true,
        memoryLimit: true,
      };
    },

    async negotiate(input): Promise<SandboxProfile> {
      if (input.required.allowNetwork && !input.available.networkIsolation) {
        throw createSdkError(ErrorCode.InvalidContract, "errors.sandbox_network_isolation_unsupported");
      }
      return input.required;
    },

    async prepare(input, call): Promise<SandboxRef> {
      const sandboxId = `ctr-${randomUUID().slice(0, 12)}`;
      const containerName = `aicr-${sandboxId}`;
      active.set(sandboxId, { profile: input.profile, sourceRoot: input.tree.rootRef, containerName });
      return {
        sandboxId,
        isolationLevel: "container",
        workDirRef: input.tree.rootRef,
        fence: call.fence,
      };
    },

    async *spawn(input, call): AsyncIterable<ProcessEvent> {
      const state = active.get(input.ref.sandboxId);
      if (!state) throw createSdkError(ErrorCode.NotFound, "errors.sandbox_not_prepared");
      if (!allowed.has(input.programId)) {
        throw createSdkError(ErrorCode.Denied, "errors.sandbox_program_denied", {
          args: { programId: input.programId },
        });
      }
      const start = now();
      const dockerArgs = [
        "run",
        "--name",
        state.containerName,
        "--rm",
        "--init",
        "--read-only",
        "--network",
        state.profile.allowNetwork ? "bridge" : "none",
        "--memory",
        String(state.profile.maxMemoryBytes),
        "--pids-limit",
        String(state.profile.maxProcesses),
        "-v",
        `${state.sourceRoot}:/workspace/source:ro`,
        "--workdir",
        "/workspace/source",
        image,
        input.programId,
        ...input.args,
      ];
      const res = await runner(engine, dockerArgs, {
        timeoutMs: state.profile.timeoutMs,
        signal: call.signal,
      });
      const durationMs = Math.max(0, now() - start);
      const exitCode = res.exitCode ?? 1;
      lastOutcome.set(input.ref.sandboxId, { exitCode, durationMs });
      if (res.stdout) yield { kind: "stdout", data: res.stdout };
      if (res.stderr) yield { kind: "stderr", data: res.stderr };
      yield { kind: "exit", exitCode, durationMs };
    },

    async abort(input, call): Promise<Receipt> {
      const state = active.get(input.ref.sandboxId);
      if (state) {
        await runner(engine, ["rm", "-f", state.containerName], { timeoutMs: 10_000 }).catch(() => {});
      }
      return {
        id: `ctr-abort-${input.ref.sandboxId}`,
        operationId: call.operationId,
        state: "confirmed",
        at: now(),
        digest: digestStructured({ sandboxId: input.ref.sandboxId, reason: input.reason }),
      };
    },

    async collect(ref) {
      return lastOutcome.get(ref.sandboxId) ?? { exitCode: 0, durationMs: 0 };
    },

    async dispose(ref, call): Promise<Receipt> {
      const state = active.get(ref.sandboxId);
      active.delete(ref.sandboxId);
      lastOutcome.delete(ref.sandboxId);
      if (state) {
        await runner(engine, ["rm", "-f", state.containerName], { timeoutMs: 10_000 }).catch(() => {});
      }
      return {
        id: `ctr-dispose-${ref.sandboxId}`,
        operationId: call.operationId,
        state: "confirmed",
        at: now(),
        digest: digestStructured({ sandboxId: ref.sandboxId }),
      };
    },
  };
}

export default definePlugin<ContainerSandboxConfig>({
  async activate(ctx) {
    ctx.provide(Port.Sandbox, "container" as ContributionId, createContainerSandbox(ctx.config));
  },
});

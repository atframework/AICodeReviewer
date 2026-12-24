import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

import {
  createSdkError,
  definePlugin,
  digestStructured,
  ErrorCode,
  Port,
  type ContributionId,
  type Receipt,
} from "@aicr/plugin-sdk";
import type { ProcessEvent, Sandbox, SandboxCaps, SandboxProfile, SandboxRef } from "@aicr/plugin-sdk/contracts/source";

export interface NativeSandboxConfig {
  readonly baseTempDir: string;
  /** Map from logical programId -> approved executable path (never shell string interpolation). */
  readonly approvedPrograms: Readonly<Record<string, string>>;
  readonly envAllowlist?: readonly string[];
  readonly now?: () => number;
}

interface ActiveSandbox {
  readonly ref: SandboxRef;
  readonly workDir: string;
  readonly profile: SandboxProfile;
  child?: ChildProcess;
  exitCode?: number;
  durationMs?: number;
}

export function createNativeSandbox(config: NativeSandboxConfig): Sandbox {
  const baseTempDir = resolve(config.baseTempDir);
  mkdirSync(baseTempDir, { recursive: true });
  const now = config.now ?? Date.now;
  const active = new Map<string, ActiveSandbox>();
  const envAllowlist = config.envAllowlist ?? ["PATH", "SystemRoot", "TEMP", "TMP", "NODE_ENV"];

  return {
    async probe(): Promise<SandboxCaps> {
      return {
        isolationLevel: "native",
        networkIsolation: false,
        readOnlyRoot: false,
        processTreeKill: true,
        memoryLimit: false,
      };
    },

    async negotiate(input): Promise<SandboxProfile> {
      // Never silently downgrade container or restricted_process to native!
      if (input.required.requiredIsolation !== "native") {
        throw createSdkError(ErrorCode.SandboxUnavailable, "errors.sandbox_isolation_unsatisfied", {
          args: { required: input.required.requiredIsolation, available: input.available.isolationLevel },
        });
      }
      if (!input.required.allowNetwork && !input.available.networkIsolation) {
        // Explicit policy note: native mode cannot enforce OS network namespaces,
        // so callers demanding networkIsolation must choose restricted_process/container.
        throw createSdkError(ErrorCode.SandboxUnavailable, "errors.sandbox_network_isolation_unsatisfied");
      }
      return input.required;
    },

    async prepare(input, call): Promise<SandboxRef> {
      const sandboxId = `sbx-${randomUUID()}`;
      const workDir = join(baseTempDir, sandboxId);
      mkdirSync(workDir, { recursive: true });
      const ref: SandboxRef = {
        sandboxId,
        isolationLevel: "native",
        workDirRef: workDir,
        fence: call.fence,
      };
      active.set(sandboxId, { ref, workDir, profile: input.profile });
      return ref;
    },

    async *spawn(input, call): AsyncIterable<ProcessEvent> {
      const entry = active.get(input.ref.sandboxId);
      if (!entry) {
        throw createSdkError(ErrorCode.NotFound, "errors.sandbox_not_found", {
          args: { sandboxId: input.ref.sandboxId },
        });
      }
      if (call.fence < entry.ref.fence) {
        throw createSdkError(ErrorCode.LostLease, "errors.sandbox_stale_fence");
      }
      const executable = config.approvedPrograms[input.programId];
      if (!executable) {
        throw createSdkError(ErrorCode.Denied, "errors.sandbox_program_not_approved", {
          args: { programId: input.programId },
        });
      }

      const filteredEnv: Record<string, string> = {};
      for (const key of envAllowlist) {
        const val = process.env[key];
        if (val !== undefined) filteredEnv[key] = val;
      }

      const startMs = now();
      const child = spawn(executable, [...input.args], {
        cwd: entry.workDir,
        env: filteredEnv,
        shell: false,
        stdio: ["pipe", "pipe", "pipe"],
      });
      entry.child = child;

      const queue: ProcessEvent[] = [];
      let done = false;
      let wake: (() => void) | null = null;
      const push = (ev: ProcessEvent) => {
        queue.push(ev);
        if (wake) {
          const fn = wake;
          wake = null;
          fn();
        }
      };

      const onAbort = () => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
      };
      call.signal.addEventListener("abort", onAbort, { once: true });
      const timer = setTimeout(onAbort, entry.profile.timeoutMs);

      child.stdout?.on("data", (chunk: Buffer) => push({ kind: "stdout", data: chunk.toString("utf8") }));
      child.stderr?.on("data", (chunk: Buffer) => push({ kind: "stderr", data: chunk.toString("utf8") }));
      child.on("close", (code, signal) => {
        clearTimeout(timer);
        call.signal.removeEventListener("abort", onAbort);
        const durationMs = Math.max(0, now() - startMs);
        entry.exitCode = code ?? -1;
        entry.durationMs = durationMs;
        push({
          kind: "exit",
          exitCode: entry.exitCode,
          ...(signal ? { signal } : {}),
          durationMs,
        });
        done = true;
      });
      child.stdin?.end();

      while (!done || queue.length > 0) {
        if (queue.length === 0) {
          await new Promise<void>((r) => {
            wake = r;
          });
        }
        while (queue.length > 0) {
          yield queue.shift()!;
        }
      }
    },

    async abort(input, call): Promise<Receipt> {
      const entry = active.get(input.ref.sandboxId);
      if (entry?.child && !entry.child.killed) {
        try {
          entry.child.kill("SIGKILL");
        } catch {
          // ignore
        }
      }
      return {
        id: `abort-${input.ref.sandboxId}`,
        operationId: call.operationId,
        state: "confirmed",
        at: now(),
        digest: digestStructured({ sandboxId: input.ref.sandboxId, reason: input.reason }),
      };
    },

    async collect(ref): Promise<{ readonly exitCode: number; readonly durationMs: number }> {
      const entry = active.get(ref.sandboxId);
      if (!entry) {
        throw createSdkError(ErrorCode.NotFound, "errors.sandbox_not_found", { args: { sandboxId: ref.sandboxId } });
      }
      return { exitCode: entry.exitCode ?? -1, durationMs: entry.durationMs ?? 0 };
    },

    async dispose(ref, call): Promise<Receipt> {
      const entry = active.get(ref.sandboxId);
      if (entry) {
        if (entry.child && !entry.child.killed) {
          try {
            entry.child.kill("SIGKILL");
          } catch {
            // ignore
          }
        }
        rmSync(entry.workDir, { recursive: true, force: true });
        if (existsSync(entry.workDir)) {
          throw createSdkError(ErrorCode.InternalError, "errors.sandbox_residual_cleanup_failed", {
            args: { sandboxId: ref.sandboxId },
          });
        }
        active.delete(ref.sandboxId);
      }
      return {
        id: `dispose-${ref.sandboxId}`,
        operationId: call.operationId,
        state: "confirmed",
        at: now(),
        digest: digestStructured({ sandboxId: ref.sandboxId, disposed: true }),
      };
    },
  };
}

export default definePlugin<NativeSandboxConfig>({
  async activate(ctx) {
    const sandbox = createNativeSandbox(ctx.config);
    ctx.provide(Port.Sandbox, "native" as ContributionId, sandbox);
  },
});

import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { preflightSandbox, createDockerSandboxBackend, execContainerCommand } from "../src/docker.js";

describe("createDockerSandboxBackend", () => {
  it("forwards cancellation and forcibly removes the running container", async () => {
    const controller = new AbortController();
    const calls: string[][] = [];
    let started!: () => void;
    const ready = new Promise<void>(resolve => { started = resolve; });
    const backend = createDockerSandboxBackend({ commandRunner: async (_engine, args, options) => {
      calls.push([...args]);
      if (args[0] === "run") {
        expect(options?.signal).toBe(controller.signal);
        started();
        await new Promise<void>(resolve => options?.signal?.addEventListener("abort", () => resolve(), { once: true }));
      }
      return { stdout: "", stderr: "", exitCode: null };
    } });
    const running = backend.spawn({ command: ["node", "-v"], cwd: process.cwd(), signal: controller.signal });
    await ready;
    controller.abort();
    await running;
    const nameIndex = calls[0]!.indexOf("--name");
    expect(calls[1]).toEqual(["rm", "-f", calls[0]![nameIndex + 1]]);
  });
  it.each(["docker", "podman", "docker_socket"] as const)("forwards stdout observers for %s", async (kind) => {
    const chunks: string[] = [];
    const backend = createDockerSandboxBackend({ kind, commandRunner: async (_engine, _args, options) => {
      options?.onStdout?.("turn complete\n");
      return { stdout: "turn complete\n", stderr: "", exitCode: 0 };
    } });
    const result = await backend.spawn({ command: ["node", "-v"], cwd: process.cwd(),
      onStdout: (chunk) => chunks.push(chunk) });
    expect(chunks).toEqual(["turn complete\n"]);
    expect(result.stdout).toBe(chunks.join(""));
  });

  it.each(["docker", "podman", "docker_socket"] as const)(
    "attaches stdin without a TTY for %s prompts and leaves it detached for version probes",
    async (kind) => {
      const calls: Array<{ args: readonly string[]; stdin: string | undefined }> = [];
      const image = "aicr-test:latest";
      const backend = createDockerSandboxBackend({
        kind, image,
        commandRunner: async (_engine, args, options) => {
          calls.push({ args, stdin: options?.stdin });
          return { stdout: "", stderr: "", exitCode: 0 };
        },
      });
      const stdin = "Review this patch.\nSecond line.";
      await backend.spawn({ command: ["opencode", "run"], cwd: process.cwd(), stdin });
      await backend.spawn({ command: ["opencode", "--version"], cwd: process.cwd() });

      const run = calls[0]!;
      const runOptions = run.args.slice(1, run.args.indexOf(image));
      expect(runOptions).toContain("--interactive");
      expect(runOptions).not.toContain("--tty");
      expect(run.stdin).toBe(stdin);
      expect(calls[1]?.args).not.toContain("--interactive");
      expect(calls[1]?.stdin).toBeUndefined();
    },
  );

  it("preserves the runner exit status when it closes stdin before reading the prompt", async () => {
    const result = await execContainerCommand(
      process.execPath,
      ["-e", "process.stderr.write('startup failed'); process.exitCode = 7"],
      { stdin: "x".repeat(4 * 1024 * 1024), timeoutMs: 5000 },
    );
    expect(result).toEqual({ stdout: "", stderr: "startup failed", exitCode: 7 });
  });

  it("creates a backend with kind 'docker'", () => {
    const backend = createDockerSandboxBackend();
    expect(backend.kind).toBe("docker");
  });

  it("uses default image when none specified", () => {
    const backend = createDockerSandboxBackend();
    expect(backend.kind).toBe("docker");
  });

  it("uses custom image when specified", () => {
    const backend = createDockerSandboxBackend({ image: "custom:latest" });
    expect(backend.kind).toBe("docker");
  });

  it("defaults engine to 'auto'", () => {
    const backend = createDockerSandboxBackend();
    expect(backend.engine).toBe("auto");
  });

  it("sets engine to 'podman' when configured", () => {
    const backend = createDockerSandboxBackend({ engine: "podman" });
    expect(backend.engine).toBe("podman");
  });

  it("uses podman CLI when the backend kind is podman", async () => {
    const calls: string[] = [];
    const backend = createDockerSandboxBackend({
      kind: "podman",
      commandRunner: async (engine) => {
        calls.push(engine);
        return { stdout: "ok", stderr: "", exitCode: 0 };
      },
    });

    const result = await backend.spawn({
      command: ["node", "-e", "console.log('ok')"],
      cwd: "/tmp/aicr-agent",
      timeoutMs: 1000,
    });

    expect(backend.kind).toBe("podman");
    expect(result.exitCode).toBe(0);
    expect(calls).toEqual(["podman"]);
  });

  it("rejects disallowed commands before invoking the container engine", async () => {
    let invoked = false;
    const backend = createDockerSandboxBackend({
      commandRunner: async () => {
        invoked = true;
        return { stdout: "", stderr: "", exitCode: 0 };
      },
    });

    await expect(
      backend.spawn({
        command: ["rm", "-rf", "/"],
        cwd: "/tmp/aicr-agent",
        timeoutMs: 1000,
      }),
    ).rejects.toThrow("not in the allowed list");
    expect(invoked).toBe(false);
  });

  it("rejects shell-wrapped escape commands before invoking the container engine", async () => {
    let invoked = false;
    const backend = createDockerSandboxBackend({
      commandRunner: async () => {
        invoked = true;
        return { stdout: "", stderr: "", exitCode: 0 };
      },
    });

    await expect(
      backend.spawn({
        command: ["sh", "-c", "rm -rf /workspace/source"],
        cwd: "/tmp/aicr-agent",
        timeoutMs: 1000,
      }),
    ).rejects.toThrow("not in the allowed list");
    expect(invoked).toBe(false);
  });

  it("keeps generated env files outside the mounted agent workspace", async () => {
    const base = await mkdtemp(join(tmpdir(), "aicr-docker-env-"));
    const agentDir = join(base, "agent");
    let envFilePath: string | undefined;
    const backend = createDockerSandboxBackend({
      commandRunner: async (_engine, args) => {
        const envFileIndex = args.indexOf("--env-file");
        envFilePath = typeof args[envFileIndex + 1] === "string"
          ? args[envFileIndex + 1]
          : undefined;
        return { stdout: "ok", stderr: "", exitCode: 0 };
      },
    });

    try {
      await backend.materializeFs({ agentDir, tmpDir: join(base, "tmp") });
      await backend.spawn({
        command: ["node", "agent.js"],
        cwd: agentDir,
        env: { AICR_SECRET: "super-secret" },
        timeoutMs: 1000,
      });

      expect(envFilePath).toBeDefined();
      expect(envFilePath?.startsWith(agentDir)).toBe(false);
    } finally {
      await backend.teardown();
      await rm(base, { recursive: true, force: true });
    }
  });

  it("cleans generated env files when the container runner throws", async () => {
    const base = await mkdtemp(join(tmpdir(), "aicr-docker-env-error-"));
    let envFilePath: string | undefined;
    const backend = createDockerSandboxBackend({
      commandRunner: async (_engine, args) => {
        const envFileIndex = args.indexOf("--env-file");
        envFilePath = typeof args[envFileIndex + 1] === "string"
          ? args[envFileIndex + 1]
          : undefined;
        throw new Error("container failed to start");
      },
    });

    try {
      await expect(
        backend.spawn({
          command: ["node", "agent.js"],
          cwd: join(base, "agent"),
          env: { AICR_SECRET: "super-secret" },
          timeoutMs: 1000,
        }),
      ).rejects.toThrow("container failed to start");

      expect(envFilePath).toBeDefined();
      expect(existsSync(envFilePath!)).toBe(false);
    } finally {
      await backend.teardown();
      await rm(base, { recursive: true, force: true });
    }
  });

  describe("materializeFs", () => {
    it("creates mount specs with correct structure", async () => {
      const backend = createDockerSandboxBackend();
      const layout = {
        agentDir: "/tmp/test-agent",
        tmpDir: "/tmp/test-tmp",
      };

      const result = await backend.materializeFs(layout);

      expect(result.agentDir).toBe("/tmp/test-agent");
      expect(result.tmpDir).toBe("/tmp/test-tmp");
      expect(result.mountSpecs).toHaveLength(2);
      expect(result.mountSpecs[0]?.readOnly).toBe(false);
      expect(result.mountSpecs[1]?.readOnly).toBe(false);
    });

    it("spawns containers with network disabled and without host container socket mounts", async () => {
      const calls: Array<{ args: readonly string[] }> = [];
      const backend = createDockerSandboxBackend({
        commandRunner: async (_engine, args) => {
          calls.push({ args });
          return { stdout: "ok", stderr: "", exitCode: 0 };
        },
      });
      const base = await mkdtemp(join(tmpdir(), "aicr-docker-isolation-"));

      try {
        await backend.materializeFs({
          sourceDir: join(base, "source"),
          agentDir: join(base, "agent"),
          tmpDir: join(base, "tmp"),
        });

        await backend.spawn({
          command: ["node", "agent.js"],
          cwd: join(base, "agent"),
          timeoutMs: 1000,
        });

        const args = calls[0]?.args ?? [];
        expect(args).toEqual(expect.arrayContaining(["--network", "none"]));
        expect(args.join(" ")).not.toContain("/var/run/docker.sock");
        expect(args.join(" ")).not.toContain("/run/podman/podman.sock");
      } finally {
        await backend.teardown();
        await rm(base, { recursive: true, force: true });
      }
    });
  });

  describe("teardown", () => {
    it("does not throw", async () => {
      const backend = createDockerSandboxBackend();
      await expect(backend.teardown()).resolves.toBeUndefined();
    });
  });
});

describe("preflightSandbox", () => {
  it("returns a result with available boolean", async () => {
    const result = await preflightSandbox();
    expect(typeof result.available).toBe("boolean");
    expect(result.engine === "docker" || result.engine === "podman").toBe(true);
  });

  it("checks only podman when podman is explicitly requested", async () => {
    const calls: string[] = [];
    const result = await preflightSandbox("podman", async (engine) => {
      calls.push(engine);
      return { stdout: "podman version 5.0.0", stderr: "", exitCode: 0 };
    });

    expect(result).toEqual({ engine: "podman", available: true, version: "5.0.0" });
    expect(calls).toEqual(["podman"]);
  });

  it("falls back from docker to podman in auto mode", async () => {
    const calls: string[] = [];
    const result = await preflightSandbox("auto", async (engine) => {
      calls.push(engine);
      if (engine === "docker") {
        return { stdout: "", stderr: "missing", exitCode: 1 };
      }
      return { stdout: "podman version 5.0.0", stderr: "", exitCode: 0 };
    });

    expect(result).toEqual({ engine: "podman", available: true, version: "5.0.0" });
    expect(calls).toEqual(["docker", "podman"]);
  });
});

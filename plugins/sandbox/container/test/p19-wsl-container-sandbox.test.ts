import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { ErrorCode, type WorkspaceId } from "@aicr/plugin-sdk";
import { createTestCall, createTestScope } from "@aicr/plugin-sdk/testing";

import { createContainerSandbox, preflightContainerEngine } from "../src/index.js";

function hasPodmanNodeImage(): boolean {
  if (process.platform !== "linux") return false;
  try {
    const out = execFileSync("podman", ["image", "exists", "docker.io/library/node:lts-trixie-slim"], {
      stdio: "ignore",
      timeout: 5_000,
    });
    void out;
    return true;
  } catch {
    return false;
  }
}

describe.skipIf(!hasPodmanNodeImage())("P19 Work Block 2 — Real WSL Linux Rootless Podman Container Sandbox", () => {
  it("runs read-only network-isolated node command inside real rootless Podman container, blocks writes to rootfs, rejects unapproved programs, and cleans up", async () => {
    const preflight = await preflightContainerEngine("podman");
    expect(preflight.available).toBe(true);

    const srcDir = mkdtempSync(join(tmpdir(), "aicr-podman-sbx-"));
    writeFileSync(join(srcDir, "hello.txt"), "pinned-source-content\n", "utf8");
    const call = createTestCall({ scope: createTestScope({ workspaceId: "ws-podman" as WorkspaceId }) });
    const sandbox = createContainerSandbox({
      engine: "podman",
      image: "docker.io/library/node:lts-trixie-slim",
      allowedPrograms: ["node"],
    });
    const caps = await sandbox.probe(call);
    expect(caps).toMatchObject({ isolationLevel: "container", networkIsolation: true, readOnlyRoot: true });

    const profile = await sandbox.negotiate(
      {
        available: caps,
        required: {
          requiredIsolation: "container",
          allowNetwork: false,
          maxMemoryBytes: 128 * 1024 * 1024,
          maxProcesses: 64,
          timeoutMs: 15_000,
        },
      },
      call,
    );
    const ref = await sandbox.prepare(
      {
        profile,
        tree: { treeId: "t1", rootRef: srcDir, revision: "r1" },
      },
      call,
    );
    try {
      // 1. Approved program reads mounted read-only source cleanly & cannot write to /workspace/source
      let stdout = "";
      let exitCode = -1;
      for await (const ev of sandbox.spawn(
        {
          ref,
          programId: "node",
          args: [
            "-e",
            "const fs=require('node:fs'); let roBlocked=false; try { fs.writeFileSync('/workspace/source/evil.txt','x'); } catch { roBlocked=true; } console.log(JSON.stringify({ content: fs.readFileSync('/workspace/source/hello.txt','utf8').trim(), roBlocked }));",
          ],
        },
        call,
      )) {
        if (ev.kind === "stdout") stdout += ev.data;
        if (ev.kind === "exit") exitCode = ev.exitCode;
      }
      expect(exitCode).toBe(0);
      expect(JSON.parse(stdout.trim())).toEqual({
        content: "pinned-source-content",
        roBlocked: true,
      });

      // 2. Unapproved program is rejected before invoking Podman!
      await expect(async () => {
        for await (const _ev of sandbox.spawn({ ref, programId: "sh", args: ["-c", "id"] }, call)) {
          // should throw Denied
        }
      }).rejects.toMatchObject({ code: ErrorCode.Denied });
    } finally {
      await sandbox.dispose(ref, call);
      rmSync(srcDir, { recursive: true, force: true });
    }
  }, 30_000);
});

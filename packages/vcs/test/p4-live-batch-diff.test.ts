import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { describe, expect, it } from "vitest";
import { createReviewContextFetcher, createReviewEvent } from "@aicr/core";

import { P4VcsAdapter } from "../src/p4.js";

// Opt in with a local p4d executable. All server data and client files remain
// under build/, and every command names the isolated loopback server explicitly.
const p4d = process.env.AICR_P4D_TEST_EXECUTABLE;

describe.skipIf(!p4d)("P4 local server metadata and endpoint diff", () => {
  it("keeps User+Client, compares snapshots, and pins submitted changelists to an allowed depot", async () => {
    const base = resolve("build/tmp/p4-live-acceptance");
    await mkdir(base, { recursive: true });
    const root = await mkdtemp(join(base, "run-"));
    const serverRoot = join(root, "server");
    const clientRoot = join(root, "client");
    await mkdir(serverRoot);
    await mkdir(clientRoot);
    const port = "127.0.0.1:18669";
    const env: NodeJS.ProcessEnv = { ...process.env, P4TICKETS: join(root, "tickets"), P4ENVIRO: join(root, "p4env"), P4CONFIG: "aicr-fixture-no-config" };
    delete env.P4PASSWD;
    env.P4CHARSET = "none";
    const server = spawn(resolve(p4d!), ["-r", serverRoot, "-p", port, "-L", join(root, "server.log")], {
      cwd: serverRoot, env, windowsHide: true, stdio: "ignore",
    });
    const runP4 = (args: readonly string[], input?: string): string => execFileSync("p4", [...args], {
      cwd: clientRoot, env, encoding: "utf8", ...(input !== undefined ? { input } : {}), stdio: ["pipe", "pipe", "pipe"],
    });
    const p4 = (args: readonly string[], input?: string): string => runP4([
      "-p", port, "-u", "alice", "-c", "task-main", ...args,
    ], input);
    try {
      let info: string | undefined;
      for (let attempt = 0; attempt < 30; attempt += 1) {
        try { info = p4(["info", "-s"]); break; } catch { await delay(100); }
      }
      expect(info).toBeDefined();
      const serverYear = Number(/Server version:\s+P4D\/[^/]+\/(\d{4})\./u.exec(info!)?.[1]);
      if (serverYear >= 2026) {
        // New 2026.1+ servers enforce passwords. Keep the generated ticket
        // inside the scratch fixture and leave the secure defaults enabled.
        const password = `${randomBytes(20).toString("hex")}Aa7!`;
        p4(["passwd"], `${password}\n${password}\n`);
        p4(["login"], `${password}\n`);
      }
      p4(["client", "-i"], `Client: task-main\nOwner: alice\nRoot: ${clientRoot}\nView:\n\t//depot/... //task-main/...\n`);
      await writeFile(join(clientRoot, "a.txt"), "a1\n");
      await writeFile(join(clientRoot, "b.txt"), "b1\n");
      await mkdir(join(clientRoot, "main"));
      await writeFile(join(clientRoot, "main", "a file.txt"), "first\n");
      // The scoop-style p4 launcher on some Windows setups drops the child
      // CWD, so add uses absolute local paths and later commands depot paths.
      p4(["add", join(clientRoot, "a.txt"), join(clientRoot, "b.txt"), join(clientRoot, "main", "a file.txt")]);
      p4(["submit", "-d", "baseline"]);
      p4(["edit", "//depot/a.txt"]);
      await writeFile(join(clientRoot, "a.txt"), "a2\n");
      p4(["submit", "-d", "A1"]);
      p4(["edit", "//depot/b.txt"]);
      await writeFile(join(clientRoot, "b.txt"), "b2\n");
      p4(["submit", "-d", "A2\n... depotFile0 //depot/main/unrelated.txt\n... rev0 1"]);
      const raw = p4(["diff2", "-u", "//depot/...@1", "//depot/...@3"]);
      await writeFile(join(root, "snapshot-diff.txt"), raw);
      const runner = async (args: readonly string[]) => ({ stdout: runP4(args), stderr: "" });
      const adapter = new P4VcsAdapter({ repositoryDir: clientRoot, port, user: "alice", workspace: "task-main", depot: "//depot", p4: runner });
      expect(await adapter.describeSource("3")).toMatchObject({ change: "3", user: "alice", client: "task-main", stream: null, server: port, service_client: expect.stringMatching(/^task-main-[0-9a-f]{10}$/u) });
      const page = await adapter.listCommitMetadataPage({ scopeRef: "//depot/...", baseRevision: "1", headRevision: "3", maxRecords: 1, maxBytes: 1_048_576 });
      expect(page.status).toBe("partial");
      expect(page.records.map((record) => [record.revision, record.p4User, record.p4Client])).toEqual([["2", "alice", "task-main"]]);
      const tail = await adapter.listCommitMetadataPage({ scopeRef: "//depot/...", baseRevision: "1", headRevision: "3", cursor: page.nextCursor, maxRecords: 1, maxBytes: 1_048_576 });
      expect(tail.status).toBe("complete");
      expect(tail.records.map((record) => record.revision)).toEqual(["3"]);
      const diff = await adapter.diff({ baseRevision: "1", headRevision: "3", files: ["a.txt", "b.txt"] });
      expect(diff.files.map((file) => file.newPath).sort()).toEqual(["a.txt", "b.txt"]);
      expect(diff.files.every((file) => file.status === "modified" && file.hunks.length > 0)).toBe(true);

      const tip = await adapter.resolveFixedReviewTarget({ kind: "branch", depotScope: "//depot/main/..." }, undefined, true);
      expect(tip).toMatchObject({ vcs: "p4", server: port, depotScope: "//depot/main/...", head: "1",
        files: [{ path: "main/a file.txt", depotPath: "//depot/main/a file.txt", headRevision: "1", baseRevision: null, action: "add" }] });
      const scoped = new P4VcsAdapter({ repositoryDir: clientRoot, port, user: "alice", depot: "//depot/main", p4: runner });
      const fixedEdit = await adapter.resolveFixedReviewTarget({ kind: "changelist", number: "3" });
      expect(await adapter.diffFixedReviewTarget(fixedEdit)).toMatchObject({ files: [{ newPath: "b.txt", status: "modified", hunks: [expect.any(Object)] }] });
      await expect(scoped.resolveFixedReviewTarget({ kind: "changelist", number: "3" })).rejects.toMatchObject({ code: "target_not_found" });
      await expect(scoped.resolveFixedReviewTarget({ kind: "branch", depotScope: "//depot/..." })).rejects.toMatchObject({ code: "invalid_target" });
      await expect(adapter.resolveFixedReviewTarget({ kind: "changelist", number: "9999" })).rejects.toMatchObject({ code: "target_not_found" });
      const pending = /Change (\d+) created/u.exec(p4(["change", "-i"], "Change: new\nDescription:\n\tpending\n"))?.[1];
      expect(pending).toBeDefined();
      await expect(adapter.resolveFixedReviewTarget({ kind: "changelist", number: pending! })).rejects.toMatchObject({ code: "target_not_found" });
      p4(["delete", "//depot/main/a file.txt"]);
      p4(["submit", "-d", "delete scoped file"]);
      const removed = await scoped.resolveFixedReviewTarget({ kind: "branch", depotScope: "//depot/main/..." });
      expect(removed)
        .toMatchObject({ head: "5", files: [{ path: "a file.txt", headRevision: "2", baseRevision: "1", action: "delete" }] });
      expect(await scoped.diffFixedReviewTarget(removed)).toMatchObject({ files: [{ oldPath: "a file.txt", status: "deleted", hunks: [expect.any(Object)] }] });
      expect(await adapter.diffFixedReviewTarget(tip)).toMatchObject({ files: [{ newPath: "main/a file.txt", status: "added", hunks: [expect.any(Object)] }] });
      expect(await scoped.resolveFixedReviewTarget({ kind: "changelist", number: tip.head }))
        .toMatchObject({ head: "1", files: [{ path: "a file.txt", headRevision: "1", baseRevision: null, action: "add" }] });
      const event = createReviewEvent({ triggerName: "machine", provider: "p4", workspaceId: "fixture",
        repoRef: "//depot", targetKind: "commit", author: {}, reason: "fixed" });
      const workspace = { id: "fixture", sourceDir: join(root, "fixed-tree") };
      let authorized = true;
      const fixed = adapter.forFixedReviewTarget(tip, async () => {
        if (!authorized) throw new Error("grant revoked");
      });
      expect(fixed.fixedEvidenceRevision).toBe(tip.head);
      const range = await fixed.listChanges(event);
      expect(await fixed.fetchScoped({ ...range, headRevision: "5", files: [...range.files, "a.txt"] }, workspace))
        .toMatchObject({ fetchedFiles: ["main/a file.txt"] });
      expect(await readFile(join(workspace.sourceDir, "main/a file.txt"), "utf8")).toMatch(/^first\r?\n$/u);
      expect(await fixed.fetchAttribution!({ path: "main/a file.txt", revision: "5" }, workspace))
        .toMatchObject({ status: "ok", entries: [{ revision: "1" }] });
      await expect(fixed.fetchExtraContext({ path: "a.txt" }, workspace)).rejects.toMatchObject({ code: "invalid_target" });
      let sourceReads = 0;
      const fetch = createReviewContextFetcher(undefined, async path => {
        sourceReads++;
        return (await fixed.fetchExtraContext({ path }, workspace)).content;
      }, true, fixed.authorizeCachedContext);
      expect((await fetch("main/a file.txt")).trim()).toBe("first");
      expect((await fetch("main/a file.txt")).trim()).toBe("first");
      authorized = false;
      await expect(fetch("main/a file.txt")).rejects.toThrow("grant revoked");
      expect(sourceReads).toBe(1);
      const fixedRemoval = scoped.forFixedReviewTarget(removed);
      expect(await fixedRemoval.fetchScoped(await fixedRemoval.listChanges(event), workspace)).toMatchObject({ fetchedFiles: [] });
    } finally {
      try { p4(["admin", "stop"]); } catch { /* Preserve the test failure if the server could not initialize. */ }
      finally { server.kill(); }
    }
  }, 60_000);
});

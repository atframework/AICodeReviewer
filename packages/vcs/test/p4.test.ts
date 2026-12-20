import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, it, expect } from "vitest";

import { createReviewEvent, type ReviewEvent } from "@aicr/core";

import {
  createP4VcsAdapter,
  isP4TransientNetworkError,
  P4VcsAdapter,
  type P4CommandResult,
  type P4CommandRunner,
  type P4StdinRunner,
} from "../src/p4.js";
import type { ChangeRange } from "../src/contracts.js";

// L11: the effective client is `<workspace>-<sha256(root)[0:10]>`; fake
// servers echo the received `-c` value, like a real p4d would.
function clientFromArgs(args: readonly string[]): string {
  const index = args.indexOf("-c");
  return index >= 0 ? String(args[index + 1]) : "";
}

const derivedClientPattern = /^[A-Za-z0-9_-]+-[0-9a-f]{10}$/u;

function createMockP4Runner(responses: Record<string, P4CommandResult>) {
  return async (args: readonly string[]): Promise<P4CommandResult> => {
    const key = args.join(" ");
    for (const [pattern, result] of Object.entries(responses)) {
      if (key.includes(pattern)) {
        return result;
      }
    }
    return { stdout: "", stderr: "" };
  };
}

it("pins submitted context to an exact depot and checks current grants on reuse", async () => {
  const log: string[] = [];
  let grant = "read";
  const adapter = new P4VcsAdapter({
    repositoryDir: "/tmp/test", port: "fixture:1666", depot: "//depot/main",
    async p4(args) {
      log.push(args.join(" "));
      return { stderr: "", stdout: args.includes("describe") ? "... change 42\n... status submitted\n" :
        args.includes("protects") ? grant : "one\ntwo\n" };
    },
  });
  expect(adapter.bindSubmittedContext("head", "//depot/main")).toBeUndefined();
  expect(adapter.bindSubmittedContext("42", "//depot/other")).toBeUndefined();
  const fixed = adapter.bindSubmittedContext("42", "//depot/main")!;
  expect((await fixed.read("src/f.ts", 2, 2)).trim()).toEqual("two");
  expect(log.at(-1)).toContain("print -q //depot/main/src/f.ts@42");
  await fixed.authorize("src/f.ts");
  grant = "list";
  await expect(fixed.authorize("src/f.ts")).rejects.toThrow("access");
  await expect(fixed.read("../other")).rejects.toThrow("scope");
  expect(log.filter(args => args.includes("print"))).toHaveLength(1);
});

function makeEvent(overrides: Partial<ReviewEvent> = {}): ReviewEvent {
  return createReviewEvent({
    triggerName: "p4-main",
    provider: "p4",
    workspaceId: "p4-workspace",
    targetKind: "commit",
    repoRef: "//depot/main",
    headSha: "12345",
    reason: "p4:change-commit:12345",
    author: { username: "testuser" },
    ...overrides,
  });
}

const describeOutput = `Change 12345 by testuser@testclient on 2026/05/07 10:00:00

\tTest commit

Affected files ...

... //depot/main/src/foo.cpp#2 edit
... //depot/main/src/bar.h#1 add
... //depot/main/README.md#3 delete
`;

const _printOutput = `//depot/main/src/foo.cpp#2 - edit change 12345 (text)
#include <iostream>
int main() { return 0; }
`;

const _diffOutputOldStyle = `Change 12345 by testuser@testclient on 2026/05/07 10:00:00

\tTest commit

Affected files ...

... //depot/main/src/foo.cpp#2 edit

==== //depot/main/src/foo.cpp#2 (text) ====

4c4
< old line
---
> new line
`;

const diffOutputUnified = `Change 12345 by testuser@testclient on 2026/05/07 10:00:00

\tTest commit

Affected files ...

... //depot/main/src/foo.cpp#2 edit

==== //depot/main/src/foo.cpp#2 (text) ====

--- //depot/main/src/foo.cpp#2\t2026/05/07 09:55:00
+++ //depot/main/src/foo.cpp#2\t2026/05/07 10:00:00
@@ -4,1 +4,1 @@
 old line
-old line
+new line
`;

const diffOutputMultiFile = `Change 12345 by testuser@testclient on 2026/05/07 10:00:00

\tTest commit

Affected files ...

... //depot/main/src/foo.cpp#2 edit
... //depot/main/src/bar.h#1 add

==== //depot/main/src/foo.cpp#2 (text) ====

--- //depot/main/src/foo.cpp#2\t2026/05/07 09:55:00
+++ //depot/main/src/foo.cpp#2\t2026/05/07 10:00:00
@@ -1,3 +1,3 @@
 #include <iostream>
-int main() { return 1; }
+int main() { return 0; }
 // end

==== //depot/main/src/bar.h#1 (text) ====

--- //dev/null\t1970-01-01 00:00:00
+++ //depot/main/src/bar.h\t2026/05/07 10:00:00
@@ -0,0 +1,5 @@
+#pragma once
+struct Bar {
+    int x;
+    int y;
+};
`;

const diffOutputP4NativeUnified = `Change 12345 by testuser@testclient on 2026/05/07 10:00:00

  Test commit

Affected files ...

... //depot/main/src/foo.cpp#2 edit
... //depot/main/src/bar.h#1 add
... //depot/main/src/skip.cs#2 edit

==== //depot/main/src/foo.cpp#2 (text+C) ====
@@ -1,2 +1,3 @@
 context
-old value
+new value
+extra value

==== //depot/main/src/bar.h#1 (text) ====
@@ -0,0 +1,2 @@
+#pragma once
+void bar();

==== //depot/main/src/skip.cs#2 (text) ====
@@ -1,1 +1,1 @@
-old
+new
`;

describe("isP4TransientNetworkError", () => {
  it.each([
    "TCP connect to p4.example.com:1666 failed.",
    "TCP receive on 10.0.0.1:1666 failed.",
    "SSL negotiation failed.",
    "Broken pipe",
  ])("recognizes p4 transport diagnostic: %s", (message) => {
    expect(isP4TransientNetworkError(new Error(message))).toBe(true);
  });

  it("ignores transport-looking text that appears only in command stdout", () => {
    const error = Object.assign(new Error("p4 describe failed"), {
      stdout: "Changelist description: TCP connect to p4.example.com:1666 failed.",
      stderr: "Access denied.",
    });

    expect(isP4TransientNetworkError(error)).toBe(false);
  });
});

describe("P4VcsAdapter", () => {
  describe("constructor", () => {
    it("creates adapter with required options", () => {
      const adapter = createP4VcsAdapter({ repositoryDir: "/tmp/test" });
      expect(adapter.kind).toBe("p4");
    });

    it("creates adapter with all options", () => {
      const adapter = createP4VcsAdapter({
        repositoryDir: "/tmp/test",
        port: "perforce:1666",
        user: "testuser",
        password: "testpass",
        workspace: "test-ws",
        depot: "//depot/main",
        watchPath: ["src/"],
        includeCrFile: ["**/*.cpp"],
        excludeCrFile: ["**/*.gen.cpp"],
      });
      expect(adapter.kind).toBe("p4");
    });
  });

  describe("listChanges", () => {
    it("returns changed files from describe output", async () => {
      const mockP4 = createMockP4Runner({
        "describe -s 12345": { stdout: describeOutput, stderr: "" },
      });
      const adapter = new P4VcsAdapter({
        repositoryDir: "/tmp/test",
        depot: "//depot/main",
        p4: mockP4,
      });

      const range = await adapter.listChanges(makeEvent());
      expect(range.headRevision).toBe("12345");
      expect(range.files).toContain("src/foo.cpp");
      expect(range.files).toContain("src/bar.h");
      expect(range.files).toContain("README.md");
    });

    it("uses event changedFiles when describe fails", async () => {
      const mockP4 = createMockP4Runner({});
      const adapter = new P4VcsAdapter({
        repositoryDir: "/tmp/test",
        p4: mockP4,
      });

      const range = await adapter.listChanges(
        makeEvent({ changedFiles: ["src/a.cpp", "src/b.cpp"] }),
      );
      expect(range.files).toEqual(["src/a.cpp", "src/b.cpp"]);
    });

    it("converts depot paths from trigger changedFiles before filtering", async () => {
      const adapter = new P4VcsAdapter({
        repositoryDir: "/tmp/test",
        depot: "//depot/main",
        watchPath: ["src/"],
        includeCrFile: ["**/*.cpp"],
        p4: createMockP4Runner({}),
      });

      const range = await adapter.listChanges(
        makeEvent({ changedFiles: ["//depot/main/src/a.cpp", "//depot/main/docs/readme.md"] }),
      );

      expect(range.files).toEqual(["src/a.cpp"]);
    });

    it("filters files by include patterns", async () => {
      const mockP4 = createMockP4Runner({
        "describe -s 12345": { stdout: describeOutput, stderr: "" },
      });
      const adapter = new P4VcsAdapter({
        repositoryDir: "/tmp/test",
        depot: "//depot/main",
        includeCrFile: ["**/*.cpp"],
        p4: mockP4,
      });

      const range = await adapter.listChanges(makeEvent());
      expect(range.files).toEqual(["src/foo.cpp"]);
    });

    it("matches slashless include and exclude patterns against basenames at any depth", async () => {
      const mockP4 = createMockP4Runner({
        "describe -s 12345": {
          stdout: `Change 12345 by testuser@testclient on 2026/05/07 10:00:00

Affected files ...

... //depot/main/Client/Projects/Prx/Source/Foo.cpp#2 edit
... //depot/main/Client/Projects/Prx/Source/Foo.pb.h#1 edit
... //depot/main/Client/Projects/Prx/Content/Icon.uasset#1 edit
`,
          stderr: "",
        },
      });
      const adapter = new P4VcsAdapter({
        repositoryDir: "/tmp/test",
        depot: "//depot/main",
        watchPath: ["Client/Projects"],
        includeCrFile: ["*.cpp", "*.h"],
        excludeCrFile: ["*.pb.h"],
        p4: mockP4,
      });

      const range = await adapter.listChanges(makeEvent());
      expect(range.files).toEqual(["Client/Projects/Prx/Source/Foo.cpp"]);
    });

    it("filters files by exclude patterns", async () => {
      const mockP4 = createMockP4Runner({
        "describe -s 12345": { stdout: describeOutput, stderr: "" },
      });
      const adapter = new P4VcsAdapter({
        repositoryDir: "/tmp/test",
        depot: "//depot/main",
        excludeCrFile: ["**/*.md"],
        p4: mockP4,
      });

      const range = await adapter.listChanges(makeEvent());
      expect(range.files).toContain("src/foo.cpp");
      expect(range.files).toContain("src/bar.h");
      expect(range.files).not.toContain("README.md");
    });

    it("logs in with the configured password and retries when p4 reports an invalid ticket", async () => {
      let describeAttempts = 0;
      let loginCalls = 0;
      const mockP4: P4CommandRunner = async (args, env) => {
        if (args.join(" ").includes("describe -s 12345")) {
          describeAttempts += 1;
          expect(env).toEqual({ P4PASSWD: "secret-password" });
          if (describeAttempts === 1) {
            throw Object.assign(new Error("Perforce password (P4PASSWD) invalid or unset."), {
              stderr: "Perforce password (P4PASSWD) invalid or unset.",
            });
          }
          return { stdout: describeOutput, stderr: "" };
        }
        return { stdout: "", stderr: "" };
      };
      const adapter = new P4VcsAdapter({
        repositoryDir: "/tmp/test",
        depot: "//depot/main",
        password: "secret-password",
        p4: mockP4,
        p4Login: async (args, password, env) => {
          loginCalls += 1;
          expect(args).not.toContain("login");
          expect(password).toBe("secret-password");
          expect(env).toEqual({ P4PASSWD: "secret-password" });
          return { stdout: "User logged in.", stderr: "" };
        },
      });

      const range = await adapter.listChanges(makeEvent());
      expect(loginCalls).toBe(1);
      expect(describeAttempts).toBe(2);
      expect(range.files).toContain("src/foo.cpp");
    });

    it("retries login after a transient login transport failure", async () => {
      let describeAttempts = 0;
      let loginCalls = 0;
      let loggedIn = false;
      const mockP4: P4CommandRunner = async (args) => {
        if (args.join(" ").includes("describe -s 12345")) {
          describeAttempts += 1;
          if (!loggedIn) {
            throw new Error("Perforce password (P4PASSWD) invalid or unset.");
          }
          return { stdout: describeOutput, stderr: "" };
        }
        return { stdout: "", stderr: "" };
      };
      const adapter = new P4VcsAdapter({
        repositoryDir: "/tmp/test",
        depot: "//depot/main",
        password: "secret-password",
        p4: mockP4,
        p4Login: async () => {
          loginCalls += 1;
          if (loginCalls === 1) {
            throw new TypeError("fetch failed");
          }
          loggedIn = true;
          return { stdout: "User logged in.", stderr: "" };
        },
      });

      const range = await adapter.listChanges(makeEvent());
      expect(range.files).toContain("src/foo.cpp");
      expect(loginCalls).toBe(2);
      expect(describeAttempts).toBe(3);
    });

    it("filters files by watch path", async () => {
      const mockP4 = createMockP4Runner({
        "describe -s 12345": { stdout: describeOutput, stderr: "" },
      });
      const adapter = new P4VcsAdapter({
        repositoryDir: "/tmp/test",
        depot: "//depot/main",
        watchPath: ["src/"],
        p4: mockP4,
      });

      const range = await adapter.listChanges(makeEvent());
      expect(range.files).toContain("src/foo.cpp");
      expect(range.files).toContain("src/bar.h");
      expect(range.files).not.toContain("README.md");
    });

    it("throws when headSha is missing", async () => {
      const adapter = new P4VcsAdapter({ repositoryDir: "/tmp/test" });
      await expect(adapter.listChanges(makeEvent({ headSha: undefined }))).rejects.toThrow(
        "P4 listChanges requires headSha",
      );
    });
  });

  describe("fetchScoped", () => {
    it("fetches files via p4 print", async () => {
      const tempDir = await mkdtemp(join(tmpdir(), "aicr-p4-fetch-"));
      try {
        const mockP4 = createMockP4Runner({
          "print -q": { stdout: "file content here", stderr: "" },
        });
        const adapter = new P4VcsAdapter({
          repositoryDir: tempDir,
          depot: "//depot/main",
          p4: mockP4,
        });

        const range: ChangeRange = {
          headRevision: "12345",
          files: ["src/foo.cpp"],
        };

        const result = await adapter.fetchScoped(range, {
          id: "test-ws",
          sourceDir: join(tempDir, "source"),
        });

        expect(result.fetchedFiles).toContain("src/foo.cpp");
      } finally {
        await rm(tempDir, { recursive: true, force: true });
      }
    });

    it("returns empty when no revision", async () => {
      const adapter = new P4VcsAdapter({ repositoryDir: "/tmp/test" });
      const range: ChangeRange = { files: ["a.cpp"] };

      const result = await adapter.fetchScoped(range, {
        id: "test-ws",
        sourceDir: "/tmp/test/source",
      });

      expect(result.fetchedFiles).toEqual([]);
    });

    it("skips files that fail to print", async () => {
      const tempDir = await mkdtemp(join(tmpdir(), "aicr-p4-partial-fetch-"));
      try {
        const mockP4 = async (args: readonly string[]): Promise<P4CommandResult> => {
          if (args.join(" ").includes("missing.cpp")) {
            throw new Error("no such file");
          }
          return { stdout: "content", stderr: "" };
        };
        const adapter = new P4VcsAdapter({
          repositoryDir: tempDir,
          depot: "//depot/main",
          p4: mockP4,
        });

        const range: ChangeRange = {
          headRevision: "12345",
          files: ["src/exists.cpp", "src/missing.cpp"],
        };

        const result = await adapter.fetchScoped(range, {
          id: "test-ws",
          sourceDir: join(tempDir, "source"),
        });

        expect(result.fetchedFiles).toEqual(["src/exists.cpp"]);
      } finally {
        await rm(tempDir, { recursive: true, force: true });
      }
    });

    it("removes stale destination files before p4 print failures", async () => {
      const tempDir = await mkdtemp(join(tmpdir(), "aicr-p4-stale-"));

      try {
        const sourceDir = join(tempDir, "source");
        const stalePath = join(sourceDir, "src", "stale.cpp");
        await mkdir(join(sourceDir, "src"), { recursive: true });
        await writeFile(stalePath, "old stale content", "utf8");

        const mockP4 = async (): Promise<P4CommandResult> => {
          throw Object.assign(new Error("no such file(s)"), { stderr: "no such file(s)" });
        };
        const adapter = new P4VcsAdapter({
          repositoryDir: tempDir,
          depot: "//depot/main",
          p4: mockP4,
        });

        const result = await adapter.fetchScoped(
          { headRevision: "12345", files: ["src/stale.cpp"] },
          { id: "test-ws", sourceDir },
        );

        expect(result.fetchedFiles).toEqual([]);
        await expect(readFile(stalePath, "utf8")).rejects.toHaveProperty("code", "ENOENT");
      } finally {
        await rm(tempDir, { recursive: true, force: true });
      }
    });

    it("retries bare p4 TCP transport failures during print", async () => {
      const tempDir = await mkdtemp(join(tmpdir(), "aicr-p4-retry-"));
      try {
        let printAttempts = 0;
        const mockP4 = async (args: readonly string[]): Promise<P4CommandResult> => {
          if (args.join(" ").includes("print")) {
            printAttempts += 1;
            if (printAttempts === 1) {
              throw new Error("TCP connect to p4.example.com:1666 failed.");
            }
            return { stdout: "content", stderr: "" };
          }
          return { stdout: "", stderr: "" };
        };
        const adapter = new P4VcsAdapter({
          repositoryDir: tempDir,
          depot: "//depot/main",
          p4: mockP4,
        });

        const result = await adapter.fetchScoped(
          { headRevision: "12345", files: ["src/foo.cpp"] },
          { id: "test-ws", sourceDir: join(tempDir, "source") },
        );

        expect(result.fetchedFiles).toEqual(["src/foo.cpp"]);
        expect(printAttempts).toBe(2);
      } finally {
        await rm(tempDir, { recursive: true, force: true });
      }
    });

    it("fails the fetch when p4 print keeps hitting network failures after retries", async () => {
      let printAttempts = 0;
      const mockP4 = async (args: readonly string[]): Promise<P4CommandResult> => {
        if (args.join(" ").includes("print")) {
          printAttempts += 1;
          throw new Error("TCP receive on perforce:1666 failed.");
        }
        return { stdout: "", stderr: "" };
      };
      const adapter = new P4VcsAdapter({
        repositoryDir: "/tmp/test",
        depot: "//depot/main",
        p4: mockP4,
      });

      await expect(adapter.fetchScoped(
        { headRevision: "12345", files: ["src/foo.cpp"] },
        { id: "test-ws", sourceDir: "/tmp/test/source" },
      )).rejects.toThrow(/TCP receive/u);
      expect(printAttempts).toBe(3);
    });

    it("fails the fetch immediately on non-network p4 print errors instead of skipping files", async () => {
      let printAttempts = 0;
      const mockP4 = async (args: readonly string[]): Promise<P4CommandResult> => {
        if (args.join(" ").includes("print")) {
          printAttempts += 1;
          throw Object.assign(new Error("p4 print failed: access denied"), {
            stdout: "file content quoting: no such file(s).",
            stderr: "Access denied: user lacks permission",
          });
        }
        return { stdout: "", stderr: "" };
      };
      const adapter = new P4VcsAdapter({
        repositoryDir: "/tmp/test",
        depot: "//depot/main",
        p4: mockP4,
      });

      await expect(adapter.fetchScoped(
        { headRevision: "12345", files: ["src/foo.cpp"] },
        { id: "test-ws", sourceDir: "/tmp/test/source" },
      )).rejects.toMatchObject({ stderr: "Access denied: user lacks permission" });
      expect(printAttempts).toBe(1);
    });
  });

  describe("fetchExtraContext", () => {
    it("reads file from workspace source dir", async () => {
      const tmpDir = join(process.cwd(), "build", "test-p4-ctx");

      await mkdir(join(tmpDir, "src"), { recursive: true });
      await writeFile(join(tmpDir, "src", "foo.cpp"), "line1\nline2\nline3\n", "utf8");

      const adapter = new P4VcsAdapter({ repositoryDir: tmpDir });
      const result = await adapter.fetchExtraContext(
        { path: "src/foo.cpp", startLine: 2, endLine: 3, reason: "test" },
        { id: "ws", sourceDir: tmpDir },
      );

      expect(result.content).toBe("line2\nline3");
    });

    it("fetches missing related files from P4 at the review revision", async () => {
      const tmpDir = await mkdtemp(join(tmpdir(), "aicr-p4-extra-context-"));
      const capturedArgs: string[][] = [];
      const mockP4: P4CommandRunner = async (args) => {
        capturedArgs.push([...args]);
        return { stdout: "header\nline2\nline3\n", stderr: "" };
      };

      try {
        const sourceDir = join(tmpDir, "source");
        const adapter = new P4VcsAdapter({
          repositoryDir: tmpDir,
          depot: "//depot/main",
          p4: mockP4,
        });

        const result = await adapter.fetchExtraContext(
          { path: "src/related.h", startLine: 2, endLine: 3, revision: "12345", reason: "need API contract" },
          { id: "ws", sourceDir },
        );

        expect(result).toEqual({ path: "src/related.h", content: "line2\nline3" });
        expect(capturedArgs[0]).toEqual(["print", "-q", "//depot/main/src/related.h@12345"]);
        await expect(readFile(join(sourceDir, "src", "related.h"), "utf8")).resolves.toBe("header\nline2\nline3\n");
      } finally {
        await rm(tmpDir, { recursive: true, force: true });
      }
    });

    it("rejects depot paths outside the configured P4 depot when fetching related context", async () => {
      const tmpDir = await mkdtemp(join(tmpdir(), "aicr-p4-extra-context-outside-"));
      const adapter = new P4VcsAdapter({
        repositoryDir: tmpDir,
        depot: "//depot/main",
        p4: async () => ({ stdout: "", stderr: "" }),
      });

      try {
        await expect(
          adapter.fetchExtraContext(
            { path: "//other/main/src/secret.h", revision: "12345", reason: "untrusted related path" },
            { id: "ws", sourceDir: join(tmpDir, "source") },
          ),
        ).rejects.toThrow(/configured P4 depot/u);
      } finally {
        await rm(tmpDir, { recursive: true, force: true });
      }
    });
  });

  describe("diff", () => {
    it("parses unified diff from p4 describe -du", async () => {
      const mockP4 = createMockP4Runner({
        "describe -du 12345": { stdout: diffOutputUnified, stderr: "" },
      });
      const adapter = new P4VcsAdapter({
        repositoryDir: "/tmp/test",
        depot: "//depot/main",
        p4: mockP4,
      });

      const result = await adapter.diff({ headRevision: "12345", files: ["src/foo.cpp"] });
      expect(result.files.length).toBe(1);
      expect(result.files[0]?.oldPath).toBe("src/foo.cpp");
      expect(result.files[0]?.newPath).toBe("src/foo.cpp");
      expect(result.files[0]?.hunks.length).toBe(1);
      expect(result.files[0]?.hunks[0]?.lines.length).toBe(3);
      expect(result.files[0]?.hunks[0]?.lines[1]?.kind).toBe("delete");
      expect(result.files[0]?.hunks[0]?.lines[2]?.kind).toBe("add");
    });

    it("parses multi-file unified diff", async () => {
      const mockP4 = createMockP4Runner({
        "describe -du 12345": { stdout: diffOutputMultiFile, stderr: "" },
      });
      const adapter = new P4VcsAdapter({
        repositoryDir: "/tmp/test",
        depot: "//depot/main",
        p4: mockP4,
      });

      const result = await adapter.diff({ headRevision: "12345", files: ["src/foo.cpp", "src/bar.h"] });
      expect(result.files.length).toBe(2);

      expect(result.files[0]?.oldPath).toBe("src/foo.cpp");
      expect(result.files[0]?.newPath).toBe("src/foo.cpp");
      expect(result.files[0]?.hunks[0]?.lines.length).toBe(4);

      expect(result.files[1]?.status).toBe("added");
      expect(result.files[1]?.newPath).toBe("src/bar.h");
      expect(result.files[1]?.hunks[0]?.lines.length).toBe(5);
    });

    it("parses native p4 unified diff hunks without explicit file headers", async () => {
      const mockP4 = createMockP4Runner({
        "describe -du 12345": { stdout: diffOutputP4NativeUnified, stderr: "" },
      });
      const adapter = new P4VcsAdapter({
        repositoryDir: "/tmp/test",
        depot: "//depot/main",
        p4: mockP4,
      });

      const result = await adapter.diff({ headRevision: "12345", files: ["src/foo.cpp", "src/bar.h"] });

      expect(result.files.length).toBe(2);
      expect(result.files[0]?.status).toBe("modified");
      expect(result.files[0]?.oldPath).toBe("src/foo.cpp");
      expect(result.files[0]?.newPath).toBe("src/foo.cpp");
      expect(result.files[0]?.hunks[0]?.lines.map((line) => line.kind)).toEqual([
        "context",
        "delete",
        "add",
        "add",
      ]);
      expect(result.files[1]?.status).toBe("added");
      expect(result.files[1]?.oldPath).toBeUndefined();
      expect(result.files[1]?.newPath).toBe("src/bar.h");
      expect(result.files.map((file) => file.newPath ?? file.oldPath)).not.toContain("src/skip.cs");
    });

    it("returns empty when no revision", async () => {
      const adapter = new P4VcsAdapter({ repositoryDir: "/tmp/test" });
      const result = await adapter.diff({ files: ["a.cpp"] });
      expect(result.files).toEqual([]);
    });

    it("returns empty when p4 describe fails", async () => {
      const mockP4 = async (): Promise<P4CommandResult> => {
        throw new Error("connection failed");
      };
      const adapter = new P4VcsAdapter({
        repositoryDir: "/tmp/test",
        depot: "//depot/main",
        p4: mockP4,
      });

      const result = await adapter.diff({ headRevision: "99999", files: ["a.cpp"] });
      expect(result.files).toEqual([]);
    });

    it("rethrows persistent p4 diff network failures after retries", async () => {
      let describeAttempts = 0;
      const mockP4 = async (): Promise<P4CommandResult> => {
        describeAttempts += 1;
        throw new Error("TCP receive on p4.example.com:1666 failed.");
      };
      const adapter = new P4VcsAdapter({
        repositoryDir: "/tmp/test",
        depot: "//depot/main",
        p4: mockP4,
      });

      await expect(adapter.diff({ headRevision: "99999", files: ["a.cpp"] }))
        .rejects.toThrow(/TCP receive/u);
      expect(describeAttempts).toBe(3);
    });

    it("handles empty diff output gracefully", async () => {
      const mockP4 = createMockP4Runner({
        "describe -du 12345": {
          stdout: `Change 12345 by testuser@testclient on 2026/05/07 10:00:00

\tTest commit

Affected files ...

... //depot/main/src/binary.png#1 add

==== //depot/main/src/binary.png#1 (binary) ====
`,
          stderr: "",
        },
      });
      const adapter = new P4VcsAdapter({
        repositoryDir: "/tmp/test",
        depot: "//depot/main",
        p4: mockP4,
      });

      const result = await adapter.diff({ headRevision: "12345", files: ["src/binary.png"] });
      expect(result.files).toEqual([]);
    });
  });

  describe("diffBatch (multi-CL endpoint diff)", () => {
    const batchRange = { baseRevision: "1", headRevision: "5" } as const;

    it("marks a no-trailing-newline endpoint like git does", async () => {
      const mockP4 = createMockP4Runner({
        "diff2 -Od -q //depot/main/...@1 //depot/main/...@5": {
          stdout: "==== <none> - //depot/main/src/new.txt#1 ====\n",
          stderr: "",
        },
        "print -q //depot/main/src/new.txt@5": { stdout: "alpha", stderr: "" },
      });
      const adapter = new P4VcsAdapter({ repositoryDir: "/tmp/test", depot: "//depot/main", p4: mockP4 });

      const result = await adapter.diff({ ...batchRange, files: ["src/new.txt"] });
      expect(result.files[0]?.hunks[0]?.lines.map((line) => line.kind)).toEqual(["add", "no_newline"]);
    });

    it("keeps a hunkless entry for binary endpoint content", async () => {
      const mockP4 = createMockP4Runner({
        "diff2 -Od -q //depot/main/...@1 //depot/main/...@5": {
          stdout: "==== <none> - //depot/main/bin.dat#1 ====\n",
          stderr: "",
        },
        "print -q //depot/main/bin.dat@5": { stdout: "PK\0\u0003\u0004binary-bytes", stderr: "" },
      });
      const adapter = new P4VcsAdapter({ repositoryDir: "/tmp/test", depot: "//depot/main", p4: mockP4 });

      const result = await adapter.diff({ ...batchRange, files: ["bin.dat"] });
      expect(result.files).toHaveLength(1);
      expect(result.files[0]?.status).toBe("added");
      expect(result.files[0]?.hunks).toEqual([]);
    });

    it("fails loudly when the endpoint print fails (never a silent no-change)", async () => {
      const mockP4 = async (args: readonly string[]): Promise<P4CommandResult> => {
        if (args[0] === "print") throw new Error("permission denied");
        return { stdout: "==== <none> - //depot/main/src/new.txt#1 ====\n", stderr: "" };
      };
      const adapter = new P4VcsAdapter({ repositoryDir: "/tmp/test", depot: "//depot/main", p4: mockP4 });

      await expect(adapter.diff({ ...batchRange, files: ["src/new.txt"] })).rejects.toThrow(/permission denied/u);
    });

  });

  describe("buildBaseArgs", () => {
    it("includes port and user when set", async () => {
      const capturedArgs: string[][] = [];
      const mockP4 = async (args: readonly string[]): Promise<P4CommandResult> => {
        capturedArgs.push([...args]);
        return { stdout: describeOutput, stderr: "" };
      };

      const adapter = new P4VcsAdapter({
        repositoryDir: "/tmp/test",
        port: "perforce:1666",
        user: "testuser",
        workspace: "test-ws",
        p4: mockP4,
      });

      await adapter.listChanges(makeEvent());
      expect(capturedArgs.length).toBeGreaterThan(0);
      const baseArgs = capturedArgs[0]!;
      expect(baseArgs).toContain("-p");
      expect(baseArgs).toContain("perforce:1666");
      expect(baseArgs).toContain("-u");
      expect(baseArgs).toContain("testuser");
      expect(baseArgs).toContain("-c");
      const client = baseArgs[baseArgs.indexOf("-c") + 1];
      expect(client).toMatch(derivedClientPattern);
      expect(client).toMatch(/^test-ws-/u);
    });

    it("derives one server client per (workspace, root) so parallel workspaces never share a Root (L11)", async () => {
      const seen: string[] = [];
      const mockP4: P4CommandRunner = async (args) => {
        seen.push(String(args[args.indexOf("-c") + 1]));
        return { stdout: describeOutput, stderr: "" };
      };
      const make = (repositoryDir: string) => new P4VcsAdapter({
        repositoryDir, depot: "//depot/main", port: "perforce:1666", user: "u", workspace: "svc", p4: mockP4,
      });

      // Same configured workspace + same root → same client (restart reuse).
      await make("/ws/alpha").listChanges(makeEvent());
      await make("/ws/alpha").listChanges(makeEvent());
      // Different roots → different clients: no run rewrites another's Root.
      await make("/ws/beta").listChanges(makeEvent());

      expect(seen[0]).toBe(seen[1]);
      expect(seen[0]).not.toBe(seen[2]);
      for (const client of seen) expect(client).toMatch(/^svc-[0-9a-f]{10}$/u);
    });

    it("passes configured password as P4PASSWD environment", async () => {
      const capturedEnv: Array<Readonly<Record<string, string>> | undefined> = [];
      const mockP4: P4CommandRunner = async (_args, env) => {
        capturedEnv.push(env);
        return { stdout: describeOutput, stderr: "" };
      };

      const adapter = new P4VcsAdapter({
        repositoryDir: "/tmp/test",
        password: "secret-ticket",
        p4: mockP4,
      });

      await adapter.listChanges(makeEvent());
      expect(capturedEnv[0]).toEqual({ P4PASSWD: "secret-ticket" });
    });
  });

  it("retries transient connection failures in describe", async () => {
    let describeAttempts = 0;
    const p4: P4CommandRunner = async (args) => {
      const key = args.join(" ");
      if (key.includes("describe")) {
        describeAttempts += 1;
        if (describeAttempts === 1) {
          throw new Error("Perforce client error:\n\tConnect to server failed; check $P4PORT.\n\tTCP connect to perforce:1666 failed.");
        }
        return { stdout: "Change 12345 by u@c on 2026/05/07 10:00:00\n\n\tTest\n\nAffected files ...\n\n... //depot/main/src/foo.cpp#2 edit\n", stderr: "" };
      }
      return { stdout: "", stderr: "" };
    };
    const adapter = new P4VcsAdapter({ repositoryDir: "/tmp/test", depot: "//depot/main", p4 });

    const range = await adapter.listChanges(makeEvent());
    expect(range.headRevision).toBe("12345");
    expect(range.files).toContain("src/foo.cpp");
    expect(describeAttempts).toBe(2);
  });

  it("auto-trusts a changed p4 fingerprint and retries describe", async () => {
    let describeAttempts = 0;
    const trustCalls: string[][] = [];
    const p4: P4CommandRunner = async (args, env) => {
      const key = args.join(" ");
      if (key.includes("trust -y")) {
        trustCalls.push([...args]);
        expect(env).toEqual({ P4PASSWD: "secret-password" });
        return { stdout: "", stderr: "" };
      }
      if (key.includes("describe")) {
        describeAttempts += 1;
        if (describeAttempts === 1) {
          throw new Error(
            "Command failed: p4 describe -s 12345\n******* WARNING P4PORT IDENTIFICATION HAS CHANGED! *******\nTo allow connection use the 'p4 trust' command.\n",
          );
        }
        return { stdout: describeOutput, stderr: "" };
      }
      return { stdout: "", stderr: "" };
    };
    const adapter = new P4VcsAdapter({
      repositoryDir: "/tmp/test",
      depot: "//depot/main",
      port: "ssl:perforce:1666",
      user: "svc-aicr",
      password: "secret-password",
      workspace: "aicr-p4-main",
      p4,
    });

    const range = await adapter.listChanges(makeEvent());
    expect(trustCalls).toHaveLength(1);
    expect(trustCalls[0]!.slice(0, 4)).toEqual(["-p", "ssl:perforce:1666", "-u", "svc-aicr"]);
    expect(trustCalls[0]![4]).toBe("-c");
    expect(trustCalls[0]![5]).toMatch(derivedClientPattern);
    expect(trustCalls[0]!.slice(6)).toEqual(["trust", "-y"]);
    expect(describeAttempts).toBe(2);
    expect(range.files).toContain("src/foo.cpp");
  });

  it("auto-trusts the first-connection authenticity prompt", async () => {
    let describeAttempts = 0;
    let trustCalls = 0;
    const p4: P4CommandRunner = async (args) => {
      const key = args.join(" ");
      if (key.includes("trust -y")) {
        trustCalls += 1;
        return { stdout: "", stderr: "" };
      }
      if (key.includes("describe")) {
        describeAttempts += 1;
        if (describeAttempts === 1) {
          throw new Error(
            "The authenticity of '10.0.0.1:1666' can't be established.\nThe fingerprint for the key sent to your client is\nB8:11:A9:3C\nTo allow connection use the 'p4 trust' command.\n",
          );
        }
        return { stdout: describeOutput, stderr: "" };
      }
      return { stdout: "", stderr: "" };
    };
    const adapter = new P4VcsAdapter({ repositoryDir: "/tmp/test", depot: "//depot/main", p4 });

    const range = await adapter.listChanges(makeEvent());
    expect(trustCalls).toBe(1);
    expect(describeAttempts).toBe(2);
    expect(range.files).toContain("src/foo.cpp");
  });

  it("rethrows a persistent p4 trust network failure after retries", async () => {
    let describeAttempts = 0;
    let trustCalls = 0;
    const p4: P4CommandRunner = async (args) => {
      const key = args.join(" ");
      if (key.includes("trust -y")) {
        trustCalls += 1;
        throw new Error("p4 trust -y failed: TCP connect to p4.example.com:1666 failed.");
      }
      if (key.includes("describe")) {
        describeAttempts += 1;
        throw new Error(
          "Command failed: p4 describe -s 12345\n******* WARNING P4PORT IDENTIFICATION HAS CHANGED! *******\nTo allow connection use the 'p4 trust' command.\n",
        );
      }
      return { stdout: "", stderr: "" };
    };
    const adapter = new P4VcsAdapter({ repositoryDir: "/tmp/test", depot: "//depot/main", p4 });

    await expect(adapter.listChanges(makeEvent())).rejects.toThrow(/TCP connect/u);
    expect(trustCalls).toBe(3);
    expect(describeAttempts).toBe(3);
  });

  it("auto-trusts once per runP4 call and does not loop when the fingerprint keeps failing", async () => {
    let describeAttempts = 0;
    let trustCalls = 0;
    const p4: P4CommandRunner = async (args) => {
      const key = args.join(" ");
      if (key.includes("trust -y")) {
        trustCalls += 1;
        return { stdout: "", stderr: "" };
      }
      if (key.includes("describe")) {
        describeAttempts += 1;
        throw new Error(
          "Command failed: p4 describe -s 12345\n******* WARNING P4PORT IDENTIFICATION HAS CHANGED! *******\nTo allow connection use the 'p4 trust' command.\n",
        );
      }
      return { stdout: "", stderr: "" };
    };
    const adapter = new P4VcsAdapter({ repositoryDir: "/tmp/test", depot: "//depot/main", p4 });

    const range = await adapter.listChanges(makeEvent());
    expect(range.files).toEqual([]);
    expect(trustCalls).toBe(1);
    expect(describeAttempts).toBe(2);
  });

  it("trusts and retries p4 login when the login itself hits the trust prompt", async () => {
    let describeAttempts = 0;
    let loginCalls = 0;
    let trustCalls = 0;
    const p4: P4CommandRunner = async (args) => {
      const key = args.join(" ");
      if (key.includes("trust -y")) {
        trustCalls += 1;
        return { stdout: "", stderr: "" };
      }
      if (key.includes("describe")) {
        describeAttempts += 1;
        if (describeAttempts === 1) {
          throw new Error("Perforce password (P4PASSWD) invalid or unset.");
        }
        return { stdout: describeOutput, stderr: "" };
      }
      return { stdout: "", stderr: "" };
    };
    const adapter = new P4VcsAdapter({
      repositoryDir: "/tmp/test",
      depot: "//depot/main",
      password: "secret-password",
      p4,
      p4Login: async () => {
        loginCalls += 1;
        if (loginCalls === 1) {
          throw new Error(
            "The authenticity of '10.0.0.1:1666' can't be established.\nTo allow connection use the 'p4 trust' command.\n",
          );
        }
        return { stdout: "User logged in.", stderr: "" };
      },
    });

    const range = await adapter.listChanges(makeEvent());
    expect(trustCalls).toBe(1);
    expect(loginCalls).toBe(2);
    expect(describeAttempts).toBe(2);
    expect(range.files).toContain("src/foo.cpp");
  });

  it("forces trust replacement with -f when p4 trust -y fails on a changed fingerprint", async () => {
    let describeAttempts = 0;
    const trustCalls: string[][] = [];
    const p4: P4CommandRunner = async (args) => {
      const key = args.join(" ");
      if (key.includes("trust -y")) {
        trustCalls.push([...args]);
        if (!args.includes("-f")) {
          throw new Error(
            "Command failed: p4 trust -y\n******* WARNING P4PORT IDENTIFICATION HAS CHANGED! *******\nThe fingerprint for the mismatched key sent to your client is\nB8:11:A9:3C\n",
          );
        }
        return { stdout: "", stderr: "" };
      }
      if (key.includes("describe")) {
        describeAttempts += 1;
        if (describeAttempts === 1) {
          throw new Error(
            "Command failed: p4 describe -s 12345\n******* WARNING P4PORT IDENTIFICATION HAS CHANGED! *******\nTo allow connection use the 'p4 trust' command.\n",
          );
        }
        return { stdout: describeOutput, stderr: "" };
      }
      return { stdout: "", stderr: "" };
    };
    const adapter = new P4VcsAdapter({
      repositoryDir: "/tmp/test",
      depot: "//depot/main",
      port: "ssl:perforce:1666",
      user: "svc-aicr",
      workspace: "aicr-p4-main",
      p4,
    });

    const range = await adapter.listChanges(makeEvent());
    expect(trustCalls).toHaveLength(2);
    for (const [index, suffix] of [[0, ["trust", "-y"]], [1, ["trust", "-y", "-f"]]] as const) {
      const call = trustCalls[index]!;
      expect(call.slice(0, 4)).toEqual(["-p", "ssl:perforce:1666", "-u", "svc-aicr"]);
      expect(call[4]).toBe("-c");
      expect(call[5]).toMatch(derivedClientPattern);
      expect(call.slice(6)).toEqual(suffix);
    }
    expect(describeAttempts).toBe(2);
    expect(range.files).toContain("src/foo.cpp");
  });

  it("recreates a deleted client workspace via p4 client -i and retries describe", async () => {
    let describeAttempts = 0;
    const stdinCalls: Array<{ args: string[]; stdin: string }> = [];
    const p4: P4CommandRunner = async (args) => {
      const key = args.join(" ");
      if (key.includes("describe")) {
        describeAttempts += 1;
        if (describeAttempts === 1) {
          throw new Error(
            `Command failed: p4 describe -s 12345\nClient '${clientFromArgs(args)}' unknown - use 'client' command to create it.\n`,
          );
        }
        return { stdout: describeOutput, stderr: "" };
      }
      return { stdout: "", stderr: "" };
    };
    const p4Stdin: P4StdinRunner = async (args, stdin) => {
      stdinCalls.push({ args: [...args], stdin });
      return { stdout: "Client aicr-p4-main saved.", stderr: "" };
    };
    const adapter = new P4VcsAdapter({
      repositoryDir: "/tmp/test",
      depot: "//depot/main",
      port: "ssl:perforce:1666",
      user: "svc-aicr",
      workspace: "aicr-p4-main",
      p4,
      p4Stdin,
    });

    const range = await adapter.listChanges(makeEvent());
    expect(stdinCalls).toHaveLength(1);
    const clientArgs = stdinCalls[0]!.args;
    expect(clientArgs.slice(0, 4)).toEqual(["-p", "ssl:perforce:1666", "-u", "svc-aicr"]);
    expect(clientArgs[4]).toBe("-c");
    const effectiveClient = clientArgs[5]!;
    expect(effectiveClient).toMatch(derivedClientPattern);
    expect(clientArgs.slice(6)).toEqual(["client", "-i"]);
    expect(stdinCalls[0]!.stdin).toContain(`Client: ${effectiveClient}`);
    expect(stdinCalls[0]!.stdin).toContain("Owner: svc-aicr");
    expect(stdinCalls[0]!.stdin).toContain("Root: ");
    expect(stdinCalls[0]!.stdin).toContain(`\t//depot/main/... //${effectiveClient}/...`);
    expect(describeAttempts).toBe(2);
    expect(range.files).toContain("src/foo.cpp");
  });

  it("falls back to empty files when client recreation fails", async () => {
    let describeAttempts = 0;
    let stdinCalls = 0;
    const p4: P4CommandRunner = async (args) => {
      if (args.join(" ").includes("describe")) {
        describeAttempts += 1;
        throw new Error(`Client '${clientFromArgs(args)}' unknown - use 'client' command to create it.`);
      }
      return { stdout: "", stderr: "" };
    };
    const p4Stdin: P4StdinRunner = async () => {
      stdinCalls += 1;
      throw new Error("p4 client -i failed: permission denied");
    };
    const adapter = new P4VcsAdapter({
      repositoryDir: "/tmp/test",
      depot: "//depot/main",
      workspace: "aicr-p4-main",
      p4,
      p4Stdin,
    });

    const range = await adapter.listChanges(makeEvent());
    expect(range.files).toEqual([]);
    expect(stdinCalls).toBe(1);
    expect(describeAttempts).toBe(1);
  });

  it("recreates the client only once per runP4 call when the client stays unknown", async () => {
    let describeAttempts = 0;
    let stdinCalls = 0;
    const p4: P4CommandRunner = async (args) => {
      if (args.join(" ").includes("describe")) {
        describeAttempts += 1;
        throw new Error(`Client '${clientFromArgs(args)}' unknown - use 'client' command to create it.`);
      }
      return { stdout: "", stderr: "" };
    };
    const p4Stdin: P4StdinRunner = async () => {
      stdinCalls += 1;
      return { stdout: "Client aicr-p4-main saved.", stderr: "" };
    };
    const adapter = new P4VcsAdapter({
      repositoryDir: "/tmp/test",
      depot: "//depot/main",
      workspace: "aicr-p4-main",
      p4,
      p4Stdin,
    });

    const range = await adapter.listChanges(makeEvent());
    expect(range.files).toEqual([]);
    expect(stdinCalls).toBe(1);
    expect(describeAttempts).toBe(2);
  });

  it("does not attempt client recreation when no workspace is configured", async () => {
    let describeAttempts = 0;
    let stdinCalls = 0;
    const p4: P4CommandRunner = async (args) => {
      if (args.join(" ").includes("describe")) {
        describeAttempts += 1;
        throw new Error(`Client '${clientFromArgs(args)}' unknown - use 'client' command to create it.`);
      }
      return { stdout: "", stderr: "" };
    };
    const p4Stdin: P4StdinRunner = async () => {
      stdinCalls += 1;
      return { stdout: "", stderr: "" };
    };
    const adapter = new P4VcsAdapter({
      repositoryDir: "/tmp/test",
      depot: "//depot/main",
      p4,
      p4Stdin,
    });

    const range = await adapter.listChanges(makeEvent());
    expect(range.files).toEqual([]);
    expect(stdinCalls).toBe(0);
    expect(describeAttempts).toBe(1);
  });

  it("does not recreate the client when the unknown-client text only appears in stdout", async () => {
    let stdinCalls = 0;
    const p4: P4CommandRunner = async (args) => {
      if (args.join(" ").includes("describe")) {
        const error = new Error("Command failed: p4 describe -s 12345\nChange 12345 is unknown.");
        Object.assign(error, {
          stdout: "Change 12346 by user@other-client on 2026/05/08 10:00:00\n\n\tfix Client 'aicr-p4-main' unknown - use 'client' command to create it.\n",
          stderr: "Change 12345 is unknown.",
        });
        throw error;
      }
      return { stdout: "", stderr: "" };
    };
    const p4Stdin: P4StdinRunner = async () => {
      stdinCalls += 1;
      return { stdout: "", stderr: "" };
    };
    const adapter = new P4VcsAdapter({
      repositoryDir: "/tmp/test",
      depot: "//depot/main",
      workspace: "aicr-p4-main",
      p4,
      p4Stdin,
    });

    const range = await adapter.listChanges(makeEvent());
    expect(range.files).toEqual([]);
    expect(stdinCalls).toBe(0);
  });

  it("does not recreate the client when the unknown client is not the configured one", async () => {
    let stdinCalls = 0;
    const p4: P4CommandRunner = async (args) => {
      if (args.join(" ").includes("describe")) {
        throw new Error("Client 'someone-else' unknown - use 'client' command to create it.");
      }
      return { stdout: "", stderr: "" };
    };
    const p4Stdin: P4StdinRunner = async () => {
      stdinCalls += 1;
      return { stdout: "", stderr: "" };
    };
    const adapter = new P4VcsAdapter({
      repositoryDir: "/tmp/test",
      depot: "//depot/main",
      workspace: "aicr-p4-main",
      p4,
      p4Stdin,
    });

    const range = await adapter.listChanges(makeEvent());
    expect(range.files).toEqual([]);
    expect(stdinCalls).toBe(0);
  });
});

describe("P4VcsAdapter.fetchAttribution", () => {
  const annotateOutput = [
    "12345: line one",
    "12345: line two",
    "12999: line three",
    "",
  ].join("\n");

  const describeOutput = [
    "Change 12345 by alice@alice-client on 2024/01/15 10:30:00",
    "",
    "\tfix login flow",
    "",
    "Affected files ...",
    "Change 12999 by bob@bob-client on 2024/02/01 14:00:00",
    "",
    "\trefactor module",
    "",
    "Affected files ...",
  ].join("\n");

  it("joins p4 annotate -c with p4 describe -s into full attribution", async () => {
    const calls: string[][] = [];
    const p4: P4CommandRunner = async (args) => {
      calls.push([...args]);
      if (args.includes("annotate")) return { stdout: annotateOutput, stderr: "" };
      if (args.includes("describe")) return { stdout: describeOutput, stderr: "" };
      return { stdout: "", stderr: "" };
    };
    const adapter = new P4VcsAdapter({
      repositoryDir: "/tmp/test",
      depot: "//depot/main",
      p4,
    });

    const result = await adapter.fetchAttribution(
      { path: "src/app.ts", revision: "12345", reason: "blame" },
      { id: "ws", sourceDir: "/tmp/test/source" },
    );

    expect(result.status).toBe("ok");
    expect(result.entries).toEqual([
      { line: 1, revision: "12345", author: "alice", summary: "fix login flow" },
      { line: 2, revision: "12345", author: "alice", summary: "fix login flow" },
      { line: 3, revision: "12999", author: "bob", summary: "refactor module" },
    ]);
    expect(calls[0]).toContain("annotate");
    expect(calls[0]).toContain("-c");
    expect(calls[0]).toContain("//depot/main/src/app.ts@12345");
    expect(calls[1]).toContain("describe");
  });

  it("reports partial attribution when describe join fails", async () => {
    const p4: P4CommandRunner = async (args) => {
      if (args.includes("annotate")) return { stdout: annotateOutput, stderr: "" };
      if (args.includes("describe")) throw new Error("connection failed");
      return { stdout: "", stderr: "" };
    };
    const adapter = new P4VcsAdapter({ repositoryDir: "/tmp/test", depot: "//depot/main", p4 });

    const result = await adapter.fetchAttribution(
      { path: "src/app.ts", revision: "12345", reason: "blame" },
      { id: "ws", sourceDir: "/tmp/test/source" },
    );

    expect(result.status).toBe("partial");
    expect(result.entries).toHaveLength(3);
    expect(result.entries[0]).toEqual({ line: 1, revision: "12345" });
    expect(result.entries[0]?.author).toBeUndefined();
  });

  it("filters attribution to the requested line range", async () => {
    const p4: P4CommandRunner = async (args) => {
      if (args.includes("annotate")) return { stdout: annotateOutput, stderr: "" };
      if (args.includes("describe")) return { stdout: describeOutput, stderr: "" };
      return { stdout: "", stderr: "" };
    };
    const adapter = new P4VcsAdapter({ repositoryDir: "/tmp/test", depot: "//depot/main", p4 });

    const result = await adapter.fetchAttribution(
      { path: "src/app.ts", startLine: 3, endLine: 3, revision: "12345", reason: "blame" },
      { id: "ws", sourceDir: "/tmp/test/source" },
    );

    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]?.line).toBe(3);
    expect(result.entries[0]?.author).toBe("bob");
  });

  it("returns not_found when annotate reports no such file", async () => {
    const p4: P4CommandRunner = async (args) => {
      if (args.includes("annotate")) {
        const error = new Error("p4 annotate failed");
        Object.assign(error, {
          stdout: "",
          stderr: "//depot/main/src/missing.ts - no such file(s).",
        });
        throw error;
      }
      return { stdout: "", stderr: "" };
    };
    const adapter = new P4VcsAdapter({ repositoryDir: "/tmp/test", depot: "//depot/main", p4 });

    const result = await adapter.fetchAttribution(
      { path: "src/missing.ts", revision: "12345", reason: "blame" },
      { id: "ws", sourceDir: "/tmp/test/source" },
    );

    expect(result).toEqual({ path: "src/missing.ts", status: "not_found", entries: [] });
  });

  it("returns not_found when annotate produces no parseable lines", async () => {
    const p4: P4CommandRunner = async () => ({ stdout: "binary file\n", stderr: "" });
    const adapter = new P4VcsAdapter({ repositoryDir: "/tmp/test", depot: "//depot/main", p4 });

    const result = await adapter.fetchAttribution(
      { path: "src/app.ts", revision: "12345", reason: "blame" },
      { id: "ws", sourceDir: "/tmp/test/source" },
    );

    expect(result.status).toBe("not_found");
    expect(result.entries).toEqual([]);
  });

  it("rejects a path outside the configured depot", async () => {
    const p4: P4CommandRunner = async () => {
      throw new Error("p4 should not be called for an out-of-depot path");
    };
    const adapter = new P4VcsAdapter({ repositoryDir: "/tmp/test", depot: "//depot/main", p4 });

    await expect(
      adapter.fetchAttribution(
        { path: "//other/depot/file.ts", revision: "12345", reason: "blame" },
        { id: "ws", sourceDir: "/tmp/test/source" },
      ),
    ).rejects.toThrow("must stay within");
  });
});

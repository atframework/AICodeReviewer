import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { describe, expect, it } from "vitest";

import { runCli } from "../src/app.js";

class MemoryWriter {
  public output = "";

  write(text: string): void {
    this.output += text;
  }
}

async function writeWorkspaceFile(rootDir: string, relativePath: string, content: string): Promise<void> {
  const filePath = join(rootDir, relativePath);
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, content, "utf8");
}

describe("runCli", () => {
  it("runs the review command and prints the prepared review prompt summary", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-cli-review-"));

    try {
      await writeWorkspaceFile(
        tempDir,
        "prompts/system/code-reviewer.system.md",
        [
          "<repo>",
          "{{REPO_INSTRUCTION_SUMMARIES}}",
          "</repo>",
          "<skills>",
          "{{ACTIVE_SKILL_SUMMARIES}}",
          "</skills>",
          "<memory>",
          "{{MEMORY_HINTS}}",
          "</memory>",
          "<task>",
          "{{TASK_CONTEXT}}",
          "</task>",
        ].join("\n"),
      );
      await writeWorkspaceFile(tempDir, "src/AGENTS.md", "# Source\nUse transactions for auth writes.\n");

      const stdout = new MemoryWriter();
      const stderr = new MemoryWriter();
      const exitCode = await runCli(
        [
          "review",
          "--repo",
          "owent/example",
          "--workspace",
          "ws",
          "--source-root",
          ".",
          "--changed-file",
          "src/auth/login.ts",
        ],
        { cwd: tempDir, stdout, stderr },
      );

      const parsed = JSON.parse(stdout.output) as {
        reviewPreparation?: { systemPrompt?: string; instructionCount?: number; changedPaths?: string[] };
      };

      expect(exitCode).toBe(0);
      expect(stderr.output).toBe("");
      expect(parsed.reviewPreparation?.instructionCount).toBeGreaterThanOrEqual(1);
      expect(parsed.reviewPreparation?.systemPrompt).toContain("src/AGENTS.md");
      expect(parsed.reviewPreparation?.changedPaths).toContain("src/auth/login.ts");
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("returns an error when review is missing the required repo flag", async () => {
    const stdout = new MemoryWriter();
    const stderr = new MemoryWriter();

    const exitCode = await runCli(["review"], { stdout, stderr });

    expect(exitCode).toBe(1);
    expect(stdout.output).toBe("");
    expect(stderr.output).toContain("requires --repo");
  });

  it("prints the version when --version is passed", async () => {
    const stdout = new MemoryWriter();
    const stderr = new MemoryWriter();
    const exitCode = await runCli(["--version"], { stdout, stderr });
    expect(exitCode).toBe(0);
    const manifest = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
    expect(stdout.output.trim()).toBe(manifest.version);
    expect(stderr.output).toBe("");
  });

  it("prints help when no command is provided", async () => {
    const stdout = new MemoryWriter();
    const stderr = new MemoryWriter();
    const exitCode = await runCli([], { stdout, stderr });
    expect(exitCode).toBe(0);
    expect(stdout.output).toContain("AICodeReviewer CLI");
    expect(stdout.output).toContain("Commands:");
  });

  it("prints help when --help is provided alongside a command", async () => {
    const stdout = new MemoryWriter();
    const stderr = new MemoryWriter();
    const exitCode = await runCli(["--help", "review"], { stdout, stderr });
    expect(exitCode).toBe(0);
    expect(stdout.output).toContain("AICodeReviewer CLI");
  });

  it("returns a friendly error when argument parsing fails", async () => {
    const stdout = new MemoryWriter();
    const stderr = new MemoryWriter();
    const exitCode = await runCli(["--definitely-unknown-flag"], { stdout, stderr });
    expect(exitCode).toBe(1);
    expect(stdout.output).toBe("");
    expect(stderr.output).toContain("aicr failed to parse arguments:");
  });

  it("prints diagnostics for the doctor command", async () => {
    const stdout = new MemoryWriter();
    const stderr = new MemoryWriter();
    const exitCode = await runCli(["doctor", "--config", "config.toml"], {
      cwd: process.cwd(),
      stdout,
      stderr,
    });
    expect(exitCode).toBe(0);
    const parsed = JSON.parse(stdout.output) as { node: string; config: string | null };
    expect(parsed.node).toBe(process.version);
    expect(parsed.config).toBe("config.toml");
  });

  it("fails replay when missing --run-id", async () => {
    const stdout = new MemoryWriter();
    const stderr = new MemoryWriter();
    const exitCode = await runCli(["replay"], { stdout, stderr });
    expect(exitCode).toBe(1);
    expect(stderr.output).toContain("requires --run-id");
  });

  it("fails replay when run directory does not exist", async () => {
    const stdout = new MemoryWriter();
    const stderr = new MemoryWriter();
    const exitCode = await runCli(
      ["replay", "--run-id", "nonexistent", "--source-root", tmpdir()],
      { stdout, stderr },
    );
    expect(exitCode).toBe(1);
    expect(stderr.output).toContain("run directory not found");
  });

  it("shows memory index for a workspace that has no memory yet", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-cli-memory-"));
    try {
      const stdout = new MemoryWriter();
      const stderr = new MemoryWriter();
      const exitCode = await runCli(
        ["memory", "show", "--workspace", "test-ws", "--source-root", tempDir],
        { stdout, stderr },
      );
      expect(exitCode).toBe(0);
      const parsed = JSON.parse(stdout.output) as { entries: unknown[]; message?: string };
      expect(parsed.entries).toEqual([]);
      expect(parsed.message).toContain("No memory index");
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("rejects invalid memory clear scope", async () => {
    const stdout = new MemoryWriter();
    const stderr = new MemoryWriter();
    const exitCode = await runCli(
      ["memory", "clear", "--scope", "invalid-scope", "--workspace", "ws"],
      { stdout, stderr },
    );
    expect(exitCode).toBe(1);
    expect(stderr.output).toContain("invalid --scope");
  });

  it("memory clear shows helpful message when directory does not exist", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-cli-memory-clear-"));
    try {
      const stdout = new MemoryWriter();
      const stderr = new MemoryWriter();
      const exitCode = await runCli(
        ["memory", "clear", "--workspace", "test-ws", "--source-root", tempDir],
        { stdout, stderr },
      );
      expect(exitCode).toBe(0);
      const parsed = JSON.parse(stdout.output) as { action: string; cleared: boolean };
      expect(parsed.action).toBe("clear");
      expect(parsed.cleared).toBe(true);
      expect(stderr.output).toBe("");
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("returns an error when serve is called without a config file", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-cli-serve-"));
    try {
      const stdout = new MemoryWriter();
      const stderr = new MemoryWriter();
      const exitCode = await runCli(["serve"], { cwd: tempDir, stdout, stderr });
      expect(exitCode).toBe(1);
      expect(stderr.output).toContain("aicr serve failed:");
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("returns an error when review --dry-run has no config", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-cli-dry-run-"));
    try {
      await writeWorkspaceFile(
        tempDir,
        "prompts/system/code-reviewer.system.md",
        "<task>\n{{TASK_CONTEXT}}\n</task>\n",
      );
      const stdout = new MemoryWriter();
      const stderr = new MemoryWriter();
      const exitCode = await runCli(
        ["review", "--repo", "owent/example", "--dry-run"],
        { cwd: tempDir, stdout, stderr },
      );
      expect(exitCode).toBe(1);
      expect(stderr.output).toContain("requires a valid config file");
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("denies a manual --workspace outside the trigger's permitted rules (W09)", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-cli-manual-deny-"));
    try {
      await writeWorkspaceFile(
        tempDir,
        "prompts/system/code-reviewer.system.md",
        "<task>\n{{TASK_CONTEXT}}\n</task>\n",
      );
      await writeWorkspaceFile(
        tempDir,
        "config.yaml",
        [
          "triggers:",
          "  - { name: manual-ops, kind: manual }",
          "workspaces:",
          "  instances:",
          "    services:",
          "      match:",
          "        - triggers: [manual-ops]",
          "          source:",
          "            repo_ref: { glob: \"acme/*\" }",
          "    secrets:",
          "      match:",
          "        - triggers: [manual-ops]",
          "          source:",
          "            repo_ref: { exact: \"acme/vault\" }",
          "",
        ].join("\n"),
      );
      const stdout = new MemoryWriter();
      const stderr = new MemoryWriter();
      const exitCode = await runCli(
        ["review", "--repo", "acme/service-a", "--trigger", "manual-ops", "--workspace", "secrets", "--dry-run"],
        { cwd: tempDir, stdout, stderr },
      );
      expect(exitCode).toBe(1);
      expect(stderr.output).toContain('workspace "secrets" is not permitted for trigger "manual-ops"');
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("requires --workspace to settle an ambiguous manual route (W08)", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-cli-manual-ambiguous-"));
    try {
      await writeWorkspaceFile(
        tempDir,
        "prompts/system/code-reviewer.system.md",
        "<task>\n{{TASK_CONTEXT}}\n</task>\n",
      );
      await writeWorkspaceFile(
        tempDir,
        "config.yaml",
        [
          "triggers:",
          "  - { name: manual-ops, kind: manual }",
          "workspaces:",
          "  instances:",
          "    services:",
          "      match:",
          "        - triggers: [manual-ops]",
          "          source:",
          "            repo_ref: { glob: \"acme/service-*\" }",
          "    platform:",
          "      match:",
          "        - triggers: [manual-ops]",
          "          source:",
          "            repo_ref: { glob: \"acme/*\" }",
          "",
        ].join("\n"),
      );
      const stdout = new MemoryWriter();
      const stderr = new MemoryWriter();
      const exitCode = await runCli(
        ["review", "--repo", "acme/service-a", "--trigger", "manual-ops", "--dry-run"],
        { cwd: tempDir, stdout, stderr },
      );
      expect(exitCode).toBe(1);
      expect(stderr.output).toContain("matches several workspaces");
      expect(stderr.output).toContain("--workspace");
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("rejects a manual run whose source matches no rule (W09)", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-cli-manual-nomatch-"));
    try {
      await writeWorkspaceFile(
        tempDir,
        "prompts/system/code-reviewer.system.md",
        "<task>\n{{TASK_CONTEXT}}\n</task>\n",
      );
      await writeWorkspaceFile(
        tempDir,
        "config.yaml",
        [
          "triggers:",
          "  - { name: manual-ops, kind: manual }",
          "workspaces:",
          "  instances:",
          "    services:",
          "      match:",
          "        - triggers: [manual-ops]",
          "          source:",
          "            repo_ref: { glob: \"acme/*\" }",
          "",
        ].join("\n"),
      );
      const stdout = new MemoryWriter();
      const stderr = new MemoryWriter();
      const exitCode = await runCli(
        ["review", "--repo", "other/repo", "--trigger", "manual-ops", "--dry-run"],
        { cwd: tempDir, stdout, stderr },
      );
      expect(exitCode).toBe(1);
      expect(stderr.output).toContain('source "other/repo" matches no workspace rule');
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("returns an error when --max-prompt-tokens is not a positive integer", async () => {
    const stdout = new MemoryWriter();
    const stderr = new MemoryWriter();
    const exitCode = await runCli(
      ["review", "--repo", "owent/example", "--max-prompt-tokens", "0"],
      { stdout, stderr },
    );
    expect(exitCode).toBe(1);
    expect(stderr.output).toContain("--max-prompt-tokens must be a positive integer");
  });

  it("returns an error with a friendly message when the base prompt template cannot be loaded", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-cli-missing-prompt-"));
    try {
      const stdout = new MemoryWriter();
      const stderr = new MemoryWriter();
      const exitCode = await runCli(
        ["review", "--repo", "owent/example"],
        { cwd: tempDir, stdout, stderr },
      );
      expect(exitCode).toBe(1);
      expect(stderr.output).toContain("aicr review failed:");
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("returns an error when the provider is not in the supported enum", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-cli-bad-provider-"));
    try {
      await writeWorkspaceFile(
        tempDir,
        "prompts/system/code-reviewer.system.md",
        "<task>\n{{TASK_CONTEXT}}\n</task>\n",
      );
      const stdout = new MemoryWriter();
      const stderr = new MemoryWriter();
      const exitCode = await runCli(
        ["review", "--repo", "owent/example", "--provider", "unsupported"],
        { cwd: tempDir, stdout, stderr },
      );
      expect(exitCode).toBe(1);
      expect(stderr.output).toContain("invalid provider");
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("lint validates a config file and reports checked resources", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-cli-lint-config-"));
    try {
      await writeWorkspaceFile(
        tempDir,
        "prompts/system/code-reviewer.system.md",
        "<task>\n{{TASK_CONTEXT}}\n</task>\n",
      );
      const configLines = [
        "llm:",
        "  providers: [{ id: fixture, kind: openai_compatible, base_url: 'http://127.0.0.1:9/v1' }]",
        "  model_chain:",
        "    default: [{ provider: fixture, model: gpt-4o, role: any }]",
        "review:",
        "  routing:",
        "    orchestration:",
        "      enabled: true",
        "      mode: execute",
        "      stages:",
        "        planner: { model_chain: default }",
        "      execution_tiers: [{ min_score: 0, model_chain: default }]",
      ];
      await writeWorkspaceFile(
        tempDir,
        "config.yaml",
        [
          ...configLines,
          "triggers:",
          "  - name: github-main",
          "    kind: github",
          "outputs:",
          "  channels:",
          "    - name: github-pr",
          "      kind: github_pr_review",
          "workspaces:",
          "  instances:",
          "    ws:",
          "      source_repo:",
          "        trigger: github-main",
          "        repo: owent/example",
        ].join("\n"),
      );
      const stdout = new MemoryWriter();
      const stderr = new MemoryWriter();
      const exitCode = await runCli(["lint", "--config", "config.yaml"], { cwd: tempDir, stdout, stderr });

      expect(exitCode).toBe(0);
      expect(stderr.output).toBe("");
      const parsed = JSON.parse(stdout.output) as { ok: boolean; checks: Array<{ kind: string; workspaces?: number }> };
      expect(parsed.ok).toBe(true);
      expect(parsed.checks).toEqual([
        expect.objectContaining({ kind: "config", ok: true, triggers: 1, outputChannels: 1, workspaces: 1 }),
      ]);

      await writeWorkspaceFile(tempDir, "config.yaml", "agent: { default: builtin }\n");
      const strictError = new MemoryWriter();
      expect(await runCli(["lint", "--config", "config.yaml"], { cwd: tempDir, stdout: new MemoryWriter(), stderr: strictError })).toBe(1);
      expect(strictError.output).toContain("requires an enabled v2 execution profile");
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("lint renders a workspace template with sample context", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-cli-lint-template-"));
    try {
      await writeWorkspaceFile(
        tempDir,
        "templates/custom.summary.md.hbs",
        "## {{summary}}\n\n{{#each problems}}- `{{location}}`: {{message}}\n{{/each}}",
      );
      const stdout = new MemoryWriter();
      const stderr = new MemoryWriter();
      const exitCode = await runCli(
        ["lint", "--template", "templates/custom.summary.md.hbs", "--template-kind", "summary"],
        { cwd: tempDir, stdout, stderr },
      );

      expect(exitCode).toBe(0);
      expect(stderr.output).toBe("");
      const parsed = JSON.parse(stdout.output) as { checks: Array<{ kind: string; templateKind?: string; renderedBytes?: number }> };
      expect(parsed.checks).toEqual([
        expect.objectContaining({ kind: "template", ok: true, templateKind: "summary" }),
      ]);
      expect(parsed.checks[0]?.renderedBytes).toBeGreaterThan(0);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("lint returns an error when no lint target is available", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-cli-lint-empty-"));
    try {
      const stdout = new MemoryWriter();
      const stderr = new MemoryWriter();
      const exitCode = await runCli(["lint"], { cwd: tempDir, stdout, stderr });

      expect(exitCode).toBe(1);
      expect(stdout.output).toBe("");
      expect(stderr.output).toContain("requires --config, --template, or a config.yaml");
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("lint rejects invalid template kind values", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-cli-lint-kind-"));
    try {
      await writeWorkspaceFile(tempDir, "template.hbs", "{{summary}}\n");
      const stdout = new MemoryWriter();
      const stderr = new MemoryWriter();
      const exitCode = await runCli(
        ["lint", "--template", "template.hbs", "--template-kind", "invalid"],
        { cwd: tempDir, stdout, stderr },
      );

      expect(exitCode).toBe(1);
      expect(stdout.output).toBe("");
      expect(stderr.output).toContain("--template-kind must be summary or problem");
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("propagates author, sha, and url options into the resulting review event", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-cli-options-"));
    try {
      await writeWorkspaceFile(
        tempDir,
        "prompts/system/code-reviewer.system.md",
        "<task>\n{{TASK_CONTEXT}}\n</task>\n",
      );
      const stdout = new MemoryWriter();
      const stderr = new MemoryWriter();
      const exitCode = await runCli(
        [
          "review",
          "--repo",
          "owent/example",
          "--base-sha",
          "base-1",
          "--head-sha",
          "head-2",
          "--url",
          "https://example.com/owent/example/pulls/1",
          "--author-username",
          "owent",
          "--author-email",
          "owent@example.com",
          "--author-display-name",
          "OwEnt",
          "--operator-override",
          "Be terse.",
          "--memory-hint",
          "Recent memory.",
          "--task-context",
          "Custom task context",
        ],
        { cwd: tempDir, stdout, stderr },
      );
      expect(exitCode).toBe(0);
      const parsed = JSON.parse(stdout.output) as {
        reviewEvent: {
          baseSha?: string;
          headSha?: string;
          url?: string;
          author?: { username?: string; email?: string; displayName?: string };
        };
        reviewPreparation?: { taskContext?: string };
      };
      expect(parsed.reviewEvent.baseSha).toBe("base-1");
      expect(parsed.reviewEvent.headSha).toBe("head-2");
      expect(parsed.reviewEvent.url).toBe("https://example.com/owent/example/pulls/1");
      expect(parsed.reviewEvent.author?.username).toBe("owent");
      expect(parsed.reviewEvent.author?.email).toBe("owent@example.com");
      expect(parsed.reviewEvent.author?.displayName).toBe("OwEnt");
      expect(parsed.reviewPreparation?.taskContext).toBe("Custom task context");
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  describe("eval command", () => {
    it("returns an error when the eval directory does not exist", async () => {
      const tempDir = await mkdtemp(join(tmpdir(), "aicr-cli-eval-nodir-"));
      try {
        const stdout = new MemoryWriter();
        const stderr = new MemoryWriter();
        const exitCode = await runCli(
          ["eval", "--eval-dir", join(tempDir, "nonexistent")],
          { cwd: tempDir, stdout, stderr },
        );
        expect(exitCode).toBe(1);
        expect(stderr.output).toContain("directory not found");
      } finally {
        await rm(tempDir, { recursive: true, force: true });
      }
    });

    it("validates eval fixtures without loading config or LLM", async () => {
      const tempDir = await mkdtemp(join(tmpdir(), "aicr-cli-eval-validate-"));
      try {
        await mkdir(join(tempDir, "eval"));
        await writeFile(
          join(tempDir, "eval", "sample.json"),
          JSON.stringify({
            id: "sample",
            description: "test",
            changedFiles: ["a.ts"],
            diff: "diff content",
            expectedProblems: [
              { file: "a.ts", line: 1, severity: "low", category: "style", messagePattern: "test" },
            ],
          }),
          "utf8",
        );
        const stdout = new MemoryWriter();
        const stderr = new MemoryWriter();
        const exitCode = await runCli(["eval", "--validate-only"], { cwd: tempDir, stdout, stderr });

        expect(exitCode).toBe(0);
        expect(stderr.output).toBe("");
        const parsed = JSON.parse(stdout.output) as { ok: boolean; fixtureCount: number; fixtures: string[] };
        expect(parsed.ok).toBe(true);
        expect(parsed.fixtureCount).toBe(1);
        expect(parsed.fixtures).toEqual(["sample"]);
      } finally {
        await rm(tempDir, { recursive: true, force: true });
      }
    });

    it("checks hunk counts and current anchors before loading a model", async () => {
      const cwd = await mkdtemp(join(tmpdir(), "aicr-eval-patch-"));
      try {
        await mkdir(join(cwd, "eval"));
        const file = join(cwd, "eval", "patch.json");
        const check = async (count: number, line: number) => {
          const stderr = new MemoryWriter();
          await writeFile(file, JSON.stringify({ id: "patch", description: "counts", changedFiles: ["new.ts"],
            diff: `diff --git a/old.ts b/new.ts\n--- a/old.ts\n+++ b/new.ts\n@@ -1 +1,${count} @@\n-old\n+new\n@@ -8 +8 @@\n-x\n+y\n\\ No newline at end of file\n`,
            expectedProblems: [{ file: "new.ts", line, severity: "high", category: "correctness" }] }));
          const code = await runCli(["eval", "--validate-only"], { cwd, stdout: new MemoryWriter(), stderr });
          return { code, error: stderr.output };
        };
        expect(await check(1, 8)).toEqual({ code: 0, error: "" });
        expect((await check(2, 8)).error).toContain("patch.json:$.diff");
        expect((await check(1, 4)).error).toContain("patch.json:$.expectedProblems[0].line");
        const deletion = { id: "delete", description: "removed check", changedFiles: ["old.ts"],
          diff: "diff --git a/old.ts b/old.ts\ndeleted file mode 100644\n--- a/old.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-guard();\n",
          expectedProblems: [{ file: "old.ts", line: 1, severity: "high", category: "correctness" }] };
        await writeFile(file, JSON.stringify(deletion));
        expect(await runCli(["eval", "--validate-only"], { cwd, stdout: new MemoryWriter(), stderr: new MemoryWriter() })).toBe(0);
        await writeFile(file, JSON.stringify({ ...deletion, changedFiles: ["unrelated.ts"] }));
        const stderr = new MemoryWriter();
        expect(await runCli(["eval", "--validate-only"], { cwd, stdout: new MemoryWriter(), stderr })).toBe(1);
        expect(stderr.output).toContain("file missing from changedFiles: old.ts");
      } finally {
        await rm(cwd, { recursive: true, force: true });
      }
    });

    it("returns eval fixture validation errors before loading config", async () => {
      const tempDir = await mkdtemp(join(tmpdir(), "aicr-cli-eval-invalid-"));
      try {
        await mkdir(join(tempDir, "eval"));
        await writeFile(
          join(tempDir, "eval", "bad.json"),
          JSON.stringify({ id: "bad", description: "bad", changedFiles: [], diff: "" }),
          "utf8",
        );
        const stdout = new MemoryWriter();
        const stderr = new MemoryWriter();
        const exitCode = await runCli(["eval", "--validate-only"], { cwd: tempDir, stdout, stderr });

        expect(exitCode).toBe(1);
        expect(stdout.output).toBe("");
        expect(stderr.output).toContain("fixture validation failed");
        expect(stderr.output).toContain("bad.json:$.changedFiles");
        expect(stderr.output).toContain("bad.json:$.diff");
      } finally {
        await rm(tempDir, { recursive: true, force: true });
      }
    });

    it("returns an error when the config file does not exist", async () => {
      const tempDir = await mkdtemp(join(tmpdir(), "aicr-cli-eval-nocfg-"));
      try {
        await mkdir(join(tempDir, "eval"));
        await writeFile(
          join(tempDir, "eval", "test.json"),
          JSON.stringify({ id: "t", description: "test", changedFiles: ["a.ts"], diff: "diff content" }),
          "utf8",
        );
        const stdout = new MemoryWriter();
        const stderr = new MemoryWriter();
        const exitCode = await runCli(["eval"], { cwd: tempDir, stdout, stderr });
        expect(exitCode).toBe(1);
        expect(stderr.output).toContain("config file not found");
      } finally {
        await rm(tempDir, { recursive: true, force: true });
      }
    });

    it("returns an error when the eval directory has no JSON fixtures", async () => {
      const tempDir = await mkdtemp(join(tmpdir(), "aicr-cli-eval-empty-"));
      try {
        await mkdir(join(tempDir, "eval"));
        await writeWorkspaceFile(
          tempDir,
          "config.yaml",
          [
            "triggers:",
            "  - name: test",
            "    kind: gitea",
            "outputs:",
            "  channels:",
            "    - name: ch",
            "      kind: gitea_pr_review",
            "workspaces:",
            "  instances:",
            "    ws:",
            "      source_repo:",
            "        trigger: test",
            "        repo: test/repo",
          ].join("\n"),
        );
        const stdout = new MemoryWriter();
        const stderr = new MemoryWriter();
        const exitCode = await runCli(["eval"], { cwd: tempDir, stdout, stderr });
        expect(exitCode).toBe(1);
        expect(stderr.output).toContain("no .json example files found");
      } finally {
        await rm(tempDir, { recursive: true, force: true });
      }
    });

    it("accepts --eval-dir to override the default eval directory path", async () => {
      const tempDir = await mkdtemp(join(tmpdir(), "aicr-cli-eval-dirflag-"));
      try {
        const customEvalDir = join(tempDir, "custom-eval");
        await mkdir(customEvalDir);
        await writeFile(
          join(customEvalDir, "sample.json"),
          JSON.stringify({ id: "sample", description: "test", changedFiles: ["a.ts"], diff: "diff content" }),
          "utf8",
        );
        await writeWorkspaceFile(
          tempDir,
          "config.yaml",
          [
            "triggers:",
            "  - name: test",
            "    kind: gitea",
            "outputs:",
            "  channels:",
            "    - name: ch",
            "      kind: gitea_pr_review",
            "workspaces:",
            "  instances:",
            "    ws:",
            "      source_repo:",
            "        trigger: test",
            "        repo: test/repo",
          ].join("\n"),
        );
        const stdout = new MemoryWriter();
        const stderr = new MemoryWriter();
        const exitCode = await runCli(
          ["eval", "--eval-dir", customEvalDir],
          { cwd: tempDir, stdout, stderr },
        );
        expect(exitCode).toBe(1);
        expect(stderr.output).toContain("aicr eval failed:");
      } finally {
        await rm(tempDir, { recursive: true, force: true });
      }
    });
  });
});

import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ChatCompletionInput } from "@aicr/llm";
import { describe, expect, it, vi } from "vitest";

const server = vi.hoisted(() => ({
  bootstrap: vi.fn(),
  close: vi.fn(),
  review: vi.fn(),
  summarize: vi.fn(() => ({})),
}));

vi.mock("@aicr/server", async importOriginal => ({
  ...await importOriginal<object>(),
  bootstrapServerApp: server.bootstrap,
  closeServerApp: server.close,
  runReviewOrchestration: server.review,
  summarizeReviewOrchestrationForWebhook: server.summarize,
}));

import { runCli } from "../src/app.js";

class MemoryWriter {
  output = "";
  write(text: string): void { this.output += text; }
}

async function writeFixture(root: string, path: string, content: string) {
  const target = join(root, path);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, content);
}

describe("review dry-run runtime options", () => {
  it("uses the bootstrap generation scope and per-run model budget hooks", async () => {
    const root = await mkdtemp(join(tmpdir(), "aicr-cli-resolved-options-"));
    await writeFixture(root, "config.yaml", "{}\n");
    await writeFixture(root, "prompts/system/code-reviewer.system.md", "{{TASK_CONTEXT}}\n");
    const budgetHook = vi.fn(async () => {});
    const optionsResolver = vi.fn(async () => ({ beforeAgentCall: budgetHook }));
    const executionScope = vi.fn(async (_context: unknown, run: () => Promise<unknown>) => run());
    const liveRuns = { start: vi.fn() };
    const onExecutionStart = vi.fn();
    const postRunCallback = vi.fn();
    const orchestration = {
      baseSystemPrompt: "Review.",
      sourceRootResolver: () => "/not-the-cli-source",
      runtimeDirsResolver: () => undefined,
      liveRuns,
      onExecutionStart,
      postRunCallback,
      vcs: { kind: "git" },
      llm: { complete: vi.fn() },
      model: { providerKind: "openai_compatible", providerId: "p", modelId: "m" },
      dryRun: false,
      optionsResolver,
      executionScope,
    };
    server.bootstrap.mockResolvedValue({ reviewOrchestration: orchestration });
    server.close.mockResolvedValue(undefined);
    server.review.mockImplementation(async (context, options) => {
      expect(options.dryRun).toBe(true);
      expect(options).not.toHaveProperty("liveRuns");
      expect(options).not.toHaveProperty("onExecutionStart");
      expect(options).not.toHaveProperty("postRunCallback");
      expect(options.sourceRootResolver(context.reviewEvent)).toBe(root);
      expect(options.optionsResolver).toBe(optionsResolver);
      expect(options.executionScope).toBe(executionScope);
      const resolved = await options.optionsResolver(context);
      await options.executionScope(context, async () => resolved.beforeAgentCall(options.model));
      return { outputState: { problems: [], summaries: [] } };
    });
    try {
      const stdout = new MemoryWriter();
      const stderr = new MemoryWriter();
      const exitCode = await runCli(["review", "--repo", "owent/example", "--dry-run", "--source-root", "."], {
        cwd: root, stdout, stderr,
      });
      expect(exitCode, stderr.output).toBe(0);
      expect(optionsResolver).toHaveBeenCalledOnce();
      expect(executionScope).toHaveBeenCalledOnce();
      expect(budgetHook).toHaveBeenCalledWith(orchestration.model);
      expect(server.close).toHaveBeenCalledOnce();
      expect(JSON.parse(stdout.output).reviewRun).toEqual({});
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("eval candidate verification", () => {
  it.each([["0"], ["101"], ["1.5"], ["1", "--validate-only"], ["1", "--routing-captures", "file"]])(
    "rejects invalid verification options before loading fixtures (%s)", async (...args) => {
      const stderr = new MemoryWriter();
      expect(await runCli(["eval", "--verify-candidates", ...args], { stderr, stdout: new MemoryWriter() })).toBe(1);
      expect(stderr.output).toContain("--verify-candidates requires eval");
    });

  it("shows a simulated lost high-risk match without changing the primary result, exit or prompt", async () => {
    const scratch = join("build", "tmp", "review-quality");
    await mkdir(scratch, { recursive: true });
    const root = await mkdtemp(join(scratch, "candidate-"));
    try {
      await writeFixture(root, "config.yaml", "{}\n");
      await writeFixture(root, "prompts/system/code-reviewer.system.md", "{{TASK_CONTEXT}}\n");
      const finding = { file: "a.ts", line: 1, category: "logic", severity: "high" };
      await writeFixture(root, "eval/test.json", JSON.stringify({
        id: "hidden-id", description: "hidden-label", changedFiles: ["a.ts"],
        diff: "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-return a;\n+return b;\n",
        expectedProblems: [finding],
      }));
      const model = { providerKind: "openai_compatible", providerId: "p", modelId: "m" } as const;
      const complete = vi.fn(async (input: ChatCompletionInput) => {
        const finish = await input.beginModelRequest!(model);
        await finish({ state: "completed" });
        return { ...model, raw: {}, content: JSON.stringify({
          verdict: "refuted", reason: "contradicted", sources: [1], suggestion: "unverified", suggestionSources: [],
        }) };
      });
      const modelOptionsResolver = vi.fn(() => ({ model, llm: { complete } }));
      server.bootstrap.mockResolvedValue({ reviewOrchestration: { modelOptionsResolver } });
      server.review.mockResolvedValue({ outputState: {
        problems: [{ ...finding, message: "Wrong variable" }], summaries: [{ markdown: "private-summary" }],
      } });
      const run = async (...args: string[]) => {
        const stdout = new MemoryWriter();
        const stderr = new MemoryWriter();
        expect(await runCli(["eval", ...args], { cwd: root, stdout, stderr }), stderr.output).toBe(0);
        return JSON.parse(stdout.output);
      };
      const baseline = await run();
      expect(baseline).not.toHaveProperty("verification");
      expect(complete).not.toHaveBeenCalled();
      const shadow = await run("--verify-candidates", "2");
      expect(shadow.quality).toEqual(baseline.quality);
      expect(shadow.verification).toMatchObject({
        requests: 1, simulatedQuality: { matched: 0, highOrCriticalRecall: 0 }, lostMatches: [{ sample: 0, count: 1 }],
      });
      expect(modelOptionsResolver).toHaveBeenCalledWith("eval");
      expect(JSON.stringify(complete.mock.calls[0]![0].messages)).not.toMatch(/hidden-|private-summary|expectedProblems/u);
      modelOptionsResolver.mockImplementation(() => { throw new Error("private failure"); });
      const failed = await run("--verify-candidates", "2");
      expect(failed.quality).toEqual(baseline.quality);
      expect(failed.verification).toEqual({ error: "verification_unavailable" });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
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

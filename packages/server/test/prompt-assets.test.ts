import { readdirSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { createReviewEvent, loadSystemPromptTemplateSync } from "@aicr/core";
import { AICR_OUTPUT_TOOL_DESCRIPTIONS } from "@aicr/mcp-output";
import type { ChatCompletionInput } from "@aicr/llm";
import { parseUnifiedDiff } from "@aicr/vcs";
import { describe, expect, it, vi } from "vitest";

import { AUTHOR_IDENTITY_SYSTEM_PROMPT } from "../src/author-identity.js";
import { candidatePromptDigest } from "../src/candidate-verification.js";
import { DEFAULT_TRIAGE_SYSTEM_PROMPT } from "../src/issue-triage.js";
import { PROBLEM_RESOLUTION_SYSTEM_PROMPT } from "../src/problem-resolution.js";
import { buildOutputSurfaceHint, runReviewOrchestration } from "../src/review-orchestrator.js";
import { specialistPromptDigest } from "../src/specialist-review.js";

const promptsRoot = resolve(fileURLToPath(new URL("../../../prompts/system", import.meta.url)));

function collectPromptFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectPromptFiles(fullPath));
    } else if (entry.isFile() && entry.name.endsWith(".system.md")) {
      files.push(fullPath);
    }
  }
  return files;
}

describe("prompts/system asset loading", () => {
  it("loads every .system.md asset cleanly and wires specialist/auxiliary prompt exports", () => {
    const files = collectPromptFiles(promptsRoot);
    expect(files.length).toBeGreaterThanOrEqual(30);
    for (const file of files) {
      const body = loadSystemPromptTemplateSync(file);
      expect(body.length, file).toBeGreaterThan(20);
      expect(body, file).not.toMatch(/^---\n/u);
    }

    expect(AUTHOR_IDENTITY_SYSTEM_PROMPT).toContain("directory candidate");
    expect(DEFAULT_TRIAGE_SYSTEM_PROMPT).toContain("keep_open");
    expect(PROBLEM_RESOLUTION_SYSTEM_PROMPT).toContain("fingerprint");
    expect(candidatePromptDigest).toMatch(/^[0-9a-f]{64}$/u);
    expect(specialistPromptDigest).toMatch(/^[0-9a-f]{64}$/u);
  });
});

describe("buildOutputSurfaceHint", () => {
  it("selects Mermaid for native or image channels and ASCII only for text-only IM", () => {
    expect(buildOutputSurfaceHint([])).toBeUndefined();
    const tool = AICR_OUTPUT_TOOL_DESCRIPTIONS["aicr.publish_summary"];
    expect(tool).toContain("image-capable IM, ASCII only for text-only IM");
    expect(tool).toContain("96 characters and edge labels to 12");
    expect(tool).not.toContain("plain text within IM");
    expect(buildOutputSurfaceHint(["feishu_app"])).toContain("fenced mermaid diagram");

    const vcsOnly = buildOutputSurfaceHint(["github_pr_review", "gitea_problem_issue"]);
    expect(vcsOnly).toContain("fenced mermaid diagram");
    expect(vcsOnly).toContain("call chain");
    expect(vcsOnly).toContain("affected data layer");

    const imOnly = buildOutputSurfaceHint(["wecom_bot", "discord_bot"]);
    expect(imOnly).toContain("IM only");
    expect(imOnly).toContain("fenced mermaid diagram");
    expect(buildOutputSurfaceHint(["feishu_bot", "slack_app"])).toContain("do not use mermaid");
    expect(buildOutputSurfaceHint(["feishu_bot_image"])).toContain("fenced mermaid diagram");
    expect(imOnly).toContain("discord_bot (~1900 chars)");
    expect(imOnly).toContain("wecom_bot (~4096B)");

    const mixed = buildOutputSurfaceHint(["gitlab_mr_review", "feishu_app"]);
    expect(mixed).toContain("fenced mermaid diagram");
    expect(mixed).toContain("feishu_app (~30KiB)");
    expect(mixed).toContain("concise for IM delivery");
  });

  it("injects the resolved output surface hint into review prompts on both normal and compressed paths", async () => {
    await mkdir("build/tmp", { recursive: true });
    const root = await mkdtemp(join(process.cwd(), "build/tmp/output-surface-hint-"));
    const event = createReviewEvent({
      triggerName: "p4-main",
      provider: "p4",
      workspaceId: "ws",
      targetKind: "commit",
      repoRef: "//depot/main",
      baseSha: "100",
      headSha: "101",
      changedFiles: ["src/service.ts"],
      author: { username: "dev" },
      reason: "p4:submit",
    });

    const runWithSurface = async (channelKinds: readonly string[], compressed: boolean) => {
      const captured: ChatCompletionInput[] = [];
      const bigBody = compressed ? `const pad = "${"x".repeat(6000)}";` : "const value = 1;";
      const result = await runReviewOrchestration(
        { reviewEvent: event },
        {
          dryRun: true,
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => root,
          outputChannelKindsResolver: () => channelKinds,
          vcs: {
            kind: "p4",
            async listChanges() {
              return { baseRevision: "100", headRevision: "101", files: ["src/service.ts"] };
            },
            async fetchScoped(range, ws) {
              return { workspaceId: ws.id, rootDir: root, fetchedFiles: [...range.files] };
            },
            async fetchExtraContext(req) {
              return { path: req.path, content: bigBody };
            },
            async diff() {
              return parseUnifiedDiff(
                [
                  "diff --git a/src/service.ts b/src/service.ts",
                  "--- a/src/service.ts",
                  "+++ b/src/service.ts",
                  "@@ -1 +1,2 @@",
                  " export function save() {",
                  `+${bigBody}`,
                ].join("\n"),
              );
            },
          },
          model: {
            providerId: "mock",
            providerKind: "openai_compatible",
            modelId: "mock-model",
            contextWindow: 32_768,
            maxOutputTokens: 512,
          },
          ...(compressed
            ? {
                compression: { triggerTokens: 200 },
                summarizeModel: {
                  providerId: "mock",
                  providerKind: "openai_compatible",
                  modelId: "mock-summary",
                },
                summarizeClient: {
                  async complete() {
                    return {
                      providerId: "mock",
                      modelId: "mock-summary",
                      content: '{"impact":"high","dangers":["missing tx"],"keyHunks":[0],"desc":"updates save","highRisk":true}',
                      raw: {},
                    };
                  },
                },
              }
            : {}),
          llm: {
            complete: vi.fn(async (input: ChatCompletionInput) => {
              captured.push(input);
              return {
                providerId: "mock",
                modelId: "mock-model",
                content: '{"toolCalls":[{"name":"aicr.skip","input":{"reason":"lgtm"}}]}',
                raw: {},
              };
            }),
          },
        },
      );
      expect(result.compressed ?? false).toBe(compressed);
      return captured[0]?.messages[0]?.content ?? "";
    };

    try {
      const imNormal = await runWithSurface(["wecom_bot"], false);
      expect(imNormal).toContain("Output surface: IM only (wecom_bot (~4096B))");
      expect(imNormal).toContain("fenced mermaid diagram");

      const vcsCompressed = await runWithSurface(["github_problem_issue"], true);
      expect(vcsCompressed).toContain("Output surface: VCS PR/MR or issue (github_problem_issue)");
      expect(vcsCompressed).toContain("fenced mermaid diagram");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

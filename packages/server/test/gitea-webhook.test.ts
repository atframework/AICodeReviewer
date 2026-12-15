import { createHmac } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { LlmFallbackExhaustedError, type ChatCompletionClient, type ModelSpec } from "@aicr/llm";
import type { ReviewProblem } from "@aicr/outputs";
import { parseUnifiedDiff, type ChangeRange } from "@aicr/vcs";
import { describe, expect, it, vi } from "vitest";

import { createServerApp } from "../src/index.js";

const webhookSecret = "top-secret";

function signWithSecret(payload: string, secret: string): string {
  return createHmac("sha256", secret).update(payload).digest("hex");
}

function sign(payload: string): string {
  return signWithSecret(payload, webhookSecret);
}

async function writeWorkspaceFile(rootDir: string, relativePath: string, content: string): Promise<void> {
  const filePath = join(rootDir, relativePath);
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, content, "utf8");
}

describe("createServerApp", () => {
  it("accepts a signed Gitea pull_request webhook and translates it into a ReviewEvent", async () => {
    const app = createServerApp({
      gitea: {
        triggerName: "gitea-internal",
        workspaceId: "gitea-internal-owent-example",
        webhookSecret,
      },
    });
    const payload = JSON.stringify({
      action: "opened",
      repository: {
        full_name: "owent/example",
      },
      sender: {
        login: "owent",
        email: "owent@example.com",
        full_name: "OwEnt",
      },
      pull_request: {
        html_url: "https://gitea.internal.corp/owent/example/pulls/42",
        base: { sha: "base-sha" },
        head: { sha: "head-sha" },
      },
    });

    const response = await app.request("/webhooks/gitea", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-gitea-event": "pull_request",
        "x-gitea-signature": sign(payload),
      },
      body: payload,
    });
    const body = (await response.json()) as { accepted: boolean; reviewEvent?: { repoRef: string; headSha?: string } };

    expect(response.status).toBe(202);
    expect(body.accepted).toBe(true);
    expect(body.reviewEvent?.repoRef).toBe("owent/example");
    expect(body.reviewEvent?.headSha).toBe("head-sha");
  });

  it("ignores a pull_request whose target branch is outside the workspace allowlist", async () => {
    const app = createServerApp({
      gitea: {
        triggerName: "gitea-internal",
        workspaceId: "gitea-internal-owent-example",
        webhookSecret,
      },
      getPullRequestTargetBranches: () => ["main"],
    });
    const payload = JSON.stringify({
      action: "opened",
      repository: { full_name: "owent/example" },
      sender: { login: "owent" },
      pull_request: {
        html_url: "https://gitea.internal.corp/owent/example/pulls/43",
        base: { sha: "base-sha", ref: "dev" },
        head: { sha: "head-sha", ref: "feature/x" },
      },
    });

    const response = await app.request("/webhooks/gitea", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-gitea-event": "pull_request",
        "x-gitea-signature": sign(payload),
      },
      body: payload,
    });
    const body = (await response.json()) as {
      accepted: boolean;
      reason?: string;
      branch?: string;
      reviewEvent?: unknown;
    };

    expect(response.status).toBe(200);
    expect(body.accepted).toBe(false);
    expect(body.reason).toBe("target_branch_not_watched");
    expect(body.branch).toBe("dev");
    expect(body.reviewEvent).toBeUndefined();
  });

  it("accepts a pull_request targeting a watched branch and maps targetBranch", async () => {
    const app = createServerApp({
      gitea: {
        triggerName: "gitea-internal",
        workspaceId: "gitea-internal-owent-example",
        webhookSecret,
      },
      getPullRequestTargetBranches: () => ["main"],
    });
    const payload = JSON.stringify({
      action: "opened",
      repository: { full_name: "owent/example" },
      sender: { login: "owent" },
      pull_request: {
        html_url: "https://gitea.internal.corp/owent/example/pulls/42",
        base: { sha: "base-sha", ref: "main" },
        head: { sha: "head-sha", ref: "feature/x" },
      },
    });

    const response = await app.request("/webhooks/gitea", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-gitea-event": "pull_request",
        "x-gitea-signature": sign(payload),
      },
      body: payload,
    });
    const body = (await response.json()) as {
      accepted: boolean;
      reviewEvent?: { targetBranch?: string; branch?: string };
    };

    expect(response.status).toBe(202);
    expect(body.accepted).toBe(true);
    expect(body.reviewEvent?.targetBranch).toBe("main");
    expect(body.reviewEvent?.branch).toBe("feature/x");
  });

  it("fails open when the pull_request payload carries no base ref", async () => {
    const app = createServerApp({
      gitea: {
        triggerName: "gitea-internal",
        workspaceId: "gitea-internal-owent-example",
        webhookSecret,
      },
      getPullRequestTargetBranches: () => ["main"],
    });
    const payload = JSON.stringify({
      action: "opened",
      repository: { full_name: "owent/example" },
      sender: { login: "owent" },
      pull_request: {
        html_url: "https://gitea.internal.corp/owent/example/pulls/42",
        base: { sha: "base-sha" },
        head: { sha: "head-sha" },
      },
    });

    const response = await app.request("/webhooks/gitea", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-gitea-event": "pull_request",
        "x-gitea-signature": sign(payload),
      },
      body: payload,
    });
    const body = (await response.json()) as {
      accepted: boolean;
      reviewEvent?: { targetBranch?: string };
    };

    expect(response.status).toBe(202);
    expect(body.accepted).toBe(true);
    expect(body.reviewEvent?.targetBranch).toBeUndefined();
  });

  it("enriches a Gitea /aicr review comment on a pull request with fetched PR details", async () => {
    const prApiUrl = "https://gitea.internal.corp/api/v1/repos/owent/example/pulls/42";
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(
        async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          expect(url).toBe(prApiUrl);
          expect(new Headers(init?.headers).get("authorization")).toBe("token gitea-token");
          return new Response(
            JSON.stringify({
              title: "Fix the login bug",
              html_url: "https://gitea.internal.corp/owent/example/pulls/42",
              head: { sha: "comment-head-sha", ref: "feature/login" },
              base: { sha: "comment-base-sha", ref: "main" },
              user: { login: "owent" },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        },
      );

    try {
      const app = createServerApp({
        gitea: {
          triggerName: "gitea-internal",
          workspaceId: "gitea-internal-owent-example",
          webhookSecret,
          token: "gitea-token",
        },
      });

      const payload = JSON.stringify({
        action: "created",
        repository: { full_name: "owent/example" },
        sender: { login: "commenter" },
        issue: {
          number: 42,
          title: "Original issue title",
          pull_request: {
            url: prApiUrl,
            html_url: "https://gitea.internal.corp/owent/example/pulls/42",
          },
        },
        comment: { body: "Please take a look /aicr review", user: { login: "commenter" } },
      });

      const response = await app.request("/webhooks/gitea", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-gitea-event": "issue_comment",
          "x-gitea-signature": sign(payload),
        },
        body: payload,
      });
      const body = (await response.json()) as {
        accepted: boolean;
        reviewEvent?: {
          targetKind: string;
          headSha?: string;
          baseSha?: string;
          branch?: string;
          targetBranch?: string;
          reason?: string;
          title?: string;
        };
      };

      expect(response.status).toBe(202);
      expect(body.accepted).toBe(true);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(body.reviewEvent?.targetKind).toBe("pull_request");
      expect(body.reviewEvent?.headSha).toBe("comment-head-sha");
      expect(body.reviewEvent?.baseSha).toBe("comment-base-sha");
      expect(body.reviewEvent?.branch).toBe("feature/login");
      expect(body.reviewEvent?.targetBranch).toBe("main");
      expect(body.reviewEvent?.reason).toBe("gitea:comment_review");
      expect(body.reviewEvent?.title).toBe("Fix the login bug");
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("accepts a signed Gitea pull_request_review_request webhook and triggers review_requested", async () => {
    const app = createServerApp({
      gitea: {
        triggerName: "gitea-internal",
        workspaceId: "gitea-internal-owent-example",
        webhookSecret,
      },
    });
    const payload = JSON.stringify({
      action: "review_requested",
      repository: {
        full_name: "owent/example",
      },
      sender: {
        login: "maintainer",
      },
      pull_request: {
        body: "## Goal\nKeep sessions live.\n## Tests\nReplay logout.\n## Notes\nDo not copy this.",
        html_url: "https://gitea.internal.corp/owent/example/pulls/42",
        base: { sha: "base-sha" },
        head: { sha: "head-sha", ref: "feature/auth" },
      },
      requested_reviewer: {
        login: "aicr-bot",
      },
    });

    const response = await app.request("/webhooks/gitea", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-gitea-event": "pull_request",
        "x-gitea-event-type": "pull_request_review_request",
        "x-gitea-signature": sign(payload),
      },
      body: payload,
    });
    const body = (await response.json()) as {
      accepted: boolean;
      reviewEvent?: {
        rawEventName?: string;
        reason?: string;
        targetKind?: string;
        branch?: string;
      };
    };

    expect(response.status).toBe(202);
    expect(body.accepted).toBe(true);
    expect(body.reviewEvent).toMatchObject({
      rawEventName: "pull_request_review_request",
      reason: "gitea:review_requested",
      reviewIntent: { goal: "Keep sessions live.", tests: "Replay logout." },
      targetKind: "pull_request",
      branch: "feature/auth",
    });
  });

  it("retries async trigger processing before marking the run complete", async () => {
    vi.useFakeTimers();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const sourceRootResolver = vi.fn()
      .mockImplementationOnce(() => {
        throw new Error("fetch failed");
      })
      .mockReturnValue(undefined);
    try {
      const app = createServerApp({
        gitea: {
          triggerName: "gitea-internal",
          workspaceId: "gitea-internal-owent-example",
          webhookSecret,
        },
        asyncTriggers: true,
        triggerRetry: {
          attempts: 2,
          backoff: {
            kind: "constant",
            base_ms: 5,
            max_ms: 5,
            jitter: false,
          },
        },
        reviewPreparation: {
          baseSystemPrompt: "test",
          sourceRootResolver,
        },
      });
      const payload = JSON.stringify({
        action: "opened",
        repository: { full_name: "owent/example" },
        sender: { login: "owent" },
        pull_request: {
          html_url: "https://gitea.internal.corp/owent/example/pulls/42",
          base: { sha: "base-sha" },
          head: { sha: "head-sha" },
        },
      });

      const response = await app.request("/webhooks/gitea", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-gitea-event": "pull_request",
          "x-gitea-signature": sign(payload),
        },
        body: payload,
      });

      expect(response.status).toBe(202);
      await vi.runOnlyPendingTimersAsync();
      expect(sourceRootResolver).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("trigger processing failed, retrying"));

      await vi.advanceTimersByTimeAsync(5);
      expect(sourceRootResolver).toHaveBeenCalledTimes(2);
    } finally {
      warnSpy.mockRestore();
      infoSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("retries transient async trigger failures three times by default", async () => {
    vi.useFakeTimers();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const sourceRootResolver = vi.fn()
      .mockImplementationOnce(() => {
        const error = new Error("deadline exceeded");
        error.name = "TimeoutError";
        throw error;
      })
      .mockImplementationOnce(() => {
        const error = new Error("deadline exceeded");
        error.name = "TimeoutError";
        throw error;
      })
      .mockReturnValue(undefined);
    try {
      const app = createServerApp({
        gitea: {
          triggerName: "gitea-internal",
          workspaceId: "gitea-internal-owent-example",
          webhookSecret,
        },
        asyncTriggers: true,
        reviewPreparation: {
          baseSystemPrompt: "test",
          sourceRootResolver,
        },
      });
      const payload = JSON.stringify({
        action: "opened",
        repository: { full_name: "owent/example" },
        sender: { login: "owent" },
        pull_request: {
          html_url: "https://gitea.internal.corp/owent/example/pulls/42",
          base: { sha: "base-sha" },
          head: { sha: "head-sha" },
        },
      });

      const response = await app.request("/webhooks/gitea", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-gitea-event": "pull_request",
          "x-gitea-signature": sign(payload),
        },
        body: payload,
      });

      expect(response.status).toBe(202);
      await vi.runOnlyPendingTimersAsync();
      expect(sourceRootResolver).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(5100);
      expect(sourceRootResolver).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(10100);
      expect(sourceRootResolver).toHaveBeenCalledTimes(3);
    } finally {
      warnSpy.mockRestore();
      infoSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("does not retry context-overflow failures", async () => {
    vi.useFakeTimers();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-server-overflow-"));
    try {
      await writeWorkspaceFile(tempDir, "AGENTS.md", "# Root\n");
      await writeWorkspaceFile(tempDir, "src/app.ts", "const ok = false;\nreturn ok;\n");
      const overflowError = new Error("context length exceeded");
      overflowError.name = "AgentContextOverflowError";
      const complete = vi.fn().mockRejectedValue(overflowError);
      const llm: ChatCompletionClient = { complete };
      const model: ModelSpec = {
        providerKind: "openai_compatible",
        providerId: "openai-prod",
        modelId: "gpt-test",
      };
      const app = createServerApp({
        gitea: {
          triggerName: "gitea-internal",
          workspaceId: "ws",
          webhookSecret,
        },
        asyncTriggers: true,
        triggerRetry: {
          attempts: 3,
          backoff: { kind: "constant", base_ms: 5, max_ms: 5, jitter: false },
        },
        reviewOrchestration: {
          baseSystemPrompt: "test",
          sourceRootResolver: () => tempDir,
          vcs: {
            kind: "git",
            async listChanges(): Promise<ChangeRange> {
              return { baseRevision: "base-sha", headRevision: "head-sha", files: ["src/app.ts"] };
            },
            async fetchScoped(range, ws) {
              return { workspaceId: ws.id, rootDir: tempDir, fetchedFiles: [...range.files] };
            },
            async diff() {
              return parseUnifiedDiff(
                [
                  "diff --git a/src/app.ts b/src/app.ts",
                  "--- a/src/app.ts",
                  "+++ b/src/app.ts",
                  "@@ -1 +1,2 @@",
                  " const ok = true;",
                  "+return false;",
                ].join("\n"),
              );
            },
          },
          llm,
          model,
        },
      });
      const payload = JSON.stringify({
        action: "opened",
        repository: { full_name: "owent/example" },
        sender: { login: "owent" },
        pull_request: {
          html_url: "https://gitea.internal.corp/owent/example/pulls/42",
          base: { sha: "base-sha" },
          head: { sha: "head-sha" },
        },
      });

      const response = await app.request("/webhooks/gitea", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-gitea-event": "pull_request",
          "x-gitea-signature": sign(payload),
        },
        body: payload,
      });

      expect(response.status).toBe(202);
      await vi.waitFor(() => {
        expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("context_overflow"));
      }, { timeout: 2000, interval: 5 });
      expect(complete).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(60_000);
      expect(complete).toHaveBeenCalledTimes(1);
      expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining("trigger processing failed, retrying"));
    } finally {
      warnSpy.mockRestore();
      errorSpy.mockRestore();
      infoSpy.mockRestore();
      vi.useRealTimers();
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("does not retry deterministic non-IO failures", async () => {
    vi.useFakeTimers();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const sourceRootResolver = vi.fn().mockImplementation(() => {
      throw new Error("workspace directory /nope does not exist");
    });
    try {
      const app = createServerApp({
        gitea: {
          triggerName: "gitea-internal",
          workspaceId: "gitea-internal-owent-example",
          webhookSecret,
        },
        asyncTriggers: true,
        triggerRetry: {
          attempts: 3,
          backoff: { kind: "constant", base_ms: 5, max_ms: 5, jitter: false },
        },
        reviewPreparation: {
          baseSystemPrompt: "test",
          sourceRootResolver,
        },
      });
      const payload = JSON.stringify({
        action: "opened",
        repository: { full_name: "owent/example" },
        sender: { login: "owent" },
        pull_request: {
          html_url: "https://gitea.internal.corp/owent/example/pulls/42",
          base: { sha: "base-sha" },
          head: { sha: "head-sha" },
        },
      });

      const response = await app.request("/webhooks/gitea", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-gitea-event": "pull_request",
          "x-gitea-signature": sign(payload),
        },
        body: payload,
      });

      expect(response.status).toBe(202);
      await vi.runOnlyPendingTimersAsync();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(sourceRootResolver).toHaveBeenCalledTimes(1);
      expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining("trigger processing failed, retrying"));
      const failureLog = errorSpy.mock.calls
        .map(([entry]) => JSON.parse(String(entry)) as Record<string, unknown>)
        .find((entry) => entry.msg === "trigger processing failed");
      expect(failureLog?.attempts).toBeUndefined();
    } finally {
      warnSpy.mockRestore();
      errorSpy.mockRestore();
      infoSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("classifies a fallback-exhausted context overflow as context_overflow and does not retry", async () => {
    vi.useFakeTimers();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-server-overflow-fallback-"));
    try {
      await writeWorkspaceFile(tempDir, "AGENTS.md", "# Root\n");
      await writeWorkspaceFile(tempDir, "src/app.ts", "const ok = false;\nreturn ok;\n");
      const model: ModelSpec = {
        providerKind: "openai_compatible",
        providerId: "openai-prod",
        modelId: "gpt-test",
      };
      const exhausted = new LlmFallbackExhaustedError(
        new Error("maximum context length exceeded"),
        [model],
      );
      const complete = vi.fn().mockRejectedValue(exhausted);
      const llm: ChatCompletionClient = { complete };
      const app = createServerApp({
        gitea: {
          triggerName: "gitea-internal",
          workspaceId: "ws",
          webhookSecret,
        },
        asyncTriggers: true,
        triggerRetry: {
          attempts: 3,
          backoff: { kind: "constant", base_ms: 5, max_ms: 5, jitter: false },
        },
        reviewOrchestration: {
          baseSystemPrompt: "test",
          sourceRootResolver: () => tempDir,
          vcs: {
            kind: "git",
            async listChanges(): Promise<ChangeRange> {
              return { baseRevision: "base-sha", headRevision: "head-sha", files: ["src/app.ts"] };
            },
            async fetchScoped(range, ws) {
              return { workspaceId: ws.id, rootDir: tempDir, fetchedFiles: [...range.files] };
            },
            async diff() {
              return parseUnifiedDiff(
                [
                  "diff --git a/src/app.ts b/src/app.ts",
                  "--- a/src/app.ts",
                  "+++ b/src/app.ts",
                  "@@ -1 +1,2 @@",
                  " const ok = true;",
                  "+return false;",
                ].join("\n"),
              );
            },
          },
          llm,
          model,
        },
      });
      const payload = JSON.stringify({
        action: "opened",
        repository: { full_name: "owent/example" },
        sender: { login: "owent" },
        pull_request: {
          html_url: "https://gitea.internal.corp/owent/example/pulls/42",
          base: { sha: "base-sha" },
          head: { sha: "head-sha" },
        },
      });

      const response = await app.request("/webhooks/gitea", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-gitea-event": "pull_request",
          "x-gitea-signature": sign(payload),
        },
        body: payload,
      });

      expect(response.status).toBe(202);
      await vi.waitFor(() => {
        expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("context_overflow"));
      }, { timeout: 2000, interval: 5 });
      expect(complete).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(60_000);
      expect(complete).toHaveBeenCalledTimes(1);
      expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining("trigger processing failed, retrying"));
    } finally {
      warnSpy.mockRestore();
      errorSpy.mockRestore();
      infoSpy.mockRestore();
      vi.useRealTimers();
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("prepares a review prompt when review preparation is configured", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-server-review-"));

    try {
      await writeWorkspaceFile(tempDir, "src/AGENTS.md", "# Source\nUse transactions for auth writes.\n");
      const app = createServerApp({
        gitea: {
          triggerName: "gitea-internal",
          workspaceId: "gitea-internal-owent-example",
          webhookSecret,
        },
        reviewPreparation: {
          baseSystemPrompt: [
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
          sourceRootResolver: () => tempDir,
          changedPathsResolver: () => ["src/auth/login.ts"],
          maxPromptTokens: 200,
        },
      });
      const payload = JSON.stringify({
        action: "opened",
        repository: {
          full_name: "owent/example",
        },
        sender: {
          login: "owent",
        },
        pull_request: {
          html_url: "https://gitea.internal.corp/owent/example/pulls/42",
          base: { sha: "base-sha" },
          head: { sha: "head-sha" },
        },
      });

      const response = await app.request("/webhooks/gitea", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-gitea-event": "pull_request",
          "x-gitea-signature": sign(payload),
        },
        body: payload,
      });
      const body = (await response.json()) as {
        accepted: boolean;
        reviewPreparation?: {
          changedPathCount?: number;
          promptTokenEstimate?: number;
          instructionCount?: number;
          skillCount?: number;
          droppedAssetCount?: number;
          systemPrompt?: string;
          sourceRoot?: string;
          taskContext?: string;
        };
      };

      expect(response.status).toBe(202);
      expect(body.accepted).toBe(true);
      expect(body.reviewPreparation?.instructionCount).toBeGreaterThanOrEqual(1);
      expect(body.reviewPreparation?.changedPathCount).toBe(1);
      expect(body.reviewPreparation?.promptTokenEstimate).toBeGreaterThan(0);
      expect(body.reviewPreparation?.skillCount).toBe(0);
      expect(body.reviewPreparation?.droppedAssetCount).toBeGreaterThanOrEqual(0);
      expect(body.reviewPreparation).not.toHaveProperty("systemPrompt");
      expect(body.reviewPreparation).not.toHaveProperty("sourceRoot");
      expect(body.reviewPreparation).not.toHaveProperty("taskContext");
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("runs review orchestration after accepting a signed webhook", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-server-orchestration-"));

    try {
      await writeWorkspaceFile(tempDir, "AGENTS.md", "# Root\nReview only concrete defects.\n");
      await writeWorkspaceFile(tempDir, "src/app.ts", "const ok = false;\nreturn ok;\n");
      const model: ModelSpec = {
        providerKind: "openai_compatible",
        providerId: "openai-prod",
        modelId: "gpt-test",
      };
      const llm: ChatCompletionClient = {
        async complete(input) {
          expect(input.messages[0]?.content).toContain("Diff:");
          return {
            providerId: input.model.providerId,
            modelId: input.model.modelId,
            content: JSON.stringify({
              toolCalls: [
                {
                  name: "aicr.report_problem",
                  input: {
                    file: "src/app.ts",
                    line: 2,
                    severity: "medium",
                    category: "correctness",
                    message: "The new return path always reports failure.",
                  },
                },
                {
                  name: "aicr.publish_summary",
                  input: { markdown: "Found one issue." },
                },
              ],
            }),
            raw: {},
          };
        },
      };
      const publishedProblems: ReviewProblem[] = [];
      const app = createServerApp({
        gitea: {
          triggerName: "gitea-internal",
          workspaceId: "ws",
          webhookSecret,
        },
        reviewOrchestration: {
          baseSystemPrompt: [
            "<repo>",
            "{{REPO_INSTRUCTION_SUMMARIES}}",
            "</repo>",
            "<task>",
            "{{TASK_CONTEXT}}",
            "</task>",
          ].join("\n"),
          sourceRootResolver: () => tempDir,
          vcs: {
            kind: "git",
            async listChanges(): Promise<ChangeRange> {
              return { baseRevision: "base-sha", headRevision: "head-sha", files: ["src/app.ts"] };
            },
            async fetchScoped(range, ws) {
              return { workspaceId: ws.id, rootDir: tempDir, fetchedFiles: [...range.files] };
            },
            async fetchExtraContext(req) {
              return { path: req.path, content: "extra context" };
            },
            async diff() {
              return parseUnifiedDiff(
                [
                  "diff --git a/src/app.ts b/src/app.ts",
                  "--- a/src/app.ts",
                  "+++ b/src/app.ts",
                  "@@ -1 +1,2 @@",
                  " const ok = true;",
                  "+return false;",
                ].join("\n"),
              );
            },
          },
          llm,
          model,
          outputPublisher: {
            async publishProblem(problem) {
              publishedProblems.push(problem);
              return { channel: "gitea-pr", status: "published", raw: { id: 7 } };
            },
          },
        },
      });
      const payload = JSON.stringify({
        action: "opened",
        repository: { full_name: "owent/example" },
        sender: { login: "owent" },
        pull_request: {
          html_url: "https://gitea.internal.corp/owent/example/pulls/42",
          base: { sha: "base-sha" },
          head: { sha: "head-sha" },
        },
      });

      const response = await app.request("/webhooks/gitea", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-gitea-event": "pull_request",
          "x-gitea-signature": sign(payload),
        },
        body: payload,
      });
      const body = (await response.json()) as {
        accepted: boolean;
        reviewRun?: {
          status?: string;
          problemCount?: number;
          summaryCount?: number;
          dispatchCount?: number;
          promptTokenEstimate?: number;
          model?: { providerId?: string; modelId?: string };
          systemPrompt?: string;
        };
      };

      expect(response.status).toBe(202);
      expect(body.accepted).toBe(true);
      expect(body.reviewRun).toMatchObject({
        status: "published",
        problemCount: 1,
        summaryCount: 1,
        dispatchCount: 1,
        model: { providerId: "openai-prod", modelId: "gpt-test" },
      });
      expect(body.reviewRun?.promptTokenEstimate).toBeGreaterThan(0);
      expect(body.reviewRun).not.toHaveProperty("systemPrompt");
      expect(publishedProblems).toHaveLength(1);
      expect(publishedProblems[0]).toMatchObject({
        file: "src/app.ts",
        line: 2,
        severity: "medium",
        category: "correctness",
        message: "The new return path always reports failure.",
      });
      expect(publishedProblems[0]?.fingerprint).toMatch(/^[0-9a-f]{16}$/u);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("returns immediately in async trigger mode without waiting for LLM completion", async () => {
    vi.useFakeTimers();
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      let llmCalled = false;
      const model: ModelSpec = {
        providerKind: "openai_compatible",
        providerId: "openai-prod",
        modelId: "gpt-test",
      };
      const llm: ChatCompletionClient = {
        async complete() {
          llmCalled = true;
          return new Promise(() => {});
        },
      };
      const app = createServerApp({
        asyncTriggers: true,
        gitea: {
          triggerName: "gitea-internal",
          workspaceId: "ws",
          webhookSecret,
        },
        reviewOrchestration: {
          baseSystemPrompt: "<task>{{TASK_CONTEXT}}</task>",
          sourceRootResolver: () => "/tmp/not-used-before-response",
          vcs: {
            kind: "git",
            async listChanges(): Promise<ChangeRange> {
              throw new Error("listChanges should run in the background only");
            },
            async fetchScoped() {
              throw new Error("fetchScoped should run in the background only");
            },
            async fetchExtraContext() {
              throw new Error("fetchExtraContext should run in the background only");
            },
          },
          llm,
          model,
        },
      });
      const payload = JSON.stringify({
        action: "opened",
        repository: { full_name: "owent/example" },
        sender: { login: "owent" },
        pull_request: {
          html_url: "https://gitea.internal.corp/owent/example/pulls/42",
          base: { sha: "base-sha" },
          head: { sha: "head-sha" },
        },
      });

      const response = await app.request("/webhooks/gitea", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-gitea-event": "pull_request",
          "x-gitea-signature": sign(payload),
        },
        body: payload,
      });
      const body = (await response.json()) as {
        accepted: boolean;
        reviewRun?: unknown;
        processing?: { mode?: string; status?: string; runId?: string };
      };

      expect(response.status).toBe(202);
      expect(body.accepted).toBe(true);
      expect(body.reviewRun).toBeUndefined();
      expect(body.processing).toMatchObject({ mode: "background", status: "scheduled" });
      expect(body.processing?.runId).toMatch(/^[0-9a-f-]{36}$/u);
      expect(llmCalled).toBe(false);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
      infoSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it("rejects a webhook when the HMAC signature does not match", async () => {
    const app = createServerApp({
      gitea: {
        triggerName: "gitea-internal",
        workspaceId: "gitea-internal-owent-example",
        webhookSecret,
      },
    });
    const payload = JSON.stringify({
      repository: { full_name: "owent/example" },
      pull_request: { base: { sha: "base-sha" }, head: { sha: "head-sha" } },
    });

    const response = await app.request("/webhooks/gitea", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-gitea-event": "pull_request",
        "x-gitea-signature": "deadbeef",
      },
      body: payload,
    });
    const body = (await response.json()) as { accepted: boolean; reason?: string };

    expect(response.status).toBe(401);
    expect(body.accepted).toBe(false);
    expect(body.reason).toBe("invalid_signature");
  });

  it("rejects a webhook when the HMAC signature is not hexadecimal", async () => {
    const app = createServerApp({
      gitea: {
        triggerName: "gitea-internal",
        workspaceId: "gitea-internal-owent-example",
        webhookSecret,
      },
    });
    const payload = JSON.stringify({
      repository: { full_name: "owent/example" },
      pull_request: { base: { sha: "base-sha" }, head: { sha: "head-sha" } },
    });

    const response = await app.request("/webhooks/gitea", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-gitea-event": "pull_request",
        "x-gitea-signature": "z".repeat(64),
      },
      body: payload,
    });
    const body = (await response.json()) as { accepted: boolean; reason?: string };

    expect(response.status).toBe(401);
    expect(body.accepted).toBe(false);
    expect(body.reason).toBe("invalid_signature");
  });

  it("accepts a Forgejo push webhook through the shared adapter path", async () => {
    const app = createServerApp({
      forgejo: {
        triggerName: "forgejo-community",
        workspaceId: "forgejo-community-example",
        webhookSecret,
      },
    });
    const payload = JSON.stringify({
      before: "old-sha",
      after: "new-sha",
      compare_url: "https://codeberg.org/owent/example/compare/old...new",
      repository: {
        full_name: "owent/example",
      },
      pusher: {
        username: "owent",
        email: "owent@example.com",
        full_name: "OwEnt",
      },
    });

    const response = await app.request("/webhooks/forgejo", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-gitea-event": "push",
        "x-gitea-signature": sign(payload),
      },
      body: payload,
    });
    const body = (await response.json()) as { accepted: boolean; provider?: string; reviewEvent?: { targetKind?: string } };

    expect(response.status).toBe(202);
    expect(body.accepted).toBe(true);
    expect(body.provider).toBe("forgejo");
    expect(body.reviewEvent?.targetKind).toBe("push");
  });

  it("accepts a signed GitHub pull_request webhook", async () => {
    const app = createServerApp({
      github: {
        triggerName: "github-saas",
        workspaceId: "github-owent-example",
        webhookSecret,
      },
    });
    const payload = JSON.stringify({
      action: "opened",
      number: 42,
      repository: {
        full_name: "owent/example",
      },
      sender: {
        login: "owent",
        email: "owent@example.com",
      },
      pull_request: {
        html_url: "https://github.com/owent/example/pull/42",
        base: { sha: "base-sha" },
        head: { sha: "head-sha" },
      },
    });

    const response = await app.request("/webhooks/github", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "pull_request",
        "x-hub-signature-256": `sha256=${sign(payload)}`,
      },
      body: payload,
    });
    const body = (await response.json()) as {
      accepted: boolean;
      provider?: string;
      reviewEvent?: { provider?: string; repoRef?: string; targetKind?: string; headSha?: string; reason?: string };
    };

    expect(response.status).toBe(202);
    expect(body.accepted).toBe(true);
    expect(body.provider).toBe("github");
    expect(body.reviewEvent).toMatchObject({
      provider: "github",
      repoRef: "owent/example",
      targetKind: "pull_request",
      headSha: "head-sha",
      reason: "github:opened",
    });
  });

  it("accepts a signed GitHub pull_request review_requested webhook", async () => {
    const app = createServerApp({
      github: {
        triggerName: "github-saas",
        workspaceId: "github-owent-example",
        webhookSecret,
      },
    });
    const payload = JSON.stringify({
      action: "review_requested",
      number: 42,
      repository: {
        full_name: "owent/example",
      },
      sender: {
        login: "maintainer",
      },
      pull_request: {
        html_url: "https://github.com/owent/example/pull/42",
        base: { sha: "base-sha" },
        head: { sha: "head-sha", ref: "feature/auth" },
      },
      requested_reviewer: {
        login: "aicr-bot",
      },
    });

    const response = await app.request("/webhooks/github", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "pull_request",
        "x-hub-signature-256": `sha256=${sign(payload)}`,
      },
      body: payload,
    });
    const body = (await response.json()) as {
      accepted: boolean;
      reviewEvent?: { reason?: string; rawEventName?: string; targetKind?: string; branch?: string };
    };

    expect(response.status).toBe(202);
    expect(body.accepted).toBe(true);
    expect(body.reviewEvent).toMatchObject({
      reason: "github:review_requested",
      rawEventName: "pull_request",
      targetKind: "pull_request",
      branch: "feature/auth",
    });
  });

  it("selects the matching GitHub trigger config by repository", async () => {
    const atframeworkSecret = "github-atframework-secret";
    const owentSecret = "github-owent-secret";
    const app = createServerApp({
      github: [
        {
          triggerName: "github-atframework",
          workspaceId: "github-atsf4g-co",
          webhookSecret: atframeworkSecret,
          repoRef: "atframework/atsf4g-co",
        },
        {
          triggerName: "github-owent",
          workspaceId: "github-libatapp",
          webhookSecret: owentSecret,
          repoRef: "owent/libatapp",
        },
      ],
    });
    const payload = JSON.stringify({
      action: "opened",
      repository: {
        full_name: "owent/libatapp",
      },
      sender: {
        login: "owent",
      },
      pull_request: {
        html_url: "https://github.com/owent/libatapp/pull/7",
        base: { sha: "base-sha" },
        head: { sha: "head-sha" },
      },
    });

    const response = await app.request("/webhooks/github", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "pull_request",
        "x-hub-signature-256": `sha256=${signWithSecret(payload, owentSecret)}`,
      },
      body: payload,
    });
    const body = (await response.json()) as {
      accepted: boolean;
      reviewEvent?: { triggerName?: string; workspaceId?: string; repoRef?: string };
    };

    expect(response.status).toBe(202);
    expect(body.accepted).toBe(true);
    expect(body.reviewEvent).toMatchObject({
      triggerName: "github-owent",
      workspaceId: "github-libatapp",
      repoRef: "owent/libatapp",
    });
  });

  it("rejects a matched GitHub repository when its trigger signature is invalid", async () => {
    const matchedSecret = "github-owent-secret";
    const app = createServerApp({
      github: [
        {
          triggerName: "github-default",
          workspaceId: "github-default",
        },
        {
          triggerName: "github-owent",
          workspaceId: "github-libatapp",
          webhookSecret: matchedSecret,
          repoRef: "owent/libatapp",
        },
      ],
    });
    const payload = JSON.stringify({
      action: "opened",
      repository: {
        full_name: "owent/libatapp",
      },
      pull_request: {
        base: { sha: "base-sha" },
        head: { sha: "head-sha" },
      },
    });

    const response = await app.request("/webhooks/github", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "pull_request",
      },
      body: payload,
    });
    const body = (await response.json()) as { accepted: boolean; reason?: string };

    expect(response.status).toBe(401);
    expect(body.accepted).toBe(false);
    expect(body.reason).toBe("invalid_signature");
  });

  it("returns repository_not_configured for a verified GitHub repo without a matching trigger", async () => {
    const sharedSecret = "shared-github-secret";
    const app = createServerApp({
      github: [
        {
          triggerName: "github-atframework",
          workspaceId: "github-atsf4g-co",
          webhookSecret: sharedSecret,
          repoRef: "atframework/atsf4g-co",
        },
        {
          triggerName: "github-owent",
          workspaceId: "github-libatapp",
          webhookSecret: sharedSecret,
          repoRef: "owent/libatapp",
        },
      ],
    });
    const payload = JSON.stringify({
      action: "opened",
      repository: {
        full_name: "someone/else",
      },
      pull_request: {
        base: { sha: "base-sha" },
        head: { sha: "head-sha" },
      },
    });

    const response = await app.request("/webhooks/github", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "pull_request",
        "x-hub-signature-256": `sha256=${signWithSecret(payload, sharedSecret)}`,
      },
      body: payload,
    });
    const body = (await response.json()) as { accepted: boolean; reason?: string };

    expect(response.status).toBe(202);
    expect(body.accepted).toBe(false);
    expect(body.reason).toBe("repository_not_configured");
  });

  it("routes a listed repository to its mapped workspace on a single GitHub trigger", async () => {
    const app = createServerApp({
      github: {
        triggerName: "github",
        workspaceId: "github-atsf4g-co",
        webhookSecret,
        repoMappings: [
          { match: "atframework/atsf4g-co", workspace: "github-atsf4g-co" },
          { match: "owent/libatapp", workspace: "github-libatapp" },
        ],
      },
    });
    const payload = JSON.stringify({
      action: "opened",
      repository: {
        full_name: "owent/libatapp",
      },
      pull_request: {
        html_url: "https://github.com/owent/libatapp/pull/7",
        base: { sha: "base-sha" },
        head: { sha: "head-sha" },
      },
    });

    const response = await app.request("/webhooks/github", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "pull_request",
        "x-hub-signature-256": `sha256=${signWithSecret(payload, webhookSecret)}`,
      },
      body: payload,
    });
    const body = (await response.json()) as {
      accepted: boolean;
      reviewEvent?: { triggerName?: string; workspaceId?: string; repoRef?: string };
    };

    expect(response.status).toBe(202);
    expect(body.accepted).toBe(true);
    expect(body.reviewEvent).toMatchObject({
      triggerName: "github",
      workspaceId: "github-libatapp",
      repoRef: "owent/libatapp",
    });
  });

  it("returns repository_not_configured for an unlisted repository on a single constrained GitHub trigger", async () => {
    const app = createServerApp({
      github: {
        triggerName: "github",
        workspaceId: "github-atsf4g-co",
        webhookSecret,
        repoMappings: [{ match: "atframework/atsf4g-co", workspace: "github-atsf4g-co" }],
      },
    });
    const payload = JSON.stringify({
      action: "opened",
      repository: {
        full_name: "someone/else",
      },
      pull_request: {
        base: { sha: "base-sha" },
        head: { sha: "head-sha" },
      },
    });

    const response = await app.request("/webhooks/github", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "pull_request",
        "x-hub-signature-256": `sha256=${signWithSecret(payload, webhookSecret)}`,
      },
      body: payload,
    });
    const body = (await response.json()) as { accepted: boolean; reason?: string };

    expect(response.status).toBe(202);
    expect(body.accepted).toBe(false);
    expect(body.reason).toBe("repository_not_configured");
  });

  it("rejects an unlisted repository with an invalid signature on a single constrained GitHub trigger", async () => {
    const app = createServerApp({
      github: {
        triggerName: "github",
        workspaceId: "github-atsf4g-co",
        webhookSecret,
        repoMappings: [{ match: "atframework/atsf4g-co", workspace: "github-atsf4g-co" }],
      },
    });
    const payload = JSON.stringify({
      action: "opened",
      repository: {
        full_name: "someone/else",
      },
      pull_request: {
        base: { sha: "base-sha" },
        head: { sha: "head-sha" },
      },
    });

    const response = await app.request("/webhooks/github", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "pull_request",
        "x-hub-signature-256": "sha256=deadbeef",
      },
      body: payload,
    });
    const body = (await response.json()) as { accepted: boolean; reason?: string };

    expect(response.status).toBe(401);
    expect(body.accepted).toBe(false);
    expect(body.reason).toBe("invalid_signature");
  });


  it("rejects a GitHub webhook when the signature is invalid", async () => {
    const app = createServerApp({
      github: {
        triggerName: "github-saas",
        workspaceId: "github-owent-example",
        webhookSecret,
      },
    });
    const payload = JSON.stringify({ repository: { full_name: "owent/example" } });

    const response = await app.request("/webhooks/github", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "pull_request",
        "x-hub-signature-256": "sha256=deadbeef",
      },
      body: payload,
    });
    const body = (await response.json()) as { accepted: boolean; reason?: string };

    expect(response.status).toBe(401);
    expect(body.accepted).toBe(false);
    expect(body.reason).toBe("invalid_signature");
  });

  it("accepts a GitLab merge request webhook with token verification", async () => {
    const app = createServerApp({
      gitlab: {
        triggerName: "gitlab-self-hosted",
        workspaceId: "gitlab-owent-example",
        webhookSecret,
      },
    });
    const payload = JSON.stringify({
      object_attributes: {
        iid: 77,
        action: "open",
        description: "## 验收标准\n不能丢失游标\n## 回滚\n恢复旧配置",
        source_branch: "feature/aicr",
        target_branch: "main",
        diff_refs: {
          base_sha: "base-sha-gitlab",
          start_sha: "start-sha-gitlab",
          head_sha: "head-sha-gitlab",
        },
        last_commit: { id: "last-commit-sha" },
        source: { default_branch: "main" },
        url: "https://gitlab.example.com/owent/example/-/merge_requests/77",
      },
      project: {
        path_with_namespace: "owent/example",
      },
      user: {
        username: "owent",
        email: "owent@example.com",
      },
    });

    const response = await app.request("/webhooks/gitlab", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-gitlab-event": "Merge Request Hook",
        "x-gitlab-token": webhookSecret,
      },
      body: payload,
    });
    const body = (await response.json()) as {
      accepted: boolean;
      provider?: string;
      reviewEvent?: { provider?: string; repoRef?: string; targetKind?: string; baseSha?: string; headSha?: string; url?: string };
    };

    expect(response.status).toBe(202);
    expect(body.accepted).toBe(true);
    expect(body.provider).toBe("gitlab");
    expect(body.reviewEvent).toMatchObject({
      provider: "gitlab",
      repoRef: "owent/example",
      targetKind: "pull_request",
      baseSha: "base-sha-gitlab",
      headSha: "head-sha-gitlab",
      reviewIntent: { acceptance: "不能丢失游标", rollback: "恢复旧配置" },
      branch: "feature/aicr",
      targetBranch: "main",
      url: "https://gitlab.example.com/owent/example/-/merge_requests/77",
    });
  });

  it("ignores a GitLab merge request targeting an unwatched branch", async () => {
    const app = createServerApp({
      gitlab: {
        triggerName: "gitlab-self-hosted",
        workspaceId: "gitlab-owent-example",
        webhookSecret,
      },
      getPullRequestTargetBranches: () => ["main"],
    });
    const payload = JSON.stringify({
      object_attributes: {
        iid: 78,
        action: "open",
        source_branch: "feature/aicr",
        target_branch: "develop",
        diff_refs: { base_sha: "base-sha-gitlab", head_sha: "head-sha-gitlab" },
        url: "https://gitlab.example.com/owent/example/-/merge_requests/78",
      },
      project: { path_with_namespace: "owent/example" },
      user: { username: "owent" },
    });

    const response = await app.request("/webhooks/gitlab", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-gitlab-event": "Merge Request Hook",
        "x-gitlab-token": webhookSecret,
      },
      body: payload,
    });
    const body = (await response.json()) as {
      accepted: boolean;
      reason?: string;
      branch?: string;
      reviewEvent?: unknown;
    };

    expect(response.status).toBe(200);
    expect(body.accepted).toBe(false);
    expect(body.reason).toBe("target_branch_not_watched");
    expect(body.branch).toBe("develop");
    expect(body.reviewEvent).toBeUndefined();
  });

  it("maps a GitLab push webhook ref to the branch field", async () => {
    const app = createServerApp({
      gitlab: {
        triggerName: "gitlab-self-hosted",
        workspaceId: "gitlab-owent-example",
        webhookSecret,
      },
    });
    const payload = JSON.stringify({
      before: "before-sha",
      after: "after-sha",
      ref: "refs/heads/main",
      project: { path_with_namespace: "owent/example" },
      user_username: "owent",
    });

    const response = await app.request("/webhooks/gitlab", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-gitlab-event": "Push Hook",
        "x-gitlab-token": webhookSecret,
      },
      body: payload,
    });
    const body = (await response.json()) as { reviewEvent?: { targetKind?: string; branch?: string; headSha?: string } };

    expect(response.status).toBe(202);
    expect(body.reviewEvent?.targetKind).toBe("push");
    expect(body.reviewEvent?.branch).toBe("main");
    expect(body.reviewEvent?.headSha).toBe("after-sha");
  });

  it("uses GitLab last_commit id as head revision when diff refs are absent", async () => {
    const app = createServerApp({
      gitlab: {
        triggerName: "gitlab-self-hosted",
        workspaceId: "gitlab-owent-example",
        webhookSecret,
      },
    });
    const payload = JSON.stringify({
      object_attributes: {
        action: "update",
        source_branch: "feature/aicr",
        target_branch: "main",
        last_commit: { id: "last-commit-sha" },
      },
      project: { path_with_namespace: "owent/example" },
      user: { username: "owent" },
    });

    const response = await app.request("/webhooks/gitlab", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-gitlab-event": "Merge Request Hook",
        "x-gitlab-token": webhookSecret,
      },
      body: payload,
    });
    const body = (await response.json()) as { reviewEvent?: { baseSha?: string; headSha?: string } };

    expect(response.status).toBe(202);
    expect(body.reviewEvent?.baseSha).toBe("main");
    expect(body.reviewEvent?.headSha).toBe("last-commit-sha");
  });

  it("rejects a GitLab webhook when the token does not match", async () => {
    const app = createServerApp({
      gitlab: {
        triggerName: "gitlab-self-hosted",
        workspaceId: "gitlab-owent-example",
        webhookSecret,
      },
    });
    const payload = JSON.stringify({ project: { path_with_namespace: "owent/example" } });

    const response = await app.request("/webhooks/gitlab", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-gitlab-event": "Merge Request Hook",
        "x-gitlab-token": "wrong-token",
      },
      body: payload,
    });
    const body = (await response.json()) as { accepted: boolean; reason?: string };

    expect(response.status).toBe(401);
    expect(body.accepted).toBe(false);
    expect(body.reason).toBe("invalid_signature");
  });

  it("returns 503 when the trigger is not configured", async () => {
    const app = createServerApp({});
    const response = await app.request("/webhooks/gitea", {
      method: "POST",
      headers: { "content-type": "application/json", "x-gitea-event": "pull_request" },
      body: "{}",
    });
    const body = (await response.json()) as { accepted: boolean; reason?: string };

    expect(response.status).toBe(503);
    expect(body.reason).toBe("trigger_not_configured");
  });

  it("returns 401 when the signature header is missing while a secret is configured", async () => {
    const app = createServerApp({
      gitea: { triggerName: "gitea-internal", workspaceId: "ws", webhookSecret },
    });
    const payload = JSON.stringify({});
    const response = await app.request("/webhooks/gitea", {
      method: "POST",
      headers: { "content-type": "application/json", "x-gitea-event": "pull_request" },
      body: payload,
    });
    const body = (await response.json()) as { accepted: boolean; reason?: string };

    expect(response.status).toBe(401);
    expect(body.reason).toBe("invalid_signature");
  });

  it("returns 400 when the event header is missing", async () => {
    const app = createServerApp({
      gitea: { triggerName: "gitea-internal", workspaceId: "ws", webhookSecret },
    });
    const payload = JSON.stringify({});
    const response = await app.request("/webhooks/gitea", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-gitea-signature": sign(payload),
      },
      body: payload,
    });
    const body = (await response.json()) as { accepted: boolean; reason?: string };

    expect(response.status).toBe(400);
    expect(body.reason).toBe("missing_event_name");
  });

  it("returns 400 when the JSON body is malformed", async () => {
    const app = createServerApp({
      gitea: { triggerName: "gitea-internal", workspaceId: "ws", webhookSecret },
    });
    const payload = "{not-json}";
    const response = await app.request("/webhooks/gitea", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-gitea-event": "pull_request",
        "x-gitea-signature": sign(payload),
      },
      body: payload,
    });
    const body = (await response.json()) as { accepted: boolean; reason?: string };

    expect(response.status).toBe(400);
    expect(body.reason).toBe("invalid_json");
  });

  it("returns 400 when the payload schema validation fails", async () => {
    const app = createServerApp({
      gitea: { triggerName: "gitea-internal", workspaceId: "ws", webhookSecret },
    });
    const payload = JSON.stringify({ /* missing repository */ pull_request: {} });
    const response = await app.request("/webhooks/gitea", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-gitea-event": "pull_request",
        "x-gitea-signature": sign(payload),
      },
      body: payload,
    });
    const body = (await response.json()) as { accepted: boolean; reason?: string };

    expect(response.status).toBe(400);
    expect(body.reason).toBe("invalid_payload");
    expect(body).toHaveProperty("issues");
  });

  it("returns 202 unsupported_event for unknown event types", async () => {
    const app = createServerApp({
      gitea: { triggerName: "gitea-internal", workspaceId: "ws", webhookSecret },
    });
    const payload = JSON.stringify({ repository: { full_name: "owent/example" } });
    const response = await app.request("/webhooks/gitea", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-gitea-event": "release",
        "x-gitea-signature": sign(payload),
      },
      body: payload,
    });
    const body = (await response.json()) as { accepted: boolean; reason?: string };

    expect(response.status).toBe(202);
    expect(body.reason).toBe("unsupported_event");
  });

  it("accepts the alternative x-gitea-signature-256 header", async () => {
    const app = createServerApp({
      gitea: { triggerName: "gitea-internal", workspaceId: "ws", webhookSecret },
    });
    const payload = JSON.stringify({
      action: "synchronize",
      repository: { full_name: "owent/example" },
      pull_request: { base: { sha: "b" }, head: { sha: "h" } },
    });
    const response = await app.request("/webhooks/gitea", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-gitea-event": "pull_request",
        "x-gitea-signature-256": `sha256=${sign(payload)}`,
      },
      body: payload,
    });

    expect(response.status).toBe(202);
    const body = (await response.json()) as { accepted: boolean };
    expect(body.accepted).toBe(true);
  });

  it("prefers x-gitea-signature-256 when both signature headers are present", async () => {
    const app = createServerApp({
      gitea: { triggerName: "gitea-internal", workspaceId: "ws", webhookSecret },
    });
    const payload = JSON.stringify({
      action: "opened",
      repository: { full_name: "owent/example" },
      pull_request: { base: { sha: "b" }, head: { sha: "h" } },
    });

    const response = await app.request("/webhooks/gitea", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-gitea-event": "pull_request",
        "x-gitea-signature": "deadbeef",
        "x-gitea-signature-256": `sha256=${sign(payload)}`,
      },
      body: payload,
    });

    expect(response.status).toBe(202);
    const body = (await response.json()) as { accepted: boolean };
    expect(body.accepted).toBe(true);
  });

  it("skips signature verification when no secret is configured", async () => {
    const app = createServerApp({
      gitea: { triggerName: "gitea-internal", workspaceId: "ws" },
    });
    const payload = JSON.stringify({
      repository: { full_name: "owent/example" },
      pull_request: { base: { sha: "b" }, head: { sha: "h" } },
    });
    const response = await app.request("/webhooks/gitea", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-gitea-event": "pull_request",
      },
      body: payload,
    });

    expect(response.status).toBe(202);
  });

  it("returns 500 review_preparation_failed when the source-root resolver throws", async () => {
    const app = createServerApp({
      gitea: {
        triggerName: "gitea-internal",
        workspaceId: "ws",
        webhookSecret,
      },
      reviewPreparation: {
        baseSystemPrompt: "<task>{{TASK_CONTEXT}}</task>",
        sourceRootResolver: () => {
          throw new Error("boom while resolving source root");
        },
      },
    });
    const payload = JSON.stringify({
      action: "opened",
      repository: { full_name: "owent/example" },
      sender: { login: "owent" },
      pull_request: { base: { sha: "b" }, head: { sha: "h" } },
    });
    const response = await app.request("/webhooks/gitea", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-gitea-event": "pull_request",
        "x-gitea-signature": sign(payload),
      },
      body: payload,
    });
    expect(response.status).toBe(500);
    const body = (await response.json()) as { reason?: string; message?: string };
    expect(body.reason).toBe("review_preparation_failed");
    expect(body.message).toContain("boom while resolving source root");
  });

  it("skips review preparation but still accepts the webhook when no source root is resolved", async () => {
    const app = createServerApp({
      gitea: {
        triggerName: "gitea-internal",
        workspaceId: "ws",
        webhookSecret,
      },
      reviewPreparation: {
        baseSystemPrompt: "<task>{{TASK_CONTEXT}}</task>",
        sourceRootResolver: () => undefined,
      },
    });
    const payload = JSON.stringify({
      action: "opened",
      repository: { full_name: "owent/example" },
      sender: { login: "owent" },
      pull_request: { base: { sha: "b" }, head: { sha: "h" } },
    });
    const response = await app.request("/webhooks/gitea", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-gitea-event": "pull_request",
        "x-gitea-signature": sign(payload),
      },
      body: payload,
    });
    expect(response.status).toBe(202);
    const body = (await response.json()) as { accepted: boolean; reviewPreparation?: unknown };
    expect(body.accepted).toBe(true);
    expect(body.reviewPreparation).toBeUndefined();
  });

  it("exposes /healthz and /readyz", async () => {
    const app = createServerApp({});
    const healthz = await app.request("/healthz");
    const readyz = await app.request("/readyz");
    expect(healthz.status).toBe(200);
    expect(await healthz.text()).toBe("ok");
    expect(readyz.status).toBe(200);
    expect(await readyz.text()).toBe("ready");
  });

  it("uses changedPathsResolver to provide custom changed paths", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-server-changed-paths-"));

    try {
      await writeWorkspaceFile(tempDir, "AGENTS.md", "# Root\nRules.\n");
      let resolverCalled = false;
      const app = createServerApp({
        gitea: {
          triggerName: "gitea-internal",
          workspaceId: "ws",
          webhookSecret,
        },
        reviewPreparation: {
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => tempDir,
          changedPathsResolver: (ctx) => {
            resolverCalled = true;
            expect(ctx.provider).toBe("gitea");
            expect(ctx.eventName).toBe("pull_request");
            return ["custom/path.ts", "another/path.ts"];
          },
        },
      });
      const payload = JSON.stringify({
        action: "opened",
        repository: { full_name: "owent/example" },
        sender: { login: "owent" },
        pull_request: {
          html_url: "https://gitea.internal/pulls/1",
          base: { sha: "b" },
          head: { sha: "h" },
        },
      });

      const response = await app.request("/webhooks/gitea", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-gitea-event": "pull_request",
          "x-gitea-signature": sign(payload),
        },
        body: payload,
      });

      expect(response.status).toBe(202);
      expect(resolverCalled).toBe(true);
      const body = (await response.json()) as {
        reviewPreparation?: { changedPathCount?: number };
      };
      expect(body.reviewPreparation?.changedPathCount).toBe(2);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("uses taskContextBuilder to provide custom task context", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-server-task-ctx-"));

    try {
      await writeWorkspaceFile(tempDir, "AGENTS.md", "# Root\nRules.\n");
      let builderCalled = false;
      const app = createServerApp({
        gitea: {
          triggerName: "gitea-internal",
          workspaceId: "ws",
          webhookSecret,
        },
        reviewPreparation: {
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => tempDir,
          taskContextBuilder: (reviewEvent, changedPaths) => {
            builderCalled = true;
            expect(reviewEvent.provider).toBe("gitea");
            expect(changedPaths).toEqual(expect.any(Array));
            return "Custom task context from builder.";
          },
        },
      });
      const payload = JSON.stringify({
        action: "opened",
        repository: { full_name: "owent/example" },
        sender: { login: "owent" },
        pull_request: {
          html_url: "https://gitea.internal/pulls/1",
          base: { sha: "b" },
          head: { sha: "h" },
        },
      });

      const response = await app.request("/webhooks/gitea", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-gitea-event": "pull_request",
          "x-gitea-signature": sign(payload),
        },
        body: payload,
      });

      expect(response.status).toBe(202);
      expect(builderCalled).toBe(true);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("falls back to reviewEvent.changedFiles when changedPathsResolver returns undefined", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-server-fallback-paths-"));

    try {
      await writeWorkspaceFile(tempDir, "AGENTS.md", "# Root\nRules.\n");
      const app = createServerApp({
        gitea: {
          triggerName: "gitea-internal",
          workspaceId: "ws",
          webhookSecret,
        },
        reviewPreparation: {
          baseSystemPrompt: "<task>\n{{TASK_CONTEXT}}\n</task>",
          sourceRootResolver: () => tempDir,
          changedPathsResolver: () => undefined,
        },
      });
      const payload = JSON.stringify({
        action: "opened",
        repository: { full_name: "owent/example" },
        sender: { login: "owent" },
        pull_request: {
          html_url: "https://gitea.internal/pulls/1",
          base: { sha: "b" },
          head: { sha: "h" },
        },
      });

      const response = await app.request("/webhooks/gitea", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-gitea-event": "pull_request",
          "x-gitea-signature": sign(payload),
        },
        body: payload,
      });

      expect(response.status).toBe(202);
      const body = (await response.json()) as {
        accepted: boolean;
        reviewPreparation?: { changedPathCount?: number };
      };
      expect(body.accepted).toBe(true);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("accepts a Gitea issues webhook and translates it into an issue ReviewEvent", async () => {
    const app = createServerApp({
      gitea: {
        triggerName: "gitea-internal",
        workspaceId: "gitea-internal-owent-example",
        webhookSecret,
      },
    });
    const payload = JSON.stringify({
      action: "opened",
      repository: {
        full_name: "owent/example",
      },
      sender: {
        login: "owent",
        email: "owent@example.com",
      },
      issue: {
        number: 15,
        title: "Bug: App crashes",
        body: "The app crashes when loading",
        html_url: "https://gitea.example.com/owent/example/issues/15",
        state: "open",
        user: { login: "owent" },
        labels: [{ name: "bug" }],
      },
    });

    const response = await app.request("/webhooks/gitea", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-gitea-event": "issues",
        "x-gitea-signature": sign(payload),
      },
      body: payload,
    });
    const body = (await response.json()) as {
      accepted: boolean;
      reviewEvent?: {
        targetKind?: string;
        repoRef?: string;
        reason?: string;
        changedFiles?: string[];
      };
    };

    expect(response.status).toBe(202);
    expect(body.accepted).toBe(true);
    expect(body.reviewEvent?.targetKind).toBe("issue");
    expect(body.reviewEvent?.repoRef).toBe("owent/example");
    expect(body.reviewEvent?.reason).toBe("gitea:opened");
    expect(body.reviewEvent?.changedFiles).toEqual(["15"]);
  });

  it("accepts a Gitea issues webhook without issue number", async () => {
    const app = createServerApp({
      gitea: {
        triggerName: "gitea-internal",
        workspaceId: "ws",
        webhookSecret,
      },
    });
    const payload = JSON.stringify({
      action: "opened",
      repository: { full_name: "owent/example" },
      sender: { login: "owent" },
      issue: {
        title: "Some issue",
        html_url: "https://gitea.example.com/owent/example/issues/20",
      },
    });

    const response = await app.request("/webhooks/gitea", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-gitea-event": "issues",
        "x-gitea-signature": sign(payload),
      },
      body: payload,
    });
    const body = (await response.json()) as {
      accepted: boolean;
      reviewEvent?: { targetKind?: string; changedFiles?: string[] };
    };

    expect(response.status).toBe(202);
    expect(body.accepted).toBe(true);
    expect(body.reviewEvent?.targetKind).toBe("issue");
    expect(body.reviewEvent?.changedFiles).toBeUndefined();
  });

  it("runs issue triage with the workspace model and client", async () => {
    let triageModelCalled = false;
    const mockLlm: ChatCompletionClient = {
      async complete(input) {
        triageModelCalled = true;
        expect(input.model.modelId).toBe("workspace-triage");
        return {
          providerId: "test",
          modelId: "test",
          content: '{"action":"keep_open","reason":"Valid bug","category":"valid"}',
          raw: {},
        };
      },
    };
    const mockFetch = async () => ({
      ok: true,
      status: 200,
      async json() {
        return {
          title: "Bug report",
          body: "Something is broken",
          state: "open",
          user: { login: "reporter" },
          html_url: "https://gitea.example.com/owent/example/issues/10",
          created_at: "2026-01-01T00:00:00Z",
          comments: 0,
          labels: [],
        };
      },
      async text() { return "{}"; },
    });
    const { GiteaApiClient } = await import("../src/issue-triage.js");
    const giteaClient = new GiteaApiClient({
      baseUrl: "https://gitea.example.com",
      token: "test-token",
      fetch: mockFetch,
    });
    const modelOptionsResolver = vi.fn(() => ({
      llm: mockLlm,
      model: { providerKind: "openai_compatible" as const, providerId: "test", modelId: "workspace-triage" },
    }));
    const app = createServerApp({
      gitea: {
        triggerName: "gitea-internal",
        workspaceId: "ws",
        webhookSecret,
      },
      issueTriage: {
        llm: { complete: async () => { throw new Error("global triage client should not run"); } },
        model: { providerKind: "openai_compatible", providerId: "test", modelId: "test" },
        modelOptionsResolver,
        giteaClient,
      },
    });
    const payload = JSON.stringify({
      action: "opened",
      repository: { full_name: "owent/example" },
      sender: { login: "owent" },
      issue: {
        number: 10,
        title: "Bug report",
        html_url: "https://gitea.example.com/owent/example/issues/10",
      },
    });

    const response = await app.request("/webhooks/gitea", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-gitea-event": "issues",
        "x-gitea-signature": sign(payload),
      },
      body: payload,
    });
    const body = (await response.json()) as {
      accepted: boolean;
      triage?: { decision?: { action?: string; category?: string }; closed?: boolean };
    };

    expect(response.status).toBe(202);
    expect(body.accepted).toBe(true);
    expect(triageModelCalled).toBe(true);
    expect(modelOptionsResolver).toHaveBeenCalledWith("ws");
    expect(body.triage?.decision?.action).toBe("keep_open");
    expect(body.triage?.closed).toBe(false);
  });

  it("runs issue triage with the configured model and client when no resolver is provided", async () => {
    let triageModelCalled = false;
    const mockLlm: ChatCompletionClient = {
      async complete(input) {
        triageModelCalled = true;
        expect(input.model.modelId).toBe("global-triage");
        return {
          providerId: "test",
          modelId: "global-triage",
          content: '{"action":"keep_open","reason":"Valid bug","category":"valid"}',
          raw: {},
        };
      },
    };
    const mockFetch = async () => ({
      ok: true,
      status: 200,
      async json() {
        return {
          title: "Bug report",
          body: "Something is broken",
          state: "open",
          user: { login: "reporter" },
          html_url: "https://gitea.example.com/owent/example/issues/10",
          created_at: "2026-01-01T00:00:00Z",
          comments: 0,
          labels: [],
        };
      },
      async text() { return "{}"; },
    });
    const { GiteaApiClient } = await import("../src/issue-triage.js");
    const giteaClient = new GiteaApiClient({
      baseUrl: "https://gitea.example.com",
      token: "test-token",
      fetch: mockFetch,
    });
    const app = createServerApp({
      gitea: {
        triggerName: "gitea-internal",
        workspaceId: "ws",
        webhookSecret,
      },
      issueTriage: {
        llm: mockLlm,
        model: { providerKind: "openai_compatible", providerId: "test", modelId: "global-triage" },
        giteaClient,
      },
    });
    const payload = JSON.stringify({
      action: "opened",
      repository: { full_name: "owent/example" },
      sender: { login: "owent" },
      issue: {
        number: 10,
        title: "Bug report",
        html_url: "https://gitea.example.com/owent/example/issues/10",
      },
    });

    const response = await app.request("/webhooks/gitea", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-gitea-event": "issues",
        "x-gitea-signature": sign(payload),
      },
      body: payload,
    });
    const body = (await response.json()) as {
      accepted: boolean;
      triage?: { decision?: { action?: string; category?: string }; closed?: boolean };
    };

    expect(response.status).toBe(202);
    expect(body.accepted).toBe(true);
    expect(triageModelCalled).toBe(true);
    expect(body.triage?.decision?.action).toBe("keep_open");
    expect(body.triage?.closed).toBe(false);
  });


  it("skips issue triage for GitHub issue events when the triage client is Gitea-only", async () => {
    let triageModelCalled = false;
    let giteaFetchCalls = 0;
    const mockLlm: ChatCompletionClient = {
      async complete() {
        triageModelCalled = true;
        return {
          providerId: "test",
          modelId: "test",
          content: '{"action":"keep_open","reason":"x","category":"valid"}',
          raw: {},
        };
      },
    };
    const mockFetch = async () => {
      giteaFetchCalls += 1;
      return {
        ok: true,
        status: 200,
        async json() {
          return { title: "t", body: "b", state: "open", user: { login: "r" }, comments: 0, labels: [] };
        },
        async text() { return "{}"; },
      };
    };
    const { GiteaApiClient } = await import("../src/issue-triage.js");
    const giteaClient = new GiteaApiClient({
      baseUrl: "https://gitea.example.com",
      token: "test-token",
      fetch: mockFetch,
    });
    const app = createServerApp({
      github: {
        triggerName: "github-saas",
        workspaceId: "github-owent-example",
        webhookSecret,
      },
      // Mirrors production: triage is wired for the Gitea provider only.
      issueTriage: {
        llm: mockLlm,
        model: { providerKind: "openai_compatible", providerId: "test", modelId: "test" },
        giteaClient,
        provider: "gitea",
      },
    });
    const payload = JSON.stringify({
      action: "opened",
      repository: { full_name: "owent/libatapp" },
      sender: { login: "owent" },
      issue: {
        number: 55,
        title: "Some issue",
        html_url: "https://github.com/owent/libatapp/issues/55",
      },
    });

    const response = await app.request("/webhooks/github", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "issues",
        "x-hub-signature-256": `sha256=${sign(payload)}`,
      },
      body: payload,
    });
    const body = (await response.json()) as {
      accepted: boolean;
      outcome?: string;
      skipReason?: string;
      error?: { reason?: string };
    };

    // Accepted (202) and, critically, the Gitea triage client is never called
    // for a GitHub issue event, so no `fetch failed` surfaces. The processing
    // outcome is reported as skipped with a reason that names the unsupported
    // provider, so operators can confirm the skip is intentional.
    expect(response.status).toBe(202);
    expect(body.accepted).toBe(true);
    expect(giteaFetchCalls).toBe(0);
    expect(triageModelCalled).toBe(false);
    expect(body.error?.reason).not.toBe("issue_triage_failed");
    expect(body.outcome).toBe("skipped");
    expect(body.skipReason).toBe("issue_triage_unsupported_provider:github");
  });

  it("propagates operatorOverrides and memoryHints through review preparation", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-server-overrides-"));

    try {
      await writeWorkspaceFile(tempDir, "AGENTS.md", "# Root\nRules.\n");
      const app = createServerApp({
        gitea: {
          triggerName: "gitea-internal",
          workspaceId: "ws",
          webhookSecret,
        },
        reviewPreparation: {
          baseSystemPrompt: [
            "<repo>",
            "{{REPO_INSTRUCTION_SUMMARIES}}",
            "</repo>",
            "<memory>",
            "{{MEMORY_HINTS}}",
            "</memory>",
            "<task>",
            "{{TASK_CONTEXT}}",
            "</task>",
          ].join("\n"),
          sourceRootResolver: () => tempDir,
          operatorOverrides: ["Check all error paths."],
          memoryHints: ["Previous run found missing null checks."],
        },
      });
      const payload = JSON.stringify({
        action: "opened",
        repository: { full_name: "owent/example" },
        sender: { login: "owent" },
        pull_request: {
          html_url: "https://gitea.internal/pulls/1",
          base: { sha: "b" },
          head: { sha: "h" },
        },
      });

      const response = await app.request("/webhooks/gitea", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-gitea-event": "pull_request",
          "x-gitea-signature": sign(payload),
        },
        body: payload,
      });

      expect(response.status).toBe(202);
      const body = (await response.json()) as { accepted: boolean };
      expect(body.accepted).toBe(true);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});

describe("P4 trigger endpoint", () => {
  it("returns 503 when P4 trigger is not configured", async () => {
    const app = createServerApp({});

    const response = await app.request("/triggers/p4", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ change: "12345", user: "testuser" }),
    });

    expect(response.status).toBe(503);
    const body = (await response.json()) as { accepted: boolean; reason: string };
    expect(body.accepted).toBe(false);
    expect(body.reason).toBe("trigger_not_configured");
  });

  it("accepts JSON P4 trigger payload", async () => {
    const app = createServerApp({
      p4: {
        triggerName: "p4-main",
        workspaceId: "p4-workspace",
        depot: "//depot/main",
      },
    });

    const payload = JSON.stringify({
      change: "12345",
      user: "testuser",
      client: "testclient",
      description: "Test commit",
      files: ["//depot/main/src/foo.cpp", "//depot/main/src/bar.h"],
    });

    const response = await app.request("/triggers/p4", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: payload,
    });

    expect(response.status).toBe(202);
    const body = (await response.json()) as {
      accepted: boolean;
      provider: string;
      reviewEvent: { triggerName: string; provider: string; headSha: string; targetKind: string };
    };
    expect(body.accepted).toBe(true);
    expect(body.provider).toBe("p4");
    expect(body.reviewEvent.triggerName).toBe("p4-main");
    expect(body.reviewEvent.provider).toBe("p4");
    expect(body.reviewEvent.headSha).toBe("12345");
    expect(body.reviewEvent.targetKind).toBe("commit");
  });

  it("accepts form-data P4 trigger payload", async () => {
    const app = createServerApp({
      p4: {
        triggerName: "p4-main",
        workspaceId: "p4-workspace",
      },
    });

    const formData = new URLSearchParams();
    formData.append("change", "67890");
    formData.append("user", "testuser");
    formData.append("client", "testclient");

    const response = await app.request("/triggers/p4", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: formData.toString(),
    });

    const body = (await response.json()) as Record<string, unknown>;
    if (response.status !== 202) {
      throw new Error(`Expected 202, got ${response.status}: ${JSON.stringify(body)}`);
    }
    expect(body.accepted).toBe(true);
    expect((body.reviewEvent as Record<string, unknown>)?.headSha).toBe("67890");
  });

  it("returns 400 when changelist number is missing", async () => {
    const app = createServerApp({
      p4: {
        triggerName: "p4-main",
        workspaceId: "p4-workspace",
      },
    });

    const response = await app.request("/triggers/p4", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ user: "testuser" }),
    });

    expect(response.status).toBe(400);
    const body = (await response.json()) as { accepted: boolean; reason: string };
    expect(body.accepted).toBe(false);
    expect(body.reason).toBe("missing_changelist");
  });

  it("returns 400 for invalid JSON", async () => {
    const app = createServerApp({
      p4: {
        triggerName: "p4-main",
        workspaceId: "p4-workspace",
      },
    });

    const response = await app.request("/triggers/p4", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "not-json",
    });

    expect(response.status).toBe(400);
    const body = (await response.json()) as { accepted: boolean; reason: string };
    expect(body.accepted).toBe(false);
    expect(body.reason).toBe("invalid_json");
  });

  it("uses changelist alias field", async () => {
    const app = createServerApp({
      p4: {
        triggerName: "p4-main",
        workspaceId: "p4-workspace",
      },
    });

    const response = await app.request("/triggers/p4", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ changelist: "99999" }),
    });

    expect(response.status).toBe(202);
    const body = (await response.json()) as {
      accepted: boolean;
      reviewEvent: { headSha: string };
    };
    expect(body.reviewEvent.headSha).toBe("99999");
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  appConfigSchema,
  createReviewEvent,
  type ReviewProblem,
} from "@aicr/core";
import { PublicationJournal } from "@aicr/outputs";

import {
  createCompositeOutputPublisher,
  createOutputPublisherFromConfig,
  createOutputPublisherResolverFromConfig,
} from "../src/bootstrap.js";

const problem: ReviewProblem = {
  file: "src/auth.ts",
  line: 18,
  severity: "high",
  category: "security",
  message: "Full vulnerability details that belong only in the issue/PR.",
  suggestion: "Detailed remediation steps.",
  codeSnippet: "const secret = rawInput;",
  codeLanguage: "ts",
};

const summary =
  "Review headline\n\nVerbose summary prose that should stay in the issue/PR.";

interface CapturedCall {
  readonly method: string;
  readonly url: string;
  readonly body: Record<string, unknown>;
}

function jsonResponse(data: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? "OK" : "Error",
    json: async () => data,
    text: async () => JSON.stringify(data),
  };
}

function extractWeComContent(calls: readonly CapturedCall[]): string {
  const send = calls.find(
    (c) =>
      c.url.includes("qyapi.example/hook") ||
      c.url.includes("qyapi.weixin.qq.com/cgi-bin/message/send") ||
      c.url.includes("qyapi.weixin.qq.com/cgi-bin/appchat/send"),
  );
  return String((send?.body.markdown as { content?: string } | undefined)?.content ?? "");
}

function extractFeishuContent(calls: readonly CapturedCall[]): string {
  const webhook = calls.find((c) => c.url.includes("feishu.example/hook"));
  if (webhook) {
    const card = webhook.body.card as {
      body?: { elements?: Array<{ content?: string }> };
    };
    return card.body?.elements?.[0]?.content ?? "";
  }
  const appMsg = calls.find((c) => c.url.includes("/open-apis/im/v1/messages"));
  if (appMsg) {
    const card = JSON.parse(String(appMsg.body.content ?? "{}")) as {
      body?: { elements?: Array<{ content?: string }> };
    };
    return card.body?.elements?.[0]?.content ?? "";
  }
  return "";
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("WeCom and Feishu repository identity and issue/PR linked brief notifications", () => {
  it("publishes a consolidated GitHub report before sending brief webhook notifications", async () => {
    const calls: CapturedCall[] = [];
    const issueUrl = "https://github.com/team/service/issues/77";
    vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
      const href = String(url);
      const method = init?.method ?? "GET";
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      calls.push({ method, url: href, body });
      if (href.startsWith("https://api.github.com/repos/team/service/issues")) {
        return method === "POST"
          ? jsonResponse({ id: 77, number: 77, html_url: issueUrl, state: "open" }, 201)
          : jsonResponse([]);
      }
      return jsonResponse({ code: 0, errcode: 0 });
    });
    const config = appConfigSchema.parse({
      triggers: [{ name: "git-src", kind: "github" }],
      outputs: {
        channels: [
          { name: "wecom", kind: "wecom_bot", webhook_url: "https://qyapi.example/hook" },
          { name: "feishu", kind: "feishu_bot", webhook_url: "https://feishu.example/hook" },
          { name: "issues", kind: "github_problem_issue", assign_committer: false },
        ],
        routes: { default: { summary: ["wecom", "feishu", "issues"] } },
      },
      workspaces: { instances: { ws: {} } },
    });
    const publisher = await createOutputPublisherResolverFromConfig(config)({
      provider: "github",
      eventName: "push",
      payload: {},
      reviewEvent: createReviewEvent({
        triggerName: "git-src", provider: "github", workspaceId: "ws", targetKind: "push",
        repoRef: "team/service", headSha: "abcdef123456", reason: "test", author: {},
      }),
    });
    await publisher!.publishSummary!(summary, [problem]);

    const posts = calls.filter((call) => call.method === "POST");
    expect(posts.map((call) => call.url)).toEqual([
      "https://api.github.com/repos/team/service/issues", "https://qyapi.example/hook", "https://feishu.example/hook",
    ]);
    expect(posts[0]!.body.body).toContain(problem.message);
    for (const content of [extractWeComContent(calls), extractFeishuContent(calls)]) {
      expect(content).toContain("- Repository: [team/service](https://github.com/team/service)");
      expect(content).toContain("Problems (1)");
      expect(content).toContain(`Full details: [View full report](${issueUrl})`);
      expect(content).not.toContain(problem.message);
      expect(content).not.toContain(problem.file);
    }
  });

  it.each(["wecom_bot", "wecom_app"] as const)(
    "sends the count, repository and confirmed issue URL on %s even when listed before the issue channel",
    async (wecomKind) => {
      for (const issueKind of [
        "github_problem_issue",
        "gitea_problem_issue",
        "gitlab_problem_issue",
      ] as const) {
        const calls: CapturedCall[] = [];
        vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
          const href = String(url);
          const body =
            typeof init?.body === "string"
              ? (JSON.parse(init.body) as Record<string, unknown>)
              : {};
          calls.push({ method: init?.method ?? "GET", url: href, body });
          if (href.includes("gettoken")) {
            return jsonResponse({
              errcode: 0,
              access_token: "tok",
              expires_in: 7200,
            });
          }
          return jsonResponse({ errcode: 0, msgid: "m-1" });
        });

        const config = appConfigSchema.parse({
          ...(wecomKind === "wecom_app"
            ? {
                im: {
                  connections: {
                    corp: {
                      kind: "wecom_app",
                      corp_id: "ww_test",
                      agent_id: 1000002,
                      app_secret: "secret",
                    },
                  },
                },
              }
            : {}),
          triggers: [
            {
              name: "git-src",
              kind:
                issueKind === "gitea_problem_issue"
                  ? "gitea"
                  : issueKind === "gitlab_problem_issue"
                    ? "gitlab"
                    : "github",
              ...(issueKind === "gitea_problem_issue"
                ? { base_url: "https://gitea.example" }
                : issueKind === "gitlab_problem_issue"
                  ? { base_url: "https://gitlab.example" }
                  : {}),
            },
          ],
          outputs: {
            channels: [
              wecomKind === "wecom_bot"
                ? {
                    name: "wecom",
                    kind: "wecom_bot",
                    webhook_url: "https://qyapi.example/hook",
                  }
                : {
                    name: "wecom",
                    kind: "wecom_app",
                    connection: "corp",
                    target: { kind: "recipients", users: ["alice"] },
                  },
            ],
          },
          workspaces: { instances: { ws: {} } },
        });
        const provider =
          issueKind === "gitea_problem_issue"
            ? "gitea"
            : issueKind === "gitlab_problem_issue"
              ? "gitlab"
              : "github";
        const event = createReviewEvent({
          triggerName: "git-src",
          provider,
          workspaceId: "ws",
          targetKind: "push",
          repoRef: "team/service",
          headSha: "abcdef1234567890",
          branch: "main",
          reason: "test",
          author: { username: "alice" },
        });
        const wecomPub = createOutputPublisherFromConfig(
          config,
          "wecom",
          undefined,
          "ws",
          event,
        )!;
        const issueUrl =
          provider === "gitlab"
            ? "https://gitlab.example/team/service/-/issues/77"
            : provider === "gitea"
              ? "https://gitea.example/team/service/issues/77"
              : "https://github.com/team/service/issues/77";
        const expectedRepoUrl =
          provider === "gitlab"
            ? "https://gitlab.example/team/service"
            : provider === "gitea"
              ? "https://gitea.example/team/service"
              : "https://github.com/team/service";
        const composite = createCompositeOutputPublisher(
          [],
          [
            { name: "wecom", kind: wecomKind, publisher: wecomPub },
            {
              name: "issues",
              kind: issueKind,
              publisher: {
                async publishSummary() {
                  return {
                    channel: "issues",
                    status: "published",
                    raw: {
                      action: "created_consolidated",
                      issue:
                        provider === "gitlab"
                          ? { web_url: issueUrl }
                          : { html_url: issueUrl },
                    },
                  };
                },
              },
            },
          ],
        )!;

        await composite.publishSummary!(summary, [problem]);
        const text = extractWeComContent(calls);
        expect(text).toContain(`- Repository: [team/service](${expectedRepoUrl})`);
        expect(text).toContain("Problems (1)");
        expect(text).not.toContain("src/auth.ts:18");
        expect(text).toContain(`Full details: [View full report](${issueUrl})`);
        expect(text).not.toContain("Full vulnerability details");
        expect(text).not.toContain("Verbose summary prose");
        expect(text).not.toContain("const secret = rawInput;");
      }
    },
  );

  it("supports brief, full, and issue-failure fallback modes on WeCom", async () => {
    const calls: CapturedCall[] = [];
    vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
      calls.push({
        method: init?.method ?? "POST",
        url: String(url),
        body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
      });
      return jsonResponse({ errcode: 0 });
    });

    const config = appConfigSchema.parse({
      triggers: [{ name: "gh", kind: "github" }],
      outputs: {
        channels: [
          {
            name: "wecom-brief",
            kind: "wecom_bot",
            webhook_url: "https://qyapi.example/hook",
            issue_link_card: "brief",
          },
          {
            name: "wecom-full",
            kind: "wecom_bot",
            webhook_url: "https://qyapi.example/hook",
            issue_link_card: "full",
          },
        ],
      },
      workspaces: { instances: { ws: {} } },
    });
    const event = createReviewEvent({
      triggerName: "gh",
      provider: "github",
      workspaceId: "ws",
      targetKind: "push",
      repoRef: "org/app",
      headSha: "112233445566",
      reason: "test",
      author: {},
    });

    const briefComposite = createCompositeOutputPublisher(
      [],
      [
        {
          name: "wecom-brief",
          kind: "wecom_bot",
          publisher: createOutputPublisherFromConfig(config, "wecom-brief", undefined, "ws", event)!,
        },
        {
          name: "gh-issue",
          kind: "github_problem_issue",
          publisher: {
            async publishSummary() {
              return {
                channel: "gh-issue",
                status: "published",
                raw: { action: "created_consolidated", issue: { html_url: "https://github.com/org/app/issues/9" } },
              };
            },
          },
        },
      ],
    )!;
    await briefComposite.publishSummary!(summary, [problem]);
    const briefText = extractWeComContent(calls);
    expect(briefText).toContain("- Repository: [org/app](https://github.com/org/app)");
    expect(briefText).toContain("**Problems (1)**");
    expect(briefText).not.toContain("1. [HIGH] security");
    expect(briefText).toContain("https://github.com/org/app/issues/9");

    calls.length = 0;
    const fullComposite = createCompositeOutputPublisher(
      [],
      [
        {
          name: "wecom-full",
          kind: "wecom_bot",
          publisher: createOutputPublisherFromConfig(config, "wecom-full", undefined, "ws", event)!,
        },
        {
          name: "gh-issue",
          kind: "github_problem_issue",
          publisher: {
            async publishSummary() {
              return {
                channel: "gh-issue",
                status: "published",
                raw: { action: "created_consolidated", issue: { html_url: "https://github.com/org/app/issues/9" } },
              };
            },
          },
        },
      ],
    )!;
    await fullComposite.publishSummary!(summary, [problem]);
    const fullText = extractWeComContent(calls);
    expect(fullText).toContain("Full vulnerability details");
    expect(fullText).toContain("https://github.com/org/app/issues/9");

    calls.length = 0;
    const failedIssueComposite = createCompositeOutputPublisher(
      [],
      [
        {
          name: "wecom-brief",
          kind: "wecom_bot",
          publisher: createOutputPublisherFromConfig(config, "wecom-brief", undefined, "ws", event)!,
        },
        {
          name: "gh-issue",
          kind: "github_problem_issue",
          publisher: {
            async publishSummary() {
              return { channel: "gh-issue", status: "failed", raw: { status: 500 } };
            },
          },
        },
      ],
    )!;
    await failedIssueComposite.publishSummary!(summary, [problem]);
    const fallbackText = extractWeComContent(calls);
    expect(fallbackText).toContain("- Repository: [org/app](https://github.com/org/app)");
    expect(fallbackText).toContain("Full vulnerability details");
    expect(fallbackText).not.toContain("Full details:");
  });

  it("extracts raw.comment.html_url from PR review update_existing PATCH responses for both Feishu and WeCom", async () => {
    const calls: CapturedCall[] = [];
    vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
      calls.push({
        method: init?.method ?? "POST",
        url: String(url),
        body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
      });
      return jsonResponse({ code: 0, errcode: 0 });
    });

    const config = appConfigSchema.parse({
      triggers: [
        { name: "gitea-src", kind: "gitea", base_url: "https://gitea.example" },
      ],
      outputs: {
        channels: [
          {
            name: "feishu",
            kind: "feishu_bot",
            webhook_url: "https://feishu.example/hook",
          },
          {
            name: "wecom",
            kind: "wecom_bot",
            webhook_url: "https://qyapi.example/hook",
          },
        ],
      },
      workspaces: { instances: { ws: {} } },
    });
    const event = createReviewEvent({
      triggerName: "gitea-src",
      provider: "gitea",
      workspaceId: "ws",
      targetKind: "pull_request",
      repoRef: "team/repo",
      title: "Fix auth",
      url: "https://gitea.example/team/repo/pulls/15",
      headSha: "abc123def456",
      reason: "test",
      author: {},
    });
    const commentUrl = "https://gitea.example/team/repo/pulls/15#issuecomment-321";
    const composite = createCompositeOutputPublisher(
      [],
      [
        {
          name: "feishu",
          kind: "feishu_bot",
          publisher: createOutputPublisherFromConfig(config, "feishu", 15, "ws", event)!,
        },
        {
          name: "wecom",
          kind: "wecom_bot",
          publisher: createOutputPublisherFromConfig(config, "wecom", 15, "ws", event)!,
        },
        {
          name: "gitea-pr",
          kind: "gitea_pr_review",
          publisher: {
            async publishSummary() {
              return {
                channel: "gitea-pr",
                status: "published",
                externalId: "321",
                raw: {
                  updated: true,
                  comment: { id: 321, html_url: commentUrl },
                },
              };
            },
          },
        },
      ],
    )!;

    await composite.publishSummary!(summary, [problem]);
    const feishuText = extractFeishuContent(calls);
    const wecomText = extractWeComContent(calls);
    for (const text of [feishuText, wecomText]) {
      expect(text).toContain("- Repository: [team/repo](https://gitea.example/team/repo)");
      expect(text).toContain("Problems (1)");
      expect(text).not.toContain("src/auth.ts:18");
      expect(text).toContain(`Full details: [View full report](${commentUrl})`);
      expect(text).not.toContain("Full vulnerability details");
    }
  });

  it("links to the destination GitLab MR note and falls back to a full report on failure", async () => {
    let failMrNote = false;
    const calls: CapturedCall[] = [];
    vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
      const href = String(url);
      const body =
        typeof init?.body === "string"
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : {};
      calls.push({ method: init?.method ?? "GET", url: href, body });
      if (href.includes("/merge_requests/24/notes")) {
        if (failMrNote) {
          return jsonResponse({ message: "Forbidden" }, 403);
        }
        // GitLab Notes API does not include web_url in the response payload.
        return jsonResponse({ id: 901, body: body.body });
      }
      return jsonResponse({ code: 0, errcode: 0 });
    });

    const config = appConfigSchema.parse({
      triggers: [
        {
          name: "gl",
          kind: "gitlab",
          base_url: "https://gitlab.example",
          token: "gl-tok",
        },
      ],
      outputs: {
        channels: [
          {
            name: "wecom",
            kind: "wecom_bot",
            webhook_url: "https://qyapi.example/hook",
          },
          {
            name: "feishu",
            kind: "feishu_bot",
            webhook_url: "https://feishu.example/hook",
          },
          { name: "gl-mr", kind: "gitlab_mr_review", trigger: "gl", project_id: "reporting/archive", merge_request_iid: 24 },
        ],
        routes: {
          default: {
            summary: ["wecom", "feishu", "gl-mr"],
          },
        },
      },
      workspaces: { instances: { ws: {} } },
    });
    const event = createReviewEvent({
      triggerName: "gl",
      provider: "gitlab",
      workspaceId: "ws",
      targetKind: "pull_request",
      repoRef: "group/sub/app",
      title: "Harden auth",
      url: "https://gitlab.example/group/sub/app/-/merge_requests/11",
      headSha: "deadbeef1234",
      reason: "test",
      author: {},
    });

    const resolve = createOutputPublisherResolverFromConfig(config);
    const publisher = await resolve({
      provider: "gitlab",
      eventName: "merge_request",
      payload: { object_kind: "merge_request", object_attributes: { iid: 11 } },
      reviewEvent: event,
    });
    await publisher!.publishSummary!(summary, [problem]);

    const expectedUrl =
      "https://gitlab.example/reporting/archive/-/merge_requests/24#note_901";
    expect(calls[0]?.url).toBe("https://gitlab.example/api/v4/projects/reporting%2Farchive/merge_requests/24/notes");
    for (const text of [extractWeComContent(calls), extractFeishuContent(calls)]) {
      expect(text).toContain(
        "- Repository: [group/sub/app](https://gitlab.example/group/sub/app)",
      );
      expect(text).toContain(`Full details: [View full report](${expectedUrl})`);
      expect(text).not.toContain("Full vulnerability details");
    }

    calls.length = 0;
    failMrNote = true;
    const failedRun = await resolve({
      provider: "gitlab",
      eventName: "merge_request",
      payload: { object_kind: "merge_request", object_attributes: { iid: 11 } },
      reviewEvent: event,
    });
    await failedRun!.publishSummary!(summary, [problem]);
    for (const text of [extractWeComContent(calls), extractFeishuContent(calls)]) {
      expect(text).toContain("Full vulnerability details");
      expect(text).not.toContain("Full details:");
    }
  });

  it("retains full reports and displays repository identity for P4 and SVN without issue trackers", async () => {
    const calls: CapturedCall[] = [];
    vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
      if (String(url).includes("/auth/")) return jsonResponse({ code: 0, tenant_access_token: "token", expire: 7200 });
      if (String(url).endsWith("/im/v1/images")) {
        expect(init?.body).toBeInstanceOf(FormData);
        return jsonResponse({ code: 0, data: { image_key: "img_v3_good" } });
      }
      calls.push({
        method: init?.method ?? "POST",
        url: String(url),
        body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
      });
      return jsonResponse({ code: 0, errcode: 0 });
    });

    const config = appConfigSchema.parse({
      im: { connections: { app: { kind: "feishu_app", app_id: "cli_test", app_secret: "secret" } } },
      triggers: [
        { name: "p4-src", kind: "p4", workspace: "ws-client" },
        {
          name: "svn-src",
          kind: "svn",
          repository_url: "https://svn.example.com/repos/app",
        },
      ],
      outputs: {
        channels: [
          { name: "illustrated", kind: "feishu_bot", image_connection: "app", webhook_url: "https://illustrated.example/hook" },
          {
            name: "wecom",
            kind: "wecom_bot",
            webhook_url: "https://qyapi.example/hook",
          },
          {
            name: "feishu",
            kind: "feishu_bot",
            webhook_url: "https://feishu.example/hook",
          },
        ],
      },
      workspaces: { instances: { ws: {} } },
    });

    const p4Event = createReviewEvent({
      triggerName: "p4-src",
      provider: "p4",
      workspaceId: "ws",
      targetKind: "commit",
      repoRef: "//depot/main",
      headSha: "6251",
      reason: "p4:commit",
      author: {},
    });
    const illustrated = summary + "\n```mermaid\nflowchart TD\nA[Review] --> B[Report]\n```";
    await createOutputPublisherFromConfig(config, "wecom", undefined, "ws", p4Event)!.publishSummary!(illustrated, [problem]);
    await createOutputPublisherFromConfig(config, "feishu", undefined, "ws", p4Event)!.publishSummary!(illustrated, [problem]);
    expect(extractWeComContent(calls)).toContain("- Repository: `//depot/main`");
    expect(extractWeComContent(calls)).toContain("Full vulnerability details");
    expect(extractFeishuContent(calls)).toContain("- Repository: `//depot/main`");
    expect(extractFeishuContent(calls)).toContain("Full vulnerability details");

    expect(calls[1]?.body).toMatchObject({ msgtype: "image", image: { base64: expect.stringMatching(/^iVBOR/u) } });
    expect(extractFeishuContent(calls)).toContain("Review -> Report");
    const imagePublisher = createOutputPublisherFromConfig(config, "illustrated", undefined, "ws", p4Event)!;
    expect(await imagePublisher.publishSummary!(illustrated, [problem])).toMatchObject({ diagram: "embedded" });
    expect(await imagePublisher.publishSummary!("Entry -> Store", [problem])).toMatchObject({ diagram: "ascii_embedded" });
    expect(JSON.stringify(calls.at(-1)?.body)).toContain("img_v3_good");

    calls.length = 0;
    const svnEvent = createReviewEvent({
      triggerName: "svn-src",
      provider: "svn",
      workspaceId: "ws",
      targetKind: "commit",
      repoRef: "https://svn.example.com/repos/app",
      headSha: "412",
      reason: "svn:commit",
      author: {},
    });
    await createOutputPublisherFromConfig(config, "wecom", undefined, "ws", svnEvent)!.publishSummary!(summary, [problem]);
    expect(extractWeComContent(calls)).toContain(
      "- Repository: [https://svn.example.com/repos/app](https://svn.example.com/repos/app)",
    );
    expect(extractWeComContent(calls)).toContain("Full vulnerability details");
  });

  it("populates Feishu app repository links from the Git trigger base_url without leaking the Feishu API base_url", async () => {
    const calls: CapturedCall[] = [];
    vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
      const href = String(url);
      calls.push({
        method: init?.method ?? "POST",
        url: href,
        body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
      });
      if (href.includes("tenant_access_token")) {
        return jsonResponse({ code: 0, tenant_access_token: "tok", expire: 7200 });
      }
      return jsonResponse({ code: 0, data: { message_id: "om_1" } });
    });

    const config = appConfigSchema.parse({
      triggers: [
        { name: "gitea-src", kind: "gitea", base_url: "https://gitea.example" },
      ],
      outputs: {
        channels: [
          {
            name: "app",
            kind: "feishu_app",
            app_id: "cli_test",
            app_secret: "secret",
            receive_id: "oc_target",
            base_url: "https://open.larksuite.com",
          },
        ],
      },
      workspaces: { instances: { ws: {} } },
    });
    const event = createReviewEvent({
      triggerName: "gitea-src",
      provider: "gitea",
      workspaceId: "ws",
      targetKind: "push",
      repoRef: "team/app",
      headSha: "abcdef1234567890",
      reason: "test",
      author: {},
    });
    await createOutputPublisherFromConfig(config, "app", undefined, "ws", event)!.publishSummary!(summary, [problem]);
    const text = extractFeishuContent(calls);
    expect(text).toContain("- Repository: [team/app](https://gitea.example/team/app)");
    expect(text).toContain("https://gitea.example/team/app/commit/abcdef1234567890");
    expect(text).not.toContain("https://open.larksuite.com");
  });

  it("recovers issue URLs and confirmed PR/MR fallback URLs from PublicationJournal on WeCom retries", async () => {
    const calls: CapturedCall[] = [];
    vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
      calls.push({
        method: init?.method ?? "POST",
        url: String(url),
        body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
      });
      return jsonResponse({ errcode: 0 });
    });

    const config = appConfigSchema.parse({
      triggers: [{ name: "gl", kind: "gitlab", base_url: "https://gitlab.example" }],
      outputs: {
        channels: [
          {
            name: "wecom",
            kind: "wecom_bot",
            webhook_url: "https://qyapi.example/hook",
          },
        ],
      },
      workspaces: { instances: { ws: {} } },
    });
    const event = createReviewEvent({
      triggerName: "gl",
      provider: "gitlab",
      workspaceId: "ws",
      targetKind: "pull_request",
      repoRef: "group/app",
      url: "https://gitlab.example/group/app/-/merge_requests/5",
      headSha: "abcdef123456",
      reason: "test",
      author: {},
    });

    // 1) Journal has confirmed publishedUrl for skipped managed issue channel.
    const issueJournal = new PublicationJournal({
      batchId: "b-issue",
      operations: [
        {
          id: "a".repeat(64),
          channel: "issues",
          call: "summary:0",
          strategy: "marker",
          scope: "https://api.github.com/repos/org/app",
          target: "https://api.github.com/repos/org/app/issues",
          status: "confirmed",
          attempts: 1,
          reconciliations: 0,
          firstAttemptAt: 1_700_000_000_000,
          updatedAt: 1_700_000_000_000,
          response: {
            status: 201,
            data: { html_url: "https://github.com/org/app/issues/33" },
          },
        },
      ],
      save: async () => {},
    });
    const issueRetryComposite = createCompositeOutputPublisher(
      [],
      [
        {
          name: "wecom",
          kind: "wecom_bot",
          publisher: createOutputPublisherFromConfig(config, "wecom", 5, "ws", event)!,
        },
        {
          name: "issues",
          kind: "github_problem_issue",
          publisher: { async publishSummary() { throw new Error("should be skipped"); } },
        },
      ],
      {
        remote: issueJournal,
        skipChannels: new Set(["issues"]),
      },
    )!;
    await issueRetryComposite.publishSummary!(summary, [problem]);
    expect(extractWeComContent(calls)).toContain(
      "Full details: [View full report](https://github.com/org/app/issues/33)",
    );
    expect(extractWeComContent(calls)).not.toContain("Full vulnerability details");

    // An MR note receipt can recover the exact anchor from the note ID.
    calls.length = 0;
    const mrJournal = new PublicationJournal({
      batchId: "b-mr",
      operations: [
        {
          id: "b".repeat(64),
          channel: "gl-mr",
          call: "summary:0",
          strategy: "marker",
          scope: "https://gitlab.example/api/v4/projects/group%2Fapp",
          target: "https://gitlab.example/api/v4/projects/group%2Fapp/merge_requests/5/notes",
          status: "confirmed",
          attempts: 1,
          reconciliations: 0,
          firstAttemptAt: 1_700_000_000_000,
          updatedAt: 1_700_000_000_000,
          response: {
            status: 201,
            data: { id: 902 },
          },
        },
      ],
      save: async () => {},
    });
    const mrRetryComposite = createCompositeOutputPublisher(
      [],
      [
        {
          name: "wecom",
          kind: "wecom_bot",
          publisher: createOutputPublisherFromConfig(config, "wecom", 5, "ws", event)!,
        },
        {
          name: "gl-mr",
          kind: "gitlab_mr_review",
          publisher: {
            reportTargetUrl: "https://gitlab.example/group/app/-/merge_requests/5",
            async publishSummary() { throw new Error("should be skipped"); },
          },
        },
      ],
      {
        remote: mrJournal,
        skipChannels: new Set(["gl-mr"]),
      },
    )!;
    await mrRetryComposite.publishSummary!(summary, [problem]);
    expect(extractWeComContent(calls)).toContain(
      "Full details: [View full report](https://gitlab.example/group/app/-/merge_requests/5#note_902)",
    );
    expect(extractWeComContent(calls)).not.toContain("Full vulnerability details");
  });

  it.each([
    { name: "PR no-op", kind: "github_pr_review", raw: {} },
    { name: "locally collected output", kind: "github_pr_review", raw: { collected: true, id: 9 } },
    { name: "unsafe URL", kind: "github_problem_issue", raw: { action: "created_consolidated", issue: { html_url: "https://user:secret@github.com/team/service/issues/77" } } },
    { name: "resolved issue", kind: "github_problem_issue", raw: { action: "closed", issue: { html_url: "https://github.com/team/service/issues/77" } } },
    { name: "one of several per-problem issues", kind: "github_problem_issue", raw: { action: "created", issue: { html_url: "https://github.com/team/service/issues/77" } }, perProblemIssues: true },
  ])("keeps full content for $name", async ({ kind, raw, perProblemIssues }) => {
    const publishIm = vi.fn(async () => ({ channel: "wecom", status: "published" as const }));
    const problems = perProblemIssues ? [problem, { ...problem, line: 31 }] : [problem];
    const composite = createCompositeOutputPublisher([], [
      { name: "wecom", kind: "wecom_bot", publisher: { publishSummary: publishIm } },
      {
        name: "issues", kind,
        publisher: {
          ...(perProblemIssues ? { perProblemIssues } : {}),
          ...(kind === "github_pr_review" ? { reportTargetUrl: "https://github.com/team/service/pull/9" } : {}),
          async publishSummary() { return { channel: "issues", status: "published", raw }; },
        },
      },
    ])!;
    await composite.publishSummary!(summary, problems);
    expect(publishIm).toHaveBeenCalledWith(summary, problems, undefined);
  });

  it("ignores lifecycle-only issue receipts on recovery", async () => {
    const scope = "https://api.github.com/repos/team/service";
    const issueUrl = "https://github.com/team/service/issues/77";
    const journal = new PublicationJournal({
      batchId: "review", save: async () => {}, operations: [
        {
          id: "a".repeat(64), channel: "issues", call: "summary:0", strategy: "marker", status: "confirmed",
          scope, target: `${scope}/issues/77/comments`, collection: true,
          attempts: 1, reconciliations: 0, firstAttemptAt: 1, updatedAt: 1,
          response: { status: 201, data: { id: 5, html_url: `${issueUrl}#issuecomment-5` } },
        },
        {
          id: "b".repeat(64), channel: "issues", call: "summary:0", strategy: "marker", status: "confirmed",
          scope, target: `${scope}/issues/77`, collection: false,
          attempts: 1, reconciliations: 0, firstAttemptAt: 1, updatedAt: 1,
          response: { status: 200, data: { id: 77, html_url: issueUrl, state: "closed" } },
        },
      ],
    });
    const publishIm = vi.fn(async () => ({ channel: "feishu", status: "published" as const }));
    const publishIssue = vi.fn();
    const composite = createCompositeOutputPublisher([], [
      { name: "feishu", kind: "feishu_bot", publisher: { publishSummary: publishIm } },
      { name: "issues", kind: "github_problem_issue", publisher: { publishSummary: publishIssue } },
    ], { remote: journal, skipChannels: new Set(["issues"]) })!;

    await composite.publishSummary!(summary, [problem]);
    expect(publishIssue).not.toHaveBeenCalled();
    expect(publishIm).toHaveBeenCalledWith(summary, [problem], undefined);
  });
});

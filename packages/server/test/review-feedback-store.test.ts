import { createHash, createHmac } from "node:crypto";
import { mkdir, mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { createReviewEvent, parseEffectiveConfig, triggerSchema } from "@aicr/core";
import { closeStoreDb, createReviewFeedbackStore } from "@aicr/store";
import { afterEach, expect, it, vi } from "vitest";
import { bootstrapServerApp } from "../src/bootstrap.js";
import { createServerApp, summarizeReviewFeedback } from "../src/index.js";
import { bindReviewFeedback, readReviewFeedback } from "../src/review-feedback.js";

const policy = { enabled: true, repository_id: "4", bot_id: "9", bot_login: "aicr", allowed_user_ids: ["2"] };
const trigger = { name: "git", kind: "github", webhook_secret: "test-only", review_feedback: policy };
const repository = { id: 4, full_name: "org/example" };
const problem = { file: "f.ts", line: 9, category: "logic", severity: "warning" as const, message: "lost write" };

afterEach(() => vi.unstubAllGlobals());

it("rejects ambiguous feedback grants before serving requests", () => {
  for (const change of [{ kind: "gitlab" }, { webhook_secret: undefined }, { repos: [] },
    { review_feedback: { ...policy, allowed_user_ids: ["9"] } }, { review_feedback: { ...policy, typo: true } }]) {
    expect(triggerSchema.safeParse({ ...trigger, ...change }).success).toBe(false);
  }
  expect(() => parseEffectiveConfig({ triggers: [trigger] })).toThrow(/static workspace/u);
});

it("refuses enabled feedback with volatile storage", async () => {
  const config = parseEffectiveConfig({ triggers: [trigger],
    workspaces: { instances: { ws: { source_repo: { trigger: "git", repo: repository.full_name } } } },
    storage: { database: { kind: "sqlite", sqlite: { path: ":memory:" } } } });
  await expect(bootstrapServerApp({ config, baseSystemPrompt: "test" })).rejects.toThrow(/persistent storage/u);
});

it.each(["gitea", "github"] as const)("binds signed %s mentions to verified POST and PATCH versions", async provider => {
  await mkdir("build/tmp", { recursive: true });
  const baseDir = await mkdtemp("build/tmp/feedback-server-");
  const config = parseEffectiveConfig({
    storage: { database: { kind: "sqlite", sqlite: { path: join(baseDir, "store.db") } } },
    llm: { model_catalog: { enabled: false }, providers: [{ id: "test", kind: "openai_compatible",
      base_url: "https://llm.example.test", api_key_env: "TEST_API_KEY" }],
      default_model_chain: "main", model_chain: { main: [{ provider: "test", model: "model", role: "heavy" }] } },
    triggers: [{ ...trigger, kind: provider, base_url: "https://git.example.test" }],
    im: {
      connections: { feedback: { kind: "feishu_app", app_id: "cli_test", tenant_key: "tk-1", app_secret: "test-app",
        callback: { enabled: true, verification_token: "vtoken", encrypt_key: "ekey" } } },
      command_bindings: { team: { enabled: true, connection: "feedback", commands: ["feedback"],
        actors: [{ type: "feishu_open_id", id: "ou-dev" }], conversations: [{ kind: "group", id: "oc-team" }],
        repositories: { example: { workspace: "ws", source_trigger: "git", repo_ref: repository.full_name } } } },
    },
    outputs: { channels: [{ kind: provider + "_pr_review", name: "pr", trigger: "git" }],
      routes: { default: { line_comments: ["pr"], summary: ["pr"] } } },
    workspaces: { instances: { ws: { source_repo: { trigger: "git", repo: repository.full_name } } } },
  });
  const options = await bootstrapServerApp({ config, baseDir, baseSystemPrompt: "test" });
  try {
    const app = createServerApp(options);
    const db = options.store!;
    if (db.kind !== "sqlite") throw new Error("expected SQLite");
    const store = createReviewFeedbackStore(db, "default");
    const received = () => db.sqlite.prepare("SELECT scope FROM review_feedback_events").all() as { scope: string }[];
    const methods: string[] = [];
    let body = "";
    let bot = 9;
    let loseResponse = false;
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      expect(String(url)).toContain("/repos/org/example/issues/");
      if (!init.method || init.method === "GET") return Response.json(body ? [
        { id: 777, user: { id: bot }, body }, { id: 999, user: { id: 42 }, body },
      ] : []);
      if (init.method === "PATCH") expect(String(url)).toMatch(/comments\/777$/u);
      methods.push(init.method);
      body = (JSON.parse(String(init.body)) as { body: string }).body;
      if (loseResponse) throw new Error("Connection closed after write");
      return Response.json({ id: 777, user: { id: bot }, body });
    });
    const publish = async (runId: string, headSha: string) => {
      const publisher = await options.reviewOrchestration!.outputPublisherResolver!({
        provider, eventName: "pull_request", runId, payload: { pull_request: { number: 11 }, repository },
        reviewEvent: createReviewEvent({ triggerName: "git", provider, workspaceId: "ws", targetKind: "pull_request",
          repoRef: repository.full_name, sourceRepoRef: repository.full_name, headSha, author: {}, reason: "review" }),
      });
      await publisher!.publishProblem(problem);
      return publisher!.publishSummary!("Summary", [problem]);
    };
    const deliver = async (ref: string, actor: number, author = 2, id = 12, parent?: number) => {
      const name = parent ? "pull_request_review_comment" : "issue_comment";
      const raw = JSON.stringify({ action: "created", repository, sender: { id: actor },
        issue: { number: 11 }, pull_request: { number: 11 }, comment: { id, user: { id: author },
          in_reply_to_id: parent, body: "@aicr " + ref + " confirmed", updated_at: "2026-01-01T00:00:00Z" } });
      const signature = createHmac("sha256", "test-only").update(raw).digest("hex");
      const headers = provider === "github" ? { "x-github-event": name, "x-hub-signature-256": "sha256=" + signature }
        : { "x-gitea-event": name, "x-gitea-event-type": name, "x-gitea-signature": signature };
      return app.request("/webhooks/" + provider, { method: "POST", body: raw, headers: { ...headers, "content-type": "application/json" } });
    };
    const reference = () => body.match(/F-[A-F0-9]{16}/u)?.[0] ?? "";
    expect(await publish("one", "aa")).toMatchObject([{ status: "published", externalId: "777" }]);
    const old = reference();
    expect(old).toHaveLength(18);
    await publish("one", "aa");
    await publish("two", "bb");
    expect(methods).toEqual(["POST", "PATCH"]);
    expect(reference()).not.toBe(old);
    await deliver(old, 3);
    await deliver(old, 2, 3);
    expect(received()).toHaveLength(0);
    expect((await deliver(old, 2)).status).toBe(202);
    const scope = received()[0]!.scope;
    const reports = await store.reports(scope);
    expect(reports).toHaveLength(2);
    expect(reports[0]?.findingId).toBe(reports[1]?.findingId);
    const target = { triggerName: "git", workspaceId: "ws", repositoryId: "4", pullNumber: 11 };
    const read = options.readReviewFeedback!;
    expect(await read(target)).toMatchObject([{ reportVersion: reports.find(r => r.reference === old)!.version }]);
    for (const other of [{ workspaceId: "other" }, { triggerName: "other" }, { repositoryId: "5" }, { pullNumber: 12 }]) {
      expect(await read({ ...target, ...other })).toEqual([]);
    }
    const revoked = { ...config.triggers[0]!, review_feedback: { ...policy, allowed_user_ids: ["3"] } };
    const binding = bindReviewFeedback(revoked, { triggerName: "git", workspaceId: "ws", repoRef: repository.full_name,
      webhookSecret: "test-only", baseUrl: "https://git.example.test" }, store);
    expect(await readReviewFeedback(store, revoked, binding, target)).toEqual([]);
    await deliver(old, 2, 2, 13, 777);
    expect(await read(target)).toHaveLength(2);
    expect((await read(target)).filter(row => row.findingId)).toHaveLength(1);
    const postIm = (id: string, text: string, user = "ou-dev", chat = "oc-team", valid = true, tenant = "tk-1") => {
      const timestamp = String(Math.floor(Date.now() / 1000));
      const raw = JSON.stringify({ schema: "2.0", header: { event_type: "im.message.receive_v1", event_id: "ev-" + id,
        token: "vtoken", app_id: "cli_test", tenant_key: tenant, create_time: timestamp + "000" },
      event: { sender: { sender_type: "user", sender_id: { open_id: user } },
        message: { message_id: id, chat_id: chat, chat_type: "group", message_type: "text", content: JSON.stringify({ text }) } } });
      const signature = createHash("sha256").update(timestamp + "testekey" + raw).digest("hex");
      return app.request("/callbacks/im/feedback", { method: "POST", body: raw, headers: { "content-type": "application/json",
        "x-lark-request-timestamp": timestamp, "x-lark-request-nonce": "test", "x-lark-signature": valid ? signature : "0".repeat(64) } });
    };
    const claim = "aicr feedback " + old + " false_positive";
    expect((await postIm("invalid", claim, "ou-dev", "oc-team", false)).status).toBe(401);
    expect((await postIm("other-tenant", claim, "ou-dev", "oc-team", true, "tk-2")).status).toBe(401);
    await postIm("wrong-actor", claim, "ou-other");
    await postIm("wrong-chat", claim, "ou-dev", "oc-other");
    await postIm("missing", "aicr feedback F-0000000000000000 fixed");
    await postIm("mixed", claim + "\naicr review example HEAD");
    expect(received()).toHaveLength(2);
    expect((await postIm("ok", claim)).status).toBe(200);
    expect((await postIm("ok", claim)).status).toBe(200);
    const all = await read(target);
    expect(all).toHaveLength(3);
    const im = all.find(row => row.event.statement === "false_positive")!;
    expect(im.reportVersion).toBe(reports.find(r => r.reference === old)!.version);
    expect(JSON.stringify(im)).not.toMatch(/ou-dev|oc-team|aicr feedback/u);
    expect(summarizeReviewFeedback(all)).toEqual({
      messages: 3, unbound: 1, distinctFindings: 1, findings: [{ findingId: im.findingId, versions: [im.reportVersion],
        im: 1, vcs: 1, statements: ["confirmed", "false_positive"], disputed: true }],
    });
    expect(db.sqlite.prepare("SELECT * FROM im_review_requests").all()).toEqual([]);
    expect((await postIm("ok", claim.replace("false_positive", "fixed"))).status).toBe(409);
    expect(methods).toEqual(["POST", "PATCH"]);
    loseResponse = true;
    expect(await publish("lost", "ab")).toMatchObject([{ status: "failed" }]);
    expect(await store.reports(scope)).toHaveLength(2);
    expect(await publish("lost", "ab")).toMatchObject([{ status: "published", externalId: "777" }]);
    expect(await store.reports(scope)).toHaveLength(3);
    loseResponse = false;
    bot = 42;
    await publish("three", "cc");
    await publish("three", "cc");
    expect(methods).toEqual(["POST", "PATCH", "PATCH", "POST"]);
    expect(await store.reports(scope)).toHaveLength(3);
  } finally {
    await options.closeAutoCommit?.();
    await options.sessionStore?.close();
    if (options.store) await closeStoreDb(options.store);
  }
});

import { createHash, createHmac, randomUUID } from "node:crypto";
import { mkdir, mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { createReviewEvent, parseEffectiveConfig, triggerSchema } from "@aicr/core";
import { closeStoreDb, createReviewFeedbackStore, createSpecialistShadowStore } from "@aicr/store";
import { parseUnifiedDiff } from "@aicr/vcs";
import { afterEach, expect, it, vi } from "vitest";
import { bootstrapServerApp } from "../src/bootstrap.js";
import { createServerApp, summarizeReviewFeedback } from "../src/index.js";
import { bindReviewFeedback, readReviewFeedback } from "../src/review-feedback.js";
import { runReviewOrchestration } from "../src/review-orchestrator.js";

const policy = { enabled: true, repository_id: "4", bot_id: "9", bot_login: "aicr", allowed_user_ids: ["2"] };
const trigger = { name: "git", kind: "github", webhook_secret: "test-only", review_feedback: policy };
const repository = { id: 4, full_name: "org/example" };
const problem = { file: "f.ts", line: 9, category: "logic", severity: "warning" as const, message: "lost write" };

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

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
  const login = { username: "reviewer", password: "test-only" };
  vi.stubEnv("AICR_ADMIN_USERNAME", login.username);
  vi.stubEnv("AICR_ADMIN_PASSWORD", login.password);
  const config = parseEffectiveConfig({
    admin: { username_env: "AICR_ADMIN_USERNAME", password_env: "AICR_ADMIN_PASSWORD" },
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
    const deliver = async (ref: string, actor: number, author = 2, id = 12, parent?: number,
      text = "@aicr " + ref + " confirmed") => {
      const name = parent ? "pull_request_review_comment" : "issue_comment";
      const raw = JSON.stringify({ action: "created", repository, sender: { id: actor },
        issue: { number: 11 }, pull_request: { number: 11 }, comment: { id, user: { id: author },
          in_reply_to_id: parent, body: text, updated_at: "2026-01-01T00:00:00Z" } });
      const signature = createHmac("sha256", "test-only").update(raw).digest("hex");
      const headers = provider === "github" ? { "x-github-event": name, "x-hub-signature-256": "sha256=" + signature }
        : { "x-gitea-event": name, "x-gitea-event-type": name, "x-gitea-signature": signature };
      return app.request("/webhooks/" + provider, { method: "POST", body: raw, headers: { ...headers, "content-type": "application/json" } });
    };
    const reference = () => body.match(/F-[A-F0-9]{16}/u)?.[0] ?? "";
    expect(await publish("one", "aa")).toMatchObject([{ status: "published", externalId: "777" }]);
    const old = reference();
    const quoted = body.split("\n").find(line => line.includes("aicr-open-") && line.endsWith(old))!;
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
    const postIm = (id: string, text: string, user = "ou-dev", chat = "oc-team", valid = true, tenant = "tk-1", parent?: string) => {
      const timestamp = String(Math.floor(Date.now() / 1000));
      const raw = JSON.stringify({ schema: "2.0", header: { event_type: "im.message.receive_v1", event_id: "ev-" + id,
        token: "vtoken", app_id: "cli_test", tenant_key: tenant, create_time: timestamp + "000" },
      event: { sender: { sender_type: "user", sender_id: { open_id: user } },
        message: { message_id: id, parent_id: parent, root_id: parent ? "again" : undefined,
          chat_id: chat, chat_type: "group", message_type: "text", content: JSON.stringify({ text }) } } });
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
    const url = "/api/admin/quality";
    expect((await app.request(url)).status).toBe(401);
    const session = await app.request("/api/admin/login", { method: "POST", body: JSON.stringify(login),
      headers: { "content-type": "application/json" } });
    const { token } = await session.json() as { token: string };
    const headers = { authorization: "Bearer " + token, "content-type": "application/json" };
    const get = (query = "") => app.request(url + query, { headers });
    const write = (data: object) => app.request(url, { method: "POST", headers, body: JSON.stringify(data) });
    expect(await (await get()).json()).toEqual({ workspaces: ["ws"] });
    expect((await get("?workspace=other")).status).toBe(404);
    expect((await get("?workspace=ws&days=2")).status).toBe(400);
    expect(await (await get("?workspace=ws&pull=12")).json()).toMatchObject({ rows: [], summary: { coverage: null } });
    const quality = async () => (await get("?workspace=ws&pull=11")).json() as Promise<{
      rows: { reference: string; evidence: string; revision: number }[] }>;
    const data = await quality();
    expect(data).toMatchObject({ summary: { findings: 2, withFeedback: 1, disputed: 1, confirmedRate: null } });
    expect(JSON.stringify(data)).not.toMatch(/ou-dev|oc-team|reviewer|lost write|org\/example/u);
    const evidence = data.rows.find(row => row.reference === old)!.evidence;
    const submit = { workspace: "ws", pull: 11, version: im.reportVersion, reference: old, revision: 0,
      verdict: "confirmed", suggestion: "harmful", operationId: randomUUID(), evidence };
    expect((await write({ ...submit, actor: "x" })).status).toBe(400);
    expect((await write(submit)).status).toBe(200);
    expect((await write(submit)).status).toBe(200);
    expect((await write({ ...submit, operationId: randomUUID() })).status).toBe(409);
    expect(await quality()).toMatchObject({ summary: { coverage: 0.5, confirmedRate: 1, harmfulRate: 1 } });
    const summary = async () => {
      const res = await get("?workspace=ws&pull=11&format=summary");
      expect(res.headers.get("cache-control")).toBe("no-store");
      const value = await res.json();
      expect(JSON.stringify(value)).not.toMatch(/workspace|pull|rows|reference|F-|ou-dev|oc-team|org\/example|[a-f0-9]{64}/u);
      return value;
    };
    expect(await summary()).toMatchObject({ summary: { pending: 1, confirmed: 1, stale: 0 },
      trend: [{ confirmed: 1 }], shadow: { candidate: { jobs: 0 }, specialist: { jobs: 0 } } });
    expect((await get("?format=summary")).status).toBe(400);
    expect((await get("?workspace=ws&format=summary&previous=" + old)).status).toBe(400);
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
    bot = 9;
    body = "";
    const review = async (line: number, head: string, base = "c") => {
      const headSha = head.repeat(40);
      const baseSha = base.repeat(40);
      const result = await runReviewOrchestration({
        provider, eventName: "pull_request", runId: "pinned-" + head, payload: { pull_request: { number: 11 }, repository },
        reviewEvent: createReviewEvent({ triggerName: "git", provider, workspaceId: "ws", targetKind: "pull_request",
          repoRef: repository.full_name, sourceRepoRef: repository.full_name, headSha, baseSha, author: {}, reason: "review" }),
      }, {
        model: { providerId: "test", modelId: "test", providerKind: "openai_compatible" },
        baseSystemPrompt: "{{TASK_CONTEXT}}", sourceRootResolver: () => baseDir,
        outputPublisherResolver: options.reviewOrchestration!.outputPublisherResolver!,
        vcs: {
          kind: "git",
          async listChanges() { return { headRevision: headSha, baseRevision: "c".repeat(40), files: [problem.file] }; },
          async fetchScoped(range, ws) { return { workspaceId: ws.id, rootDir: baseDir, fetchedFiles: [...range.files] }; },
          async fetchExtraContext(req) { return { path: req.path, content: "" }; },
          async diff() { return parseUnifiedDiff("diff --git a/f.ts b/f.ts\n--- a/f.ts\n+++ b/f.ts\n" +
            "@@ -8,0 +9," + (line - 8) + " @@\n" + (line === 10 ? "+note();\n" : "") + "+save(item);\n"); },
        },
        llm: { async complete() { return { providerId: "test", modelId: "test", raw: {},
          content: JSON.stringify({ problems: [{ ...problem, line, severity: "high" }], summary: "Check writes" }) }; } },
      });
      expect(result.outputState.problems).toHaveLength(1);
      const current = await store.reports(scope);
      return current.find(row => !known.has(row.reference))?.reference;
    };
    const known = new Set((await store.reports(scope)).map(row => row.reference));
    const first = (await review(9, "a"))!;
    expect(first).toMatch(/^F-/u);
    known.add(first);
    const earlier = Date.now() - 10 * 86_400_000;
    db.sqlite.prepare("UPDATE review_feedback_reports SET recorded_at=? WHERE run_id=?").run(earlier, "pinned-a");
    const second = (await review(10, "b"))!;
    expect(second).toMatch(/^F-/u);
    known.add(second);
    const compare = options.compareReviewFindings!;
    expect(await compare(target, first, second)).toMatchObject({ sameHead: false,
      matches: [{ previous: first, current: second, kind: "moved" }], ambiguous: [] });
    expect(await compare(target, old, second)).toBeUndefined();
    expect(await compare({ ...target, pullNumber: 12 }, first, second)).toBeUndefined();
    expect(await compare(target, first, first)).toBeUndefined();
    expect(await (await get("?workspace=ws&pull=11&previous=" + first + "&current=" + second)).json())
      .toMatchObject({ matches: [{ previous: first, current: second, kind: "moved" }] });
    const pair = { workspace: "ws", pull: 11, previous: first, current: second, revision: 0,
      operationId: randomUUID(), relation: "different" };
    expect((await write({ ...pair, pull: 12 })).status).toBe(404);
    expect((await write(pair)).status).toBe(200);
    expect((await write({ ...pair, operationId: randomUUID() })).status).toBe(409);
    expect(await (await get("?workspace=ws&pull=11&previous=" + second + "&current=" + first)).json())
      .toMatchObject({ pair: { revision: 1, verdict: "different" } });
    const versions = await store.reports(scope);
    const original = { workspace: "ws", pull: 11, reference: first, version: versions.find(r => r.reference === first)!.version,
      revision: 0, kind: "new", operationId: randomUUID() };
    const repeated = { ...original, reference: second, version: versions.find(r => r.reference === second)!.version,
      kind: "duplicate", previous: first, pairRevision: 2, operationId: randomUUID() };
    expect(await quality()).toMatchObject({ rounds: { reports: 5, distinctHeads: 2, missing: 3, repeatedHeadReports: 0 },
      summary: { publications: { pending: 5, duplicateRate: null } },
      rows: expect.arrayContaining([expect.objectContaining({ reference: second, prior: { previous: first, kind: "moved" } })]) });
    expect((await write(original)).status).toBe(200);
    expect((await write({ ...repeated, previous: undefined })).status).toBe(400);
    expect((await write({ ...repeated, kind: "new" })).status).toBe(400);
    expect((await write({ ...repeated, pull: 12 })).status).toBe(404);
    expect((await write({ ...repeated, pairRevision: 1 })).status).toBe(409);
    expect((await write({ ...pair, relation: "same", revision: 1, operationId: randomUUID() })).status).toBe(200);
    expect((await write({ ...repeated, reference: first, previous: second, version: original.version,
      revision: 1, operationId: randomUUID() })).status).toBe(409);
    expect((await write(repeated)).status).toBe(200);
    expect((await write(repeated)).status).toBe(200);
    expect(await summary()).toMatchObject({ summary: { publications: { announced: 2, duplicate: 1, new: 1,
      coverage: 0.4, duplicateRate: 0.5 } }, trend: expect.arrayContaining([
      expect.objectContaining({ date: new Date(earlier).toISOString().slice(0, 10),
        publications: expect.objectContaining({ new: 1, duplicateRate: 0 }) })]) });
    expect(await (await get("?workspace=ws&days=7&format=summary")).json()).toMatchObject({
      summary: { publications: { announced: 1, duplicateRate: 1 } } });
    expect((await write({ ...repeated, revision: 1, operationId: randomUUID(), kind: "recurrence" })).status).toBe(200);
    expect(await summary()).toMatchObject({ summary: { publications: { announced: 2, duplicateRate: 0, recurrence: 1 } } });
    expect((await write({ ...pair, relation: "unknown", revision: 2, operationId: randomUUID() })).status).toBe(200);
    expect(await summary()).toMatchObject({ summary: { publications: { announced: 1, stale: 1, recurrence: 0 } } });
    expect((await write({ ...original, kind: "withdraw", revision: 1, operationId: randomUUID() })).status).toBe(200);
    expect(await summary()).toMatchObject({ summary: { publications: { announced: 0, duplicateRate: null, pending: 5 } } });
    const mismatch = (await review(10, "d", "e"))!;
    expect(mismatch).toMatch(/^F-/u);
    expect(await compare(target, second, mismatch)).toBeUndefined();
    expect(methods.slice(4)).toEqual(["POST", "PATCH", "PATCH"]);
    expect((await read(target)).find(row => row.event.imGrant)?.reportVersion).toBe(im.reportVersion);
    const withdraw = "aicr feedback " + old + " withdraw";
    await postIm("withdraw", withdraw);
    expect((await read(target)).some(row => row.event.imGrant)).toBe(false);
    const changed = await quality();
    const row = changed.rows.find(item => item.reference === old)!;
    expect(row).toMatchObject({ stale: true, revision: 1, verdict: null, disputed: false, messages: 1 });
    expect(changed).toMatchObject({ summary: { confirmedRate: null, harmfulRate: null } });
    expect(await summary()).toMatchObject({ summary: { confirmed: 0, stale: 1, harmfulRate: null } });
    const undo = { ...submit, revision: 1, verdict: "withdraw", suggestion: "unverified", operationId: randomUUID() };
    expect((await write(undo)).status).toBe(409);
    expect((await write({ ...undo, evidence: row.evidence })).status).toBe(200);
    await postIm("again", claim);
    await postIm("withdraw", withdraw);
    expect((await read(target)).filter(item => item.event.imGrant)).toHaveLength(1);
    expect((await quality()).rows.find(item => item.reference === old)).toMatchObject({ revision: 2, verdict: null });
    const reply = (id: string, parent: string, label = "fixed") =>
      postIm(id, "aicr feedback " + label, "ou-dev", "oc-team", true, "tk-1", parent);
    const visibleIm = async () => (await read(target)).filter(item => item.event.imGrant);
    await reply("old-parent", "ok");
    await reply("no-parent", "not-a-message");
    await postIm("no-reply", "aicr feedback fixed");
    expect(await visibleIm()).toHaveLength(1);
    await reply("follow-up", "again");
    await reply("follow-up", "again");
    expect(await visibleIm()).toHaveLength(2);
    expect(await visibleIm()).toContainEqual(expect.objectContaining({ reportVersion: im.reportVersion,
      event: expect.objectContaining({ statement: "fixed", references: [old] }) }));
    await reply("retract", "follow-up", "withdraw");
    await reply("too-late", "again");
    expect(await visibleIm()).toHaveLength(0);
    expect(quoted).toContain(old);
    const cite = "> " + quoted + "\n\n@aicr fixed";
    const deliveries = methods.length;
    await deliver("", 2, 2, 1101, undefined, cite);
    await deliver("", 2, 2, 1101, undefined, cite);
    const cited = (await read(target)).filter(row => row.event.statement === "fixed");
    expect(cited).toHaveLength(1);
    expect(cited[0]).toMatchObject({ reportVersion: reports.find(r => r.reference === old)!.version,
      event: { references: [old] } });
    expect(methods).toHaveLength(deliveries);
    const queue = createSpecialistShadowStore(db, "default");
    expect(await queue.enqueue("one", "ws", "digest", "snapshot", "sealed")).toBe(true);
    const job = (await queue.claim())!;
    expect(await queue.settle(job, { state: "partial", ci: { state: "bound", digest: "a".repeat(64),
      checks: [{ kind: "build", outcome: "pending" }, { kind: "test", outcome: "failed" }] } }, 1)).toBe(true);
    expect((await quality()).rows.find(item => item.reference === old)).toMatchObject({ ci: "failed", specialist: "partial" });
    expect(await summary()).toMatchObject({ ci: { failed: 1, incomplete: 0, unavailable: 0, passed: 0 } });
    expect(db.sqlite.prepare("SELECT * FROM im_review_requests").all()).toEqual([]);
    expect(JSON.stringify(db.sqlite.prepare("SELECT occurrences_json FROM review_feedback_reports").all()))
      .not.toMatch(/save\(item\)|f\.ts|lost write|org\/example/u);
  } finally {
    await options.closeAutoCommit?.();
    await options.sessionStore?.close();
    if (options.store) await closeStoreDb(options.store);
  }
});

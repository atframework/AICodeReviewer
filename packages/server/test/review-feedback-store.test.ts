import { createHash, createHmac, randomUUID } from "node:crypto";
import { mkdir, mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { createReviewEvent, parseEffectiveConfig, triggerSchema } from "@aicr/core";
import { closeStoreDb, createBlindAuditStore, createReviewFeedbackStore, createSpecialistShadowStore, createStoreDb, getOverviewStats } from "@aicr/store";
import { parseUnifiedDiff } from "@aicr/vcs";
import { Hono } from "hono";
import { createQualityReader } from "../src/review-quality-route.js";
import { afterEach, expect, it, vi } from "vitest";
import { bootstrapServerApp, createOutputPublisherFromConfig } from "../src/bootstrap.js";
import { createServerApp, summarizeReviewFeedback } from "../src/index.js";
import { bindReviewFeedback, interceptReviewFeedback, readReviewFeedback } from "../src/review-feedback.js";
import { receiveVcsReply } from "../src/report-replies.js";
import { runReviewOrchestration } from "../src/review-orchestrator.js";

const pgAudit = process.env.AICR_PG_TEST_URL;
it.each(pgAudit ? ["sqlite", "postgres"] : ["sqlite"])("audits completed reviews including clean skips with revision checks on %s", async kind => {
  const schema = "audit_" + randomUUID().replaceAll("-", "");
  const db = kind === "postgres" ? await createStoreDb({ kind: "postgres", url: pgAudit!, schema }) : createStoreDb(":memory:");
  try {
    const now = Date.now();
    const sql = `INSERT INTO projects(workspace_id,trigger_name,repo_ref,created_at) VALUES('ws','git','example',1);
      INSERT INTO review_runs(id,project_id,event_id,workspace_id,status,finished_at,problem_count)
      VALUES ('empty',1,'a','ws','succeeded',${now},0),('some',1,'b','ws','succeeded',${now},2),
        ('old',1,'c','ws','succeeded',1,1),('failed',1,'d','ws','failed',${now},1);
      INSERT INTO review_runs(id,project_id,event_id,workspace_id,status,finished_at,problem_count,skip_reason)
      VALUES ('clean',1,'e','ws','skipped',${now - 1},0,'lgtm'),
        ('suppressed',1,'f','ws','skipped',${now - 2},0,'no_problems_suppressed'),
        ('unchanged',1,'g','ws','skipped',${now},0,'no_changed_files'),
        ('no-code',1,'h','ws','skipped',${now},0,'no_reviewable_code'),
        ('bad-skip',1,'i','ws','skipped',${now},1,'lgtm'),
        ('timeout',1,'j','ws','timeout',${now - 3},0,null);
      UPDATE review_runs SET error='Built-in agent timed out after 1800000ms. private diagnostic' WHERE id='failed'`;
    if (db.kind === "postgres") await db.pool.query(sql);
    else db.sqlite.exec(sql);
    const config = parseEffectiveConfig({ review: { routing: { evaluation: { enabled: true } } },
      triggers: [{ name: "git", kind: "github" }],
      workspaces: { instances: { ws: { source_repo: { trigger: "git", repo: "org/example" } } } } });
    const store = createReviewFeedbackStore(db, "sample");
    const ai = createBlindAuditStore(db, "sample");
    expect(await ai.enqueue("clean", "ws", "digest", "snapshot", "sealed")).toBe(true);
    const aiJob = (await ai.claim())!;
    expect(await ai.start(aiJob, { costMicros: 100, dailyBudgetMicros: 100, maxConcurrent: 1 })).toBe("started");
    expect(await ai.settle(aiJob, { state: "reviewed", modelChain: "group-audit", locations: [
      { fileNumber: 1, line: 2, category: "correctness", additional: true, claim: "private diagnostic" },
    ] }, 40)).toBe(true);
    let active = true;
    const reader = createQualityReader(store, async () => ({ config, active: async () => active, webhook: () => undefined }), "admin");
    const app = new Hono().get("/", reader).post("/", reader);
    const url = "/?view=audits&workspace=ws";
    const read = async () => (await app.request(url)).json() as Promise<{ summary: object;
      rows: { id: string; evidence: string; revision: number }[] }>;
    const submit = (row: { id: string; evidence: string; revision: number }, counts: object | null) => app.request(url, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: row.id, evidence: row.evidence, revision: row.revision, counts }) });
    expect(await (await app.request("/")).json()).toEqual({ workspaces: [], auditWorkspaces: ["ws"] });
    expect((await app.request(url + "&format=summary")).status).toBe(400);
    expect((await app.request(url + "2")).status).toBe(404);
    const page = await read();
    expect(page).toMatchObject({ blindAudit: { sampled: 1, reviewed: 1, additional: 1, knownCostMicros: 40 } });
    expect(page.rows.find(row => row.id === "clean")).toMatchObject({ counts: null,
      blindAudit: { state: "reviewed", modelChain: "group-audit", additional: 1, locations: [{ fileNumber: 1, line: 2 }] } });
    expect(page.rows.map(row => row.id)).toEqual(["some", "empty", "clean", "suppressed"]);
    expect(page).toMatchObject({ incidents: [{ id: "failed", status: "failed", reason: "timeout" },
      { id: "timeout", status: "timeout", reason: "timeout" }], incidentsTruncated: false });
    expect(JSON.stringify(page)).not.toContain("private diagnostic");
    expect(await getOverviewStats(db)).toMatchObject({ timeoutCount: 1, failureCount: 1, cleanSkipCount: 2, skipCount: 5 });
    expect(page.summary).toMatchObject({ recall: null, falsePositiveShare: null, audited: 0 });
    const scope = "1".repeat(64);
    const address = "2".repeat(64);
    const entry = { reference: "F-1234567890ABCDEF", fingerprint: "3".repeat(64), findingId: "4".repeat(64) };
    await store.rememberReply(scope, address, "ws", "some", [entry]);
    await store.rememberReply(scope, address, "elsewhere", "empty", [entry]);
    expect(await store.resolveReply(scope, address)).toBe(entry.reference);
    expect((await read()).rows[0]).toMatchObject({ replyFindings: 1, userFalsePositive: 0 });
    await store.receive({ scope, messageKey: "5".repeat(64), version: now, operation: "record",
      statement: "false_positive", references: [entry.reference] });
    expect((await read()).rows.slice(0, 2)).toMatchObject([{ replyFindings: 1, userFalsePositive: 1 },
      { replyFindings: 0, userFalsePositive: 0 }]);
    const [some, empty] = page.rows;
    const found = { confirmed: 1, falsePositive: 1, missed: 0 };
    const missed = { confirmed: 0, falsePositive: 0, missed: 2 };
    expect((await submit(empty!, found)).status).toBe(400);
    expect((await submit(empty!, { ...missed, missed: -1 })).status).toBe(400);
    expect((await submit({ ...some!, evidence: empty!.evidence }, found)).status).toBe(409);
    active = false;
    expect((await submit(some!, found)).status).toBe(409);
    active = true;
    expect((await submit(empty!, missed)).status).toBe(200);
    expect((await read()).summary).toMatchObject({ recall: 0, falsePositiveShare: null });
    const results = await Promise.all([submit(some!, found), submit(some!, found)]);
    expect(results.map(r => r.status).sort()).toEqual([200, 409]);
    const updated = await read();
    expect(updated.summary).toMatchObject({ precision: 0.5, missRate: 2 / 3, recall: 1 / 3, falsePositiveShare: 0.5, audited: 2 });
    expect((await submit(updated.rows[1]!, null)).status).toBe(200);
    expect((await read()).summary).toMatchObject({ recall: 1, audited: 1 });
    const candidates = await store.auditWindow("ws", Date.now());
    const stale = candidates.rows[0]!;
    expect((await submit(updated.rows[2]!, missed)).status).toBe(200);
    const clean = (await store.auditWindow("ws", Date.now())).rows.find(row => row.id === "clean")!;
    expect(clean.counts).toEqual(missed);
    const invalidate = "UPDATE review_runs SET skip_reason='no_changed_files' WHERE id='clean'";
    if (db.kind === "postgres") await db.pool.query(invalidate);
    else db.sqlite.exec(invalidate);
    expect(await store.recordAudit("ws", clean, "admin", missed)).toBe(false);
    const prune = "UPDATE review_runs SET history_pruned=true WHERE id='some'";
    if (db.kind === "postgres") await db.pool.query(prune);
    else db.sqlite.exec(prune);
    expect(await store.recordAudit("ws", stale, "admin", found)).toBe(false);
    expect((await read()).summary).toMatchObject({ audited: 0 });
  } finally {
    if (db.kind === "postgres") await db.pool.query(`DROP SCHEMA "${schema}" CASCADE`);
    await closeStoreDb(db);
  }
});

const policy = { enabled: true, repository_id: "4", bot_id: "9", bot_login: "aicr", allowed_user_ids: ["2"] };
const trigger = { name: "git", kind: "github", webhook_secret: "test-only", review_feedback: policy };
const repository = { id: 4, full_name: "org/example" };
const problem = { file: "f.ts", line: 9, category: "logic", severity: "warning" as const, message: "lost write" };

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

it("rejects ambiguous feedback grants before serving requests", () => {
  for (const change of [{ kind: "gitlab" }, { kind: "svn" }, { webhook_secret: undefined }, { repos: [] },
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

it.each(["github", "gitea", "forgejo", "gitlab"] as const)(
  "recovers a confirmed %s closure after restarting the server store and keeps the original number", async provider => {
    await mkdir("build/tmp", { recursive: true });
    const baseDir = await mkdtemp("build/tmp/feedback-reopen-");
    const file = join(baseDir, "receipts.db");
    const gitlab = provider === "gitlab";
    const config = parseEffectiveConfig({ triggers: [{ ...trigger, kind: provider, base_url: "https://git.example.test" }],
      workspaces: { instances: { ws: { source_repo: { trigger: "git", repo: repository.full_name } } } },
      outputs: { channels: [{ kind: (provider === "forgejo" ? "gitea" : provider) + "_problem_issue", name: "issue", trigger: "git",
        issue_mode: "consolidated", assign_committer: false, reopen_on_recurrence: true }] } });
    let issue: Record<string, unknown> | undefined;
    const writes: string[] = [];
    const analyzed: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      const path = new URL(url).pathname;
      const method = init.method ?? "GET";
      if (path.includes("/compare/")) return Response.json({ status: "ahead" });
      if (path.endsWith("/merge_base")) return Response.json({ id: new URL(url).searchParams.get("refs[]") });
      if (method === "GET") return Response.json(path.endsWith("/issues") ? (issue && issue.state !== "closed" ? [issue] : []) : issue);
      writes.push(method + " " + path.slice(path.lastIndexOf("/issues")));
      if (/\/(comments|notes)$/u.test(path)) return Response.json({ id: 91 });
      if (method === "POST") issue = undefined;
      issue = { number: 17, id: 90, user: { id: 9 }, state: "open", updated_at: "2026-01-01T00:00:00Z",
        ...issue, ...JSON.parse(String(init.body)) };
      if (gitlab) {
        issue.iid = 17;
        issue.author = { id: 9 };
        issue.state = issue.state_event === "close" ? "closed" : "opened";
        issue.description = String(issue.description).replace(/\n$/u, "");
      }
      return Response.json(issue);
    });
    const report = async (sha: string, found: boolean) => {
      const db = await createStoreDb(file);
      try {
        const event = createReviewEvent({ provider, triggerName: "git", targetKind: "pull_request",
          workspaceId: "ws", repoRef: repository.full_name, headSha: sha.repeat(40), author: {}, reason: "review" });
        const publisher = createOutputPublisherFromConfig(config, "issue", 11, "ws", event, baseDir, undefined,
          async candidates => {
            analyzed.push(...candidates.map(item => item.message));
            return new Set(candidates.map(item => item.fingerprint!));
          }, undefined, undefined, {
            store: createReviewFeedbackStore(db, "test"), runId: sha,
            payload: gitlab ? { object_kind: "merge_request", project: { id: 4, path_with_namespace: repository.full_name },
              object_attributes: { iid: 11, id: 712, target_project_id: 4 } } : { repository, pull_request: { number: 11 } },
          });
        await publisher!.publishSummary!("Summary", found ? [{ ...problem, severity: "high" }] : [], { reviewedFiles: [problem.file] });
      } finally { await closeStoreDb(db); }
    };
    await report("a", true);
    await report("b", false);
    expect(issue?.state).toBe("closed");
    await report("c", true);
    await report("c", true);
    expect(issue?.state).toBe(gitlab ? "opened" : "open");
    expect(analyzed).toEqual([problem.message]);
    const update = gitlab ? "PUT /issues/17" : "PATCH /issues/17";
    expect(writes).toEqual(["POST /issues", gitlab ? "POST /issues/17/notes" : "POST /issues/17/comments", update, update]);
  },
);

it.each(["github", "gitea", "forgejo", "gitlab"] as const)(
  "binds %s issue feedback only to its confirmed PR, including after an update and restart", async provider => {
    await mkdir("build/tmp", { recursive: true });
    const baseDir = await mkdtemp("build/tmp/issue-feedback-");
    const file = join(baseDir, "receipts.db");
    const gitlab = provider === "gitlab";
    const config = parseEffectiveConfig({ triggers: [{ ...trigger, kind: provider, base_url: "https://git.example.test" }],
      workspaces: { instances: { ws: { source_repo: { trigger: "git", repo: repository.full_name } } } },
      outputs: { channels: [{ kind: (provider === "forgejo" ? "gitea" : provider) + "_problem_issue", name: "issue",
        trigger: "git", issue_mode: "consolidated", assign_committer: false }] } });
    const project = { id: 4, path_with_namespace: repository.full_name };
    const issue = { id: 700, iid: 17, project_id: 4, number: 17, state: gitlab ? "opened" : "open",
      user: { id: 9 }, author: { id: 9 }, title: "", body: "", description: "" };
    const text = () => gitlab ? issue.description : issue.body;
    let writes = 0, lose = true;
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      const path = new URL(url).pathname;
      if (path.includes("/compare/")) return Response.json({ status: "ahead" });
      if (path.endsWith("/merge_base")) return Response.json({ id: new URL(url).searchParams.get("refs[]") });
      if (init.method === "GET") return Response.json(path.endsWith("/issues") ? (writes ? [issue] : []) : issue);
      writes++;
      Object.assign(issue, JSON.parse(String(init.body)));
      if (lose) throw new Error("Lost issue receipt");
      return Response.json(issue);
    });
    const publish = async (sha: string) => {
      const db = await createStoreDb(file);
      try {
        const event = createReviewEvent({ provider, triggerName: "git", targetKind: "pull_request",
          workspaceId: "ws", repoRef: repository.full_name, headSha: sha.repeat(40), author: {}, reason: "review" });
        const pub = createOutputPublisherFromConfig(config, "issue", 11, "ws", event, baseDir, undefined, undefined,
          undefined, undefined, { store: createReviewFeedbackStore(db, "test"), runId: sha, payload: gitlab
            ? { object_kind: "merge_request", project, object_attributes: { iid: 11, target_project_id: 4 } }
            : { repository, pull_request: { number: 11 } } });
        await pub!.publishSummary!("summary", [{ ...problem, severity: "high" }]);
      } finally { await closeStoreDb(db); }
    };
    await expect(publish("a")).rejects.toThrow("Lost issue receipt");
    const code = text().match(/F-[A-F0-9]{16}/u)?.[0];
    expect(code).toHaveLength(18);
    const db = await createStoreDb(file);
    try {
      const store = createReviewFeedbackStore(db, "test");
      const source = config.triggers[0]!;
      const webhook = bindReviewFeedback(source, { triggerName: "git", workspaceId: "ws", repoRef: repository.full_name,
        baseUrl: "https://git.example.test", webhookSecret: "test-only" }, store);
      const read = (pullNumber = 11) => readReviewFeedback(store, source, webhook,
        { triggerName: "git", workspaceId: "ws", repositoryId: "4", pullNumber });
      const comment = (body: string, id = 1, version = 0, issueId = 700, actor = 2) => {
        const updated_at = new Date(1700000000000 + version * 1000).toISOString();
        return interceptReviewFeedback(provider, gitlab ? "Note Hook" : "issue_comment", gitlab ? {
          object_kind: "note", project, issue: { ...issue, id: issueId }, user: { id: actor, username: "writer" },
          object_attributes: { id, project_id: 4, author_id: 2, action: version ? "update" : "create", note: body,
            noteable_id: issueId, noteable_type: "Issue", system: false, updated_at },
        } : { action: version ? "edited" : "created", repository, issue: { ...issue, id: issueId }, sender: { id: actor },
          comment: { id, user: { id: 2 }, body, updated_at } }, webhook);
      };
      const fixed = "@aicr " + code + " fixed";
      await comment(fixed);
      expect(await read()).toEqual([]);
      expect(await read(17)).toEqual([]);
      lose = false;
      issue.author.id = issue.user.id = 8;
      await expect(publish("a")).rejects.toThrow();
      issue.author.id = issue.user.id = 9;
      const field = gitlab ? "description" : "body";
      const valid = text();
      issue[field] = valid.replace(code!, code + "0");
      await expect(publish("a")).rejects.toThrow("Unverified issue feedback receipt");
      issue[field] = valid;
      await publish("a");
      expect(writes).toBe(1);
      await comment(fixed, 2, 0, 701);
      await comment(fixed, 3, 0, 700, 5);
      await comment("@aicr F-0123456789ABCDEF fixed", 4);
      expect(await read()).toEqual([]);
      await comment(fixed);
      await comment(fixed);
      const rows = await read();
      expect(rows).toMatchObject([{ findingId: expect.any(String), event: { statement: "fixed" } }]);
      await publish("b");
      const next = text().match(/F-[A-F0-9]{16}/u)?.[0];
      expect(next).toHaveLength(18);
      expect(next).not.toBe(code);
      await comment(fixed, 5);
      expect((await read()).map(row => row.reportVersion)).toEqual([rows[0]!.reportVersion, rows[0]!.reportVersion]);
      await comment("withdrawn", 1, 2);
      await comment(fixed);
      expect(await read()).toHaveLength(1);
      await comment("@aicr " + next + " confirmed", 6);
      expect(await read()).toHaveLength(2);
      expect(await read(17)).toEqual([]);
      expect(writes).toBe(2);
    } finally { await closeStoreDb(db); }
  },
);

it("keeps references isolated between two per-problem issues on the same PR across a retry", async () => {
  await mkdir("build/tmp", { recursive: true });
  const baseDir = await mkdtemp("build/tmp/per-problem-feedback-");
  const db = await createStoreDb(join(baseDir, "receipts.db"));
  try {
    const store = createReviewFeedbackStore(db, "test");
    const config = parseEffectiveConfig({ triggers: [trigger],
      workspaces: { instances: { ws: { source_repo: { trigger: "git", repo: repository.full_name } } } },
      outputs: { channels: [{ kind: "github_problem_issue", name: "issue", trigger: "git",
        issue_mode: "per_problem", assign_committer: false }] } });
    const issues: { id: number; number: number; body: string }[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      if (init.method === "GET") return Response.json(issues);
      const issue = { ...JSON.parse(String(init.body)), id: 700 + issues.length, number: 17 + issues.length,
        state: "open", user: { id: 9 } };
      issues.push(issue);
      return Response.json(issue);
    });
    const event = createReviewEvent({ provider: "github", triggerName: "git", targetKind: "pull_request",
      workspaceId: "ws", repoRef: repository.full_name, headSha: "a".repeat(40), author: {}, reason: "review" });
    const publish = () => createOutputPublisherFromConfig(config, "issue", 11, "ws", event, baseDir, undefined,
      undefined, undefined, undefined, { store, runId: "a", payload: { repository, pull_request: { number: 11 } } })!
      .publishSummary!("summary", [9, 21].map(line => ({ ...problem, line, severity: "high" as const })));
    await publish();
    await publish();
    expect(issues).toHaveLength(2);
    const codes = issues.map(row => row.body.match(/F-[A-F0-9]{16}/u)?.[0]);
    expect(new Set(codes).size).toBe(2);
    const source = config.triggers[0]!;
    const webhook = bindReviewFeedback(source, { triggerName: "git", workspaceId: "ws", repoRef: repository.full_name,
      webhookSecret: "test-only" }, store);
    const read = () => readReviewFeedback(store, source, webhook,
      { triggerName: "git", workspaceId: "ws", repositoryId: "4", pullNumber: 11 });
    const comment = (index: number) => interceptReviewFeedback("github", "issue_comment", {
      action: "created", repository, issue: issues[0], sender: { id: 2 }, comment: { id: index + 1, user: { id: 2 },
        body: "@aicr " + codes[index] + " fixed", updated_at: new Date().toISOString() } }, webhook);
    await comment(1);
    expect(await read()).toEqual([]);
    await comment(0);
    expect(await read()).toHaveLength(1);
  } finally { await closeStoreDb(db); }
});

it("binds authenticated GitLab MR notes and discussion updates to verified summary receipts", async () => {
  await mkdir("build/tmp", { recursive: true });
  const baseDir = await mkdtemp("build/tmp/feedback-gitlab-");
  const repo = "org/group/example";
  const config = parseEffectiveConfig({
    storage: { database: { kind: "sqlite", sqlite: { path: join(baseDir, "store.db") } } },
    llm: { model_catalog: { enabled: false }, providers: [{ id: "test", kind: "openai_compatible",
      base_url: "https://llm.example.test", api_key_env: "TEST_API_KEY" }],
      default_model_chain: "main", model_chain: { main: [{ provider: "test", model: "model", role: "heavy" }] } },
    triggers: [{ ...trigger, kind: "gitlab", base_url: "https://git.example.test" }],
    outputs: { channels: [{ kind: "gitlab_mr_review", name: "mr", trigger: "git" }],
      routes: { default: { line_comments: ["mr"], summary: ["mr"] } } },
    workspaces: { instances: { ws: { source_repo: { trigger: "git", repo } } } },
  });
  const options = await bootstrapServerApp({ config, baseDir, baseSystemPrompt: "test" });
  try {
    const app = createServerApp(options);
    const project = { id: 4, path_with_namespace: repo };
    const mr = { iid: 11, id: 712, target_project_id: 4 };
    const reviewEvent = createReviewEvent({ triggerName: "git", provider: "gitlab", workspaceId: "ws",
      targetKind: "pull_request", repoRef: repo, headSha: "a".repeat(40), author: {}, reason: "review" });
    const notes: object[] = [];
    let lose = false;
    let wrong = false;
    let duplicate = false;
    const pages: number[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      expect(String(url)).toContain("/merge_requests/11/notes");
      if (init.method === "GET") {
        const page = Number(new URL(url).searchParams.get("page"));
        pages.push(page);
        if (page === 1) return Response.json(notes.slice(0, 1), { headers: { "x-next-page": "2" } });
        if (page === 2) return Response.json(notes.slice(1), { headers: { link: '<ignored>; rel="next"' } });
        return Response.json(duplicate ? [notes[1]] : []);
      }
      expect(init.method).toBe("POST");
      const note = { id: 100 + notes.length, author: { id: wrong ? 10 : 9 }, project_id: 4, noteable_iid: 11,
        noteable_type: "MergeRequest", system: false, body: JSON.parse(String(init.body)).body };
      notes.push(note);
      if (lose) throw new Error("Lost response");
      return Response.json(note);
    });
    const publish = async (runId: string) => {
      const publisher = await options.reviewOrchestration!.outputPublisherResolver!({
        provider: "gitlab", eventName: "Merge Request Hook", runId,
        payload: { object_kind: "merge_request", project, object_attributes: mr }, reviewEvent,
      });
      return publisher!.publishSummary!("summary", [{ ...problem, needsConfirmation: true }]);
    };
    expect(await publish("first")).toMatchObject([{ status: "published", externalId: "100" }]);
    const code = JSON.stringify(notes).match(/F-[0-9A-F]{16}/u)?.[0];
    expect(code).toHaveLength(18);
    expect(JSON.stringify(notes)).toContain("`@aicr " + code + " 误判`");
    const send = (attrs: object, fields: object = {}, token = "test-only") => app.request("/webhooks/gitlab", {
      method: "POST", headers: { "content-type": "application/json", "x-gitlab-event": "Note Hook", "x-gitlab-token": token },
      body: JSON.stringify({ object_kind: "note", project, project_id: 4, merge_request: mr,
        user: { id: 2, username: "developer" }, object_attributes: { note: "@aicr " + code + " 误判",
          id: 130, author_id: 2, system: false, internal: false, project_id: 4, noteable_id: 712,
          noteable_type: "MergeRequest", action: "create", updated_at: "2026-01-01T12:01:01Z", ...attrs }, ...fields }),
    });
    const read = () => options.readReviewFeedback!({ triggerName: "git", workspaceId: "ws", repositoryId: "4", pullNumber: 11 });
    expect((await send({}, {}, "bad")).status).toBe(401);
    for (const invalid of [{ internal: true }, { system: true }, { author_id: 88 }, { project_id: 77 },
      { noteable_id: 11 }, { noteable_type: "Issue" }]) await send(invalid);
    await send({}, { user: { id: 42, username: "other" } });
    expect(await read()).toEqual([]);
    expect((await send({})).status).toBe(202);
    await send({});
    expect(await read()).toMatchObject([{ findingId: expect.any(String), event: { statement: "false_positive", references: [code] } }]);
    await send({ discussion_id: "thread", action: "update", note: "@aicr " + code + " fixed", updated_at: "2026-01-01T12:01:02Z" });
    await send({});
    expect(await read()).toMatchObject([{ event: { statement: "fixed" } }]);
    await send({ action: "update", note: "withdrawn", updated_at: "2026-01-01T12:01:03Z" });
    expect(await read()).toEqual([]);
    lose = true;
    expect(await publish("lost")).toMatchObject([{ status: "failed" }]);
    lose = false;
    duplicate = true;
    expect(await publish("lost")).toMatchObject([{ status: "failed" }]);
    expect(pages).toEqual([1, 2, 3]);
    duplicate = false;
    expect(await publish("lost")).toMatchObject([{ status: "published", externalId: "101" }]);
    wrong = true;
    expect(await publish("other")).toMatchObject([{ status: "failed" }]);
    expect(await publish("other")).toMatchObject([{ status: "failed" }]);
    expect(notes).toHaveLength(3);
    wrong = false;
    const lines: { id: number; body: string; position?: { new_line: number } }[] = [];
    const createLinePublisher = (runId: string) => options.reviewOrchestration!.outputPublisherResolver!({
      provider: "gitlab", eventName: "Merge Request Hook", runId,
      payload: { object_kind: "merge_request", project, object_attributes: mr },
      reviewEvent: { ...reviewEvent, baseSha: "b".repeat(40) },
    });
    let rejected = 0;
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      if (init.method === "GET") return Response.json(lines);
      const discussion = url.endsWith("/discussions");
      if (discussion && rejected) return new Response("", { status: rejected });
      const note = { id: 200 + lines.length, author: { id: 9 }, project_id: 4, noteable_iid: 11,
        noteable_type: "MergeRequest", system: false, ...JSON.parse(String(init.body)) };
      lines.push(note);
      if (lose) throw new Error("lost line response");
      return Response.json(discussion ? { id: "thread", notes: [note] } : note);
    });
    const publisher = (await createLinePublisher("inline"))!;
    expect(await publisher.publishProblem(problem)).toMatchObject([{ status: "published", externalId: "200" }]);
    const lineCode = lines[0]!.body.match(/F-[0-9A-F]{16}/u)?.[0];
    expect(lineCode).toHaveLength(18);
    expect(lines[0]?.position).toMatchObject({ new_path: problem.file, new_line: problem.line });
    await send({ id: 300, note: "@aicr " + lineCode + " fixed", discussion_id: "thread" });
    expect(await read()).toMatchObject([{ findingId: expect.any(String), event: { references: [lineCode] } }]);
    expect(await publisher.publishSummary!("summary", [problem])).toMatchObject([{ externalId: "201" }]);
    expect(lines[1]!.body).not.toContain(lineCode);
    const retry = (await createLinePublisher("inline"))!;
    expect(await retry.publishSummary!("summary", [problem])).toMatchObject([{ externalId: "201" }]);
    expect(await retry.publishProblem(problem)).toMatchObject([{ externalId: "200" }]);
    lose = true;
    expect(await publisher.publishProblem({ ...problem, line: 10 })).toMatchObject([{ status: "failed" }]);
    lose = false;
    const position = lines[2]!.position!;
    position.new_line = 12;
    expect(await retry.publishProblem({ ...problem, line: 10 })).toMatchObject([{ status: "failed" }]);
    position.new_line = 10;
    expect(await retry.publishProblem({ ...problem, line: 10 })).toMatchObject([{ externalId: "202" }]);
    for (const status of [403, 422]) {
      rejected = status;
      const item = { ...problem, line: status };
      expect(await publisher.publishProblem(item)).toMatchObject([{ status: "published" }]);
      expect(lines.at(-1)?.position).toBeUndefined();
      expect(lines.at(-1)?.body).toMatch(/F-[0-9A-F]{16}/u);
      expect(await retry.publishProblem(item)).toMatchObject([{ status: "published" }]);
    }
    expect(lines).toHaveLength(5);
    const db = options.store!;
    if (db.kind !== "sqlite") throw new Error("Expected SQLite");
    expect(db.sqlite.prepare("SELECT count(*) AS total FROM review_feedback_reports WHERE run_id='inline' AND pull_number=11")
      .get()).toEqual({ total: 1 });
  } finally {
    await options.closeAutoCommit?.();
    await closeStoreDb(options.store!);
  }
});

it.each(["gitea", "github", "forgejo"] as const)("binds signed %s mentions to verified POST and PATCH versions", async provider => {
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
    outputs: { channels: [{ kind: (provider === "forgejo" ? "gitea" : provider) + "_pr_review", name: "pr", trigger: "git" },
      { kind: "feishu_app", name: "team-card", app_id: "cli_test", app_secret: "test-app", receive_id: "oc-team" }],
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
      return publisher!.publishSummary!("Summary", [{ ...problem, needsConfirmation: runId === "one" }]);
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
    expect(body).toContain("`@aicr " + old + " 误判`");
    await publish("one", "aa");
    await publish("two", "bb");
    expect(methods).toEqual(["POST", "PATCH"]);
    expect(reference()).not.toBe(old);
    expect(body).not.toContain("仅在误判时评论");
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
    const postIm = (id: string, text: string, user = "ou-dev", chat = "oc-team", valid = true, tenant = "tk-1", parent?: string,
      recall?: string) => {
      const timestamp = String(Math.floor(Date.now() / 1000));
      const raw = JSON.stringify({ schema: "2.0", header: {
        event_type: recall ? "im.message.recalled_v1" : "im.message.receive_v1", event_id: "ev-" + (recall ? randomUUID() : id),
        token: "vtoken", app_id: "cli_test", tenant_key: tenant, create_time: timestamp + "000" },
      event: recall ? { message_id: id, chat_id: chat, recall_time: "1777777777000", recall_type: recall } :
        { sender: { sender_type: "user", sender_id: { open_id: user } },
        message: { message_id: id, parent_id: parent, root_id: parent ? "again" : undefined,
          chat_id: chat, chat_type: "group", message_type: "text", content: JSON.stringify({ text }) } } });
      const signature = createHash("sha256").update(timestamp + "testekey" + raw).digest("hex");
      return app.request("/callbacks/im/feedback", { method: "POST", body: raw, headers: { "content-type": "application/json",
        "x-lark-request-timestamp": timestamp, "x-lark-request-nonce": "test", "x-lark-signature": valid ? signature : "0".repeat(64) } });
    };
    const claim = (provider === "gitea" ? "@_user_1 " : "") + "aicr feedback " + old + " false_positive";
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
    expect(data).toMatchObject({ summary: { findings: 2, withFeedback: 1, disputed: 1, confirmedRate: null,
      userFalsePositive: 1, userFalsePositiveRate: 0.5, falsePositiveRate: null } });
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
      trend: [{ confirmed: 1, userFalsePositive: 1, userFalsePositiveRate: 0.5 }], shadow: { candidate: { jobs: 0 }, specialist: { jobs: 0 } } });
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
          content: JSON.stringify({ problems: [{ ...problem, line, severity: "high", needs_confirmation: head === "a" }], summary: "Check writes" }) }; } },
      });
      expect(result.outputState.problems).toHaveLength(1);
      const current = await store.reports(scope);
      return current.find(row => !known.has(row.reference))?.reference;
    };
    const known = new Set((await store.reports(scope)).map(row => row.reference));
    const first = (await review(9, "a"))!;
    expect(first).toMatch(/^F-/u);
    expect(body).toContain("`@aicr " + first + " 误判`");
    known.add(first);
    const earlier = Date.now() - 10 * 86_400_000;
    db.sqlite.prepare("UPDATE review_feedback_reports SET recorded_at=? WHERE run_id=?").run(earlier, "pinned-a");
    const second = (await review(10, "b"))!;
    expect(second).toMatch(/^F-/u);
    expect(body).not.toContain("仅在误判时评论");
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
    expect(changed).toMatchObject({ summary: { confirmedRate: null, harmfulRate: null, userFalsePositiveRate: 0 } });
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
    const event = createReviewEvent({ triggerName: "git", provider, workspaceId: "ws", targetKind: "pull_request",
      repoRef: repository.full_name, headSha: "aa", author: {}, reason: "review" });
    const card = createOutputPublisherFromConfig(config, "team-card", 11, "ws", event, baseDir,
      undefined, undefined, undefined, undefined, { store, runId: "one", payload: { repository } });
    vi.stubGlobal("fetch", async (url: string) => Response.json(url.includes("tenant_access_token")
      ? { code: 0, tenant_access_token: "t", expire: 7200 } : { code: 0, data: { message_id: "om_report" } }));
    expect(await card!.publishSummary!("Summary", [problem])).toMatchObject({ status: "published", externalId: "om_report" });
    await reply("missing-receipt", "om_unknown");
    await reply("report-reply", "om_report");
    await reply("report-reply", "om_report");
    expect(await visibleIm()).toMatchObject([{ reportVersion: im.reportVersion, event: { statement: "fixed", references: [old] } }]);
    expect(JSON.stringify(db.sqlite.prepare("SELECT * FROM review_feedback_im_reports").all())).not.toMatch(/om_report|oc-team|lost write/u);
    const recall = (id: string, chat = "oc-team", tenant = "tk-1", type = "message_owner", valid = true) =>
      postIm(id, "", undefined, chat, valid, tenant, undefined, type);
    await postIm("bad-claim", claim.replace("false_positive", "不是误判"));
    expect(await quality()).toMatchObject({ summary: { userFalsePositive: 0 } });
    await postIm("other-claim", claim.replace("false_positive", "误判"));
    expect(await quality()).toMatchObject({ summary: { userFalsePositive: 1 } });
    expect((await recall("report-reply", "oc-team", "tk-2")).status).toBe(401);
    expect((await recall("report-reply", "oc-team", "tk-1", "message_owner", false)).status).toBe(401);
    await recall("report-reply", "oc-other");
    await recall("report-reply", "oc-team", "tk-1", "group_manager");
    expect(await visibleIm()).toHaveLength(2);
    await recall("report-reply");
    await recall("report-reply");
    await reply("report-reply", "om_report");
    await reply("late-child", "report-reply");
    expect(await visibleIm()).toMatchObject([{ event: { statement: "false_positive" } }]);
    await recall("early-recall");
    await postIm("early-recall", claim);
    expect(await visibleIm()).toHaveLength(1);
    await recall("other-claim");
    expect(await visibleIm()).toEqual([]);
    expect(await quality()).toMatchObject({ summary: { userFalsePositive: 0 } });
    expect(db.sqlite.prepare("SELECT * FROM im_review_requests").all()).toEqual([]);
    expect(JSON.stringify(db.sqlite.prepare("SELECT * FROM review_feedback_im_edits").all())).not.toMatch(/oc-team|ou-dev|early-recall/u);
    const packet = (position: number, id: number, number = 11, text = "@aicr " + old + " confirmed") => {
      const body = JSON.stringify({ action: "created", repository, sender: { id: 2 }, issue: { number },
        comment: { id, user: { id: 2 }, body: text, updated_at: "2026-01-01T00:00:00Z" } });
      return { position, name: "issue_comment", body, credential: createHmac("sha256", "test-only").update(body).digest("hex") };
    };
    const replay = options.backfillReviewFeedback!;
    const before = (await read(target)).length;
    const requests = methods.length;
    const history = { id: "verified", read: async (cursor: number) => {
      if (cursor === 4) throw new Error("private upstream error");
      return { deliveries: [packet(1, 12), packet(2, 801), packet(3, 802, 12), packet(4, 803, 11, "/aicr review")], more: true };
    } };
    expect(await replay(target, history)).toEqual({ state: "interrupted", pages: 1, cursor: 4 });
    expect(await read(target)).toHaveLength(before + 1);
    expect(await read({ ...target, pullNumber: 12 })).toEqual([]);
    await deliver(old, 2, 2, 801);
    expect(await read(target)).toHaveLength(before + 1);
    for (const deliveries of [[packet(4, 804)], [packet(5, 804), { ...packet(6, 805), credential: "bad" }], []]) {
      expect(await replay(target, { id: "verified", read: async () => ({ deliveries, more: true }) }))
        .toEqual({ state: "interrupted", pages: 0, cursor: 4 });
    }
    expect(await read(target)).toHaveLength(before + 1);
    const abort = new AbortController();
    expect(await replay(target, { id: "verified", read: async () => {
      abort.abort();
      return { deliveries: [packet(5, 804)], more: false };
    } }, abort.signal)).toEqual({ state: "interrupted", pages: 0, cursor: 4 });
    expect(await replay(target, { id: "verified", read: async cursor => ({
      deliveries: [packet(cursor + 1, 804)], more: false,
    }) })).toEqual({ state: "complete", pages: 1, cursor: 5 });
    expect(await read(target)).toHaveLength(before + 2);
    expect(await replay(target, { id: "verified", read: async cursor => ({
      deliveries: [packet(cursor + 1, 804)], more: true,
    }) })).toEqual({ state: "more", pages: 4, cursor: 9 });
    expect(methods).toHaveLength(requests);
  } finally {
    await options.closeAutoCommit?.();
    await options.sessionStore?.close();
    if (options.store) await closeStoreDb(options.store);
  }
});
it("binds numeric GitLab reports only when the source path, project and MR match", async () => {
  const db = createStoreDb(":memory:");
  const repo = "org/group/example";
  const project = { id: 4, path_with_namespace: repo };
  const mr = { iid: 11, id: 712, target_project_id: 4 };
  try {
    const store = createReviewFeedbackStore(db, "default");
    const event = createReviewEvent({ triggerName: "git", provider: "gitlab", workspaceId: "ws",
      targetKind: "pull_request", repoRef: repo, headSha: "a".repeat(40), author: {}, reason: "review" });
    let note = "";
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      if (init.method === "GET") return Response.json([]);
      const params = JSON.parse(String(init.body));
      if (params.description) return Response.json({ id: 740, iid: 17, description: params.description });
      note = params.body;
      return Response.json({ id: 701, body: note, author: { id: 9 } });
    });
    const publish = async (projectId: number | string, kind: "gitlab_mr_review" | "gitlab_problem_issue",
      path = repo, iid = 11) => {
      const config = parseEffectiveConfig({
        triggers: [{ name: "git", kind: "gitlab", base_url: "https://git.example.test", webhook_secret: "test-only" }],
        outputs: { channels: [{ name: "out", kind, trigger: "git", project_id: projectId,
          ...(kind === "gitlab_mr_review" ? { merge_request_iid: iid } : { issue_mode: "per_problem", assign_committer: false }) }] },
        workspaces: { instances: { ws: { source_repo: { trigger: "git", repo } } } },
      });
      const publisher = createOutputPublisherFromConfig(config, "out", 11, "ws", event, "build/tmp", undefined,
        undefined, undefined, undefined, { store, runId: "run", payload: {
          project: { ...project, path_with_namespace: path }, merge_request: mr } })!;
      await publisher.publishSummary!("report", [problem]);
      return config.triggers[0]!;
    };
    const code = () => note.match(/F-[A-F0-9]{16}/u)?.[0];
    await publish(5, "gitlab_mr_review");
    expect(code()).toBeUndefined();
    await publish(4, "gitlab_mr_review", "other/repo");
    expect(code()).toBeUndefined();
    await publish(4, "gitlab_mr_review", repo, 12);
    expect(code()).toBeUndefined();
    const source = await publish(4, "gitlab_mr_review");
    expect(code()).toHaveLength(18);
    const send = (issue: boolean, text: string) => interceptReviewFeedback("gitlab", "Note Hook", {
      object_kind: "note", project, project_id: 4, user: { id: 2, username: "user" },
      ...(issue ? { issue: { id: 740, iid: 17, project_id: 4 } } : { merge_request: mr }),
      object_attributes: { id: issue ? 141 : 140, note: text, author_id: 2, system: false, project_id: 4,
        noteable_id: issue ? 740 : 712, noteable_type: issue ? "Issue" : "MergeRequest",
        action: "create", updated_at: "2026-01-01T12:01:01Z" },
    }, { triggerName: "git", workspaceId: "ws", webhookSecret: "test-only",
      receiveReportReply: item => receiveVcsReply(store, source, item) });
    expect(await send(false, "> #1 " + code() + "\n误判")).toBe(true);
    await publish("5", "gitlab_problem_issue");
    expect(await send(true, "误判")).toBe(false);
    await publish("4", "gitlab_problem_issue");
    expect(await send(true, "误判")).toBe(true);
  } finally { await closeStoreDb(db); }
});

it("accepts direct signed report replies without command permissions and isolates other chats, repos and actors", async () => {
  await mkdir("build/tmp", { recursive: true });
  const baseDir = await mkdtemp("build/tmp/report-replies-");
  const config = parseEffectiveConfig({
    storage: { database: { kind: "sqlite", sqlite: { path: join(baseDir, "store.db") } } },
    llm: { model_catalog: { enabled: false }, providers: [{ id: "test", kind: "openai_compatible",
      base_url: "https://llm.example.test", api_key_env: "TEST_API_KEY" }],
      default_model_chain: "main", model_chain: { main: [{ provider: "test", model: "model", role: "heavy" }] } },
    triggers: [{ name: "git", kind: "github", webhook_secret: "test-only",
      repos: [{ match: "org/other", workspace: "other" }, { match: repository.full_name, workspace: "ws" }] }],
    im: { connections: { feedback: { kind: "feishu_app", app_id: "cli_test", tenant_key: "tk-1", app_secret: "test-app",
      callback: { enabled: true, verification_token: "vtoken", encrypt_key: "ekey" } } } },
    outputs: { channels: [{ kind: "github_pr_review", name: "pr", trigger: "git", review_update_strategy: "update_existing" },
      { kind: "github_problem_issue", name: "problem-issue", trigger: "git", issue_mode: "per_problem", assign_committer: false },
      { kind: "feishu_app", name: "team-card", app_id: "cli_test", app_secret: "test-app", receive_id: "oc-team" }],
      routes: { default: { line_comments: ["pr"], summary: ["pr"] } } },
    workspaces: { instances: { other: { source_repo: { trigger: "git", repo: "org/other" } },
      ws: { source_repo: { trigger: "git", repo: repository.full_name } } } },
  });
  const options = await bootstrapServerApp({ config, baseDir, baseSystemPrompt: "test" });
  try {
    const app = createServerApp(options);
    const db = options.store!;
    if (db.kind !== "sqlite") throw new Error("expected SQLite");
    const store = createReviewFeedbackStore(db, "default");
    db.sqlite.exec(`INSERT INTO projects(workspace_id,trigger_name,repo_ref,created_at) VALUES('ws','git','org/example',1);
      INSERT INTO review_runs(id,project_id,event_id,workspace_id,status,finished_at,problem_count)
      VALUES ('run',1,'a','ws','succeeded',${Date.now()},1),('push',1,'b','ws','succeeded',${Date.now()},2)`);
    const count = async (id = "run") => (await store.auditWindow("ws", Date.now())).rows.find(row => row.id === id)?.userFalsePositive;
    let body = "";
    let messageId = "om_report";
    let card = "";
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      if (url.includes("tenant_access_token")) return Response.json({ code: 0, tenant_access_token: "t", expire: 7200 });
      if (!url.includes("/repos/")) {
        card = String(init.body);
        return Response.json({ code: 0, data: { message_id: messageId } });
      }
      if (!init.method || init.method === "GET") return Response.json([]);
      body = JSON.parse(String(init.body)).body;
      return Response.json({ id: 777, number: 18, user: { id: 9 }, body });
    });
    const event = createReviewEvent({ triggerName: "git", provider: "github", workspaceId: "ws", targetKind: "pull_request",
      repoRef: repository.full_name, sourceRepoRef: repository.full_name, headSha: "aa", author: {}, reason: "review" });
    const channel = (name: string, runId = "run") => createOutputPublisherFromConfig(config, name, runId === "push" ? undefined : 11,
      "ws", runId === "push" ? { ...event, targetKind: "push" } : event, baseDir, undefined, undefined, undefined, undefined,
      { store, runId, payload: runId === "push" ? undefined : { repository } })!;
    const finding = { ...problem, needsConfirmation: true };
    // A match-rule workspace has no static source_repo. Use only the admitted event and signed repository ID.
    const dynamic = { ...config, workspaces: { ...config.workspaces, instances: { ws: {} } } };
    await createOutputPublisherFromConfig(dynamic, "pr", 11, "ws", event, baseDir, undefined, undefined, undefined,
      undefined, { store, runId: "run", payload: { repository } })!.publishSummary!("Summary", [finding]);
    const line = body.split("\n").find(l => l.includes("aicr-open-") && /F-[A-F0-9]{16}$/u.test(l));
    expect(line).toBeDefined();
    expect(body).toContain("引用对应的问题行");
    await channel("team-card").publishSummary!("Summary", [finding]);
    messageId = "om_push";
    await channel("team-card", "push").publishSummary!("Summary", [finding, { ...problem, line: 17 }],
      { summaryIssueUrl: "https://example.test/issues/18" });
    expect(card).toContain("#1 误判");
    expect(await count()).toBe(0);
    const deliver = async (text: string, parent = "om_report", chat = "oc-team", id = randomUUID() as string, recall = false) => {
      const timestamp = String(Math.floor(Date.now() / 1000));
      const raw = JSON.stringify({ schema: "2.0", header: {
        event_type: recall ? "im.message.recalled_v1" : "im.message.receive_v1", event_id: randomUUID(),
        token: "vtoken", app_id: "cli_test", tenant_key: "tk-1", create_time: timestamp + "000" },
      event: recall ? { message_id: id, chat_id: chat, recall_time: String(Date.now()), recall_type: "message_owner" } :
        { sender: { sender_type: "user", sender_id: { open_id: "ou-new" } },
        message: { message_id: id, parent_id: parent, chat_id: chat, chat_type: "group", message_type: "text",
          content: JSON.stringify({ text }) } } });
      const signature = createHash("sha256").update(timestamp + "testekey" + raw).digest("hex");
      return app.request("/callbacks/im/feedback", { method: "POST", body: raw, headers: { "content-type": "application/json",
        "x-lark-request-timestamp": timestamp, "x-lark-request-nonce": "test", "x-lark-signature": signature } });
    };
    await deliver("误判", "om_report", "oc-other");
    await deliver("误判", "not-a-report");
    await deliver("不是误判");
    await deliver("误判", "om_push");
    expect(await count()).toBe(0);
    expect(await count("push")).toBe(0);
    await deliver("#2 误判", "om_push");
    expect(await count("push")).toBe(1);
    expect((await store.auditWindow("ws", Date.now())).rows.find(row => row.id === "push")).toMatchObject({ replyFindings: 2 });
    const comment = async (repoId: number, action = "created", issueId?: number) => {
      const raw = JSON.stringify({ action, repository: { ...repository, id: repoId }, sender: { id: 904 },
        issue: issueId ? { number: 18, id: issueId } : { number: 11, pull_request: {} }, comment: { id: 112, user: { id: 904 },
          body: issueId ? "误判" : "> " + line + "\n\n误判", updated_at: "2026-01-01T00:00:00Z" } });
      const signature = createHmac("sha256", "test-only").update(raw).digest("hex");
      return app.request("/webhooks/github", { method: "POST", body: raw, headers: { "content-type": "application/json",
        "x-github-event": "issue_comment", "x-hub-signature-256": "sha256=" + signature } });
    };
    await comment(5);
    expect(await count()).toBe(0);
    expect((await comment(4)).status).toBe(202);
    expect(await count()).toBe(1);
    await deliver("误判", "om_report", "oc-team", "reply");
    await deliver("误判", "om_report", "oc-team", "reply");
    expect(await count()).toBe(1);
    await comment(4, "deleted");
    expect(await count()).toBe(1);
    await deliver("", "om_report", "oc-team", "reply", true);
    expect(await count()).toBe(0);
    await channel("problem-issue", "push").publishSummary!("Summary", [finding]);
    expect(body).toContain("aicr:managed=problem-issue");
    await comment(4, "created", 778);
    expect(await count("push")).toBe(1);
    await comment(4, "created", 777);
    expect(await count("push")).toBe(2);
    expect(db.sqlite.prepare("SELECT * FROM im_review_requests").all()).toEqual([]);
  } finally {
    await options.closeAutoCommit?.();
    await options.sessionStore?.close();
    if (options.store) await closeStoreDb(options.store);
  }
});

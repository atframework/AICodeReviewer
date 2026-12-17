import { execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { appConfigSchema, contentHashOf } from "@aicr/core";
import { claimImReviewRequestById, createAgentOrchestrationStore, createReviewModelRequestStore, findImReviewRequest,
  updateImReviewRequest, type ModelRequestPhase } from "@aicr/store";
import { expect, it, vi } from "vitest";

import { createAdminSession } from "../src/admin-auth.js";
import { bootstrapServerApp } from "../src/bootstrap.js";
import { admitImCommand } from "../src/im/command-service.js";
import { storedConnectionIdentity } from "../src/im/social-identity.js";
import { closeServerApp, createServerApp } from "../src/index.js";

const svn = process.env.AICR_SVN_TEST_EXECUTABLE;
const usageSignalCodes = ["diff_summary_request_limit_exceeded", "review_request_count_high"];

it("opens the persistent v2 store for file-only configuration without review classification", async () => {
  const parent = resolve("build/tmp/hosted-review-v2");
  await mkdir(parent, { recursive: true });
  const dir = await mkdtemp(join(parent, "file-only-"));
  vi.stubEnv("AICR_REQUIRE_AGENT_V2", "1");
  try {
    const config = appConfigSchema.parse({
      storage: { database: { kind: "sqlite", sqlite: { path: join(dir, "store.db") } } },
      agent: { default: "builtin", sandbox: { kind: "native" } },
      review: { routing: { orchestration: { enabled: true, mode: "execute",
        stages: { planner: { model_chain: "fixture" } }, execution_tiers: [{ min_score: 0, model_chain: "fixture" }],
      } } },
      llm: { providers: [{ id: "loopback", kind: "openai_compatible", base_url: "http://127.0.0.1:1/v1" }],
        default_model_chain: "fixture", model_chain: { fixture: [{ provider: "loopback", model: "fixture", role: "heavy" }] },
      },
    });
    const app = await bootstrapServerApp({ config, baseDir: dir, baseSystemPrompt: "Review the fixed source." });
    try {
      expect(app.store?.kind).toBe("sqlite");
      expect((await createServerApp(app).request("/readyz")).status).toBe(200);
    } finally {
      await closeServerApp(app);
    }
  } finally {
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  }
});

it.skipIf(!svn).each(["im_command", "auto_commit", "review_run"] as const)("runs the fixed %s review through Pi before diagnosis", async owner => {
  const parent = resolve("build/tmp/hosted-review-v2");
  await mkdir(parent, { recursive: true });
  const dir = await mkdtemp(join(parent, "fixture-"));
  const repository = join(dir, "svn");
  const svnRepo = pathToFileURL(repository).href;
  const svnadmin = join(svn!, "..", process.platform === "win32" ? "svnadmin.exe" : "svnadmin");
  const modelInputs: string[] = [];
  const diagnostics: string[] = [];
  const deliveries: string[] = [];
  const deliveryHeld = Promise.withResolvers<void>();
  const loopback = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk as Buffer));
    const body = Buffer.concat(chunks).toString();
    if (request.url === "/report" && request.method === "POST") {
      deliveries.push(body);
      await deliveryHeld.promise;
      response.end(JSON.stringify({ errcode: 0, errmsg: "ok" }));
      return;
    }
    if (request.url !== "/v1/chat/completions" || request.method !== "POST") {
      response.writeHead(404).end();
      return;
    }
    if (!(JSON.parse(body) as { stream?: boolean }).stream) {
      diagnostics.push(body);
      const input = JSON.parse(body) as { messages: { content: string }[] };
      const { evidence } = JSON.parse(input.messages.at(-1)!.content) as { evidence: { id: string; code: string }[] };
      const findings = evidence.filter(item => usageSignalCodes.includes(item.code)).map(({ id }) => ({
        id, analysis: "The request ledger shows a high completed request count.", check: "Check for repeated work in the recorded phase.",
      }));
      response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
        choices: [{ message: { content: JSON.stringify(findings.length ? { outcome: "findings", findings } : { outcome: "no_issue" }) } }],
        usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
      }));
      return;
    }
    const readCount = owner === "auto_commit" ? 4 : 1;
    const sequence = ((modelInputs.push(body) - 1) % (readCount + 2)) + 1;
    const tool = sequence <= readCount ? { name: "aicr_get_review_context", arguments: "{}" }
      : sequence === readCount + 1 ? { name: "aicr_publish_summary", arguments: '{"markdown":"Reviewed the fixed input."}' } : undefined;
    const send = (delta: object, finish: string | null, usage?: object) => response.write(`data: ${JSON.stringify({
      id: "im-review-fixture", model: "fixture", object: "chat.completion.chunk",
      choices: usage ? [] : [{ index: 0, delta, finish_reason: finish }], ...(usage ? { usage } : {}),
    })}\n\n`);
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    send(tool ? { role: "assistant", tool_calls: [{ index: 0, id: `tool-${sequence}`, type: "function", function: tool }] }
      : { role: "assistant", content: "Reviewed the fixed input." }, null);
    send({}, tool ? "tool_calls" : "stop");
    send({}, null, { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 });
    response.end("data: [DONE]\n\n");
  });
  let app: Awaited<ReturnType<typeof bootstrapServerApp>> | undefined;
  try {
    const webhook = owner === "review_run";
    vi.stubEnv("AICR_REQUIRE_AGENT_V2", "1");
    let repo = svnRepo;
    let revision = "2";
    let base = "1";
    const secret = "synthetic-dag-fixture-signing-key";
    const remotes = join(dir, "remotes");
    if (webhook) {
      const local = join(dir, "git");
      await mkdir(local);
      await mkdir(join(remotes, "fixture"), { recursive: true });
      const git = (...args: string[]) => execFileSync("git", args, { cwd: local, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
      git("init", "-b", "main");
      git("config", "user.name", "Fixture");
      git("config", "user.email", "fixture@example.invalid");
      await writeFile(join(local, "file.txt"), "another revision\n");
      git("add", "file.txt");
      git("commit", "-m", "base");
      git("checkout", "-b", "feature");
      await writeFile(join(local, "file.txt"), "private fixture marker\n");
      git("commit", "-am", "head");
      base = git("rev-parse", "HEAD~1");
      revision = git("rev-parse", "HEAD");
      git("clone", "--bare", local, join(remotes, "fixture", "repo.git"));
      repo = "fixture/repo";
      vi.stubEnv("AICR_V2_FIXTURE_GIT_SECRET", secret);
    } else {
      execFileSync(svnadmin, ["create", repository]);
      const seed = join(dir, "seed.txt");
      for (const [index, content] of ["another revision", "private fixture marker"].entries()) {
        await writeFile(seed, content + "\n");
        execFileSync(svn!, ["import", "-q", "-m", "fixture", seed, `${repo}/revision-${index + 1}.txt`]);
      }
    }
    await new Promise<void>(done => loopback.listen(0, "127.0.0.1", done));
    const address = loopback.address();
    if (!address || typeof address === "string") throw new Error("Expected a loopback listener.");
    const url = `http://127.0.0.1:${address.port}`;
    vi.stubEnv("AICR_IM_V2_FIXTURE_WEBHOOK", url + "/report");
    vi.stubEnv("AICR_V2_FIXTURE_ADMIN_USERNAME", "fixture-admin");
    vi.stubEnv("AICR_V2_FIXTURE_ADMIN_PASSWORD", "fixture-password");
    const namespace = "im-v2-fixture";
    const actor = { type: "wecom_userid" as const, id: "fixture-user" };
    const connection = { kind: "wecom_aibot" as const, corp_id: "fixture-corp", aibot_id: "fixture-bot" };
    const document = {
      config_sources: { database: { enabled: true, namespace } },
      admin: { username_env: "AICR_V2_FIXTURE_ADMIN_USERNAME", password_env: "AICR_V2_FIXTURE_ADMIN_PASSWORD" },
      storage: { database: { kind: "sqlite", sqlite: { path: join(dir, "review.sqlite") } } },
      ...(owner === "auto_commit" ? { queue: { kind: "sqlite", sqlite: { path: join(dir, "queue.sqlite") } } } : {}),
      triggers: [webhook ? { name: "fixture", kind: "gitea", base_url: remotes.replace(/\\/gu, "/"),
        webhook_secret_env: "AICR_V2_FIXTURE_GIT_SECRET" } : { name: "fixture", kind: "svn", repository_url: repo }],
      ...(owner === "im_command" ? { im: { connections: { bot: connection }, command_bindings: { reviews: {
        enabled: true, connection: "bot", conversations: [{ kind: "bot_direct" }],
        actors: [actor], commands: ["review"],
        repositories: { fixture: { workspace: "fixture", source_trigger: "fixture", repo_ref: repo } },
      } } } } : {}),
      workspaces: { instances: { fixture: { source_repo: { trigger: "fixture", repo } } } },
      review: { auto_commit: { delay_seconds: 0 }, routing: { orchestration: { enabled: true, mode: "execute",
        stages: { planner: { model_chain: "fixture" } }, execution_tiers: [{ min_score: 0, model_chain: "fixture" }],
      } } },
      agent: { default: "builtin", sandbox: { kind: "native" },
        improvement_loop: { model_chain: "fixture", knowledge_dir: "improvement" } },
      outputs: { channels: [{ name: "report", kind: "wecom_bot", webhook_url_env: "AICR_IM_V2_FIXTURE_WEBHOOK", mention_author: false,
        no_problems: { action: "publish" } }], routes: { default: { summary: ["report"] } } },
      llm: { providers: [{ id: "loopback", kind: "openai_compatible", base_url: url + "/v1" }],
        default_model_chain: "fixture", model_chain: { fixture: [{ provider: "loopback", model: "fixture", role: "heavy" }] },
        model_catalog: { enabled: true, offline: true, cache: { backend: "memory" },
          overrides: { "loopback/fixture": { context_window: 16000, max_output_tokens: 1024,
            cost_input_per_mtok: 1, cost_output_per_mtok: 1, supports_tool_call: true } } },
      },
    } as const;
    const config = appConfigSchema.parse(document);
    app = await bootstrapServerApp({ config, baseDir: dir, baseSystemPrompt: "Review the fixed source.\n{{TASK_CONTEXT}}",
      configDocument: { document, digest: contentHashOf(document) } });
    const database = app.store!;
    const queue = createAgentOrchestrationStore(database, namespace);
    const ledger = createReviewModelRequestStore(database, namespace);
    let requestId: string | undefined;
    if (owner === "im_command") {
      const generation = await app.runtimeConfig!.admission();
      const admitted = await admitImCommand(database, { config: generation.config, namespace,
        connectionName: "bot", connectionIdentity: storedConnectionIdentity(connection, namespace),
        deliveryKey: "fixture-delivery", payloadDigest: "fixture-digest", actor, conversation: { kind: "bot_direct" },
        command: { kind: "review", repoAlias: "fixture", revision }, now: new Date(),
        configSnapshotId: generation.snapshotId!, configFileDigest: generation.fileDigest!,
      });
      if (admitted.kind !== "accepted") throw new Error(`IM admission returned ${admitted.kind}`);
      requestId = admitted.requestId;
    } else if (owner === "auto_commit") {
      const response = await createServerApp(app).request("/triggers/svn", { method: "POST",
        headers: { "Content-Type": "application/json" }, body: JSON.stringify({ revision: "2", author: "fixture" }) });
      expect(response.status).toBe(202);
      expect(await response.json()).toMatchObject({ accepted: true });
    } else {
      const payload = JSON.stringify({ action: "opened", repository: { full_name: repo },
        sender: { login: "fixture-user" }, pull_request: { number: 1,
          html_url: "http://localhost/fixture/repo/pulls/1", title: "Fixture",
          base: { ref: "main", sha: base }, head: { ref: "feature", sha: revision } } });
      const response = await createServerApp({ ...app, asyncTriggers: true }).request("/webhooks/gitea", {
        method: "POST", headers: { "Content-Type": "application/json", "x-gitea-event": "pull_request",
          "x-gitea-signature": createHmac("sha256", secret).update(payload).digest("hex") }, body: payload,
      });
      expect(response.status).toBe(202);
      const saved = await response.json() as { processing: { runId: string } };
      requestId = saved.processing.runId;
    }
    await vi.waitFor(() => expect(deliveries).toHaveLength(1), { timeout: 23_000, interval: 100 });
    const batchRoot = owner === "auto_commit" ? (await queue.listHostedBatches(""))[0] : undefined;
    const key = { workspaceId: "fixture", taskId: requestId ?? batchRoot!.taskId };
    if (owner === "im_command") {
      expect(await findImReviewRequest(database, namespace, key.taskId)).toMatchObject({ state: "publishing", resolvedRevision: revision });
    } else if (batchRoot) {
      expect(await app.autoCommitStore!.readBatch(batchRoot!.source.requestId)).toMatchObject({
        status: "running", executionCheckpoint: { phase: "publication_pending" }, runId: batchRoot!.source.runId,
      });
    }
    await queue.reconcileHostedReviews();
    await queue.reconcileReviewRuns();
    expect(await queue.read(key)).toMatchObject({ status: "executing", attemptsStarted: 1, hostedReview: { owner },
      source: { revision } });
    expect(await queue.listImprovementJobs()).toEqual([]);
    expect(diagnostics).toHaveLength(0);
    const executing = (await queue.read(key))!;
    const originalRequests = await ledger.readRun(executing);
    expect(originalRequests).toHaveLength(owner === "auto_commit" ? 6 : 3);
    expect(originalRequests.every(row => row.attempt?.nodeId === "review")).toBe(true);
    const seedCompleted = async (phase: ModelRequestPhase, count: number) => {
      const journal = ledger.journal(executing, originalRequests[0]!.attempt);
      for (let turn = 1; turn <= count; turn++) {
        await (await journal.begin(turn, phase, originalRequests[0]!))({ state: "completed", status: 200,
          ...(turn > 1 ? { usage: { totalTokens: 10 } } : {}) });
      }
    };
    // Attach aggregate fixtures while the real review waits for its publication receipt.
    if (owner === "auto_commit") {
      await seedCompleted("compaction", 126);
      await seedCompleted("diff_summary", 17);
      await seedCompleted("follow_up", 61);
      await seedCompleted("session_compaction", 1);
    } else if (owner === "im_command") {
      await seedCompleted("diff_summary", 16);
      await seedCompleted("diff_summary", 16);
      await seedCompleted("primary", 61);
    }
    deliveryHeld.resolve();
    await vi.waitFor(async () => expect(await queue.read(key)).toMatchObject({ status: "succeeded",
      completed: { "1:review": { evidence: { request_state: "succeeded" } } },
      improvementJob: { status: owner === "auto_commit" ? "exported" : "no_issue" },
    }), { timeout: 5000 });
    const root = (await queue.read(key))!;
    const requests = await ledger.readRun(root);
    expect(requests.filter(row => row.phase === "improvement_loop")).toHaveLength(owner === "auto_commit" ? 1 : 0);
    expect(root.diagnosticBuild).toMatch(/^[a-f0-9]{64}$/u);
    expect(root.hostedEvidence).toMatchObject([{ reads: { review_context: {
      calls: owner === "auto_commit" ? 4 : 1, repeatedEvidence: owner === "auto_commit" ? 3 : 0,
    } }, publication: [{ channel: contentHashOf("report"), phase: "summary", confirmed: 1 }] }]);
    expect(originalRequests.every(request => request.receipt?.terminalEvent === "observed")).toBe(true);
    expect(modelInputs.join("\n")).toContain("private fixture marker");
    expect(diagnostics).toHaveLength(owner === "auto_commit" ? 1 : 0);
    if (owner === "auto_commit") {
      expect(modelInputs[3]).not.toContain("review_hint");
      expect(modelInputs[3]).toContain("Identical read.");
      expect(modelInputs[4]).toContain("Recent reads supplied no new evidence");
      expect(diagnostics[0]).not.toMatch(/private fixture marker|fixture-user|fixture-corp/u);
      const diagnosticRequest = JSON.parse(diagnostics[0]!) as { messages: { content: string }[] };
      const diagnosisInput: unknown = JSON.parse(diagnosticRequest.messages.at(-1)!.content);
      expect(diagnosisInput).toMatchObject({ result: "succeeded", requests: 211, completed_requests: 211,
        review_request_usage: {
          diff_summary: { completed: 17, with_token_usage: 16, reported_total_tokens: 160 },
          review_session: { completed: 67 }, session_compaction: { completed: 1, with_token_usage: 0, reported_total_tokens: 0 },
          legacy_compaction: { completed: 126 },
        },
        evidence: [{ code: usageSignalCodes[0], evidence: expect.stringContaining("17 requests") },
          { code: usageSignalCodes[1], evidence: expect.stringContaining("Repeated successful reads: 3 (review_context)") }],
      });
      const folder = join(dir, "improvement", root.improvement!.library, "0000000001");
      const files = await readdir(join(folder, "issues"));
      const cards = await Promise.all(files.map(file => readFile(join(folder, "issues", file), "utf8")));
      expect(cards).toHaveLength(2);
      expect(cards.join("\n").replaceAll("\\_", "_")).toContain(usageSignalCodes[0]);
      expect(cards.join("\n").replaceAll("\\_", "_")).toContain(usageSignalCodes[1]);
    }
    expect(deliveries).toHaveLength(1);
    if (owner === "im_command") {
      const generation = await app.runtimeConfig!.admission();
      const old = await admitImCommand(database, { config: generation.config, namespace,
        connectionName: "bot", connectionIdentity: storedConnectionIdentity(connection, namespace),
        deliveryKey: "saved-publication", payloadDigest: "saved-publication", actor, conversation: { kind: "bot_direct" },
        command: { kind: "review", repoAlias: "fixture", revision }, now: new Date(),
        configSnapshotId: generation.snapshotId!, configFileDigest: generation.fileDigest!,
      });
      if (old.kind !== "accepted") throw new Error(`Saved IM admission returned ${old.kind}`);
      const lease = await claimImReviewRequestById(database, { namespace, requestId: old.requestId,
        owner: "saved-publication", now: new Date(), leaseMs: 30_000 });
      expect(lease).toBeDefined();
      const oldKey = { workspaceId: "fixture", taskId: old.requestId };
      expect(await queue.read(oldKey)).toBeUndefined();
      const checkpoint = { phase: "publication_pending", publication: {
        output: { problems: [], summaries: [{ markdown: "Recovered previously saved review." }] }, receipts: [],
      } };
      expect(await updateImReviewRequest(database, { requestId: old.requestId, fence: lease!.fence, state: "publishing",
        resumePhase: "publication_pending", resolvedRevision: revision, baseRevision: base, checkpointJson: JSON.stringify(checkpoint),
        releaseLease: true, now: new Date() })).toBe(true);
      await vi.waitFor(async () => expect(await findImReviewRequest(database, namespace, old.requestId)).toMatchObject({ state: "succeeded" }),
        { timeout: 14_000 });
      await vi.waitFor(async () => expect(await queue.read(oldKey)).toMatchObject({ status: "succeeded", attemptsStarted: 1 }), { timeout: 5_000 });
      const adopted = (await queue.read(oldKey))!;
      expect(adopted.improvementJob).toBeUndefined();
      expect(await ledger.readRun(adopted)).toEqual([]);
      expect(modelInputs).toHaveLength(3);
      expect(diagnostics).toHaveLength(0);
      expect(deliveries).toHaveLength(2);
      expect(deliveries[1]).toContain("Recovered previously saved review.");
    }
    if (webhook) {
      const observation = app.observability!;
      const session = await createAdminSession({ config: observation.adminAuth, sessions: observation.sessionStore },
        "fixture-admin", "fixture-password");
      const server = createServerApp(app);
      const previous = (await app.runtimeConfig!.admission()).snapshotId;
      const legacyConfig = await server.request("/api/admin/config/changesets", {
        method: "POST", headers: { Authorization: `Bearer ${session!.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ baseRevision: null, operationId: "reject-v1-in-v2-deployment",
          operations: [{ op: "set", path: ["agent", "default"], value: "kilo" }] }),
      });
      expect(legacyConfig.status, await legacyConfig.clone().text()).toBe(400);
      expect(await legacyConfig.json()).toMatchObject({ error: "invalid_request", issues: [{ path: ["agent", "default"] }] });
      expect((await app.runtimeConfig!.admission()).snapshotId).toBe(previous);
      const response = await server.request(`/api/admin/runs/${key.taskId}/rereview`, {
        method: "POST", headers: { Authorization: `Bearer ${session!.token}` },
      });
      expect(response.status).toBe(202);
      const rerun = await response.json() as { runId: string };
      await vi.waitFor(async () => expect(await queue.read({ ...key, taskId: rerun.runId })).toMatchObject({
        status: "succeeded", hostedReview: { owner: "review_run" }, improvementJob: { status: "no_issue" },
      }), { timeout: 10_000 });
      expect(deliveries).toHaveLength(2);
      expect(diagnostics).toHaveLength(0);

      await closeServerApp(app);
      app = undefined;
      const configuration = join(dir, "config.yaml");
      const prompt = join(dir, "review-prompt.md");
      await writeFile(configuration, JSON.stringify(document));
      await writeFile(prompt, "Review the fixed source.\n{{TASK_CONTEXT}}");
      const command = await import("../../cli/src/app.js");
      const stdout: string[] = [];
      const stderr: string[] = [];
      const exit = await command.runCli(["review", "--dry-run", "--config", configuration, "--base-prompt", prompt, "--trigger", "fixture",
        "--source-root", join(dir, "git"), "--workspace", "fixture", "--repo", repo, "--provider", "gitea",
        "--base-sha", base, "--head-sha", revision], {
        cwd: dir,
        stdout: { write: data => { stdout.push(String(data)); return true; } },
        stderr: { write: data => { stderr.push(String(data)); return true; } },
      });
      expect({ exit, stderr: stderr.join("") }).toEqual({ exit: 0, stderr: "" });
      expect(JSON.parse(stdout.join(""))).toMatchObject({
        orchestration_task_id: expect.any(String), improvement_loop: { status: "no_issue" }, reviewRun: { status: "dry_run" },
      });
      expect(deliveries).toHaveLength(2);
      expect(diagnostics).toHaveLength(0);
    }
  } finally {
    deliveryHeld.resolve();
    if (app) await closeServerApp(app);
    vi.unstubAllEnvs();
    if (loopback.listening) {
      loopback.closeAllConnections();
      await new Promise<void>(done => loopback.close(() => done()));
    }
    await rm(dir, { recursive: true, force: true });
  }
}, 45_000);

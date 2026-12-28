import { execFileSync, fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join, resolve } from "node:path";

import { describe, expect, it, onTestFinished, vi } from "vitest";

import { hashApiToken } from "@aicr/plugin-auth-local";
import { digestStructured, ErrorCode, type AfterHookEvent } from "@aicr/plugin-sdk";
import { createTestCall, createTestScope, FakeClock } from "@aicr/plugin-sdk/testing";
import type { DeliveryRecord, ReviewRunRecord } from "@aicr/review";
import { parsePluginPlatformConfig } from "@aicr/runtime";

import { listenHttp } from "../src/bootstrap/listen-http.js";
import { HOOK_ATTEMPTS, type ReviewHookAttempt } from "../src/bootstrap/result-delivery-hooks.js";
import { createPluginPlatformServer, type PluginPlatformServerHandle, type PluginPlatformServerOptions } from "../src/index.js";

import { deployPolicy, operations, policyId } from "./fixtures/deploy-delivery-policy.js";

const root = resolve("build/tmp/hooks-e2e");
const summary = "PRIVATE_REPORT_MARKER";
const remoteRef = "PRIVATE_REMOTE_REFERENCE";

function gitFixture(dir: string) {
  const cwd = join(dir, "repo");
  mkdirSync(cwd);
  const git = (...args: string[]) => execFileSync("git", ["-c", "core.autocrlf=false", "-c", "user.name=AICR",
    "-c", "user.email=test@example.invalid", ...args], { cwd, encoding: "utf8", windowsHide: true }).trim();
  git("init", "-b", "main");
  const commit = (value: string) => {
    writeFileSync(join(cwd, "main.ts"), "export const PRIVATE_SOURCE_MARKER = " + value + ";\n");
    git("add", "main.ts");
    git("commit", "-m", value);
    return git("rev-parse", "HEAD");
  };
  return { base: commit("1"), head: commit("2") };
}



interface Trace {
  hook: string;
  workspaceId: string;
  generation: string;
  operationId: string;
  attemptId: string;
  hasWriteAccess: boolean;
  event: Partial<AfterHookEvent> & { runId?: string; destination?: string; maxBodyBytes?: number };
}

async function attempts(platform: PluginPlatformServerHandle, workspaceId: string, runId: string) {
  const call = createTestCall({ scope: createTestScope({ workspaceId, workspaceUid: workspaceId }) });
  const rows = await platform.storage.stateStore.scan<ReviewHookAttempt>({ collection: HOOK_ATTEMPTS, prefix: runId + ":" }, call);
  return rows.items.map(({ value }) => value);
}

async function completedPairs(platform: PluginPlatformServerHandle, workspaceId: string, runId: string, count: number) {
  // Observers can finish after the API has returned the business receipt.
  await expect.poll(async () => (await attempts(platform, workspaceId, runId))
    .filter(({ steps }) => steps.some(({ phase }) => phase === "after")).length, { timeout: 5000 }).toBe(count);
  const records = await attempts(platform, workspaceId, runId);
  expect(records).toHaveLength(count);
  return records;
}

function checkPairs(trace: Trace[], records: ReviewHookAttempt[], workspaceId: string, runId: string) {
  expect(trace).toHaveLength(records.length * 2);
  expect(new Set(records.map(({ attemptId }) => attemptId)).size).toBe(records.length);
  for (const record of records) {
    const { operation, operationId, attemptId, outcome, inputDigest, generation } = record;
    const previous = operations[operations.indexOf(operation) - 1];
    const parent = records.find((item) => item.operation === previous &&
      (item.operation.startsWith("result.") || item.destination === record.destination));
    expect(record.parentId).toBe(parent?.operationId);
    expect(record.state).toBe("settled");
    expect(record.steps).toMatchObject([{ phase: "before", instanceId: "policy", version: "1.0.0" },
      { phase: "after", instanceId: "policy", decision: operation === "delivery.send" ? "failed" : "ok" }]);
    expect(record.afterErrors).toHaveLength(operation === "delivery.send" ? 1 : 0);
    const common = { workspaceId, operationId, attemptId, generation, hasWriteAccess: false };
    expect(trace.filter((entry) => entry.attemptId === attemptId)).toMatchObject([
      { ...common, hook: operation + ".before", event: { runId, reportId: "rpt-" + runId, findingCount: 0, digest: inputDigest } },
      { ...common, hook: operation + ".after", event: { operationId, attemptId, inputDigest, outcome } },
    ]);
  }
  const serialized = JSON.stringify([trace, records]);
  for (const secret of [summary, remoteRef, "PRIVATE_SOURCE_MARKER", "127.0.0.1"]) expect(serialized).not.toContain(secret);
}

async function fixture(backend: string, targets: Record<string, string[]>) {
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, "run-"));
  const token = randomUUID();
  const clock = new FakeClock();
  const writes: { path: string; id: string; key: string; body: unknown }[] = [];
  const queries: string[] = [];
  const platforms: PluginPlatformServerHandle[] = [];
  const receiver = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const path = req.url!;
    res.setHeader("content-type", "application/json");
    if (req.method === "POST" && path.startsWith("/deliver/")) {
      writes.push({ path, id: String(req.headers["x-aicr-intent-id"]), key: String(req.headers["idempotency-key"]),
        body: JSON.parse(Buffer.concat(chunks).toString()) });
      if (path === "/deliver/interrupted") return; // The sender dies before receiving a response.
      if (path === "/deliver/async" || path === "/deliver/no-query") res.statusCode = 202;
      if (path === "/deliver/refused") res.statusCode = 403;
      res.end(JSON.stringify({ id: remoteRef }));
    } else if (req.method === "GET" && path.startsWith("/status/")) {
      queries.push(path);
      res.end(JSON.stringify({ state: "confirmed", remoteRef }));
    } else {
      res.end(JSON.stringify({ id: randomUUID(), choices: [{ finish_reason: "stop", message: { content: summary } }],
        usage: { prompt_tokens: 30, completion_tokens: 5, total_tokens: 35 } }));
    }
  });
  onTestFinished(async () => {
    for (const platform of platforms) await platform.stop();
    await new Promise<void>((done) => receiver.close(() => done()));
    rmSync(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
  });
  const endpoint = "http://127.0.0.1:" + await listenHttp(receiver);
  const targetRef = gitFixture(dir);
  const workspaces = Object.keys(targets);
  deployPolicy(dir, workspaces.filter((workspace) => workspace !== "plain"));
  const config = parsePluginPlatformConfig(JSON.stringify({ plugin_platform: {
    schema_version: "1.0.0", defaults: {},
    storage: backend === "postgres" ? { backend, connection_env: "AICR_PG_TEST_URL" } : { backend },
    workspaces: Object.fromEntries(Object.entries(targets).map(([workspace, channels]) => [workspace, {
      git_repositories: { repo: "./repo" },
      ...(workspace === "plain" ? {} : { plugin_instances: { policy: { plugin_id: policyId, version: "1.0.0" } } }),
      outputs: { channels: channels.map((id) => ({
        id, plugin_id: "@aicr/plugin-output-http", endpoint: endpoint + "/deliver/" + id, allow_private_network: true,
        reconcile_enabled: true, status_endpoint: endpoint + "/status/{{intentId}}",
      })) },
    }])),
  } }));
  const options: PluginPlatformServerOptions = {
    dataDir: join(dir, "data"), configPath: join(dir, "platform.json"), platformConfig: config,
    postgresNamespace: "hooks-" + randomUUID(), modelEndpoint: { baseUrl: endpoint, apiKey: "fixture" },
    auth: { users: [], apiTokens: [{ tokenId: "hooks", tokenSha256: hashApiToken(token), audience: "machine-api",
      workspaces, scopes: ["review:create", "review:read"] }] },
  };
  const headers = (workspace: string) => ({
    authorization: "Bearer " + token, "content-type": "application/json", "x-aicr-workspace": workspace,
  });
  return {
    clock, writes, queries, options,
    async start(platformConfig = config) {
      const platform = await createPluginPlatformServer({ ...options, platformConfig, now: () => clock.now() });
      platforms.push(platform);
      return platform;
    },
    trace(): Trace[] {
      return readFileSync(join(dir, "events.ndjson"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
    },
    async submit(url: string, workspace: string) {
      const response = await fetch(url + "/api/reviews", { method: "POST", headers: headers(workspace), body: JSON.stringify({
        intent: { sourceInstanceId: "test", sourceEventId: randomUUID(), repositoryId: "repo", targetKind: "commit",
          targetId: targetRef.head, action: "review" }, targetRef,
      }) });
      expect(response.status).toBe(202);
      return (await response.json() as { runId: string }).runId;
    },
    async details(platform: PluginPlatformServerHandle, workspace: string, runId: string) {
      const response = await fetch(platform.url + "/api/reviews/" + runId, { headers: headers(workspace) });
      expect(response.status).toBe(200);
      return await response.json() as { run: ReviewRunRecord; deliveries: DeliveryRecord[] };
    },
  };
}

for (const backend of ["sqlite", "postgres"]) {
  describe.skipIf(backend === "postgres" && !process.env["AICR_PG_TEST_URL"])("formal review and delivery hooks on " + backend, () => {
    it("delivers the committed report once with and without a workspace subscription", async () => {
      const f = await fixture(backend, { plain: ["ok"], team: ["ok"] });
      const platform = await f.start();
      const release = platform.pluginHost.releaseRunPin.bind(platform.pluginHost);
      let disposalFailures = 0;
      vi.spyOn(platform.pluginHost, "releaseRunPin").mockImplementation(async (key) => {
        await release(key);
        if (/^run-[a-f0-9-]+:[a-f0-9-]+$/u.test(key)) {
          disposalFailures++;
          throw new Error("draining plugin failed to dispose");
        }
      });
      for (const workspace of ["plain", "team"]) {
        const runId = await f.submit(platform.url, workspace);
        await expect.poll(() => f.details(platform, workspace, runId), { timeout: 15_000 }).toMatchObject({
          run: { status: "completed" }, deliveries: [{ attempts: 1, state: "confirmed", receipt: { remoteRef } }],
        });
        const { run, deliveries } = await f.details(platform, workspace, runId);
        const intent = deliveries[0]!.intent!;
        expect(f.writes.at(-1)).toEqual({ path: "/deliver/ok", body: run.report, id: intent.id, key: intent.idempotencyKey });
        const count = workspace === "plain" ? 0 : 4;
        const records = await completedPairs(platform, workspace, runId, count);
        checkPairs(f.trace(), records, workspace, runId);
        expect(f.writes).toHaveLength(workspace === "plain" ? 1 : 2);
      }
      await expect.poll(() => disposalFailures).toBe(4);
    }, 40_000);

    it("stops a rejected validation or commit before publication", async () => {
      const f = await fixture(backend, { validate: ["ok"], commit: ["ok"] });
      const platform = await f.start();
      for (const workspace of ["validate", "commit"]) {
        const start = f.trace().length;
        const runId = await f.submit(platform.url, workspace);
        await expect.poll(() => f.details(platform, workspace, runId), { timeout: 15_000 }).toMatchObject({
          run: { status: "failed" }, deliveries: [],
        });
        expect((await f.details(platform, workspace, runId)).run.report).toBeUndefined();
        const records = await completedPairs(platform, workspace, runId, workspace === "validate" ? 1 : 2);
        expect(records.find(({ operation }) => operation === "result." + workspace)?.outcome)
          .toMatchObject({ state: "denied", error: { code: ErrorCode.HookDenied } });
        checkPairs(f.trace().slice(start), records, workspace, runId);
      }
      expect(f.writes).toHaveLength(0);
    }, 40_000);

    it("enforces a smaller body budget and a send veto per target, retaining the sibling receipts despite observer failures", async () => {
      const f = await fixture(backend, { team: ["ok", "blocked", "budget", "refused"] });
      const platform = await f.start();
      const runId = await f.submit(platform.url, "team");
      const read = () => f.details(platform, "team", runId);
      await expect.poll(async () => (await read()).deliveries.map(({ state }) => state).sort(), { timeout: 15_000 })
        .toEqual(["confirmed", "rejected", "rejected", "rejected"]);
      const { run, deliveries } = await read();
      expect(run.report?.summary).toContain(summary);
      const target = (id: string) => deliveries.find(({ target }) => target.destination === id);
      expect(target("ok")).toMatchObject({ attempts: 1, receipt: { state: "confirmed", remoteRef } });
      expect(target("refused")).toMatchObject({ attempts: 1, receipt: { state: "rejected", reasonCode: "http_403" } });
      expect(target("blocked")).toMatchObject({ attempts: 0, reasonCode: "errors.fixture_policy_denied" });
      expect(target("budget")).toMatchObject({ attempts: 0, reasonCode: "errors.output_budget_exceeded" });
      expect(f.writes.map(({ path }) => path).sort()).toEqual(["/deliver/ok", "/deliver/refused"]);
      expect(f.writes.map(({ body }) => body)).toEqual([run.report, run.report]);
      const records = await completedPairs(platform, "team", runId, 9);
      checkPairs(f.trace(), records, "team", runId);
      const sends = records.filter(({ operation }) => operation === "delivery.send");
      expect(sends).toHaveLength(3);
      expect(sends.find(({ destination }) => destination === "blocked")?.outcome?.state).toBe("denied");
      expect(sends.find(({ destination }) => destination === "refused")?.outcome).toMatchObject({
        state: "ok", value: { receiptState: "rejected" },
      });
      expect(sends.find(({ destination }) => destination === "ok")?.outcome).toMatchObject({
        state: "ok", value: { receiptState: "confirmed" },
      });
      const budget = f.trace().find(({ event }) => event.destination === "budget");
      expect(budget?.event.maxBodyBytes).toBeGreaterThan(32);
      expect(records.find(({ attemptId }) => attemptId === budget?.attemptId)?.steps).toContainEqual(
        expect.objectContaining({ phase: "before", decision: "patch", changes: { maxBodyBytes: 32 } }));
    }, 25_000);

    it("reopens a 202 receipt after restart, queries the original intent and never resends", async () => {
      const f = await fixture(backend, { team: ["async"] });
      const first = await f.start();
      const runId = await f.submit(first.url, "team");
      await expect.poll(() => f.details(first, "team", runId), { timeout: 15_000 }).toMatchObject({
        run: { status: "completed" }, deliveries: [{ attempts: 1, state: "unknown", receipt: { state: "unknown" } }],
      });
      await first.stop();
      expect(f.trace()).toHaveLength(8);
      // Removing a required subscription on restart must not turn an existing intent into an unguarded query.
      const withoutPolicy = structuredClone(f.options.platformConfig!);
      delete withoutPolicy.plugin_platform.workspaces["team"]!.plugin_instances;
      const missing = await f.start(withoutPolicy);
      const [pending] = (await f.details(missing, "team", runId)).deliveries;
      await expect(missing.pipeline.reconcileDelivery(pending!.deliveryId, "team")).rejects.toMatchObject({
        code: ErrorCode.Denied, messageKey: "errors.review_hook_generation_unavailable",
      });
      f.clock.advance(1000);
      const call = createTestCall({ scope: createTestScope({ workspaceUid: "team", workspaceId: "team" }) });
      const parked = async () => (await missing.storage.queue.inspect!({
        workspaceUid: "team", status: "dead", query: runId,
      }, call)).items.find(({ topic }) => topic === "review.deliver");
      await expect.poll(parked, { timeout: 10_000 }).toMatchObject({
        lastReason: "errors.review_hook_generation_unavailable", attempts: 2,
      });
      const jobId = (await parked())!.jobId;
      await missing.stop();
      expect(f.queries).toEqual([]);
      const next = await f.start();
      await next.storage.queue.retryDeadJob!({ jobId, workspaceUid: "team" }, call);
      f.clock.advance(1000);
      await expect.poll(() => f.details(next, "team", runId), { timeout: 10_000 }).toMatchObject({
        deliveries: [{ attempts: 1, state: "confirmed", receipt: { remoteRef } }],
      });
      const { deliveries } = await f.details(next, "team", runId);
      await next.pipeline.dispatchDelivery(deliveries[0]!.deliveryId, "team");
      expect(f.writes).toHaveLength(1);
      expect(f.queries).toEqual(["/status/" + f.writes[0]!.id]);
      const records = await completedPairs(next, "team", runId, 5);
      checkPairs(f.trace(), records, "team", runId);
      const trace = f.trace();
      expect(trace.filter(({ hook }) => hook.endsWith(".before")).map(({ hook }) => hook)).toEqual(operations.map((op) => op + ".before"));
      const intentRef = digestStructured(f.writes[0]!.id);
      for (const op of ["delivery.send", "delivery.reconcile"]) {
        expect(trace.find(({ hook }) => hook === op + ".before")?.event).toMatchObject({ intentRef });
        expect(records.find(({ operation }) => operation === op)?.outcome).toMatchObject({
          state: "ok", value: { receiptState: op === "delivery.send" ? "unknown" : "confirmed" },
        });
      }
    }, 35_000);

    it("retains an uncertain write when querying is denied", async () => {
      const f = await fixture(backend, { team: ["no-query"] });
      const platform = await f.start();
      const runId = await f.submit(platform.url, "team");
      await expect.poll(() => f.details(platform, "team", runId), { timeout: 15_000 }).toMatchObject({
        deliveries: [{ state: "unknown", receipt: { state: "unknown" } }],
      });
      for (const expected of [1, 2]) {
        await expect.poll(async () => {
          f.clock.advance(250);
          return (await attempts(platform, "team", runId)).filter((record) =>
            record.operation === "delivery.reconcile" && record.outcome?.state === "denied").length;
        }, { timeout: 8000 }).toBe(expected);
      }
      const records = await completedPairs(platform, "team", runId, 6);
      const checks = records.filter(({ operation }) => operation === "delivery.reconcile");
      expect(checks[0]!.operationId).toBe(checks[1]!.operationId);
      checkPairs(f.trace(), records, "team", runId);
      expect((await f.details(platform, "team", runId)).deliveries).toMatchObject([{ attempts: 1, state: "unknown" }]);
      expect(f.writes).toHaveLength(1);
      expect(f.queries).toEqual([]);
    }, 25_000);

    it("recovers interrupted commit, frozen intent and lost response across process exits", async () => {
      const f = await fixture(backend, { team: ["interrupted"] });
      let runId = "";
      for (const crashAt of ["result.commit.before", "result.commit.after", "delivery.prepare.after", "write"]) {
        const worker = fork(new URL("./fixtures/result-delivery-hooks-replica.mjs", import.meta.url), [], {
          execArgv: [], timeout: 25_000, windowsHide: true,
        });
        const exited = once(worker, "exit");
        try {
          const ready = once(worker, "message");
          worker.send({ options: f.options, at: f.clock.now(), crashAt });
          if (!runId) {
            const [url] = await Promise.race([ready, exited.then(() => { throw new Error("Replica exited before listening"); })]);
            runId = await f.submit(url, "team");
          }
          if (crashAt === "write") {
            await expect.poll(() => f.writes.length, { timeout: 12_000 }).toBe(1);
            worker.kill("SIGKILL");
          } else {
            expect((await exited)[0], crashAt).toBe(42);
            expect(f.writes).toHaveLength(0);
          }
        } finally {
          if (worker.exitCode === null && !worker.signalCode) worker.kill("SIGKILL");
          await exited;
        }
        if (crashAt !== "write") f.clock.advance(61_000);
      }
      const replacement = await f.start();
      if (backend === "postgres") await f.start();
      f.clock.advance(61_000); // Both PostgreSQL replicas are live when the last lease expires.
      await expect.poll(() => f.details(replacement, "team", runId), { timeout: 15_000 }).toMatchObject({
        run: { status: "completed" }, deliveries: [{ attempts: 1, state: "confirmed", receipt: { remoteRef } }],
      });
      expect(f.writes).toHaveLength(1);
      expect(f.queries).toEqual(["/status/" + f.writes[0]!.id]);
      const records = await attempts(replacement, "team", runId);
      expect(records.filter(({ state }) => state === "interrupted")
        .map(({ operation, outcome }) => [operation, outcome?.state]).sort())
        .toEqual([["delivery.send", "unknown"], ["result.commit", "cancelled"]]);
      expect(records.filter(({ state }) => state === "started")).toEqual([]);
      for (const op of ["delivery.prepare", "delivery.send", "delivery.reconcile"]) {
        expect(records.filter(({ operation }) => operation === op)).toHaveLength(1);
      }
      const commits = records.filter(({ operation }) => operation === "result.commit");
      expect(commits).toHaveLength(2);
      expect(commits[0]!.operationId).toBe(commits[1]!.operationId);
      expect(commits[0]!.attemptId).not.toBe(commits[1]!.attemptId);
    }, 90_000);
  });
}

import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { hashApiToken } from "@aicr/plugin-auth-local";
import { createSdkError, ErrorCode, type WorkspaceId, type WorkspaceUid } from "@aicr/plugin-sdk";
import { createTestCall, createTestScope } from "@aicr/plugin-sdk/testing";
import { createSqliteStorageBundle } from "@aicr/plugin-storage-sqlite";
import { assignEvaluation, BackgroundBudgetLedger, ModelCapacityLedger, resolveBackgroundBudgetPolicy, parsePluginPlatformConfig, prepareModelRequest, resolveWorkspacePlatformConfig, SubscriptionPools, type DailyBudgetRecord } from "@aicr/runtime";

import { aggregateModelCalls, configureModelObservations, type ModelObservation } from "../src/bootstrap/model-observations.js";
import { configureModelBindings } from "../src/bootstrap/model-bindings.js";
import { createBudgetedBackgroundModel } from "../src/workers/budgeted-model.js";
import { adjudicateRouting, allocate, assignmentsInWindow, progress, summarizeAssignments, type EvaluationSample } from "../src/workers/chain-evaluation.js";
import { createPluginPlatformServer } from "../src/index.js";

function temp() {
  const dir = resolve("build/tmp");
  mkdirSync(dir, { recursive: true });
  return mkdtempSync(join(dir, "v12-chains-"));
}

const aliases = ["first", "second", "third", "fourth"];
function fixture(endpoint: string, repo = ".") {
  const model_bindings = Object.fromEntries([...aliases, "classify", "check"].map((alias, index) => [alias, {
    provider: "openai_compatible", model: "wire-" + alias, endpoint,
    workspaces: ["one", "two"], input_per_mtok_micros: 10, output_per_mtok_micros: 30,
    context_window_tokens: 131072, max_output_tokens: 32000,
    supported_reasoning_efforts: ["mode-" + index, "other"],
  }]));
  return parsePluginPlatformConfig(JSON.stringify({ plugin_platform: {
    schema_version: "1.0.0", host: { model_bindings },
    defaults: {
      language: "zh-CN",
      loop_guard: { max_logical_decision_attempts: 4 },
      model_chain: { rate_limit_pools: { first: "a", second: "b", third: "a", fourth: "b" } },
      model_chains: {
        main: { primary: { binding: "first", reasoning_effort: "mode-0" },
          fallbacks: [{ binding: "second", reasoning_effort: "mode-1", max_output_tokens: 6000 },
            { binding: "third", reasoning_effort: "mode-2" }, { binding: "fourth", reasoning_effort: "mode-3" }],
          retry: { max_attempts: 4 } },
        route: ["classify"],
        spec: [{ binding: "check", reasoning_effort: "other" }],
      },
      review_routing: { enabled: true, chain: "route", tier_chains: { simple: "main", medium: "main", high: "spec" } },
      specialists: { enabled_roles: ["configuration"], chain_models: { default: "spec" } },
    }, workspaces: { one: { git_repositories: { repo } }, two: { model_chains: { spec: ["second"] } } },
  } }));
}

describe("v1.2 binding and dispatch", () => {
  it("resolves inheritance, dynamic output, budget and independent efforts without injecting provider options", () => {
    const input = fixture("https://endpoint.invalid");
    const one = resolveWorkspacePlatformConfig(input, "one");
    const two = resolveWorkspacePlatformConfig(input, "two");
    expect(one.resolvedChains.spec?.candidates).toEqual([{ binding: "check", reasoning_effort: "other" }]);
    expect(two.resolvedChains.spec?.candidates).toEqual([{ binding: "second" }]);
    expect(two.resolvedChains.main?.maxAttempts).toBe(4);
    expect(two.resolvedChains.spec?.maxAttempts).toBe(3);
    const request = { purpose: "review", modelRef: "main", messages: [{ role: "user" as const, content: "a" }],
      limits: { currency: "USD" }, providerOptions: { reasoning_effort: "wrong" } };
    const limits = { maxOutputTokens: 64000, inputPerMTokMicros: 0, outputPerMTokMicros: 1_000_000 };
    expect(prepareModelRequest(request, { binding: "first" }, one.context, limits).limits.maxTokens).toBeGreaterThan(4096);
    expect(prepareModelRequest(request, { binding: "check" }, one.context, limits).providerOptions).toBeUndefined();
    expect(prepareModelRequest(request, { binding: "third" }, one.context, limits, 210).limits.maxTokens).toBe(210);
    expect(() => prepareModelRequest(request, { binding: "first" }, one.context, { ...limits, contextWindow: 32 })).toThrow(/context/);
    expect(() => prepareModelRequest(request, { binding: "first" }, one.context, limits, 0)).toThrow(/budget/);
    const weights = [{ weight: 0 }, { weight: 80 }, { weight: 20 }];
    const sample = Array.from({ length: 10000 }, (_, i) => assignEvaluation(weights, String(i)));
    expect(sample).not.toContain(weights[0]);
    expect(sample.filter((item) => item === weights[1]).length).toBeGreaterThan(7700);
    expect(sample.filter((item) => item === weights[2]).length).toBeGreaterThan(1700);
  });

  it("rejects recursion, unauthorized aliases, ambiguous names, unsupported effort and pool remapping", () => {
    for (const [name, members, reason] of [
      ["main", ["main"], /recursive/], ["spec", ["absent"], /denied/], ["first", ["second"], /ambiguous/],
      ["main", [{ binding: "second", reasoning_effort: "mode-0" }], /reasoning_effort/],
    ] as const) {
      const config = fixture("https://endpoint.invalid");
      config.plugin_platform.defaults.model_chains![name] = [...members];
      expect(() => resolveWorkspacePlatformConfig(config, "one")).toThrow(reason);
    }
    const config = fixture("https://endpoint.invalid");
    config.plugin_platform.workspaces.one!.model_chain = { rate_limit_pools: { first: "private" } };
    expect(() => resolveWorkspacePlatformConfig(config, "one")).toThrow(/shared_pool_override/);
    config.plugin_platform.host.model_bindings!.second!.workspaces = ["two"];
    expect(() => resolveWorkspacePlatformConfig(config, "one")).toThrow(/denied/);
  });

  it("rechecks every legacy maintenance binding field when the host only adds capability metadata", () => {
    const original = fixture("http://127.0.0.1:1234");
    for (const model of Object.values(original.plugin_platform.host.model_bindings!)) {
      delete model.supported_reasoning_efforts;
      delete model.context_window_tokens;
      delete model.max_output_tokens;
    }
    const pinned = configureModelBindings(original).pin("one", ["first"]);
    const current = fixture("http://127.0.0.1:1234");
    const verify = (legacy = true) => configureModelBindings(current).assertRevision("one", pinned, legacy);
    expect(() => verify(false)).toThrow("review_model_bindings_changed");
    expect(() => verify()).not.toThrow();
    const target = current.plugin_platform.host.model_bindings!.first!;
    target.endpoint = "http://127.0.0.1:9999";
    expect(() => verify()).toThrow("review_model_bindings_changed");
    target.endpoint = "http://127.0.0.1:1234";
    target.workspaces = ["two"];
    expect(() => verify()).toThrow("review_model_bindings_changed");
  });

  it("attributes independent charges, merged p95, single winners and joint results across workspaces", () => {
    const row = (workspaceUid: string, id: string, model: string, success: boolean, depth: number, latency: number): ModelObservation => ({
      physicalCallId: randomUUID(), logicalCallId: id, requestedChain: "fast", sampleId: id, role: "main", dimension: "main",
      executedBinding: model + "-alias", executedProvider: "service", executedModel: model, reasoningEffort: "custom",
      modelSource: "gateway", workspaceUid, startedAt: 1, latencyMs: latency, maxOutputTokens: 9000, fallbackDepth: depth,
      truncated: false, continuation: false, success, ...(!success ? { status: 429 } : {}),
    });
    const result = aggregateModelCalls([
      row("one", "one", "a", false, 0, 100), row("one", "one", "b", true, 1, 40),
      row("two", "one", "a", true, 0, 1), row("two", "mixed", "a", true, 0, 2), row("two", "mixed", "b", true, 1, 30),
    ]);
    expect(result.models[0]).toMatchObject({ model: "a", calls: 3, failures: 1, p50Ms: 2, p95Ms: 100,
      costMicros: null, fallbackRate: 2 / 3, pendingCostCalls: 2 });
    expect(result.quality.map(({ model, samples, comparable }) => [model, samples, comparable])).toEqual([
      ["b", 1, 0], ["a", 1, 0], ["mixed_fallback", 1, 0],
    ]);
  });

  it("reports the original abort reason and keeps uncertain model costs pending", async () => {
    const dir = temp();
    const db = createSqliteStorageBundle({ dbPath: join(dir, "failures.sqlite") });
    const observations = configureModelObservations({ store: db.stateStore, now: Date.now });
    const call = createTestCall({ scope: createTestScope({ workspaceId: "one" as WorkspaceId, workspaceUid: "one" as WorkspaceUid }) });
    const request = { modelRef: "first", purpose: "review", messages: [], limits: { currency: "USD" } };
    const base = configureModelBindings(undefined).modelProvider;
    try {
      for (const [id, error] of [
        ["timeout", createSdkError(ErrorCode.Cancelled, "errors.model_request_cancelled")],
        ["cancel", createSdkError(ErrorCode.Cancelled, "errors.model_request_cancelled")],
        ["outage", createSdkError(ErrorCode.TransportError, "errors.model_upstream_unavailable", {
          args: { status: 503, reasonCode: "model_unavailable" },
        })],
        ["rejected", createSdkError(ErrorCode.RateLimited, "errors.model_rate_limited", { args: { status: 429, reasonCode: "rate_limit" } })],
      ] as const) {
        const controller = new AbortController();
        await expect(observations.complete({ ...base, async complete() {
          // A real rejection can arrive before the deadline fires during observation storage.
          if (id === "timeout" || id === "rejected") controller.abort(new DOMException("timeout", "TimeoutError"));
          if (id === "cancel") controller.abort();
          throw error;
        } }, { inputPerMTokMicros: 0, outputPerMTokMicros: 0 }, request,
        { ...call, callId: id, signal: controller.signal })).rejects.toBe(error);
      }
      const rows = await observations.window(["one"], 0, Date.now(), call);
      expect(Object.fromEntries(rows.map((row) => [row.physicalCallId, row.error]))).toEqual({
        timeout: "timeout", cancel: "cancelled", outage: "model_unavailable", rejected: "rate_limit",
      });
      expect(aggregateModelCalls(rows).models).toMatchObject([{ failures: 4, pendingCostCalls: 3, costMicros: null }]);
    } finally {
      await db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("combines concurrent late receipts per send and counts only independently judged routing", async () => {
    const dir = temp();
    const dbPath = join(dir, "obs.sqlite");
    const a = createSqliteStorageBundle({ dbPath });
    const b = createSqliteStorageBundle({ dbPath });
    const workspaceUid = "one" as WorkspaceUid;
    const call = createTestCall({ scope: createTestScope({ workspaceId: "one" as WorkspaceId, workspaceUid }) });
    let now = Date.now();
    const obs = configureModelObservations({ store: a.stateStore, now: () => now });
    const peer = configureModelObservations({ store: b.stateStore, now: () => now });
    const row: ModelObservation = {
      physicalCallId: "a", logicalCallId: "run", requestedChain: "fast", sampleId: "run", role: "main", dimension: "main",
      executedBinding: "a", executedProvider: "service", executedModel: "actual", reasoningEffort: null,
      modelSource: "gateway", workspaceUid, startedAt: now, latencyMs: 10, maxOutputTokens: null, fallbackDepth: 0,
      truncated: false, continuation: false, success: true,
    };
    try {
      await obs.record({ ...row, usage: { usageMissing: true, costMicros: 0 } }, call);
      await Promise.all([
        obs.record({ ...row, usage: { outputTokens: 100, reasoningTokens: 40 } }, call),
        peer.record({ ...row, usage: { costMicros: 9 } }, call),
      ]);
      await obs.record({ ...row, physicalCallId: "b", usage: { outputTokens: 100 } }, call);
      expect(aggregateModelCalls(await peer.window(["one"], 0, now, call)).models[0]).toMatchObject({
        calls: 2, contentTokens: 60, outputTokens: 200, reasoningTokens: 40, costMicros: 9, pendingCostCalls: 1,
      });
      const workspace = resolveWorkspacePlatformConfig(fixture("http://127.0.0.1:1234"), "one");
      workspace.review_routing.eval_candidates.push({ id: "control", chain: "main", weight: 1 });
      const sample = { dimension: "review_routing", role: "routing", runId: "run", sampleId: "run" } as const;
      await allocate(a.stateStore, workspace, sample, undefined, now, call);
      await progress(a.stateStore, sample, { completed: true, prediction: { complexity: "simple", risks: [] } }, call);
      const summary = async () => summarizeAssignments(await assignmentsInWindow(b.stateStore, workspaceUid, 0, now, call));
      expect(await summary()).toMatchObject([{ completed: 1, comparable: 0, tierErrors: 0 }]);
      const label = () => adjudicateRouting(b.stateStore, workspaceUid, "run",
        { complexity: "medium", risks: ["concurrency"] }, "reviewer", now, call);
      expect(await label()).toMatchObject({ missed: 1, agreed: false });
      await expect(label()).rejects.toThrow("evaluation_already_reviewed");
      expect(await summary()).toMatchObject([{ comparable: 1, tierErrors: 1, missed: 1 }]);
      now += 31 * 86_400_000;
      await obs.sweep(call);
      expect(await peer.window(["one"], 0, now, call)).toHaveLength(0);
    } finally {
      await a.close();
      await b.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps assignments through budget deferral and peer takeover in all five dimensions", async () => {
    const dir = temp();
    const bodies: { model: string; reasoning_effort?: string }[] = [];
    const gateway = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      bodies.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ id: randomUUID(), model: "executed", choices: [{ finish_reason: "stop", message: { content: "{}" } }],
        usage: { prompt_tokens: 40, completion_tokens: 10, total_tokens: 50 } }));
    });
    await new Promise<void>((done) => gateway.listen(0, "127.0.0.1", done));
    const config = fixture("http://127.0.0.1:" + (gateway.address() as AddressInfo).port);
    const workspaceUid = "one" as WorkspaceUid;
    const call = createTestCall({ scope: createTestScope({ workspaceId: "one" as WorkspaceId, workspaceUid }) });
    // Use whole micro-unit prices so every modeled 40/10 response settles exactly 7.
    config.plugin_platform.host.model_bindings!.check!.input_per_mtok_micros = 100_000;
    config.plugin_platform.host.model_bindings!.check!.output_per_mtok_micros = 300_000;
    const settings = resolveWorkspacePlatformConfig(config, "one");
    const bindings = configureModelBindings(config);
    const dbPath = join(dir, "trials.sqlite");
    const a = createSqliteStorageBundle({ dbPath });
    const b = createSqliteStorageBundle({ dbPath });
    const request = { modelRef: "route", purpose: "check", messages: [{ role: "user" as const, content: "input" }], limits: { currency: "USD" } };
    const trials = [
      ["review_routing", settings.review_routing.eval_candidates],
      ["specialists", settings.specialists.eval_candidates],
      ["skills", settings.skills.routing_eval_candidates],
      ["knowledge_extraction", settings.knowledge.periodic_audit.eval_candidates],
      ["knowledge_audit", settings.knowledge.evaluation.eval_candidates],
    ] as const;
    const model = ({ stateStore }: typeof a, sample: EvaluationSample) => {
      const observations = configureModelObservations({ store: stateStore, now: Date.now });
      return createBudgetedBackgroundModel({ stateStore, workspaceUid, sample, purpose: "evaluation", workspaceConfig: settings,
        config: settings.background_budget, bindingRevision: () => bindings.pin("one", []), now: Date.now, modelPrice: bindings.modelPrice,
        budgetLedger: new BackgroundBudgetLedger(stateStore), modelCapacity: new ModelCapacityLedger(stateStore, 12),
        modelProvider: { ...bindings.modelProvider, complete: (input, scope) =>
          observations.complete(bindings.modelProvider, bindings.modelPrice("one", input.modelRef), input, scope) },
      });
    };
    try {
      for (const [dimension, candidates] of trials) {
        candidates.push({ id: "original", weight: 80, chain: "spec" }, { id: "disabled", weight: 0, chain: "main" });
        await expect(model(a, { dimension, role: "check", sampleId: "same" }).complete(request, call)).rejects.toThrow(/deferred/);
        candidates[0]!.weight = 0;
        candidates[1]!.weight = 20;
      }
      const stored = () => assignmentsInWindow(b.stateStore, workspaceUid, 0, Date.now(), call);
      expect(bodies).toHaveLength(0);
      const deferred = summarizeAssignments(await stored());
      expect(deferred).toHaveLength(5);
      for (const row of deferred) expect(row).toMatchObject({ deferred: 1, admitted: 0, sent: 0, completed: 0, candidateId: "original" });
      const ledger = new BackgroundBudgetLedger(b.stateStore);
      await ledger.recordFormalSettlement({ workspaceUid, physicalCallId: "formal", currency: "USD", actualMicros: 50000 }, call);
      for (const [dimension] of trials) {
        const sample = { dimension, role: "check", sampleId: "same" };
        await model(b, sample).complete(request, call);
        await progress(b.stateStore, sample, { completed: true }, call);
      }
      expect(bodies).toHaveLength(5);
      for (const body of bodies) expect(body).toMatchObject({ model: "wire-check", reasoning_effort: "other" });
      const results = await stored();
      for (const row of summarizeAssignments(results)) expect(row).toMatchObject({
        assigned: 1, admitted: 1, sent: 1, completed: 1, comparable: 0, deferred: 0, candidateId: "original", weight: 80,
      });
      const events = await configureModelObservations({ store: a.stateStore, now: Date.now }).window(["one"], 0, Date.now(), call);
      expect(aggregateModelCalls(events, results).models).toMatchObject([{ model: "executed", calls: 5 }]);
      const settled = await ledger.getSnapshot(workspaceUid, resolveBackgroundBudgetPolicy(settings.background_budget), call);
      expect(settled.backgroundReservedMicros).toBe(0);
      expect(settled.backgroundSettledMicros).toBe(35);
    } finally {
      await a.close();
      await b.close();
      gateway.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("persists pool-wide quota and lets only one replica probe without reliable reset data", async () => {
    const dir = temp();
    const dbPath = join(dir, "shared.sqlite");
    const a = createSqliteStorageBundle({ dbPath });
    const b = createSqliteStorageBundle({ dbPath });
    let now = Date.now();
    const call = () => createTestCall({ deadlineMs: now + 60_000 });
    const demand = { purpose: "evaluation", role: "review", background: true };
    const first = new SubscriptionPools(a.stateStore, () => now);
    const second = new SubscriptionPools(b.stateStore, () => now);
    try {
      const priority = { purpose: "formal_review", role: "main", complexity: "high" } as const;
      const policy = { max_parallel: 1, priority };
      const other = createTestCall({ scope: createTestScope({ workspaceUid: "two" as WorkspaceUid, workspaceId: "two" as WorkspaceId }),
        deadlineMs: now + 10_000 });
      const occupied = await first.acquire("limited", policy, demand, call());
      if (occupied.blocked) throw new Error("expected initial capacity");
      const waiting = second.acquire("limited", policy, priority, other);
      await expect.poll(async () => (await first.snapshot("limited", call())).priorityWaiting).toBe(1);
      expect((await first.acquire("limited", policy, demand, call())).blocked).toBe(true);
      await occupied.finish();
      const granted = await waiting;
      if (granted.blocked) throw new Error("expected priority admission");
      expect(await first.snapshot("limited", call())).toMatchObject({ active: 1, priorityWaiting: 0 });
      await granted.finish();
      const ticket = await first.acquire("same", {}, demand, call());
      if (ticket.blocked) throw new Error("expected admission");
      await ticket.finish(createSdkError(ErrorCode.QuotaExceeded, "quota", { args: { reasonCode: "quota_exhausted" } }));
      expect((await second.acquire("same", {}, demand, call())).blocked).toBe(true);
      now += 310_000;
      const probes = await Promise.all([first.acquire("same", {}, demand, call()), second.acquire("same", {}, demand, call())]);
      expect(probes.filter((p) => !p.blocked)).toHaveLength(1);
      for (const probe of probes) if (!probe.blocked) await probe.finish();
      expect((await first.snapshot("same", call())).paused).toBe(false);
    } finally {
      await a.close();
      await b.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([false, true])("reaches the fourth candidate on two pools and runs the optional Chinese specialist (rejected selectors: %s)", async (rejectSelectors) => {
    const dir = temp();
    const repo = join(dir, "repo");
    mkdirSync(repo);
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=AICR", "-c", "user.email=test@example.invalid", ...args],
      { cwd: repo, encoding: "utf8", windowsHide: true }).trim();
    git("init", "-b", "main");
    writeFileSync(join(repo, "README.md"), "First");
    if (rejectSelectors) {
      const skill = join(repo, ".agents", "skills", "docs");
      mkdirSync(skill, { recursive: true });
      writeFileSync(join(skill, "SKILL.md"), "---\nname: docs\ndescription: Check documentation\n---\nVerify examples.\n");
    }
    git("add", ".");
    git("commit", "-m", "base");
    const base = git("rev-parse", "HEAD");
    writeFileSync(join(repo, "README.md"), "Second");
    git("commit", "-am", "change");
    const head = git("rev-parse", "HEAD");
    type Sent = { tools?: { function: { description: string; name: string } }[]; model: string; messages: { content: string }[]; max_tokens: number; reasoning_effort?: string };
    const requests: Sent[] = [];
    const gateway = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Sent;
      requests.push(body);
      res.setHeader("content-type", "application/json");
      if (rejectSelectors && body.model === "wire-classify") {
        res.writeHead(400);
        res.end(JSON.stringify({ error: { message: "invalid request" } }));
        return;
      }
      if (aliases.slice(0, 3).map((alias) => "wire-" + alias).includes(body.model)) {
        res.writeHead(503);
        res.end(JSON.stringify({ error: { code: "model_unavailable" } }));
        return;
      }
      const tool = body.model === "wire-fourth" && requests.filter((item) => item.model === body.model).length === 1;
      const content = body.model === "wire-classify" ? JSON.stringify({ complexity: "simple", risks: [], reason: "文档更新" })
        : body.model === "wire-check" ? JSON.stringify({ summary: "检查完成", findings: [] }) : "已检查";
      res.end(JSON.stringify({ id: randomUUID(), model: body.model,
        choices: [{ finish_reason: tool ? "tool_calls" : "stop", message: { content: tool ? "" : content,
          ...(tool ? { tool_calls: [{ id: "complete", type: "function", function: {
            name: body.tools?.find((item) => item.function.description.startsWith("[aicr.publish_summary]"))?.function.name,
            arguments: JSON.stringify({ summary: "检查", additionalSpecialists: [
              { roleId: "configuration", reason: "核对说明", evidence: "README.md" },
            ] }),
          } }] } : {}) } }], usage: { prompt_tokens: 40, completion_tokens: 10, total_tokens: 50 } }));
    });
    await new Promise<void>((done) => gateway.listen(0, "127.0.0.1", done));
    const endpoint = "http://127.0.0.1:" + (gateway.address() as AddressInfo).port;
    const token = randomUUID();
    const config = fixture(endpoint, repo);
    if (rejectSelectors) config.plugin_platform.workspaces.one!.skills = {
      routing_chain: "route", model_routing_ratio: 1, shadow_selection_ratio: 0, full_paired_eval_ratio: 0,
      summary_generation: { enabled: false },
    };
    const service = await createPluginPlatformServer({
      dataDir: join(dir, "state"), platformConfig: config,
      auth: { users: [], apiTokens: [{ tokenId: "review", tokenSha256: hashApiToken(token), audience: "machine-api",
        scopes: ["review:create", "review:read"], workspaces: ["one"] }] },
      modelEndpoint: { baseUrl: endpoint, apiKey: "unused" },
    });
    try {
      const headers = { authorization: "Bearer " + token, "content-type": "application/json", "x-aicr-workspace": "one" };
      const result = await fetch(service.url + "/api/reviews", { method: "POST", headers,
        body: JSON.stringify({ intent: { sourceInstanceId: "local", sourceEventId: "one", repositoryId: "repo",
          targetKind: "manual", targetId: "first", action: "review" }, targetRef: { base, head } }) });
      expect(result.status).toBe(202);
      const { runId } = await result.json() as { runId: string };
      await expect.poll(async () => {
        const body = await (await fetch(service.url + "/api/reviews/" + runId, { headers })).json() as { run: { status: string; errorCode?: string } };
        return body.run.errorCode ?? body.run.status;
      }, { timeout: 16_000 }).toBe("completed");
      expect(requests[0]?.model).toBe("wire-classify");
      const main = requests.filter(({ model }) => model !== "wire-classify").slice(0, 4);
      expect(main.map(({ model }) => model)).toEqual(aliases.map((alias) => "wire-" + alias));
      expect(main.map((sent) => sent.reasoning_effort)).toEqual(["mode-0", "mode-1", "mode-2", "mode-3"]);
      expect(main[0]?.max_tokens).toBeGreaterThan(4096);
      expect(main[1]?.max_tokens).toBe(6000);
      const call = createTestCall();
      const ledger = await service.storage.stateStore.scan<DailyBudgetRecord>({ collection: "background_budget" }, call);
      const calls = new Map(ledger.items.flatMap(({ value }) => Object.entries(value.calls)));
      const rows = await configureModelObservations({ store: service.storage.stateStore, now: Date.now })
        .window(["one"], 0, Date.now(), call);
      const rejected = rows.filter(({ status }) => status === 400);
      if (rejectSelectors) expect(rejected.map(({ dimension }) => dimension)).toEqual(expect.arrayContaining(["review_routing", "skill_routing"]));
      else expect(rejected).toHaveLength(0);
      for (const row of rejected) {
        expect(calls.get(row.physicalCallId)).toMatchObject({ purpose: "formal", settledMicros: 0 });
        expect(calls.get(row.physicalCallId)?.unknownCost).toBeUndefined();
      }
      const outages = rows.filter(({ status }) => status === 503);
      expect(outages).toHaveLength(3);
      for (const row of outages) expect(calls.get(row.physicalCallId)).toMatchObject({ purpose: "formal", unknownCost: true });
      const selected = requests.filter(({ model }) => model === "wire-check");
      expect(selected).toHaveLength(1);
      expect(selected[0]?.reasoning_effort).toBe("other");
      expect(selected[0]?.messages[0]?.content).toContain("审查配置处理逻辑");
    } finally {
      await service.stop();
      gateway.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});

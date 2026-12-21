import { randomUUID } from "node:crypto";
import { appendFile, mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createMemoryConfigStore } from "@aicr/core";
import { createResilientChatClient, dispatchDirectModelRequest, LlmProviderError, type ModelSpec } from "@aicr/llm";
import type { SandboxBackend } from "@aicr/sandbox";
import { closeStoreDb, createAgentOrchestrationStore, createReviewModelRequestStore, createStoreDb } from "@aicr/store";
import { expect, it, vi } from "vitest";
import { createAdminSession } from "../src/admin-auth.js";
import { createAgentFileMemory } from "../src/agent-file-memory.js";
import { createAgentOrchestrationRuntime } from "../src/agent-orchestration-runtime.js";
import * as processBridge from "../src/builtin-agent-process.js";
import { createObservabilityApi } from "../src/observability-api.js";
import * as tgrepStrategy from "../src/tgrep-strategy-evaluation.js";

const model: ModelSpec = { providerId: "fixture", modelId: "reader", providerKind: "openai_compatible",
  contextWindow: 2048, maxOutputTokens: 128, costInputPerMTok: 1, costOutputPerMTok: 1 };
const citation = { path: "config.ts", start_line: 2, end_line: 2 };
const result = (content: string) => ({ result: { exitCode: 0, stdout: "", stderr: "", timedOut: false, durationMs: 1 },
  requestCount: 1, checkpoint: { file: "2026-12-04_abcd.jsonl", leafId: "1234abcd" }, content });
const node = { id: "a", kind: "execute", score: 60, signals: ["contract_trace"], depends_on: [], scope_refs: ["fixed_source"],
  acceptance_ids: ["U"], deliverable: "Check the unit." };

it("accepts only a valid tool-submitted plan, retains a shadow receipt, and runs an authorized DAG with physical request attribution", async () => {
  const parent = resolve("build/tmp/agent-orchestration-admin");
  await mkdir(parent, { recursive: true });
  const scratchRoot = await mkdtemp(join(parent, "fixture-"));
  const database = createStoreDb(":memory:");
  const queue = createAgentOrchestrationStore(database, "test");
  const ledger = createReviewModelRequestStore(database, "test");
  const sessionStore = createMemoryConfigStore();
  const adminAuth = { username: "admin", password: "test-password", sessionTtlSeconds: 60 };
  const token = (await createAdminSession({ config: adminAuth, sessions: sessionStore }, adminAuth.username, adminAuth.password))!.token;
  const generation = { snapshotId: null, fileDigest: "fixture", config: {
    llm: {}, agent: { improvement_loop: undefined as { model_chain?: string; knowledge_dir?: string; max_knowledge_mib?: number } | undefined },
  } };
  const knowledge = join(scratchRoot, "improvement");
  const diagnosticModels = ["diag-primary", "diag-backup"].map(modelId => ({ ...model, modelId }));
  const diagnosticCalls: string[] = [];
  const diagnosticCandidates: { id: string; code: string; count: number; analysis: string }[][] = [];
  const libraryRead = vi.spyOn(queue, "readImprovementLibrary");
  const strategyRead = vi.spyOn(tgrepStrategy, "loadTgrepStrategyEvaluation");
  let fabricateEvidence = false;
  const gateway = createResilientChatClient({
    providers: [{ id: model.providerId, kind: "openai_compatible" }],
    fallbackChain: diagnosticModels.map(item => ({ provider: item.providerId, model: item.modelId, role: "any" })),
    modelPricing: { "fixture/diag-backup": { costInputPerMTok: 1, costOutputPerMTok: 1 } },
    clientFactory: () => ({
      async complete(input) {
        const primary = input.model.modelId === "diag-primary";
        await dispatchDirectModelRequest(input, async () => {
          diagnosticCalls.push(input.model.modelId);
          return new Response(null, { status: primary ? 429 : 200 });
        });
        if (primary) throw new LlmProviderError("fixture rate limit", { status: 429 });
        expect(input.messages[0]?.content).toContain("Agent Improvement Loop");
        expect(input.messages[1]?.content).not.toContain("Missing tool call");
        const { evidence, candidates } = JSON.parse(String(input.messages[1]?.content)) as {
          evidence: { code: string; id: string }[]; candidates: typeof diagnosticCandidates[number];
        };
        diagnosticCandidates.push(candidates);
        const transport = evidence.filter(entry => entry.code === "response_limit" || entry.code === "interrupted");
        if (transport.length) return { modelId: input.model.modelId, providerId: model.providerId, raw: null, usage: { totalTokens: 50 },
          content: JSON.stringify({ outcome: "findings", findings: transport.map(({ id }) => ({
            id, analysis: "The model stream ended early.", check: "Compare the host receipt and response stream.",
          })) }) };
        const item = evidence.find(entry => entry.code === "rejected_http_429") ??
          evidence.find(entry => entry.code === "plan_not_submitted");
        return { modelId: input.model.modelId, providerId: model.providerId, raw: null, usage: { totalTokens: 50 },
          content: JSON.stringify(item ? { outcome: "findings", findings: [{ id: fabricateEvidence ? "f".repeat(64) : item.id,
            ...(item.code === "rejected_http_429"
              ? { analysis: "The model request was rejected with 429.", check: "Check the provider's limit and quota records." }
              : { analysis: "The planning response left no tool receipt.", check: "Compare the planner reply and the tool journal." }) }] }
            : { outcome: "no_issue" }) };
      },
    }),
  });
  const dryRunSourceId = randomUUID();
  let mode: "shadow" | "execute" = "shadow";
  let planningStrategyName = "Evidence planning";
  let memoryEnabled = false;
  let blockedPlanners = 0;
  const unblockPlanners = Promise.withResolvers<void>();
  const memory = createAgentFileMemory(join(scratchRoot, "memory"));
  const remember = vi.spyOn(memory, "remember");
  const roles: string[] = [];
  const spy = vi.spyOn(processBridge, "runBuiltinAgentProcess").mockImplementation(async input => {
    const role = input.stage?.role ?? "";
    const work = JSON.parse(input.task) as { objective: string; node?: { id: string } };
    roles.push(role);
    await input.beforeRequest?.(input.model);
    await (await input.modelRequestJournal!.begin(1, "primary", input.model))({ state: "completed", usage: { totalTokens: 100 },
      estimatedCostUsd: 0.0002, pricing: "catalog" });
    if (role === "planner") {
      expect(input.stage?.systemInstructions).toBe("planner template");
      expect(input.task).not.toContain("planner template");
      if (work.objective === "Missing tool call") return result("Plan submitted.");
      if (work.objective === "429 during planning" || work.objective === "429 during follow-up") {
        const phase = work.objective === "429 during planning" ? "primary" : "follow_up";
        await (await input.modelRequestJournal!.begin(2, phase, input.model))({ state: "rejected", status: 429 });
        return result("No plan submitted.");
      }
      if (work.objective === "Host limit in planning" || work.objective === "Host limit in follow-up") {
        const phase = work.objective === "Host limit in planning" ? "primary" : "follow_up";
        await (await input.modelRequestJournal!.begin(2, phase, input.model))({
          state: "interrupted", status: 200, interruptionReason: "response_limit",
        });
        if (phase === "follow_up") {
          await (await input.modelRequestJournal!.begin(3, phase, input.model))({ state: "interrupted", status: 200 });
        }
        return result("No plan submitted.");
      }
      if (work.objective === "Hold planner") {
        blockedPlanners++;
        await unblockPlanners.promise;
        return result("No plan submitted.");
      }
      const submit = input.tools.find(tool => tool.name === "aicr.submit_plan")!;
      const body = { root_score: 90, root_signals: ["competing_orders"], base_version: 0, idempotency_key: "p0",
        nodes: [node, { ...node, id: "b", score: 90, signals: ["competing_orders"] },
          { ...node, id: "c", kind: "review", depends_on: ["a", "b"] }] };
      expect(await submit.call({ ...body, nodes: [{ ...node, score: 59 }] })).toMatchObject({ code: "score_signal_mismatch" });
      expect(await submit.call(body)).toMatchObject({ version: 1 });
      expect(await submit.call(body)).toMatchObject({ version: 1 });
      return result("Receipt saved.");
    }
    expect(input.tools.map(tool => tool.name)).toEqual(["aicr.fetch_more_context"]);
    await input.tools[0]!.call(citation);
    return result(JSON.stringify({ assessment: "answered", conclusion: "Unit verified.", citations: [citation], gap: null }));
  });
  const runtime = createAgentOrchestrationRuntime({
    queue, ledger, scratchRoot, memory,
    improvement: { baseDir: scratchRoot, namespace: "test",
      prompt: async () => readFile(resolve("prompts/system/agent-improvement-loop.system.md"), "utf8"),
      model: (_config, name) => ({ name, gateway, members: diagnosticModels }),
    },
    config: { admission: async () => generation,
      resolveGeneration: async () => generation,
      withAdmissionPin: async (_id: unknown, submit: () => Promise<void>) => submit(),
    } as Parameters<typeof createAgentOrchestrationRuntime>[0]["config"],
    source: vi.fn(async (_generation, binding) => {
      const dryRun = binding.requestId === dryRunSourceId;
      if (dryRun && !binding.allowDryRun) return "unavailable_source";
      return { event: { workspaceId: "fixture" }, runId: randomUUID(), revision: "fixed", dryRun,
        authorized: async () => true, vcsFactory: async () => ({ fetchExtraContext: async () => ({ content: "seconds" }) }) };
    }) as Parameters<typeof createAgentOrchestrationRuntime>[0]["source"],
    policy: () => ({ enabled: true, mode, strategy_name: planningStrategyName,
      stages: { planner: { model_chain: "complex" }, review: { model_chain: "hardest" } },
      memory: { enabled: memoryEnabled },
      execution_tiers: [{ min_score: 0, model_chain: "light" }, { min_score: 60, model_chain: "complex" }, { min_score: 90, model_chain: "hardest" }] }),
    model: (_config, name) => ({ name, members: [{ ...model, modelId: name }] }),
    modelPolicy: () => ({ rateLimit: async () => undefined }),
    sandbox: () => ({ kind: "native", materializeFs: vi.fn(), teardown: vi.fn() } as unknown as SandboxBackend),
    prompts: async () => ({ planner: "planner template", step: "node template", verify: "verify template" }),
    onError: () => undefined,
  });
  try {
    const app = createObservabilityApi({ store: database, adminAuth, sessionStore, agentOrchestration: runtime });
    const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const url = "/review-long-tasks/v2";
    const submit = (objective: string, id = randomUUID(), requestId = sourceId) => app.request(url, { method: "POST", headers,
      body: JSON.stringify({ operation_id: id, source_request_id: requestId, workspace_id: "fixture", objective,
        acceptance: [{ id: "U", criterion: "Check the unit." }], budget_micros: 100_000, timeout_seconds: 15 }) });
    const get = async (id: string) => (await app.request(`${url}/${id}?workspace_id=fixture`, { headers })).json();
    const sourceId = randomUUID();
    const shadow = randomUUID();
    expect((await submit("Shadow plan", shadow, dryRunSourceId)).status).toBe(202);
    mode = "execute";
    await vi.waitFor(async () => expect(await get(shadow)).toMatchObject({ status: "planned", plan_version: 1,
      planning_strategy: "Evidence planning", plans: [{ planner_model_chain: "complex", routes: { a: "complex", b: "hardest", c: "hardest" } }],
      model_requests: [{ phase: "planner", attempt: { nodeId: "@plan" } }], completed: {} }));
    planningStrategyName = "New planning policy";
    await expect(get(shadow)).resolves.toMatchObject({ planning_strategy: "Evidence planning" });
    expect((await submit("Shadow plan", shadow, dryRunSourceId)).status).toBe(200);
    expect((await submit("Changed input", shadow, dryRunSourceId)).status).toBe(409);
    expect((await submit("Execute dry run", randomUUID(), dryRunSourceId)).status).toBe(404);
    expect(roles).toEqual(["planner"]);

    mode = "shadow";
    const missingTool = randomUUID();
    expect((await submit("Missing tool call", missingTool)).status).toBe(202);
    await vi.waitFor(async () => expect(await get(missingTool)).toMatchObject({ status: "failed", plan_version: 0, planning_strategy: "New planning policy",
      stop_reason: "plan_not_submitted", completed: {} }));

    mode = "execute";
    const execute = randomUUID();
    expect((await submit("Execute DAG", execute)).status).toBe(202);
    await vi.waitFor(async () => expect(await get(execute)).toMatchObject({ status: "succeeded", plan_version: 1,
      completed: { "1:a": { assessment: "answered" }, "1:b": { assessment: "answered" }, "1:c": { assessment: "answered" } },
      model_requests: expect.arrayContaining([expect.objectContaining({ phase: "review",
        attempt: expect.objectContaining({ nodeId: "c", version: 1 }) })]),
    }), { timeout: 5_000 });
    expect(roles.filter(role => role === "execute")).toHaveLength(2);
    expect(roles.at(-1)).toBe("review");

    generation.config.agent.improvement_loop = { model_chain: "diagnostic", knowledge_dir: knowledge };
    mode = "shadow";
    const preview = randomUUID();
    expect((await submit("Missing tool call", preview, dryRunSourceId)).status).toBe(202);
    await vi.waitFor(async () => expect(await get(preview)).toMatchObject({ status: "failed",
      improvement_loop: { status: "preview", preview: [{ code: "plan_not_submitted" }] } }), { timeout: 5_000 });
    await expect(readdir(knowledge)).rejects.toMatchObject({ code: "ENOENT" });
    mode = "execute";
    const diagnosed = [randomUUID(), randomUUID()];
    for (const id of diagnosed) expect((await submit("Missing tool call", id)).status).toBe(202);
    for (const id of diagnosed) {
      await vi.waitFor(async () => expect(await get(id)).toMatchObject({
        status: "failed", improvement_loop: { status: "exported" },
        model_requests: [{ phase: "planner" }],
        improvement_requests: [
          { phase: "improvement_loop", modelId: "diag-primary", receipt: { state: "rejected", status: 429 } },
          { phase: "improvement_loop", modelId: "diag-backup", receipt: { state: "completed" } },
        ],
      }), { timeout: 5_000 });
      expect((await submit("Missing tool call", id)).status).toBe(200);
    }
    const [scope] = await readdir(knowledge);
    const directory = join(knowledge, scope!);
    const editions = (await readdir(directory)).sort();
    expect(editions).toEqual(["0000000002"]);
    const current = join(directory, editions.at(-1)!);
    const index = await readFile(join(current, "INDEX.md"), "utf8");
    const [file] = await readdir(join(current, "issues"));
    expect(index).toContain(`issues/${file}`);
    expect(await readFile(join(current, "issues", file!), "utf8")).toContain("Affected tasks: 2");
    expect(diagnosticCalls).toHaveLength(6);
    expect(diagnosticCandidates).toEqual([[], [], [{ id: file!.slice(0, -3), code: "plan_not_submitted", count: 1,
      analysis: "The planning response left no tool receipt." }]]);
    fabricateEvidence = true;
    const bad = randomUUID();
    expect((await submit("Missing tool call", bad)).status).toBe(202);
    await vi.waitFor(async () => expect(await get(bad)).toMatchObject({
      improvement_loop: { status: "failed", reason: "invalid_model_output" },
    }), { timeout: 5_000 });
    expect((await readdir(directory)).sort()).toEqual(editions);
    fabricateEvidence = false;
    const resolveIssue = (expected_edition: number) => app.request(
      `${url}/${diagnosed[0]}/improvement/issues/${file!.slice(0, -3)}/resolve?workspace_id=fixture`,
      { method: "POST", headers, body: JSON.stringify({ expected_edition, fix: "fixture-fix", verification: "Replayed the planning check." }) });
    expect((await resolveIssue(1)).status).toBe(409);
    const resolved = await resolveIssue(2);
    expect(resolved.status).toBe(202);
    expect(await resolved.json()).toEqual({ edition: 3 });
    await vi.waitFor(async () => {
      const updatedIndex = await readFile(join(directory, "0000000003", "INDEX.md"), "utf8");
      expect(updatedIndex).toContain("2 task(s) · resolved");
      const resolvedCard = await readFile(join(directory, "0000000003", "issues", file!), "utf8");
      expect(resolvedCard).toContain("Fix: fixture-fix");
      expect(resolvedCard).toContain("Verified: Replayed the planning check.");
      expect(resolvedCard).toMatch(/Verified build: [a-f0-9]{64}/u);
      expect(resolvedCard).toContain("Verified snapshot:");
    }, { timeout: 5_000 });
    expect(diagnosticCalls).toHaveLength(8);
    expect(await (await resolveIssue(2)).json()).toEqual({ edition: 3 });
    const recurrence = randomUUID();
    expect((await submit("Missing tool call", recurrence)).status).toBe(202);
    await vi.waitFor(async () => expect(await get(recurrence)).toMatchObject({
      improvement_loop: { status: "exported" },
    }), { timeout: 5_000 });
    expect(await readFile(join(directory, "0000000004", "INDEX.md"), "utf8")).toContain("3 task(s) · reopened");
    expect(await readFile(join(directory, "0000000004", "issues", file!), "utf8")).toContain("Fix: fixture-fix");
    database.sqlite.prepare("DELETE FROM agent_improvement_libraries WHERE library_id = ?").run(scope);
    const restored = randomUUID();
    expect((await submit("Missing tool call", restored)).status).toBe(202);
    await vi.waitFor(async () => expect(await get(restored)).toMatchObject({
      improvement_loop: { status: "exported" },
    }), { timeout: 5_000 });
    expect(await readFile(join(directory, "0000000005", "INDEX.md"), "utf8")).toContain("4 task(s) · reopened");
    const withdrawn = await app.request(
      `${url}/${restored}/improvement/issues/${file!.slice(0, -3)}/withdraw?workspace_id=fixture`,
      { method: "POST", headers, body: JSON.stringify({ expected_edition: 5 }) });
    expect(withdrawn.status).toBe(202);
    await vi.waitFor(async () => {
      expect(await get(restored)).toMatchObject({ improvement_loop: { status: "exported" } });
      expect(await readdir(directory)).toEqual(["0000000006"]);
      expect(await readdir(join(directory, "0000000006", "issues"))).toEqual([]);
    }, { timeout: 5_000 });
    const afterWithdrawal = randomUUID();
    libraryRead.mockClear();
    const callsBeforeWithdrawal = diagnosticCalls.length;
    expect((await submit("Missing tool call", afterWithdrawal)).status).toBe(202);
    await vi.waitFor(async () => expect(await get(afterWithdrawal)).toMatchObject({
      improvement_loop: { status: "no_issue" },
    }), { timeout: 5_000 });
    expect(libraryRead).not.toHaveBeenCalled();
    expect(diagnosticCalls).toHaveLength(callsBeforeWithdrawal);
    await appendFile(join(directory, "0000000006", "INDEX.md"), "\nchanged outside the writer\n");
    database.sqlite.prepare("DELETE FROM agent_improvement_libraries WHERE library_id = ?").run(scope);
    const corrupted = randomUUID();
    expect((await submit("Missing tool call", corrupted)).status).toBe(202);
    await vi.waitFor(async () => expect(await get(corrupted)).toMatchObject({
      improvement_loop: { status: "failed", reason: "library_validation_failed" }, improvement_requests: [],
    }), { timeout: 5_000 });

    const invalidPath = join(scratchRoot, "file-instead-of-library");
    await writeFile(invalidPath, "fixture");
    generation.config.agent.improvement_loop = { model_chain: "diagnostic", knowledge_dir: invalidPath };
    const invalid = randomUUID();
    expect((await submit("Missing tool call", invalid)).status).toBe(202);
    await vi.waitFor(async () => expect(await get(invalid)).toMatchObject({
      improvement_loop: { status: "failed", reason: "library_path_invalid" }, improvement_requests: [],
    }), { timeout: 5_000 });
    expect(strategyRead).not.toHaveBeenCalled();

    const recoveryLibrary = join(scratchRoot, "export-recovery");
    generation.config.agent.improvement_loop = { model_chain: "diagnostic", knowledge_dir: recoveryLibrary };
    const retry = randomUUID();
    const initialCalls = diagnosticCalls.length;
    libraryRead.mockRejectedValueOnce(new Error("Temporary store read failed during export."));
    expect((await submit("Missing tool call", retry)).status).toBe(202);
    await vi.waitFor(async () => expect(await get(retry)).toMatchObject({
      improvement_loop: { status: "applied", reason: "retry_wait" },
    }), { timeout: 5_000 });
    const stored = (await queue.read({ taskId: retry, workspaceId: "fixture" }))!;
    const recoveryRoot = join(recoveryLibrary, stored.improvement!.library);
    for (const name of [".export-old123", ".export-new123", "keep"]) {
      await mkdir(join(recoveryRoot, name), { recursive: true });
      await writeFile(join(recoveryRoot, name, "fixture"), "temporary export");
    }
    const twoDaysAgo = new Date(Date.now() - 2 * 86_400_000);
    await utimes(join(recoveryRoot, ".export-old123"), twoDaysAgo, twoDaysAgo);
    database.sqlite.prepare(`UPDATE agent_orchestration_runs SET improvement_ready_at = 1,
      payload_json = json_set(payload_json, '$.improvementJob.readyAt', 1) WHERE operation_id = ?`).run(retry);
    await vi.waitFor(async () => expect(await get(retry)).toMatchObject({
      improvement_loop: { status: "exported" },
    }), { timeout: 5_000 });
    expect(diagnosticCalls.length - initialCalls).toBe(2);
    expect(await readFile(join(recoveryRoot, "0000000001", "INDEX.md"), "utf8")).toContain("1 task(s)");
    expect((await readdir(recoveryRoot)).sort()).toEqual([".export-new123", "0000000001", "keep"]);

    const rateLibrary = join(scratchRoot, "rate-library");
    generation.config.agent.improvement_loop = { model_chain: "diagnostic", knowledge_dir: rateLibrary };
    for (const objective of ["429 during planning", "429 during follow-up"]) {
      const id = randomUUID();
      expect((await submit(objective, id)).status).toBe(202);
      await vi.waitFor(async () => expect(await get(id)).toMatchObject({
        improvement_loop: { status: "exported" },
      }), { timeout: 5_000 });
    }
    const [rateScope] = await readdir(rateLibrary);
    const folder = join(rateLibrary, rateScope!, "0000000002", "issues");
    const entries = await readdir(folder);
    expect(entries).toHaveLength(1);
    const merged = await readFile(join(folder, entries[0]!), "utf8");
    expect(merged).toContain("Affected tasks: 2");
    expect(merged).toContain("planner: rejected\\_http\\_429");
    expect(merged).toContain("follow\\_up: rejected\\_http\\_429");
    const transportLibrary = join(scratchRoot, "transport-library");
    generation.config.agent.improvement_loop = { model_chain: "diagnostic", knowledge_dir: transportLibrary };
    const transportTasks: string[] = [];
    for (const objective of ["Host limit in planning", "Host limit in follow-up"]) {
      const id = randomUUID();
      transportTasks.push(id);
      expect((await submit(objective, id)).status).toBe(202);
      await vi.waitFor(async () => expect(await get(id)).toMatchObject({
        improvement_loop: { status: "exported" },
      }), { timeout: 5_000 });
    }
    const [transportScope] = await readdir(transportLibrary);
    const transportFolder = join(transportLibrary, transportScope!, "0000000002", "issues");
    const transportFiles = await readdir(transportFolder);
    expect(transportFiles).toHaveLength(2);
    const cards = await Promise.all(transportFiles.map(name => readFile(join(transportFolder, name), "utf8")));
    expect(cards).toEqual(expect.arrayContaining([
      expect.stringContaining("Affected tasks: 2"),
      expect.stringContaining("Affected tasks: 1"),
    ]));
    const responseLimitCard = cards.find(card => card.includes("response byte limit"))!;
    expect(responseLimitCard).toContain("Affected tasks: 2");
    expect(responseLimitCard).toContain("response byte limit in: planner");
    expect(responseLimitCard).toContain("response byte limit in: follow\\_up");

    const existingBytes = database.sqlite.prepare("SELECT SUM(octet_length(payload_json)) FROM agent_improvement_libraries WHERE namespace = 'test'")
      .pluck().get() as number;
    const archivedFixture = JSON.stringify({ edition: 1, cards: [], overflow: 0 });
    generation.config.agent.improvement_loop = { model_chain: "diagnostic", knowledge_dir: transportLibrary, max_knowledge_mib: 1 };
    database.sqlite.prepare("INSERT INTO agent_improvement_libraries VALUES ('test', 'archived-capacity-fixture', 1, ?)")
      .run(archivedFixture.padEnd(1024 * 1024 - existingBytes));
    const responseLimitIssue = transportFiles[cards.indexOf(responseLimitCard)]!.slice(0, -3);
    const responseLimitTask = transportTasks.at(-1)!;
    const resolveTransportIssue = () => app.request(
      `${url}/${responseLimitTask}/improvement/issues/${responseLimitIssue}/resolve?workspace_id=fixture`,
      { method: "POST", headers, body: JSON.stringify({ expected_edition: 2, fix: "fixture-fix", verification: "Replayed the transport check." }) });
    const rejectedResolution = await resolveTransportIssue();
    expect(rejectedResolution.status).toBe(409);
    expect(await rejectedResolution.json()).toEqual({ error: "knowledge_capacity_reached" });
    expect(await get(responseLimitTask)).toMatchObject({ improvement_loop: { status: "exported" } });

    const newLibrary = join(scratchRoot, "byte-limited-library");
    generation.config.agent.improvement_loop = { model_chain: "diagnostic", knowledge_dir: newLibrary, max_knowledge_mib: 1 };
    const unavailable = randomUUID();
    expect((await submit("Missing tool call", unavailable)).status).toBe(202);
    await vi.waitFor(async () => expect(await get(unavailable)).toMatchObject({
      improvement_loop: { status: "skipped", reason: "knowledge_capacity_reached" }, improvement_requests: [],
    }));
    await expect(readdir(newLibrary)).rejects.toMatchObject({ code: "ENOENT" });

    generation.config.agent.improvement_loop = { model_chain: "diagnostic", knowledge_dir: transportLibrary, max_knowledge_mib: 2 };
    const acceptedResolution = await resolveTransportIssue();
    expect(acceptedResolution.status).toBe(202);
    expect(await acceptedResolution.json()).toEqual({ edition: 3 });
    await vi.waitFor(async () => expect(await get(responseLimitTask)).toMatchObject({ improvement_loop: { status: "exported" } }));
    database.sqlite.prepare("DELETE FROM agent_improvement_libraries WHERE namespace = 'test' AND library_id = 'archived-capacity-fixture'").run();

    const occupied = database.sqlite.prepare("SELECT COUNT(*) FROM agent_improvement_libraries WHERE namespace = 'test'").pluck().get() as number;
    for (let slot = occupied; slot < 128; slot++) {
      expect(await queue.restoreImprovementLibrary(`capacity-fixture-${slot}`, { edition: 1, cards: [], overflow: 0 })).toBeDefined();
    }
    const fullLibrary = join(scratchRoot, "unopened-library");
    generation.config.agent.improvement_loop = { model_chain: "diagnostic", knowledge_dir: fullLibrary };
    const callsBeforeCapacity = diagnosticCalls.length;
    const capacity = randomUUID();
    expect((await submit("Missing tool call", capacity)).status).toBe(202);
    await vi.waitFor(async () => expect(await get(capacity)).toMatchObject({ status: "failed",
      improvement_loop: { status: "skipped", reason: "knowledge_capacity_reached" }, improvement_requests: [],
    }));
    expect(diagnosticCalls).toHaveLength(callsBeforeCapacity);
    await expect(readdir(fullLibrary)).rejects.toMatchObject({ code: "ENOENT" });

    mode = "shadow";
    const capacityPreview = randomUUID();
    expect((await submit("Missing tool call", capacityPreview, dryRunSourceId)).status).toBe(202);
    await vi.waitFor(async () => expect(await get(capacityPreview)).toMatchObject({
      improvement_loop: { status: "preview", preview: [{ code: "plan_not_submitted" }] },
    }));
    await expect(readdir(fullLibrary)).rejects.toMatchObject({ code: "ENOENT" });

    mode = "execute";
    generation.config.agent.improvement_loop = { model_chain: "diagnostic" };
    const disabled = randomUUID();
    expect((await submit("Missing tool call", disabled)).status).toBe(202);
    await vi.waitFor(async () => expect(await get(disabled)).toMatchObject({ status: "failed" }));
    expect(await get(disabled)).not.toHaveProperty("improvement_loop");

    for (let i = 0; i < 8; i++) expect((await submit("Hold planner")).status).toBe(202);
    await vi.waitFor(() => expect(blockedPlanners).toBe(8), { timeout: 5_000 });
    memoryEnabled = true;
    const completed = (await queue.read({ taskId: execute, workspaceId: "fixture" }))!;
    const snapshot = "completed-run-snapshot";
    database.sqlite.prepare("UPDATE agent_orchestration_runs SET config_snapshot = ?, payload_json = ? WHERE operation_id = ?")
      .run(snapshot, JSON.stringify({ ...completed, snapshot, memory: { scope: "fixture", ttlDays: 1 }, memoryPending: true }), execute);
    expect(await queue.listActiveConfigSnapshotIds()).toEqual([snapshot]);
    await vi.waitFor(async () => {
      expect(remember).toHaveBeenCalledWith(expect.objectContaining({ sourceRunId: completed.runId, citations: [citation] }));
      expect(await queue.listActiveConfigSnapshotIds()).toEqual([]);
    }, { timeout: 5_000 });
    expect(blockedPlanners).toBe(8);
  } finally {
    unblockPlanners.resolve();
    await runtime.close();
    spy.mockRestore();
    strategyRead.mockRestore();
    await closeStoreDb(database);
    await rm(scratchRoot, { recursive: true, force: true });
  }
});

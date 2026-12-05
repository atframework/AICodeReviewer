import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createMemoryConfigStore } from "@aicr/core";
import type { ModelSpec } from "@aicr/llm";
import type { SandboxBackend } from "@aicr/sandbox";
import { closeStoreDb, createAgentOrchestrationStore, createReviewModelRequestStore, createStoreDb } from "@aicr/store";
import { expect, it, vi } from "vitest";
import { createAdminSession } from "../src/admin-auth.js";
import { createAgentFileMemory } from "../src/agent-file-memory.js";
import { createAgentOrchestrationRuntime } from "../src/agent-orchestration-runtime.js";
import * as processBridge from "../src/builtin-agent-process.js";
import { createObservabilityApi } from "../src/observability-api.js";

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
  const generation = { snapshotId: null, fileDigest: "fixture", config: { llm: {} } };
  const dryRunSourceId = randomUUID();
  let mode: "shadow" | "execute" = "shadow";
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
    policy: () => ({ enabled: true, mode, stages: { planner: { model_chain: "complex" }, review: { model_chain: "hardest" } },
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
      plans: [{ routes: { a: "complex", b: "hardest", c: "hardest" } }],
      model_requests: [{ phase: "planner", attempt: { nodeId: "@plan" } }], completed: {} }));
    expect((await submit("Shadow plan", shadow, dryRunSourceId)).status).toBe(200);
    expect((await submit("Changed input", shadow, dryRunSourceId)).status).toBe(409);
    expect((await submit("Execute dry run", randomUUID(), dryRunSourceId)).status).toBe(404);
    expect(roles).toEqual(["planner"]);

    mode = "shadow";
    const missingTool = randomUUID();
    expect((await submit("Missing tool call", missingTool)).status).toBe(202);
    await vi.waitFor(async () => expect(await get(missingTool)).toMatchObject({ status: "failed", plan_version: 0,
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
    await closeStoreDb(database);
    await rm(scratchRoot, { recursive: true, force: true });
  }
});

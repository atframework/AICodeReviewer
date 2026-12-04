import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";

import { createMemoryConfigStore, type ReviewEvent } from "@aicr/core";
import type { ModelSpec } from "@aicr/llm";
import type { SandboxBackend } from "@aicr/sandbox";
import { closeStoreDb, createReviewLongTaskStore, createReviewModelRequestStore, createStoreDb } from "@aicr/store";
import { expect, it, vi } from "vitest";

import { createAdminSession } from "../src/admin-auth.js";
import * as processBridge from "../src/builtin-agent-process.js";
import { createObservabilityApi } from "../src/observability-api.js";
import { createReviewLongTaskRuntime } from "../src/review-long-task-runtime.js";

const model: ModelSpec = { providerId: "fixture", modelId: "reader", providerKind: "openai_compatible",
  contextWindow: 2048, maxOutputTokens: 128, costInputPerMTok: 1, costOutputPerMTok: 1 };
const citation = { path: "config.ts", start_line: 2, end_line: 2 };

it("accepts answers through independent source reads and reports unresolved criteria and incomplete billing through Admin", async () => {
  const parent = resolve("build/tmp/long-task-admin");
  await mkdir(parent, { recursive: true });
  const scratchRoot = await mkdtemp(join(parent, "fixture-"));
  const database = createStoreDb(":memory:");
  const queue = createReviewLongTaskStore(database, "test");
  const ledger = createReviewModelRequestStore(database, "test");
  const sessionStore = createMemoryConfigStore();
  const adminAuth = { username: "admin", password: "test-password", sessionTtlSeconds: 60 };
  const session = await createAdminSession({ config: adminAuth, sessions: sessionStore }, adminAuth.username, adminAuth.password);
  const generation = { snapshotId: null, fileDigest: "fixture", config: { llm: {} } };
  const runStep = vi.spyOn(processBridge, "runBuiltinAgentProcess").mockImplementation(async input => {
    const verify = input.task.startsWith("verify");
    const work = JSON.parse(input.task.split("The following JSON is the admitted work unit.\n")[1]!) as { step: { id: string } };
    await input.beforeRequest?.(model);
    const save = await input.modelRequestJournal!.begin(1, "primary", model);
    await save({ state: "completed", usage: { totalTokens: 100 }, estimatedCostUsd: 0.0002, pricing: "catalog" });
    const source = input.tools.find(tool => tool.name === "aicr.fetch_more_context")!;
    await source.call(citation);
    const previous = input.tools.find(tool => tool.name === "aicr.get_step_evidence");
    if (work.step.id === "f" && !verify) {
      expect(input.task).toContain('"previousSteps":[]');
      expect(await previous?.call({ step_id: "a" })).toMatchObject({ step_id: "a", acceptance: { assessment: "answered" } });
      await expect(previous?.call({ step_id: "e" })).rejects.toThrow("No declared prerequisite");
    } else {
      expect(previous).toBeUndefined();
    }
    const missing = verify && work.step.id === "missing";
    return {
      result: { exitCode: 0, stdout: "", stderr: "", timedOut: false, durationMs: 1 }, requestCount: 1,
      checkpoint: { file: "2026-12-04_abcd.jsonl", leafId: "1234abcd" },
      content: JSON.stringify({ assessment: missing ? "inconclusive" : "answered",
        conclusion: missing ? "The file specifies a timeout but not the caller's retry policy." : "The setting disables retries.",
        citations: [citation], gap: missing ? "Read the retry caller." : null }),
    };
  });
  const taskRuntime = createReviewLongTaskRuntime({
    queue,
    config: {
      admission: async () => generation,
      withAdmissionPin: async (_id: unknown, submit: () => Promise<void>) => submit(),
    } as Parameters<typeof createReviewLongTaskRuntime>[0]["config"],
    // Fixed VCS and gateway doubles. Runtime admission, worker, receipts, and Admin routes are real.
    source: vi.fn().mockResolvedValue({ event: { workspaceId: "fixture" } satisfies Pick<ReviewEvent, "workspaceId">,
      revision: "fixed", runId: randomUUID(), authorized: async () => true,
      vcsFactory: async () => ({ fetchExtraContext: async () => ({ content: "retries = 0" }) }) }),
    policy: () => ({ enabled: true, classifier_model_chain: "classifier", simple_model_chain: "simple", complex_model_chain: "complex" }),
    model: (_config, name) => ({ name, members: [model], gateway: { complete: vi.fn().mockResolvedValue({
      content: '{"tier":"complex","signals":["contract"]}', retryCount: 0, fallbackCount: 0,
    }) } }),
    modelPolicy: () => ({ rateLimit: async () => undefined }),
    prompts: async () => ({ classifier: "classifier", step: "step", verify: "verify" }),
    sandbox: () => ({ kind: "native", materializeFs: vi.fn(), teardown: vi.fn() } as unknown as SandboxBackend),
    execution: { ledger, scratchRoot }, onError: () => undefined,
  });
  try {
    const app = createObservabilityApi({ store: database, adminAuth, sessionStore, longTasks: taskRuntime });
    const headers = { Authorization: `Bearer ${session!.token}`, "Content-Type": "application/json" };
    const url = "/review-long-tasks";
    const step = (id: string) => ({ id, instruction: "Check retries.", success_criteria: "Does the caller retry?" });
    const payload = { operation_id: randomUUID(), source_request_id: randomUUID(), workspace_id: "fixture",
      objective: "Inspect pinned sources.", budget_micros: 100_000, timeout_seconds: 15 };
    const submit = (input: object) => app.request(url, { method: "POST", headers, body: JSON.stringify(input) });
    const get = async (id: string) => (await app.request(`${url}/${id}?workspace_id=fixture`, { headers })).json();
    expect((await submit({ ...payload, steps: [{ ...step("a"), depends_on: ["a"] }] })).status).toBe(400);
    expect((await submit({ ...payload, steps: [...["a", "b", "c", "d", "e"].map(step),
      { ...step("f"), depends_on: ["a"] }] })).status).toBe(202);
    await vi.waitFor(async () => expect(await get(payload.operation_id)).toMatchObject({ status: "succeeded", next_step: 6,
      acceptance: Array.from("abcdef", criterion_id => ({ criterion_id, assessment: "answered" })) }));

    const unresolved = randomUUID();
    expect((await submit({ ...payload, operation_id: unresolved, steps: [step("missing"), step("later")] })).status).toBe(202);
    await vi.waitFor(async () => expect(await get(unresolved)).toMatchObject({ status: "failed", stop_reason: "criterion_inconclusive",
      next_step: 1, acceptance: [{ criterion_id: "missing", assessment: "inconclusive", gap: "Read the retry caller." },
        { criterion_id: "later", assessment: "pending" }] }));
    expect(runStep).toHaveBeenCalledTimes(14);

    const history = randomUUID();
    const runId = randomUUID();
    database.sqlite.prepare(`INSERT INTO review_long_tasks
      (namespace, task_id, workspace_id, run_id, config_snapshot, input_digest, plan_json, state, created_at, deadline,
       step_count, next_step, remaining_micros, completed_json)
      VALUES ('test', ?, 'fixture', ?, 'file:fixture', 'legacy', ?, 'succeeded', 0, 1, 1, 1, 0, ?)`)
      .run(history, runId, JSON.stringify({ steps: [{ id: "a", successCriteria: "Verify the old result." }] }),
        JSON.stringify([{ stepId: "a", evidence: { citations: [citation] }, costMicros: 0 }]));
    const journal = ledger.journal({ workspaceId: "fixture", runId });
    await (await journal.begin(1, "long_task_step", model))({ state: "completed", usage: { totalTokens: 0 }, estimatedCostUsd: 0 });
    await (await journal.begin(2, "long_task_step", model))({ state: "interrupted", status: 200 });
    await (await journal.begin(3, "long_task_step", model))({ state: "completed", usage: { totalTokens: 100 } });
    await journal.begin(4, "long_task_step", model);
    await (await journal.begin(5, "long_task_step", model))({ state: "not_sent" });
    expect(await get(history)).toMatchObject({ status: "succeeded", acceptance: [{ criterion_id: "a", assessment: "unassessed" }],
      usage: { attempts: 5, requests: 3, unknown_requests: 1, billable_candidates: 4, requests_with_total_tokens: 2,
        requests_with_estimated_cost: 1, reported_total_tokens: 100, reported_cost_usd: 0, delivery_unknown_requests: 1,
        request_states: { completed: 2, interrupted: 1, not_sent: 1, no_receipt: 1 } } });
  } finally {
    await taskRuntime.close();
    runStep.mockRestore();
    await closeStoreDb(database);
    await rm(scratchRoot, { recursive: true, force: true });
  }
});

import { randomUUID } from "node:crypto";
import { contentHashOf, createMemoryConfigStore } from "@aicr/core";
import type { ModelSpec } from "@aicr/llm";
import { closeStoreDb, createReviewLongTaskStore, createReviewModelRequestStore, createStoreDb } from "@aicr/store";
import { expect, it } from "vitest";
import { createAdminSession } from "../src/admin-auth.js";
import { createObservabilityApi } from "../src/observability-api.js";
import { createReviewLongTaskRuntime } from "../src/review-long-task-runtime.js";

const model: ModelSpec = { providerId: "fixture", modelId: "reader", providerKind: "openai_compatible" };
const citation = { path: "config.ts", start_line: 2, end_line: 2 };

it("keeps historical sequential task receipts readable and redirects new tasks to v2", async () => {
  const database = createStoreDb(":memory:");
  try {
    const queue = createReviewLongTaskStore(database, "test");
    const ledger = createReviewModelRequestStore(database, "test");
    const sessionStore = createMemoryConfigStore();
    const adminAuth = { username: "admin", password: "test-password", sessionTtlSeconds: 60 };
    const session = await createAdminSession({ config: adminAuth, sessions: sessionStore }, adminAuth.username, adminAuth.password);
    const app = createObservabilityApi({ store: database, adminAuth, sessionStore,
      longTasks: createReviewLongTaskRuntime({ queue, ledger }) });
    const url = "/review-long-tasks";
    const headers = { Authorization: `Bearer ${session!.token}`, "Content-Type": "application/json" };
    const submit = (value: object) => app.request(url, { method: "POST", headers, body: JSON.stringify(value) });
    const get = async (id: string) => (await app.request(`${url}/${id}?workspace_id=fixture`, { headers })).json();
    const admission = { objective: "Check historical evidence.", budget_micros: 100_000, timeout_seconds: 60,
      steps: [{ id: "a", instruction: "Check the earlier result.", success_criteria: "Verify the old result." }] };
    const payload = { operation_id: randomUUID(), source_request_id: randomUUID(), workspace_id: "fixture", ...admission };
    const digest = contentHashOf([payload.workspace_id, payload.source_request_id, admission]);
    const history = payload.operation_id;
    const runId = randomUUID();
    database.sqlite.prepare(`INSERT INTO review_long_tasks
      (namespace, task_id, workspace_id, run_id, config_snapshot, input_digest, plan_json, state, created_at, deadline,
       step_count, next_step, remaining_micros, completed_json)
      VALUES ('test', ?, 'fixture', ?, 'file:fixture', ?, ?, 'succeeded', 0, 1, 1, 1, 0, ?)`)
      .run(history, runId, digest, JSON.stringify({ steps: [{ id: "a", successCriteria: "Verify the old result." }] }),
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

    const replay = await submit(payload);
    expect(replay.status).toBe(200);
    expect(await replay.json()).toMatchObject({ status: "succeeded" });
    expect((await submit({ ...payload, objective: "A different objective." })).status).toBe(409);
    const operation = randomUUID();
    const response = await submit({ ...payload, operation_id: operation });
    expect(response.status).toBe(410);
    expect(await response.json()).toEqual({ error: "use_v2" });
    expect(await queue.read(operation, "fixture")).toBeUndefined();
  } finally {
    await closeStoreDb(database);
  }
});

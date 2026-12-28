import { expect, it, onTestFinished, vi } from "vitest";

import { createHost } from "@aicr/plugin-host";
import { createSdkError, digestStructured, ErrorCode, type Call } from "@aicr/plugin-sdk";
import { createTestCall, createTestScope } from "@aicr/plugin-sdk/testing";
import { createSqliteStorageBundle } from "@aicr/plugin-storage-sqlite";
import { ReviewPipeline, type DeliveryRecord, type ReviewDelivery, type ReviewPipelineOptions } from "@aicr/review";

import { configureResultHooks, HOOK_ATTEMPTS } from "../src/bootstrap/result-delivery-hooks.js";

const runId = "run-one";
const workspaceUid = "team";
const destination = "notice";
const deliveryId = runId + ":" + destination;
const key = { collection: "review_delivery", key: deliveryId };
const scope = createTestScope({ workspaceUid, workspaceId: workspaceUid });
const call = createTestCall({ scope, fence: 0 });
const queued = { topic: "review.deliver", key: deliveryId, payload: { workspaceUid, deliveryId }, dueAt: 0 };

async function fixture() {
  const { stateStore, queue, close } = createSqliteStorageBundle({ dbPath: ":memory:" });
  const host = createHost();
  onTestFinished(async () => { await host.dispose(); close(); });
  const hooks = configureResultHooks(host, stateStore, Date.now, undefined, undefined, queue);
  const report = { runId, reportId: "rpt-" + runId, findings: [] };
  const target = { destination, channel: "fixture", externalId: "room" };
  const intent = { id: "sent", targetObject: report.reportId, action: "deliver", destination, digest: "message",
    instanceId: "fixture", contentVersion: "1", idempotencyKey: "one", credentialPurpose: "notify" };
  const delivery: DeliveryRecord = { deliveryId, runId, workspaceUid, target, attempts: 0, updatedAt: 0,
    state: "pending", intent: { ...intent, attempts: 0, storedAt: 0, lastState: "pending" } };
  await stateStore.commit({ preconditions: [], mutations: [
    { ...key, op: "put", value: delivery },
    { collection: "review_run", key: runId, op: "put", value: { workspaceUid, report, status: "completed" } },
  ] }, call);
  const send = vi.fn<ReviewDelivery["send"]>(async (_, current) => ({ operationId: current.operationId,
    id: "delivered", state: "confirmed", digest: intent.digest, at: Date.now() }));
  const plugin: ReviewDelivery = { send, prepare: async () => intent };
  // The seeded report and frozen intent exercise only the delivery worker.
  const pipeline = (options: Partial<ReviewPipelineOptions> = {}) => new ReviewPipeline({
    stateStore, queue, resolveOutputPlugin: () => plugin, resultHooks: hooks, ...options,
  } as ReviewPipelineOptions);
  return { stateStore, queue, hooks, pipeline, send, plugin, delivery,
    read: async () => (await stateStore.read<DeliveryRecord>(key, call))!.value };
}

it.each(["revoke", "abort", "lost lease"])("settles an unsent guarded intent when the final check fails (%s)", async (failure) => {
  const { stateStore, pipeline, send, read } = await fixture();
  let authorized = true;
  const controller = new AbortController();
  const commit = stateStore.commit.bind(stateStore);
  vi.spyOn(stateStore, "commit").mockImplementation(async (change, current) => {
    const receipt = await commit(change, current);
    if (change.mutations.some((step) => step.key === deliveryId && step.op === "put" &&
        (step.value as DeliveryRecord).state === "unknown")) {
      if (failure === "revoke") authorized = false;
      else if (failure === "lost lease") controller.abort(createSdkError(ErrorCode.LostLease, "errors.lease_lost"));
      else controller.abort();
    }
    return receipt;
  });
  const worker = pipeline({ isWorkspaceAuthorized: () => authorized });
  const result = worker.dispatchDelivery(deliveryId, workspaceUid, { ...call, signal: controller.signal });
  if (failure === "revoke") {
    await result;
    expect(await read()).toMatchObject({ state: "rejected", attempts: 0, intent: { attempts: 0, lastState: "rejected" } });
    expect(send).not.toHaveBeenCalled();
    return;
  }
  await expect(result).rejects.toThrow();
  expect(await read()).toMatchObject({ state: "pending", attempts: 0, intent: { attempts: 0, lastState: "pending" } });
  expect(send).not.toHaveBeenCalled();
  await worker.dispatchDelivery(deliveryId, workspaceUid);
  await worker.dispatchDelivery(deliveryId, workspaceUid);
  expect(await read()).toMatchObject({ state: "confirmed", attempts: 1 });
  expect(send).toHaveBeenCalledTimes(1);
});

it("preserves a confirmed receipt when its optional graph lookup fails and never repeats the send", async () => {
  const { pipeline, plugin, send, read } = await fixture();
  const worker = pipeline({ resolveOutputPlugin: () => ({
    ...plugin, async onReceipt() { throw new Error("temporary graph lookup failure"); },
  }) });
  await worker.dispatchDelivery(deliveryId, workspaceUid);
  const record = await read();
  expect(record).toMatchObject({ state: "confirmed", reasonCode: "receipt_metadata_failed",
    attempts: 1, receipt: { id: "delivered", state: "confirmed" } });
  expect(await worker.dispatchDelivery(deliveryId, workspaceUid)).toEqual(record);
  expect(send).toHaveBeenCalledTimes(1);
});

it("does not clear the unknown guard when the provider already started", async () => {
  const { pipeline, plugin, read } = await fixture();
  const send = vi.fn(async () => { throw new Error("connection lost"); });
  const worker = pipeline({ resolveOutputPlugin: () => ({ ...plugin, send }) });
  await expect(worker.dispatchDelivery(deliveryId, workspaceUid)).rejects.toThrow("connection lost");
  expect(await read()).toMatchObject({ state: "unknown", attempts: 1 });
  await worker.dispatchDelivery(deliveryId, workspaceUid);
  expect(send).toHaveBeenCalledTimes(1);
});

it("allows manual lane recovery only for the exact dead-lettered job, preserving uncertain writes", async () => {
  const { queue, stateStore, hooks } = await fixture();
  await queue.enqueue(queued, call);
  const lease = (await queue.claim({ holderId: "first", ttlMs: 60_000 }, call))!;
  const { leaseId, holderId, fence } = lease;
  const leased: Call = { ...call, fence, queueLease: { jobId: lease.job.jobId, leaseId, holderId, fence } };
  const attempt = { collection: HOOK_ATTEMPTS, key: runId + ":interrupted" };
  const open = { collection: "review_hook_open", key: runId + ":" + digestStructured(destination) };
  await stateStore.commit({ preconditions: [], mutations: [
    { ...attempt, op: "put", value: { state: "started", operation: "delivery.send", runId, workspaceUid, destination } },
    { ...open, op: "put", value: { key: attempt.key, job: digestStructured(lease.job.jobId) } },
  ] }, leased);
  await queue.enqueue({ ...queued, key: deliveryId + ":image" }, call);
  const sibling = (await queue.claim({ holderId: "second", ttlMs: 60_000 }, call))!;
  await queue.deadLetter({ leaseId: sibling.leaseId, fence: sibling.fence, reasonCode: "fixture" }, call);
  await expect(hooks.recover(runId, destination, call)).rejects.toThrow("errors.hook_attempt_in_progress");
  await queue.deadLetter({ leaseId, fence, reasonCode: "fixture" }, leased);
  const other = createTestCall({ scope: createTestScope({ workspaceId: "other", workspaceUid: "other" }) });
  await expect(hooks.recover(runId, destination, other)).rejects.toThrow("errors.hook_attempt_in_progress");
  await hooks.recover(runId, destination, call);
  expect(await stateStore.read(open, call)).toBeNull();
  expect((await stateStore.read(attempt, call))?.value).toMatchObject({
    state: "interrupted", outcome: { state: "unknown" },
  });
});

it("quarantines missing result policy before model use and leaves the run eligible for retry", async () => {
  const { queue, stateStore, pipeline } = await fixture();
  const run = { collection: "review_run", key: runId };
  await stateStore.commit({ preconditions: [], mutations: [
    { ...run, op: "put", value: { workspaceUid, runId, status: "queued",
      resultHooks: { generation: "removed", revision: "old" } } },
  ], outbox: [{ topic: "review.execute", key: "exec:" + runId, dueAt: 0,
    payload: { workspaceUid, runId, deadlineAt: Date.now() + 60_000 } }] }, call);
  const worker = pipeline({ modelProvider: {} as ReviewPipelineOptions["modelProvider"] });
  await worker.processNextJob("test");
  expect((await stateStore.read(run, call))?.value).toMatchObject({ status: "queued" });
  expect((await queue.inspect!({ workspaceUid, status: "dead" }, call)).items).toMatchObject([
    { attempts: 1, lastReason: "errors.review_hook_generation_unavailable" },
  ]);
});

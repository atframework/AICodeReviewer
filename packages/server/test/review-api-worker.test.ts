import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp } from "node:fs/promises";
import { createServer } from "node:http";
import { join, resolve } from "node:path";

import { closeStoreDb, createReviewApiRequestStore, createStoreDb } from "@aicr/store";
import { expect, it, vi } from "vitest";

import { createReviewApiWorker } from "../src/review-api-worker.js";
import type { ReviewOrchestrationResult } from "../src/review-orchestrator.js";

const namespace = "fixture";
const channel = "review-report";
type WorkerOptions = Parameters<typeof createReviewApiWorker>[0];
const model = { providerId: "fake-server", modelId: "test-review" };
const summary = { markdown: "Bounded review result." };
const outputState = { problems: [], summaries: [summary], contextRequests: [] };
const event = { triggerName: "machine-fixture", provider: "gitea" as const, targetKind: "commit" as const,
  workspaceId: "payments", repoRef: "acme/payments", author: {}, reason: "api" };

function output(status: ReviewOrchestrationResult["status"]): ReviewOrchestrationResult {
  return { status, sourceRoot: "", changedFiles: ["code.ts"], fetchedFiles: [], diffFileCount: 1,
    promptTokenEstimate: 12, problemCount: 0, summaryCount: 1, contextRequestCount: 0, dispatchCount: 0, model,
    preparedPrompt: { reviewEvent: event, sourceRoot: "", changedPaths: ["code.ts"], taskContext: "",
      discovery: { instructions: [], skills: [], droppedRefs: [], conflicts: [] },
      prompt: { systemPrompt: "", tokenEstimate: 0, repoInstructionSummaries: [], activeSkillSummaries: [],
        loadedInstructionRefs: [], activatedSkillRefs: [], droppedInstructionRefs: [], conflicts: [] } },
    outputState, dispatchResults: [], llmResult: { ...model, content: "", raw: null,
      usage: { promptTokens: 12, completionTokens: 4, totalTokens: 16 } }, scrubMatches: [], requestCount: 1 };
}

async function fixture(dryRun = false) {
  const root = resolve("build/tmp/review-api-worker-test");
  await mkdir(root, { recursive: true });
  const directory = await mkdtemp(join(root, "fixture-"));
  const path = join(directory, "api.sqlite");
  const database = createStoreDb(path);
  const store = createReviewApiRequestStore(database);
  const input = { version: 1, trigger: event.triggerName, repoRef: event.repoRef, target: { kind: "branch", name: "main" }, dryRun };
  const reserved = await store.reserve({ namespace, definitionId: event.workspaceId, principalId: "principal", keyId: "key",
    idempotencyKey: randomUUID(), digest: "fixture", input, leaseMs: 10_000, owner: "resolver" });
  if (reserved.kind !== "reserved") throw new Error("The fixture did not create a request.");
  const { requestId } = reserved.request;
  await store.finishResolution(namespace, requestId, reserved.lease, { kind: "accepted", snapshotId: "fixed-generation",
    resolution: { publicTarget: { head: "fixed" }, executionTarget: { head: "fixed" },
      source: { trigger: input.trigger, repoRef: input.repoRef, vcs: "git",
        resolution: { kind: "legacy_binding", definitionId: event.workspaceId } } } });
  return { path, database, store, requestId,
    read: () => store.read(namespace, requestId),
    expire: () => database.sqlite.prepare("UPDATE review_api_requests SET lease_until = 0 WHERE request_id = ?").run(requestId) };
}

it("recovers a lost report response from a restarted store and sends the report only once", async () => {
  const saved = await fixture();
  const received: { id: number; body: string }[] = [];
  const receiver = createServer(async (req, res) => {
    if (req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(received));
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk as Buffer));
    const body = (JSON.parse(Buffer.concat(chunks).toString()) as { body: string }).body;
    const report = { id: 1, body };
    received.push(report);
    res.writeHead(201, { "Content-Type": "application/json" }).end(JSON.stringify(report));
  });
  await new Promise<void>(ready => receiver.listen(0, "127.0.0.1", ready));
  const address = receiver.address();
  if (!address || typeof address === "string") throw new Error("Expected a listener address.");
  const reportUrl = `http://127.0.0.1:${address.port}/api/v1/repos/acme/payments/issues`;
  const sent = Promise.withResolvers<void>();
  const requests: string[] = [];
  let analyses = 0;
  const run: WorkerOptions["execute"] = async (request, execution) => {
    requests.push(request.runId!);
    if (!execution.resumePublication) {
      analyses += 1;
      await execution.onAnalysisComplete(outputState);
    } else {
      expect(execution.resumePublication.summaries).toEqual([summary]);
    }
    const recovery = execution.publicationRecovery;
    await recovery.onChannelStart?.(channel);
    const result = await recovery.remote!.run(channel, "summary", () => recovery.remote!.fetch(channel, "summary", "gitea",
      async (url, init) => {
        const response = await fetch(url, init);
        if (analyses === 1 && requests.length === 1 && init?.method === "POST") {
          sent.resolve();
          await new Promise<void>(resolve => execution.signal.addEventListener("abort", () => resolve(), { once: true }));
          execution.signal.throwIfAborted();
        }
        return response;
      }, reportUrl, { method: "POST", body: JSON.stringify({ body: summary.markdown }) }));
    await recovery.onChannelResult?.({ channel, status: "published", externalId: String((await result.json() as { id: number }).id) }, "summary");
    return output("published");
  };
  const first = createReviewApiWorker({ namespace, store: saved.store, authorized: async () => true, execute: run });
  try {
    const firstRun = first.tick();
    await Promise.race([sent.promise, firstRun.then(() => { throw new Error("The first run failed before sending."); })]);
    await first.close();
    const pending = await saved.read();
    expect(pending).toMatchObject({ state: "publishing", publication: { receipts: [{ status: "unknown" }],
      remote: { operations: [{ status: "unknown" }] } } });
    saved.expire();
    const reopened = createStoreDb(saved.path);
    try {
      const store = createReviewApiRequestStore(reopened);
      const second = createReviewApiWorker({ namespace, store, authorized: async () => true, execute: run });
      await second.tick();
      await second.close();
      expect(await saved.read()).toMatchObject({ state: "succeeded", runId: pending?.runId, executionAttempts: 2,
        publication: { receipts: [{ status: "published", externalId: "1" }], remote: { operations: [{ status: "confirmed" }] } } });
      expect(analyses).toBe(1);
      expect(received).toHaveLength(1);
      expect(new Set(requests).size).toBe(1);
    } finally {
      await closeStoreDb(reopened);
    }
  } finally {
    await first.close();
    receiver.closeAllConnections();
    await new Promise<void>(done => receiver.close(() => done()));
    await closeStoreDb(saved.database);
  }
});

it.each(["queued_revoke", "running_revoke", "running_cancel", "dry_run"] as const)(
  "enforces %s before any publication",
  async scenario => {
    const saved = await fixture(scenario === "dry_run");
    let authorized = scenario !== "queued_revoke";
    const analysis = vi.fn<WorkerOptions["execute"]>(async (_request, execution) => {
      if (scenario === "running_revoke") authorized = false;
      if (scenario === "running_cancel") await saved.store.cancelExecution(namespace, saved.requestId, event.workspaceId, "principal");
      await execution.onAnalysisComplete(outputState);
      return output("dry_run");
    });
    const worker = createReviewApiWorker({ namespace, store: saved.store, authorized: async () => authorized, execute: analysis });
    try {
      await worker.tick();
      if (scenario === "dry_run") {
        expect(await saved.read()).toMatchObject({ state: "succeeded", publication: {
          dryRunResult: { summary: summary.markdown, request_count: 1, total_tokens: 16 },
        } });
      } else {
        expect(await saved.read()).toMatchObject({ state: "cancelled", publication: null,
          ...(scenario === "running_cancel" ? {} : { errorCode: "authorization_revoked" }) });
      }
      expect(analysis).toHaveBeenCalledTimes(scenario === "queued_revoke" ? 0 : 1);
    } finally {
      await worker.close();
      await closeStoreDb(saved.database);
    }
  },
);

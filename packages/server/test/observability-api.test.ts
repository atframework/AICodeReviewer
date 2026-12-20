import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdirSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { createReviewApiRequestStore, createSearchObservationStore, createStoreDb, closeStoreDb, type StoreDb, softDeleteMissingProjects } from "@aicr/store";
import { createSpecialistShadowStore, insertReviewRun, insertWebhookEvent } from "@aicr/store";
import type { ObservabilityApiOptions } from "../src/observability-api.js";
import { createObservabilityApi } from "../src/observability-api.js";
import { createLiveRunRegistry } from "../src/live-runs.js";
import { createTgrepIndexMetrics } from "../src/metrics.js";
import { createSearchWindowReader } from "../src/search-observation-route.js";
import type { AdminAuthConfig } from "../src/admin-auth.js";
import {
  computeSourceKey,
  computeStreamId,
  createMemoryAutoCommitStore,
  createMemoryConfigStore,
  resolveHistoryRetention,
} from "@aicr/core";

import { createAdminSession, type AdminAuthContext } from "../src/admin-auth.js";

let tmpDir: string;
let store: StoreDb;
let sessionStore: ReturnType<typeof createMemoryConfigStore>;
let app: ReturnType<typeof createObservabilityApi>;
let authToken: string;

const ADMIN_CONFIG: AdminAuthConfig = {
  username: "admin",
  password: "test-password",
  sessionTtlSeconds: 3600,
};

beforeEach(async () => {
  tmpDir = join(tmpdir(), `aicr-api-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(tmpDir, { recursive: true });
  store = createStoreDb(join(tmpDir, "test.db"));

  sessionStore = createMemoryConfigStore();
  const options: ObservabilityApiOptions = {
    store,
    adminAuth: ADMIN_CONFIG,
    sessionStore,
  };

  app = createObservabilityApi(options);

  const authContext: AdminAuthContext = { config: ADMIN_CONFIG, sessions: sessionStore };
  const session = await createAdminSession(authContext, "admin", "test-password");
  authToken = session!.token;
});

afterEach(() => {
  closeStoreDb(store);
  if (existsSync(tmpDir)) {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

async function fetchApi(path: string, init?: RequestInit): Promise<Response> {
  const url = "http://localhost" + path;
  return app.fetch(new Request(url, {
    ...init,
    headers: {
      ...init?.headers,
      ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
    },
  }));
}

describe("observability API", () => {
  it("serves code search metrics with process scope and authentication", async () => {
    expect((await fetchApi("/stats/search")).status).toBe(503);
    const search = createTgrepIndexMetrics();
    search.lookup("hit");
    search.lookup("miss");
    app = createObservabilityApi({ store, adminAuth: ADMIN_CONFIG, sessionStore, searchStats: search.snapshot });
    expect((await app.request("/stats/search")).status).toBe(401);
    expect((await fetchApi("/stats/search?mode=process&workspace=alpha")).status).toBe(400);
    expect((await fetchApi("/stats/search?mode=window")).status).toBe(503);
    const result = await fetchApi("/stats/search");
    expect(result.headers.get("Cache-Control")).toBe("no-store");
    expect(await result.json()).toMatchObject({ scope: "process", snapshotHitRate: 0.5, snapshotMissRate: 0.5, cache: null });
  });

  it("serves stored code search data for the requested workspace and UTC window", async () => {
    const observations = createSearchObservationStore(store, "search-fixture");
    const now = Date.now();
    const from = new Date(now - 10_000).toISOString();
    const to = new Date(now - 1000).toISOString();
    try {
      await observations.append([
        { id: "fresh", workspace: "alpha", occurredAt: now - 5000, kind: "lookup_result", outcome: "hit" },
        { id: "stale", workspace: "alpha", occurredAt: now - 5000, kind: "lookup_result", outcome: "ttl" },
        { id: "seed", workspace: "alpha", occurredAt: now - 5000, kind: "incremental", outcome: "seeded", durationMs: 100 },
        { id: "control", workspace: "alpha", occurredAt: now - 5000, kind: "incremental", outcome: "control_full", durationMs: 101 },
        { id: "adaptive", workspace: "alpha", occurredAt: now - 5000, kind: "incremental", outcome: "adaptive_full", durationMs: 190 },
        { id: "update", workspace: "alpha", occurredAt: now - 5000, kind: "incremental", outcome: "published", durationMs: 333 },
        { id: "alpha-hit", workspace: "alpha", occurredAt: now - 10_000, kind: "lookup", outcome: "hit", durationMs: 2 },
        { id: "alpha-miss", workspace: "alpha", occurredAt: now - 2000, kind: "lookup", outcome: "miss", durationMs: 80 },
        { id: "beta-miss", workspace: "beta", occurredAt: now - 6000, kind: "lookup", outcome: "miss" },
        { id: "boundary", workspace: "beta", occurredAt: now - 1000, kind: "lookup", outcome: "hit" },
        { id: "query-a", workspace: "alpha", occurredAt: now - 3000, kind: "query", outcome: "empty", durationMs: 199,
          truncated: false, delivery: { bytes: 30, tokens: 8, retry: "case" },
          plan: { kind: "indexed", total: 11, candidates: 2, noNarrowing: false } },
        { id: "evidence", workspace: "beta", occurredAt: now - 4000, kind: "evidence", outcome: "cited" },
        { id: "bypass", workspace: "beta", occurredAt: now - 4000, kind: "bypass_reason", outcome: "p4" },
      ]);
      app = createObservabilityApi({ store, adminAuth: ADMIN_CONFIG, sessionStore, searchWindow: createSearchWindowReader(observations, () => 30) });
      const path = `/stats/search?${new URLSearchParams({ mode: "window", from, to })}`;
      expect((await app.request(path)).status).toBe(401);
      const response = await fetchApi(path);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(await response.json()).toMatchObject({ scope: "window", collection: "best_effort", lookups: { hit: 1, miss: 2 },
        evaluation: { lookup: { measured: 2, ttl: 1, expiryRate: 0.5 }, incremental: { coverage: 0.25, successRate: 1, fallbackRate: 0, control_full: 1, adaptive_full: 1 } },
        fullStrategyLatency: { samples: 2 },
        incrementalLatency: { p50Ms: 500, samples: 1 }, seedLatency: { samples: 1 },
        workspaces: { ids: ["alpha", "beta"], truncated: false }, queries: { empty: 1 },
        delivery: { measured: 1, firstKnown: 1, firstMatched: 0, recovered: 0, retries: 1,
          bytes: 30, tokens: 8, reads: 1, cited: 1, tracked: 1, bypass: { p4: 1 } },
        latestEventAt: now - 2000, planCoverage: 1, candidateFileRate: 2 / 11, queryLatency: { p50Ms: 500, p95Ms: 500 } });
      expect(await (await fetchApi(`${path}&workspace=beta`)).json()).toMatchObject({ window: { workspace: "beta" },
        lookups: { hit: 0, miss: 1 }, candidates: 0, snapshotMissRate: 1, queryMatchRate: null,
        delivery: { measured: 0, firstKnown: 0, retries: 0, cited: 1 } });
      expect(await (await fetchApi(`${path}&workspace=empty`)).json()).toMatchObject({ latestEventAt: null, snapshotHitRate: null });
      expect(await observations.recordCapacity({ id: "capacity-alpha", workspace: "alpha", readySnapshots: 2, expiredSnapshots: 1,
        complete: true, bytes: { checkout: 12n, index: 3n, residual: 1n } }, 60000)).toBe(true);
      const capacityPath = `/stats/search?${new URLSearchParams({ mode: "window", from, to: new Date(Date.now() + 3000).toISOString() })}`;
      expect(await (await fetchApi(`${capacityPath}&workspace=alpha`)).json()).toMatchObject({ currentCache: { expiredSnapshots: 1 }, capacityHistory: {
        intervalSeconds: 3600, truncated: false, buckets: [{ roots: 1, measuredRoots: 1, incompleteRoots: 0,
          readySnapshots: 2, expiredSnapshots: 1, bytes: { checkout: "12", index: "3", residual: "1" } }],
      } });
      expect(await (await fetchApi(`${capacityPath}&workspace=beta`)).json()).toMatchObject({ capacityHistory: { buckets: [] } });
      expect((await fetchApi("/stats/search?mode=window&from=2026-02-30T00%3A00%3A00Z")).status).toBe(400);
      await observations.close();
      expect((await fetchApi(path)).status).toBe(503);
    } finally {
      await observations.close();
    }
  });
  it("authenticates termination and records cancellation only once", async () => {
    const { createReviewCancellationService } = await import("../src/review-cancellation.js");
    await insertReviewRun(store, { id: "operator-run", eventId: "e", workspaceId: "ws", triggerName: "git",
      repoRef: "org/service", provider: null, providerModel: null, status: "analyzing" });
    app = createObservabilityApi({ store, adminAuth: ADMIN_CONFIG, sessionStore,
      cancellation: createReviewCancellationService({ store, imNamespace: "ns" }) });
    expect((await app.request("/runs/operator-run/cancel", { method: "POST" })).status).toBe(401);
    expect((await fetchApi("/runs/operator-run/cancel", { method: "POST" })).status).toBe(200);
    expect((await fetchApi("/runs/operator-run/cancel", { method: "POST" })).status).toBe(409);
  });
  it("cancels durable API requests by request or run and leaves publication reconciliation pending", async () => {
    const { createReviewCancellationService } = await import("../src/review-cancellation.js");
    const requests = createReviewApiRequestStore(store);
    const namespace = "fixture";
    const accept = async (key: string) => {
      const holder = await requests.reserve({ namespace, definitionId: "ws", principalId: "ci", keyId: "token",
        idempotencyKey: key, digest: key, input: {}, owner: "admission", leaseMs: 30_000 });
      if (holder.kind !== "reserved") throw new Error("Expected a fresh reservation.");
      const id = holder.request.requestId;
      await requests.finishResolution(namespace, id, holder.lease, { kind: "accepted", snapshotId: null, resolution: {} });
      return id;
    };
    const abort = vi.fn(() => true);
    app = createObservabilityApi({ store, adminAuth: ADMIN_CONFIG, sessionStore,
      cancellation: createReviewCancellationService({ store, imNamespace: namespace, cancelRunningRun: abort,
        reviewApi: { namespace, store: requests } }) });
    const queued = await accept("queued");
    const route = `/review-api/requests/${queued}/cancel`;
    expect((await app.request(route, { method: "POST" })).status).toBe(401);
    expect((await fetchApi(route, { method: "POST" })).status).toBe(200);
    expect(await requests.claimExecution(namespace, queued, "worker", 30_000)).toBeNull();
    expect((await fetchApi(route, { method: "POST" })).status).toBe(409);

    const running = await accept("running");
    const claimed = await requests.claimExecution(namespace, running, "worker", 30_000);
    expect((await fetchApi(`/runs/${claimed!.runId}/cancel`, { method: "POST" })).status).toBe(200);
    expect(await requests.renewExecution(namespace, running, claimed!.lease!, 30_000)).toBeNull();
    expect(abort).toHaveBeenCalledExactlyOnceWith(claimed!.runId);

    const publishing = await accept("publishing");
    const publishLease = (await requests.claimExecution(namespace, publishing, "worker", 30_000))!.lease!;
    const checkpoint = { receipts: ["existing"] };
    await requests.startPublishing(namespace, publishing, publishLease, checkpoint);
    const pending = await fetchApi(`/review-api/requests/${publishing}/cancel`, { method: "POST" });
    expect(pending.status).toBe(202);
    expect(await pending.json()).toMatchObject({ status: "cancel_pending" });
    expect(await requests.read(namespace, publishing)).toMatchObject({ state: "publishing", publication: checkpoint,
      lease: publishLease, cancelRequestedAt: expect.any(Number) });
    expect(abort).toHaveBeenCalledTimes(1);
  });
  it("returns bounded run/event pages with a lookahead and stable timestamp ties", async () => {
    const now = new Date();
    for (let i = 0; i < 25; i++) {
      await insertReviewRun(store, { id: `page-${String(i).padStart(2, "0")}`, eventId: "evt", workspaceId: "ws", triggerName: "github",
        provider: "test", providerModel: "test", status: "succeeded", startedAt: now });
      await insertWebhookEvent(store, { decision: "queued", reason: `event-${i}`, receivedAt: now });
    }
    for (const endpoint of ["runs", "events"]) {
      const first = await (await fetchApi(`/${endpoint}?page=1&limit=20`)).json();
      const second = await (await fetchApi(`/${endpoint}?page=2&limit=20`)).json();
      expect(first.items).toHaveLength(20);
      expect(first.hasMore).toBe(true);
      expect(second.items).toHaveLength(5);
      expect(second.hasMore).toBe(false);
      expect(new Set([...first.items, ...second.items].map((item: { id: string | number }) => item.id)).size).toBe(25);
      expect(await (await fetchApi(`/${endpoint}?page=3&limit=20`)).json()).toMatchObject({ items: [], hasMore: false });
      expect((await fetchApi(`/${endpoint}?page=-1`)).status).toBe(400);
      expect((await fetchApi(`/${endpoint}?page=1.5`)).status).toBe(400);
      expect(Array.isArray(await (await fetchApi(`/${endpoint}?limit=5`)).json())).toBe(true);
    }
  });

  it("runs history maintenance before reads without failing them, and bounds Queue pages by the retention policy", async () => {
    const maintenance = vi.fn(() => Promise.resolve());
    const batches = createMemoryAutoCommitStore();
    const now = Date.now();
    const seal = async (batchId: string, createdAt: number, terminal: "completed" | "running") => {
      const scopeRef = `refs/heads/${batchId}`;
      const sourceNamespace = "https://git.example.com/org/repo";
      const snapshot = {
        v: 1 as const, vcs: "git" as const, sourceNamespace, revision: "A1",
        fields: {
          authorName: { status: "known" as const, value: "dev" },
          authorEmail: { status: "known" as const, value: "dev@example.com" },
        },
        command: "git log", observedAt: createdAt, rulesVersion: "rules-v1",
        sourceKey: computeSourceKey(sourceNamespace, { vcs: "git", authorName: "dev", authorEmail: "dev@example.com" }),
        status: "known" as const,
      };
      const accepted = await batches.acceptReceipt({
        deliveryKey: `delivery-${batchId}`, workspaceId: "ws", triggerName: "gitea", provider: "gitea", vcs: "git",
        sourceNamespace, scopeRef, historyGeneration: 0,
        coverage: { kind: "range", base: "A0", head: "A1" }, envelope: { ref: scopeRef },
        delaySeconds: 0, policyVersion: "pol-1", now: createdAt,
      });
      const streamId = computeStreamId(accepted.receipt);
      await batches.applyMetadataPage({ streamId, receiptId: accepted.receipt.receiptId,
        members: [{ revision: "A1", orderKey: "000000000001", parents: [], sourceSnapshot: snapshot }], now: createdAt });
      const member = (await batches.readPendingMembers(streamId, null, 1)).items[0]!;
      await batches.applyExclusionVerdicts({ streamId,
        verdicts: [{ memberId: member.memberId, state: "allowed", policyVersion: "pol-1" }], now: createdAt });
      const reservation = await batches.acquireStreamReservation(streamId, "test", 60_000, createdAt);
      expect(await batches.sealBatch({ streamId, reservationToken: reservation!.token,
        expectedStreamVersion: reservation!.version, batchId, runId: `run-${batchId}`,
        members: [{ memberId: member.memberId, revision: "A1", sourceKey: snapshot.sourceKey }],
        base: "A0", head: "A1", sourceKey: snapshot.sourceKey,
        exclusionPolicyVersion: "rules-v1", configPolicyVersion: "pol-1", maxAttempts: 2, now: createdAt,
      })).toEqual({ kind: "sealed" });
      const claimed = await batches.claimDispatch(createdAt, "test", 1);
      await batches.confirmDispatch(batchId, claimed[0]!.claimToken, createdAt);
      const token = await batches.startBatchExecution(batchId, "test", 60_000, createdAt, { global: 10, workspace: 1 });
      if (terminal === "completed") await batches.completeBatch(batchId, token!, { outcome: "completed" }, createdAt);
      else await batches.checkpointBatchExecution(batchId, token!, {
        phase: "publication_pending",
        publication: {
          output: { problems: [], summaries: [{ markdown: "private analysis payload" }] },
          receipts: [{ channel: "report", status: "unknown", attempts: 1, updatedAt: createdAt }],
          remote: { version: 1, operations: [{ id: "a".repeat(64), channel: "report", call: "summary:0",
            strategy: "marker", status: "unknown", target: "https://private.test/report", scope: "https://private.test",
            attempts: 1, reconciliations: 2, firstAttemptAt: createdAt, updatedAt: createdAt,
          }] },
        },
      }, createdAt);
    };
    await seal("queue-aged-out", now - 400 * 86_400_000, "completed");
    await seal("queue-overflow", now - 1000, "completed");
    await seal("queue-kept", now, "completed");
    await seal("queue-active", now, "running");

    const historyApp = createObservabilityApi({
      store, adminAuth: ADMIN_CONFIG, sessionStore, autoCommitStore: batches,
      historyRetention: () => resolveHistoryRetention({ queue: { max_count: 1, max_age_months: 6 } }),
      beforeHistoryRead: maintenance,
    });
    const fetchHistory = (path: string) => historyApp.fetch(new Request(`http://localhost${path}`, {
      headers: { Authorization: `Bearer ${authToken}` },
    }));

    const completed = await (await fetchHistory("/auto-commit/batches?status=completed&limit=10&page=1")).json();
    // Only the newest terminal batch inside the age window survives the policy;
    // the aged-out and over-count rows are invisible without any deletion.
    expect(completed.items.map((item: { batchId: string }) => item.batchId)).toEqual(["queue-kept"]);
    expect(completed.hasMore).toBe(false);
    const running = await (await fetchHistory("/auto-commit/batches?status=running&limit=10&page=1")).json();
    expect(running.items.map((item: { batchId: string }) => item.batchId)).toEqual(["queue-active"]);
    expect(running.items[0].publications).toEqual([{ channel: "report", status: "unknown", attempts: 1, updatedAt: now }]);
    expect(JSON.stringify(running)).not.toContain("private analysis payload");
    expect(JSON.stringify(running)).not.toContain("private.test");
    expect(running.items[0].publicationOperations).toEqual([expect.objectContaining({ channel: "report", strategy: "marker", status: "unknown", attempts: 1, reconciliations: 2 })]);
    expect(completed.items[0].publications).toEqual([]);
    expect(maintenance).toHaveBeenCalledTimes(2);

    // The same hook guards Recent Runs and Events; a sweep failure degrades to
    // a warn log instead of failing the bounded read.
    maintenance.mockRejectedValue(new Error("sweep backend unavailable"));
    for (const path of ["/runs?page=1&limit=5", "/events?page=1&limit=5", "/auto-commit/batches?status=completed&limit=10&page=1"]) {
      const response = await fetchHistory(path);
      expect(response.status).toBe(200);
    }
    expect(maintenance).toHaveBeenCalledTimes(5);
  });

  it("exposes admin cancel/requeue/re-review operations with conflict handling", async () => {
    const batches = createMemoryAutoCommitStore();
    const now = Date.now();
    // Seal one running batch through the store contract.
    const sourceNamespace = "https://git.example.com/org/repo";
    const snapshot = {
      v: 1 as const, vcs: "git" as const, sourceNamespace, revision: "A1",
      fields: {
        authorName: { status: "known" as const, value: "dev" },
        authorEmail: { status: "known" as const, value: "dev@example.com" },
      },
      command: "git log", observedAt: now, rulesVersion: "rules-v1",
      sourceKey: computeSourceKey(sourceNamespace, { vcs: "git", authorName: "dev", authorEmail: "dev@example.com" }),
      status: "known" as const,
    };
    const accepted = await batches.acceptReceipt({
      deliveryKey: "delivery-ops", workspaceId: "ws", triggerName: "gitea", provider: "gitea", vcs: "git",
      sourceNamespace, scopeRef: "refs/heads/main", historyGeneration: 0,
      coverage: { kind: "range", base: "A0", head: "A1" }, envelope: { ref: "refs/heads/main" },
      delaySeconds: 0, policyVersion: "pol-1", now,
    });
    const streamId = computeStreamId(accepted.receipt);
    await batches.applyMetadataPage({ streamId, receiptId: accepted.receipt.receiptId,
      members: [{ revision: "A1", orderKey: "000000000001", parents: [], sourceSnapshot: snapshot }], now });
    const member = (await batches.readPendingMembers(streamId, null, 1)).items[0]!;
    await batches.applyExclusionVerdicts({ streamId,
      verdicts: [{ memberId: member.memberId, state: "allowed", policyVersion: "pol-1" }], now });
    const reservation = await batches.acquireStreamReservation(streamId, "test", 60_000, now);
    await batches.sealBatch({ streamId, reservationToken: reservation!.token,
      expectedStreamVersion: reservation!.version, batchId: "batch-ops", runId: "run-ops-1",
      members: [{ memberId: member.memberId, revision: "A1", sourceKey: snapshot.sourceKey }],
      base: "A0", head: "A1", sourceKey: snapshot.sourceKey,
      exclusionPolicyVersion: "rules-v1", configPolicyVersion: "pol-1", maxAttempts: 2, now,
    });

    await insertReviewRun(store, { id: "run-terminal", eventId: "run-terminal", workspaceId: "ws",
      triggerName: "gitea", repoRef: "org/repo", provider: "test", providerModel: "test",
      status: "failed", startedAt: new Date(), headSha: "A1", targetKind: "commit" });

    const { createReviewCancellationService } = await import("../src/review-cancellation.js");
    const cancellation = createReviewCancellationService({ store, autoCommitStore: batches, imNamespace: "ns" });
    const reReviewCalls: string[] = [];
    const opsApp = createObservabilityApi({
      store, adminAuth: ADMIN_CONFIG, sessionStore,
      cancellation,
      requeueBatch: async (batchId) => {
        const existing = await batches.readBatch(batchId);
        if (existing === undefined) return { status: "not_found" as const, detail: `batch ${batchId} not found` };
        const record = await batches.requeueStalledBatch(batchId, Date.now());
        return record
          ? { status: "requeued" as const, detail: `batch ${batchId} requeued (${record.status})` }
          : { status: "not_queued" as const, detail: `batch ${batchId} is ${existing.status}` };
      },
      reReviewRun: async (runId) => runId === "run-terminal"
        ? { status: "accepted" as const, detail: "started", runId: "run-fresh" }
        : { status: "not_found" as const, detail: `run ${runId} not found` },
    });
    const fetchOps = (path: string) => opsApp.fetch(new Request(`http://localhost${path}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${authToken}` },
    }));

    // Force-cancel a dispatch_pending batch by id.
    const cancel = await fetchOps("/auto-commit/batches/batch-ops/cancel");
    expect(cancel.status).toBe(200);
    expect((await batches.readBatch("batch-ops"))?.status).toBe("skipped");
    // Cancelling again hits the settled guard.
    expect((await fetchOps("/auto-commit/batches/batch-ops/cancel")).status).toBe(409);
    expect((await fetchOps("/auto-commit/batches/batch-missing/cancel")).status).toBe(404);
    // Requeue refuses the now-terminal batch.
    expect((await fetchOps("/auto-commit/batches/batch-ops/requeue")).status).toBe(409);
    expect((await fetchOps("/auto-commit/batches/batch-missing/requeue")).status).toBe(404);

    // Re-review delegates to the wired callback; unknown runs 404.
    const rereview = await fetchOps("/runs/run-terminal/rereview");
    expect(rereview.status).toBe(202);
    expect(await rereview.json()).toMatchObject({ status: "accepted", runId: "run-fresh" });
    expect((await fetchOps("/runs/run-missing/rereview")).status).toBe(404);
    void reReviewCalls;
  });

  it("POST /login returns token on valid credentials", async () => {
    const res = await fetchApi("/login", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "" },
      body: JSON.stringify({ username: "admin", password: "test-password" }),
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.token).toBeDefined();
  });

  it("POST /login rejects invalid credentials", async () => {
    const res = await fetchApi("/login", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "" },
      body: JSON.stringify({ username: "admin", password: "wrong" }),
    });
    expect(res.status).toBe(401);
  });

  it("POST /login rate-limits repeated invalid credentials", async () => {
    for (let i = 0; i < 5; i++) {
      const res = await fetchApi("/login", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "", "X-Forwarded-For": "203.0.113.10" },
        body: JSON.stringify({ username: "admin", password: "wrong" }),
      });
      expect(res.status).toBe(401);
    }

    const limited = await fetchApi("/login", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "", "X-Forwarded-For": "203.0.113.10" },
      body: JSON.stringify({ username: "admin", password: "wrong" }),
    });
    expect(limited.status).toBe(429);
  });

  it("GET /stats returns dashboard data", async () => {
    insertReviewRun(store, {
      id: "run-1",
      eventId: "evt",
      workspaceId: "ws-1",
      triggerName: "gitea",
      provider: "openai",
      providerModel: "gpt-4o",
      status: "succeeded",
      startedAt: new Date(),
      durationMs: 1000,
      problemCount: 2,
      llmUsages: [{
        providerId: "openai",
        modelId: "gpt-4o",
        tokensIn: 1000,
        tokensOut: 200,
        tokensTotal: 1200,
        cachedTokens: 600,
      }],
    });

    const queue = createSpecialistShadowStore(store, "test");
    await queue.enqueue("run-1", "ws-1", "digest", "config", "sealed-data", ["migration", "unknown-role"]);
    app = createObservabilityApi({ store, adminAuth: ADMIN_CONFIG, sessionStore, specialistAgents: queue.agents });
    const res = await fetchApi("/stats");
    expect(res.status).toBe(200);
    const data = await res.json();
    const specialists = { assigned: ["migration"], completed: [] };
    expect(data.recentRuns[0].specialistAgents).toMatchObject(specialists);
    const page = await (await fetchApi("/runs?page=1&limit=10")).json();
    expect(page.items[0].specialistAgents).toMatchObject(specialists);
    expect(JSON.stringify(page)).not.toContain("sealed-data");
    expect(data.overview.reviewCount).toBe(1);
    expect(data.overview.cachedTokensInTotal).toBe(600);
    expect(data.overview.cacheCreationTokensTotal).toBe(0);
    expect(data.overview.problemTotal).toBe(2);
    expect(data.today).toBeDefined();
    expect(data.thisWeek).toBeDefined();
    expect(data.thisMonth).toBeDefined();
    expect(data.projects).toBeDefined();
    expect(data.providerModels).toBeDefined();
    expect(data.recentRuns).toBeDefined();
    expect(data.timezone).toBe("UTC");
  });

  it("GET /stats distinguishes time windows when runs span multiple windows", async () => {
    const day = 24 * 60 * 60 * 1000;
    insertReviewRun(store, {
      id: "old-run",
      eventId: "evt-old",
      workspaceId: "ws-1",
      triggerName: "gitea",
      provider: null,
      providerModel: null,
      status: "succeeded",
      startedAt: new Date(Date.now() - 40 * day),
    });
    insertReviewRun(store, {
      id: "today-run",
      eventId: "evt-today",
      workspaceId: "ws-1",
      triggerName: "gitea",
      provider: null,
      providerModel: null,
      status: "succeeded",
      startedAt: new Date(),
    });

    const res = await fetchApi("/stats");
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.overview.reviewCount).toBe(2);
    expect(data.today.reviewCount).toBe(1);
    expect(data.thisMonth.reviewCount).toBe(1);
    expect(data.thisWeek.reviewCount).toBeLessThanOrEqual(data.overview.reviewCount);
  });

  it("GET /stats/projects includes soft-deleted projects marked inactive", async () => {
    insertReviewRun(store, {
      id: "run-1",
      eventId: "evt",
      workspaceId: "ws-1",
      triggerName: "gitea",
      repoRef: "owner/repo",
      provider: null,
      providerModel: null,
      status: "succeeded",
      startedAt: new Date(),
    });

    softDeleteMissingProjects(store, []);

    const res = await fetchApi("/stats/projects");
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.length).toBe(1);
    expect(data[0].workspaceId).toBe("ws-1");
    expect(data[0].isActive).toBe(false);

    const statsRes = await fetchApi("/stats");
    const stats = await statsRes.json();
    expect(stats.overview.reviewCount).toBe(1);
    expect(stats.projects.length).toBe(1);
    expect(stats.recentRuns.length).toBe(1);
  });

  it("GET /stats rejects unauthenticated requests", async () => {
    authToken = "";
    const res = await fetchApi("/stats");
    expect(res.status).toBe(401);
  });

  it("GET /stats/projects returns project list", async () => {
    insertReviewRun(store, {
      id: "run-1",
      eventId: "evt",
      workspaceId: "ws-1",
      triggerName: "gitea",
      provider: null,
      providerModel: null,
      status: "succeeded",
      startedAt: new Date(),
    });

    const res = await fetchApi("/stats/projects");
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.length).toBe(1);
    expect(data[0].workspaceId).toBe("ws-1");
  });

  it("GET /stats/projects rejects invalid since query", async () => {
    const res = await fetchApi("/stats/projects?since=not-a-date");
    expect(res.status).toBe(400);
  });

  it("GET /stats/providers returns provider stats", async () => {
    insertReviewRun(store, {
      id: "run-1",
      eventId: "evt",
      workspaceId: "ws-1",
      triggerName: "gitea",
      provider: "openai",
      providerModel: "gpt-4o",
      status: "succeeded",
      startedAt: new Date(),
      llmUsages: [{
        providerId: "openai",
        modelId: "gpt-4o",
        tokensIn: 100,
        tokensOut: 50,
        tokensTotal: 150,
        cachedTokens: 40,
        cacheCreationTokens: 10,
      }],
    });

    const res = await fetchApi("/stats/providers");
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.length).toBe(1);
    expect(data[0].providerId).toBe("openai");
    expect(data[0].cachedTokensIn).toBe(40);
    expect(data[0].cacheCreationTokens).toBe(10);
  });

  it("GET /stats/providers filters provider stats by since query", async () => {
    insertReviewRun(store, {
      id: "run-old",
      eventId: "evt-old",
      workspaceId: "ws-1",
      triggerName: "gitea",
      provider: "openai",
      providerModel: "gpt-4o",
      status: "succeeded",
      startedAt: new Date("2026-01-01T00:00:00Z"),
      llmUsages: [{
        providerId: "openai",
        modelId: "gpt-4o",
        tokensIn: 100,
        tokensOut: 50,
        tokensTotal: 150,
      }],
    });
    insertReviewRun(store, {
      id: "run-recent",
      eventId: "evt-recent",
      workspaceId: "ws-1",
      triggerName: "gitea",
      provider: "openai",
      providerModel: "gpt-4o",
      status: "succeeded",
      startedAt: new Date("2026-01-03T00:00:00Z"),
      llmUsages: [{
        providerId: "openai",
        modelId: "gpt-4o",
        tokensIn: 500,
        tokensOut: 200,
        tokensTotal: 700,
      }],
    });

    const since = encodeURIComponent("2026-01-02T00:00:00Z");
    const res = await fetchApi(`/stats/providers?since=${since}`);

    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data).toHaveLength(1);
    expect(data[0].requestCount).toBe(1);
    expect(data[0].tokensTotal).toBe(700);
  });

  it("GET /stats/providers rejects invalid since query", async () => {
    const res = await fetchApi("/stats/providers?since=not-a-date");
    expect(res.status).toBe(400);
  });

  it("GET /runs returns recent runs", async () => {
    insertReviewRun(store, {
      id: "run-1",
      eventId: "evt",
      workspaceId: "ws-1",
      triggerName: "gitea",
      provider: "openai",
      providerModel: "gpt-4o",
      status: "succeeded",
      startedAt: new Date(),
      llmUsages: [{
        providerId: "openai",
        modelId: "gpt-4o",
        tokensIn: 1000,
        tokensOut: 200,
        tokensTotal: 1200,
        cachedTokens: 600,
      }],
    });

    const res = await fetchApi("/runs");
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.length).toBe(1);
    expect(data[0].id).toBe("run-1");
    expect(data[0].llmUsage).toEqual({
      tokensIn: 1000,
      tokensOut: 200,
      tokensTotal: 1200,
      cachedTokens: 600,
      cacheCreationTokens: 0,
    });
  });

  it("GET /runs exposes branch, revision, VCS kind and commit time", async () => {
    const committed = new Date("2026-09-10T08:00:00.000Z");
    insertReviewRun(store, {
      id: "run-vcs",
      eventId: "evt",
      workspaceId: "ws-1",
      triggerName: "gitea",
      provider: "openai",
      providerModel: "gpt-4o",
      status: "succeeded",
      startedAt: new Date(),
      branch: "main",
      headSha: "0123456789abcdef0123456789abcdef01234567",
      vcsKind: "git",
      headCommittedAt: committed,
    });

    const res = await fetchApi("/runs");
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.length).toBe(1);
    expect(data[0].branch).toBe("main");
    expect(data[0].headSha).toBe("0123456789abcdef0123456789abcdef01234567");
    expect(data[0].vcsKind).toBe("git");
    expect(data[0].headCommittedAt).toBe(committed.toISOString());
  });

  it("GET /runs/live returns registry entries with server time", async () => {
    const registry = createLiveRunRegistry();
    const executionId = registry.start({
      runId: "live-1",
      source: "auto_commit",
      provider: "gitea",
      eventName: "push",
      workspaceId: "ws-1",
      triggerName: "nightly",
      repoRef: "org/repo",
      targetKind: "push",
      branch: "main",
      headSha: "0123456789abcdef0123456789abcdef01234567",
      vcsKind: "git",
      modelProviderId: "openai",
      modelId: "gpt-4o",
      agentKind: "opencode",
      attempt: 2,
    });
    registry.update(executionId, {
      phase: "analyzing",
      promptTokenEstimate: 5000,
      headCommittedAt: "2026-09-10T08:00:00.000Z",
      metrics: { promptTokens: 1000, totalTokens: 1200, cachedPromptTokens: 600, requestCount: 3 },
    });
    const liveApp = createObservabilityApi({ store, adminAuth: ADMIN_CONFIG, sessionStore, liveRuns: registry });

    const res = await liveApp.fetch(new Request("http://localhost/runs/live", {
      headers: { Authorization: `Bearer ${authToken}` },
    }));
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.serverTime).toBeDefined();
    expect(data.runs.length).toBe(1);
    expect(data.runs[0].runId).toBe("live-1");
    expect(data.runs[0].executionId).toBe(executionId);
    expect(data.runs[0].workerId).toBe(1);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(data.runs[0].source).toBe("auto_commit");
    expect(data.runs[0].phase).toBe("analyzing");
    expect(data.runs[0].branch).toBe("main");
    expect(data.runs[0].vcsKind).toBe("git");
    expect(data.runs[0].headCommittedAt).toBe("2026-09-10T08:00:00.000Z");
    expect(data.runs[0].attempt).toBe(2);
    expect(data.runs[0].promptTokenEstimate).toBe(5000);
    expect(data.runs[0].metrics).toEqual({ promptTokens: 1000, totalTokens: 1200, cachedPromptTokens: 600, requestCount: 3 });

    registry.finish(executionId);
    const empty = await liveApp.fetch(new Request("http://localhost/runs/live", {
      headers: { Authorization: `Bearer ${authToken}` },
    }));
    expect((await empty.json()).runs).toEqual([]);
  });

  it("GET /runs/live returns an empty list without a registry", async () => {
    const res = await fetchApi("/runs/live");
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.runs).toEqual([]);
    expect(data.serverTime).toBeDefined();
  });

  it("GET /runs/live requires auth", async () => {
    const res = await app.fetch(new Request("http://localhost/runs/live"));
    expect(res.status).toBe(401);
  });

  it("GET /runs clamps invalid limits to the default", async () => {
    for (let i = 0; i < 25; i++) {
      insertReviewRun(store, {
        id: `run-${i}`,
        eventId: `evt-${i}`,
        workspaceId: "ws-1",
        triggerName: "gitea",
        provider: null,
        providerModel: null,
        status: "succeeded",
        startedAt: new Date(Date.now() - i),
      });
    }

    const res = await fetchApi("/runs?limit=not-a-number");
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.length).toBe(20);
  });

  it("GET /events returns recent webhook events newest-first with parsed detail", async () => {
    insertWebhookEvent(store, {
      receivedAt: new Date(1_000),
      provider: "gitea",
      eventName: "pull_request",
      workspaceId: "ws-1",
      triggerName: "gitea-main",
      repoRef: "owent/example",
      targetKind: "pull_request",
      decision: "deferred",
      reason: "execution_window",
      detail: { resumeAt: "2026-09-14T12:00:00.000Z" },
    });
    insertWebhookEvent(store, {
      receivedAt: new Date(2_000),
      provider: "github",
      eventName: "pull_request",
      decision: "rejected",
      reason: "invalid_signature",
    });

    const res = await fetchApi("/events");
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data).toHaveLength(2);
    expect(data[0].provider).toBe("github");
    expect(data[0].decision).toBe("rejected");
    expect(data[0].detail).toBeNull();
    expect(data[1].decision).toBe("deferred");
    expect(data[1].reason).toBe("execution_window");
    expect(data[1].detail).toEqual({ resumeAt: "2026-09-14T12:00:00.000Z" });
  });

  it("GET /events clamps limits like /runs", async () => {
    for (let i = 0; i < 30; i++) {
      insertWebhookEvent(store, {
        receivedAt: new Date(i),
        provider: "gitlab",
        decision: "executed",
      });
    }

    const res = await fetchApi("/events?limit=not-a-number");
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.length).toBe(20);
  });

  it("GET /events requires auth", async () => {
    const res = await app.fetch(new Request("http://localhost/events"));
    expect(res.status).toBe(401);
  });
});

describe("observability API without a stats store (P5 decoupling)", () => {
  it("login/logout and live runs work; stats endpoints report explicit unavailability (A04)", async () => {
    const sessionStoreOnly = createMemoryConfigStore();
    const app = createObservabilityApi({ adminAuth: ADMIN_CONFIG, sessionStore: sessionStoreOnly });
    try {
      const login = await app.request("/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username: "admin", password: "test-password" }),
      });
      expect(login.status).toBe(200);
      const { token } = await login.json() as { token: string };

      const live = await app.request("/runs/live", { headers: { authorization: `Bearer ${token}` } });
      expect(live.status).toBe(200);
      expect(((await live.json()) as { runs: unknown[] }).runs).toEqual([]);

      for (const path of ["/stats", "/stats/projects", "/stats/providers", "/runs", "/events"]) {
        const response = await app.request(path, { headers: { authorization: `Bearer ${token}` } });
        expect([path, response.status]).toEqual([path, 503]);
        const body = await response.json() as { error: string };
        expect(body.error).toBe("stats_unavailable");
      }
    } finally {
      await sessionStoreOnly.close();
    }
  });
});

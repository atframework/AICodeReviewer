import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { contentHashOf, createMemoryConfigStore, type AppConfig } from "@aicr/core";
import {
  closeStoreDb,
  createAgentOrchestrationStore,
  createReviewModelRequestStore,
  createStoreDb,
  insertReviewRun,
  type StoreDb,
} from "@aicr/store";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAdminSession, type AdminAuthConfig } from "../src/admin-auth.js";
import { createAgentOrchestrationRuntime } from "../src/agent-orchestration-runtime.js";
import { createImprovementReportsReader } from "../src/improvement-route.js";
import { createObservabilityApi } from "../src/observability-api.js";

const ADMIN_CONFIG: AdminAuthConfig = {
  username: "admin",
  password: "secret",
  sessionTtlSeconds: 3600,
};

function makeConfig(overrides: {
  modelChain?: string;
  knowledgeDir?: string;
  maxKnowledgeMib?: number;
  workspaces?: string[];
} = {}): AppConfig {
  const instances = Object.fromEntries((overrides.workspaces ?? []).map(id => [id, {}]));
  return {
    llm: {},
    agent: {
      ...(overrides.modelChain || overrides.knowledgeDir || overrides.maxKnowledgeMib !== undefined
        ? {
            improvement_loop: {
              ...(overrides.modelChain ? { model_chain: overrides.modelChain } : {}),
              ...(overrides.knowledgeDir ? { knowledge_dir: overrides.knowledgeDir } : {}),
              ...(overrides.maxKnowledgeMib !== undefined ? { max_knowledge_mib: overrides.maxKnowledgeMib } : {}),
            },
          }
        : {}),
    },
    workspaces: { instances },
  } as unknown as AppConfig;
}

describe("admin improvement reports API", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function setup(options: { config?: AppConfig; withStore?: boolean; actionsEnabled?: boolean } = {}) {
    const dir = await mkdtemp(join(tmpdir(), "aicr-imp-route-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const store: StoreDb | undefined = options.withStore === false ? undefined : createStoreDb(join(dir, "store.sqlite"));
    if (store) cleanups.push(() => closeStoreDb(store));
    const sessionStore = createMemoryConfigStore();
    let activeConfig = options.config ?? makeConfig({
      modelChain: "diagnostic",
      knowledgeDir: "knowledge",
      maxKnowledgeMib: 64,
      workspaces: ["static-ws"],
    });
    const reader = store ? createImprovementReportsReader({
      store,
      namespace: "test",
      baseDir: dir,
      currentConfig: () => activeConfig,
      actionsEnabled: () => options.actionsEnabled ?? true,
    }) : undefined;
    const api = createObservabilityApi({
      ...(store ? { store } : {}),
      ...(reader ? { improvementReports: reader } : {}),
      adminAuth: ADMIN_CONFIG,
      sessionStore,
    });
    const session = await createAdminSession({ config: ADMIN_CONFIG, sessions: sessionStore }, "admin", "secret");
    const headers = { Authorization: `Bearer ${session!.token}` };
    return {
      dir,
      store,
      api,
      headers,
      setConfig(next: AppConfig) { activeConfig = next; },
    };
  }

  it("enforces admin auth and returns 503 when the store is unavailable", async () => {
    const { api, headers } = await setup({ withStore: false });
    const unauth = await api.request("/improvement/reports");
    expect(unauth.status).toBe(401);

    const unavailable = await api.request("/improvement/reports", { headers });
    expect(unavailable.status).toBe(503);
    expect(await unavailable.json()).toMatchObject({ error: "stats_unavailable" });

    const id = contentHashOf(["x"]);
    const detailUnavailable = await api.request(`/improvement/libraries/${id}/issues/${id}`, { headers });
    expect(detailUnavailable.status).toBe(503);
  });

  it("validates query and path parameters", async () => {
    const { api, headers } = await setup();
    for (const url of [
      "/improvement/reports?library=not-hex",
      "/improvement/reports?status=invalid",
      "/improvement/reports?component=unknown",
      "/improvement/reports?sort=weird",
      "/improvement/reports?page=0",
      "/improvement/reports?limit=101",
      `/improvement/reports?q=${"a".repeat(129)}`,
      "/improvement/libraries/bad/issues/bad",
    ]) {
      const response = await api.request(url, { headers });
      expect([url, response.status]).toEqual([url, 400]);
    }
  });

  it("resolves active config, run history, and unmatched libraries while supporting filter, search, sort, pagination and read-only mode", async () => {
    const { dir, store, api, headers, setConfig } = await setup();
    const queue = createAgentOrchestrationStore(store!, "test");
    const root = resolve(dir, "knowledge");
    const staticLib = contentHashOf(["test", root, "static-ws"]);
    const dynamicLib = contentHashOf(["test", root, "dynamic-instance-1"]);
    const archivedLib = contentHashOf(["test", resolve(dir, "old-knowledge"), "legacy-ws"]);

    const openCardId = contentHashOf(["open-card"]);
    const reopenedCardId = contentHashOf(["reopened-card"]);
    const resolvedCardId = contentHashOf(["resolved-card"]);
    const archivedCardId = contentHashOf(["archived-card"]);
    const withdrawnCardId = contentHashOf(["withdrawn-card"]);

    await queue.restoreImprovementLibrary(staticLib, {
      edition: 5,
      overflow: 2,
      reviewNeeded: 1,
      withdrawn: [withdrawnCardId],
      cards: [
        {
          id: openCardId,
          component: "model",
          stage: "request",
          code: "rejected_http_429",
          analysis: "Primary model chain hit rate limit before fallback succeeded.",
          check: "Verify provider RPM budget and fallback order.",
          evidence: "primary: rejected_http_429 (model abcdef123456).",
          count: 7,
          firstAt: 10_000,
          lastAt: 50_000,
          firstRunId: randomUUID(),
          lastRunId: randomUUID(),
          samples: ["primary: rejected_http_429 (model abcdef123456).", "review: rejected_http_429 (model abcdef123456)."],
          notes: [{ analysis: "Burst traffic around release cut.", check: "Check concurrent review spikes." }],
        },
        {
          id: resolvedCardId,
          component: "tool",
          stage: "diff_summary",
          code: "diff_summary_request_limit_exceeded",
          analysis: "Diff summary exceeded 16 requests.",
          check: "Check batch summary chunk size.",
          evidence: "Completed 18 requests.",
          count: 12,
          firstAt: 5_000,
          lastAt: 20_000,
          firstRunId: randomUUID(),
          lastRunId: randomUUID(),
          samples: ["Completed 18 requests."],
          resolution: { at: 25_000, fix: "PR-101", verification: "Replayed large diff fixture." },
        },
      ],
    });

    await queue.restoreImprovementLibrary(dynamicLib, {
      edition: 3,
      overflow: 0,
      cards: [{
        id: reopenedCardId,
        component: "agent",
        stage: "execution",
        code: "unsupported_review_tool",
        analysis: "Built-in worker called an unknown review tool.",
        check: "Audit system prompt tool names.",
        evidence: "unsupported_review_tool occurred 2 time(s).",
        count: 3,
        firstAt: 30_000,
        lastAt: 60_000,
        firstRunId: randomUUID(),
        lastRunId: randomUUID(),
        samples: ["unsupported_review_tool occurred 2 time(s)."],
        resolution: { at: 40_000, fix: "PR-88", verification: "Prompt regression passed." },
        reopenedAt: 60_000,
      }],
    });

    await queue.restoreImprovementLibrary(archivedLib, {
      edition: 1,
      overflow: 0,
      cards: [{
        id: archivedCardId,
        component: "tool",
        stage: "request",
        code: "response_limit",
        analysis: "Response exceeded host byte limit.",
        check: "Check max output size.",
        evidence: "Host reached response byte limit.",
        count: 1,
        firstAt: 1_000,
        lastAt: 2_000,
        firstRunId: randomUUID(),
        lastRunId: randomUUID(),
        samples: ["Host reached response byte limit."],
      }],
    });

    // Attach a retained exported run for dynamicLib so run_history resolves its workspace + repoRef + actionTask.
    const dynTaskId = randomUUID();
    const dynSourceRunId = randomUUID();
    await insertReviewRun(store!, {
      id: dynSourceRunId,
      eventId: "evt-dyn",
      workspaceId: "dynamic-def",
      triggerName: "github-org",
      repoRef: "org/payments",
      status: "succeeded",
      startedAt: new Date(55_000),
      finishedAt: new Date(60_000),
    });
    await queue.submit({
      taskId: dynTaskId,
      runId: dynSourceRunId,
      workspaceId: "dynamic-def",
      snapshot: "snap-1",
      digest: "d1",
      source: { requestId: dynTaskId, runId: dynSourceRunId, revision: "abc" },
      objective: "Review",
      acceptance: [],
      mode: "execute",
      budgetMicros: 100,
      deadline: Date.now() + 60_000,
      maxParallel: 1,
      promptDigest: "p",
      hostedReview: { owner: "review_run" },
      improvement: { library: dynamicLib, promptDigest: "ip" },
    }, {
      version: 1,
      attemptId: "host",
      receiptId: dynTaskId,
      digest: "p",
      plan: { base_version: 0, idempotency_key: "fixed", root_score: 40, root_signals: ["bounded_compare"], nodes: [] },
      routes: {},
    });
    const attemptId = await queue.claimHostedReviewRun({ workspaceId: "dynamic-def", taskId: dynTaskId }, "d1", 1);
    await queue.recordHostedReviewDelivery({ workspaceId: "dynamic-def", taskId: dynTaskId }, attemptId!, "succeeded");
    await queue.reconcileReviewRuns();
    const impClaim = await queue.claimImprovement({ workspaceId: "dynamic-def", taskId: dynTaskId }, 30_000);
    await queue.finishImprovement(impClaim!.run, impClaim!.lease!, "exported");

    const listRes = await api.request("/improvement/reports?limit=2&page=1", { headers });
    expect(listRes.status).toBe(200);
    const body = await listRes.json() as Record<string, unknown>;
    // Never expose host filesystem path for knowledge_dir.
    expect(JSON.stringify(body)).not.toContain(dir);
    expect(body).toMatchObject({
      config: { enabled: true, modelChain: "diagnostic", knowledgeDirConfigured: true, maxKnowledgeMib: 64 },
      quota: { librariesUsed: 3, librariesLimit: 128, maxBytes: 64 * 1024 * 1024 },
      summary: {
        reopenCauses: { new_evidence: 0, verified_scope: 0, unclassified: 1 },
        cards: { total: 4, open: 2, reopened: 1, resolved: 1, withdrawn: 1, overflow: 2, reviewNeeded: 1 },
        jobs: { total: 1, backlogCount: 0, statusCounts: { exported: 1 } },
      },
      total: 4,
      page: 1,
      limit: 2,
      hasMore: true,
    });
    const libraries = body.libraries as Array<{ libraryId: string; label: string; labelSource: string; actionTask: unknown; actionUnavailableReason: string | null }>;
    expect(libraries.find(item => item.libraryId === staticLib)).toMatchObject({
      label: "static-ws", labelSource: "active_config", actionTask: null, actionUnavailableReason: "no_exported_task",
    });
    expect(libraries.find(item => item.libraryId === dynamicLib)).toMatchObject({
      label: "dynamic-def (org/payments)", labelSource: "run_history",
      actionTask: { taskId: dynTaskId, workspaceId: "dynamic-def" }, actionUnavailableReason: null,
    });
    expect(libraries.find(item => item.libraryId === archivedLib)).toMatchObject({
      label: archivedLib.slice(0, 12), labelSource: "unmatched", actionTask: null, actionUnavailableReason: "no_exported_task",
    });

    // Default order: unresolved (open/reopened) by count desc before resolved.
    const items = body.items as Array<{ id: string; status: string }>;
    expect(items.map(item => item.id)).toEqual([openCardId, reopenedCardId]);

    // Filter by status=resolved and sort=last_seen.
    const resolvedOnly = await (await api.request("/improvement/reports?status=resolved", { headers })).json() as { items: Array<{ id: string }> };
    expect(resolvedOnly.items.map(item => item.id)).toEqual([resolvedCardId]);

    // Filter by component=agent and keyword q=payments.
    const searched = await (await api.request("/improvement/reports?component=agent&q=payments", { headers })).json() as { items: Array<{ id: string }> };
    expect(searched.items.map(item => item.id)).toEqual([reopenedCardId]);

    // Single issue detail includes full observations & notes.
    const detailRes = await api.request(`/improvement/libraries/${staticLib}/issues/${openCardId}`, { headers });
    expect(detailRes.status).toBe(200);
    expect(await detailRes.json()).toMatchObject({
      library: { libraryId: staticLib, label: "static-ws", edition: 5 },
      issue: {
        id: openCardId, status: "open", count: 7,
        samples: ["primary: rejected_http_429 (model abcdef123456).", "review: rejected_http_429 (model abcdef123456)."],
        notes: [{ analysis: "Burst traffic around release cut.", check: "Check concurrent review spikes." }],
      },
    });

    // Withdrawn card returns 404 with withdrawn=true.
    const withdrawnDetail = await api.request(`/improvement/libraries/${staticLib}/issues/${withdrawnCardId}`, { headers });
    expect(withdrawnDetail.status).toBe(404);
    expect(await withdrawnDetail.json()).toMatchObject({ error: "not_found", withdrawn: true });

    // Disable improvement_loop: read-only review still works and reports improvement_loop_disabled.
    setConfig(makeConfig({ workspaces: ["static-ws"] }));
    const disabledRes = await (await api.request("/improvement/reports", { headers })).json() as {
      config: { enabled: boolean };
      libraries: Array<{ libraryId: string; actionTask: unknown; actionUnavailableReason: string }>;
    };
    expect(disabledRes.config.enabled).toBe(false);
    expect(disabledRes.libraries.find(item => item.libraryId === dynamicLib)).toMatchObject({
      actionTask: null,
      actionUnavailableReason: "improvement_loop_disabled",
    });
  });

  it.each(["library", "task"])("integrates query results with live %s resolve and withdraw mutations", async route => {
    const dir = await mkdtemp(join(tmpdir(), "aicr-imp-e2e-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const store = createStoreDb(join(dir, "store.sqlite"));
    cleanups.push(() => closeStoreDb(store));
    const queue = createAgentOrchestrationStore(store, "test");
    const ledger = createReviewModelRequestStore(store, "test");
    const scratchRoot = join(dir, "scratch");
    await mkdir(scratchRoot, { recursive: true });
    const knowledgeDir = "knowledge";
    const config = makeConfig({ modelChain: "diagnostic", knowledgeDir, workspaces: ["fixture"] });
    const generation = { snapshotId: "snap-1", config } as Parameters<typeof createAgentOrchestrationRuntime>[0]["config"] extends { admission(): Promise<infer G> } ? G : never;
    const sourceRequestId = randomUUID();
    const sourceRunId = randomUUID();
    let originalSnapshotAvailable = true;

    const runtime = createAgentOrchestrationRuntime({
      queue,
      ledger,
      scratchRoot,
      config: {
        admission: async () => generation,
        resolveGeneration: async () => {
          if (!originalSnapshotAvailable) throw new Error("expired snapshot");
          return generation;
        },
        withAdmissionPin: async (_id: string | null, fn: () => Promise<void>) => fn(),
      } as Parameters<typeof createAgentOrchestrationRuntime>[0]["config"],
      source: async () => ({
        runId: sourceRunId,
        revision: "rev1",
        dryRun: false,
        event: { workspaceId: "fixture" } as never,
        authorized: async () => true,
        vcsFactory: async () => { throw new Error("unused"); },
      }),
      policy: () => ({ enabled: true, mode: "execute", stages: { planner: { model_chain: "plan" } } }),
      model: () => ({
        name: "plan",
        members: [{ providerId: "stub", modelId: "plan-m", providerKind: "openai_compatible", contextWindow: 8192, maxOutputTokens: 512, costInputPerMTok: 1, costOutputPerMTok: 1 }] as never,
        gateway: { complete: async () => { throw new Error("unused"); } } as never,
      }),
      modelPolicy: () => ({ rateLimit: async () => undefined }),
      prompts: async () => ({ planner: "p", step: "s", verify: "v" }),
      sandbox: () => ({ kind: "none" } as never),
      improvement: {
        baseDir: dir,
        namespace: "test",
        prompt: async () => readFile(resolve("prompts/system/agent-improvement-loop.system.md"), "utf8"),
        model: () => ({
          name: "diagnostic",
          members: [{ providerId: "stub", modelId: "diag-m", providerKind: "openai_compatible", contextWindow: 8192, maxOutputTokens: 2048, costInputPerMTok: 1, costOutputPerMTok: 1 }] as never,
          gateway: {
            complete: async (request: { messages: Array<{ content: string }>; beginModelRequest: (m: unknown) => Promise<(r: unknown) => Promise<void>> }) => {
              const finish = await request.beginModelRequest({ providerId: "stub", modelId: "diag-m" });
              await finish({ state: "completed", usage: { promptTokens: 10, completionTokens: 10, totalTokens: 20 } });
              const payload = JSON.parse(request.messages[1]!.content) as { evidence: Array<{ id: string }> };
              return {
                content: JSON.stringify({
                  outcome: "findings",
                  findings: [{
                    id: payload.evidence[0]!.id,
                    analysis: "Planner exited without submitting a plan.",
                    check: "Verify planner prompt tool call.",
                  }],
                }),
              };
            },
          } as never,
        }),
      },
      onError: () => undefined,
    });
    cleanups.push(() => runtime.close());

    const sessionStore = createMemoryConfigStore();
    const reader = createImprovementReportsReader({
      store,
      namespace: "test",
      baseDir: dir,
      currentConfig: () => config,
      actionsEnabled: () => true,
    });
    const api = createObservabilityApi({
      store,
      improvementReports: reader,
      agentOrchestration: runtime,
      adminAuth: ADMIN_CONFIG,
      sessionStore,
    });
    const session = await createAdminSession({ config: ADMIN_CONFIG, sessions: sessionStore }, "admin", "secret");
    const headers = { Authorization: `Bearer ${session!.token}`, "Content-Type": "application/json" };

    // Create a diagnosed & exported task directly via queue + runtime scan.
    const taskId = randomUUID();
    const libId = contentHashOf(["test", resolve(dir, knowledgeDir), "fixture"]);
    const promptDigest = contentHashOf(await readFile(resolve("prompts/system/agent-improvement-loop.system.md"), "utf8"));
    await queue.submit({
      taskId,
      runId: randomUUID(),
      workspaceId: "fixture",
      snapshot: "snap-1",
      digest: "d-e2e",
      source: { requestId: sourceRequestId, runId: sourceRunId, revision: "rev1" },
      objective: "Check",
      acceptance: [{ id: "a1", criterion: "ok" }],
      mode: "execute",
      budgetMicros: 1000,
      deadline: Date.now() + 60_000,
      maxParallel: 1,
      promptDigest: contentHashOf({ planner: "p", step: "s", verify: "v" }),
      improvement: { library: libId, promptDigest },
    });
    const claim = await queue.claim({ workspaceId: "fixture", taskId }, 0, 30_000, () => 10);
    await queue.settle({ workspaceId: "fixture", taskId }, claim!.attempt.id, 0, 0);

    // Wait for background improvement loop to diagnose & export.
    await vi.waitFor(async () => {
      const res = await (await api.request("/improvement/reports", { headers })).json() as { items: Array<{ id: string }>; summary: { jobs: { statusCounts: { exported: number } } } };
      expect(res.items).toHaveLength(1);
      expect(res.summary.jobs.statusCounts.exported).toBe(1);
    }, { timeout: 5_000 });

    const initial = await (await api.request("/improvement/reports", { headers })).json() as {
      items: Array<{ id: string; libraryId: string; edition: number; status: string; actionTask: { taskId: string; workspaceId: string } }>;
    };
    const issue = initial.items[0]!;
    expect(issue.status).toBe("open");
    expect(issue.actionTask).toEqual({ taskId, workspaceId: "fixture" });

    originalSnapshotAvailable = false;
    const libraryIssue = `/improvement/libraries/${issue.libraryId}/issues/${issue.id}`;
    const closeRequest = { method: "POST", headers, body: JSON.stringify({ expected_edition: issue.edition,
      reason: "The retained receipts cannot identify the cause." }) };
    expect((await api.request(`${libraryIssue}/close`, { ...closeRequest, headers: { "Content-Type": "application/json" } })).status).toBe(401);
    expect((await api.request(`${libraryIssue}/close`, closeRequest)).status).toBe(202);
    await vi.waitFor(async () => {
      const detail = await (await api.request(libraryIssue, { headers })).json();
      expect(detail).toMatchObject({ issue: { status: "closed", closureReason: "The retained receipts cannot identify the cause." },
        library: { edition: issue.edition + 1, pendingExport: false } });
      const edition = String(issue.edition + 1).padStart(10, "0");
      expect(await readFile(resolve(dir, knowledgeDir, libId, edition, "INDEX.md"), "utf8")).toContain("· closed");
    }, { timeout: 5_000 });
    const active = await (await api.request("/improvement/reports?status=active", { headers })).json();
    expect(active).toMatchObject({ items: [], summary: { cards: { closed: 1, resolved: 0 } } });
    expect((await api.request(`${libraryIssue}/close`, closeRequest)).status).toBe(202);
    originalSnapshotAvailable = route === "task";

    // Resolve using the exact actionTask + edition discovered from the reports endpoint.
    const resolveRes = await api.request(
      route === "library" ? `${libraryIssue}/resolve` :
      `/review-long-tasks/v2/${issue.actionTask.taskId}/improvement/issues/${issue.id}/resolve?workspace_id=${issue.actionTask.workspaceId}`,
      { method: "POST", headers, body: JSON.stringify({ expected_edition: issue.edition + 1, fix: "PR-42", verification: "Verified via replay." }) },
    );
    expect(resolveRes.status).toBe(202);

    // Wait for background re-export so the task returns to exported.
    await vi.waitFor(async () => {
      const detail = await (await api.request(`/improvement/libraries/${issue.libraryId}/issues/${issue.id}`, { headers })).json() as {
        library: { edition: number; actionTask: { taskId: string } | null };
        issue: { status: string; resolution: { fix: string } | null };
      };
      expect(detail.issue.status).toBe("resolved");
      expect(detail.issue.resolution).toMatchObject({ fix: "PR-42", verification: "Verified via replay.",
        verifiedScope: { build: expect.any(String), snapshot: expect.any(String) } });
      expect(detail.library).toMatchObject({ pendingExport: false });
      const edition = String(issue.edition + 2).padStart(10, "0");
      expect(await readFile(resolve(dir, knowledgeDir, libId, edition, "INDEX.md"), "utf8")).toContain("· resolved");
      expect(detail.library.edition).toBe(issue.edition + 2);
      expect(detail.library.actionTask).toEqual({ taskId, workspaceId: "fixture" });
    }, { timeout: 5_000 });

    originalSnapshotAvailable = true;
    expect(await (await api.request("/improvement/reports?status=resolved", { headers })).json())
      .toMatchObject({ items: [{ id: issue.id }], summary: { cards: { closed: 0, resolved: 1 } } });

    // Withdraw the card and confirm it disappears from items and increments withdrawn count.
    const withdrawRes = await api.request(
      `/review-long-tasks/v2/${taskId}/improvement/issues/${issue.id}/withdraw?workspace_id=fixture`,
      { method: "POST", headers, body: JSON.stringify({ expected_edition: issue.edition + 2 }) },
    );
    expect(withdrawRes.status).toBe(202);
    const afterWithdraw = await (await api.request("/improvement/reports", { headers })).json() as {
      items: unknown[];
      summary: { cards: { total: number; withdrawn: number } };
    };
    expect(afterWithdraw.items).toEqual([]);
    expect(afterWithdraw.summary.cards).toMatchObject({ total: 0, withdrawn: 1 });
  });
});

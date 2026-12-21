import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { isBuiltinControlText } from "@aicr/agents";

import type { createAgentOrchestrationStore, createSpecialistShadowStore, StoreDb } from "@aicr/store";
import {
  listImReplyOutboxForAdmin,
  listImReviewRequestsForAdmin,
  deleteReviewRun,
  getOverviewStats,
  getProjectStats,
  getProviderModelStats,
  getRecentRuns,
  getRecentWebhookEvents,
  IMPROVEMENT_CLOSED_WITHOUT_EVIDENCE,
  type TimeWindowStats,
  type ProjectStats,
  type ProviderModelStats,
  type RecentRunStats,
} from "@aicr/store";
import { historyCutoff, type AutoCommitStore, type HistoryRetention } from "@aicr/core";
import type { AdminAuthConfig } from "./admin-auth.js";
import {
  createAdminAuthMiddleware,
  createAdminSession,
  revokeAdminSession,
  type AdminAuthContext,
  type AdminSessionStore,
} from "./admin-auth.js";
import type { createReviewMetricsRuntime } from "./review-metrics-runtime.js";
import type { LiveRunRegistry } from "./live-runs.js";
import type { TgrepIndexManager } from "./tgrep-index.js";
import type { ReviewCancellationService } from "./review-cancellation.js";
import { longTaskSubmission, type createReviewLongTaskRuntime } from "./review-long-task-runtime.js";
import { agentOrchestrationSubmission, type createAgentOrchestrationRuntime } from "./agent-orchestration-runtime.js";
import { closeImprovementIssueInput, improvementResolution, resolveImprovementIssueInput, withdrawImprovementIssueInput } from "./agent-improvement-loop.js";
import type { createImprovementReportsReader } from "./improvement-route.js";

export interface ObservabilityApiOptions {
  /**
   * Business stats store. Optional since P5: login/session and the live-run
   * view work without it, and config management never needed it. The stats,
   * runs, projects, providers, and events endpoints register only when a
   * store is present (A04: availability must be explicit, not a crash).
   */
  readonly store?: StoreDb;
  readonly outputChannelNames?: () => ReadonlyMap<string, string>;
  readonly hostedDelivery?: ReturnType<typeof createAgentOrchestrationStore>["deliveryDetailsForRuns"];
  readonly specialistAgents?: ReturnType<typeof createSpecialistShadowStore>["agents"];
  readonly routingStats?: (context: Context) => Promise<Response>;
  readonly routingSeries?: (context: Context) => Promise<Response>;
  readonly improvementReports?: ReturnType<typeof createImprovementReportsReader>;
  readonly quality?: (context: Context) => Promise<Response>;
  readonly searchStats?: () => ReturnType<TgrepIndexManager["statistics"]>;
  readonly searchWindow?: (context: Context) => Promise<Response>;
  readonly searchSeries?: (context: Context) => Promise<Response>;
  readonly reviewMetrics?: ReturnType<typeof createReviewMetricsRuntime>;
  readonly adminAuth: AdminAuthConfig;
  /** Durable admin sessions (P2): sha256-hashed, TTL-bound, multi-process. */
  readonly sessionStore: AdminSessionStore;
  readonly timezone?: string;
  /**
   * Current admission config snapshot id, supplied when dynamic config is
   * enabled: manual batch retries pin to it so re-armed executions pick up
   * settings changed since the batch's original admission.
   */
  readonly currentConfigSnapshotId?: () => string | null;
  readonly onBatchRequeued?: () => void;
  /** Operator cancellation surface (IM `aicr cancel`, admin force-close). */
  readonly cancellation?: ReviewCancellationService;
  /** Admin requeue of a queued batch (clears the retry backoff); kicks the scheduler. */
  readonly requeueBatch?: (batchId: string) => Promise<{ readonly status: "requeued" | "not_found" | "not_queued"; readonly detail: string }>;
  /** Admin re-review of a recorded run; returns the fresh run id when accepted. */
  readonly reReviewRun?: (runId: string) => Promise<
    | { readonly status: "accepted"; readonly detail: string; readonly runId: string }
    | { readonly status: "not_found" | "conflict" | "unsupported" | "unavailable"; readonly detail: string }
  >;
  /** Bounded cleanup before history reads; failures are logged, reads still serve. */
  readonly beforeHistoryRead?: () => Promise<void>;
  readonly historyRetention?: () => HistoryRetention;
  /** Auto-commit receipt store; enables the receipt query endpoint. */
  readonly autoCommitStore?: AutoCommitStore;
  /** In-memory registry of currently running analyses; enables the live-runs endpoint. */
  readonly liveRuns?: LiveRunRegistry;
  readonly longTasks?: ReturnType<typeof createReviewLongTaskRuntime>;
  readonly agentOrchestration?: ReturnType<typeof createAgentOrchestrationRuntime>;
}

interface DashboardStats {
  overview: TimeWindowStats;
  today: TimeWindowStats;
  thisWeek: TimeWindowStats;
  thisMonth: TimeWindowStats;
  projects: ProjectStats[];
  providerModels: ProviderModelStats[];
  recentRuns: RecentRunStats[];
  timezone: string;
}

interface LoginFailureState {
  count: number;
  resetAt: number;
}

const LOGIN_FAILURE_LIMIT = 5;
const LOGIN_FAILURE_WINDOW_MS = 5 * 60 * 1000;

function getTimeWindows(): { today: Date; thisWeek: Date; thisMonth: Date } {
  const now = new Date();

  const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));

  const thisWeek = new Date(today);
  thisWeek.setUTCDate(thisWeek.getUTCDate() - thisWeek.getUTCDay());

  const thisMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));

  return { today, thisWeek, thisMonth };
}

function parseSince(value: string | undefined): Date | undefined | null {
  if (!value) return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function parseLimit(value: string | undefined): number {
  const parsed = value === undefined ? 20 : Number(value);
  if (!Number.isFinite(parsed)) return 20;
  return Math.min(Math.max(Math.trunc(parsed), 1), 100);
}

function parsePage(value: string | undefined): number | null {
  if (value === undefined) return 0; // Preserve the existing array response.
  const page = Number(value);
  return Number.isSafeInteger(page) && page >= 1 && page <= 1_000_000 ? page : null;
}

function historyPage<T>(items: readonly T[], page: number, limit: number): readonly T[] | { items: readonly T[]; page: number; hasMore: boolean } {
  return page === 0 ? items : { items: items.slice(0, limit), page, hasMore: items.length > limit };
}

function getLoginAttemptKey(username: string, forwardedFor: string | undefined): string {
  const client = forwardedFor?.split(",")[0]?.trim() || "unknown";
  return `${client}:${username.toLowerCase()}`;
}

function statsUnavailable(c: { json(body: unknown, status: 503): Response }): Response {
  return c.json({ error: "stats_unavailable", message: "The stats store is not configured on this deployment; login, config management, and live runs remain available." }, 503);
}

export function createObservabilityApi(options: ObservabilityApiOptions): Hono {
  const api = new Hono();
  const authContext: AdminAuthContext = { config: options.adminAuth, sessions: options.sessionStore };
  const authMiddleware = createAdminAuthMiddleware(authContext);
  const loginFailures = new Map<string, LoginFailureState>();

  // Cleanup keeps the panels bounded, but a sweep failure (e.g. a degraded
  // store backend) must not take the read-only admin history endpoints down
  // with it: the queries below already enforce the live retention limits.
  const runHistoryMaintenance = async (): Promise<void> => {
    await options.beforeHistoryRead?.().catch((error: unknown) => {
      console.warn(JSON.stringify({
        level: "warn",
        msg: "history maintenance before admin read failed; serving bounded history",
        error: error instanceof Error ? error.message : String(error),
      }));
    });
  };

  function isLoginRateLimited(key: string): boolean {
    const now = Date.now();
    const state = loginFailures.get(key);
    if (!state) return false;
    if (now >= state.resetAt) {
      loginFailures.delete(key);
      return false;
    }
    return state.count >= LOGIN_FAILURE_LIMIT;
  }

  function recordLoginFailure(key: string): void {
    const now = Date.now();
    const existing = loginFailures.get(key);
    if (!existing || now >= existing.resetAt) {
      loginFailures.set(key, { count: 1, resetAt: now + LOGIN_FAILURE_WINDOW_MS });
      return;
    }
    existing.count += 1;
  }

  api.post("/login", async (c) => {
    const body = await c.req.json<{ username?: string; password?: string }>().catch(() => ({ username: "", password: "" }));

    if (!body.username || !body.password) {
      return c.json({ error: "bad_request", message: "username and password required" }, 400);
    }

    const loginAttemptKey = getLoginAttemptKey(body.username, c.req.header("x-forwarded-for"));
    if (isLoginRateLimited(loginAttemptKey)) {
      return c.json({ error: "rate_limited", message: "Too many failed login attempts" }, 429);
    }

    const session = await createAdminSession(authContext, body.username, body.password);
    if (!session) {
      recordLoginFailure(loginAttemptKey);
      return c.json({ error: "unauthorized", message: "Invalid credentials" }, 401);
    }

    loginFailures.delete(loginAttemptKey);

    return c.json({ token: session.token, expiresAt: session.expiresAt });
  });

  api.post("/logout", authMiddleware, async (c) => {
    const authorization = c.req.header("authorization");
    if (authorization) {
      const token = authorization.slice(7);
      await revokeAdminSession(authContext, token);
    }
    return c.json({ ok: true });
  });

  api.get("/metrics/review", authMiddleware, async (c) => {
    c.header("Cache-Control", "no-store");
    const metrics = await options.reviewMetrics?.prometheus(true);
    return metrics === undefined ? statsUnavailable(c) : c.text(metrics ? metrics + "\n" : "");
  });
  api.get("/stats/metrics-export", authMiddleware, (c) => {
    c.header("Cache-Control", "no-store");
    return options.reviewMetrics ? c.json(options.reviewMetrics.status()) : statsUnavailable(c);
  });
  api.post("/stats/metrics-export/test", authMiddleware, async (c) => {
    c.header("Cache-Control", "no-store");
    if (!options.reviewMetrics) return statsUnavailable(c);
    try {
      const result = await options.reviewMetrics.probe();
      return c.json(result, result.state === "rate_limited" ? 429 : 200);
    } catch { return statsUnavailable(c); }
  });
  api.get("/quality", authMiddleware, options.quality ?? ((c) => statsUnavailable(c)));
  api.post("/quality", authMiddleware, bodyLimit({ maxSize: 4096, onError: c => c.json({ error: "request_too_large" }, 413) }),
    options.quality ?? ((c) => statsUnavailable(c)));
  api.get("/stats/routing", authMiddleware, options.routingStats ?? ((c) => statsUnavailable(c)));
  api.get("/stats/routing/series", authMiddleware, options.routingSeries ?? ((c) => statsUnavailable(c)));
  api.get("/stats/search/series", authMiddleware, options.searchSeries ?? ((c) => statsUnavailable(c)));
  api.get("/improvement/reports", authMiddleware, (c) =>
    options.improvementReports ? options.improvementReports.listReports(c) : statsUnavailable(c));
  api.get("/improvement/libraries/:libraryId/issues/:issueId", authMiddleware, (c) =>
    options.improvementReports ? options.improvementReports.getIssue(c) : statsUnavailable(c));
  api.get("/stats/search", authMiddleware, (c) => {
    c.header("Cache-Control", "no-store");
    const mode = c.req.query("mode");
    const filters = ["from", "to", "workspace"].some(key => c.req.query(key) !== undefined);
    if (mode === "window" || (mode === undefined && filters)) return options.searchWindow?.(c) ?? statsUnavailable(c);
    if (filters || (mode !== undefined && mode !== "process")) return c.json({ error: "bad_request", message: "Use window mode for time and workspace filters." }, 400);
    return options.searchStats ? c.json(options.searchStats()) : statsUnavailable(c);
  });
  if (!options.store) {
    api.get("/stats", authMiddleware, (c) => statsUnavailable(c));
    api.get("/stats/projects", authMiddleware, (c) => statsUnavailable(c));
    api.get("/stats/providers", authMiddleware, (c) => statsUnavailable(c));
    api.get("/runs", authMiddleware, (c) => statsUnavailable(c));
    api.get("/events", authMiddleware, (c) => statsUnavailable(c));
  } else {
    const store = options.store;
    async function recentRunsWithAgents(limit: number, offset = 0) {
      const runs = await getRecentRuns(store, limit, offset);
      const agents = await options.specialistAgents?.(runs);
      const delivery = await options.hostedDelivery?.(runs);
      const names = options.outputChannelNames?.();
      return runs.map(run => {
        const status = delivery?.get(run.id);
        return { ...run, ...(agents?.has(run.id) ? { specialistAgents: agents.get(run.id) } : {}),
          ...status, ...(status && names ? { channels: status.channels.map(entry =>
            ({ ...entry, name: names.get(entry.channel) })) } : {}) };
      });
    }

    api.get("/stats", authMiddleware, async (c) => {
    const tz = options.timezone ?? "UTC";
    const windows = getTimeWindows();

    const overview = await getOverviewStats(store);
    const today = await getOverviewStats(store, windows.today);
    const thisWeek = await getOverviewStats(store, windows.thisWeek);
    const thisMonth = await getOverviewStats(store, windows.thisMonth);
    const projects = await getProjectStats(store);
    const providerModels = await getProviderModelStats(store);
    const recentRuns = await recentRunsWithAgents(20);

    const result: DashboardStats = {
      overview,
      today,
      thisWeek,
      thisMonth,
      projects,
      providerModels,
      recentRuns,
      timezone: tz,
    };

    return c.json(result);
  });

  api.get("/stats/projects", authMiddleware, async (c) => {
    const sinceDate = parseSince(c.req.query("since"));
    if (sinceDate === null) {
      return c.json({ error: "bad_request", message: "since must be a valid date" }, 400);
    }
    const projects = await getProjectStats(store, sinceDate);
    return c.json(projects);
  });

  api.get("/stats/providers", authMiddleware, async (c) => {
    const sinceDate = parseSince(c.req.query("since"));
    if (sinceDate === null) {
      return c.json({ error: "bad_request", message: "since must be a valid date" }, 400);
    }
    const providers = await getProviderModelStats(store, sinceDate);
    return c.json(providers);
  });

  api.get("/runs", authMiddleware, async (c) => {
    const limit = parseLimit(c.req.query("limit"));
    const page = parsePage(c.req.query("page"));
    if (page === null) return c.json({ error: "bad_request", message: "page must be a positive integer" }, 400);
    await runHistoryMaintenance();
    const runs = await recentRunsWithAgents(limit + (page ? 1 : 0), page ? (page - 1) * limit : 0);
    return c.json(historyPage(runs, page, limit));
  });

  // Receipt-time webhook/trigger event log backing the dashboard Events
  // panel. Pagination reads only the requested page and one lookahead row.
  api.get("/im/requests", authMiddleware, async (c) => {
    const limit = Math.max(0, Math.min(Number(c.req.query("limit") ?? 50), 200));
    const offset = Math.max(0, Number(c.req.query("offset") ?? 0));
    return c.json({ requests: await listImReviewRequestsForAdmin(store, limit, offset) });
  });
  api.get("/im/outbox", authMiddleware, async (c) => {
    const limit = Math.max(0, Math.min(Number(c.req.query("limit") ?? 50), 200));
    const offset = Math.max(0, Number(c.req.query("offset") ?? 0));
    return c.json({ notifications: await listImReplyOutboxForAdmin(store, limit, offset) });
  });
  api.get("/events", authMiddleware, async (c) => {
    const limit = parseLimit(c.req.query("limit"));
    const page = parsePage(c.req.query("page"));
    if (page === null) return c.json({ error: "bad_request", message: "page must be a positive integer" }, 400);
    await runHistoryMaintenance();
    const events = await getRecentWebhookEvents(store, limit + (page ? 1 : 0), page ? (page - 1) * limit : 0);
    return c.json(historyPage(events, page, limit));
  });
  }

  // Currently executing analyses from the in-process live-run registry.
  // Streaming agents report completed turns; other invocations report on exit.
  // Entries vanish on settle or restart; completed runs appear in /runs.
  // Store-independent: works without a stats backend (P5 decoupling).
  api.get("/runs/live", authMiddleware, async (c) => {
    c.header("Cache-Control", "no-store");
    return c.json({
      serverTime: new Date().toISOString(),
      runs: options.liveRuns?.list() ?? [],
    });
  });
  const liveInputSchema = z.strictObject({
    operationId: z.string().min(8).max(128), action: z.enum(["steer", "follow_up"]), text: z.string().refine(isBuiltinControlText),
  });
  api.post("/runs/live/:executionId/input", authMiddleware,
    bodyLimit({ maxSize: 16 * 1024, onError: c => c.json({ error: "request_too_large" }, 413) }), async (c) => {
      const executionId = z.uuid().safeParse(c.req.param("executionId"));
      const input = liveInputSchema.safeParse(await c.req.json().catch(() => undefined));
      if (!executionId.success || !input.success) return c.json({ error: "invalid_request" }, 400);
      const result = await options.liveRuns?.submitSessionInput?.(executionId.data, input.data) ?? "closed";
      return c.json({ state: result }, result === "queued" ? 202 : result === "handled" ? 200 : result === "unknown" ? 503 : 409);
    });


  if (options.agentOrchestration) {
    const tasks = options.agentOrchestration;
    api.post("/improvement/libraries/:libraryId/issues/:issueId/:operation", authMiddleware,
      bodyLimit({ maxSize: 4096, onError: c => c.json({ error: "request_too_large" }, 413) }), async c => {
        const { libraryId, issueId, operation } = c.req.param();
        if (operation !== "close" && operation !== "resolve") return c.json({ error: "not_found" }, 404);
        if (![libraryId, issueId].every(id => /^[a-f0-9]{64}$/u.test(id))) return c.json({ error: "invalid_request" }, 400);
        const body = await c.req.json().catch(() => undefined);
        const input = (operation === "close" ? closeImprovementIssueInput : resolveImprovementIssueInput).safeParse(body);
        if (!input.success) return c.json({ error: "invalid_request" }, 400);
        const resolution = "reason" in input.data ? { fix: IMPROVEMENT_CLOSED_WITHOUT_EVIDENCE, verification: input.data.reason }
          : improvementResolution(input.data);
        const result = await tasks.maintainLibraryIssue(libraryId, issueId, input.data.expected_edition, resolution);
        if (typeof result === "string") return c.json({ error: result }, result === "not_found" ? 404 : 409);
        return c.json(result, 202);
      });
    const key = z.strictObject({ taskId: z.uuid(), workspaceId: z.string().min(1).max(128) });
    api.post("/review-long-tasks/v2", authMiddleware,
      bodyLimit({ maxSize: 64 * 1024, onError: c => c.json({ error: "request_too_large" }, 413) }), async c => {
        const input = agentOrchestrationSubmission.safeParse(await c.req.json().catch(() => undefined));
        if (!input.success) return c.json({ error: "invalid_request" }, 400);
        const result = await tasks.submit(input.data, c.req.raw.signal);
        if (typeof result === "string") return c.json({ error: result }, result === "unavailable" ? 404 : 409);
        return c.json(result, ["queued", "planning", "executing"].includes(result.status) ? 202 : 200);
      });
    api.get("/review-long-tasks/v2/:id", authMiddleware, async c => {
      const input = key.safeParse({ taskId: c.req.param("id"), workspaceId: c.req.query("workspace_id") });
      if (!input.success) return c.json({ error: "invalid_request" }, 400);
      c.header("Cache-Control", "no-store");
      const result = await tasks.read(input.data);
      return result ? c.json(result) : c.json({ error: "not_found" }, 404);
    });
    api.post("/review-long-tasks/v2/:id/cancel", authMiddleware, async c => {
      const input = key.safeParse({ taskId: c.req.param("id"), workspaceId: c.req.query("workspace_id") });
      if (!input.success) return c.json({ error: "invalid_request" }, 400);
      return await tasks.cancel(input.data) ? c.json({ status: "cancelled" }) : c.json({ error: "not_active" }, 409);
    });
    api.delete("/review-long-tasks/v2/:id/memory/:entry", authMiddleware, async c => {
      const input = key.safeParse({ taskId: c.req.param("id"), workspaceId: c.req.query("workspace_id") });
      const entry = c.req.param("entry");
      if (!input.success || !entry || !/^[a-f0-9]{64}$/u.test(entry)) return c.json({ error: "invalid_request" }, 400);
      return await tasks.revokeMemory(input.data, entry) ? c.body(null, 204) : c.json({ error: "not_found" }, 404);
    });
    api.post("/review-long-tasks/v2/:id/improvement/issues/:issue/:operation", authMiddleware,
      bodyLimit({ maxSize: 4096, onError: c => c.json({ error: "request_too_large" }, 413) }), async c => {
        const task = key.safeParse({ taskId: c.req.param("id"), workspaceId: c.req.query("workspace_id") });
        const issue = c.req.param("issue");
        const operation = c.req.param("operation");
        if (operation !== "resolve" && operation !== "withdraw") return c.json({ error: "not_found" }, 404);
        const body = await c.req.json().catch(() => undefined);
        const resolution = operation === "resolve" ? resolveImprovementIssueInput.safeParse(body) : undefined;
        const input = resolution ?? withdrawImprovementIssueInput.safeParse(body);
        if (!task.success || !input.success || !/^[a-f0-9]{64}$/u.test(issue)) return c.json({ error: "invalid_request" }, 400);
        const result = await tasks.updateIssue(task.data, issue, input.data.expected_edition,
          resolution?.success ? improvementResolution(resolution.data) : undefined);
        if (typeof result === "string") return c.json({ error: result }, result === "not_found" ? 404 : 409);
        return c.json(result, 202);
      });
  }

  if (options.longTasks) {
    const tasks = options.longTasks;
    const taskKey = z.strictObject({ id: z.uuid(), workspace: z.string().min(1).max(128) });
    api.post("/review-long-tasks", authMiddleware,
      bodyLimit({ maxSize: 64 * 1024, onError: c => c.json({ error: "request_too_large" }, 413) }), async (c) => {
        const input = longTaskSubmission.safeParse(await c.req.json().catch(() => undefined));
        if (!input.success) return c.json({ error: "invalid_request" }, 400);
        const task = await tasks.submit(input.data, c.req.raw.signal);
        if (task === "use_v2") return c.json({ error: "use_v2" }, 410);
        if (task === "conflict") return c.json({ error: task }, 409);
        return c.json(task, task.status === "queued" || task.status === "running" ? 202 : 200);
      });
    api.get("/review-long-tasks/:id", authMiddleware, async (c) => {
      const key = taskKey.safeParse({ id: c.req.param("id"), workspace: c.req.query("workspace_id") });
      if (!key.success) return c.json({ error: "invalid_request" }, 400);
      c.header("Cache-Control", "no-store");
      const task = await tasks.read(key.data.id, key.data.workspace);
      return task ? c.json(task) : c.json({ error: "not_found" }, 404);
    });
    api.post("/review-long-tasks/:id/cancel", authMiddleware, async (c) => {
      const key = taskKey.safeParse({ id: c.req.param("id"), workspace: c.req.query("workspace_id") });
      if (!key.success) return c.json({ error: "invalid_request" }, 400);
      if (!await tasks.cancel(key.data.id, key.data.workspace)) return c.json({ error: "not_active" }, 409);
      return c.json({ status: "cancelled" });
    });
  }

  if (options.autoCommitStore) {
    const autoCommitStore = options.autoCommitStore;
    // Receipt detail stays behind admin auth: it carries source identities
    // and routing fields that must not become a public high-cardinality
    api.get("/auto-commit/receipts/:id", authMiddleware, async (c) => {
      const receiptId = c.req.param("id");
      if (!receiptId) {
        return c.json({ error: "bad_request", message: "receipt id required" }, 400);
      }
      const result = await autoCommitStore.getReceipt(receiptId);
      if (!result) {
        return c.json({ error: "not_found", message: `unknown receipt ${receiptId}` }, 404);
      }
      return c.json(result);
    });

    // Auto-commit batch listing for the dashboard Queue tab: stuck/terminal
    // batches by status. Bounded to the retention window of interest.
    api.get("/auto-commit/batches", authMiddleware, async (c) => {
      const statusParam = c.req.query("status");
      const allowed = ["dead", "skipped", "retry_wait", "dispatch_pending", "queued", "running", "completed"] as const;
      const statuses = (statusParam ?? "dead,skipped")
        .split(",")
        .map((value) => value.trim())
        .filter((value): value is (typeof allowed)[number] =>
          (allowed as readonly string[]).includes(value),
        );
      if (statuses.length === 0) {
        return c.json({ error: "bad_request", message: "status filter must name at least one known batch status" }, 400);
      }
      const limit = parseLimit(c.req.query("limit"));
      const page = parsePage(c.req.query("page"));
      if (page === null) return c.json({ error: "bad_request", message: "page must be a positive integer" }, 400);
      await runHistoryMaintenance();
      const policy = options.historyRetention?.().queue;
      const batches = await autoCommitStore.readBatchesByStatus(statuses, limit + (page ? 1 : 0), page ? (page - 1) * limit : 0,
        policy ? { maxCount: policy.max_count, before: historyCutoff(policy) } : undefined);
      return c.json(
        historyPage(batches.map((batch) => ({
          batchId: batch.batchId,
          runId: batch.runId,
          streamId: batch.streamId,
          workspaceId: batch.workspaceId,
          vcs: batch.vcs,
          status: batch.status,
          attempt: batch.attempt,
          maxAttempts: batch.maxAttempts,
          recoveryAttempt: batch.recoveryAttempt,
          base: batch.base,
          head: batch.head,
          memberCount: batch.members.length,
          retryNotBefore: batch.retryNotBefore,
          lastError: batch.lastError,
          // Per-target publication receipts (P1): which channels have a
          // confirmed delivery, a definitive failure, or an unknown outcome.
          publications: batch.executionCheckpoint?.publication?.receipts ?? [],
          publicationOperations: batch.executionCheckpoint?.publication?.remote?.operations.map(({ response: _response, target: _target, scope: _scope, ...operation }) => operation) ?? [],
          createdAt: batch.createdAt,
        })), page, limit),
      );
    });

    // Manual retry (P1 dead-batch recovery): re-arm a terminal batch with a
    // fresh attempt budget and release its stream. CAS on the terminal
    // status; audited through the structured log (admin surface is
    // session-authenticated and single-operator).
    api.post("/auto-commit/batches/:id/retry", authMiddleware, async (c) => {
      const batchId = c.req.param("id");
      if (!batchId) {
        return c.json({ error: "bad_request", message: "batch id required" }, 400);
      }
      const existing = await autoCommitStore.readBatch(batchId);
      if (!existing) {
        return c.json({ error: "not_found", message: `unknown batch ${batchId}` }, 404);
      }
      if (existing.status !== "dead" && existing.status !== "skipped") {
        return c.json(
          {
            error: "conflict",
            message: `batch ${batchId} is '${existing.status}'; only terminal dead/skipped batches can be re-armed`,
          },
          409,
        );
      }
      const requeued = await autoCommitStore.requeueBatchForRecovery(
        batchId,
        Date.now(),
        // Pin the retry to the CURRENT admission generation so the re-armed
        // execution picks up settings changed since the original admission.
        options.currentConfigSnapshotId?.() ?? null,
      );
      if (!requeued) {
        return c.json(
          {
            error: "conflict",
            message: `batch ${batchId} could not re-arm: its stream is currently held by another batch; retry after that batch settles`,
          },
          409,
        );
      }
      // Drop the terminal-failure marker run row (if any) so the retried
      // execution can record its own outcome under the same run id; Recent
      // Runs never shows a stale rejection next to the fresh retry.
      let clearedRejectionMarker = false;
      if (options.store) {
        clearedRejectionMarker = await deleteReviewRun(options.store, requeued.runId).catch(() => false);
      }
      options.onBatchRequeued?.();
      console.warn(JSON.stringify({
        level: "warn",
        msg: "admin manual retry re-armed auto-commit batch",
        batchId,
        workspaceId: requeued.workspaceId,
        streamId: requeued.streamId,
        previousStatus: existing.status,
        previousError: existing.lastError,
        clearedRejectionMarker,
      }));
      return c.json({
        ok: true,
        clearedRejectionMarker,
        batch: {
          batchId: requeued.batchId,
          status: requeued.status,
          attempt: requeued.attempt,
          maxAttempts: requeued.maxAttempts,
          recoveryAttempt: requeued.recoveryAttempt,
          retryNotBefore: requeued.retryNotBefore,
        },
      });
    });

  }

  if (options.cancellation) {
    const cancellation = options.cancellation;
    const cancelStatus = { cancelled: 200, cancel_pending: 202, not_found: 404, already_settled: 409 } as const;
    api.post("/runs/:id/cancel", authMiddleware, async (c) => {
      const runId = c.req.param("id");
      if (!runId) return c.json({ error: "bad_request" }, 400);
      const outcome = await cancellation.cancelRun(runId);
      return c.json(outcome, cancelStatus[outcome.status]);
    });
    const cancelApiReviewRequest = cancellation.cancelApiReviewRequest;
    if (cancelApiReviewRequest) {
      api.post("/review-api/requests/:id/cancel", authMiddleware, async (c) => {
        const requestId = c.req.param("id");
        if (!requestId || !/^[A-Za-z0-9_-]{1,128}$/u.test(requestId)) return c.json({ error: "bad_request" }, 400);
        const outcome = await cancelApiReviewRequest(requestId);
        return c.json(outcome, cancelStatus[outcome.status]);
      });
    }
    // Operator cancellation: terminally skip a queued batch (close) or abort
    // a running one (force-terminate). Audited through the structured log.
    api.post("/auto-commit/batches/:id/cancel", authMiddleware, async (c) => {
      const batchId = c.req.param("id");
      if (!batchId) {
        return c.json({ error: "bad_request", message: "batch id required" }, 400);
      }
      const outcome = await cancellation.cancelBatch(batchId);
      if (outcome.status === "not_found") {
        return c.json({ error: "not_found", message: outcome.detail }, 404);
      }
      if (outcome.status === "already_settled") {
        return c.json({ error: "conflict", message: outcome.detail }, 409);
      }
      console.warn(JSON.stringify({
        level: "warn",
        msg: "admin cancelled auto-commit batch",
        batchId,
        workspaceId: outcome.batch?.workspaceId,
        streamId: outcome.batch?.streamId,
      }));
      return c.json({ ok: true, detail: outcome.detail });
    });

    api.post("/auto-commit/batches/:id/requeue", authMiddleware, async (c) => {
      const batchId = c.req.param("id");
      if (!batchId) {
        return c.json({ error: "bad_request", message: "batch id required" }, 400);
      }
      if (!options.requeueBatch) {
        return c.json({ error: "unavailable", message: "requeue not wired" }, 503);
      }
      const outcome = await options.requeueBatch(batchId);
      if (outcome.status === "not_found") {
        return c.json({ error: "not_found", message: outcome.detail }, 404);
      }
      if (outcome.status === "not_queued") {
        return c.json({ error: "conflict", message: outcome.detail }, 409);
      }
      console.warn(JSON.stringify({ level: "warn", msg: "admin requeued auto-commit batch", batchId }));
      return c.json({ ok: true, detail: outcome.detail });
    });

    // Terminal cancellation of an in-flight IM review request.
    api.post("/im/requests/:id/cancel", authMiddleware, async (c) => {
      const requestId = c.req.param("id");
      if (!requestId) {
        return c.json({ error: "bad_request", message: "request id required" }, 400);
      }
      const outcome = await cancellation.cancelImRequest(requestId);
      if (outcome.status === "not_found") {
        return c.json({ error: "not_found", message: outcome.detail }, 404);
      }
      if (outcome.status === "already_settled") {
        return c.json({ error: "conflict", message: outcome.detail }, 409);
      }
      console.warn(JSON.stringify({ level: "warn", msg: "admin cancelled IM review request", requestId }));
      return c.json({ ok: true, detail: outcome.detail });
    });
  }

  // Re-review a recorded run against the current config (admin): executes
  // out-of-band; the fresh run appears in Recent Runs and the live view.
  if (options.reReviewRun) {
    const reReviewRun = options.reReviewRun;
    api.post("/runs/:id/rereview", authMiddleware, async (c) => {
      const runId = c.req.param("id");
      if (!runId) {
        return c.json({ error: "bad_request", message: "run id required" }, 400);
      }
      const outcome = await reReviewRun(runId);
      const status = outcome.status === "not_found" ? 404
        : outcome.status === "conflict" ? 409
        : outcome.status === "unsupported" ? 422
        : outcome.status === "unavailable" ? 503
        : 202;
      if (outcome.status === "accepted") {
        console.warn(JSON.stringify({ level: "warn", msg: "admin re-review started", sourceRunId: runId, runId: outcome.runId }));
      }
      return c.json({ ...outcome }, status);
    });
  }
  return api;
}

import type { AdminControlPlaneOptions } from "@aicr/dashboard";
import { createSdkError, ErrorCode, type Call, type WorkspaceId, type WorkspaceUid } from "@aicr/plugin-sdk";
import type { AdminAnalyticsView, AdminPoolView } from "@aicr/plugin-sdk/browser";
import type { Authorizer } from "@aicr/plugin-sdk/contracts/auth";
import { feedbackReviewSchema } from "@aicr/plugin-sdk/contracts/feedback";
import type { StateStore } from "@aicr/plugin-sdk/contracts/storage";
import { SubscriptionPools, type EffectiveWorkspacePlatformConfig, type TimelineStore } from "@aicr/runtime";
import type { configureHookPerformance } from "./hook-performance.js";
import type { configureHookTrials } from "./hook-trials.js";

import { routingResponseSchema, type ReviewRunRecord } from "@aicr/review";

import { adjudicateRouting, assignmentsInWindow, compareLabels, summarizeAssignments, type Assignment } from "../workers/chain-evaluation.js";
import type { configureKnowledgeRecovery } from "../workers/knowledge-recovery.js";
import type { configureKnowledgeAudit } from "../workers/knowledge-audit.js";
import type { configureReviewFeedback } from "../workers/review-feedback.js";
import type { configureSkillDrafts } from "../workers/skill-drafts.js";
import type { configureDiagnostics } from "./diagnostics.js";
import { aggregateModelCalls, type configureModelObservations } from "./model-observations.js";
import type { configureRepositorySearch } from "./repository-search.js";

function workspaceCall(call: Call, id: string): Call {
  return { ...call, scope: { ...call.scope, workspaceId: id as WorkspaceId, workspaceUid: id as WorkspaceUid } };
}

export function createOperations(input: {
  hookPerformance: ReturnType<typeof configureHookPerformance>;
  hookTrials: ReturnType<typeof configureHookTrials>;
  timelineStore: TimelineStore;
  authorizer: Authorizer;
  stateStore: StateStore;
  now: () => number;
  observations: ReturnType<typeof configureModelObservations>;
  feedback: ReturnType<typeof configureReviewFeedback>;
  diagnostics: ReturnType<typeof configureDiagnostics>;
  resolveWorkspaceConfig: (workspace: string) => EffectiveWorkspacePlatformConfig | undefined;
  knowledgeAudit: ReturnType<typeof configureKnowledgeAudit>;
  knowledgeRecovery: ReturnType<typeof configureKnowledgeRecovery>;
  skillDrafts: ReturnType<typeof configureSkillDrafts>;
  search: ReturnType<typeof configureRepositorySearch>;
  repositories: (workspace: string) => string[];
}): NonNullable<AdminControlPlaneOptions["operations"]> {
  const { diagnostics, feedback } = input;
  const subscription = new SubscriptionPools(input.stateStore, input.now);
  return async ({ path, method, query, workspace, authorizedWorkspaces, principal, payload }, call) => {
    const actor = principal.domain + ":" + principal.externalId;
    if (path.startsWith("hooks/") || path.startsWith("feedback/diagram")) {
      const canReadRun = async (runId: string) => {
        const access = await input.authorizer.decide({ subject: principal, action: "review:read",
          resource: `workspace:${workspace}/runs/${runId}` }, call);
        if (access.effect !== "allow") return false;
        await input.timelineStore.readTimeline({ runId, workspaceUid: workspace as WorkspaceUid, actor, limit: 1 }, call);
        return true;
      };
      if (path === "feedback/diagram" && method === "GET") {
        const cursor = query.get("cursor");
        const runId = query.get("runId");
        const status = query.get("status");
        return feedback.diagram.list(workspace as WorkspaceUid, { ...(cursor && { cursor }), ...(runId && { runId }), ...(status && { status }),
          limit: Number(query.get("limit") ?? 40) }, principal, call, canReadRun);
      }
      if (path === "feedback/diagram") return feedback.diagram.submit(workspace as WorkspaceUid, payload, principal, call, canReadRun);
      if (path.startsWith("feedback/diagram/")) {
        if (path.split("/")[2] !== payload.id) throw createSdkError(ErrorCode.InvalidContract, "errors.feedback_invalid");
        return feedback.diagram.resolve(workspace as WorkspaceUid, payload, principal, call, canReadRun);
      }
      if (path === "hooks/trials/start") return input.hookTrials.start(payload, principal, call);
      if (path === "hooks/trials/stop") {
        if (typeof payload.batchId !== "string") throw createSdkError(ErrorCode.InvalidContract, "errors.invalid_trial_id");
        return input.hookTrials.stop(payload.batchId, principal, call);
      }
      if (path === "hooks/trials") {
        return input.hookTrials.view(call, query.get("batchId") ?? undefined, canReadRun, query.get("runId") ?? undefined);
      }
      const period = query.get("window") ?? "24h";
      if (period !== "24h" && period !== "7d" && period !== "30d") {
        throw createSdkError(ErrorCode.InvalidContract, "errors.invalid_window");
      }
      return input.hookPerformance.window(workspace, period, call, canReadRun);
    }
    const limit = Number(query.get("limit") ?? 50);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw createSdkError(ErrorCode.InvalidContract, "errors.invalid_limit");
    const fromMs = query.has("from") ? Number(query.get("from")) : 0;
    const toMs = query.has("to") ? Number(query.get("to")) : input.now();
    if (!Number.isSafeInteger(fromMs) || !Number.isSafeInteger(toMs) || fromMs < 0 || fromMs > toMs) {
      throw createSdkError(ErrorCode.InvalidContract, "errors.invalid_window");
    }
    const filters = { limit, from: fromMs, to: toMs, ...Object.fromEntries(["cursor", "type", "status", "category", "query", "runId"].flatMap((key) =>
      query.get(key) ? [[key, query.get(key)!]] : [])) };
    const scope = { ...filters, authorizedWorkspaces, workspace: query.get("workspace") ?? workspace };
    if (path === "search-status") return input.search.status(workspace, input.repositories(workspace));
    if (path === "audit") return diagnostics.listAudit(scope, call);
    if (path === "improvements") {
      const project = query.get("project")?.trim().toLowerCase();
      const source = query.get("source");
      const severity = query.get("severity");
      // Project filtering never widens the session's workspace scope.
      const match = (id: string) => !project || [id, ...input.repositories(id)].some(name => name.toLowerCase().includes(project));
      const candidates = authorizedWorkspaces.filter(id => (scope.workspace === "all" || scope.workspace === id) && match(id));
      return diagnostics.listIssues({ ...filters, authorizedWorkspaces: candidates,
        ...(source && { source }), ...(severity && { severity }) }, call, true);
    }
    if (path.startsWith("improvements/")) {
      const [, cardId, action] = path.split("/");
      if (!cardId) throw createSdkError(ErrorCode.InvalidContract, "errors.diagnostics_invalid");
      if (method === "GET") {
        const card = await diagnostics.issueDetail({ cardId, authorizedWorkspaces }, call);
        const keys: string[] = [];
        for (const id of card.runIds.slice(0, 10)) {
          const access = await input.authorizer.decide({ subject: principal, action: "review:read",
            resource: `workspace:${workspace}/runs/${id}` }, call);
          if (access.effect === "allow") keys.push(id);
        }
        const store = input.stateStore;
        const runs = !keys.length ? [] : store.readMany ? await store.readMany<ReviewRunRecord>({ collection: "review_run", keys }, call) :
          await Promise.all(keys.map(key => store.read<ReviewRunRecord>({ collection: "review_run", key }, call)));
        const records = runs.flatMap(row => {
          const run = row?.value;
          return run?.workspaceUid === workspace && keys.includes(run.runId) ? [{ id: run.runId, status: run.status,
            project: run.intent.repositoryId, configVersion: run.configVersion, updatedAt: run.updatedAt }] : [];
        });
        return { ...card, assessment: diagnostics.assess(card), records, receipts: await diagnostics.issueReceipts(card, call) };
      }
      if (action !== "resolve" && action !== "withdraw" && action !== "close" && action !== "reply" && action !== "reopen" &&
          action !== "observe" && action !== "recheck" && action !== "repair" && action !== "task") {
        throw createSdkError(ErrorCode.InvalidContract, "errors.diagnostics_invalid");
      }
      if (cardId === "batch") {
        if (action !== "observe" && action !== "reply" && action !== "recheck" ||
            !Array.isArray(payload.items) || payload.items.length > 20) {
          throw createSdkError(ErrorCode.InvalidContract, "errors.diagnostics_invalid");
        }
        const updates = await diagnostics.updateIssues(payload.items.map(item => {
          if (!item || typeof item.cardId !== "string") throw createSdkError(ErrorCode.InvalidContract, "errors.diagnostics_invalid");
          return { cardId: item.cardId, authorizedWorkspaces, actor, action, version: item.version, note: payload.note };
        }), call);
        return { updated: updates.length };
      }
      return diagnostics.updateIssue({ cardId, authorizedWorkspaces, actor, action,
        version: payload.version, verification: payload.verification, verifiedVersion: payload.verifiedVersion,
        note: payload.note, guidance: payload.guidance }, call);
    }
    if (path === "routing-labels") {
      const pending = (await assignmentsInWindow(input.stateStore, workspace, fromMs, toMs, call))
        .filter((item) => item.completed && item.prediction && !item.adjudication && item.runId)
        .sort((a, b) => a.assignedAt - b.assignedAt);
      return { runs: pending.slice(0, limit).map((item) => item.runId),
        risks: routingResponseSchema.shape.risks.element.options, tiers: routingResponseSchema.shape.complexity.options };
    }
    if (path.startsWith("routing-labels/")) {
      const runId = path.split("/")[1]!;
      const result = await adjudicateRouting(input.stateStore, workspace, runId, payload, actor, input.now(), call);
      await diagnostics.audit({ workspaceUid: workspace, type: "feedback", actor, action: "routing_review", target: runId }, call)
        .catch(() => console.error("routing_review_audit_failed"));
      return result;
    }
    if (path === "knowledge/recovery") {
      if (method !== "POST" || !authorizedWorkspaces.includes(workspace)) throw createSdkError(ErrorCode.Denied, "errors.knowledge_recovery_denied");
      const { repositoryId, sourceRevision, deltaKey, confirm } = payload ?? {};
      if (typeof repositoryId !== "string" || !repositoryId || typeof sourceRevision !== "string" || !sourceRevision ||
          typeof deltaKey !== "string" || !deltaKey || (confirm !== undefined && (typeof confirm !== "string" || !confirm))) {
        throw createSdkError(ErrorCode.InvalidContract, "errors.knowledge_recovery_invalid");
      }
      return input.knowledgeRecovery({ workspaceUid: workspace, repositoryId, sourceRevision, deltaKey, actor,
        ...(confirm ? { confirm } : {}) }, workspaceCall(call, workspace));
    }
    if (path === "feedback") return feedback.list(workspace, filters, call);
    if (path === "feedback/access") return method === "GET" ? feedback.access.view(workspace, principal, call) :
      feedback.access.change(workspace, payload, principal, call);
    if (path.startsWith("feedback/")) {
      const validated = feedbackReviewSchema.safeParse({ ...payload, id: path.split("/")[1] });
      if (!validated.success) throw createSdkError(ErrorCode.InvalidContract, "errors.feedback_invalid");
      return feedback.resolve(workspace, validated.data, principal, call);
    }

    const period = query.get("window") ?? "24h";
    if (period !== "24h" && period !== "7d" && period !== "30d") throw createSdkError(ErrorCode.InvalidContract, "errors.invalid_window");
    const to = input.now();
    const from = to - (period === "24h" ? 1 : period === "7d" ? 7 : 30) * 86_400_000;
    if (path === "global/analytics" && query.get("rangeOnly") === "1") return { from, to };
    const events = await input.observations.window(authorizedWorkspaces, from, to, call);
    const trials: Assignment[] = [];
    const labels = [];
    const pools = new Map<string, AdminPoolView>();
    const workspaces: AdminAnalyticsView["workspaces"][number][] = [];
    for (const id of authorizedWorkspaces) {
      const workspaceUid = id as WorkspaceUid;
      const local = workspaceCall(call, id);
      const [assigned, outcomes] = await Promise.all([
        assignmentsInWindow(input.stateStore, workspaceUid, from, to, local),
        feedback.outcomes(workspaceUid, { from, to }, local),
      ]);
      labels.push(...outcomes.map((outcome) => ({ ...outcome, workspaceUid: id })));
      for (const trial of assigned) {
        if (trial.dimension === "specialists" && trial.findingIds) {
          const judgments = outcomes.filter((item) => item.runId === trial.runId &&
            (trial.sampleId === item.runId + ":" + item.originNodeId || trial.findingIds!.includes(item.findingId)) &&
            (item.category === "confirmed" || item.category === "duplicate" || item.category === "false_positive"));
          if (judgments.length) {
            const judged = new Set(judgments.map((item) => item.findingId));
            trial.comparison = compareLabels(judgments.filter((item) => item.category === "confirmed").map((item) => item.findingId),
              trial.findingIds.filter((finding) => judged.has(finding)));
          }
        }
        trials.push(trial);
      }
      const config = input.resolveWorkspaceConfig(id);
      for (const pool of Object.values(config?.model_chain.rate_limit_pools ?? {})) {
        if (pools.has(pool)) continue;
        const priority = config?.rate_limit_pool_policies[pool]?.priority;
        pools.set(pool, { pool, ...await subscription.snapshot(pool, local), ...(priority ? { priority } : {}) });
      }
      if (path === "global/analytics") {
        const [progress, suggestions, issues, opinions] = await Promise.all([
          input.knowledgeAudit.getProgress(workspaceUid, local),
          input.skillDrafts.list(workspaceUid, local),
          diagnostics.listIssues({ authorizedWorkspaces: [id], status: "open", from, to, limit: 1 }, local),
          feedback.list(workspaceUid, { from, to, limit: 1 }, local),
        ]);
        const total = progress.reduce((sum, item) => sum + item.totalUnits, 0);
        workspaces.push({ workspaceUid, suggestions: suggestions.length, openIssues: issues.total, feedback: opinions.summary.messages, feedbackSummary: opinions.summary,
          reviews: new Set(events.filter((event) => event.workspaceUid === id && event.dimension === "main" && event.runId)
            .map((event) => event.runId)).size,
          auditProgress: total ? progress.reduce((sum, item) => sum + item.verifiedUnits, 0) / total : null });
      }
    }
    return { from, to, ...aggregateModelCalls(events, trials, labels), pools: [...pools.values()], evaluations: summarizeAssignments(trials), workspaces } satisfies AdminAnalyticsView;
  };
}

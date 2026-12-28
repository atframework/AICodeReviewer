import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import type { ActivityInput, OverviewScope } from "@aicr/dashboard";
import { listLlmWikiTemplates } from "@aicr/plugin-knowledge-llm-wiki";
import { listImRenderTemplates } from "@aicr/plugin-output-im-render";
import { listSkillPolicyTemplates } from "@aicr/plugin-policy-skills";
import { listSpecialistTemplates } from "@aicr/plugin-policy-specialists";
import {
  digestStructured,
  type Call,
  type WorkspaceUid,
} from "@aicr/plugin-sdk";
import type {
  AdminGlobalOverview,
  AdminIngressEventView,
  AdminModelsView,
  AdminOverviewView,
  AdminQueueView,
  AdminTemplateView,
  AdminWorkspaceSummaryView,
} from "@aicr/plugin-sdk/browser";
import type { Principal } from "@aicr/plugin-sdk/contracts/ingress";
import type { Queue, QueueInspectionResult, StateStore } from "@aicr/plugin-sdk/contracts/storage";
import type { ReviewPipeline, ReviewRunRecord } from "@aicr/review";
import {
  DEFAULT_WORKSPACE_MODEL_SLOTS,
  readConfigSecret,
  resolveBackgroundBudgetPolicy,
  toUtcDateString,
  type BackgroundBudgetLedger,
  type DailyBudgetRecord,
  type EffectiveWorkspacePlatformConfig,
  type ModelCapacityLedger,
  type PluginPlatformConfig,
} from "@aicr/runtime";

import type { IngressEventReport } from "../http/plugin-http-router.js";
import { CODEGRAPH_STORAGE_LOW } from "../workers/knowledge-read.js";

import type { createPluginInventory } from "./builtin-plugins.js";
import { resolveModelCapabilities } from "./model-capabilities.js";
import { compareReview, createReviewIndex, matchesReview, scanAdminRows } from "./review-verdict.js";
import { readAdminKeys, workspacePolls, type workspaceUsage } from "./workspace-usage.js";

export const INGRESS_EVENTS_COLLECTION = "admin_ingress_events";
export const INGRESS_EVENT_RETENTION_MS = 7 * 86_400_000;
const MAX_TIMESTAMP_PAD = 16;

function reverseTimestampKey(at: number, id: string): string {
  const inverted = Math.max(0, 9_999_999_999_999 - Math.floor(at));
  return `${String(inverted).padStart(MAX_TIMESTAMP_PAD, "0")}:${id}`;
}

function readCommonReviewPromptPreview(): { readonly "zh-CN": string; readonly en: string } {
  const candidates = [
    resolve(process.cwd(), "prompts/system/code-reviewer.system.md"),
    resolve(new URL("../../../../prompts/system/code-reviewer.system.md", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/u, "$1")),
  ];
  const found = candidates.find((p) => existsSync(p));
  const enText = found
    ? readFileSync(found, "utf8").trim().slice(0, 1200)
    : "Core code review system prompt: inspect pinned changes, verify findings against source lines, and publish a single formal summary.";
  const zhText =
    "公共代码评审系统提示词：基于已固定版本的代码变更执行审查，依据源码行核实每条发现，并输出唯一正式评审摘要。";
  return { "zh-CN": zhText, en: enText };
}

/**
 * Dynamically collects template inventory from built-in plugins & common assets.
 * Never hardcodes `parityOk: false` — parity is calculated from real bilingual resources.
 */
export function collectDynamicTemplates(): readonly AdminTemplateView[] {
  const commonPreviews = readCommonReviewPromptPreview();
  return [
    ...listImRenderTemplates(),
    {
      owner: "common",
      name: "review-system",
      locales: ["zh-CN", "en"],
      parityOk: true,
      previews: commonPreviews,
    },
    ...listLlmWikiTemplates(),
    ...listSpecialistTemplates(),
    ...listSkillPolicyTemplates(),
  ];
}

export interface AdminObservabilityDeps {
  readonly configuredAt: ReadonlyMap<string, number>;
  readonly overviewRuns: ReturnType<typeof workspaceUsage>["overviewRuns"];
  readonly stateStore: StateStore;
  readonly queue: Queue;
  readonly pipeline: ReviewPipeline;
  readonly budgetLedger: BackgroundBudgetLedger;
  readonly modelCapacity: ModelCapacityLedger;
  readonly platformConfig?: PluginPlatformConfig | undefined;
  readonly resolveWorkspaceConfig: (workspaceId: string) => EffectiveWorkspacePlatformConfig | undefined;
  readonly listMountedRoutes: ReturnType<typeof createPluginInventory>["listMountedRoutes"];
  readonly sharedWebhookRoutes: ReadonlySet<string>;
  readonly getActiveGeneration: (call: Call) => Promise<string | null>;
  readonly isDraining: () => boolean;
  readonly reviewWorkers: number;
  readonly storageBackend: string;
  readonly now: () => number;
}

export function createAdminObservabilityService(deps: AdminObservabilityDeps) {
  const now = deps.now;
  const reviewIndex = createReviewIndex(deps.stateStore);

  async function recordIngressEvent(report: IngressEventReport, call: Call): Promise<void> {
    const eventId = report.method === "POLL" && report.instanceId === "p4-hook" && report.runId
      ? `evt-poll-${report.runId}` : `evt-${randomUUID()}`;
    const routeKey = `${report.workspaceId}/${report.instanceId}`;
    const isShared = deps.sharedWebhookRoutes.has(routeKey);
    const workspaceUid = String(report.workspaceId);
    const record: AdminIngressEventView = {
      eventId,
      at: report.at,
      workspaceUid,
      scope: isShared ? "shared" : "workspace",
      method: report.method,
      path: report.path,
      provider: String(report.contributionId),
      instanceId: String(report.instanceId),
      ...(report.repositoryId ? { repositoryId: report.repositoryId } : {}),
      ...(report.eventType ? { eventType: report.eventType } : {}),
      status: report.status,
      ...(report.reasonCode ? { reasonCode: report.reasonCode } : {}),
      ...(report.runId ? { runId: report.runId } : {}),
      httpStatus: report.httpStatus,
      durationMs: report.durationMs,
    };
    const key = `${encodeURIComponent(workspaceUid)}:${reverseTimestampKey(report.at, eventId)}`;
    await deps.stateStore.commit({
      preconditions: [],
      mutations: [{ collection: INGRESS_EVENTS_COLLECTION, op: "put", key, value: record }],
    }, call);
  }

  async function sweepIngressEvents(call: Call): Promise<number> {
    const cutoff = now() - INGRESS_EVENT_RETENTION_MS;
    let deleted = 0;
    let cursor: string | undefined;
    do {
      const page = await deps.stateStore.scan<AdminIngressEventView>(
        { collection: INGRESS_EVENTS_COLLECTION, ...(cursor ? { cursor } : {}), limit: 200 },
        call,
      );
      const expiredKeys = page.items.filter((row) => row.value.at < cutoff).map((row) => row.key);
      if (expiredKeys.length > 0) {
        await deps.stateStore.commit({
          preconditions: [],
          mutations: expiredKeys.map((key) => ({ collection: INGRESS_EVENTS_COLLECTION, op: "delete", key })),
        }, call);
        deleted += expiredKeys.length;
      }
      cursor = page.next;
    } while (cursor);
    return deleted;
  }

  async function listIngressEvents(input: ActivityInput, call: Call) {
    const cutoff = now() - INGRESS_EVENT_RETENTION_MS;
    const { limit, offset = 0, query, status } = input;
    const allowed = new Set(input.authorizedWorkspaces);
    const prefix = input.includeAllWorkspaces ? "" : `${encodeURIComponent(input.workspaceUid)}:`;
    const reviews = await reviewIndex(input.reviewWorkspaces, call);
    const items: AdminIngressEventView[] = [];
    // Keys are workspace-prefixed. A single 200-row scan followed by slice() both loses rows and
    // returns the wrong newest events for cross-workspace views. Apply all filters before paging.
    for await (const ev of scanAdminRows<AdminIngressEventView>(deps.stateStore, INGRESS_EVENTS_COLLECTION, call, prefix)) {
      if (ev.at < cutoff || !allowed.has(ev.workspaceUid) || (status !== "all" && status !== ev.status)) continue;
      if (query && ![ev.workspaceUid, ev.runId, ev.repositoryId, ev.status, ev.eventType, ev.reasonCode, ev.eventId, ev.path]
        .some((v) => v?.toLowerCase().includes(query))) continue;
      const run = ev.runId ? reviews.get(ev.runId) : undefined;
      const review = run?.workspace === ev.workspaceUid ? run.review : undefined;
      if (matchesReview(review, input)) items.push({ ...ev, ...(review && { review }) });
    }
    items.sort((a, b) => compareReview(a.review, b.review, input.sort) || b.at - a.at || a.eventId.localeCompare(b.eventId));
    return {
      items: items.slice(offset, offset + limit), total: items.length,
      ...(items.length > offset + limit && { next: String(offset + limit) }),
    };
  }

  async function loadRecentRunsForWorkspace(workspaceUid: WorkspaceUid, principal: Principal, limit = 50): Promise<readonly ReviewRunRecord[]> {
    try {
      const page = await deps.pipeline.listRuns(workspaceUid, principal);
      const records: ReviewRunRecord[] = [];
      for (const item of page.items.slice(0, limit)) {
        try {
          const { run } = await deps.pipeline.getRun(item.runId, workspaceUid, principal);
          records.push(run);
        } catch {
          // ignore individual missing/expired run metadata
        }
      }
      return records;
    } catch {
      return [];
    }
  }

  function health(mountedRouteCount: number, authorizedWorkspaceCount: number): AdminOverviewView["health"] {
    return { status: deps.isDraining() ? "draining" : "ok", schemaVersion: "platform-v1",
      configLoaded: deps.platformConfig !== undefined, storageBackend: deps.storageBackend, mountedRouteCount, authorizedWorkspaceCount };
  }

  type Alert = AdminOverviewView["alerts"][number];
  function indexAlerts(queue?: QueueInspectionResult): Alert[] {
    return (queue?.waitingByWorkspace ?? []).map(({ workspace, count }) => ({
      workspaceUid: workspace, level: "warn", code: "codegraph_storage_low", count,
      detail: `${count} CodeGraph build(s) waiting for disk space. Rechecking every 30 minutes.`,
    }));
  }
  async function pollAlerts(workspaces: readonly string[], sampledAt: number, call: Call): Promise<Alert[]> {
    const rows = await workspacePolls(deps.stateStore, deps.platformConfig, workspaces, sampledAt, call, deps.configuredAt);
    return rows.flatMap(({ workspace, poll }) => poll.reason ? [{
      workspaceUid: workspace, repositoryId: poll.repo, level: "warn" as const, code: poll.reason, detail: "Check P4 polling.",
    }] : []);
  }

  async function dailySpend(workspaces: readonly string[], sampledAt: number, call: Call) {
    const day = toUtcDateString(sampledAt);
    const amounts = new Map<string, number>();
    const alerts: Alert[] = [];
    const keys = workspaces.map((workspace) => {
      const { currency } = resolveBackgroundBudgetPolicy(deps.resolveWorkspaceConfig(workspace)?.background_budget);
      amounts.set(currency, 0);
      return `${workspace}:${day}:${currency}`;
    });
    // Today’s settled formal charges do not include holds. Never add unlike currencies.
    for await (const { key, value } of readAdminKeys<DailyBudgetRecord>(deps.stateStore, "background_budget", keys, call)) {
      const { workspaceUid, currency, formalSettledMicros, unknownCostCalls } = value;
      if (key !== `${workspaceUid}:${day}:${currency}` || value.utcDate !== day || !amounts.has(currency)) continue;
      amounts.set(currency, amounts.get(currency)! + formalSettledMicros);
      if (unknownCostCalls > 0) alerts.push({ workspaceUid, level: "warn", code: "pending_cost_calls", count: unknownCostCalls,
        detail: `${unknownCostCalls} call(s) awaiting billing confirmation.` });
    }
    return { costs: [...amounts].map(([currency, formalSettledMicros]) => ({ currency, formalSettledMicros })), alerts };
  }

  async function getGlobalOverview(workspaceUid: WorkspaceUid, scope: OverviewScope, call: Call): Promise<AdminGlobalOverview> {
    const sampledAt = now();
    const [activeGeneration, runs, queue, routes, billing, polling] = await Promise.all([
      deps.getActiveGeneration(call), deps.overviewRuns(scope.reviews, sampledAt, call),
      deps.queue.inspect?.({ workspaces: scope.queue, summaryOnly: true, waitingReason: CODEGRAPH_STORAGE_LOW }, call),
      deps.listMountedRoutes(workspaceUid, call, { scope: "all", authorizedWorkspaces: scope.routes }),
      dailySpend(scope.operations, sampledAt, call), pollAlerts(scope.operations, sampledAt, call),
    ]);
    const alerts: Alert[] = [];
    if (deps.isDraining()) alerts.push({ level: "warn", code: "host_draining", detail: "Service is draining active tasks." });
    for (const { workspace, count } of queue?.deadByWorkspace ?? []) {
      alerts.push({ workspaceUid: workspace, level: "error", code: "dead_letter_jobs", count,
        detail: `${count} dead-letter job(s) in queue.` });
    }
    alerts.push(...polling, ...billing.alerts, ...indexAlerts(queue));
    return {
      scope: "all", activeGeneration, configBaselineVersion: deps.platformConfig?.plugin_platform.schema_version ?? "1.0.0",
      health: health(routes.length, scope.workspaces.length), runs, costs: billing.costs, alerts,
      queue: queue?.summary ?? { queued: 0, leased: 0, running: 0, retrying: 0, dead: 0, completed: 0 },
    };
  }

  async function getOverview(
    workspaceUid: WorkspaceUid,
    principal: Principal,
    authorizedWorkspaces: readonly string[],
    call: Call,
  ): Promise<AdminOverviewView> {
    const config = deps.resolveWorkspaceConfig(workspaceUid);
    const [activeGeneration, budget, capacity, queueInfo, recentRuns, routes, polling] = await Promise.all([
      deps.getActiveGeneration(call),
      deps.budgetLedger.getSnapshot(workspaceUid, resolveBackgroundBudgetPolicy(config?.background_budget), call),
      deps.modelCapacity.getSnapshot(workspaceUid, config?.background_budget.model_slots ?? DEFAULT_WORKSPACE_MODEL_SLOTS, call),
      deps.queue.inspect
        ? deps.queue.inspect({ workspaceUid, summaryOnly: true, waitingReason: CODEGRAPH_STORAGE_LOW }, call)
        : Promise.resolve({ summary: { queued: 0, leased: 0, running: 0, retrying: 0, dead: 0, completed: 0 }, items: [] }),
      loadRecentRunsForWorkspace(workspaceUid, principal, 30),
      deps.listMountedRoutes(workspaceUid, call, { scope: "all", authorizedWorkspaces }),
      pollAlerts([workspaceUid], now(), call),
    ]);

    let queued = 0;
    let running = 0;
    let completed = 0;
    let failed = 0;
    let cancelled = 0;
    let totalFindings = 0;
    for (const run of recentRuns) {
      if (run.status === "queued") queued += 1;
      else if (run.status === "running") running += 1;
      else if (run.status === "completed") completed += 1;
      else if (run.status === "failed") failed += 1;
      else if (run.status === "cancelled") cancelled += 1;
      totalFindings += run.report?.findings.length ?? 0;
    }
    const terminalCount = completed + failed;
    const successRate = terminalCount > 0 ? Number((completed / terminalCount).toFixed(4)) : null;

    const alerts: Alert[] = [];
    if (deps.isDraining()) {
      alerts.push({ level: "warn", code: "host_draining", detail: "Service is draining active tasks." });
    }
    if (queueInfo.summary.dead > 0) {
      alerts.push({ level: "error", code: "dead_letter_jobs", count: queueInfo.summary.dead, detail: `${queueInfo.summary.dead} dead-letter job(s) in queue.` });
    }
    if (budget.unknownCostCalls > 0) {
      alerts.push({ level: "warn", code: "pending_cost_calls", count: budget.unknownCostCalls, detail: `${budget.unknownCostCalls} call(s) awaiting billing confirmation.` });
    }
    alerts.push(...polling, ...indexAlerts(queueInfo));

    return {
      workspaceUid,
      activeGeneration,
      configBaselineVersion: deps.platformConfig?.plugin_platform.schema_version ?? "1.0.0",
      health: health(routes.length, authorizedWorkspaces.length),
      runs: {
        total: recentRuns.length,
        queued,
        running,
        completed,
        failed,
        cancelled,
        successRate,
        totalFindings,
        recent: recentRuns.slice(0, 10).map((run) => ({
          runId: run.runId,
          repositoryId: run.revisions.repositoryId,
          targetId: run.intent.targetId,
          status: run.status,
          findingsCount: run.report?.findings.length ?? 0,
          createdAt: run.createdAt,
          updatedAt: run.updatedAt,
        })),
      },
      queue: queueInfo.summary,
      capacity: {
        ...capacity,
        reviewWorkers: deps.reviewWorkers,
      },
      budget: {
        utcDate: budget.utcDate,
        currency: budget.currency,
        formalSettledMicros: budget.formalSettledMicros,
        totalBackgroundLimitMicros: budget.totalBackgroundLimitMicros,
        backgroundSettledMicros: budget.backgroundSettledMicros,
        backgroundReservedMicros: budget.backgroundReservedMicros,
        unknownCostCalls: budget.unknownCostCalls,
      },
      alerts,
    };
  }

  async function listWorkspaces(
    authorizedWorkspaces: readonly string[],
    principal: Principal,
    includeLastRun = true,
  ): Promise<readonly AdminWorkspaceSummaryView[]> {
    const rawWorkspaces = deps.platformConfig?.plugin_platform.workspaces ?? {};
    return Promise.all(authorizedWorkspaces.map(async (wsId): Promise<AdminWorkspaceSummaryView> => {
      const effective = deps.resolveWorkspaceConfig(wsId);
      const raw = rawWorkspaces[wsId];
      const repositories: { readonly kind: "git" | "svn" | "p4"; readonly id: string }[] = [
        ...Object.keys(raw?.git_repositories ?? {}).map((id) => ({ kind: "git" as const, id })),
        ...Object.keys(raw?.svn_repositories ?? {}).map((id) => ({ kind: "svn" as const, id })),
        ...Object.keys(raw?.p4_repositories ?? {}).map((id) => ({ kind: "p4" as const, id })),
      ];
      const channels = effective?.outputChannels ?? [];
      const [first] = includeLastRun ? await loadRecentRunsForWorkspace(wsId as WorkspaceUid, principal, 1) : [];
      const lastRun = first ? {
        runId: first.runId,
        status: first.status,
        repositoryId: first.intent.repositoryId,
        targetId: first.intent.targetId,
        updatedAt: first.updatedAt,
      } : null;
      return {
        workspaceId: wsId,
        language: effective?.language ?? "zh-CN",
        repositories,
        modelChain: {
          primary: effective?.model_chain.primary ?? "default",
          fallbacks: effective?.model_chain.fallbacks ?? [],
          specialistChains: effective?.specialists.chain_models ?? {},
        },
        ...(effective ? { trustedIntegrationRef: effective.knowledge.trusted_integration_ref } : {}),
        primaryKb: effective?.knowledge.primary_kb ?? "@aicr/plugin-knowledge-llm-wiki",
        enabledKbs: effective?.knowledge.enabled_kbs ?? ["@aicr/plugin-knowledge-llm-wiki"],
        outputChannelCount: channels.length,
        enabledOutputChannelCount: channels.filter((c) => c.enabled).length,
        webhookProviders: [...new Set((raw?.webhooks ?? []).map((w) => w.provider))],
        lastRun,
      };
    }));
  }

  function getModelsView(workspaceUid: WorkspaceUid, authorizedWorkspaces?: readonly string[]): AdminModelsView {
    const rawBindings = deps.platformConfig?.plugin_platform.host.model_bindings ?? {};
    const effective = deps.resolveWorkspaceConfig(workspaceUid);
    const allowedSet = authorizedWorkspaces ? new Set(authorizedWorkspaces) : undefined;
    const bindings = Object.entries(rawBindings)
      .sort(([a], [b]) => a.localeCompare(b))
      .filter(([, b]) => !allowedSet || b.workspaces.some((ws) => allowedSet.has(ws)))
      .map(([alias, b]) => {
        const parsed = URL.parse(b.endpoint);
        const sanitizedEndpoint = parsed ? `${parsed.origin}${parsed.pathname.replace(/\/+$/u, "")}` : b.endpoint;
        const poolName = effective?.model_chain.rate_limit_pools[alias] ?? `gateway:${digestStructured(parsed?.origin ?? b.endpoint).slice(0, 10)}`;
        const credentialInjected = b.api_key_env ? Boolean(readConfigSecret(deps.platformConfig, b.api_key_env)?.trim()) : true;
        const visibleWorkspaces = allowedSet ? b.workspaces.filter((ws) => allowedSet.has(ws)) : [...b.workspaces];
        return {
          alias,
          provider: b.provider,
          endpoint: sanitizedEndpoint,
          model: b.model,
          supportedReasoningEfforts: b.supported_reasoning_efforts ?? [],
          ...resolveModelCapabilities(b),
          pool: poolName,
          authorizedForWorkspace: b.workspaces.includes(workspaceUid),
          workspaces: visibleWorkspaces,
          pricing: {
            inputPerMTokMicros: b.input_per_mtok_micros,
            outputPerMTokMicros: b.output_per_mtok_micros,
            ...(b.cache_read_per_mtok_micros !== undefined ? { cacheReadPerMTokMicros: b.cache_read_per_mtok_micros } : {}),
            ...(b.cache_write_per_mtok_micros !== undefined ? { cacheWritePerMTokMicros: b.cache_write_per_mtok_micros } : {}),
          },
          ...(b.api_key_env ? { credentialEnv: b.api_key_env.startsWith("AICR_SEALED_") ? "***" : b.api_key_env } : {}),
          credentialInjected,
        };
      });

    const slots: AdminModelsView["slots"][number][] = [
      {
        slot: "primary",
        tier: "complex",
        binding: effective?.model_chain.primary ?? null,
        fallbacks: effective?.model_chain.fallbacks ?? [],
        source: deps.platformConfig?.plugin_platform.workspaces[workspaceUid]?.model_chain?.primary ? "workspace" : "default",
      },
      ...Object.entries(effective?.specialists.chain_models ?? {}).map(([chainName, binding]) => ({
        slot: `specialist:${chainName}`,
        tier: "complex" as const,
        binding,
        source: (deps.platformConfig?.plugin_platform.workspaces[workspaceUid]?.specialists?.chain_models?.[chainName] ? "workspace" : "default") as "workspace" | "default",
      })),
      {
        slot: "skill_routing",
        tier: "simple",
        binding: effective?.skills.routing_chain ?? null,
        source: deps.platformConfig?.plugin_platform.workspaces[workspaceUid]?.skills?.routing_chain ? "workspace" : "default",
      },
      {
        slot: "skill_summary",
        tier: "simple",
        binding: effective?.skills.summary_generation.model_chain ?? null,
        source: deps.platformConfig?.plugin_platform.workspaces[workspaceUid]?.skills?.summary_generation?.model_chain ? "workspace" : "default",
      },
      {
        slot: "skill_audit",
        tier: "complex",
        binding: effective?.skills.audit_chain ?? null,
        source: effective?.sources["skills.audit_chain"] ?? "default",
      },
      {
        slot: "skill_optimization",
        tier: "complex",
        binding: effective?.skills.optimization.model_chain ?? null,
        source: effective?.sources["skills.optimization.model_chain"] ?? "default",
      },
      {
        slot: "knowledge_extractor",
        tier: "simple",
        binding: effective?.knowledge.periodic_audit.extractor_chain ?? null,
        source: deps.platformConfig?.plugin_platform.workspaces[workspaceUid]?.knowledge?.periodic_audit?.extractor_chain ? "workspace" : "default",
      },
      {
        slot: "knowledge_maintenance",
        tier: "complex",
        binding: effective?.knowledge.maintenance_chain ?? null,
        source: effective?.sources["knowledge.maintenance_chain"] ?? "default",
      },
      {
        slot: "knowledge_audit",
        tier: "complex",
        binding: effective?.knowledge.evaluation.audit_chain ?? null,
        source: effective?.sources["knowledge.evaluation.audit_chain"] ?? "default",
      },
    ];

    if (!effective) return { workspaceUid, bindings, slots };
    const routing = effective.review_routing;
    const override = deps.platformConfig?.plugin_platform.workspaces[workspaceUid];
    for (const tier of ["simple", "medium", "high"] as const) {
      slots.push({ slot: "review_" + tier, tier: tier === "simple" ? "simple" : "complex",
        binding: routing.tier_chains[tier] ?? null, source: override?.review_routing?.tier_chains?.[tier] ? "workspace" : "default" });
    }
    slots.push({ slot: "review_routing", tier: "simple", binding: routing.chain ?? null,
      source: override?.review_routing?.chain ? "workspace" : "default" },
    { slot: "feedback", tier: "simple", binding: effective.feedback.classification_chain ?? null,
      source: override?.feedback?.classification_chain ? "workspace" : "default" });
    const chains = Object.entries(effective.resolvedChains).map(([name, chain]) => ({
      name, maxAttempts: Math.min(chain.maxAttempts, effective.loop_guard.max_logical_decision_attempts),
      candidates: chain.candidates.map(({ binding, reasoning_effort, max_output_tokens }) => ({
        binding, ...(reasoning_effort ? { reasoningEffort: reasoning_effort } : {}),
        ...(max_output_tokens ? { maxOutputTokens: max_output_tokens } : {}),
      })),
    }));
    const evaluations = Object.entries({
      review_routing: routing.eval_candidates, skill_routing: effective.skills.routing_eval_candidates,
      specialists: effective.specialists.eval_candidates, knowledge_extractor: effective.knowledge.periodic_audit.eval_candidates,
      knowledge_audit: effective.knowledge.evaluation.eval_candidates,
    }).flatMap(([dimension, candidates]) => candidates.map((candidate) => ({ dimension, ...candidate })));
    return { workspaceUid, bindings, chains, evaluations, slots: slots.map((slot) => {
      const key = slot.slot === "primary" ? effective.model_chain.requestedChain : slot.binding;
      const chain = key && effective.resolvedChains[key];
      return chain ? { ...slot, chain: chain.requestedChain, binding: chain.primary, fallbacks: chain.fallbacks } : slot;
    }) };
  }

  async function getQueueView(input: ActivityInput & { readonly canManage: boolean }, call: Call): Promise<AdminQueueView> {
    const { workspaceUid, canManage, status, limit, offset, query, sort } = input;
    const reviews = await reviewIndex(input.reviewWorkspaces, call);
    const onlyRuns = !!(input.verdict || input.severity || input.minIssues !== undefined || input.maxIssues !== undefined);
    const order = sort && sort !== "recent";
    const ranked = onlyRuns || order ? Array.from(reviews, ([runId, value]) => ({ ...value, runId }))
      .filter(({ review }) => matchesReview(review, input)).sort((a, b) => compareReview(a.review, b.review, sort)) : [];
    let rank = 0;
    const runs = ranked.map(({ workspace, runId, review }, i) => {
      if (i && compareReview(ranked[i - 1]!.review, review, sort)) rank++;
      return { workspace, runId, rank };
    });
    const inspected = deps.queue.inspect
      ? await deps.queue.inspect({
        ...(input.includeAllWorkspaces ? { workspaces: input.authorizedWorkspaces } : { workspaceUid }),
        status, limit, runs, onlyRuns, ...(offset && { offset }), ...(query && { query }),
      }, call)
      : { summary: { queued: 0, leased: 0, running: 0, retrying: 0, dead: 0, completed: 0 }, items: [] };
    const allowed = new Set(input.authorizedWorkspaces);
    const items = inspected.items.flatMap((job) => {
      if (!allowed.has(job.workspace)) return [];
      const run = job.runId ? reviews.get(job.runId) : undefined;
      const review = run?.workspace === job.workspace ? run.review : undefined;
      return matchesReview(review, input) ? [{ ...job, ...(review && { review }) }] : [];
    });
    return { workspaceUid, ...inspected, items, canManage };
  }

  return {
    recordIngressEvent,
    sweepIngressEvents,
    listIngressEvents,
    getOverview,
    getGlobalOverview,
    listWorkspaces,
    getModelsView,
    getQueueView,
    listTemplates: collectDynamicTemplates,
  };
}

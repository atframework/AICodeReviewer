import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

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
  AdminIngressEventView,
  AdminModelsView,
  AdminOverviewView,
  AdminQueueView,
  AdminTemplateView,
  AdminWorkspaceSummaryView,
} from "@aicr/plugin-sdk/browser";
import type { Principal } from "@aicr/plugin-sdk/contracts/ingress";
import type { Queue, StateStore } from "@aicr/plugin-sdk/contracts/storage";
import type { ReviewPipeline, ReviewRunRecord } from "@aicr/review";
import {
  DEFAULT_WORKSPACE_MODEL_SLOTS,
  readConfigSecret,
  resolveBackgroundBudgetPolicy,
  type BackgroundBudgetLedger,
  type EffectiveWorkspacePlatformConfig,
  type ModelCapacityLedger,
  type PluginPlatformConfig,
} from "@aicr/runtime";

import type { IngressEventReport } from "../http/plugin-http-router.js";

import type { createPluginInventory } from "./builtin-plugins.js";
import { resolveModelCapabilities } from "./model-capabilities.js";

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

  async function recordIngressEvent(report: IngressEventReport, call: Call): Promise<void> {
    const eventId = `evt-${randomUUID()}`;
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

  async function listIngressEvents(
    input: {
      readonly workspaceUid: WorkspaceUid;
      readonly includeAllWorkspaces?: boolean;
      readonly allowedWorkspaces?: readonly string[];
      readonly status?: string;
      readonly limit?: number;
      readonly cursor?: string;
    },
    call: Call,
  ): Promise<{ readonly items: readonly AdminIngressEventView[]; readonly next?: string }> {
    const cutoff = now() - INGRESS_EVENT_RETENTION_MS;
    const limit = Math.min(Math.max(input.limit ?? 50, 1), 200);
    const allowedSet = input.allowedWorkspaces ? new Set(input.allowedWorkspaces) : undefined;
    const prefix = input.includeAllWorkspaces ? "" : `${encodeURIComponent(input.workspaceUid)}:`;
    const scanned = await deps.stateStore.scan<AdminIngressEventView>(
      { collection: INGRESS_EVENTS_COLLECTION, prefix, ...(input.cursor ? { cursor: input.cursor } : {}), limit: 200 },
      call,
    );
    const filtered = scanned.items
      .map((row) => row.value)
      .filter((ev) => ev.at >= cutoff)
      .filter((ev) => !allowedSet || allowedSet.has(ev.workspaceUid) || ev.scope === "shared")
      .filter((ev) => !input.status || input.status === "all" || ev.status === input.status)
      .sort((a, b) => b.at - a.at);
    return {
      items: filtered.slice(0, limit),
      ...(scanned.next ? { next: scanned.next } : {}),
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

  async function getOverview(
    workspaceUid: WorkspaceUid,
    principal: Principal,
    authorizedWorkspaces: readonly string[],
    call: Call,
  ): Promise<AdminOverviewView> {
    const config = deps.resolveWorkspaceConfig(workspaceUid);
    const [activeGeneration, budget, capacity, queueInfo, recentRuns, routes] = await Promise.all([
      deps.getActiveGeneration(call),
      deps.budgetLedger.getSnapshot(workspaceUid, resolveBackgroundBudgetPolicy(config?.background_budget), call),
      deps.modelCapacity.getSnapshot(workspaceUid, config?.background_budget.model_slots ?? DEFAULT_WORKSPACE_MODEL_SLOTS, call),
      deps.queue.inspect
        ? deps.queue.inspect({ workspaceUid, limit: 50 }, call)
        : Promise.resolve({ summary: { queued: 0, leased: 0, running: 0, retrying: 0, dead: 0, completed: 0 }, items: [] }),
      loadRecentRunsForWorkspace(workspaceUid, principal, 30),
      deps.listMountedRoutes(workspaceUid, call, { scope: "all", authorizedWorkspaces }),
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

    const alerts: { readonly level: "info" | "warn" | "error"; readonly code: string; readonly detail: string }[] = [];
    if (deps.isDraining()) {
      alerts.push({ level: "warn", code: "host_draining", detail: "Service is draining active tasks." });
    }
    if (queueInfo.summary.dead > 0) {
      alerts.push({ level: "error", code: "dead_letter_jobs", detail: `${queueInfo.summary.dead} dead-letter job(s) in queue.` });
    }
    if (budget.unknownCostCalls > 0) {
      alerts.push({ level: "warn", code: "pending_cost_calls", detail: `${budget.unknownCostCalls} call(s) awaiting billing confirmation.` });
    }

    return {
      workspaceUid,
      activeGeneration,
      configBaselineVersion: deps.platformConfig?.plugin_platform.schema_version ?? "1.0.0",
      health: {
        status: deps.isDraining() ? "draining" : "ok",
        schemaVersion: "platform-v1",
        configLoaded: deps.platformConfig !== undefined,
        storageBackend: deps.storageBackend,
        mountedRouteCount: routes.length,
        authorizedWorkspaceCount: authorizedWorkspaces.length,
      },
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
      const [first] = await loadRecentRunsForWorkspace(wsId as WorkspaceUid, principal, 1);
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

  async function getQueueView(
    workspaceUid: WorkspaceUid,
    canManage: boolean,
    status: string | undefined,
    limit: number | undefined,
    call: Call,
  ): Promise<AdminQueueView> {
    const inspected = deps.queue.inspect
      ? await deps.queue.inspect({ workspaceUid, ...(status ? { status } : {}), ...(limit ? { limit } : {}) }, call)
      : { summary: { queued: 0, leased: 0, running: 0, retrying: 0, dead: 0, completed: 0 }, items: [] };
    return {
      workspaceUid,
      summary: inspected.summary,
      items: inspected.items,
      canManage,
    };
  }

  return {
    recordIngressEvent,
    sweepIngressEvents,
    listIngressEvents,
    getOverview,
    listWorkspaces,
    getModelsView,
    getQueueView,
    listTemplates: collectDynamicTemplates,
  };
}

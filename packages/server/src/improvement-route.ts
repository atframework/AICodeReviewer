import { resolve } from "node:path";
import type { Context } from "hono";
import { contentHashOf, DEFAULT_IMPROVEMENT_KNOWLEDGE_MIB, type AppConfig } from "@aicr/core";
import {
  createAgentOrchestrationStore,
  improvementCardStatus,
  IMPROVEMENT_CLOSED_WITHOUT_EVIDENCE,
  MAX_IMPROVEMENT_LIBRARIES,
  type AgentImprovementCard,
  type AgentImprovementLibraryRecord,
  type ImprovementActionTask,
  type ImprovementJobStatus,
  type ImprovementLibraryActivity,
  type StoreDb,
} from "@aicr/store";

export type ImprovementIssueStatus = ReturnType<typeof improvementCardStatus>;
export type ImprovementLibraryLabelSource = "active_config" | "run_history" | "unmatched";
export type ImprovementActionUnavailableReason =
  | "orchestration_unavailable"
  | "improvement_loop_disabled"
  | "export_pending"
  | "no_exported_task";

export interface ImprovementReportsReaderOptions {
  readonly store: StoreDb;
  readonly namespace: string;
  readonly baseDir: string;
  readonly currentConfig: () => Promise<AppConfig> | AppConfig;
  readonly actionsEnabled?: () => boolean;
}

const HEX_64_PATTERN = /^[a-f0-9]{64}$/u;
const ALLOWED_STATUSES = new Set(["all", "active", "open", "reopened", "resolved", "closed"]);
const ALLOWED_COMPONENTS = new Set(["all", "agent", "model", "tool"]);
const ALLOWED_SORTS = new Set(["default", "count", "last_seen", "first_seen"]);

function isActiveStatus(status: ImprovementIssueStatus) {
  return status === "open" || status === "reopened";
}

function parsePositiveInt(value: string | undefined, fallback: number, max: number): number | null {
  if (value === undefined || value === "") return fallback;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= max ? parsed : null;
}

function staticWorkspaceLibraries(config: AppConfig, namespace: string, baseDir: string): Map<string, string> {
  const map = new Map<string, string>();
  const knowledgeDir = config.agent?.improvement_loop?.knowledge_dir;
  if (!knowledgeDir) return map;
  const root = resolve(baseDir, knowledgeDir);
  for (const workspaceId of Object.keys(config.workspaces?.instances ?? {})) {
    map.set(contentHashOf([namespace, root, workspaceId]), workspaceId);
  }
  return map;
}

function resolveLibraryIdentity(
  libraryId: string,
  staticWorkspaces: ReadonlyMap<string, string>,
  activity: ImprovementLibraryActivity | undefined,
) {
  const staticWorkspace = staticWorkspaces.get(libraryId);
  const workspaceSet = new Set<string>();
  if (staticWorkspace) workspaceSet.add(staticWorkspace);
  for (const id of activity?.workspaceIds ?? []) workspaceSet.add(id);
  const workspaceIds = [...workspaceSet];
  const repoRefs = [...(activity?.repoRefs ?? [])];
  if (staticWorkspace) {
    const label = repoRefs.length === 1 ? `${staticWorkspace} (${repoRefs[0]})` : staticWorkspace;
    return { label, labelSource: "active_config" as const, workspaceIds, repoRefs };
  }
  if (workspaceIds.length > 0) {
    const base = workspaceIds.join(", ");
    const label = repoRefs.length === 1
      ? `${base} (${repoRefs[0]})`
      : repoRefs.length > 1
        ? `${base} (${repoRefs[0]} +${repoRefs.length - 1})`
        : `${base} · ${libraryId.slice(0, 8)}`;
    return { label, labelSource: "run_history" as const, workspaceIds, repoRefs };
  }
  return { label: libraryId.slice(0, 12), labelSource: "unmatched" as const, workspaceIds, repoRefs };
}

function reopenCause(card: AgentImprovementCard) {
  if (improvementCardStatus(card) !== "reopened") return undefined;
  if (card.resolution?.fix === IMPROVEMENT_CLOSED_WITHOUT_EVIDENCE) return "new_evidence";
  return card.resolution?.verifiedScope ? "verified_scope" : "unclassified";
}

function summarizeCardStatuses(cards: readonly AgentImprovementCard[]) {
  let open = 0;
  let reopened = 0;
  let resolved = 0;
  let closed = 0;
  for (const card of cards) {
    const status = improvementCardStatus(card);
    if (status === "resolved") resolved++;
    else if (status === "closed") closed++;
    else if (status === "reopened") reopened++;
    else open++;
  }
  return { total: cards.length, open, reopened, resolved, closed };
}

function actionAvailability(options: {
  readonly actionsEnabled: boolean;
  readonly configEnabled: boolean;
  readonly pendingExport: boolean;
  readonly actionTask: ImprovementActionTask | null;
}): { readonly actionTask: ImprovementActionTask | null; readonly actionUnavailableReason: ImprovementActionUnavailableReason | null } {
  if (!options.actionsEnabled) return { actionTask: null, actionUnavailableReason: "orchestration_unavailable" };
  if (!options.configEnabled) return { actionTask: null, actionUnavailableReason: "improvement_loop_disabled" };
  if (!options.actionTask) {
    return { actionTask: null, actionUnavailableReason: options.pendingExport ? "export_pending" : "no_exported_task" };
  }
  return { actionTask: options.actionTask, actionUnavailableReason: null };
}

function emptyStatusCounts(): Record<ImprovementJobStatus, number> {
  return {
    pending: 0, applied: 0, exported: 0, no_issue: 0,
    insufficient_evidence: 0, failed: 0, skipped: 0, preview: 0,
  };
}

function readConfigSummary(config: AppConfig) {
  const policy = config.agent?.improvement_loop;
  const modelChain = policy?.model_chain ?? null;
  const knowledgeDirConfigured = Boolean(policy?.knowledge_dir);
  const maxKnowledgeMib = policy?.max_knowledge_mib ?? DEFAULT_IMPROVEMENT_KNOWLEDGE_MIB;
  return {
    enabled: Boolean(modelChain && knowledgeDirConfigured),
    modelChain,
    knowledgeDirConfigured,
    maxKnowledgeMib,
  };
}

function compareCards(
  sort: "default" | "count" | "last_seen" | "first_seen",
  a: { readonly status: ImprovementIssueStatus; readonly count: number; readonly lastAt: number; readonly firstAt: number; readonly id: string; readonly libraryId: string },
  b: { readonly status: ImprovementIssueStatus; readonly count: number; readonly lastAt: number; readonly firstAt: number; readonly id: string; readonly libraryId: string },
): number {
  if (sort === "count") {
    return b.count - a.count || b.lastAt - a.lastAt || a.id.localeCompare(b.id) || a.libraryId.localeCompare(b.libraryId);
  }
  if (sort === "last_seen") {
    return b.lastAt - a.lastAt || b.count - a.count || a.id.localeCompare(b.id) || a.libraryId.localeCompare(b.libraryId);
  }
  if (sort === "first_seen") {
    return b.firstAt - a.firstAt || b.count - a.count || a.id.localeCompare(b.id) || a.libraryId.localeCompare(b.libraryId);
  }
  return Number(isActiveStatus(b.status)) - Number(isActiveStatus(a.status))
    || b.count - a.count
    || b.lastAt - a.lastAt
    || a.id.localeCompare(b.id)
    || a.libraryId.localeCompare(b.libraryId);
}

export function createImprovementReportsReader(options: ImprovementReportsReaderOptions) {
  const queue = createAgentOrchestrationStore(options.store, options.namespace);

  async function listReports(c: Context): Promise<Response> {
    c.header("Cache-Control", "no-store");
    const libraryParam = c.req.query("library")?.trim();
    const workspaceParam = c.req.query("workspace")?.trim();
    const statusParam = c.req.query("status")?.trim() || "all";
    const componentParam = c.req.query("component")?.trim() || "all";
    const queryParam = c.req.query("q")?.trim() || "";
    const sortParam = c.req.query("sort")?.trim() || "default";
    const page = parsePositiveInt(c.req.query("page"), 1, 1_000_000);
    const limit = parsePositiveInt(c.req.query("limit"), 20, 100);

    if (libraryParam && !HEX_64_PATTERN.test(libraryParam)) {
      return c.json({ error: "bad_request", message: "library must be a 64-character lowercase hex identifier." }, 400);
    }
    if (workspaceParam && workspaceParam.length > 128) {
      return c.json({ error: "bad_request", message: "workspace must be at most 128 characters." }, 400);
    }
    if (!ALLOWED_STATUSES.has(statusParam)) {
      return c.json({ error: "bad_request", message: "status must be one of all, active, open, reopened, resolved, or closed." }, 400);
    }
    if (!ALLOWED_COMPONENTS.has(componentParam)) {
      return c.json({ error: "bad_request", message: "component must be one of all, agent, model, or tool." }, 400);
    }
    if (!ALLOWED_SORTS.has(sortParam)) {
      return c.json({ error: "bad_request", message: "sort must be one of default, count, last_seen, or first_seen." }, 400);
    }
    if (queryParam.length > 128) {
      return c.json({ error: "bad_request", message: "q must be at most 128 characters." }, 400);
    }
    if (page === null || limit === null) {
      return c.json({ error: "bad_request", message: "page and limit must be positive integers." }, 400);
    }

    try {
      const [config, libraryRecords, activity] = await Promise.all([
        Promise.resolve(options.currentConfig()),
        queue.listImprovementLibraries(),
        queue.summarizeImprovementActivity({
          recentLimit: 30,
          ...(libraryParam ? { libraryId: libraryParam } : {}),
          ...(workspaceParam ? { workspaceId: workspaceParam } : {}),
        }),
      ]);
      const configSummary = readConfigSummary(config);
      const actionsEnabled = options.actionsEnabled?.() ?? false;
      const staticWorkspaces = staticWorkspaceLibraries(config, options.namespace, options.baseDir);
      const activityByLibrary = new Map(activity.libraries.map(item => [item.libraryId, item]));

      let usedBytes = 0;
      const resolvedLibraries = libraryRecords.map((record: AgentImprovementLibraryRecord) => {
        usedBytes += record.bytes;
        const libActivity = activityByLibrary.get(record.libraryId);
        const identity = resolveLibraryIdentity(record.libraryId, staticWorkspaces, libActivity);
        const cardCounts = summarizeCardStatuses(record.library.cards);
        const pendingExport = (libActivity?.statusCounts.applied ?? 0) > 0;
        const action = actionAvailability({
          actionsEnabled,
          configEnabled: configSummary.enabled,
          pendingExport,
          actionTask: libActivity?.actionTask ?? null,
        });
        return {
          record,
          summary: {
            libraryId: record.libraryId,
            label: identity.label,
            labelSource: identity.labelSource,
            workspaceIds: identity.workspaceIds,
            repoRefs: identity.repoRefs,
            edition: record.edition,
            bytes: record.bytes,
            cardCounts,
            withdrawnCount: record.library.withdrawn?.length ?? 0,
            overflow: record.library.overflow,
            reviewNeeded: record.library.reviewNeeded ?? 0,
            latestRunAt: libActivity?.latestRunAt ?? null,
            pendingExport,
            actionTask: action.actionTask,
            actionUnavailableReason: action.actionUnavailableReason,
          },
          activity: libActivity,
        };
      });

      resolvedLibraries.sort((a, b) =>
        (b.summary.cardCounts.open + b.summary.cardCounts.reopened) - (a.summary.cardCounts.open + a.summary.cardCounts.reopened)
        || b.summary.cardCounts.total - a.summary.cardCounts.total
        || a.summary.label.localeCompare(b.summary.label)
        || a.summary.libraryId.localeCompare(b.summary.libraryId),
      );

      const scopedLibraries = resolvedLibraries.filter(entry => {
        if (libraryParam && entry.summary.libraryId !== libraryParam) return false;
        if (workspaceParam && !entry.summary.workspaceIds.includes(workspaceParam)) return false;
        return true;
      });

      const scopedCardsSummary = {
        total: 0, open: 0, reopened: 0, resolved: 0, closed: 0, withdrawn: 0, overflow: 0, reviewNeeded: 0,
      };
      const reopenCauses = { new_evidence: 0, verified_scope: 0, unclassified: 0 };
      const needle = queryParam.toLowerCase();
      const matchedItems = [];
      for (const entry of scopedLibraries) {
        scopedCardsSummary.total += entry.summary.cardCounts.total;
        scopedCardsSummary.open += entry.summary.cardCounts.open;
        scopedCardsSummary.reopened += entry.summary.cardCounts.reopened;
        scopedCardsSummary.resolved += entry.summary.cardCounts.resolved;
        scopedCardsSummary.closed += entry.summary.cardCounts.closed;
        scopedCardsSummary.withdrawn += entry.summary.withdrawnCount;
        scopedCardsSummary.overflow += entry.summary.overflow;
        scopedCardsSummary.reviewNeeded += entry.summary.reviewNeeded;

        for (const card of entry.record.library.cards) {
          const status = improvementCardStatus(card);
          const cause = reopenCause(card);
          if (cause) reopenCauses[cause]++;
          if (statusParam === "active" && !isActiveStatus(status)) continue;
          if (statusParam !== "all" && statusParam !== "active" && status !== statusParam) continue;
          if (componentParam !== "all" && card.component !== componentParam) continue;
          if (needle) {
            const haystack = [
              card.code, card.stage, card.component, card.analysis, card.check, card.evidence, card.id,
              entry.summary.label, entry.summary.libraryId, ...entry.summary.workspaceIds, ...entry.summary.repoRefs,
            ].join("\n").toLowerCase();
            if (!haystack.includes(needle)) continue;
          }
          matchedItems.push({
            libraryId: entry.summary.libraryId,
            libraryLabel: entry.summary.label,
            libraryLabelSource: entry.summary.labelSource,
            workspaceIds: entry.summary.workspaceIds,
            repoRefs: entry.summary.repoRefs,
            edition: entry.summary.edition,
            id: card.id,
            status,
            component: card.component,
            ...(cause ? { reopenCause: cause } : {}),
            stage: card.stage,
            code: card.code,
            count: card.count,
            firstAt: card.firstAt,
            lastAt: card.lastAt,
            firstRunId: card.firstRunId,
            lastRunId: card.lastRunId,
            analysis: card.analysis,
            check: card.check,
            evidence: card.evidence,
            sampleCount: card.samples.length,
            noteCount: card.notes?.length ?? 0,
            resolution: card.resolution ?? null,
            reopenedAt: card.reopenedAt ?? null,
            actionTask: entry.summary.actionTask,
            actionUnavailableReason: entry.summary.actionUnavailableReason,
          });
        }
      }

      matchedItems.sort((a, b) => compareCards(sortParam as "default" | "count" | "last_seen" | "first_seen", a, b));
      const offset = (page - 1) * limit;
      const pagedItems = matchedItems.slice(offset, offset + limit);
      const hasMore = offset + limit < matchedItems.length;

      let jobSummary: {
        readonly nowMs: number;
        readonly scannedRuns: number;
        readonly truncated: boolean;
        readonly total: number;
        readonly backlogCount: number;
        readonly oldestBacklogAt: number | null;
        readonly oldestBacklogAgeMs: number | null;
        readonly statusCounts: Readonly<Record<ImprovementJobStatus, number>>;
        readonly reasonCounts: Readonly<Record<string, number>>;
      };
      if (!libraryParam && !workspaceParam) {
        jobSummary = {
          nowMs: activity.nowMs,
          scannedRuns: activity.scannedRuns,
          truncated: activity.truncated,
          total: activity.totalJobs,
          backlogCount: activity.backlogCount,
          oldestBacklogAt: activity.oldestBacklogAt,
          oldestBacklogAgeMs: activity.oldestBacklogAt !== null ? Math.max(0, activity.nowMs - activity.oldestBacklogAt) : null,
          statusCounts: activity.statusCounts,
          reasonCounts: activity.reasonCounts,
        };
      } else {
        const scopedStatusCounts = emptyStatusCounts();
        let scopedTotal = 0;
        let scopedOldest: number | null = null;
        const scopedReasons: Record<string, number> = {};
        for (const lib of activity.libraries) {
          if (libraryParam && lib.libraryId !== libraryParam) continue;
          if (workspaceParam) {
            const staticWorkspace = staticWorkspaces.get(lib.libraryId);
            if (staticWorkspace !== workspaceParam && !lib.workspaceIds.includes(workspaceParam)) continue;
          }
          scopedTotal += lib.totalJobs;
          for (const [key, count] of Object.entries(lib.statusCounts) as [ImprovementJobStatus, number][]) {
            scopedStatusCounts[key] += count;
          }
          for (const [reason, count] of Object.entries(lib.reasonCounts)) {
            scopedReasons[reason] = (scopedReasons[reason] ?? 0) + count;
          }
          if (lib.oldestBacklogAt !== null && (scopedOldest === null || lib.oldestBacklogAt < scopedOldest)) {
            scopedOldest = lib.oldestBacklogAt;
          }
        }
        jobSummary = {
          nowMs: activity.nowMs,
          scannedRuns: activity.scannedRuns,
          truncated: activity.truncated,
          total: scopedTotal,
          backlogCount: scopedStatusCounts.pending + scopedStatusCounts.applied,
          oldestBacklogAt: scopedOldest,
          oldestBacklogAgeMs: scopedOldest !== null ? Math.max(0, activity.nowMs - scopedOldest) : null,
          statusCounts: scopedStatusCounts,
          reasonCounts: scopedReasons,
        };
      }

      const labelByLibrary = new Map(resolvedLibraries.map(entry => [entry.summary.libraryId, entry.summary.label]));
      const recentJobs = activity.recentJobs.map(job => {
        const label = labelByLibrary.get(job.libraryId)
          ?? staticWorkspaces.get(job.libraryId)
          ?? (job.repoRef ? `${job.workspaceId} (${job.repoRef})` : job.workspaceId);
        return { ...job, libraryLabel: label };
      });

      return c.json({
        config: configSummary,
        quota: {
          librariesUsed: libraryRecords.length,
          librariesLimit: MAX_IMPROVEMENT_LIBRARIES,
          usedBytes,
          maxBytes: configSummary.maxKnowledgeMib * 1024 * 1024,
        },
        summary: {
          cards: scopedCardsSummary, reopenCauses,
          jobs: jobSummary,
        },
        libraries: resolvedLibraries.map(entry => entry.summary),
        items: pagedItems,
        total: matchedItems.length,
        page,
        limit,
        hasMore,
        recentJobs,
      });
    } catch {
      return c.json({ error: "stats_unavailable", message: "Improvement reports are unavailable for this request." }, 503);
    }
  }

  async function getIssue(c: Context): Promise<Response> {
    c.header("Cache-Control", "no-store");
    const libraryId = c.req.param("libraryId");
    const issueId = c.req.param("issueId");
    if (!libraryId || !HEX_64_PATTERN.test(libraryId) || !issueId || !HEX_64_PATTERN.test(issueId)) {
      return c.json({ error: "bad_request", message: "libraryId and issueId must be 64-character lowercase hex identifiers." }, 400);
    }
    try {
      const [config, record, exportedTask, activity] = await Promise.all([
        Promise.resolve(options.currentConfig()),
        queue.readImprovementLibraryRecord(libraryId),
        queue.findExportedImprovementTask(libraryId),
        queue.summarizeImprovementActivity({ recentLimit: 0, libraryId }),
      ]);
      if (!record) {
        return c.json({ error: "not_found", message: "Improvement library not found." }, 404);
      }
      const card = record.library.cards.find(entry => entry.id === issueId);
      if (!card) {
        const withdrawn = Boolean(record.library.withdrawn?.includes(issueId));
        return c.json({
          error: "not_found",
          withdrawn,
          message: withdrawn ? "This issue card has been withdrawn." : "Improvement issue not found.",
        }, 404);
      }
      const configSummary = readConfigSummary(config);
      const staticWorkspaces = staticWorkspaceLibraries(config, options.namespace, options.baseDir);
      const libActivity = activity.libraries.find(entry => entry.libraryId === libraryId);
      const identity = resolveLibraryIdentity(libraryId, staticWorkspaces, libActivity);
      const pendingExport = (libActivity?.statusCounts.applied ?? 0) > 0;
      const action = actionAvailability({
        actionsEnabled: options.actionsEnabled?.() ?? false,
        configEnabled: configSummary.enabled,
        pendingExport,
        actionTask: exportedTask ?? libActivity?.actionTask ?? null,
      });
      return c.json({
        library: {
          libraryId,
          label: identity.label,
          labelSource: identity.labelSource,
          workspaceIds: identity.workspaceIds,
          repoRefs: identity.repoRefs,
          edition: record.edition,
          bytes: record.bytes,
          overflow: record.library.overflow,
          reviewNeeded: record.library.reviewNeeded ?? 0,
          withdrawnCount: record.library.withdrawn?.length ?? 0,
          pendingExport,
          actionTask: action.actionTask,
          actionUnavailableReason: action.actionUnavailableReason,
        },
        issue: {
          id: card.id,
          status: improvementCardStatus(card),
          reopenCause: reopenCause(card),
          component: card.component,
          stage: card.stage,
          code: card.code,
          count: card.count,
          firstAt: card.firstAt,
          lastAt: card.lastAt,
          firstRunId: card.firstRunId,
          lastRunId: card.lastRunId,
          evidence: card.evidence,
          samples: card.samples,
          analysis: card.analysis,
          check: card.check,
          notes: card.notes ?? [],
          resolution: card.resolution ?? null,
          ...(card.resolution?.fix === IMPROVEMENT_CLOSED_WITHOUT_EVIDENCE ? { closureReason: card.resolution.verification } : {}),
          reopenedAt: card.reopenedAt ?? null,
        },
      });
    } catch {
      return c.json({ error: "stats_unavailable", message: "Improvement issue detail is unavailable for this request." }, 503);
    }
  }

  return { listReports, getIssue };
}

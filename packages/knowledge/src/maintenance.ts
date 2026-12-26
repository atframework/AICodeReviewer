import { randomUUID } from "node:crypto";

import {
  createSdkError,
  digestStructured,
  ErrorCode,
  SdkError,
  type Call,
  type Change,
  type Page,
  type Ref,
  type WorkspaceId,
  type WorkspaceUid,
} from "@aicr/plugin-sdk";
import type {
  Judge,
  KnowledgeEntry,
  KnowledgeObligation,
  KnowledgeStore,
  UnmergedKnowledgeConfig,
} from "@aicr/plugin-sdk/contracts/knowledge";
import type { StateCommit, StatePrecondition, StateRow, StateStore } from "@aicr/plugin-sdk/contracts/storage";
import type { BackgroundBudgetConfig } from "@aicr/plugin-sdk/contracts/telemetry";
import type { BackgroundBudgetLedger } from "@aicr/runtime";

import { buildKnowledgeScopeKey } from "./index.js";
import { indexWikiUpdate } from "./update-opportunities.js";

const DELTA_COLLECTION = "review_knowledge_delta";
export const TEMP_SCOPE_COLLECTION = "unmerged_temp_scope";
const QUARANTINE_COLLECTION = "knowledge_update_quarantine";
const DIAGNOSTICS_COLLECTION = "runtime_diagnostics_card";
const DAY_MS = 86_400_000;

export interface ReviewKnowledgeDelta {
  readonly deltaKey: string;
  readonly workspaceUid: WorkspaceUid;
  readonly rootRunId: string;
  readonly repositoryId: string;
  readonly purpose: "formal" | "temporary";
  readonly scopeKey: string;
  readonly sourceRevision: string;
  readonly commitTimestampMs: number;
  readonly changeIdentity?: string;
  readonly changeOpenSeq?: number;
  readonly finishReason: "completed" | "no_findings" | "cancelled" | "failed";
  readonly changedPaths: readonly string[];
  readonly hitEntryIds: readonly string[];
  readonly missedQueries: readonly string[];
  readonly obligations: readonly KnowledgeObligation[];
  readonly maintenanceStatus: "pending" | "completed" | "skipped_cancelled" | "deferred_budget" | "empty_delta";
  readonly preparedMaintenance?: PreparedMaintenance;
  readonly maintenanceResult?: MaintenanceResult;
  readonly recordedAt: number;
}

type MaintenanceChange =
  | { readonly kind: "commit"; readonly change: Change<KnowledgeEntry> }
  | { readonly kind: "tombstone"; readonly change: Change<{ readonly scope: string; readonly id: string; readonly reasonCode: string }> };

interface PreparedMaintenance {
  readonly changes: readonly MaintenanceChange[];
  readonly skippedStaleOverwrites: readonly string[];
}

interface MaintenanceResult {
  readonly committedEntries: readonly string[];
  readonly skippedStaleOverwrites: readonly string[];
  readonly versions?: readonly { readonly id: string; readonly previous: number | null; readonly head: number }[];
}

export interface TemporaryScopeRecord {
  readonly scopeKey: string;
  readonly workspaceUid: WorkspaceUid;
  readonly repositoryId: string;
  readonly permissionDomain?: string;
  readonly changeIdentity: string;
  readonly changeOpenSeq: number;
  readonly lastRevision: string;
  readonly lastRevisionAt: number;
  readonly expiresAt: number;
  readonly status: "active" | "sealed_merged" | "closed_revoked" | "expired";
  readonly revocationSeq: number;
  readonly entryIds: readonly string[];
  readonly deltaKeys?: readonly string[];
  readonly purgeVerifiedAt?: number;
}

export async function readTemporaryScope(store: StateStore, scopeKey: string, call: Call) {
  const row = await store.read<TemporaryScopeRecord>({ collection: TEMP_SCOPE_COLLECTION, key: scopeKey }, call);
  if (row && row.value.workspaceUid !== (call.scope.workspaceUid ?? call.scope.workspaceId)) {
    throw createSdkError(ErrorCode.Denied, "errors.knowledge_temporary_scope_denied");
  }
  return row;
}

export async function sweepTemporaryKnowledge(input: {
  readonly store: StateStore;
  readonly now: () => number;
  readonly purge: (scopeKey: string, call: Call) => Promise<void>;
  readonly retentionDays: (workspaceUid: WorkspaceUid) => number | undefined;
}, call: Call): Promise<readonly string[]> {
  const swept = [];
  let cursor: string | undefined;
  do {
    const page: Page<StateRow<TemporaryScopeRecord>> = await input.store.scan<TemporaryScopeRecord>({
      collection: TEMP_SCOPE_COLLECTION, limit: 100, ...(cursor ? { cursor } : {}),
    }, call);
    cursor = page.next;
    for (const candidate of page.items) {
      call.signal.throwIfAborted();
      const row = candidate.value;
      if (row.purgeVerifiedAt !== undefined || candidate.key !== row.scopeKey ||
          !candidate.key.startsWith(`${encodeURIComponent(row.workspaceUid)}:temporary:`)) continue;
      // The persisted rows drive the sweep, including deleted workspaces.
      // Actual deletion still runs with the data owner's workspace scope.
      const scoped: Call = { ...call, scope: {
        ...call.scope, workspaceId: row.workspaceUid as unknown as WorkspaceId, workspaceUid: row.workspaceUid,
      } };
      const key = { collection: TEMP_SCOPE_COLLECTION, key: candidate.key };
      try {
        if (row.status === "active") {
          const days = input.retentionDays(row.workspaceUid);
          const expiresAt = days === undefined ? row.expiresAt : Math.min(row.expiresAt, row.lastRevisionAt + days * DAY_MS);
          const expired = input.now() >= expiresAt;
          if (!expired && expiresAt === row.expiresAt) continue;
          await input.store.commit({
            preconditions: [{ ...key, expectedVersion: candidate.version }],
            mutations: [{ ...key, op: "put", value: {
              ...row, expiresAt, ...(expired ? { status: "expired", revocationSeq: row.revocationSeq + 1 } : {}),
            } satisfies TemporaryScopeRecord }],
          }, scoped);
          if (!expired) continue;
        }
        const sealed = await readTemporaryScope(input.store, candidate.key, scoped);
        if (!sealed || sealed.value.status === "active" || sealed.value.purgeVerifiedAt !== undefined) continue;
        await input.purge(candidate.key, scoped);
        const deltaKeys = sealed.value.deltaKeys ?? [];
        for (let start = 0; start < deltaKeys.length; start += 100) {
          await input.store.commit({
            preconditions: [{ ...key, expectedVersion: sealed.version }],
            mutations: deltaKeys.slice(start, start + 100).flatMap((key) =>
              [DELTA_COLLECTION, "review_knowledge_coverage", "review_knowledge_progress"]
                .map((collection) => ({ collection, key, op: "delete" as const }))),
          }, scoped);
        }
        await input.store.commit({
          preconditions: [{ ...key, expectedVersion: sealed.version }],
          mutations: [{ ...key, op: "put", value: {
            ...sealed.value, entryIds: [], deltaKeys: [], purgeVerifiedAt: input.now(),
          } satisfies TemporaryScopeRecord }],
        }, scoped);
        swept.push(candidate.key);
      } catch (error) {
        if (!(error instanceof SdkError && error.code === ErrorCode.Conflict)) throw error;
      }
    }
  } while (cursor);
  return swept;
}

export interface RuntimeDiagnosticCard {
  readonly cardId: string;
  readonly workspaceUid: WorkspaceUid;
  readonly runId: string;
  readonly category: "model_error" | "tool_timeout" | "sandbox_failure" | "delivery_error" | "compaction_failure";
  readonly summary: string;
  readonly createdAt: number;
}

/**
 * Isolated Runtime Diagnostics Store — strictly separated from project knowledge
 * so runtime faults NEVER enter Wiki or CodeGraph retrieval! (P09 requirement).
 */
export class RuntimeDiagnosticsStore {
  private readonly store: StateStore;
  private readonly now: () => number;

  constructor(store: StateStore, now: () => number = Date.now) {
    this.store = store;
    this.now = now;
  }

  async record(input: Omit<RuntimeDiagnosticCard, "cardId" | "createdAt">, call: Call): Promise<RuntimeDiagnosticCard> {
    const card: RuntimeDiagnosticCard = { ...input, cardId: `diag-${randomUUID()}`, createdAt: this.now() };
    await this.store.commit(
      {
        preconditions: [{ collection: DIAGNOSTICS_COLLECTION, key: card.cardId, expectedVersion: null }],
        mutations: [{ collection: DIAGNOSTICS_COLLECTION, op: "put", key: card.cardId, value: card }],
      },
      call,
    );
    return card;
  }

  async listForWorkspace(workspaceUid: WorkspaceUid, call: Call): Promise<readonly RuntimeDiagnosticCard[]> {
    const page = await this.store.scan<RuntimeDiagnosticCard>({ collection: DIAGNOSTICS_COLLECTION, limit: 500 }, call);
    return page.items.map((r) => r.value).filter((c) => c.workspaceUid === workspaceUid);
  }
}

export interface KnowledgeMaintenanceOptions {
  readonly stateStore: StateStore;
  readonly primaryStore: KnowledgeStore;
  readonly judge: Pick<Judge, "checkFreshness" | "findGaps"> | Required<Pick<Judge, "evaluateDelta">>;
  readonly budgetLedger?: BackgroundBudgetLedger;
  readonly budgetPolicy?: BackgroundBudgetConfig;
  readonly findEntriesBySourcePath?: (scope: string, path: string, call: Call) => Promise<readonly KnowledgeEntry[]>;
  readonly authorize?: (call: Call) => void;
  readonly now?: () => number;
}

/**
 * P09 Knowledge Maintenance & Unmerged Lifecycle Engine (T06, T09, T68, T69, T77-T79, T82, T91):
 * - Deduplicates `ReviewKnowledgeDelta` by `(workspaceUid, purpose, rootRunId)` (delivery retries NEVER double-learn!).
 * - Cancelled runs record ONLY permitted source refs and NEVER trigger maintenance model calls (T91).
 * - Zero-finding reviews STILL trigger freshness/gap maintenance checks!
 * - Enforces unmerged temporary scope isolation (`change` / `run` / `off`, fork `run_only`) with UTC expiry
 *   `lastRevisionAt + ttl_days * 86400_000` (views/re-reviews NEVER extend expiry!).
 * - On actual merge (`onChangeIntegrated`): seals temporary scope, re-verifies against final merged commit via Judge,
 *   and commits to formal primary store (prevents stale older-branch overwrites via commit timestamp & optimistic CAS!).
 */
export class KnowledgeMaintenanceEngine {
  private readonly opts: KnowledgeMaintenanceOptions;
  private readonly now: () => number;

  constructor(options: KnowledgeMaintenanceOptions) {
    this.opts = options;
    this.now = options.now ?? Date.now;
  }

  async recordReviewDelta(input: {
    readonly workspaceUid: WorkspaceUid;
    readonly rootRunId: string;
    readonly repositoryId: string;
    readonly permissionDomain?: string;
    readonly isUnmerged: boolean;
    readonly isFork?: boolean;
    readonly changeIdentity?: string;
    readonly changeOpenSeq?: number;
    readonly revisionWindow?: string;
    readonly unmergedConfig?: UnmergedKnowledgeConfig;
    readonly sourceRevision: string;
    readonly commitTimestampMs?: number;
    readonly finishReason: ReviewKnowledgeDelta["finishReason"];
    readonly changedPaths: readonly string[];
    readonly hitEntryIds: readonly string[];
    readonly missedQueries: readonly string[];
    readonly obligations: readonly KnowledgeObligation[];
  }, call: Call): Promise<ReviewKnowledgeDelta> {
    if (input.workspaceUid !== (call.scope.workspaceUid ?? call.scope.workspaceId)) {
      throw createSdkError(ErrorCode.Denied, "errors.knowledge_delta_scope_denied");
    }
    const purpose: "formal" | "temporary" = input.isUnmerged ? "temporary" : "formal";
    const deltaKey = `${input.workspaceUid}:${purpose}:${input.rootRunId}`;

    // Idempotent deduplication by (workspaceUid, purpose, rootRunId) — delivery retries never trigger twice!
    const existing = await this.opts.stateStore.read<ReviewKnowledgeDelta>({ collection: DELTA_COLLECTION, key: deltaKey }, call);
    if (existing) return existing.value;

    const cfg = input.unmergedConfig;
    const forkRunOnly = input.isFork && (cfg?.fork_pr_scope ?? "run_only") === "run_only";
    const scopeKey = buildKnowledgeScopeKey({
      workspaceUid: input.workspaceUid,
      purpose,
      permissionDomain: input.permissionDomain ?? "default",
      repositoryId: input.repositoryId,
      ...(input.changeIdentity ? { changeIdentity: input.changeIdentity } : {}),
      ...(input.changeOpenSeq !== undefined ? { changeOpenSeq: input.changeOpenSeq } : {}),
      ...(input.revisionWindow ? { revisionWindow: input.revisionWindow } : {}),
      ...(forkRunOnly ? { runId: input.rootRunId, forkRunOnly: true } : {}),
    });

    const maintenanceStatus: ReviewKnowledgeDelta["maintenanceStatus"] =
      input.finishReason === "cancelled"
        ? "skipped_cancelled"
        : (purpose === "temporary" && cfg?.enabled === false) ||
          (input.obligations.length === 0 && input.changedPaths.length === 0 && input.missedQueries.length === 0 && input.hitEntryIds.length === 0)
          ? "empty_delta"
          : "pending";

    const at = this.now();
    const delta: ReviewKnowledgeDelta = {
      deltaKey,
      workspaceUid: input.workspaceUid,
      rootRunId: input.rootRunId,
      repositoryId: input.repositoryId,
      purpose,
      scopeKey,
      sourceRevision: input.sourceRevision,
      commitTimestampMs: input.commitTimestampMs ?? at,
      ...(input.changeIdentity ? { changeIdentity: input.changeIdentity } : {}),
      ...(input.changeOpenSeq !== undefined ? { changeOpenSeq: input.changeOpenSeq } : {}),
      finishReason: input.finishReason,
      changedPaths: [...input.changedPaths],
      hitEntryIds: [...input.hitEntryIds],
      missedQueries: [...input.missedQueries],
      obligations: [...input.obligations],
      maintenanceStatus,
      recordedAt: at,
    };

    const mutations: { readonly collection: string; readonly op: "put"; readonly key: string; readonly value: unknown }[] = [
      { collection: DELTA_COLLECTION, op: "put", key: deltaKey, value: delta },
    ];
    const preconditions: StatePrecondition[] = [{ collection: DELTA_COLLECTION, key: deltaKey, expectedVersion: null }];

    // If temporary unmerged scope enabled, register/update temporary scope metadata (expiresAt advances ONLY on new revision!)
    if (purpose === "temporary" && input.changeIdentity && (cfg?.enabled ?? true)) {
      const ttlDays = cfg?.ttl_days ?? 7;
      const existingTemp = await this.opts.stateStore.read<TemporaryScopeRecord>({ collection: TEMP_SCOPE_COLLECTION, key: scopeKey }, call);
      if (existingTemp && (existingTemp.value.status !== "active" ||
          at >= Math.min(existingTemp.value.expiresAt, existingTemp.value.lastRevisionAt + ttlDays * DAY_MS))) {
        throw createSdkError(ErrorCode.Expired, "errors.knowledge_temporary_scope_unavailable");
      }
      const isNewRevision = !existingTemp || existingTemp.value.lastRevision !== input.sourceRevision;
      const lastRevisionAt = isNewRevision ? at : existingTemp.value.lastRevisionAt;
      const candidateExpiry = lastRevisionAt + ttlDays * DAY_MS;
      const expiresAt = isNewRevision ? candidateExpiry : Math.min(existingTemp.value.expiresAt, candidateExpiry);

      const tempRec: TemporaryScopeRecord = {
        scopeKey,
        workspaceUid: input.workspaceUid,
        repositoryId: input.repositoryId,
        ...(input.permissionDomain ? { permissionDomain: input.permissionDomain } : {}),
        changeIdentity: input.changeIdentity,
        changeOpenSeq: input.changeOpenSeq ?? 1,
        lastRevision: input.sourceRevision,
        lastRevisionAt,
        expiresAt,
        status: "active",
        revocationSeq: existingTemp?.value.revocationSeq ?? 0,
        entryIds: existingTemp?.value.entryIds ?? [],
        deltaKeys: [...new Set([...(existingTemp?.value.deltaKeys ?? []), deltaKey])],
      };
      mutations.push({ collection: TEMP_SCOPE_COLLECTION, op: "put", key: scopeKey, value: tempRec });
      preconditions.push({ collection: TEMP_SCOPE_COLLECTION, key: scopeKey, expectedVersion: existingTemp?.version ?? null });
    }

    await this.opts.stateStore.commit(
      {
        preconditions,
        mutations,
      },
      call,
    );
    return delta;
  }

  /**
   * Run incremental maintenance for a recorded delta via independent Judge model chain:
   * - Respects `BackgroundBudgetLedger` (if budget exhausted, marks `deferred_budget` and keeps queue intact!)
   * - Prevents stale older-branch commits from overwriting newer facts (checks `commitTimestampMs` vs existing `createdAt`!)
   * - Commits `add`/`update`/`tombstone` atomically with immutable history preserved!
   */
  async runIncrementalMaintenance(input: {
    readonly deltaKey: string;
    readonly estimatedCostMicros?: number;
    readonly actualCostMicros?: number;
  }, call: Call): Promise<MaintenanceResult & {
    readonly status: "completed" | "skipped_cancelled" | "deferred_budget" | "empty_delta";
  }> {
    this.opts.authorize?.(call);
    const key = { collection: DELTA_COLLECTION, key: input.deltaKey };
    let row = await this.opts.stateStore.read<ReviewKnowledgeDelta>(key, call);
    if (!row) throw createSdkError(ErrorCode.NotFound, "errors.knowledge_delta_not_found");
    let delta = row.value;
    if (delta.workspaceUid !== (call.scope.workspaceUid ?? call.scope.workspaceId)) {
      throw createSdkError(ErrorCode.Denied, "errors.knowledge_delta_scope_denied");
    }
    if (delta.maintenanceStatus === "completed") {
      return { status: "completed", ...(delta.maintenanceResult ?? { committedEntries: [], skippedStaleOverwrites: [] }) };
    }

    if (delta.maintenanceStatus === "skipped_cancelled" || delta.finishReason === "cancelled") {
      return { status: "skipped_cancelled", committedEntries: [], skippedStaleOverwrites: [] };
    }
    if (delta.maintenanceStatus === "empty_delta") {
      return { status: "empty_delta", committedEntries: [], skippedStaleOverwrites: [] };
    }
    const tempRow = delta.purpose === "temporary"
      ? await this.opts.stateStore.read<TemporaryScopeRecord>({ collection: TEMP_SCOPE_COLLECTION, key: delta.scopeKey }, call)
      : null;
    if (delta.purpose === "temporary" && (!tempRow || tempRow.value.status !== "active" ||
      this.now() >= tempRow.value.expiresAt || tempRow.value.lastRevision !== delta.sourceRevision)) {
      throw createSdkError(ErrorCode.Expired, "errors.knowledge_temporary_scope_unavailable");
    }

    let prepared = delta.preparedMaintenance;
    if (!prepared) {
      prepared = await this.prepareMaintenance(row, input, call);
      if (!prepared) return { status: "deferred_budget", committedEntries: [], skippedStaleOverwrites: [] };
      this.opts.authorize?.(call);
      // Persist the exact operations before the first write so a new worker
      // can replay confirmed receipts without calling the judge again.
      await this.opts.stateStore.commit({
        preconditions: [{ ...key, expectedVersion: row.version },
          ...(tempRow ? [{ collection: TEMP_SCOPE_COLLECTION, key: delta.scopeKey, expectedVersion: tempRow.version }] : [])],
        mutations: [{ ...key, op: "put", value: { ...delta, preparedMaintenance: prepared } satisfies ReviewKnowledgeDelta }],
      }, call);
      row = await this.opts.stateStore.read<ReviewKnowledgeDelta>(key, call);
      if (!row) throw createSdkError(ErrorCode.NotFound, "errors.knowledge_delta_not_found");
      delta = row.value;
    }

    const committedEntries: string[] = [];
    const skippedStaleOverwrites = new Set(prepared.skippedStaleOverwrites);
    const versions: NonNullable<MaintenanceResult["versions"]>[number][] = [];
    const affectedPaths = new Map<string, readonly string[]>();
    for (const operation of prepared.changes) {
      call.signal.throwIfAborted();
      const { id, scope } = operation.change.payload;
      const previous = operation.change.expectedVersion === null ? null : Number(operation.change.expectedVersion);
      for (let attempt = 1; ; attempt++) {
        this.opts.authorize?.(call);
        try {
          const result = operation.kind === "commit" ? await this.opts.primaryStore.commit(operation.change, call)
            : await this.opts.primaryStore.tombstone(operation.change, call);
          committedEntries.push(id);
          versions.push({ id, previous, head: result.head });
          if (operation.kind === "commit") {
            const entry = operation.change.payload;
            affectedPaths.set(id, entry.citations.flatMap(({ path }) => path ? [path] : []));
          }
          break;
        } catch (error) {
          if (!(error instanceof SdkError) || error.code !== ErrorCode.Conflict || error.messageKey === "errors.wiki_operation_conflict") throw error;
          const current = await this.opts.primaryStore.readLatest({ scope, id }, call);
          if ((current?.version ?? null) !== previous) {
            // The frozen decision no longer applies to this entry's head.
            skippedStaleOverwrites.add(id);
            break;
          }
          if (attempt >= 4) throw error;
        }
      }
    }

    const maintenanceResult = { committedEntries, skippedStaleOverwrites: [...skippedStaleOverwrites], versions };
    const { preparedMaintenance: _committedPlan, ...savedDelta } = delta;
    const preconditions: StatePrecondition[] = [{ ...key, expectedVersion: row.version }];
    const mutations: StateCommit["mutations"][number][] = [{ ...key, op: "put", value: {
      ...savedDelta, maintenanceStatus: "completed", maintenanceResult,
    } satisfies ReviewKnowledgeDelta }];
    if (delta.purpose === "formal" && delta.changeIdentity) {
      const committedAt = this.now();
      for (const { id, previous, head } of versions) {
        mutations.push(...await indexWikiUpdate(this.opts.stateStore, delta.scopeKey, affectedPaths.get(id) ?? [], {
          id: digestStructured([delta.deltaKey, id, head]), entryId: id, previous, head, committedAt,
          producerRunId: delta.rootRunId, changeIdentityDigest: digestStructured(delta.changeIdentity),
          sourceRevision: delta.sourceRevision, standalone: prepared.changes.length === 1,
        }, call));
      }
    }
    if (tempRow && committedEntries.length) {
      preconditions.push({ collection: TEMP_SCOPE_COLLECTION, key: delta.scopeKey, expectedVersion: tempRow.version });
      mutations.push({
        collection: TEMP_SCOPE_COLLECTION, key: delta.scopeKey, op: "put",
        value: { ...tempRow.value, entryIds: [...new Set([...tempRow.value.entryIds, ...committedEntries])] } satisfies TemporaryScopeRecord,
      });
    }
    this.opts.authorize?.(call);
    await this.opts.stateStore.commit({ preconditions, mutations }, call);
    return { status: "completed", ...maintenanceResult };
  }

  private async prepareMaintenance(row: StateRow<ReviewKnowledgeDelta>, input: {
    readonly estimatedCostMicros?: number; readonly actualCostMicros?: number;
  }, call: Call): Promise<PreparedMaintenance | undefined> {
    const delta = row.value;
    // Check unified background budget before invoking paid Judge model chain! (T82, T93)
    const callId = `kb-maint:${delta.deltaKey}:${call.callId}`;
    const utcDate = new Date(this.now()).toISOString().slice(0, 10);
    if (this.opts.budgetLedger && this.opts.budgetPolicy && (input.estimatedCostMicros ?? 0) > 0) {
      const res = await this.opts.budgetLedger.reserveBackground(
        {
          workspaceUid: delta.workspaceUid,
          physicalCallId: callId,
          utcDate,
          purpose: "maintenance",
          estimatedMicros: input.estimatedCostMicros!,
          policy: this.opts.budgetPolicy,
        },
        call,
      );
      if (!res.reserved) {
        await this.opts.stateStore.commit(
          {
            preconditions: [{ collection: DELTA_COLLECTION, key: delta.deltaKey, expectedVersion: row.version }],
            mutations: [{ collection: DELTA_COLLECTION, op: "put", key: delta.deltaKey, value: { ...delta, maintenanceStatus: "deferred_budget" } satisfies ReviewKnowledgeDelta }],
          },
          call,
        );
        return undefined;
      }
    }

    // Gather affected existing entries via reverse source-path lookup + hitEntryIds
    const affectedById = new Map<string, KnowledgeEntry>();
    if (this.opts.findEntriesBySourcePath) {
      for (const path of delta.changedPaths) {
        const linked = await this.opts.findEntriesBySourcePath(delta.scopeKey, path, call);
        for (const e of linked) if (e.scope === delta.scopeKey && e.status === "active") affectedById.set(e.id, e);
      }
    }
    for (const id of delta.hitEntryIds) {
      const latest = await this.opts.primaryStore.readLatest({ scope: delta.scopeKey, id }, call);
      if (latest && latest.scope === delta.scopeKey && latest.status === "active") {
        affectedById.set(latest.id, latest);
      }
    }

    const existingEntries = [...affectedById.values()];
    const judge = this.opts.judge;
    this.opts.authorize?.(call);
    const decisions = "evaluateDelta" in judge
      ? await judge.evaluateDelta({ obligations: delta.obligations, entries: existingEntries }, call)
      : [
          ...(await judge.checkFreshness({ obligations: delta.obligations, entries: existingEntries }, call)),
          ...(await judge.findGaps({ obligations: delta.obligations, observations: existingEntries }, call)),
        ];

    const changes = new Map<string, MaintenanceChange>();
    const skippedStaleOverwrites: string[] = [];

    for (const dec of decisions) {
      if (dec.action === "keep" || dec.action === "defer") continue;

      if (dec.action === "tombstone" && dec.targetEntryId) {
        const prev = affectedById.get(dec.targetEntryId);
        if (!prev || delta.commitTimestampMs < prev.createdAt || !dec.citations.length) continue;
        if (changes.has(dec.targetEntryId)) throw createSdkError(ErrorCode.InvalidContract, "errors.knowledge_duplicate_decision");
        changes.set(dec.targetEntryId, { kind: "tombstone", change: {
          operationId: `tomb:${delta.deltaKey}:${dec.targetEntryId}`,
          expectedVersion: prev.version,
          inputDigest: digestStructured(dec),
          payload: { scope: delta.scopeKey, id: dec.targetEntryId, reasonCode: dec.reasonCode },
        } });
        continue;
      }

      if ((dec.action === "add" || dec.action === "update") && dec.proposedEntry) {
        const entry = dec.proposedEntry;
        const prev = await this.opts.primaryStore.readLatest({ scope: delta.scopeKey, id: entry.id }, call);
        if ((dec.action === "update" && (!prev || !affectedById.has(entry.id))) || !entry.citations.length) continue;
        if (!entry.citations.every((citation) => citation.revision === delta.sourceRevision &&
          delta.obligations.some((obligation) => obligation.sourceRefs.some((ref) => ref.id === citation.id && ref.digest === citation.digest)))) continue;
        // Late-arriving older commit MUST NOT overwrite newer formal fact! (T06, T09)
        if (prev && delta.commitTimestampMs < prev.createdAt) {
          skippedStaleOverwrites.push(entry.id);
          continue;
        }
        const toCommit: KnowledgeEntry = {
          ...entry,
          scope: delta.scopeKey,
          purpose: delta.purpose,
          createdAt: delta.commitTimestampMs,
        };
        if (changes.has(entry.id)) throw createSdkError(ErrorCode.InvalidContract, "errors.knowledge_duplicate_decision");
        changes.set(entry.id, { kind: "commit", change: {
          operationId: `maint:${delta.deltaKey}:${entry.id}`,
          expectedVersion: prev ? prev.version : null,
          inputDigest: digestStructured(toCommit),
          payload: toCommit,
        } });
      }
    }

    // Settle maintenance budget cost
    if (this.opts.budgetLedger && this.opts.budgetPolicy && (input.estimatedCostMicros ?? 0) > 0) {
      await this.opts.budgetLedger.settleBackground(
        {
          workspaceUid: delta.workspaceUid,
          physicalCallId: callId,
          utcDate,
          currency: this.opts.budgetPolicy.currency,
          actualMicros: input.actualCostMicros ?? input.estimatedCostMicros!,
        },
        call,
      );
    }

    return { changes: [...changes.values()], skippedStaleOverwrites };
  }

  /**
   * Handle PR/CL integration into target branch (T77, T78):
   * 1. Immediately seals & tombstones the temporary scope so unmerged facts NEVER leak further.
   * 2. Records a fresh FORMAL delta at `mergedRevision` and runs independent Judge verification against final code!
   */
  async onChangeIntegrated(input: {
    readonly workspaceUid: WorkspaceUid;
    readonly repositoryId: string;
    readonly tempScopeKey: string;
    readonly mergedRevision: string;
    readonly changedPaths: readonly string[];
    readonly finalMergedObligations: readonly KnowledgeObligation[];
  }, call: Call): Promise<{ readonly sealedTempEntries: number; readonly formalCommittedEntries: readonly string[] }> {
    if (input.workspaceUid !== (call.scope.workspaceUid ?? call.scope.workspaceId)) {
      throw createSdkError(ErrorCode.Denied, "errors.knowledge_delta_scope_denied");
    }
    const tempRow = await this.opts.stateStore.read<TemporaryScopeRecord>({ collection: TEMP_SCOPE_COLLECTION, key: input.tempScopeKey }, call);
    if (tempRow && (tempRow.value.workspaceUid !== input.workspaceUid || tempRow.value.repositoryId !== input.repositoryId)) {
      throw createSdkError(ErrorCode.Denied, "errors.knowledge_delta_scope_denied");
    }
    let sealedTempEntries = 0;
    if (tempRow && tempRow.value.status === "active") {
      await this.opts.stateStore.commit(
        {
          preconditions: [{ collection: TEMP_SCOPE_COLLECTION, key: input.tempScopeKey, expectedVersion: tempRow.version }],
          mutations: [
            {
              collection: TEMP_SCOPE_COLLECTION,
              op: "put",
              key: input.tempScopeKey,
              value: { ...tempRow.value, status: "sealed_merged", revocationSeq: tempRow.value.revocationSeq + 1 } satisfies TemporaryScopeRecord,
            },
          ],
        },
        call,
      );
      sealedTempEntries = tempRow.value.entryIds.length;
    }

    const formalDelta = await this.recordReviewDelta(
      {
        workspaceUid: input.workspaceUid,
        rootRunId: `merge:${input.mergedRevision}`,
        repositoryId: input.repositoryId,
        ...(tempRow?.value.permissionDomain ? { permissionDomain: tempRow.value.permissionDomain } : {}),
        isUnmerged: false,
        sourceRevision: input.mergedRevision,
        finishReason: "completed",
        changedPaths: input.changedPaths,
        hitEntryIds: [],
        missedQueries: [],
        obligations: input.finalMergedObligations,
      },
      call,
    );
    const maint = await this.runIncrementalMaintenance({ deltaKey: formalDelta.deltaKey }, call);
    return { sealedTempEntries, formalCommittedEntries: maint.committedEntries };
  }

  /**
   * Seal & revoke a closed PR/CL temporary scope immediately (T78):
   * prevents closed unmerged knowledge from ever being reused if the PR is later reopened!
   */
  async closeTemporaryScope(input: {
    readonly workspaceUid: WorkspaceUid;
    readonly repositoryId: string;
    readonly tempScopeKey: string;
  }, call: Call): Promise<{ readonly closed: boolean; readonly revocationSeq: number }> {
    if (input.workspaceUid !== (call.scope.workspaceUid ?? call.scope.workspaceId)) {
      throw createSdkError(ErrorCode.Denied, "errors.knowledge_delta_scope_denied");
    }
    const tempRow = await this.opts.stateStore.read<TemporaryScopeRecord>({ collection: TEMP_SCOPE_COLLECTION, key: input.tempScopeKey }, call);
    if (!tempRow) return { closed: false, revocationSeq: 0 };
    if (tempRow.value.workspaceUid !== input.workspaceUid || tempRow.value.repositoryId !== input.repositoryId) {
      throw createSdkError(ErrorCode.Denied, "errors.knowledge_delta_scope_denied");
    }
    if (tempRow.value.status !== "active") {
      return { closed: false, revocationSeq: tempRow.value.revocationSeq };
    }
    const nextSeq = tempRow.value.revocationSeq + 1;
    await this.opts.stateStore.commit({
      preconditions: [{ collection: TEMP_SCOPE_COLLECTION, key: input.tempScopeKey, expectedVersion: tempRow.version }],
      mutations: [{
        collection: TEMP_SCOPE_COLLECTION,
        op: "put",
        key: input.tempScopeKey,
        value: { ...tempRow.value, status: "closed_revoked", revocationSeq: nextSeq } satisfies TemporaryScopeRecord,
      }],
    }, call);
    return { closed: true, revocationSeq: nextSeq };
  }

  /**
   * Post-update regression quarantine & safe rollback (T68):
   * When a formal Wiki update shows verified negative impact (`regressed`), restores the prior
   * clean version (or tombstones a brand-new bad entry) while preserving full immutable history!
   */
  async quarantineRegressedUpdate(input: {
    readonly workspaceUid: WorkspaceUid;
    readonly scope: string;
    readonly entryId: string;
    readonly regressedVersion: number;
    readonly restoreVersion: number | null;
    readonly reasonCode: string;
  }, call: Call): Promise<{ readonly quarantined: boolean; readonly restoredHeadVersion: number }> {
    if (input.workspaceUid !== (call.scope.workspaceUid ?? call.scope.workspaceId)) {
      throw createSdkError(ErrorCode.Denied, "errors.knowledge_delta_scope_denied");
    }
    const current = await this.opts.primaryStore.readLatest({ scope: input.scope, id: input.entryId }, call);
    if (!current || current.version !== input.regressedVersion) {
      throw createSdkError(ErrorCode.Conflict, "errors.knowledge_quarantine_version_mismatch");
    }
    let restoredHeadVersion: number;
    if (input.restoreVersion !== null) {
      const prior = await this.opts.primaryStore.readVersion({ scope: input.scope, id: input.entryId, version: input.restoreVersion }, call);
      if (!prior) throw createSdkError(ErrorCode.NotFound, "errors.knowledge_restore_version_missing");
      const res = await this.opts.primaryStore.commit({
        operationId: `quarantine-restore:${input.scope}:${input.entryId}:${input.regressedVersion}->${input.restoreVersion}`,
        expectedVersion: current.version,
        inputDigest: digestStructured({ restore: input.restoreVersion, reason: input.reasonCode }),
        payload: { ...prior, createdAt: this.now() },
      }, call);
      restoredHeadVersion = res.head;
    } else {
      const res = await this.opts.primaryStore.tombstone({
        operationId: `quarantine-tombstone:${input.scope}:${input.entryId}:${input.regressedVersion}`,
        expectedVersion: current.version,
        inputDigest: digestStructured({ tombstone: input.regressedVersion, reason: input.reasonCode }),
        payload: { scope: input.scope, id: input.entryId, reasonCode: input.reasonCode },
      }, call);
      restoredHeadVersion = res.head;
    }
    const qKey = `${input.scope}:${input.entryId}:v${input.regressedVersion}`;
    await this.opts.stateStore.commit({
      preconditions: [],
      mutations: [{
        collection: QUARANTINE_COLLECTION,
        op: "put",
        key: qKey,
        value: {
          workspaceUid: input.workspaceUid,
          scope: input.scope,
          entryId: input.entryId,
          regressedVersion: input.regressedVersion,
          restoreVersion: input.restoreVersion,
          restoredHeadVersion,
          reasonCode: input.reasonCode,
          quarantinedAt: this.now(),
        },
      }],
    }, call);
    return { quarantined: true, restoredHeadVersion };
  }

}

/**
 * Periodically reconcile active temporary unmerged scopes against live VCS `changeStatus` (T77-T79):
 * - `"integrated"` -> seals temporary scope & notifies `onIntegrated` for final-code re-verification!
 * - `"closed"` -> seals temporary scope immediately (`closed_revoked`), preventing reopen reuse!
 */
export async function reconcileTemporaryScopes(input: {
  readonly store: StateStore;
  readonly now: () => number;
  readonly checkChangeStatus: (scope: TemporaryScopeRecord, call: Call) => Promise<{ readonly state: "open" | "integrated" | "closed" | "unknown"; readonly targetRevision?: string }>;
  readonly onIntegrated?: (scope: TemporaryScopeRecord, targetRevision: string, call: Call) => Promise<void>;
}, call: Call): Promise<{ readonly integrated: readonly string[]; readonly closed: readonly string[] }> {
  const integrated: string[] = [];
  const closed: string[] = [];
  let cursor: string | undefined;
  do {
    const page: Page<StateRow<TemporaryScopeRecord>> = await input.store.scan<TemporaryScopeRecord>({
      collection: TEMP_SCOPE_COLLECTION, limit: 100, ...(cursor ? { cursor } : {}),
    }, call);
    cursor = page.next;
    for (const row of page.items) {
      call.signal.throwIfAborted();
      const rec = row.value;
      if (rec.status !== "active" || row.key !== rec.scopeKey) continue;
      const scoped: Call = {
        ...call,
        scope: { ...call.scope, workspaceId: rec.workspaceUid as unknown as WorkspaceId, workspaceUid: rec.workspaceUid },
      };
      let status: { readonly state: "open" | "integrated" | "closed" | "unknown"; readonly targetRevision?: string };
      try {
        status = await input.checkChangeStatus(rec, scoped);
      } catch {
        continue;
      }
      if (status.state === "closed") {
        try {
          await input.store.commit({
            preconditions: [{ collection: TEMP_SCOPE_COLLECTION, key: row.key, expectedVersion: row.version }],
            mutations: [{
              collection: TEMP_SCOPE_COLLECTION,
              op: "put",
              key: row.key,
              value: { ...rec, status: "closed_revoked", revocationSeq: rec.revocationSeq + 1 } satisfies TemporaryScopeRecord,
            }],
          }, scoped);
          closed.push(rec.scopeKey);
        } catch (error) {
          if (!(error instanceof SdkError && error.code === ErrorCode.Conflict)) throw error;
        }
      } else if (status.state === "integrated") {
        try {
          await input.store.commit({
            preconditions: [{ collection: TEMP_SCOPE_COLLECTION, key: row.key, expectedVersion: row.version }],
            mutations: [{
              collection: TEMP_SCOPE_COLLECTION,
              op: "put",
              key: row.key,
              value: { ...rec, status: "sealed_merged", revocationSeq: rec.revocationSeq + 1 } satisfies TemporaryScopeRecord,
            }],
          }, scoped);
          if (input.onIntegrated) {
            await input.onIntegrated(rec, status.targetRevision ?? rec.lastRevision, scoped);
          }
          integrated.push(rec.scopeKey);
        } catch (error) {
          if (!(error instanceof SdkError && error.code === ErrorCode.Conflict)) throw error;
        }
      }
    }
  } while (cursor);
  return { integrated, closed };
}

export function makeSourceRef(path: string, revision: string, scope: string): Ref {
  return {
    id: `${path}@${revision}`,
    kind: "source",
    digest: digestStructured({ path, revision }),
    byteLength: 0,
    mediaType: "text/plain",
    scope,
    path,
    revision,
  };
}

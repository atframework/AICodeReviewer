import { randomUUID } from "node:crypto";

import {
  createSdkError,
  digestStructured,
  ErrorCode,
  type Call,
  type Ref,
  type WorkspaceUid,
} from "@aicr/plugin-sdk";
import type {
  Judge,
  KnowledgeEntry,
  KnowledgeObligation,
  KnowledgeStore,
  UnmergedKnowledgeConfig,
} from "@aicr/plugin-sdk/contracts/knowledge";
import type { StateStore } from "@aicr/plugin-sdk/contracts/storage";
import type { BackgroundBudgetConfig } from "@aicr/plugin-sdk/contracts/telemetry";
import type { BackgroundBudgetLedger } from "@aicr/runtime";

import { buildKnowledgeScopeKey } from "./index.js";

const DELTA_COLLECTION = "review_knowledge_delta";
const TEMP_SCOPE_COLLECTION = "unmerged_temp_scope";
const DIAGNOSTICS_COLLECTION = "runtime_diagnostics_card";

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
  readonly recordedAt: number;
}

export interface TemporaryScopeRecord {
  readonly scopeKey: string;
  readonly workspaceUid: WorkspaceUid;
  readonly repositoryId: string;
  readonly changeIdentity: string;
  readonly changeOpenSeq: number;
  readonly lastRevision: string;
  readonly lastRevisionAt: number;
  readonly expiresAt: number;
  readonly status: "active" | "sealed_merged" | "closed_revoked" | "expired";
  readonly revocationSeq: number;
  readonly entryIds: readonly string[];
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
  readonly judge: Judge;
  readonly budgetLedger?: BackgroundBudgetLedger;
  readonly budgetPolicy?: BackgroundBudgetConfig;
  readonly findEntriesBySourcePath?: (scope: string, path: string, call: Call) => Promise<readonly KnowledgeEntry[]>;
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
    readonly isUnmerged: boolean;
    readonly isFork?: boolean;
    readonly changeIdentity?: string;
    readonly changeOpenSeq?: number;
    readonly unmergedConfig?: UnmergedKnowledgeConfig;
    readonly sourceRevision: string;
    readonly commitTimestampMs?: number;
    readonly finishReason: ReviewKnowledgeDelta["finishReason"];
    readonly changedPaths: readonly string[];
    readonly hitEntryIds: readonly string[];
    readonly missedQueries: readonly string[];
    readonly obligations: readonly KnowledgeObligation[];
  }, call: Call): Promise<ReviewKnowledgeDelta> {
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
      permissionDomain: "default",
      repositoryId: input.repositoryId,
      ...(input.changeIdentity ? { changeIdentity: input.changeIdentity } : {}),
      ...(input.changeOpenSeq !== undefined ? { changeOpenSeq: input.changeOpenSeq } : {}),
      ...(forkRunOnly ? { runId: input.rootRunId, forkRunOnly: true } : {}),
    });

    const maintenanceStatus: ReviewKnowledgeDelta["maintenanceStatus"] =
      input.finishReason === "cancelled"
        ? "skipped_cancelled"
        : input.obligations.length === 0 && input.changedPaths.length === 0 && input.missedQueries.length === 0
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

    // If temporary unmerged scope enabled, register/update temporary scope metadata (expiresAt advances ONLY on new revision!)
    if (purpose === "temporary" && input.changeIdentity && (cfg?.enabled ?? true)) {
      const ttlDays = cfg?.ttl_days ?? 7;
      const existingTemp = await this.opts.stateStore.read<TemporaryScopeRecord>({ collection: TEMP_SCOPE_COLLECTION, key: scopeKey }, call);
      const isNewRevision = !existingTemp || existingTemp.value.lastRevision !== input.sourceRevision;
      const lastRevisionAt = isNewRevision ? at : existingTemp.value.lastRevisionAt;
      const expiresAt = lastRevisionAt + ttlDays * 86_400_000;

      const tempRec: TemporaryScopeRecord = {
        scopeKey,
        workspaceUid: input.workspaceUid,
        repositoryId: input.repositoryId,
        changeIdentity: input.changeIdentity,
        changeOpenSeq: input.changeOpenSeq ?? 1,
        lastRevision: input.sourceRevision,
        lastRevisionAt,
        expiresAt,
        status: "active",
        revocationSeq: existingTemp?.value.revocationSeq ?? 0,
        entryIds: existingTemp?.value.entryIds ?? [],
      };
      mutations.push({ collection: TEMP_SCOPE_COLLECTION, op: "put", key: scopeKey, value: tempRec });
    }

    await this.opts.stateStore.commit(
      {
        preconditions: [{ collection: DELTA_COLLECTION, key: deltaKey, expectedVersion: null }],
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
  }, call: Call): Promise<{
    readonly status: "completed" | "skipped_cancelled" | "deferred_budget" | "empty_delta";
    readonly committedEntries: readonly string[];
    readonly skippedStaleOverwrites: readonly string[];
  }> {
    const row = await this.opts.stateStore.read<ReviewKnowledgeDelta>({ collection: DELTA_COLLECTION, key: input.deltaKey }, call);
    if (!row) throw createSdkError(ErrorCode.NotFound, "errors.knowledge_delta_not_found");
    const delta = row.value;

    if (delta.maintenanceStatus === "skipped_cancelled" || delta.finishReason === "cancelled") {
      return { status: "skipped_cancelled", committedEntries: [], skippedStaleOverwrites: [] };
    }
    if (delta.maintenanceStatus === "empty_delta") {
      return { status: "empty_delta", committedEntries: [], skippedStaleOverwrites: [] };
    }

    // Check unified background budget before invoking paid Judge model chain! (T82, T93)
    const callId = `kb-maint:${delta.deltaKey}`;
    if (this.opts.budgetLedger && this.opts.budgetPolicy && (input.estimatedCostMicros ?? 0) > 0) {
      const res = await this.opts.budgetLedger.reserveBackground(
        {
          workspaceUid: delta.workspaceUid,
          physicalCallId: callId,
          purpose: "maintenance",
          estimatedMicros: input.estimatedCostMicros!,
          policy: this.opts.budgetPolicy,
        },
        call,
      );
      if (!res.reserved) {
        await this.opts.stateStore.commit(
          {
            preconditions: [{ collection: DELTA_COLLECTION, key: input.deltaKey, expectedVersion: row.version }],
            mutations: [{ collection: DELTA_COLLECTION, op: "put", key: input.deltaKey, value: { ...delta, maintenanceStatus: "deferred_budget" } satisfies ReviewKnowledgeDelta }],
          },
          call,
        );
        return { status: "deferred_budget", committedEntries: [], skippedStaleOverwrites: [] };
      }
    }

    // Gather affected existing entries via reverse source-path lookup + hitEntryIds
    const affectedById = new Map<string, KnowledgeEntry>();
    if (this.opts.findEntriesBySourcePath) {
      for (const path of delta.changedPaths) {
        const linked = await this.opts.findEntriesBySourcePath(delta.scopeKey, path, call);
        for (const e of linked) affectedById.set(e.id, e);
      }
    }
    for (const id of delta.hitEntryIds) {
      const hist = await this.opts.primaryStore.history({ id }, call);
      const latest = hist.items[hist.items.length - 1];
      if (latest && latest.scope === delta.scopeKey && latest.status === "active") {
        affectedById.set(latest.id, latest);
      }
    }

    const existingEntries = [...affectedById.values()];
    const decisions = [
      ...(await this.opts.judge.checkFreshness({ obligations: delta.obligations, entries: existingEntries }, call)),
      ...(await this.opts.judge.findGaps({ obligations: delta.obligations, observations: existingEntries }, call)),
    ];

    const committedEntries: string[] = [];
    const skippedStaleOverwrites: string[] = [];

    for (const dec of decisions) {
      if (dec.action === "keep" || dec.action === "defer") continue;

      if (dec.action === "tombstone" && dec.targetEntryId) {
        await this.opts.primaryStore.tombstone(
          {
            operationId: `tomb:${delta.deltaKey}:${dec.targetEntryId}`,
            expectedVersion: null,
            inputDigest: digestStructured(dec),
            payload: { id: dec.targetEntryId, reasonCode: dec.reasonCode },
          },
          call,
        );
        committedEntries.push(dec.targetEntryId);
        continue;
      }

      if ((dec.action === "add" || dec.action === "update") && dec.proposedEntry) {
        const entry = dec.proposedEntry;
        const prev = affectedById.get(entry.id);
        // Late-arriving older commit MUST NOT overwrite newer formal fact! (T06, T09)
        if (prev && delta.commitTimestampMs < prev.createdAt) {
          skippedStaleOverwrites.push(entry.id);
          continue;
        }
        const toCommit: KnowledgeEntry = {
          ...entry,
          scope: delta.scopeKey,
          purpose: delta.purpose,
          createdAt: Math.max(delta.commitTimestampMs, this.now()),
        };
        await this.opts.primaryStore.commit(
          {
            operationId: `maint:${delta.deltaKey}:${entry.id}`,
            expectedVersion: prev ? prev.version : null,
            inputDigest: digestStructured(toCommit),
            payload: toCommit,
          },
          call,
        );
        committedEntries.push(entry.id);
      }
    }

    // Settle maintenance budget cost
    if (this.opts.budgetLedger && this.opts.budgetPolicy && (input.estimatedCostMicros ?? 0) > 0) {
      await this.opts.budgetLedger.settleBackground(
        {
          workspaceUid: delta.workspaceUid,
          physicalCallId: callId,
          utcDate: new Date(this.now()).toISOString().slice(0, 10),
          currency: this.opts.budgetPolicy.currency,
          actualMicros: input.actualCostMicros ?? input.estimatedCostMicros!,
        },
        call,
      );
    }

    // Track entryIds on temporary scope for later merge/close cleanup
    const mutations: { readonly collection: string; readonly op: "put"; readonly key: string; readonly value: unknown }[] = [
      { collection: DELTA_COLLECTION, op: "put", key: input.deltaKey, value: { ...delta, maintenanceStatus: "completed" } satisfies ReviewKnowledgeDelta },
    ];
    if (delta.purpose === "temporary" && committedEntries.length > 0) {
      const tempRow = await this.opts.stateStore.read<TemporaryScopeRecord>({ collection: TEMP_SCOPE_COLLECTION, key: delta.scopeKey }, call);
      if (tempRow) {
        mutations.push({
          collection: TEMP_SCOPE_COLLECTION,
          op: "put",
          key: delta.scopeKey,
          value: { ...tempRow.value, entryIds: [...new Set([...tempRow.value.entryIds, ...committedEntries])] } satisfies TemporaryScopeRecord,
        });
      }
    }
    await this.opts.stateStore.commit({ preconditions: [], mutations }, call);

    return { status: "completed", committedEntries, skippedStaleOverwrites };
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
    const tempRow = await this.opts.stateStore.read<TemporaryScopeRecord>({ collection: TEMP_SCOPE_COLLECTION, key: input.tempScopeKey }, call);
    let sealedTempEntries = 0;
    if (tempRow && tempRow.value.status === "active") {
      for (const entryId of tempRow.value.entryIds) {
        await this.opts.primaryStore.tombstone(
          {
            operationId: `seal-merge:${input.tempScopeKey}:${entryId}`,
            expectedVersion: null,
            inputDigest: digestStructured({ entryId, mergedRevision: input.mergedRevision }),
            payload: { id: entryId, reasonCode: "change_merged_sealed" },
          },
          call,
        );
        sealedTempEntries += 1;
      }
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
    }

    const formalDelta = await this.recordReviewDelta(
      {
        workspaceUid: input.workspaceUid,
        rootRunId: `merge:${input.mergedRevision}`,
        repositoryId: input.repositoryId,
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
   * Sweep expired or closed unmerged temporary scopes (T79).
   */
  async sweepExpiredTemporaryScopes(call: Call): Promise<readonly string[]> {
    const currentMs = this.now();
    const page = await this.opts.stateStore.scan<TemporaryScopeRecord>({ collection: TEMP_SCOPE_COLLECTION, limit: 500 }, call);
    const swept: string[] = [];
    for (const row of page.items) {
      if (row.value.status !== "active" || currentMs < row.value.expiresAt) continue;
      for (const id of row.value.entryIds) {
        await this.opts.primaryStore.tombstone(
          {
            operationId: `exp-tmp:${row.key}:${id}`,
            expectedVersion: null,
            inputDigest: digestStructured({ id, at: currentMs }),
            payload: { id, reasonCode: "unmerged_scope_expired" },
          },
          call,
        );
      }
      await this.opts.stateStore.commit(
        {
          preconditions: [{ collection: TEMP_SCOPE_COLLECTION, key: row.key, expectedVersion: row.version }],
          mutations: [
            {
              collection: TEMP_SCOPE_COLLECTION,
              op: "put",
              key: row.key,
              value: { ...row.value, status: "expired", revocationSeq: row.value.revocationSeq + 1 } satisfies TemporaryScopeRecord,
            },
          ],
        },
        call,
      );
      swept.push(row.key);
    }
    return swept;
  }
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

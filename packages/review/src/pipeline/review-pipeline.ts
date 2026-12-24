import { randomUUID } from "node:crypto";

import { buildKnowledgeScopeKey } from "@aicr/knowledge";
import {
  createSdkError,
  digestStructured,
  ErrorCode,
  type AttemptId,
  type Call,
  type GenerationId,
  type InstanceId,
  type PermissionHandle,
  type Receipt,
  type WorkspaceId,
  type WorkspaceUid,
} from "@aicr/plugin-sdk";
import type { AgentResourcesConfig } from "@aicr/plugin-sdk/agent-resources";
import type { Authorizer } from "@aicr/plugin-sdk/contracts/auth";
import type { Principal, ReviewIntent } from "@aicr/plugin-sdk/contracts/ingress";
import type { Retriever } from "@aicr/plugin-sdk/contracts/knowledge";
import type { ModelMessage, ModelProvider } from "@aicr/plugin-sdk/contracts/model";
import type { Delivery, StoredIntent } from "@aicr/plugin-sdk/contracts/output";
import type { RevisionSet, RevisionSource } from "@aicr/plugin-sdk/contracts/source";
import type { BlobStore, Queue, StateStore } from "@aicr/plugin-sdk/contracts/storage";
import { BuiltinTool, type ToolProvider } from "@aicr/plugin-sdk/contracts/tool";
import type {
  BackgroundBudgetLedger,
  LoopGuardLedger,
  TimelineStore,
} from "@aicr/runtime";

import {
  checkSourceEventConflict,
  computeAdmissionKeys,
  type SourceEventAdmissionRecord,
} from "../admission/index.js";
import { AgentResourceManager, type CommittedResourceSnapshot } from "../resources/agent-resource-manager.js";

const RUN_COLLECTION = "review_run";
const SOURCE_EVENT_COLLECTION = "admission_source_event";
const DEDUP_COLLECTION = "admission_business_dedup";
const DELIVERY_COLLECTION = "review_delivery";

export type ReviewRunStatus =
  | "queued"
  | "running"
  | "completed"
  | "cancelled"
  | "failed";

export interface ReviewFindingRecord {
  readonly file: string;
  readonly line: number;
  readonly severity: "critical" | "high" | "medium" | "low";
  readonly title: string;
  readonly description: string;
  readonly suggestion?: string;
}

export interface ReviewReportRecord {
  readonly reportId: string;
  readonly runId: string;
  readonly revision: string;
  readonly summary: string;
  readonly findings: readonly ReviewFindingRecord[];
  readonly skippedReason?: string;
  readonly totalInputTokens: number;
  readonly totalOutputTokens: number;
  readonly totalCostMicros: number;
  readonly currency: string;
  readonly committedAt: number;
}

export interface ReviewOutputTarget {
  readonly destination: string;
  readonly channel: string;
  readonly externalId: string;
}

export interface DeliveryRecord {
  readonly deliveryId: string;
  readonly runId: string;
  readonly workspaceUid: WorkspaceUid;
  readonly intent: StoredIntent;
  readonly state: "pending" | "confirmed" | "unknown" | "rejected";
  readonly receipt?: Receipt;
  readonly attempts: number;
  readonly updatedAt: number;
}

export interface ReviewRunRecord {
  readonly runId: string;
  readonly workspaceUid: WorkspaceUid;
  readonly configVersion: string;
  readonly status: ReviewRunStatus;
  readonly intent: ReviewIntent;
  readonly revisions: RevisionSet;
  readonly sourceEventKey: string;
  readonly businessDedupKey: string;
  readonly modelRef: string;
  readonly outputTarget?: ReviewOutputTarget;
  readonly resourceSnapshotId?: string;
  readonly resourceSnapshot?: CommittedResourceSnapshot;
  readonly report?: ReviewReportRecord;
  readonly cancelReason?: string;
  readonly errorCode?: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface SubmitReviewInput {
  readonly workspaceUid: WorkspaceUid;
  readonly principal: Principal;
  readonly intent: ReviewIntent;
  readonly targetRef: Readonly<Record<string, unknown>>;
  readonly modelRef: string;
  readonly outputTarget?: ReviewOutputTarget;
  readonly configVersion?: string;
}

export interface SubmitReviewResult {
  readonly runId: string;
  readonly deduplicated: boolean;
  readonly reasonCode?: string;
  readonly run: ReviewRunRecord;
}

export interface ReviewPipelineOptions {
  readonly stateStore: StateStore;
  readonly blobStore: BlobStore;
  readonly queue: Queue;
  readonly authorizer: Authorizer;
  readonly revisionSource: RevisionSource;
  readonly readVcsBody: (bodyId: string) => Buffer | undefined;
  readonly modelProvider: ModelProvider;
  readonly createToolsForRun: (revisions: RevisionSet) => {
    readonly provider: ToolProvider;
    readonly getStagedFindings: () => readonly ReviewFindingRecord[];
    readonly getStagedSummary: () => string | undefined;
    readonly getSkipReason: () => string | undefined;
    readonly readToolResult?: (contentRef: string) => string | undefined;
  };
  readonly knowledgeRetriever?: Retriever;
  readonly outputPlugin?: Delivery;
  readonly outputResultStore?: Map<string, string>;
  readonly timelineStore: TimelineStore;
  readonly budgetLedger: BackgroundBudgetLedger;
  readonly loopGuard: LoopGuardLedger;
  readonly resourceManager?: AgentResourceManager;
  readonly resourceConfig?: AgentResourcesConfig;
  readonly maxTurns?: number;
  readonly leaseTtlMs?: number;
  readonly now?: () => number;
  /** Optional hook for deterministic fault injection in tests (e.g., simulate crash/restart mid-run). */
  readonly onPhaseCheckpoint?: (phase: "snapshot_committed" | "after_first_model_call" | "before_report_commit", runId: string, fence: number) => Promise<void>;
}

/**
 * First End-to-End Review Pipeline Orchestrator (P04):
 * - Admission: authZ -> pin immutable RevisionSet -> sourceEventKey/409 & businessDedup -> atomic DB + Queue enqueue
 * - Execution: lease claim with fence -> cancel check -> ResourceSnapshot commit BEFORE planning/model ->
 *   Wiki retrieval -> multi-turn Model+Tool loop (LoopGuard + Timeline + Cost ledger) ->
 *   atomic canonical Report commit + Outbox delivery intent -> freeze Timeline retention ->
 *   idempotent Output dispatch + unknown receipt reconciliation.
 */
export class ReviewPipeline {
  private readonly opts: ReviewPipelineOptions;
  private readonly resourceManager: AgentResourceManager;
  private readonly now: () => number;
  private readonly activeAbortControllers = new Map<string, AbortController>();

  constructor(options: ReviewPipelineOptions) {
    this.opts = options;
    this.now = options.now ?? Date.now;
    this.resourceManager =
      options.resourceManager ??
      new AgentResourceManager({
        stateStore: options.stateStore,
        blobStore: options.blobStore,
        now: this.now,
      });
  }

  private makeCall(workspaceUid: WorkspaceUid, fence = 0, signal?: AbortSignal): Call {
    const sig = signal ?? new AbortController().signal;
    const deadlineMs = this.now() + 300_000;
    const opId = `op-${randomUUID()}`;
    return {
      callId: `call-${randomUUID()}`,
      logicalCallId: opId,
      operationId: opId,
      attemptId: `att-${fence}` as AttemptId,
      permissionHandle: `perm-${workspaceUid}` as PermissionHandle,
      scope: {
        workspaceId: workspaceUid as unknown as WorkspaceId,
        workspaceUid,
        instanceId: "review-pipeline" as InstanceId,
        generation: "gen-1" as GenerationId,
        deadlineMs,
        signal: sig,
      },
      fence,
      deadlineMs,
      signal: sig,
    };
  }

  async submitReview(input: SubmitReviewInput): Promise<SubmitReviewResult> {
    const call = this.makeCall(input.workspaceUid);
    const authz = await this.opts.authorizer.decide(
      {
        subject: input.principal,
        action: "review:create",
        resource: `workspace:${input.workspaceUid}/reviews`,
      },
      call,
    );
    if (authz.effect !== "allow") {
      throw createSdkError(ErrorCode.Denied, "errors.review_create_denied", {
        args: { reason: authz.reasonCode },
      });
    }

    // 1. Pin immutable RevisionSet BEFORE admission commit (T88)
    const revisions = await this.opts.revisionSource.resolve(
      { repo: input.intent.repositoryId, target: input.targetRef },
      call,
    );

    const authScopeDigest = digestStructured({
      domain: input.principal.domain,
      scopes: [...input.principal.scopes].sort(),
    });
    const keys = computeAdmissionKeys({
      workspaceUid: input.workspaceUid,
      authScopeDigest,
      intent: input.intent,
      revisions,
    });
    const payloadDigest = digestStructured({
      intent: input.intent,
      revisions,
      modelRef: input.modelRef,
      outputTarget: input.outputTarget ?? null,
    });

    // 2. Source-event redelivery & 409 payload conflict check (T88)
    const existingEvent = await this.opts.stateStore.read<SourceEventAdmissionRecord>(
      { collection: SOURCE_EVENT_COLLECTION, key: keys.sourceEventKey },
      call,
    );
    if (existingEvent) {
      checkSourceEventConflict(existingEvent.value, payloadDigest);
      const existingRun = await this.opts.stateStore.read<ReviewRunRecord>(
        { collection: RUN_COLLECTION, key: existingEvent.value.runId },
        call,
      );
      if (existingRun) {
        return { runId: existingRun.value.runId, deduplicated: true, reasonCode: "source_event_redelivery", run: existingRun.value };
      }
    }

    // 3. Business deduplication check (T89)
    const existingDedup = await this.opts.stateStore.read<{ readonly runId: string }>(
      { collection: DEDUP_COLLECTION, key: keys.businessDedupKey },
      call,
    );
    if (existingDedup) {
      const existingRun = await this.opts.stateStore.read<ReviewRunRecord>(
        { collection: RUN_COLLECTION, key: existingDedup.value.runId },
        call,
      );
      if (existingRun && existingRun.value.status !== "cancelled") {
        return { runId: existingRun.value.runId, deduplicated: true, reasonCode: "business_deduplicated", run: existingRun.value };
      }
    }

    const at = this.now();
    const runId = `run-${randomUUID()}`;
    const run: ReviewRunRecord = {
      runId,
      workspaceUid: input.workspaceUid,
      configVersion: input.configVersion ?? "cfg-v1",
      status: "queued",
      intent: input.intent,
      revisions,
      sourceEventKey: keys.sourceEventKey,
      businessDedupKey: keys.businessDedupKey,
      modelRef: input.modelRef,
      ...(input.outputTarget ? { outputTarget: input.outputTarget } : {}),
      createdAt: at,
      updatedAt: at,
    };

    // 4. Atomic admission commit (run + sourceEvent + businessDedup)
    await this.opts.stateStore.commit(
      {
        preconditions: [
          { collection: RUN_COLLECTION, key: runId, expectedVersion: null },
          { collection: SOURCE_EVENT_COLLECTION, key: keys.sourceEventKey, expectedVersion: null },
        ],
        mutations: [
          { collection: RUN_COLLECTION, op: "put", key: runId, value: run },
          {
            collection: SOURCE_EVENT_COLLECTION,
            op: "put",
            key: keys.sourceEventKey,
            value: { sourceEventKey: keys.sourceEventKey, payloadDigest, runId, acceptedAt: at } satisfies SourceEventAdmissionRecord,
          },
          { collection: DEDUP_COLLECTION, op: "put", key: keys.businessDedupKey, value: { runId } },
        ],
      },
      call,
    );

    await this.opts.timelineStore.initRun({ runId, workspaceUid: input.workspaceUid, retentionDays: 7 }, call);

    await this.opts.queue.enqueue(
      {
        topic: "review.execute",
        key: `exec:${runId}`,
        payload: { runId, workspaceUid: input.workspaceUid },
        dueAt: at,
        priority: 10,
      },
      call,
    );

    return { runId, deduplicated: false, run };
  }

  async getRun(runId: string, workspaceUid: WorkspaceUid, principal: Principal): Promise<{
    readonly run: ReviewRunRecord;
    readonly deliveries: readonly DeliveryRecord[];
  }> {
    const call = this.makeCall(workspaceUid);
    const authz = await this.opts.authorizer.decide(
      { subject: principal, action: "review:read", resource: `workspace:${workspaceUid}/runs/${runId}` },
      call,
    );
    if (authz.effect !== "allow") {
      throw createSdkError(ErrorCode.Denied, "errors.review_read_denied");
    }
    const row = await this.opts.stateStore.read<ReviewRunRecord>({ collection: RUN_COLLECTION, key: runId }, call);
    if (!row || row.value.workspaceUid !== workspaceUid) {
      throw createSdkError(ErrorCode.NotFound, "errors.review_not_found", { args: { runId } });
    }
    const delivPage = await this.opts.stateStore.scan<DeliveryRecord>(
      { collection: DELIVERY_COLLECTION, prefix: `${runId}:`, limit: 50 },
      call,
    );
    return { run: row.value, deliveries: delivPage.items.map((d) => d.value) };
  }

  /**
   * Cancel a non-terminal review run atomically (T91):
   * - If already completed, returns `{ cancelled: false, status: "completed" }` without altering committed report.
   * - Otherwise transitions to `cancelled`, aborts active worker signal, and stops all subsequent calls.
   */
  async cancelReview(input: {
    readonly runId: string;
    readonly workspaceUid: WorkspaceUid;
    readonly principal: Principal;
    readonly reason: string;
  }): Promise<{ readonly cancelled: boolean; readonly status: ReviewRunStatus }> {
    const call = this.makeCall(input.workspaceUid);
    const authz = await this.opts.authorizer.decide(
      { subject: input.principal, action: "review:cancel", resource: `workspace:${input.workspaceUid}/runs/${input.runId}` },
      call,
    );
    if (authz.effect !== "allow") {
      throw createSdkError(ErrorCode.Denied, "errors.review_cancel_denied");
    }

    for (let attempt = 0; attempt < 5; attempt += 1) {
      const row = await this.opts.stateStore.read<ReviewRunRecord>({ collection: RUN_COLLECTION, key: input.runId }, call);
      if (!row || row.value.workspaceUid !== input.workspaceUid) {
        throw createSdkError(ErrorCode.NotFound, "errors.review_not_found");
      }
      if (row.value.status === "completed" || row.value.status === "failed") {
        return { cancelled: false, status: row.value.status };
      }
      if (row.value.status === "cancelled") {
        return { cancelled: true, status: "cancelled" };
      }
      const next: ReviewRunRecord = {
        ...row.value,
        status: "cancelled",
        cancelReason: input.reason,
        updatedAt: this.now(),
      };
      try {
        await this.opts.stateStore.commit(
          {
            preconditions: [{ collection: RUN_COLLECTION, key: input.runId, expectedVersion: row.version }],
            mutations: [{ collection: RUN_COLLECTION, op: "put", key: input.runId, value: next }],
          },
          call,
        );
        this.activeAbortControllers.get(input.runId)?.abort(input.reason);
        await this.opts.timelineStore.appendEvent(
          {
            runId: input.runId,
            workspaceUid: input.workspaceUid,
            producerId: "cancel-api",
            localSeq: 1,
            executionId: input.runId,
            attemptId: "cancel",
            nodeId: "host",
            type: "run.cancelled",
            content: JSON.stringify({ reason: input.reason }),
          },
          call,
        );
        await this.opts.timelineStore.markAnalysisFinished(input.runId, call);
        return { cancelled: true, status: "cancelled" };
      } catch (err) {
        if (err instanceof Error && err.message.includes(ErrorCode.Conflict)) continue;
        throw err;
      }
    }
    throw createSdkError(ErrorCode.Conflict, "errors.cancel_cas_exhausted");
  }

  /**
   * Claim and execute the next queued (or expired-lease!) review job with strict fencing.
   */
  async processNextJob(holderId: string): Promise<{ readonly processed: boolean; readonly runId?: string; readonly status?: ReviewRunStatus; readonly fence?: number }> {
    const sysCall = this.makeCall("system" as WorkspaceUid);
    const lease = await this.opts.queue.claim(
      { holderId, ttlMs: this.opts.leaseTtlMs ?? 60_000, topics: ["review.execute"] },
      sysCall,
    );
    if (!lease) return { processed: false };

    const { runId, workspaceUid } = lease.job.payload as { readonly runId: string; readonly workspaceUid: WorkspaceUid };
    const ac = new AbortController();
    this.activeAbortControllers.set(runId, ac);
    const call = this.makeCall(workspaceUid, lease.fence, ac.signal);

    let localSeq = 0;
    const producerId = `${holderId}:f${lease.fence}`;
    const emitEvent = async (type: string, nodeId: string, content?: string) => {
      localSeq += 1;
      await this.opts.timelineStore.appendEvent(
        {
          runId,
          workspaceUid,
          producerId,
          localSeq,
          executionId: `exec-${runId}`,
          attemptId: `att-f${lease.fence}`,
          nodeId,
          type,
          ...(content !== undefined ? { content } : {}),
        },
        call,
      );
    };

    const assertNotCancelled = async (): Promise<ReviewRunRecord> => {
      const row = await this.opts.stateStore.read<ReviewRunRecord>({ collection: RUN_COLLECTION, key: runId }, call);
      if (!row) throw createSdkError(ErrorCode.NotFound, "errors.review_not_found");
      if (row.value.status === "cancelled" || ac.signal.aborted) {
        throw createSdkError(ErrorCode.Cancelled, "errors.review_cancelled");
      }
      return row.value;
    };

    try {
      const runRow = await this.opts.stateStore.read<ReviewRunRecord>({ collection: RUN_COLLECTION, key: runId }, call);
      if (!runRow) {
        await this.opts.queue.ack({ leaseId: lease.leaseId, fence: lease.fence }, call);
        return { processed: true, runId, fence: lease.fence };
      }
      if (runRow.value.status === "cancelled" || runRow.value.status === "completed") {
        await this.opts.queue.ack({ leaseId: lease.leaseId, fence: lease.fence }, call);
        return { processed: true, runId, status: runRow.value.status, fence: lease.fence };
      }

      // Mark run as running with current lease fence
      await this.opts.stateStore.commit(
        {
          preconditions: [{ collection: RUN_COLLECTION, key: runId, expectedVersion: runRow.version }],
          mutations: [
            {
              collection: RUN_COLLECTION,
              op: "put",
              key: runId,
              value: { ...runRow.value, status: "running", updatedAt: this.now() } satisfies ReviewRunRecord,
            },
          ],
        },
        call,
      );
      await emitEvent("run.started", "host", JSON.stringify({ holderId, fence: lease.fence, revisions: runRow.value.revisions }));

      // PHASE 1: Commit trusted ResourceSnapshot BEFORE planning or model invocation (T42, T43)
      let currentRun = await assertNotCancelled();
      let snapshot = currentRun.resourceSnapshot;
      if (!snapshot) {
        snapshot = await this.resourceManager.discoverAndCommitSnapshot(
          {
            runId,
            workspaceUid,
            configVersion: currentRun.configVersion,
            source: this.opts.revisionSource,
            readVcsBody: this.opts.readVcsBody,
            revisions: currentRun.revisions,
            ...(this.opts.resourceConfig ? { config: this.opts.resourceConfig } : {}),
          },
          call,
        );
        const latestRow = await this.opts.stateStore.read<ReviewRunRecord>({ collection: RUN_COLLECTION, key: runId }, call);
        if (!latestRow || latestRow.value.status === "cancelled") {
          throw createSdkError(ErrorCode.Cancelled, "errors.review_cancelled");
        }
        await this.opts.stateStore.commit(
          {
            preconditions: [{ collection: RUN_COLLECTION, key: runId, expectedVersion: latestRow.version }],
            mutations: [
              {
                collection: RUN_COLLECTION,
                op: "put",
                key: runId,
                value: {
                  ...latestRow.value,
                  resourceSnapshotId: snapshot.manifest.id,
                  resourceSnapshot: snapshot,
                  updatedAt: this.now(),
                } satisfies ReviewRunRecord,
              },
            ],
          },
          call,
        );
        await emitEvent(
          "resource.snapshot_committed",
          "resources",
          JSON.stringify({
            manifestId: snapshot.manifest.id,
            trustedRevision: snapshot.trustedRevision,
            sourceMode: snapshot.sourceMode,
            assets: snapshot.assets.map((a) => a.path),
            stats: snapshot.stats,
          }),
        );
      }
      await this.opts.onPhaseCheckpoint?.("snapshot_committed", runId, lease.fence);

      // Load trusted instructions from pinned snapshot
      const loadedInstructions = await this.resourceManager.loadAssets(
        { workspaceUid, manifestId: snapshot.manifest.id, kinds: ["instruction", "agent_rule"] },
        call,
      );

      // PHASE 2: Scoped Knowledge read (LLM Wiki)
      currentRun = await assertNotCancelled();
      let wikiSection = "";
      if (this.opts.knowledgeRetriever) {
        const formalScope = buildKnowledgeScopeKey({
          workspaceUid,
          purpose: "formal",
          permissionDomain: "default",
          repositoryId: currentRun.revisions.repositoryId,
        });
        const kSnap = await this.opts.knowledgeRetriever.pin(
          { scope: formalScope, revision: currentRun.revisions.headRevision },
          call,
        );
        const changes = await this.opts.revisionSource.listChanges(
          {
            ...(currentRun.revisions.baseRevision ? { base: currentRun.revisions.baseRevision } : {}),
            head: currentRun.revisions.headRevision,
          },
          call,
        );
        const query = changes.items.map((c) => c.path).join(" ") || currentRun.intent.repositoryId;
        const hits = await this.opts.knowledgeRetriever.search(
          { query, snapshot: kSnap, limit: { currency: "USD", maxCalls: 5 } },
          call,
        );
        if (hits.items.length > 0) {
          wikiSection = hits.items.map((h) => `[Wiki:${h.entryId}@v${h.version}] ${h.text}`).join("\n\n");
        }
        await emitEvent(
          "knowledge.retrieved",
          "knowledge",
          JSON.stringify({ scope: formalScope, hitCount: hits.items.length, entryIds: hits.items.map((h) => h.entryId) }),
        );
      }

      // PHASE 3: Model + Read-only Tool loop with LoopGuard, Timeline & Cost Reconciliation
      const toolsBundle = this.opts.createToolsForRun(currentRun.revisions);
      const toolList = (await toolsBundle.provider.list({ sessionId: runId }, call)).items;

      const systemParts = [
        "You are AICR, an automated code reviewer. Inspect the pinned diff and repository files using the provided tools, then stage findings via aicr.report_problem and finish with aicr.publish_summary.",
        ...loadedInstructions.map((li) => `[Trusted Instruction: ${li.asset.path}@${li.asset.revision}]\n${li.content}`),
        ...(wikiSection ? [`[Project Knowledge]\n${wikiSection}`] : []),
      ];

      const messages: ModelMessage[] = [
        { role: "system", content: systemParts.join("\n\n") },
        {
          role: "user",
          content: `Review repository ${currentRun.revisions.repositoryId} from base ${currentRun.revisions.baseRevision ?? "root"} to head ${currentRun.revisions.headRevision}. Call ${BuiltinTool.GetReviewContext} first.`,
        },
      ];

      let totalInputTokens = 0;
      let totalOutputTokens = 0;
      let totalCostMicros = 0;
      let finalContent = "";
      const maxTurns = this.opts.maxTurns ?? 12;

      for (let turn = 1; turn <= maxTurns; turn += 1) {
        await assertNotCancelled();

        const guardRes = await this.opts.loopGuard.charge(
          {
            runId,
            nodeId: "primary",
            dimension: "run_model_sends",
            amount: 1,
            operationId: `model:${runId}:f${lease.fence}:t${turn}`,
          },
          call,
        );
        if (!guardRes.approved) {
          throw createSdkError(ErrorCode.QuotaExceeded, "errors.loop_guard_model_quota_exhausted");
        }

        const modelReq = {
          purpose: "formal_review",
          modelRef: currentRun.modelRef,
          messages,
          tools: toolList.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })),
          limits: { currency: "USD", maxTokens: 4096 },
        };
        await emitEvent("model.request", "primary", JSON.stringify({ turn, modelRef: currentRun.modelRef, messages }));

        const reply = await this.opts.modelProvider.complete(modelReq, call);
        await emitEvent("model.response", "primary", JSON.stringify({ turn, requestId: reply.requestId, finishReason: reply.finishReason, content: reply.content, toolCalls: reply.toolCalls, usage: reply.usage }));

        const usage = reply.usage;
        totalInputTokens += usage?.inputTokens ?? 0;
        totalOutputTokens += usage?.outputTokens ?? 0;
        const callCost = usage?.costMicros ?? 0;
        totalCostMicros += callCost;

        // Reconcile formal cost into BackgroundBudgetLedger by physical requestId (idempotent!)
        await this.opts.budgetLedger.recordFormalSettlement(
          {
            workspaceUid,
            physicalCallId: reply.requestId,
            actualMicros: callCost,
            currency: usage?.currency ?? "USD",
            ...(usage?.usageMissing ? { unknownCost: true } : {}),
          },
          call,
        );

        if (turn === 1) {
          await this.opts.onPhaseCheckpoint?.("after_first_model_call", runId, lease.fence);
        }

        finalContent = reply.content;
        messages.push({
          role: "assistant",
          content: reply.content,
          ...(reply.toolCalls.length > 0 ? { toolCalls: reply.toolCalls } : {}),
        });

        if (reply.toolCalls.length === 0) {
          break;
        }

        // Whole-batch tool intent charge
        const toolCharge = await this.opts.loopGuard.charge(
          {
            runId,
            nodeId: "primary",
            dimension: "run_tool_intents",
            amount: reply.toolCalls.length,
            operationId: `tools:${runId}:f${lease.fence}:t${turn}`,
          },
          call,
        );
        if (!toolCharge.approved) {
          throw createSdkError(ErrorCode.QuotaExceeded, "errors.loop_guard_tool_quota_exhausted");
        }

        for (const tc of reply.toolCalls) {
          await assertNotCancelled();
          await emitEvent("tool.call", "primary", JSON.stringify({ id: tc.id, name: tc.name, args: tc.args }));
          const toolDef = await toolsBundle.provider.resolve({ toolId: tc.name, version: "1.0.0" }, call);
          let serialized = "{}";
          for await (const ev of toolDef.invoke(tc.args, call)) {
            if (ev.kind === "result") {
              serialized = toolsBundle.readToolResult?.(ev.contentRef) ?? ev.summary;
            }
          }
          await emitEvent("tool.result", "primary", JSON.stringify({ id: tc.id, name: tc.name, result: serialized }));
          messages.push({ role: "tool", toolCallId: tc.id, content: serialized });
        }
      }

      // PHASE 4: Atomic Canonical Report Commit + Outbox Delivery Intent (fenced + cancel-race safe! T91)
      await this.opts.onPhaseCheckpoint?.("before_report_commit", runId, lease.fence);

      const latestRunRow = await this.opts.stateStore.read<ReviewRunRecord>({ collection: RUN_COLLECTION, key: runId }, call);
      if (!latestRunRow) throw createSdkError(ErrorCode.NotFound, "errors.review_not_found");
      if (latestRunRow.value.status === "cancelled" || ac.signal.aborted) {
        throw createSdkError(ErrorCode.Cancelled, "errors.review_cancelled");
      }
      if (latestRunRow.value.status === "completed") {
        // Another replica with a newer fence already committed!
        await this.opts.queue.ack({ leaseId: lease.leaseId, fence: lease.fence }, call);
        return { processed: true, runId, status: "completed", fence: lease.fence };
      }

      const reportId = `rpt-${runId}`;
      const skipReason = toolsBundle.getSkipReason();
      const report: ReviewReportRecord = {
        reportId,
        runId,
        revision: latestRunRow.value.revisions.headRevision,
        summary: toolsBundle.getStagedSummary() ?? finalContent ?? "Review completed.",
        findings: toolsBundle.getStagedFindings(),
        ...(skipReason ? { skippedReason: skipReason } : {}),
        totalInputTokens,
        totalOutputTokens,
        totalCostMicros,
        currency: "USD",
        committedAt: this.now(),
      };

      const completedRun: ReviewRunRecord = {
        ...latestRunRow.value,
        status: "completed",
        report,
        updatedAt: this.now(),
      };

      // Prepare delivery record atomically in the SAME transaction if outputTarget & outputPlugin are configured
      const mutations: { readonly collection: string; readonly op: "put"; readonly key: string; readonly value: unknown }[] = [
        { collection: RUN_COLLECTION, op: "put", key: runId, value: completedRun },
      ];
      let deliveryId: string | undefined;

      if (completedRun.outputTarget && this.opts.outputPlugin) {
        this.opts.outputResultStore?.set(reportId, JSON.stringify(report));
        const intent = await this.opts.outputPlugin.prepare(
          {
            resultRef: reportId,
            resultVersion: "1",
            target: completedRun.outputTarget.externalId,
            action: "deliver",
            policy: {},
          },
          call,
        );
        const storedIntent: StoredIntent = {
          ...intent,
          storedAt: this.now(),
          attempts: 0,
          lastState: "pending",
        };
        deliveryId = `${runId}:${completedRun.outputTarget.destination}`;
        const deliveryRec: DeliveryRecord = {
          deliveryId,
          runId,
          workspaceUid,
          intent: storedIntent,
          state: "pending",
          attempts: 0,
          updatedAt: this.now(),
        };
        mutations.push({ collection: DELIVERY_COLLECTION, op: "put", key: deliveryId, value: deliveryRec });
      }

      await this.opts.stateStore.commit(
        {
          preconditions: [
            { collection: RUN_COLLECTION, key: runId, expectedVersion: latestRunRow.version, expectedFence: lease.fence },
          ],
          mutations,
        },
        call,
      );

      await emitEvent("run.completed", "host", JSON.stringify({ reportId, findingCount: report.findings.length, totalCostMicros }));
      // Freeze 7-day execution detail retention at analysisFinishedAt (T04, T94)
      await this.opts.timelineStore.markAnalysisFinished(runId, call);

      // PHASE 5: Dispatch delivery (if configured)
      if (deliveryId && this.opts.outputPlugin) {
        await this.dispatchDelivery(deliveryId, workspaceUid, call);
      }

      await this.opts.queue.ack({ leaseId: lease.leaseId, fence: lease.fence }, call);
      return { processed: true, runId, status: "completed", fence: lease.fence };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes(ErrorCode.Cancelled)) {
        try {
          await this.opts.queue.ack({ leaseId: lease.leaseId, fence: lease.fence }, call);
        } catch {
          // lease may already have expired
        }
        return { processed: true, runId, status: "cancelled", fence: lease.fence };
      }
      if (msg.includes(ErrorCode.LostLease)) {
        // Stale worker lost its lease — do NOT touch canonical state or retry!
        return { processed: true, runId, fence: lease.fence };
      }
      // Retryable upstream/network errors re-queue cleanly via Queue.retry; terminal errors mark failed
      const retryable =
        msg.includes(ErrorCode.TransportError) ||
        msg.includes(ErrorCode.RateLimited) ||
        msg.includes(ErrorCode.Timeout);
      if (retryable && lease.job.attempts < 4) {
        await this.opts.queue.retry(
          { leaseId: lease.leaseId, fence: lease.fence, nextDueAt: this.now(), reasonCode: "retryable_execution_error" },
          call,
        );
        return { processed: true, runId, status: "queued", fence: lease.fence };
      }
      const latestRow = await this.opts.stateStore.read<ReviewRunRecord>({ collection: RUN_COLLECTION, key: runId }, call);
      if (latestRow && latestRow.value.status !== "completed" && latestRow.value.status !== "cancelled") {
        await this.opts.stateStore.commit(
          {
            preconditions: [{ collection: RUN_COLLECTION, key: runId, expectedVersion: latestRow.version }],
            mutations: [
              {
                collection: RUN_COLLECTION,
                op: "put",
                key: runId,
                value: { ...latestRow.value, status: "failed", errorCode: msg.slice(0, 120), updatedAt: this.now() } satisfies ReviewRunRecord,
              },
            ],
          },
          call,
        );
        await this.opts.timelineStore.markAnalysisFinished(runId, call);
      }
      await this.opts.queue.deadLetter({ leaseId: lease.leaseId, fence: lease.fence, reasonCode: msg.slice(0, 120) }, call);
      return { processed: true, runId, status: "failed", fence: lease.fence };
    } finally {
      this.activeAbortControllers.delete(runId);
    }
  }

  async dispatchDelivery(deliveryId: string, workspaceUid: WorkspaceUid, call?: Call): Promise<DeliveryRecord> {
    if (!this.opts.outputPlugin) {
      throw createSdkError(ErrorCode.NotFound, "errors.output_plugin_not_configured");
    }
    const c = call ?? this.makeCall(workspaceUid);
    const row = await this.opts.stateStore.read<DeliveryRecord>({ collection: DELIVERY_COLLECTION, key: deliveryId }, c);
    if (!row) throw createSdkError(ErrorCode.NotFound, "errors.delivery_not_found");
    if (row.value.state === "confirmed") return row.value;

    // Never re-send blind POST when state is already "unknown" (must reconcile instead! T09, T90)
    if (row.value.state === "unknown") {
      return this.reconcileDelivery(deliveryId, workspaceUid, c);
    }

    const receipt = await this.opts.outputPlugin.send(row.value.intent, c);
    const nextState = receipt.state === "confirmed" ? "confirmed" : receipt.state === "rejected" ? "rejected" : "unknown";
    const updated: DeliveryRecord = {
      ...row.value,
      intent: { ...row.value.intent, attempts: row.value.attempts + 1, lastState: nextState },
      state: nextState,
      receipt,
      attempts: row.value.attempts + 1,
      updatedAt: this.now(),
    };
    await this.opts.stateStore.commit(
      {
        preconditions: [{ collection: DELIVERY_COLLECTION, key: deliveryId, expectedVersion: row.version }],
        mutations: [{ collection: DELIVERY_COLLECTION, op: "put", key: deliveryId, value: updated }],
      },
      c,
    );
    return updated;
  }

  /**
   * Reconcile a delivery whose receipt was lost or returned 202 async ("unknown"),
   * confirming remote state WITHOUT sending a duplicate write (T09, T90, T94).
   */
  async reconcileDelivery(deliveryId: string, workspaceUid: WorkspaceUid, call?: Call): Promise<DeliveryRecord> {
    if (!this.opts.outputPlugin) {
      throw createSdkError(ErrorCode.NotFound, "errors.output_plugin_not_configured");
    }
    const c = call ?? this.makeCall(workspaceUid);
    const row = await this.opts.stateStore.read<DeliveryRecord>({ collection: DELIVERY_COLLECTION, key: deliveryId }, c);
    if (!row) throw createSdkError(ErrorCode.NotFound, "errors.delivery_not_found");
    if (row.value.state === "confirmed") return row.value;
    if (!this.opts.outputPlugin.reconcile) {
      // Output plugin lacks status/reconcile capability — preserve unknown state, NEVER blindly resend!
      return row.value;
    }

    const reconciled = await this.opts.outputPlugin.reconcile(row.value.intent, c);
    const nextState = reconciled.state === "confirmed" ? "confirmed" : reconciled.state === "rejected" ? "rejected" : "unknown";
    const updated: DeliveryRecord = {
      ...row.value,
      intent: { ...row.value.intent, lastState: nextState },
      state: nextState,
      receipt: reconciled,
      updatedAt: this.now(),
    };
    await this.opts.stateStore.commit(
      {
        preconditions: [{ collection: DELIVERY_COLLECTION, key: deliveryId, expectedVersion: row.version }],
        mutations: [{ collection: DELIVERY_COLLECTION, op: "put", key: deliveryId, value: updated }],
      },
      c,
    );
    return updated;
  }
}

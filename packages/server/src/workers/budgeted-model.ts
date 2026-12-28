import { randomUUID } from "node:crypto";
import { createSdkError, digestStructured, ErrorCode, RetryClass, SdkError, type Call, type WorkspaceUid } from "@aicr/plugin-sdk";
import type { ModelProvider, ModelReply, ModelReplyPolicy, ModelRequest } from "@aicr/plugin-sdk/contracts/model";
import type { StateStore } from "@aicr/plugin-sdk/contracts/storage";
import { DEFAULT_CONTEXT_EXECUTION_CONFIG } from "@aicr/plugin-sdk/context";
import { BACKGROUND_MODEL_DEFERRED, dispatchChain, isModelRequestRejected, measureModelInput, prepareModelRequest, type ModelCandidate, type ModelLimits, resolveBackgroundBudgetPolicy, toUtcDateString, type BackgroundBudgetLedger, type BudgetPurpose, type EffectiveWorkspacePlatformConfig, type ModelCapacityLedger, type TimelineStore } from "@aicr/runtime";

import type { BackgroundReplies } from "./background-replies.js";
import { allocate, progress, type Assignment, type EvaluationSample } from "./chain-evaluation.js";

const SETTLEMENT_TIMEOUT_MS = 10_000;
export { BACKGROUND_MODEL_DEFERRED } from "@aicr/runtime";

export type BackgroundModelPrice = (workspace: WorkspaceUid, alias: string) => ModelLimits & { readonly pool?: string };

export function createBudgetedBackgroundModel(input: {
  readonly workspaceUid: WorkspaceUid;
  readonly purpose: Exclude<BudgetPurpose, "formal">;
  readonly config: EffectiveWorkspacePlatformConfig["background_budget"];
  readonly workspaceConfig?: EffectiveWorkspacePlatformConfig;
  readonly currentKnowledgeConfig?: () => EffectiveWorkspacePlatformConfig | undefined;
  readonly sample?: EvaluationSample | undefined;
  readonly operationKey?: string;
  readonly maintenancePart?: () => { deltaKey: string; index: number };
  readonly timeline?: Pick<TimelineStore, "readPrivateArtifact" | "savePrivateArtifact">;
  readonly backgroundReplies?: BackgroundReplies;
  readonly modelRevision?: (workspace: WorkspaceUid) => string | undefined;
  readonly bindingRevision?: (() => string | undefined) | undefined;
  readonly stateStore: StateStore;
  readonly modelProvider: ModelProvider;
  readonly refreshConfig?: () => Promise<void>;
  readonly beforeSend?: (call: Call) => void | Promise<void>;
  readonly budgetLedger: BackgroundBudgetLedger;
  readonly modelCapacity: ModelCapacityLedger;
  readonly modelPrice: BackgroundModelPrice;
  readonly now: () => number;
}): Pick<ModelProvider, "complete"> & {
  completeComparison(request: ModelRequest, call: Call, onDispatch: () => Promise<void>): Promise<ModelReply>;
  comparisonNotSent(id: string, sentAt: number, call: Call): Promise<boolean>;
} {
  const policy = resolveBackgroundBudgetPolicy(input.config);
  const revision = input.bindingRevision ?? (() => input.modelRevision?.(input.workspaceUid));
  const expectedRevision = revision();
  function assertCurrentBinding() {
    if (revision() !== expectedRevision) throw createSdkError(ErrorCode.Denied, "errors.review_model_bindings_changed");
    // A quota change is reversible. Release an unsent reservation on its
    // original ledger and let the next admission select the current one.
    if (input.currentKnowledgeConfig) {
      const current = input.currentKnowledgeConfig();
      if (!current) throw createSdkError(ErrorCode.Denied, "errors.knowledge_binding_changed");
      if (current.knowledge.budget_mode !== input.workspaceConfig?.knowledge.budget_mode) {
        throw createSdkError(ErrorCode.QuotaExceeded, BACKGROUND_MODEL_DEFERRED);
      }
    }
  }
  function checkScope(call: Call) {
    if (String(input.workspaceUid) !== call.scope.workspaceId || (call.scope.workspaceUid && input.workspaceUid !== call.scope.workspaceUid)) {
      throw createSdkError(ErrorCode.Denied, "errors.review_model_binding_denied");
    }
    assertCurrentBinding();
  }
  function boundCandidate(request: ModelRequest) {
    return { binding: request.modelRef,
      ...(typeof request.providerOptions?.["reasoning_effort"] === "string" ? { reasoning_effort: request.providerOptions["reasoning_effort"] } : {}) };
  }
  return {
    async comparisonNotSent(id, sentAt, call) {
      checkScope(call);
      const physicalCallId = "background-" + id;
      const utcDate = toUtcDateString(sentAt);
      const { items } = await input.budgetLedger.listReservations(input.workspaceUid, policy.currency, call, {
        physicalCallId, utcDate, offset: 0,
      });
      const receipt = items[0];
      return receipt?.state === "released" && receipt.physicalCallId === physicalCallId &&
        receipt.purpose === input.purpose && receipt.utcDate === utcDate;
    },
    async completeComparison(request, call, onDispatch) {
      checkScope(call);
      // The comparison graph already selected the binding and owns retry.
      return physical(request, boundCandidate(request), call, call.callId, { onDispatch });
    },
    async complete(request, call, replyPolicy) {
      checkScope(call);
      const workspace = input.workspaceConfig;
      if (!workspace || request.bindingRef) return physical(request, boundCandidate(request), call, randomUUID(), { replyPolicy });
      const sample = input.sample;
      const assignment = sample ? await allocate(input.stateStore, workspace, sample, expectedRevision, input.now(), call) : undefined;
      if (assignment && assignment.bindingRevision !== expectedRevision) {
        throw createSdkError(ErrorCode.Denied, "errors.review_model_bindings_changed");
      }
      const key = assignment?.chain.requestedChain ?? request.modelRef;
      const chain = assignment?.chain ?? workspace.resolvedChains[key];
      const logicalCallId = digestStructured([input.workspaceUid, input.operationKey ?? call.queueLease?.jobId ?? call.operationId,
        sample ?? null, key, request.purpose, request.messages, request.tools ?? null, request.outputSchema ?? null]);
      // The worker may lose its lease before recording an uncertain charge.
      // A new wiki version must not turn takeover of that same manifest part
      // into a different paid decision. Keep the historical reply key intact.
      // A single caller may process multiple deltas with the same operation ID.
      const pin = input.operationKey && input.purpose === "maintenance" && request.purpose === "knowledge_maintenance" &&
        (input.maintenancePart || call.backgroundModelTimeoutMs !== undefined)
        ? { collection: "review_knowledge_request", key: digestStructured([input.workspaceUid, input.operationKey, input.maintenancePart?.() ?? 0]) }
        : undefined;
      const pinned = pin && await input.stateStore.read<string>(pin, call);
      if (pinned && pinned.value !== logicalCallId) {
        throw createSdkError(ErrorCode.Conflict, "errors.review_node_checkpoint_binding_changed");
      }
      // Accept an existing v1.2 receipt only if the complete request differs
      // solely by its former injected output cap. Never send these old caps.
      const oldLimit = request.purpose === "knowledge_maintenance" ? 2048 :
        ["knowledge_audit_extraction", "knowledge_audit_coverage"].includes(request.purpose) ? 4096 : undefined;
      const previousRequest = oldLimit && request.limits.maxTokens === undefined ?
        { ...request, modelRef: key, limits: { ...request.limits, maxTokens: oldLimit } } : undefined;
      const timeline = input.timeline;
      const runId = sample?.runId;
      try {
        if (!policy.concurrency_ratio) throw createSdkError(ErrorCode.QuotaExceeded, BACKGROUND_MODEL_DEFERRED);
        return await dispatchChain({ ...request, modelRef: key }, call, {
          config: { chains: chain ? { [key]: chain } : {}, pools: workspace.model_chain.rate_limit_pools,
            policies: workspace.rate_limit_pool_policies, maxAttempts: workspace.model_chain.retry.max_attempts,
            guardAttempts: assignment?.chain.maxAttempts ?? workspace.loop_guard.max_logical_decision_attempts },
          stateStore: input.stateStore, now: input.now,
          resume: {
            logicalCallId, ...(previousRequest ? { previousRequest } : {}),
            beforeReplay: async (scope: Call) => {
              await input.refreshConfig?.();
              await input.beforeSend?.(scope);
              assertCurrentBinding();
            },
            ...(runId && timeline ? {
              runId,
              readReply: (id: string, scope: Call) => timeline.readPrivateArtifact(runId, id, scope),
              saveReply: async (id: string, body: string, scope: Call) => {
                await timeline.savePrivateArtifact(runId, id, body, scope, { allowFinished: true });
              },
            } : input.backgroundReplies?.forCall(input.workspaceUid, logicalCallId)),
          },
          demand: { purpose: input.purpose, role: request.purpose, background: true },
          gatewayPool: (alias) => input.modelPrice(input.workspaceUid, alias).pool,
          ...(replyPolicy ? { checkReply: replyPolicy.validate } : {}),
          send: (candidate, _attempt, depth, correcting, sendId) => physical({ ...request,
            ...(correcting && replyPolicy ? { messages: [...request.messages, { role: "user" as const, content: replyPolicy.correction }] } : {}),
            attribution: {
              ...request.attribution ?? { logicalCallId, requestedChain: key, role: request.purpose,
                dimension: request.purpose, sampleId: call.operationId },
              ...(assignment ? { ...sample, requestedChain: key, logicalCallId, candidateId: assignment.candidateId,
                weight: assignment.weight } : {}),
              fallbackDepth: depth, fallbackFrom: chain?.candidates[depth - 1]?.binding,
          } }, candidate, call, sendId, { assignment, replyPolicy, pin: pin && !pinned ? { ...pin, logicalCallId } : undefined }),
        });
      } catch (error) {
        if (assignment && error instanceof SdkError && error.messageKey === BACKGROUND_MODEL_DEFERRED) {
          await progress(input.stateStore, assignment, { deferred: true }, call);
        }
        throw error;
      }
    },
  };

  async function physical(original: ModelRequest, candidate: ModelCandidate, call: Call, sendId: string,
    { assignment, replyPolicy, pin, onDispatch }: {
      assignment?: Assignment | undefined;
      replyPolicy?: ModelReplyPolicy | undefined;
      pin?: { collection: string; key: string; logicalCallId: string } | undefined;
      onDispatch?: () => Promise<void>;
    }) {
    if (!policy.concurrency_ratio) throw createSdkError(ErrorCode.QuotaExceeded, BACKGROUND_MODEL_DEFERRED);
    const timeout = call.backgroundModelTimeoutMs;
    function checkWindow() {
      call.signal.throwIfAborted();
      if (timeout !== undefined && input.now() + timeout + SETTLEMENT_TIMEOUT_MS > call.deadlineMs) {
        throw createSdkError(ErrorCode.QuotaExceeded, BACKGROUND_MODEL_DEFERRED, { args: { reasonCode: "request_window" } });
      }
    }
    // Already settled replies can still be replayed. Only a new physical
    // send needs a complete timeout plus room to persist the receipt.
    checkWindow();
    const price = input.modelPrice(input.workspaceUid, candidate.binding);
    const physicalCallId = `background-${sendId}`;
    const utcDate = toUtcDateString(input.now());
    const balance = await input.budgetLedger.getSnapshot(input.workspaceUid, policy, call, utcDate);
    const available = Math.min(balance.availableForPurposeMicros[input.purpose], original.limits.costMicros ?? Infinity);
    if (available <= 0) throw createSdkError(ErrorCode.QuotaExceeded, BACKGROUND_MODEL_DEFERRED);
    let request: ModelRequest;
    try {
      request = prepareModelRequest(replyPolicy && price.supportsJsonObject ? { ...original, outputSchema: { type: "object" } } : original, candidate, input.workspaceConfig?.context ?? DEFAULT_CONTEXT_EXECUTION_CONFIG, price, available);
    } catch (error) {
      if (error instanceof Error && error.message.includes("errors.model_output_budget")) throw createSdkError(ErrorCode.QuotaExceeded, BACKGROUND_MODEL_DEFERRED);
      throw error;
    }
    if (replyPolicy && request.limits.maxTokens !== undefined) {
      // Include framing and a representative valid object, not just a
      // positive balance. This admission test never caps a usable response.
      const required = measureModelInput({ modelRef: request.modelRef, purpose: request.purpose,
        limits: request.limits, messages: [{ role: "assistant", content: replyPolicy.minimumReply }] }).estimate;
      if (request.limits.maxTokens < required) throw createSdkError(ErrorCode.QuotaExceeded, BACKGROUND_MODEL_DEFERRED);
    }
    const inputCeiling = measureModelInput(request).ceiling;
    const estimatedMicros = Math.max(1, Math.ceil(
      (inputCeiling * price.inputPerMTokMicros + (request.limits.maxTokens ?? 0) * price.outputPerMTokMicros) / 1_000_000,
    ));
    const account = { workspaceUid: input.workspaceUid, physicalCallId, utcDate, currency: policy.currency };
    const permitted = await input.budgetLedger.reserveBackground({
      ...account, estimatedMicros, purpose: input.purpose, policy,
    }, call, () => input.modelCapacity.prepareBackground({
      id: physicalCallId, workspaceUid: input.workspaceUid, purpose: input.purpose, expiresAt: call.deadlineMs,
      policy: { workspaceSlots: input.config.model_slots, backgroundRatio: policy.concurrency_ratio },
    }, call));
    if (!permitted.reserved) throw createSdkError(ErrorCode.QuotaExceeded, BACKGROUND_MODEL_DEFERRED);
    let sent = false;
    let firstSendVersion: number | undefined;
    let reply: Awaited<ReturnType<ModelProvider["complete"]>>;
    try {
      call.signal.throwIfAborted();
      await input.refreshConfig?.();
      await input.beforeSend?.(call);
      assertCurrentBinding();
      checkWindow();
      if (assignment) {
        await progress(input.stateStore, assignment, { admitted: true }, call);
      } else if (pin) {
        // Wait until budget and capacity admission. Corrections and fallback
        // sends share the first pin and may only reuse the exact request.
        const { collection, key, logicalCallId } = pin;
        const current = await input.stateStore.read<string>({ collection, key }, call);
        if (current && current.value !== logicalCallId) throw createSdkError(ErrorCode.Conflict, "errors.review_node_checkpoint_binding_changed");
        await input.stateStore.commit({
          preconditions: [{ collection, key, expectedVersion: current?.version ?? null }],
          mutations: current ? [] : [{ collection, key, op: "put", value: logicalCallId }],
        }, call);
      } else if (onDispatch) await onDispatch();
      else await input.stateStore.commit({ preconditions: [], mutations: [] }, call);
      call.signal.throwIfAborted();
      if (utcDate !== toUtcDateString(input.now())) throw createSdkError(ErrorCode.QuotaExceeded, BACKGROUND_MODEL_DEFERRED);
      if (assignment) firstSendVersion = await progress(input.stateStore, assignment, { sent: true, deferred: false }, call);
      call.signal.throwIfAborted();
      // Publishing may have swapped an alias while the lease or assignment
      // commit was pending. No await between this check and provider capture.
      assertCurrentBinding();
      checkWindow();
      const signal = timeout === undefined ? call.signal : AbortSignal.any([call.signal, AbortSignal.timeout(timeout)]);
      const deadlineMs = timeout === undefined ? call.deadlineMs : input.now() + timeout;
      sent = true;
      reply = await input.modelProvider.complete(request, {
        ...call, callId: physicalCallId, signal, deadlineMs,
        scope: timeout === undefined ? call.scope : { ...call.scope, signal, deadlineMs },
      });
    } catch (error) {
      const uncertain = sent && !isModelRequestRejected(error);
      await settle({
        ...account, actualMicros: 0, ...(!sent ? { confirmedNotSent: true } : uncertain ? { unknownCost: true } : {}),
      }, call, uncertain);
      if (!sent && assignment && firstSendVersion !== undefined && !call.signal.aborted) {
        await progress(input.stateStore, assignment, { sent: false }, call, firstSendVersion);
      }
      if (uncertain) {
        // A disconnected provider may already have generated a billable
        // completion. Reconcile it before creating an independent charge.
        throw createSdkError(ErrorCode.Conflict, "errors.model_cost_unconfirmed", {
          retryClass: RetryClass.Permanent, args: { physicalCallId }, cause: error,
        });
      }
      throw error;
    } finally {
      await input.modelCapacity.release(physicalCallId, call).catch(() => {});
    }
    const actualMicros = reply.usage?.costMicros;
    await settle({
      ...account, actualMicros: actualMicros ?? 0,
      ...(actualMicros === undefined || reply.usage?.usageMissing ? { unknownCost: true } : {}),
    }, call, true);
    return reply;
  }

  async function settle(receipt: Parameters<BackgroundBudgetLedger["settleBackground"]>[0], call: Call, billable: boolean) {
    const scope = settlementCall(call, input.now());
    // Only the idempotent ledger write can be retried. If a charge is
    // possible, preserve the sending journal through retry and takeover.
    for (let attempt = 0; ; attempt++) {
      try {
        await input.budgetLedger.settleBackground(receipt, scope);
        return;
      } catch (error) {
        if (!attempt && !scope.signal.aborted && error instanceof SdkError && error.retryClass === RetryClass.Transient) continue;
        if (!billable) throw error;
        throw createSdkError(ErrorCode.Conflict, "errors.model_cost_unconfirmed", {
          retryClass: RetryClass.Permanent, args: { physicalCallId: receipt.physicalCallId }, cause: error,
        });
      }
    }
  }
}

// The worker lease governs dispatch and business writes. A receipt can still
// settle an existing reservation if the worker lost its lease after sending.
function settlementCall(call: Call, now: number): Call {
  const { queueLease: _queueLease, ...base } = call;
  const signal = AbortSignal.timeout(SETTLEMENT_TIMEOUT_MS);
  const deadlineMs = now + SETTLEMENT_TIMEOUT_MS;
  return { ...base, fence: 0, signal, deadlineMs, scope: { ...base.scope, signal, deadlineMs } };
}

import { randomUUID } from "node:crypto";

import { createSdkError, ErrorCode, type Call, type WorkspaceUid } from "@aicr/plugin-sdk";
import type { ModelProvider } from "@aicr/plugin-sdk/contracts/model";
import type { StateStore } from "@aicr/plugin-sdk/contracts/storage";
import { BACKGROUND_MODEL_DEFERRED, resolveBackgroundBudgetPolicy, toUtcDateString, type BackgroundBudgetLedger, type BudgetPurpose, type EffectiveWorkspacePlatformConfig, type ModelCapacityLedger } from "@aicr/runtime";

const SETTLEMENT_TIMEOUT_MS = 10_000;
export { BACKGROUND_MODEL_DEFERRED } from "@aicr/runtime";

export type BackgroundModelPrice = (workspace: WorkspaceUid, alias: string) => {
  readonly inputPerMTokMicros: number;
  readonly outputPerMTokMicros: number;
};

export function createBudgetedBackgroundModel(input: {
  readonly workspaceUid: WorkspaceUid;
  readonly purpose: Exclude<BudgetPurpose, "formal">;
  readonly config: EffectiveWorkspacePlatformConfig["background_budget"];
  readonly stateStore: StateStore;
  readonly modelProvider: ModelProvider;
  readonly beforeSend?: (call: Call) => void | Promise<void>;
  readonly budgetLedger: BackgroundBudgetLedger;
  readonly modelCapacity: ModelCapacityLedger;
  readonly modelPrice: BackgroundModelPrice;
  readonly now: () => number;
}): Pick<ModelProvider, "complete"> {
  const policy = resolveBackgroundBudgetPolicy(input.config);
  return {
    async complete(request, call) {
      if (policy.concurrency_ratio === 0) throw createSdkError(ErrorCode.QuotaExceeded, BACKGROUND_MODEL_DEFERRED);
      if (String(input.workspaceUid) !== call.scope.workspaceId) throw createSdkError(ErrorCode.Denied, "errors.review_model_binding_denied");
      const price = input.modelPrice(input.workspaceUid, request.modelRef);
      const physicalCallId = `background-${randomUUID()}`;
      const utcDate = toUtcDateString(input.now());
      const inputCeiling = Buffer.byteLength(JSON.stringify([request.messages, request.tools, request.outputSchema])) + 1_024;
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
      let reply: Awaited<ReturnType<ModelProvider["complete"]>>;
      try {
        call.signal.throwIfAborted();
        await input.beforeSend?.(call);
        await input.stateStore.commit({ preconditions: [], mutations: [] }, call);
        call.signal.throwIfAborted();
        if (utcDate !== toUtcDateString(input.now())) throw createSdkError(ErrorCode.QuotaExceeded, BACKGROUND_MODEL_DEFERRED);
        sent = true;
        reply = await input.modelProvider.complete(request, { ...call, callId: physicalCallId });
      } catch (error) {
        await input.budgetLedger.settleBackground({
          ...account, actualMicros: 0, ...(sent ? { unknownCost: true } : { confirmedNotSent: true }),
        }, settlementCall(call));
        throw error;
      } finally {
        await input.modelCapacity.release(physicalCallId, call).catch(() => {});
      }
      const actualMicros = reply.usage?.costMicros;
      await input.budgetLedger.settleBackground({
        ...account, actualMicros: actualMicros ?? 0,
        ...(actualMicros === undefined || reply.usage?.usageMissing ? { unknownCost: true } : {}),
      }, settlementCall(call));
      return reply;
    },
  };
}

// The worker lease governs dispatch and business writes. A receipt can still
// settle an existing reservation if the worker lost its lease after sending.
function settlementCall(call: Call): Call {
  const { queueLease: _queueLease, ...base } = call;
  const signal = AbortSignal.timeout(SETTLEMENT_TIMEOUT_MS);
  const deadlineMs = Date.now() + SETTLEMENT_TIMEOUT_MS;
  return { ...base, fence: 0, signal, deadlineMs, scope: { ...base.scope, signal, deadlineMs } };
}

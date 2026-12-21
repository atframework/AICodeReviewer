import { reviewEventSchema, type ReviewEvent } from "@aicr/core";
import type { ModelSpec } from "@aicr/llm";
import type { ReviewRouteShadowJob } from "@aicr/store";
import { z } from "zod";

import { runReviewOrchestration, type ReviewOrchestrationContext, type ServerReviewOrchestrationOptions } from "./review-orchestrator.js";
import { classifierAssessmentEvidence, createRoutingAssessmentEvidence, ROUTING_ASSESSMENT_VERSION, type RoutingAssessment } from "./review-route-assessment.js";
import { shadowSourceFingerprint } from "./review-route-selection.js";
import { buildReviewClassificationInput } from "./review-task-classifier.js";

const modelIdentity = z.strictObject({ providerId: z.string().min(1).max(128), modelId: z.string().min(1).max(256) });
export const shadowSourceSchema = z.strictObject({
  event: reviewEventSchema,
  eventName: z.string().min(1).max(128),
  chain: z.string().min(1).max(128),
  fingerprint: z.string().regex(/^[0-9a-f]{64}$/u),
  primaryModel: modelIdentity,
  apiRequestId: z.uuid().optional(),
});

type ShadowSource = z.infer<typeof shadowSourceSchema>;

export interface ShadowSourceReceipt {
  readonly event: ReviewEvent;
  readonly eventName: string;
  readonly fingerprint: string;
  readonly primaryModel: z.infer<typeof modelIdentity>;
  readonly configSnapshotId: string;
  readonly apiRequestId?: string;
}

export function maxModelRequestMicros(model: ModelSpec): number | undefined {
  const { costInputPerMTok, costOutputPerMTok, maxOutputTokens } = model;
  const inputTokens = model.maxInputTokens ?? model.contextWindow;
  if (!inputTokens || !maxOutputTokens || costInputPerMTok === undefined || costOutputPerMTok === undefined) return undefined;
  const inputRate = Math.max(costInputPerMTok, model.costCacheReadPerMTok ?? 0, model.costCacheWritePerMTok ?? 0);
  const outputRate = Math.max(costOutputPerMTok, model.costReasoningPerMTok ?? 0);
  const maxMicros = Math.ceil(inputRate * inputTokens + outputRate * maxOutputTokens);
  return Number.isSafeInteger(maxMicros) && maxMicros >= 0 ? maxMicros : undefined;
}

export function shadowRequestGuard(reservationMicros: number, primary: { providerId: string; modelId: string }) {
  let count = 0;
  let paidMicros = 0;
  let unsettled = false;
  return {
    admit(model: ModelSpec) {
      if (model.providerId === primary.providerId && model.modelId === primary.modelId) return "same_model";
      const bound = maxModelRequestMicros(model);
      if (bound === undefined) return "unpriced_model";
      if (count >= 8) return "shadow_request_limit";
      if (unsettled || paidMicros + bound > reservationMicros) return "shadow_budget";
      count++;
      unsettled = bound > 0;
      return undefined;
    },
    settle(cost: number) {
      if (Number.isFinite(cost) && cost >= 0) {
        paidMicros += Math.ceil(cost * 1_000_000);
        unsettled = false;
      }
    },
    get costMicros() { return unsettled ? null : paidMicros; },
    get count() { return count; },
  };
}

export async function executeShadowReview(job: ReviewRouteShadowJob, source: ShadowSource, baseOptions: ServerReviewOrchestrationOptions,
  reservationMicros: number, rateLimit: (model: ModelSpec) => Promise<void>, signal: AbortSignal, authorized?: () => Promise<boolean>) {
  const context: ReviewOrchestrationContext = {
    reviewEvent: source.event, provider: source.event.provider, eventName: source.eventName, payload: null,
    runId: job.executionId, configSnapshotId: job.configSnapshotId.startsWith("file:") ? null : job.configSnapshotId, signal,
  };
  const guard = shadowRequestGuard(reservationMicros, source.primaryModel);
  let assessment: RoutingAssessment | undefined;
  let sameSource = false;
  let denied: string | undefined;
  const model = baseOptions.model;
  const modelMatches = (other: { providerId: string; modelId: string }) =>
    other.providerId === source.primaryModel.providerId && other.modelId === source.primaryModel.modelId;
  const wrapped = (value: object, actual = modelIdentity.parse({ providerId: model.providerId, modelId: model.modelId })) => ({
    decisionId: job.decisionId, executionId: job.executionId, source: job.phase, rubricVersion: ROUTING_ASSESSMENT_VERSION, model: actual,
    assessment: value, observedAt: Date.now(),
  });
  const unknown = (reason: string) => wrapped({ state: "unknown", reason });
  if (modelMatches(model)) return { assessment: unknown("same_model"), costMicros: 0 };
  const shadowOptions = { ...baseOptions };
  delete shadowOptions.liveRuns;
  delete shadowOptions.optionsResolver;
  delete shadowOptions.modelOptionsResolver;
  delete shadowOptions.outputPublisher;
  delete shadowOptions.outputPublisherResolver;
  delete shadowOptions.executionConcurrency;

  try {
    const result = await runReviewOrchestration(context, {
      ...shadowOptions,
      dryRun: true,
      allowDirectFallback: false,
      logThinking: false,
      selectReviewRoute: async (input) => {
        if (shadowSourceFingerprint(input) !== source.fingerprint) throw new Error("Shadow source could not be verified.");
        sameSource = true;
        const evidence = buildReviewClassificationInput(input.changedPaths, input.diff);
        return { modelOptions: { model: baseOptions.model, llm: baseOptions.llm }, selection: { classification: { tier: job.phase === "shadow" ? "complex" : "simple",
          reason: "host_guard" }, strategyName: job.phase === "shadow" ? "complex-chain-reference" : "simple-chain-comparison",
          chain: source.chain, recovered: false,
          inlineAssessment: {
            validate: createRoutingAssessmentEvidence(input.diff, evidence ? classifierAssessmentEvidence(evidence.content) : new Set()),
            record: async (value) => { assessment = value; },
          } } };
      },
      beforeAgentCall: async current => {
        signal.throwIfAborted();
        await rateLimit(current);
        if (authorized && !await authorized()) {
          denied = "authorization_revoked";
          throw new Error("Shadow authorization changed.");
        }
        signal.throwIfAborted();
        denied = guard.admit(current);
        if (denied) throw new Error("Shadow request denied.");
      },
      onAgentCost: guard.settle,
    });
    if (!sameSource) return { assessment: unknown("unavailable_source"), costMicros: 0 };
    if (denied) return { assessment: unknown(denied), costMicros: guard.costMicros };
    const actual = modelIdentity.parse(result.model);
    return { assessment: { ...wrapped(modelMatches(actual) ? { state: "unknown", reason: "same_model" }
      : assessment ?? { state: "unknown", reason: "missing" }, actual), requestCount: result.requestCount,
      usage: result.llmResult.usage }, costMicros: guard.costMicros };
  } catch (error) {
    const reason = denied ?? (signal.reason?.name === "TimeoutError" || (error instanceof Error && error.name === "TimeoutError")
      ? "shadow_timeout" : signal.aborted ? "shadow_interrupted" : sameSource ? "shadow_failure" : "unavailable_source");
    return { assessment: { ...unknown(reason), requestCount: guard.count }, costMicros: guard.costMicros };
  }
}

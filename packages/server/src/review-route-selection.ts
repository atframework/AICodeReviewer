import { DEFAULT_REVIEW_ROUTING_SAMPLE_RATE, hashStructured, isPlainObject, tieredReviewStrategyName, type ReviewRoutingConfig } from "@aicr/core";
import { LlmBudgetExceededError, type LlmGatewayChatClient, type ModelSpec } from "@aicr/llm";
import type { createReviewRouteDecisionStore, createReviewRouteShadowStore, ReviewModelRequestJournal, ReviewRouteShadowPhase } from "@aicr/store";
import type { ParsedDiff } from "@aicr/vcs";

import type { ReviewRunMetrics } from "./review-orchestrator.js";
import { classifierAssessmentEvidence, createRoutingAssessmentEvidence, loadReviewRouteAssessmentInstruction, ROUTING_ASSESSMENT_VERSION,
  type RoutingAssessment } from "./review-route-assessment.js";
import { buildReviewClassificationInput, classifyReviewTask, type ReviewClassification } from "./review-task-classifier.js";
import type { ShadowSourceReceipt } from "./review-route-shadow-runtime.js";

export interface ReviewRouteInput {
  readonly runId: string;
  readonly workspaceId: string;
  readonly sourceIdentity: readonly (string | null | undefined)[];
  readonly changedPaths: readonly string[];
  readonly diff: ParsedDiff | undefined;
  readonly forceComplex: boolean;
  readonly persistDecision: boolean;
  readonly replayable?: boolean;
  readonly allowConfigurationChange?: boolean;
  readonly signal?: AbortSignal | undefined;
}

export function shadowSourceFingerprint(input: Pick<ReviewRouteInput, "sourceIdentity" | "changedPaths" | "diff">): string {
  return hashStructured([input.sourceIdentity.map(value => value ?? null), input.changedPaths, input.diff]);
}

export interface ReviewRouteSelection {
  readonly classification: ReviewClassification;
  readonly strategyName: string | null;
  readonly chain: string;
  readonly recovered: boolean;
  readonly promotion?: ReviewRoutePromotion;
  readonly inlineAssessment?: {
    readonly instruction?: string;
    readonly validate: (value: unknown) => RoutingAssessment;
    readonly record: (assessment: RoutingAssessment, model: { readonly providerId: string; readonly modelId: string }) => Promise<void>;
  };
  readonly promote?: (evidence: ReviewRoutePromotion) => Promise<string>;
  readonly scheduleShadow?: (receipt: ShadowSourceReceipt) => Promise<void>;
}

export interface ReviewRoutePromotion {
  readonly reason: "cross_file_context";
  readonly path: string;
  readonly startLine?: number;
  readonly endLine?: number;
  readonly settledUsage?: ReviewRunMetrics;
}

function validSettledUsage(value: unknown): boolean {
  if (value === undefined) return true;
  if (!isPlainObject(value)) return false;
  const metric = (entry: unknown) => entry === undefined || (typeof entry === "number" && Number.isFinite(entry) && entry >= 0);
  if (![value.estimatedCostUsd, value.requestCount, value.retryCount, value.fallbackCount].every(metric)) return false;
  if (value.usageSource !== undefined && (typeof value.usageSource !== "string" ||
    !["agent_stdout", "llm_gateway", "mixed"].includes(value.usageSource))) return false;
  return value.usage === undefined || (isPlainObject(value.usage) && Object.values(value.usage).every(metric));
}

function validPromotion(value: unknown): value is ReviewRoutePromotion {
  const validLine = (line: unknown) => line === undefined || (typeof line === "number" && Number.isSafeInteger(line) && line > 0);
  return isPlainObject(value) && value.reason === "cross_file_context" && typeof value.path === "string" &&
    value.path.length > 0 && Buffer.byteLength(value.path) <= 1_024 &&
    !/[\\:]/u.test(value.path) && !Array.from(value.path).some(character => character.charCodeAt(0) < 32) &&
    value.path.split("/").every(segment => segment !== "" && segment !== "." && segment !== "..") &&
    validLine(value.startLine) && validLine(value.endLine) && validSettledUsage(value.settledUsage);
}

interface StoredRoute {
  readonly version: 1;
  readonly strategyName?: string;
  readonly classifierPromptHash: string;
  readonly classification: ReviewClassification;
  readonly chain: string;
  readonly evaluation?: {
    readonly decisionId: string;
    readonly samplingVersion: 1;
    readonly stratum: {
      readonly workspaceId: string;
      readonly taskKind: "code_review";
      readonly policy: string;
      readonly initialTier: ReviewClassification["tier"];
    };
    readonly classifierTier: NonNullable<ReviewClassification["label"]>["tier"] | null;
    readonly eligible: boolean;
    readonly coverageGap?: "unsupported_replay";
    readonly primary: { readonly probability: number; readonly selected: boolean };
    readonly complexReplay?: { readonly probability: number; readonly selected: boolean };
  };
}

export function createReviewRouteSelector(options: {
  readonly routing: ReviewRoutingConfig;
  readonly defaultChain: string;
  readonly configurationIdentity: string;
  readonly store: ReturnType<typeof createReviewRouteDecisionStore>;
  readonly systemPrompt: string;
  readonly assessmentPrompt?: string;
  readonly classifier: { readonly llm: LlmGatewayChatClient; readonly model: ModelSpec };
  readonly budgetLimitUsd?: number | undefined;
  readonly shadow?: { readonly queue: ReturnType<typeof createReviewRouteShadowStore>; readonly notify: () => void };
  readonly classifierJournal?: (scope: { readonly workspaceId: string; readonly runId: string }) => ReviewModelRequestJournal;
}) {
  const { routing, defaultChain, configurationIdentity, store, systemPrompt, classifier, budgetLimitUsd } = options;
  const classifierChain = routing.classifier_model_chain;
  const simpleChain = routing.simple_model_chain;
  const complexChain = routing.complex_model_chain ?? defaultChain;
  if (!classifierChain || !simpleChain) throw new Error("Enabled review routing is missing a model chain.");
  const policy = hashStructured([1, configurationIdentity, classifierChain, simpleChain, complexChain]);
  const classifierPromptHash = hashStructured([systemPrompt]);
  const evaluation = routing.evaluation;
  const sampleRate = evaluation?.sample_rate ?? DEFAULT_REVIEW_ROUTING_SAMPLE_RATE;
  const strategyName = routing.strategy_name ?? tieredReviewStrategyName;
  const recordDecision = (key: { runId: string; workspaceId: string; identity: string }, classification: ReviewClassification, replayable = true): StoredRoute => {
    const chain = classification.tier === "simple" ? simpleChain : complexChain;
    const decision: StoredRoute = { version: 1, classifierPromptHash, chain, classification, strategyName };
    if (evaluation?.enabled === false) return decision;
    const decisionId = hashStructured([key.runId, key.workspaceId, key.identity]);
    const gap = !replayable && classification.tier === "simple";
    const eligible = !gap && classification.reason !== "budget_exceeded";
    const draw = (stage: "primary" | "complex_replay", probability: number) => ({
      probability,
      selected: eligible && (stage === "primary" || replayable) && Number.parseInt(hashStructured(["review-routing-draw", 1, decisionId, stage]).slice(0, 13), 16) / (2 ** 52) < probability,
    });
    const complex = classification.tier === "complex";
    return { ...decision, evaluation: { decisionId, samplingVersion: 1,
      stratum: { workspaceId: key.workspaceId, taskKind: "code_review", policy, initialTier: classification.tier },
      classifierTier: classification.label?.tier ?? null, eligible, ...(gap ? { coverageGap: "unsupported_replay" as const } : {}),
      primary: draw("primary", complex ? sampleRate : evaluation?.simple_shadow_rate ?? sampleRate),
      ...(complex ? { complexReplay: draw("complex_replay", evaluation?.complex_simple_replay_rate ?? 0) } : {}),
    } };
  };
  return async (input: ReviewRouteInput): Promise<ReviewRouteSelection | undefined> => {
    input.signal?.throwIfAborted();
    const evidence = buildReviewClassificationInput(input.changedPaths, input.diff);
    if (!evidence) return undefined;
    const runKey = { runId: input.runId, workspaceId: input.workspaceId,
      identity: hashStructured([policy, input.sourceIdentity, evidence.digest, input.forceComplex]) };
    const key = input.persistDecision && input.allowConfigurationChange
      ? await store.keyForConfiguration(runKey, hashStructured(["review-route", input.runId, configurationIdentity]))
      : runKey;
    const interrupted = recordDecision(runKey, { tier: "complex", reason: "interrupted" });
    const claim = input.persistDecision ? await store.claim(key, interrupted) : "claimed";
    if (claim === "busy") throw new Error("This review classification is already in progress.");
    let decision: StoredRoute;
    let promotion: ReviewRoutePromotion | undefined;
    if (claim === "claimed") {
      let classification: ReviewClassification;
      const journal = input.persistDecision ? options.classifierJournal?.(runKey) : undefined;
      let turn = 0;
      try {
        classification = await classifyReviewTask({ input: evidence, forceComplex: input.forceComplex, systemPrompt,
          model: classifier.model, client: classifier.llm, ...(input.signal ? { signal: input.signal } : {}),
          ...(journal ? { beginModelRequest: (model: ModelSpec) => journal.begin(++turn, "classifier", model) } : {}),
        });
      } catch (error) {
        if (!(error instanceof LlmBudgetExceededError)) throw error;
        classification = { tier: "complex", reason: "budget_exceeded" };
      }
      decision = recordDecision(runKey, classification, input.replayable);
      if (input.persistDecision) await store.settle(key, decision);
    } else {
      const row = claim.decision;
      if (!isPlainObject(row) || row.version !== 1 || typeof row.classifierPromptHash !== "string" || !isPlainObject(row.classification) ||
          (row.classification.tier !== "simple" && row.classification.tier !== "complex") ||
          row.chain !== (row.classification.tier === "simple" ? simpleChain : complexChain)) {
        throw new Error("Stored review route decision is invalid.");
      }
      decision = row as unknown as StoredRoute;
      if (claim.promotion !== undefined) {
        if (decision.classification.tier !== "simple" || !validPromotion(claim.promotion)) throw new Error("Stored review route promotion is invalid.");
        promotion = claim.promotion;
      }
    }
    input.signal?.throwIfAborted();
    if (decision.classification.reason === "budget_exceeded") {
      throw new LlmBudgetExceededError("review_classifier", budgetLimitUsd ?? 0, decision.classification.costUsd ?? 0);
    }
    const evaluation = decision.evaluation;
    const shadow = options.shadow;
    const phase: ReviewRouteShadowPhase | undefined = input.persistDecision && evaluation?.eligible
      ? decision.classification.tier === "simple" && evaluation.primary.selected ? "shadow"
        : decision.classification.tier === "complex" && evaluation.complexReplay?.selected ? "reverse_shadow" : undefined
      : undefined;
    const scheduleShadow: ReviewRouteSelection["scheduleShadow"] = shadow && evaluation && phase ? async ({ configSnapshotId, ...receipt }) => {
      const inserted = await shadow.queue.enqueue(key, evaluation.decisionId, phase, {
        configSnapshotId, source: { ...receipt, chain: phase === "shadow" ? complexChain : simpleChain },
      });
      if (inserted) shadow.notify();
    } : undefined;
    const inlineAssessment: ReviewRouteSelection["inlineAssessment"] = input.persistDecision && evaluation?.eligible &&
      evaluation.primary.selected && decision.classification.tier === "complex" ? {
        instruction: options.assessmentPrompt ?? await loadReviewRouteAssessmentInstruction(),
        validate: createRoutingAssessmentEvidence(input.diff, classifierAssessmentEvidence(evidence.content)),
        record: (assessment, model) => store.recordInlineAssessment(key, { assessment, source: "inline", model,
          decisionId: evaluation.decisionId, rubricVersion: ROUTING_ASSESSMENT_VERSION, observedAt: Date.now() }),
      } : undefined;
    return {
      classification: decision.classification,
      strategyName: decision.strategyName ?? null,
      ...(inlineAssessment ? { inlineAssessment } : {}),
      ...(scheduleShadow ? { scheduleShadow } : {}),
      chain: promotion ? complexChain : decision.chain,
      recovered: claim !== "claimed",
      ...(promotion ? { promotion } : {}),
      ...(decision.classification.tier === "simple" && !promotion ? {
        async promote(evidence: ReviewRoutePromotion) {
          input.signal?.throwIfAborted();
          if (!validPromotion(evidence)) throw new Error("Review route promotion evidence is invalid.");
          if (input.persistDecision && !await store.promote(key, evidence)) {
            throw new Error("Review route promotion was already recorded by another execution.");
          }
          input.signal?.throwIfAborted();
          return complexChain;
        },
      } : {}),
    };
  };
}

import { randomUUID } from "node:crypto";

import { createSdkError, digestStructured, ErrorCode, type Call } from "@aicr/plugin-sdk";
import type { KnowledgeRetrievalParameters, KnowledgeStrategySelection } from "@aicr/plugin-sdk/contracts/knowledge";
import type { StateMutation, StateStore } from "@aicr/plugin-sdk/contracts/storage";
import { computeDeterministicSlot, isSlotInPercentage } from "@aicr/plugin-sdk/skills";

const COLLECTION = "knowledge_retrieval_strategy";
const DECISIONS = "knowledge_retrieval_decisions";

export type { KnowledgeRetrievalParameters } from "@aicr/plugin-sdk/contracts/knowledge";

export interface KnowledgePolicyBounds {
  readonly allowedTargets: readonly ("query" | "ranking" | "fusion" | "packing")[];
  readonly topKRange: readonly [number, number];
  readonly rrfKRange: readonly [number, number];
  readonly canaryPercent: number;
}

export interface KnowledgeCanary {
  readonly id: string;
  readonly candidate: KnowledgeRetrievalParameters;
  readonly authorization: string;
  readonly expiresAt: number;
  readonly percent: number;
}

export interface KnowledgeRetrievalPolicy extends KnowledgeRetrievalParameters {
  readonly policyVersion: number;
  readonly authorization: string;
  readonly status: "active" | "canary" | "rolled_back";
  readonly updatedAt: number;
  readonly trial?: KnowledgeCanary;
}

export interface KnowledgeCanaryDecision {
  readonly trialId: string;
  readonly priorVersion: number;
  readonly policyVersion: number;
  readonly parameters: KnowledgeRetrievalParameters;
  readonly reason: "accepted" | "nonpositive_gain" | "severe_regression" | "authorization_changed" | "expired";
  readonly decidedAt: number;
}

function validCandidate(current: KnowledgeRetrievalParameters, candidate: KnowledgeRetrievalParameters, bounds: KnowledgePolicyBounds) {
  const inRange = (value: number, [lower, upper]: readonly [number, number]) =>
    Number.isSafeInteger(value) && value > 0 && value >= lower && value <= upper;
  const members = Object.keys(current.memberWeights);
  if (!inRange(candidate.topK, bounds.topKRange) || !inRange(candidate.rrfK, bounds.rrfKRange) ||
      Object.keys(candidate.memberWeights).length !== members.length ||
      members.some((id) => !Object.hasOwn(candidate.memberWeights, id) ||
        !Number.isFinite(candidate.memberWeights[id]) || candidate.memberWeights[id]! <= 0)) return false;
  if (candidate.packing !== undefined && candidate.packing !== "prefix" && candidate.packing !== "fit") return false;
  const packing = candidate.packing !== undefined && candidate.packing !== (current.packing ?? "prefix");
  const ranking = candidate.topK !== current.topK;
  const fusion = candidate.rrfK !== current.rrfK || members.some((id) => current.memberWeights[id] !== candidate.memberWeights[id]);
  return (ranking || fusion || packing) && (!ranking || bounds.allowedTargets.includes("ranking")) &&
    (!fusion || bounds.allowedTargets.includes("fusion")) && (!packing || bounds.allowedTargets.includes("packing"));
}

function policyParameters({ topK, rrfK, memberWeights, packing }: KnowledgeRetrievalParameters): KnowledgeRetrievalParameters {
  return { topK, rrfK, memberWeights, ...(packing ? { packing } : {}) };
}

export class KnowledgeStrategyOptimizer {
  constructor(private readonly store: StateStore, private readonly now: () => number = Date.now) {}

  async initializePolicy(scopeKey: string, initial: KnowledgeRetrievalParameters, authorization: string, call: Call): Promise<KnowledgeRetrievalPolicy> {
    const policy: KnowledgeRetrievalPolicy = { ...initial, authorization, policyVersion: 1, status: "active", updatedAt: this.now() };
    await this.save(scopeKey, null, policy, call);
    return policy;
  }

  async readPolicy(scopeKey: string, call: Call): Promise<KnowledgeRetrievalPolicy | undefined> {
    const row = await this.store.read<KnowledgeRetrievalPolicy>({ collection: COLLECTION, key: scopeKey }, call);
    return row?.value;
  }

  async listDecisions(scopeKey: string, call: Call): Promise<readonly KnowledgeCanaryDecision[]> {
    const page = await this.store.scan<KnowledgeCanaryDecision>({
      collection: DECISIONS, prefix: `${scopeKey}:`, limit: 100,
    }, call);
    return page.items.map(({ value }) => value).sort((a, b) => b.decidedAt - a.decidedAt);
  }

  /**
   * Generate bounded retrieval/fusion/packing candidates strictly inside authorized `bounds`.
   * NEVER modifies permissions, security policies, credentials, or budgets (T72-T75).
   */
  generateBoundedCandidates(
    current: KnowledgeRetrievalParameters,
    bounds: KnowledgePolicyBounds,
  ): readonly KnowledgeRetrievalParameters[] {
    const candidates: KnowledgeRetrievalParameters[] = [];
    const seen = new Set<string>([digestStructured(policyParameters(current))]);
    const pushIfValid = (cand: KnowledgeRetrievalParameters) => {
      const normalized = policyParameters(cand);
      const key = digestStructured(normalized);
      if (seen.has(key)) return;
      if (validCandidate(current, normalized, bounds)) {
        seen.add(key);
        candidates.push(normalized);
      }
    };
    if (bounds.allowedTargets.includes("packing")) {
      pushIfValid({ ...current, packing: current.packing === "fit" ? "prefix" : "fit" });
    }
    if (bounds.allowedTargets.includes("ranking")) {
      for (const delta of [8, -8, 16]) {
        pushIfValid({ ...current, topK: current.topK + delta });
      }
    }
    if (bounds.allowedTargets.includes("fusion")) {
      for (const delta of [-20, 20]) {
        pushIfValid({ ...current, rrfK: current.rrfK + delta });
      }
      const members = Object.keys(current.memberWeights);
      if (members.length > 1) {
        for (const member of members) {
          pushIfValid({
            ...current,
            memberWeights: { ...current.memberWeights, [member]: Number(((current.memberWeights[member] ?? 1) * 1.25).toFixed(3)) },
          });
        }
      }
    }
    return candidates;
  }

  async selectForReview(scope: string, authorization: string, runId: string, percent: number, call: Call): Promise<KnowledgeStrategySelection | undefined> {
    const record = await this.store.read<KnowledgeRetrievalPolicy>({ collection: COLLECTION, key: scope }, call);
    if (!record || record.value.authorization !== authorization) return undefined;
    const { trial, policyVersion } = record.value;
    const stable = policyParameters(record.value);
    if (!trial || this.now() >= trial.expiresAt || trial.authorization !== authorization) {
      return { scope, authorization, policyVersion, stable };
    }
    const slot = computeDeterministicSlot(JSON.stringify(["knowledge-canary", scope, trial.id, runId]));
    const assigned = isSlotInPercentage(slot, Math.min(percent, trial.percent));
    return { scope, authorization, policyVersion, stable, trial: { id: trial.id, assigned, candidate: trial.candidate } };
  }

  async parametersForReview(selection: KnowledgeStrategySelection, call: Call): Promise<KnowledgeRetrievalParameters> {
    if (!selection.trial?.assigned) return selection.stable;
    const record = await this.store.read<KnowledgeRetrievalPolicy>({ collection: COLLECTION, key: selection.scope }, call);
    if (!record || record.value.authorization !== selection.authorization) return selection.stable;
    const { policyVersion, trial } = record.value;
    if (trial?.id === selection.trial.id && trial.expiresAt > this.now()) return selection.trial.candidate;
    const current = policyParameters(record.value);
    // A promoted candidate can finish its pinned reviews. An expired or rejected one falls back.
    if (policyVersion <= selection.policyVersion || digestStructured(current) !== digestStructured(selection.trial.candidate)) return selection.stable;
    const decision = await this.store.read<KnowledgeCanaryDecision>({
      collection: DECISIONS, key: selection.scope + ":" + selection.trial.id,
    }, call);
    return decision?.value.reason === "accepted" ? selection.trial.candidate : selection.stable;
  }

  async startCanary(input: {
    readonly scopeKey: string;
    readonly expectedPolicyVersion: number;
    readonly bounds: KnowledgePolicyBounds;
    readonly candidate: KnowledgeRetrievalParameters;
    readonly authorization: string;
    readonly expiresAt: number;
    readonly shadowGain: number;
    readonly evidenceComplete: boolean;
    readonly metamorphicBlocked: boolean;
  }, call: Call): Promise<KnowledgeCanary | undefined> {
    const row = await this.read(input.scopeKey, call);
    const current = row.value;
    const now = this.now();
    if (current.trial || current.policyVersion !== input.expectedPolicyVersion || current.authorization !== input.authorization ||
        !input.evidenceComplete || input.metamorphicBlocked ||
        !Number.isFinite(input.shadowGain) || input.shadowGain <= 0 || input.bounds.canaryPercent === 0) return undefined;
    if (!input.authorization || !Number.isSafeInteger(input.expiresAt) || input.expiresAt <= now ||
        !Number.isFinite(input.bounds.canaryPercent) || input.bounds.canaryPercent <= 0 || input.bounds.canaryPercent > 100 ||
        !validCandidate(current, input.candidate, input.bounds)) {
      throw createSdkError(ErrorCode.InvalidContract, "errors.kb_strategy_out_of_authorized_bounds");
    }
    const candidate = current.packing && !input.candidate.packing
      ? { ...input.candidate, packing: current.packing } : input.candidate;
    const trial: KnowledgeCanary = {
      id: randomUUID(), candidate, authorization: input.authorization,
      expiresAt: input.expiresAt, percent: input.bounds.canaryPercent,
    };
    // Keep the stable parameters until the matching trial has passed its own evaluation.
    await this.save(input.scopeKey, row.version, { ...current, trial, status: "canary", updatedAt: now }, call);
    return trial;
  }

  async settleCanary(input: {
    readonly scopeKey: string;
    readonly trialId: string;
    readonly authorization: string;
    readonly metrics?: {
      readonly netGain: number;
      readonly severeRegression: boolean;
      readonly sufficientSamples: boolean;
      readonly completeUsage: boolean;
    };
  }, call: Call): Promise<"stale" | "waiting" | "promoted" | "rolled_back"> {
    const row = await this.read(input.scopeKey, call);
    const { trial, ...stable } = row.value;
    if (!trial || trial.id !== input.trialId) return "stale";
    const now = this.now();
    const metrics = input.metrics;
    let reason: KnowledgeCanaryDecision["reason"];
    if (trial.authorization !== input.authorization) reason = "authorization_changed";
    else if (now >= trial.expiresAt) reason = "expired";
    else if (metrics?.severeRegression) reason = "severe_regression";
    else if (!metrics?.sufficientSamples || !metrics.completeUsage || !Number.isFinite(metrics.netGain)) {
      return "waiting";
    } else reason = metrics.netGain > 0 ? "accepted" : "nonpositive_gain";
    const promote = reason === "accepted";
    const decision: KnowledgeCanaryDecision = {
      trialId: trial.id, priorVersion: stable.policyVersion, policyVersion: stable.policyVersion + 1,
      parameters: trial.candidate, reason, decidedAt: now,
    };
    await this.save(input.scopeKey, row.version, {
      ...stable, ...(promote ? trial.candidate : {}), status: promote ? "active" : "rolled_back",
      policyVersion: decision.policyVersion, updatedAt: now,
    }, call, { collection: DECISIONS, op: "put", key: input.scopeKey + ":" + trial.id, expectedVersion: null, value: decision });
    return promote ? "promoted" : "rolled_back";
  }

  private async read(scopeKey: string, call: Call) {
    const row = await this.store.read<KnowledgeRetrievalPolicy>({ collection: COLLECTION, key: scopeKey }, call);
    if (!row) throw createSdkError(ErrorCode.NotFound, "errors.kb_strategy_not_initialized");
    return row;
  }

  private async save(scopeKey: string, expectedVersion: number | null, policy: KnowledgeRetrievalPolicy, call: Call, decision?: StateMutation) {
    await this.store.commit({
      preconditions: [{ collection: COLLECTION, key: scopeKey, expectedVersion }],
      mutations: [{ collection: COLLECTION, op: "put", key: scopeKey, value: policy }, ...(decision ? [decision] : [])],
    }, call);
  }
}

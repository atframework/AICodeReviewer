import { digestStructured } from "@aicr/plugin-sdk";

import type { ReviewRunRecord } from "./review-pipeline.js";

export interface ReviewComparison {
  readonly formalRunId: string;
  readonly skillGroup: "routing" | "rules";
  readonly formalCommittedAt?: number;
  readonly sharedSkillSelection?: true;
  readonly knowledge?: ReviewKnowledgeComparison;
}

export interface WikiUpdateComparison {
  readonly mode: "before_wiki_update";
  readonly entryId: string;
  readonly head: number;
}

export type ReviewKnowledgeComparison = { readonly mode: "none" } |
  { readonly mode: "member" | "without_member" | "fusion"; readonly member: string } | WikiUpdateComparison;

export const wikiUpdateComparisonArtifact = (arm: WikiUpdateComparison) => `review.update_candidate.${digestStructured(arm)}`;
export const skillSelectionShadowArtifact = (nodeId: string) => `review.skill_shadow_selection.${digestStructured(nodeId)}`;

export interface SharedSkillSelection {
  readonly role: string;
  readonly fingerprint: string;
  readonly aliases: readonly string[];
  readonly scope: string;
}

/** Reuse the admitted versions and settings. Each comparison plans and runs a separate graph. */
export function createReviewComparison(formal: ReviewRunRecord, formalGroup: ReviewComparison["skillGroup"],
  startedAt: number, expiresBy: number, knowledge?: ReviewKnowledgeComparison, sharedSkillSelection = false): ReviewRunRecord {
  const { plan: _plan, report: _report, priorVerificationUsage: _usage, cancelReason: _cancel, errorCode: _error,
    toolHookGeneration: _hooks, ...pinned } = formal;
  const skillGroup = knowledge ? formalGroup : formalGroup === "rules" ? "routing" : "rules";
  return {
    ...pinned,
    runId: `comparison-${digestStructured([formal.runId, skillGroup, knowledge ?? null]).slice(0, 32)}`,
    comparison: { formalRunId: formal.runId, skillGroup, formalCommittedAt: formal.report?.committedAt ?? startedAt,
      ...(knowledge ? { knowledge } : {}), ...(sharedSkillSelection ? { sharedSkillSelection: true } : {}) },
    status: "queued",
    outputTargets: [],
    skillRoutingConfig: { ...formal.skillRoutingConfig, model_routing_percent: skillGroup === "routing" ? 100 : 0,
      shadow_selection_percent: 0, full_paired_percent: 0, agreed_audit_percent: 0 },
    createdAt: startedAt,
    updatedAt: startedAt,
    deadlineAt: Math.min(expiresBy, startedAt + formal.guardConfig.total_timeout_ms),
  };
}

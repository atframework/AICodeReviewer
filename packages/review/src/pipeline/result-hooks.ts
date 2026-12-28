import {
  createSdkError, ErrorCode, toFailure, type Call, type GenerationId, type Outcome, type WorkspaceId,
} from "@aicr/plugin-sdk";
import type { PresentationLimits } from "@aicr/plugin-sdk/contracts/output";
import type { StateCommit, StateStore } from "@aicr/plugin-sdk/contracts/storage";

import { reportFindingId } from "./review-finding-join.js";
import type { ReviewReportRecord } from "./review-pipeline.js";

export const RESULT_OPERATIONS = ["result.validate", "result.commit"] as const;
export const DELIVERY_OPERATIONS = ["delivery.prepare", "delivery.send", "delivery.reconcile"] as const;
export type ReviewOperation = typeof RESULT_OPERATIONS[number] | typeof DELIVERY_OPERATIONS[number];

export interface ReviewHookSnapshot {
  readonly generation: GenerationId;
  readonly revision: string;
}

export type ReviewHookInput = {
  readonly runId: string;
  readonly reportId: string;
  readonly resultVersion: string;
  readonly findingCount: number;
  readonly coverageGapCount: number;
  readonly channel?: string;
  readonly part?: "upload" | "image";
  readonly followsUpload?: boolean;
  readonly preparedForUpload?: boolean;
  readonly destination?: string;
  readonly intentRef?: string;
  readonly targetCount?: number;
} & Partial<PresentationLimits>;

export type ReviewHookResult = Readonly<Record<string, string | number | boolean>>;

export interface ReviewOperationRequest {
  readonly operation: ReviewOperation;
  readonly input: ReviewHookInput;
  readonly snapshot?: ReviewHookSnapshot;
  readonly call: Call;
  /** Only the host sees the actual business data and constructs the transaction. */
  execute(input: ReviewHookInput, call: Call): Promise<ReviewHookResult>;
  transaction?(outcome: Outcome<ReviewHookResult>, executed: boolean): StateCommit | undefined;
}

export interface ReviewOperationHooks {
  /** Retain the admitted result policy across model execution and both result gates. */
  pinResult?(snapshot: ReviewHookSnapshot, call: Call): { snapshot: ReviewHookSnapshot; release(): Promise<void> };
  commitAdmission?(runId: string, change: StateCommit, call: Call): Promise<void>;
  observe?(request: Pick<ReviewOperationRequest, "operation" | "input"> &
    { outcome: Outcome<ReviewHookResult>; executed: boolean }, call: Call): void;
  snapshot(workspace: WorkspaceId, operations: readonly ReviewOperation[], generation?: GenerationId): ReviewHookSnapshot | undefined;
  run(request: ReviewOperationRequest, snapshot: ReviewHookSnapshot): Promise<Outcome<ReviewHookResult>>;
  recover(runId: string, destination: string | undefined, call: Call): Promise<void>;
}

export async function performReviewOperation(
  store: StateStore, hooks: ReviewOperationHooks | undefined, request: ReviewOperationRequest,
): Promise<Outcome<ReviewHookResult>> {
  if (request.snapshot) {
    if (!hooks) throw createSdkError(ErrorCode.Denied, "errors.review_hook_generation_unavailable");
    return hooks.run(request, request.snapshot);
  }
  // A task admitted without subscriptions stays that way across reloads.
  const observe = (outcome: Outcome<ReviewHookResult>) => {
    try {
      hooks?.observe?.({ operation: request.operation, input: request.input, outcome, executed: true }, request.call);
    } catch {
      // A candidate never changes a production decision.
    }
  };
  let value: ReviewHookResult;
  try {
    value = await request.execute(request.input, request.call);
  } catch (error) {
    const outcome = { state: "failed", error: toFailure(error) } as const;
    const failure = request.transaction?.(outcome, true);
    observe(outcome);
    if (!failure) throw error;
    await store.commit(failure, request.call);
    return outcome;
  }
  const outcome = { state: "ok", value } as const;
  const success = request.transaction?.(outcome, true);
  if (success) await store.commit(success, request.call);
  observe(outcome);
  return outcome;
}

export function reportMetadata(report: ReviewReportRecord) {
  return {
    runId: report.runId, reportId: report.reportId, resultVersion: "1",
    findingCount: report.findings.length, coverageGapCount: report.coverageGaps?.length ?? 0,
  };
}

export function validateReport(report: ReviewReportRecord, runId: string, revision: string) {
  const ids = new Set<string>();
  if (report.runId !== runId || report.reportId !== "rpt-" + runId || report.revision !== revision ||
      typeof report.summary !== "string" || (report.findingIds && report.findingIds.length !== report.findings.length) ||
      [report.totalInputTokens, report.totalOutputTokens, report.totalCostMicros].some((n) => !Number.isFinite(n) || n < 0)) {
    throw createSdkError(ErrorCode.InvalidContract, "errors.review_report_invalid");
  }
  for (const [index, finding] of report.findings.entries()) {
    const id = reportFindingId(report, index);
    if (!id || ids.has(id) || !finding.file || !Number.isSafeInteger(finding.line) || finding.line < 1 ||
        !finding.title || !finding.description || !["critical", "high", "medium", "low"].includes(finding.severity) ||
        (finding.cause && (!finding.cause.file || !Number.isSafeInteger(finding.cause.line) ||
          finding.cause.line < 1 || !finding.cause.mechanism))) {
      throw createSdkError(ErrorCode.InvalidContract, "errors.review_finding_invalid");
    }
    ids.add(id);
  }
}

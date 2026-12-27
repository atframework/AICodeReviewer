import { ErrorCode, SdkError } from "@aicr/plugin-sdk";
import type { ReviewPlan } from "@aicr/plugin-sdk/contracts/routing";
import type { ReviewNodeResult } from "@aicr/runtime";

import { findingKey, stagedFindingKey } from "./review-finding-join.js";
import type { ReviewFindingRecord } from "./review-pipeline.js";

export interface ReviewVerificationCounts {
  readonly candidates: number;
  readonly confirmed: number;
  readonly missingReads: number;
  readonly unconfirmed: number;
}

export function verifyCandidates(
  candidates: readonly ReviewFindingRecord[],
  staged: readonly ReviewFindingRecord[],
  hasRead: (file: string, line: number) => boolean,
) {
  const submitted = new Set<string>();
  const addedCauses = new Map<string, ReviewFindingRecord["cause"]>();
  for (const finding of staged) {
    const id = stagedFindingKey(finding);
    if (submitted.has(id)) continue;
    submitted.add(id);
    if (finding.cause) {
      const key = findingKey(finding);
      // Two different additions cannot identify a single confirmation.
      addedCauses.set(key, addedCauses.has(key) ? undefined : finding.cause);
    }
  }
  const counts = new Map<string, number>();
  const symptoms = candidates.map(findingKey);
  for (const key of symptoms) counts.set(key, (counts.get(key) ?? 0) + 1);
  let missingReads = 0;
  let unconfirmed = 0;
  const findings = candidates.filter((finding, index) => {
    if (!hasRead(finding.file, finding.line) || (finding.cause && !hasRead(finding.cause.file, finding.cause.line))) {
      missingReads++;
      return false;
    }
    // The verifier only submits confirmations. A missing match does not prove
    // that a candidate was refuted, even when every cited line was read.
    // Older verifiers may omit cause. A location and title alone can identify
    // a claim only when no other candidate shares that symptom.
    const key = symptoms[index]!;
    if (finding.cause && submitted.has(stagedFindingKey(finding))) return true;
    // A verifier can supply an extra anchor for a unique symptom. Require
    // evidence for it, but publish only the original candidate.
    if (counts.get(key) === 1) {
      if (submitted.has(key)) return true;
      const added = !finding.cause && addedCauses.get(key);
      if (added) {
        if (hasRead(added.file, added.line)) return true;
        missingReads++;
        return false;
      }
    }
    unconfirmed++;
    return false;
  });
  return { findings, verification: { candidates: candidates.length, confirmed: findings.length, missingReads, unconfirmed } };
}

// Only publish known classifications. SDK keys, exception text and upstream
// responses may contain private data, including in results saved by older runs.
const reasons = {
  "errors.specialist_failed": ["专项执行失败", "Specialist check failed"],
  "errors.specialist_blocked": ["前置检查未完成", "A prerequisite did not complete"],
  "errors.specialist_timeout": ["专项执行超时", "Specialist check timed out"],
  "errors.specialist_interrupted": ["专项执行中断", "Specialist check was interrupted"],
  "errors.specialist_evidence_incomplete": ["专项仅检查了部分变更证据", "The available change evidence was incomplete"],
  "errors.required_specialist_incomplete": ["必需专项未完成取证或未返回有效结果", "Required evidence or a valid result was missing"],
  "errors.specialist_diff_missing": ["未取得变更内容", "The change diff was unavailable"],
  "errors.specialist_invalid_response": ["专项返回的结果格式或引用无效", "The specialist response or its references were invalid"],
  "errors.specialist_output_incomplete": ["专项输出未完成", "The specialist output was incomplete"],
  "errors.specialist_context_limit": ["变更证据超出上下文上限", "Change evidence exceeded the context limit"],
  "errors.specialist_model_limit": ["已达到专项模型请求上限", "The specialist model request limit was reached"],
  "errors.model_request_timeout": ["模型请求超时", "The model request timed out"],
  "errors.model_output_budget": ["模型输出预算不足", "Insufficient model output budget"],
  "errors.model_context_exhausted": ["可用上下文不足", "Insufficient context space"],
  "errors.model_input_exhausted": ["输入超过模型上限", "The model input limit was exceeded"],
  "errors.review_model_retry_unavailable": ["当前无法继续重试模型请求", "No further model retry was available"],
  "errors.review_model_decision_failed": ["模型请求失败", "The model request failed"],
  "errors.review_no_progress": ["连续多轮没有新进展，已停止执行", "The check stopped after repeated turns without progress"],
  "errors.review_primary_output_incomplete": ["主审未返回有效结果或明确的跳过原因", "The primary reviewer returned no result or explicit skip reason"],
  "errors.review_finalize_tool_denied": ["收尾阶段仍请求调用工具", "A tool was requested during the tool-free final turn"],
  "errors.loop_guard_limit": ["已达到执行保护上限", "An execution limit was reached"],
  "errors.pi_context_limit_exceeded": ["会话超出上下文上限", "The session exceeded its context limit"],
  "errors.pi_incomplete_response": ["模型回复不完整", "The model response was incomplete"],
  "errors.pi_session_model_limit": ["已达到会话请求上限", "The session request limit was reached"],
  "errors.review_replan_limit": ["已达到追加核查上限", "The follow-up check limit was reached"],
  "errors.review_verification_partial": ["部分候选问题未获确认，未列入发现", "Unconfirmed candidates were excluded from findings"],
} as const;
type Reason = keyof typeof reasons;
const known = (reason: string): reason is Reason => Object.hasOwn(reasons, reason);

export function specialistFailure(error: unknown, signal: AbortSignal): Reason {
  if (signal.aborted && signal.reason?.name === "TimeoutError") return "errors.specialist_timeout";
  if (error instanceof SdkError) {
    if (error.messageKey === "errors.review_model_decision_failed" && error.code === ErrorCode.Timeout) return "errors.model_request_timeout";
    if (known(error.messageKey)) return error.messageKey;
    if (error.code === ErrorCode.Timeout) return "errors.specialist_timeout";
    if (error.code === ErrorCode.Cancelled) return "errors.specialist_interrupted";
  }
  if (error instanceof Error && error.name === "TimeoutError") return "errors.specialist_timeout";
  if (error instanceof Error && error.name === "AbortError") return "errors.specialist_interrupted";
  return "errors.specialist_failed";
}

export interface ReviewCoverageGap {
  readonly nodeId: string;
  readonly reasonCode: Reason;
  readonly required?: true;
  readonly verification?: ReviewVerificationCounts;
}

export function describeCoverage(
  nodeIds: readonly string[],
  plan: ReviewPlan,
  results: ReadonlyMap<string, ReviewNodeResult<{ readonly verification?: ReviewVerificationCounts }>>,
): ReviewCoverageGap[] {
  return nodeIds.map((nodeId): ReviewCoverageGap => {
    if (nodeId === "replan_limit") return { nodeId, reasonCode: "errors.review_replan_limit" };
    const result = results.get(nodeId);
    if (nodeId === "verify" && result?.state === "succeeded") {
      const { verification } = result.value;
      return { nodeId, reasonCode: "errors.review_verification_partial", ...(verification ? { verification } : {}) };
    }
    const required = plan.nodes.some((node) => node.nodeId === nodeId && node.mode === "required");
    const reasonCode = result?.state === "blocked" ? "errors.specialist_blocked"
      : result?.state === "succeeded" ? "errors.specialist_evidence_incomplete"
      : result && known(result.reason) ? result.reason : "errors.specialist_failed";
    return { nodeId, reasonCode, ...(required ? { required: true } : {}) };
  });
}

export function coverageNotice(gaps: readonly ReviewCoverageGap[], locale: "zh-CN" | "en" = "en"): string {
  const zh = locale === "zh-CN";
  const lines = gaps.map(({ nodeId, reasonCode, verification, required }) => {
    const details: string[] = [];
    if (verification) {
      const { missingReads, unconfirmed } = verification;
      if (missingReads) details.push(zh ? `${missingReads} 项缺少引用行或根因行的读取记录`
        : `${missingReads} lacked a recorded read of a cited or root-cause line`);
      if (unconfirmed) details.push(zh ? `${unconfirmed} 项已读相关行但未获确认`
        : `${unconfirmed} had all cited lines read but no matching confirmation`);
    }
    const reason = reasons[known(reasonCode) ? reasonCode : "errors.specialist_failed"][zh ? 0 : 1];
    const label = required ? (zh ? "（必需）" : " (required)") : "";
    const detail = details.length ? (zh ? "。" : ". ") + details.join(zh ? "，" : ", ") : "";
    return `- ${nodeId}${label} — ${reason}${detail}${zh ? "。" : "."}`;
  });
  return [zh ? "评审覆盖不完整。" : "Review coverage is incomplete.", ...lines].join("\n");
}

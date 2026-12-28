import type { AdminIssueAssessment, AdminIssueCard } from "@aicr/plugin-sdk/browser";
import type { PluginPlatformConfig } from "@aicr/runtime";

export type DiagnosisPolicy = PluginPlatformConfig["plugin_platform"]["host"]["issue_diagnosis"];
export const DIAGNOSIS_INTERVAL = 5 * 60_000;
export const VERIFY_QUIET_PERIOD = 30 * 60_000;

export function operatorGuidance(card: AdminIssueCard) {
  // Do not apply instructions for an older incident to a recurrence.
  const latest = card.history.findLast(entry => entry.action === "reopen" || entry.guidance || entry.action === "task");
  return latest?.action === "task" ? "code_fix" : latest?.guidance;
}

export function diagnosisHold(card: AdminIssueCard) {
  const reason = card.analysis?.reason;
  return reason === "interrupted" || reason === "cost_unconfirmed" ? reason : card.diagnosisHold;
}

export function manualReview(card: AdminIssueCard) {
  const guidance = operatorGuidance(card);
  if (guidance && guidance !== "verify_recovery") return true;
  const last = card.history.findLast(item => item.action === "reopen" || item.action === "observe");
  return last?.action === "reopen" && last.actor !== "system";
}

function origin(card: AdminIssueCard) {
  if (card.category === "delivery" || card.stage === "review.deliver") return "delivery";
  if (card.category === "tool") return "tools";
  if (card.stage.includes("knowledge")) return "knowledge";
  if (/evaluat|comparison|feedback|classification/u.test(card.stage)) return "evaluation";
  return "review";
}

/** A fix task shares the parent incident's identity, evidence, version guard and audit trail.
 * Never create a second ticket for another occurrence or act on free-form model text. */
export function needsFix(card: AdminIssueCard) {
  return card.category === "loop_guard" || card.category === "agent" &&
    ["errors.review_graph_incomplete", "errors.pi_context_limit_exceeded"].includes(card.reasonCode);
}

// Execution and delivery workers can acknowledge a job without completing a
// review or confirming delivery. Their own receipts remain authoritative.
export function queueReceiptEligible(card: AdminIssueCard) {
  return card.category === "queue" && card.stage !== "review.deliver" && !card.stage.startsWith("review.execute") &&
    card.reasonCode !== "errors.model_cost_unconfirmed";
}

export function assessIssue(card: AdminIssueCard, policy: DiagnosisPolicy): AdminIssueAssessment {
  const { category, status, analysis } = card;
  const closed = status !== "open" && status !== "observing";
  const source = origin(card);
  const severity = category === "agent" || category === "interruption" || category === "loop_guard" || diagnosisHold(card) ||
    source === "delivery" || analysis?.pendingCost || card.reasonCode === "errors.model_cost_unconfirmed" ?
    "high" : status === "observing" || source === "knowledge" ? "low" : "medium";
  const createdAt = card.history.find(entry => entry.action === "task" || entry.guidance === "code_fix")?.at ??
    (needsFix(card) ? card.firstAt : undefined);
  const task: AdminIssueAssessment["task"] = createdAt === undefined ? undefined : {
    // The suffix identifies a reason and stage. Keep the workspace prefix too.
    id: "fix-" + card.cardId.slice(0, 12) + "-" + card.cardId.slice(-16), createdAt,
    state: status === "resolved" ? "resolved" : closed ? "closed" : "pending",
  };
  const repairEnabled = !!policy?.enabled && !task && !diagnosisHold(card) &&
    (category === "model" && !!policy.auto_repair?.includes("model_receipts") ||
    queueReceiptEligible(card) && !!policy.auto_repair?.includes("queue_receipts") ||
    category === "delivery" && card.reasonCode === "unknown" && !!policy.auto_repair?.includes("delivery_receipts"));
  const base: Pick<AdminIssueAssessment, "source" | "severity" | "repairEnabled" | "task"> = {
    source, severity, repairEnabled, ...(task && { task }),
  };
  if (closed) return { ...base, next: "complete" };
  if (!policy?.enabled) return { ...base, next: "disabled" };
  if (card.check) return { ...base, next: "verify", nextAt: card.history.at(-1)?.at ?? card.lastAt };
  if (diagnosisHold(card) || card.reasonCode === "errors.model_cost_unconfirmed" || analysis?.pendingCost) {
    return { ...base, next: "audit" };
  }
  if (task) return { ...base, next: "task" };
  if (manualReview(card)) return { ...base, next: "review" };
  const disposition = card.history.findLast(item => ["reopen", "observe", "repair"].includes(item.action));
  if (status === "observing" && (!repairEnabled || disposition?.action === "observe")) return { ...base, next: "watch" };
  if (analysis?.outcome === "deferred") return { ...base, next: "retry", nextAt: analysis.at + DIAGNOSIS_INTERVAL };
  if (repairEnabled && analysis) {
    return { ...base, next: "verify", nextAt: Math.max(card.lastAt + VERIFY_QUIET_PERIOD, (analysis?.at ?? 0) + DIAGNOSIS_INTERVAL) };
  }
  if (!analysis) return { ...base, next: "diagnose", nextAt: card.lastAt + DIAGNOSIS_INTERVAL };
  return { ...base, next: "review" };
}

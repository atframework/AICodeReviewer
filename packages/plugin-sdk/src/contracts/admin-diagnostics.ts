import { z } from "zod";

export const issueDiagnosisSchema = z.strictObject({ items: z.array(z.strictObject({
  index: z.number().int().nonnegative(), outcome: z.enum(["monitor", "investigate", "uncertain"]),
  confidence: z.number().min(0).max(1), note: z.string().trim().min(1).max(1024),
  nextStep: z.string().trim().min(1).max(1024),
})) });

export type AdminIssueCategory = "agent" | "model" | "tool" | "delivery" | "loop_guard" | "interruption" | "queue";
export type AdminIssueStatus = "open" | "observing" | "resolved" | "withdrawn" | "closed";
export type AdminAuditType = "auth" | "timeline" | "config" | "improvement" | "feedback" | "knowledge";

export interface AdminIssueSignal {
  readonly workspaceUid: string;
  readonly eventId: string;
  readonly category: AdminIssueCategory;
  readonly stage: string;
  readonly reasonCode: string;
  readonly runId?: string;
  readonly jobId?: string;
  readonly model?: string;
  readonly at?: number;
  readonly buildVersion?: string;
}

export interface AdminIssueDisposition {
  readonly action: "resolve" | "withdraw" | "close" | "reopen" | "reply" | "observe" | "task" | "recheck" | "repair" | "recover";
  /** Only this enum, never operator prose, may enter the classifier. */
  readonly guidance?: "code_fix" | "verify_recovery" | "check_receipt" | "retry_later" | "no_action";
  readonly actor: string;
  readonly at: number;
  readonly note?: string;
  readonly verification?: string;
  readonly verifiedVersion?: string;
}

export interface AdminIssueAnalysis {
  readonly source: "evidence" | "model" | "system";
  readonly outcome: "recovered" | "monitor" | "investigate" | "deferred" | "unavailable" | "uncertain";
  readonly at: number;
  /** Recovered requests and unconfirmed costs can overlap. */
  readonly recovered: number;
  readonly pendingCost: number;
  readonly missing?: number;
  readonly unverified?: number;
  readonly note?: string;
  readonly nextStep?: string;
  readonly reason?: string;
  readonly confidence?: number;
}

export interface AdminIssueAssessment {
  readonly source: "review" | "knowledge" | "evaluation" | "delivery" | "tools";
  readonly severity: "high" | "medium" | "low";
  readonly next: "disabled" | "review" | "verify" | "audit" | "watch" | "task" | "complete" | "diagnose" | "retry";
  readonly nextAt?: number;
  readonly repairEnabled: boolean;
  readonly task?: { readonly id: string; readonly createdAt: number; readonly state: "pending" | "resolved" | "closed" };
}

export interface AdminIssueSummary {
  total: number;
  open: number;
  oldestOpenAt?: number;
  autoRecovered: number;
  recurred: number;
  failures: Record<string, number>;
}

export interface AdminIssueCard {
  readonly cardId: string;
  readonly workspaceUid: string;
  readonly category: AdminIssueCategory;
  readonly reasonCode: string;
  readonly stage: string;
  readonly count: number;
  readonly models: readonly string[];
  readonly runIds: readonly string[];
  readonly jobIds?: readonly string[];
  readonly firstAt: number;
  readonly lastAt: number;
  readonly buildVersion: string;
  readonly status: AdminIssueStatus;
  readonly analysis?: AdminIssueAnalysis;
  /** A new occurrence cannot settle a potentially billed diagnosis of an older one. */
  readonly diagnosisHold?: "cost_unconfirmed" | "interrupted";
  readonly check?: "recheck" | "repair";
  readonly assessment?: AdminIssueAssessment;
  readonly version: number;
  readonly verifiedVersion?: string;
  readonly history: readonly AdminIssueDisposition[];
}

export interface AdminIssueLookup {
  readonly cardId: string;
  readonly authorizedWorkspaces: readonly string[];
}

export interface AdminIssueUpdate extends AdminIssueLookup {
  readonly actor: string;
  readonly action: Exclude<AdminIssueDisposition["action"], "recover">;
  readonly guidance?: unknown;
  readonly version: unknown;
  readonly note?: unknown;
  readonly verification?: unknown;
  readonly verifiedVersion?: unknown;
}

export interface AdminAuditInput {
  readonly workspaceUid: string;
  readonly type: AdminAuditType;
  readonly actor: string;
  readonly action: string;
  readonly target?: string;
  readonly eventId?: string;
  readonly at?: number;
}

export interface AdminAuditEntry extends AdminAuditInput {
  readonly eventId: string;
  readonly at: number;
}

export interface AdminDiagnosticsQuery {
  readonly authorizedWorkspaces: readonly string[];
  readonly workspace?: string;
  readonly category?: string;
  readonly source?: string;
  readonly severity?: string;
  readonly status?: string;
  readonly type?: string;
  readonly query?: string;
  readonly since?: number;
  readonly from?: number;
  readonly to?: number;
  readonly cursor?: string;
  readonly limit?: number;
}

export interface AdminDiagnosticsPage<T> {
  readonly items: readonly T[];
  readonly total: number;
  readonly next?: string;
  readonly summary?: AdminIssueSummary;
}

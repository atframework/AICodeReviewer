import { z } from "zod";

export const issueDiagnosisSchema = z.strictObject({ items: z.array(z.strictObject({
  index: z.number().int().nonnegative(), outcome: z.enum(["monitor", "investigate", "uncertain"]),
  confidence: z.number().min(0).max(1), note: z.string().trim().min(1).max(1024),
  nextStep: z.string().trim().min(1).max(1024),
})) });

export type AdminIssueCategory = "agent" | "model" | "tool" | "delivery" | "loop_guard" | "interruption";
export type AdminIssueStatus = "open" | "observing" | "resolved" | "withdrawn" | "closed";
export type AdminAuditType = "auth" | "timeline" | "config" | "improvement" | "feedback" | "knowledge";

export interface AdminIssueSignal {
  readonly workspaceUid: string;
  readonly eventId: string;
  readonly category: AdminIssueCategory;
  readonly stage: string;
  readonly reasonCode: string;
  readonly runId?: string;
  readonly model?: string;
  readonly at?: number;
  readonly buildVersion?: string;
}

export interface AdminIssueDisposition {
  readonly action: "resolve" | "withdraw" | "close" | "reopen";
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
  readonly note?: string;
  readonly nextStep?: string;
  readonly reason?: string;
  readonly confidence?: number;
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
  readonly firstAt: number;
  readonly lastAt: number;
  readonly buildVersion: string;
  readonly status: AdminIssueStatus;
  readonly analysis?: AdminIssueAnalysis;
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
  readonly action: "resolve" | "withdraw" | "close";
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
}

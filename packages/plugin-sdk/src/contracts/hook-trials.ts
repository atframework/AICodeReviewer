import { z } from "zod";

import type { PresentationLimits } from "./output.js";

const operation = z.enum(["result.validate", "result.commit", "delivery.prepare", "delivery.send", "delivery.reconcile"]);
const name = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/u);
const names = z.array(name).max(32).refine((a) => new Set(a).size === a.length);
const bound = z.number().int().positive().safe();
const limits = z.strictObject({
  maxMessages: bound.optional(), maxBodyBytes: bound.optional(),
  maxImageBytes: z.number().int().nonnegative().safe().optional(),
  formats: z.array(z.enum(["mermaid", "ascii", "png"])).max(3)
    .refine((a) => new Set(a).size === a.length).optional(),
}).refine((value) => Object.keys(value).length > 0);

/** A complete candidate before chain, limited to pure tests on counts and presentation bounds. */
const rule = z.strictObject({
  instanceId: name, operation, action: z.enum(["pass", "deny", "patch"]), limits: limits.optional(),
  minFindings: z.number().int().nonnegative().optional(), minCoverageGaps: z.number().int().nonnegative().optional(),
  order: z.number().int().optional(), before: names.optional(), after: names.optional(),
  required: z.boolean().optional(), composable: z.boolean().optional(), timeoutMs: bound.max(100).optional(),
}).refine((r) => r.action === "patch" ? r.operation === "delivery.prepare" && !!r.limits : !r.limits);

export const hookTrialConfigSchema = z.strictObject({
  candidateVersion: name,
  operations: z.array(operation).min(1).max(5).refine((a) => new Set(a).size === a.length),
  channels: names, sampleRate: z.number().positive().max(1), maxReviews: bound.max(1000),
  deadlineAt: bound, rules: z.array(rule).max(32),
}).refine((config) => config.rules.every((r) => config.operations.includes(r.operation)) &&
  new Set(config.rules.map((r) => r.operation + ":" + r.instanceId)).size === config.rules.length);

export type HookTrialOperation = z.infer<typeof operation>;
export type HookTrialRule = z.infer<typeof rule>;
export type HookTrialConfig = z.infer<typeof hookTrialConfigSchema>;

export type HookTrialEndReason = "completed" | "stopped" | "expired" | "revoked" | "version_changed";
export type HookTrialGap = "unsupported" | "queue_full" | "timeout" | "failed" | "interrupted" | "unpredictable";

export interface HookTrialBatch extends Omit<HookTrialConfig, "rules"> {
  readonly workspaceUid: string;
  readonly batchId: string;
  readonly candidateDigest: string;
  readonly revision: string;
  readonly startedBy: string;
  readonly startedAt: number;
  readonly endedAt?: number;
  readonly endedBy?: string;
  readonly endReason?: HookTrialEndReason;
  readonly eligible: number;
  readonly sampled: number;
  readonly skipped: number;
}

export interface HookTrialCounts {
  readonly comparable: number;
  readonly incomparable: number;
  readonly formalAllowed: number;
  readonly formalDenied: number;
  readonly candidateAllowed: number;
  readonly candidateDenied: number;
  readonly addedDenials: number;
  readonly liftedDenials: number;
  readonly addedDenialRate: number | null;
  readonly liftedDenialRate: number | null;
  readonly affectedOperations: number;
  readonly affectedReviews: number;
  readonly limitChanges: number;
  readonly disabledImages: number;
  readonly disabledDiagrams: number;
  readonly changedFormats: number;
  readonly changedMessages: number;
  readonly changedBodyBytes: number;
  readonly changedImageBytes: number;
  readonly gaps: Readonly<Record<HookTrialGap, number>>;
}

export interface HookTrialReport extends HookTrialBatch {
  readonly schemaVersion: 1;
  readonly final: boolean;
  readonly completed: number;
  readonly partial: number;
  readonly uncompared: number;
  readonly totals: HookTrialCounts;
  readonly rows: readonly (HookTrialCounts & { readonly operation: HookTrialOperation; readonly channel: string | null })[];
}

export interface HookTrialDetail {
  readonly runId: string;
  readonly part?: "upload" | "image";
  readonly operationId: string;
  readonly attemptId?: string;
  readonly operation: HookTrialOperation;
  readonly channel: string | null;
  readonly formal: "allow" | "deny" | null;
  readonly candidate: "allow" | "deny" | null;
  readonly decision: "same" | "added_denial" | "lifted_denial" | "limits_changed" | "incomparable";
  readonly gap?: HookTrialGap;
  readonly firstDifference?: string;
  readonly formalLimits?: Partial<PresentationLimits>;
  readonly candidateLimits?: Partial<PresentationLimits>;
}

export interface HookTrialView {
  readonly active?: HookTrialBatch;
  readonly report?: HookTrialReport;
  readonly details: readonly HookTrialDetail[];
  readonly history: readonly HookTrialBatch[];
}

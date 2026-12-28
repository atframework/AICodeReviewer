import { z } from "zod";

import { errorCodeSchema } from "../errors/index.js";
import { mergeLayeredFields, type Call, type LayeredConfigResolution, type Receipt } from "../schemas/index.js";

// ---------------------------------------------------------------------------
// Execution Details Retention Config (default 7 days from analysisFinishedAt)
// ---------------------------------------------------------------------------

export const reviewDetailsRetentionConfigSchema = z.object({
  retention_days: z.number().int().positive().max(365).default(7),
}).strict();

export type ReviewDetailsRetentionConfig = z.infer<typeof reviewDetailsRetentionConfigSchema>;

export function mergeReviewDetailsRetentionConfig(layers: {
  readonly deployment?: Partial<ReviewDetailsRetentionConfig>;
  readonly workspaceDefaults?: Partial<ReviewDetailsRetentionConfig>;
  readonly workspaceInstance?: Partial<ReviewDetailsRetentionConfig>;
}): LayeredConfigResolution<ReviewDetailsRetentionConfig> {
  const merged = mergeLayeredFields(reviewDetailsRetentionConfigSchema.parse({}), layers);
  return {
    effective: reviewDetailsRetentionConfigSchema.parse(merged.effective),
    sources: merged.sources,
  };
}

export type TimelineNodeState = "succeeded" | "failed" | "blocked" | "reused";

// Project only explicit fields. A handler's patch and an adapter's receipt can
// contain private data that must never be serialized into the live feed.
const count = z.number().int().nonnegative();
const reference = z.string().regex(/^[a-f0-9]{64}$/u);
const alias = z.string().regex(/^[a-zA-Z0-9_.-]{1,128}$/u);
const deliveryPart = z.enum(["body", "upload", "image"]);
const limits = z.object({
  maxBodyBytes: count.optional(),
  maxMessages: count.optional(),
  maxImageBytes: count.optional(),
  formats: z.array(z.enum(["ascii", "mermaid", "png"])).max(3).optional(),
});

export const liveHookStepSchema = z.object({
  phase: z.enum(["before", "after"]),
  seq: count.positive(),
  instanceId: alias,
  version: z.string().max(96).regex(/^(?:unknown|\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.+-]+)?)$/u),
  elapsedMs: z.number().nonnegative(),
  timeoutMs: count,
  required: z.boolean(),
  decision: z.enum(["pass", "deny", "patch", "ok", "failed", "timed_out", "cancelled", "skipped"]),
  reasonCode: errorCodeSchema.optional().catch(undefined),
  changes: limits.optional().catch(undefined),
});
export type LiveHookStep = z.infer<typeof liveHookStepSchema>;

export const liveHookAttemptSchema = z.object({
  operation: z.enum(["result.validate", "result.commit", "delivery.prepare", "delivery.send", "delivery.reconcile"]),
  operationId: reference,
  parentId: reference.optional(),
  attemptId: z.uuid(),
  destination: alias.optional(),
  channel: alias.optional(),
  part: deliveryPart.optional(),
  startedAt: count,
  endedAt: count.optional(),
  afterFinishedAt: count.optional(),
  state: z.enum(["started", "interrupted", "settled"]),
  outcome: z.object({
    state: z.enum(["ok", "denied", "failed", "cancelled", "timed_out", "unknown"]),
    error: z.object({ code: errorCodeSchema }).optional().catch(undefined),
    value: z.object({
      receiptState: z.enum(["confirmed", "unknown", "rejected"]).optional(),
      receiptRef: reference.optional(),
      bodyBytes: count.optional(),
      format: z.enum(["text", "json", "ascii", "mermaid", "png"]).optional(),
      part: deliveryPart.optional().catch(undefined),
      reason: z.enum(["disabled", "no_evidence", "renderer_unavailable", "diagram_unchanged", "budget_exceeded",
        "diagram_suspended", "upload_denied", "image_unknown", "policy_changed",
        "unavailable", "invalid", "timeout", "busy", "too_large"]).optional().catch(undefined),
    }).optional().catch(undefined),
  }).optional(),
  hostMs: z.number().nonnegative().optional(),
  commitMs: z.number().nonnegative().optional(),
  droppedSteps: count.optional(),
});

export const liveHookPolicySchema = z.object({ revision: reference, initialLimits: limits.optional() });
export type LiveHookAttempt = z.infer<typeof liveHookAttemptSchema> & {
  readonly recordVersion: number;
  readonly observerFailures: number;
  readonly policy?: z.infer<typeof liveHookPolicySchema> & { readonly steps: readonly LiveHookStep[] };
};

export interface LiveHookPage {
  readonly runId: string;
  readonly details: boolean;
  readonly items: readonly LiveHookAttempt[];
  readonly missing: number;
  readonly next?: string;
}

export interface ReusedAttemptOrigin {
  readonly planVersion: number;
  readonly executionId: string;
  readonly attemptId: string;
  readonly seq?: number;
}

/** Bounded, redacted facts for list views. Payloads and access-scoped
 * projections stay behind the audited content endpoint. */
export interface TimelineSummary {
  readonly tool?: string;
  readonly callKey?: string;
  readonly target?: string;
  readonly failed?: boolean;
  readonly skipped?: boolean;
  readonly truncated?: boolean;
  readonly bytes?: number;
  readonly exitCode?: number;
  readonly matches?: number;
  readonly packed?: number;
  readonly count?: number;
  readonly model?: string;
  readonly phase?: string;
  readonly elapsedMs?: number;
  readonly input?: number;
  readonly output?: number;
  readonly cacheRead?: number;
  readonly cacheWrite?: number;
  readonly estimate?: number;
  readonly window?: number;
  readonly inputLimit?: number;
  readonly before?: number;
  readonly after?: number;
  readonly parts?: Partial<Record<"system" | "tools" | "files" | "skills" | "knowledge" | "results" | "history", number>>;
  readonly includedCalls?: readonly string[];
}

export interface TimelineEventHeader {
  readonly runId: string;
  readonly seq: number;
  readonly eventId: string;
  readonly executionId: string;
  readonly attemptId: string;
  readonly nodeId: string;
  readonly nodeState?: TimelineNodeState;
  readonly reusedFrom?: ReusedAttemptOrigin;
  readonly sessionId?: string;
  readonly turnId?: string;
  readonly parentId?: string;
  readonly type: string;
  readonly at: number;
  readonly bodyRef?: string;
  readonly digest?: string;
  readonly redactions?: readonly string[];
  readonly summary?: TimelineSummary;
}

export interface LiveObserver {
  subscribe(input: { readonly filter: Readonly<Record<string, unknown>>; readonly cursor?: number }, call: Call): AsyncIterable<TimelineEventHeader>;
  ack(seq: number, call: Call): Promise<Receipt>;
  close(call: Call): Promise<Receipt>;
}

export interface LiveProjection {
  project(event: TimelineEventHeader, call: Call): Promise<Readonly<Record<string, unknown>>>;
}

export interface LiveAdvice {
  readonly id: string;
  readonly source: string;
  readonly messageKey: string;
  readonly args: Readonly<Record<string, string | number | boolean>>;
  readonly validUntil: number;
}

export interface LiveAdvisor {
  suggest(snapshot: Readonly<Record<string, unknown>>, call: Call): Promise<readonly LiveAdvice[]>;
}

export interface LiveActionCommand {
  readonly operationId: string;
  readonly actionId: string;
  readonly executionId: string;
  readonly expectedLeaf?: string;
  readonly expectedState?: string;
  readonly inputRef?: string;
}

export interface LiveAction {
  describe(call: Call): Promise<readonly { readonly actionId: string; readonly permission: string; readonly labelKey: string }[]>;
  validate(command: LiveActionCommand, call: Call): Promise<readonly string[]>;
  execute(command: LiveActionCommand, call: Call): Promise<Receipt>;
  status(operationId: string, call: Call): Promise<Receipt>;
}

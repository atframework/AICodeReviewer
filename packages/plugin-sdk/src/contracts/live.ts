import { z } from "zod";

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

export interface ReusedAttemptOrigin {
  readonly planVersion: number;
  readonly executionId: string;
  readonly attemptId: string;
  readonly seq?: number;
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

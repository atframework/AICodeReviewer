import { z } from "zod";

import type { AdminContributionView, LocaleCode } from "../browser/index.js";
import { mergeLayeredFields, type BodyRef, type Call, type Change, type LayeredConfigResolution, type Limit, type Page, type Receipt } from "../schemas/index.js";
import type { CacheUsage } from "./model.js";

// ---------------------------------------------------------------------------
// Background Unified Budget Config (docs/design/plugin-platform/background-budget.md)
// Defaults: background_model_cost_ratio = 0.30 (30%), background_concurrency_ratio = 0.25 (25%),
// daily_maintenance_allowance_micros = 0 (no free spend when formal cost = 0).
// ---------------------------------------------------------------------------

export const backgroundBudgetConfigSchema = z.object({
  model_cost_ratio: z.number().min(0).max(1).default(0.3),
  concurrency_ratio: z.number().min(0).max(1).default(0.25),
  daily_cap_micros: z.number().int().nonnegative().optional(),
  daily_maintenance_allowance_micros: z.number().int().nonnegative().default(0),
  currency: z.string().min(1).default("USD"),
}).strict();

export type BackgroundBudgetConfig = z.infer<typeof backgroundBudgetConfigSchema>;
export const DEFAULT_BACKGROUND_BUDGET_CONFIG: BackgroundBudgetConfig = backgroundBudgetConfigSchema.parse({});

export function mergeBackgroundBudgetConfig(layers: {
  readonly deployment?: Partial<BackgroundBudgetConfig>;
  readonly workspaceDefaults?: Partial<BackgroundBudgetConfig>;
  readonly workspaceInstance?: Partial<BackgroundBudgetConfig>;
}): LayeredConfigResolution<BackgroundBudgetConfig> {
  const merged = mergeLayeredFields(
    { ...DEFAULT_BACKGROUND_BUDGET_CONFIG, daily_cap_micros: undefined } as Record<string, unknown>,
    layers as Record<string, Partial<Record<string, unknown>>>,
  );
  const cleaned = Object.fromEntries(Object.entries(merged.effective).filter(([, v]) => v !== undefined));
  return {
    effective: backgroundBudgetConfigSchema.parse(cleaned),
    sources: merged.sources as Readonly<Record<keyof BackgroundBudgetConfig, "schema_default" | "deployment" | "workspace_defaults" | "workspace_instance">>,
  };
}

// ---------------------------------------------------------------------------
// Loop Guard & Redundancy Reserve Config (docs/design/plugin-platform/loop-guard.md)
// Regular defaults: 512 turns, 2048 model requests, 8192 tool intents, 24 replans, 8h total.
// Redundancy reserve default: 20% (ceil -> 615, 2458, 9831, 29).
// ---------------------------------------------------------------------------

export const DEFAULT_LOOP_GUARD_CONFIG = {
  max_node_turns: 512,
  max_model_requests: 2048,
  max_tool_intents: 8192,
  max_replans: 24,
  total_timeout_ms: 28_800_000,
  stall_warn_turns: 3,
  stall_stop_turns: 5,
  redundancy_reserve_ratio: 0.2,
  max_logical_decision_attempts: 3,
} as const;

export const loopGuardConfigSchema = z.object({
  max_node_turns: z.number().int().positive().default(DEFAULT_LOOP_GUARD_CONFIG.max_node_turns),
  max_model_requests: z.number().int().positive().default(DEFAULT_LOOP_GUARD_CONFIG.max_model_requests),
  max_tool_intents: z.number().int().positive().default(DEFAULT_LOOP_GUARD_CONFIG.max_tool_intents),
  max_replans: z.number().int().nonnegative().default(DEFAULT_LOOP_GUARD_CONFIG.max_replans),
  total_timeout_ms: z.number().int().positive().default(DEFAULT_LOOP_GUARD_CONFIG.total_timeout_ms),
  stall_warn_turns: z.number().int().positive().default(DEFAULT_LOOP_GUARD_CONFIG.stall_warn_turns),
  stall_stop_turns: z.number().int().positive().default(DEFAULT_LOOP_GUARD_CONFIG.stall_stop_turns),
  redundancy_reserve_ratio: z.number().min(0).max(1).default(DEFAULT_LOOP_GUARD_CONFIG.redundancy_reserve_ratio),
  max_logical_decision_attempts: z.number().int().positive().default(DEFAULT_LOOP_GUARD_CONFIG.max_logical_decision_attempts),
}).strict().refine((v) => v.stall_stop_turns >= v.stall_warn_turns, {
  message: "stall_stop_turns must be >= stall_warn_turns",
});

export type LoopGuardConfig = z.infer<typeof loopGuardConfigSchema>;

export function computeHardLimitWithRedundancy(regularLimit: number, reserveRatio: number): number {
  return regularLimit + Math.ceil(regularLimit * reserveRatio);
}

// ---------------------------------------------------------------------------
// Telemetry, Redactor, Quota, Pricing, Retention, Backup, AdminContribution
// ---------------------------------------------------------------------------

export interface TelemetryAck {
  readonly accepted: number;
  readonly dropped: number;
}

export const ReviewMetric = {
  Reviews: "aicr_reviews_total",
  Completed: "aicr_reviews_completed_total",
  Duration: "aicr_review_duration_seconds",
  KnowledgeQueries: "aicr_knowledge_queries_total",
  KnowledgeRetrievalDuration: "aicr_knowledge_retrieval_duration_seconds",
  KnowledgeBackendQueries: "aicr_knowledge_backend_queries_total",
  KnowledgeBackendDuration: "aicr_knowledge_backend_query_duration_seconds",
  KnowledgeIndexBytes: "aicr_knowledge_index_bytes_total",
  KnowledgeIndexDuration: "aicr_knowledge_index_duration_seconds",
} as const;

export const ReviewSpan = {
  Run: "review.run",
  ModelCall: "review.model_call",
  KnowledgeRetrieve: "knowledge.retrieve",
  KnowledgeIndex: "knowledge.index",
} as const;

export interface Telemetry {
  metrics(points: readonly Readonly<Record<string, unknown>>[], call: Call): Promise<TelemetryAck>;
  trace(spans: readonly Readonly<Record<string, unknown>>[], call: Call): Promise<TelemetryAck>;
  log(records: readonly Readonly<Record<string, unknown>>[], call: Call): Promise<TelemetryAck>;
  audit(events: readonly Readonly<Record<string, unknown>>[], call: Call): Promise<TelemetryAck>;
  flush(deadlineMs: number, call: Call): Promise<{ readonly pending: number }>;
  health(call: Call): Promise<{ readonly ok: boolean; readonly droppedMetrics: number; readonly droppedTraces: number }>;
}

export interface Redactor {
  redact(input: { readonly bodyRef: BodyRef; readonly policy: string }, call: Call): Promise<{ readonly safeRef: BodyRef; readonly classes: readonly string[] }>;
}

export interface Quota {
  estimate(plan: Readonly<Record<string, unknown>>, call: Call): Promise<Limit>;
}

export interface Pricing {
  quote(input: { readonly usage: CacheUsage; readonly priceVersion: string }, call: Call): Promise<{ readonly costMicros: number | null; readonly currency: string; readonly pricingStatus: "exact" | "partial" | "unknown" }>;
}

export interface Retention {
  enumerate(input: { readonly scope: string; readonly cutoff: number; readonly cursor?: string }, call: Call): Promise<Page<{ readonly id: string; readonly expiresAt: number }>>;
  purge(change: Change<{ readonly ids: readonly string[] }>, call: Call): Promise<Receipt>;
}

export interface Backup {
  snapshot(scope: string, call: Call): Promise<{ readonly manifestId: string; readonly digest: string; readonly createdAt: number }>;
  verify(manifestId: string, call: Call): Promise<{ readonly valid: boolean; readonly missingRefs: readonly string[]; readonly replayedDeletions: number }>;
}

export interface AdminContribution {
  describe(input: { readonly locale: LocaleCode; readonly capabilities: readonly string[] }, call: Call): Promise<AdminContributionView>;
  preview(input: { readonly config: Readonly<Record<string, unknown>>; readonly sample?: Readonly<Record<string, unknown>> }, call: Call): Promise<Readonly<Record<string, unknown>>>;
}

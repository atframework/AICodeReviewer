import { z } from "zod";

import type { Failure } from "../errors/index.js";
import type { Call, Limit, Receipt } from "../schemas/index.js";

export const turnSchema = z.object({
  runId: z.string().min(1),
  nodeId: z.string().min(1),
  attemptId: z.string().min(1),
  leaf: z.string().min(1),
  turn: z.number().int().nonnegative(),
  inputRefs: z.array(z.string().min(1)),
  pendingToolIds: z.array(z.string().min(1)),
  lastReceiptIds: z.array(z.string().min(1)),
  remaining: z.object({
    deadlineMs: z.number().int().positive().optional(),
    maxBytes: z.number().int().nonnegative().optional(),
    maxTokens: z.number().int().nonnegative().optional(),
    maxCalls: z.number().int().nonnegative().optional(),
    maxConcurrency: z.number().int().nonnegative().optional(),
    costMicros: z.number().int().nonnegative().optional(),
    currency: z.string().min(1).default("USD"),
  }).strict(),
  snapshot: z.string().min(1),
}).strict();

export type Turn = z.infer<typeof turnSchema>;

export const nextDecisionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("continue"), inputRefs: z.array(z.string().min(1)), reasonCode: z.string().min(1) }).strict(),
  z.object({ kind: z.literal("wait"), dependencyIds: z.array(z.string().min(1)).min(1), deadlineMs: z.number().int().positive().optional() }).strict(),
  z.object({ kind: z.literal("settle"), draftRef: z.string().min(1) }).strict(),
  z.object({ kind: z.literal("stop"), reasonCode: z.string().min(1) }).strict(),
]);

export type Next = z.infer<typeof nextDecisionSchema>;

export interface ValidationIssue {
  readonly code: string;
  readonly messageKey: string;
  readonly args?: Readonly<Record<string, string | number | boolean>>;
  readonly blocking: boolean;
}

export interface Validation {
  readonly valid: boolean;
  readonly issues: readonly ValidationIssue[];
}

export interface LoopPolicy {
  prepare(turn: Turn, call: Call): Promise<{ readonly include: readonly string[]; readonly restrictTools: readonly string[] }>;
  decide(turn: Turn, call: Call): Promise<Next>;
  validate(input: { readonly turn: Turn; readonly draftRef: string }, call: Call): Promise<Validation>;
}

export interface SessionSpec {
  readonly runId: string;
  readonly nodeId: string;
  readonly role: string;
  readonly generation: string;
  readonly resourceSnapshotId: string;
  readonly resourceManifestDigest: string;
  readonly modelBinding: string;
  readonly skillCatalogDigest: string;
  readonly toolCatalogDigest: string;
  readonly sandboxLeaseId?: string;
  readonly limits: Limit;
}

export interface Session {
  readonly sessionId: string;
  readonly nodeId: string;
  readonly attemptId: string;
  readonly leaf: string;
  readonly toolCatalogDigest: string;
  readonly generation: string;
}

export interface AgentEvent {
  readonly seq: number;
  readonly nodeId: string;
  readonly attemptId: string;
  readonly leaf: string;
  readonly turn: number;
  readonly parentId?: string;
  readonly type: string;
  readonly at: number;
  readonly bodyRef?: string;
  readonly payload?: unknown;
}

export interface InputCommand {
  readonly operationId: string;
  readonly executionId: string;
  readonly expectedLeaf: string;
  readonly bodyRef: string;
  readonly expiresAt: number;
}

export const ReviewInputKind = { Steer: "steer", FollowUp: "followUp", ManualSkill: "manualSkill" } as const;
export type ReviewInputKind = typeof ReviewInputKind[keyof typeof ReviewInputKind];
export const REVIEW_MANUAL_SKILL_ACTION = `review:${ReviewInputKind.ManualSkill}` as const;

export interface Checkpoint {
  readonly runId?: string;
  readonly sessionId: string;
  readonly leaf: string;
  readonly digest: string;
  readonly confirmedCallIds: readonly string[];
  readonly pendingInputIds: readonly string[];
  readonly consumedInputIds?: readonly string[];
  readonly resourceSnapshotId: string;
  readonly savedAt: number;
}

export interface Exit {
  readonly sessionId: string;
  readonly state: "settled" | "aborted" | "failed" | "timed_out";
  readonly leaf: string;
  readonly pendingCallIds: readonly string[];
  readonly exitCode?: number;
  readonly error?: Failure;
}

export interface AgentEngine {
  open(input: SessionSpec, call: Call): Promise<Session>;
  run(input: { readonly session: Session; readonly turn: Turn }, call: Call): AsyncIterable<AgentEvent>;
  steer(input: InputCommand, call: Call): Promise<Receipt>;
  followUp(input: InputCommand, call: Call): Promise<Receipt>;
  checkpoint(session: Session, call: Call): Promise<Checkpoint>;
  resume(input: Checkpoint, call: Call): Promise<Session>;
  abort(session: Session, call: Call): Promise<Receipt>;
  close(session: Session, call: Call): Promise<Exit>;
}

export interface GuardView {
  readonly runId: string;
  readonly nodeId: string;
  readonly turnsUsed: number;
  readonly requestsUsed: number;
  readonly toolIntentsUsed: number;
  readonly replansUsed: number;
  readonly stallCount: number;
  readonly lastToolFingerprint?: string;
  readonly remaining: Limit;
}

export interface GuardRestriction {
  readonly action: "allow" | "warn" | "deny" | "force_finalize";
  readonly reasonCode?: string;
  readonly maxRemainingTurns?: number;
}

export interface ProgressPolicy {
  inspect(view: GuardView, call: Call): Promise<GuardRestriction>;
}

export interface RetryRestriction {
  readonly allowRetry: boolean;
  readonly minDelayMs?: number;
  readonly excludeCandidates?: readonly string[];
  readonly reasonCode?: string;
}

export interface RetryPolicy {
  restrict(
    input: {
      readonly failure: Failure;
      readonly ordinal: number;
      readonly earliestMs: number;
      readonly remainingMs: number;
      readonly candidates: readonly string[];
    },
    call: Call,
  ): Promise<RetryRestriction>;
}

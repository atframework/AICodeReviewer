import { createHash } from "node:crypto";
import { z } from "zod";

import { createSdkError, ErrorCode, failureSchema, type Failure } from "../errors/index.js";

// ---------------------------------------------------------------------------
// Branded Identifiers
// ---------------------------------------------------------------------------

export type WorkspaceId = string & { readonly __brand?: "WorkspaceId" };
export type WorkspaceUid = string & { readonly __brand?: "WorkspaceUid" };
export type InstanceId = string & { readonly __brand?: "InstanceId" };
export type GenerationId = string & { readonly __brand?: "GenerationId" };
export type RunId = string & { readonly __brand?: "RunId" };
export type ExecutionId = string & { readonly __brand?: "ExecutionId" };
export type AttemptId = string & { readonly __brand?: "AttemptId" };
export type BindingId = string & { readonly __brand?: "BindingId" };
export type ContributionId = string & { readonly __brand?: "ContributionId" };
export type PermissionHandle = string & { readonly __brand?: "PermissionHandle" };

// ---------------------------------------------------------------------------
// Shared Core Types (docs/design/plugin-platform/ports.md)
// ---------------------------------------------------------------------------

export interface Scope {
  readonly workspaceId: WorkspaceId;
  readonly workspaceUid?: WorkspaceUid;
  readonly instanceId: InstanceId;
  readonly generation: GenerationId;
  readonly runId?: RunId;
  readonly rootRunId?: RunId;
  readonly executionId?: ExecutionId;
  readonly attemptId?: AttemptId;
  readonly deadlineMs: number;
  readonly signal: AbortSignal;
}

export interface QueueLeaseGuard {
  readonly jobId: string;
  readonly leaseId: string;
  readonly holderId: string;
  readonly fence: number;
}

export interface Call {
  readonly scope: Scope;
  readonly callId: string;
  readonly logicalCallId: string;
  readonly parentId?: string;
  readonly operationId: string;
  readonly attemptId: AttemptId;
  readonly permissionHandle: PermissionHandle;
  readonly fence: number;
  /** Host-only lease identity used by transactional storage for worker writes. */
  readonly queueLease?: QueueLeaseGuard;
  /** A renewable background job must fit a full request before its own deadline. */
  readonly backgroundModelTimeoutMs?: number;
  readonly deadlineMs: number;
  readonly signal: AbortSignal;
  readonly idempotencyKey?: string;
}

export const rangeRefSchema = z.object({
  start: z.number().int().nonnegative(),
  end: z.number().int().nonnegative(),
  unit: z.enum(["bytes", "lines"]).default("bytes"),
}).strict().refine((v) => v.end >= v.start, { message: "range end must be >= start" });

export type RangeRef = z.infer<typeof rangeRefSchema>;

export const refSchema = z.object({
  id: z.string().min(1),
  kind: z.string().min(1),
  digest: z.string().min(1),
  byteLength: z.number().int().nonnegative(),
  mediaType: z.string().min(1),
  scope: z.string().min(1),
  expiresAt: z.number().int().nonnegative().optional(),
  revision: z.string().min(1).optional(),
  path: z.string().min(1).optional(),
  range: rangeRefSchema.optional(),
}).strict();

export type Ref = z.infer<typeof refSchema>;
export type BodyRef = Ref;

export const limitSchema = z.object({
  deadlineMs: z.number().int().positive().optional(),
  maxBytes: z.number().int().nonnegative().optional(),
  maxTokens: z.number().int().nonnegative().optional(),
  maxCalls: z.number().int().nonnegative().optional(),
  maxConcurrency: z.number().int().nonnegative().optional(),
  costMicros: z.number().int().nonnegative().optional(),
  currency: z.string().min(1).default("USD"),
}).strict();

export type Limit = z.infer<typeof limitSchema>;

export function createPageSchema<T extends z.ZodTypeAny>(itemSchema: T) {
  return z.object({
    items: z.array(itemSchema),
    next: z.string().min(1).optional(),
    snapshot: z.string().min(1),
    truncated: z.boolean(),
    reasonCode: z.string().min(1).optional(),
  }).strict();
}

export interface Page<T> {
  readonly items: readonly T[];
  readonly next?: string;
  readonly snapshot: string;
  readonly truncated: boolean;
  readonly reasonCode?: string;
}

export const changeSchema = z.object({
  operationId: z.string().min(1),
  expectedVersion: z.union([z.string(), z.number().int().nonnegative()]).nullable(),
  inputDigest: z.string().min(1),
  payload: z.unknown(),
}).strict();

export interface Change<T = unknown> {
  readonly operationId: string;
  readonly expectedVersion: string | number | null;
  readonly inputDigest: string;
  readonly payload: T;
}

export const receiptStateSchema = z.enum(["confirmed", "rejected", "unknown"]);
export type ReceiptState = z.infer<typeof receiptStateSchema>;

export const receiptSchema = z.object({
  id: z.string().min(1),
  operationId: z.string().min(1),
  state: receiptStateSchema,
  at: z.number().int().nonnegative(),
  digest: z.string().min(1),
  proofRef: z.string().min(1).optional(),
  reasonCode: z.string().min(1).optional(),
  retryAfterMs: z.number().int().nonnegative().optional(),
  remoteRef: z.string().min(1).optional(),
}).strict();

export type Receipt = z.infer<typeof receiptSchema>;

export const resourceSchema = z.object({
  owner: z.string().min(1),
  kind: z.string().min(1),
  name: z.string().min(1),
  version: z.string().min(1),
  locale: z.string().min(1),
  schemaRef: z.string().min(1).optional(),
  digest: z.string().min(1),
  bodyRef: z.string().min(1),
}).strict();

export type Resource = z.infer<typeof resourceSchema>;

export const outcomeSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("ok"), value: z.unknown() }).strict(),
  z.object({
    state: z.enum(["denied", "failed", "cancelled", "timed_out", "unknown"]),
    error: failureSchema,
  }).strict(),
]);

export type Outcome<O = unknown> =
  | { readonly state: "ok"; readonly value: O }
  | { readonly state: "denied" | "failed" | "cancelled" | "timed_out" | "unknown"; readonly error: Failure };

// ---------------------------------------------------------------------------
// Deterministic Digests & Bidirectional Validation Helpers
// ---------------------------------------------------------------------------

function canonicalize(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalize(entry)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys
    .filter((key) => record[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${canonicalize(record[key])}`)
    .join(",")}}`;
}

export function digestStructured(value: unknown): string {
  return createHash("sha256").update(canonicalize(value)).digest("hex");
}

export function validateContract<T>(schema: z.ZodType<T>, value: unknown, subject: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw createSdkError(ErrorCode.InvalidContract, "errors.invalid_contract", {
      args: {
        subject,
        path: issue ? issue.path.join(".") || "$" : "$",
        detail: issue?.message ?? "validation failed",
      },
      cause: parsed.error,
    });
  }
  return parsed.data;
}

// ---------------------------------------------------------------------------
// Layered Configuration Merging (schema default -> deployment -> workspace.defaults -> workspace.instance)
// ---------------------------------------------------------------------------

export type ConfigLayerName = "schema_default" | "deployment" | "workspace_defaults" | "workspace_instance";

export interface ResolvedConfigField<T> {
  readonly value: T;
  readonly source: ConfigLayerName;
}

export interface LayeredConfigResolution<T extends Record<string, unknown>> {
  readonly effective: T;
  readonly sources: Readonly<Record<keyof T, ConfigLayerName>>;
}

/**
 * Field-by-field layered config merge following SDD §容量与执行上限:
 * omitted (`undefined`) inherits from the previous layer; explicit `0` or `[]`
 * overrides; `null` is rejected.
 */
export function mergeLayeredFields<T extends Record<string, unknown>>(
  schemaDefaults: T,
  layers: {
    readonly deployment?: Partial<T> | undefined;
    readonly workspaceDefaults?: Partial<T> | undefined;
    readonly workspaceInstance?: Partial<T> | undefined;
  },
  options: { readonly wholeObjectKeys?: ReadonlySet<keyof T> } = {},
): LayeredConfigResolution<T> {
  const effective: Record<string, unknown> = { ...schemaDefaults };
  const sources: Record<string, ConfigLayerName> = {};
  for (const key of Object.keys(schemaDefaults)) {
    sources[key] = "schema_default";
  }

  const ordered: readonly [ConfigLayerName, Partial<T> | undefined][] = [
    ["deployment", layers.deployment],
    ["workspace_defaults", layers.workspaceDefaults],
    ["workspace_instance", layers.workspaceInstance],
  ];

  for (const [layerName, layer] of ordered) {
    if (!layer) continue;
    for (const [key, rawValue] of Object.entries(layer)) {
      if (rawValue === undefined) continue;
      if (rawValue === null) {
        throw createSdkError(ErrorCode.InvalidContract, "errors.config_null_rejected", {
          args: { field: key, layer: layerName },
        });
      }
      if (!(key in schemaDefaults)) {
        throw createSdkError(ErrorCode.InvalidContract, "errors.config_unknown_field", {
          args: { field: key, layer: layerName },
        });
      }
      const existing = effective[key];
      const isNestedPlain =
        !options.wholeObjectKeys?.has(key as keyof T) &&
        typeof existing === "object" &&
        existing !== null &&
        !Array.isArray(existing) &&
        typeof rawValue === "object" &&
        !Array.isArray(rawValue);
      if (isNestedPlain) {
        effective[key] = mergeLayeredFields(
          existing as Record<string, unknown>,
          { [layerName === "deployment" ? "deployment" : layerName === "workspace_defaults" ? "workspaceDefaults" : "workspaceInstance"]: rawValue as Record<string, unknown> },
        ).effective;
      } else {
        effective[key] = rawValue;
      }
      sources[key] = layerName;
    }
  }

  return {
    effective: effective as T,
    sources: sources as Readonly<Record<keyof T, ConfigLayerName>>,
  };
}

import { z } from "zod";

import { mergeLayeredFields, type BodyRef, type Call, type LayeredConfigResolution, type Limit, type RangeRef, type Receipt, type Ref } from "../schemas/index.js";

export const DEFAULT_AGENT_RESOURCES_LIMITS = {
  max_entries: 262_144,
  max_bytes: 1_073_741_824,
  page_size: 2_048,
  deadline_ms: 1_800_000,
} as const;

export const agentResourcesLimitsSchema = z.object({
  max_entries: z.number().int().positive().default(DEFAULT_AGENT_RESOURCES_LIMITS.max_entries),
  max_bytes: z.number().int().positive().default(DEFAULT_AGENT_RESOURCES_LIMITS.max_bytes),
  page_size: z.number().int().positive().default(DEFAULT_AGENT_RESOURCES_LIMITS.page_size),
  deadline_ms: z.number().int().positive().default(DEFAULT_AGENT_RESOURCES_LIMITS.deadline_ms),
}).strict();

export const agentResourcesSourceSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("base") }).strict(),
  z.object({ mode: z.literal("trusted_ref"), binding: z.string().min(1), ref: z.string().min(1) }).strict(),
  z.object({ mode: z.literal("trusted_head") }).strict(),
  z.object({ mode: z.literal("shadow_head") }).strict(),
]);

export const extraResourceSourceSchema = z.object({
  binding: z.string().min(1),
  ref: z.string().min(1),
  namespace: z.string().regex(/^[a-z0-9][a-z0-9._-]*$/u),
}).strict();

export const agentResourcesConfigSchema = z.object({
  enabled_providers: z.array(z.string().min(1)).default([
    "instructions",
    "skills",
    "specialists",
    "prompts",
    "mcp-descriptors",
  ]),
  source: agentResourcesSourceSchema.default({ mode: "base" }),
  extra_sources: z.array(extraResourceSourceSchema).default([]),
  required: z.array(z.string().min(1)).default([]),
  limits: agentResourcesLimitsSchema.default(DEFAULT_AGENT_RESOURCES_LIMITS),
}).strict();

export type AgentResourcesConfig = z.infer<typeof agentResourcesConfigSchema>;

export const DEFAULT_AGENT_RESOURCES_CONFIG: AgentResourcesConfig = agentResourcesConfigSchema.parse({});

export function mergeAgentResourcesConfig(layers: {
  readonly deployment?: Partial<AgentResourcesConfig>;
  readonly workspaceDefaults?: Partial<AgentResourcesConfig>;
  readonly workspaceInstance?: Partial<AgentResourcesConfig>;
}): LayeredConfigResolution<AgentResourcesConfig> {
  const merged = mergeLayeredFields(DEFAULT_AGENT_RESOURCES_CONFIG, layers, {
    wholeObjectKeys: new Set<keyof AgentResourcesConfig>(["source", "enabled_providers", "extra_sources", "required"]),
  });
  return {
    effective: agentResourcesConfigSchema.parse(merged.effective),
    sources: merged.sources,
  };
}

export const sourcePinSchema = z.object({
  binding: z.string().min(1),
  repository: z.string().min(1),
  repositoryPath: z.string().min(1).optional(),
  version: z.string().min(1),
  viewDigest: z.string().min(1),
  kind: z.enum(["git", "svn", "p4", "package", "published"]),
  proof: z.object({
    id: z.string().min(1),
    kind: z.string().min(1),
    digest: z.string().min(1),
    byteLength: z.number().int().nonnegative(),
    mediaType: z.string().min(1),
    scope: z.string().min(1),
    expiresAt: z.number().int().nonnegative().optional(),
    revision: z.string().min(1).optional(),
    path: z.string().min(1).optional(),
  }).strict(),
}).strict();

export type SourcePin = z.infer<typeof sourcePinSchema>;

export const resourceRuleSchema = z.object({
  id: z.string().min(1),
  kind: z.string().min(1),
  binding: z.string().min(1),
  path: z.string().min(1),
  mode: z.enum(["exact", "ancestors", "tree"]),
  required: z.boolean(),
  maxBytes: z.number().int().positive(),
}).strict();

export type ResourceRule = z.infer<typeof resourceRuleSchema>;

export interface DiscoveryInput {
  readonly pins: readonly SourcePin[];
  readonly changedPaths: Ref;
  readonly permissions: Ref;
  readonly limits: Limit;
}

export const treeEntrySchema = z.object({
  path: z.string().min(1),
  type: z.enum(["file", "tree", "link", "unsupported"]),
  objectId: z.string().min(1),
  size: z.number().int().nonnegative().optional(),
  attributesDigest: z.string().min(1).optional(),
}).strict();

export type Entry = z.infer<typeof treeEntrySchema>;

export type Item<T> = { readonly path: string } & (
  | { readonly state: "ok"; readonly value: T }
  | {
      readonly state: "missing" | "denied" | "unavailable" | "changed" | "invalid" | "over_limit";
      readonly reasonCode: string;
    }
);

export interface TreeQuery {
  readonly pin: SourcePin;
  readonly root: string;
  readonly cursor?: string;
  readonly limit: Limit;
}

export interface Batch {
  readonly pin: SourcePin;
  readonly paths: readonly string[];
  readonly limit: Limit;
}

export interface ReadBatch {
  readonly pin: SourcePin;
  readonly items: readonly {
    readonly path: string;
    readonly objectId: string;
    readonly range?: RangeRef;
  }[];
  readonly limit: Limit;
}

export interface Asset {
  readonly id: string;
  readonly kind: string;
  readonly rule: string;
  readonly pin: SourcePin;
  readonly entry: Entry;
  readonly scope: Ref;
  readonly required: boolean;
  readonly dependencies: readonly string[];
  readonly digest?: string;
  readonly body?: BodyRef;
}

export interface ResourceManifest {
  readonly id: string;
  readonly digest: string;
  readonly configVersion: string;
  readonly rootRunId: string;
  readonly pins: readonly SourcePin[];
  readonly entries: Ref;
  readonly coverage: Ref;
  readonly revocationSeq: number;
  readonly gaps: Ref;
}

export interface ResourceDiscovery {
  declare(input: DiscoveryInput, call: Call): Promise<readonly ResourceRule[]>;
}

export interface ResourceResolver {
  resolve(
    input: { readonly rules: readonly ResourceRule[]; readonly candidates: Ref; readonly coverage: Ref },
    call: Call,
  ): Promise<{ readonly accepted: Ref; readonly conflicts: Ref; readonly gaps: Ref }>;
}

export interface ResourceSnapshot {
  stage(input: { readonly draft: ResourceManifest; readonly expectedVersion: string }, call: Call): Promise<Receipt>;
  open(input: { readonly id: string; readonly digest: string }, call: Call): Promise<ResourceManifest>;
}

export interface ResourceMaterializer {
  load(
    input: { readonly manifest: string; readonly nodeId: string; readonly ids: readonly string[]; readonly limit: Limit },
    call: Call,
  ): Promise<readonly Item<BodyRef>[]>;
  release(input: { readonly leaseId: string }, call: Call): Promise<Receipt>;
}

export interface ResourceLifecycle {
  reconcile(
    input: {
      readonly binding: string;
      readonly previous?: string;
      readonly current: string;
      readonly authority: Ref;
      readonly cursor?: string;
    },
    call: Call,
  ): Promise<{ readonly affected: Ref; readonly cursor?: string }>;
  invalidate(input: { readonly event: Ref; readonly cursor?: string }, call: Call): Promise<Receipt>;
}

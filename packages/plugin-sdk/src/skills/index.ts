import { createHash } from "node:crypto";
import { z } from "zod";

import { createSdkError, ErrorCode } from "../errors/index.js";
import { mergeLayeredFields, type BodyRef, type Call, type Change, type LayeredConfigResolution, type Page, type RangeRef, type Receipt, type Ref } from "../schemas/index.js";

// ---------------------------------------------------------------------------
// Skill Invocation & Frontmatter Parsing (docs/design/plugin-platform/skill-invocation.md)
// ---------------------------------------------------------------------------

export const invocationPolicySchema = z.object({
  allowModelAuto: z.boolean().default(true),
  allowUserManual: z.boolean().default(true),
  manualOnly: z.boolean().default(false),
  sourcePolicy: z.enum(["default", "disable-model-invocation", "codex-implicit-disabled"]).default("default"),
}).strict();

export type InvocationPolicy = z.infer<typeof invocationPolicySchema>;

export const authorDescriptionSchema = z.object({
  description: z.string().min(1),
  origin: z.enum(["frontmatter", "first-line"]),
  whenToUse: z.string().min(1).optional(),
  sourceFormat: z.enum(["agent-skills", "pi", "claude", "codex", "aicr"]),
}).strict();

export type AuthorDescription = z.infer<typeof authorDescriptionSchema>;

export interface Skill {
  readonly id: string;
  readonly owner: string;
  readonly name: string;
  readonly author: AuthorDescription;
  readonly version: string;
  readonly digest: string;
  readonly bodyRef: string;
  readonly resourceIds: readonly string[];
  readonly requires: readonly string[];
  readonly invocation: InvocationPolicy;
  readonly paths?: readonly string[];
  readonly allowedTools?: readonly string[];
  readonly scope: "deployment" | "workspace" | "repository";
}

export interface PathDecision {
  readonly state: "matched" | "unrestricted" | "missed" | "unknown";
  readonly ruleIndexes: readonly number[];
  readonly changedPathRefs: readonly string[];
  readonly changeSetDigest: string;
}

export interface VisibleSkill {
  readonly id: string;
  readonly name: string;
  readonly preview: string;
  readonly needsDescription: boolean;
}

export interface AutomaticSkill extends VisibleSkill {
  readonly matchReason: "path" | "repository";
  readonly pathDecision: PathDecision;
}

export interface Selection {
  readonly id: string;
  readonly rank: number;
  readonly reasonCode: string;
}

export interface SkillAuditCandidate {
  readonly id: string;
  readonly description: string;
  readonly eligible: boolean;
  readonly pathExclusion?: { readonly name: string; readonly digest: string; readonly rules: readonly string[] };
  readonly descriptionVersion?: string;
}

/** @deprecated Model input is checked at dispatch against the selected candidate. */
export const MAX_SKILL_MODEL_SOURCE_BYTES = 128 * 1024;

export interface SkillSource {
  list(input: { readonly snapshot: string; readonly cursor?: string }, call: Call): Promise<Page<Skill>>;
  resolve(input: { readonly id: string; readonly digest: string }, call: Call): Promise<Skill>;
  read(input: { readonly id: string; readonly digest: string; readonly resourceId: string; readonly range?: RangeRef }, call: Call): Promise<BodyRef>;
}

export interface SkillSelector {
  match(input: { readonly taskRef: Ref; readonly catalog: readonly AutomaticSkill[] }, call: Call): Promise<readonly Selection[]>;
}

export interface SummaryInput {
  readonly workspaceUid: string;
  readonly skillId: string;
  readonly sourceVersion: string;
  readonly locale: string;
  readonly author: AuthorDescription;
  readonly bodyRef: BodyRef;
  readonly modelBinding: string;
}

export interface SkillHints {
  readonly summary: string;
  readonly applicableConditions: readonly string[];
  readonly nonApplicableConditions: readonly string[];
  readonly keywords: readonly string[];
  readonly lineCitations: readonly { readonly claim: string; readonly lineStart: number; readonly lineEnd: number }[];
  readonly sourceVersion: string;
}

export interface SkillSummarizer {
  generate(input: SummaryInput, call: Call): Promise<SkillHints>;
}

export interface SkillQuery {
  readonly query: string;
  readonly catalogVersion: string;
  readonly cursor?: string;
  readonly limit: number;
}

export interface SkillHit {
  readonly skillAliasId: string;
  readonly score: number;
  readonly matchedFields: readonly string[];
}

export interface SkillIndex {
  update(change: Change, call: Call): Promise<Receipt>;
  search(query: SkillQuery, call: Call): Promise<Page<SkillHit>>;
}

export interface PurgeTarget {
  readonly workspaceUid: string;
  readonly scope: string;
  readonly skillId: string;
  readonly sourceVersion?: string;
  readonly summaryVersion?: string;
  readonly revocationSeq: number;
}

export interface PurgeCheck {
  readonly clean: boolean;
  readonly remainingCount: number;
  readonly backendId: string;
  readonly verifiedAt: number;
}

export interface SkillSummaryRetention {
  purge(target: PurgeTarget, cursor: string | undefined, call: Call): Promise<Receipt>;
  verify(target: PurgeTarget, cursor: string | undefined, call: Call): Promise<PurgeCheck>;
}

// ---------------------------------------------------------------------------
// Skill Routing Configuration & 10,000-slot Deterministic Bucketing
// Default: enabled=true, model_routing_percent=75 (slots 0..7499 -> routing, 7500..9999 -> rules)
// Paired eval defaults: shadow_selection_percent=20 (0..1999), full_paired_percent=5 (0..499),
// agreed_audit_percent=10 (0..999).
// ---------------------------------------------------------------------------

const percentageSchema = z.number().min(0).max(100).refine(
  (v) => Math.abs(Math.round(v * 100) - v * 100) < 1e-9,
  { message: "percentage precision must not exceed 0.01%" },
);

export const skillRouteConfigSchema = z.object({
  enabled: z.boolean().default(true),
  model_routing_percent: percentageSchema.default(75),
  auto_summary_enabled: z.boolean().default(false),
  shadow_selection_percent: percentageSchema.default(20),
  full_paired_percent: percentageSchema.default(5),
  agreed_audit_percent: percentageSchema.default(10),
  catalog_page_max_items: z.number().int().positive().default(64),
  catalog_page_max_tokens: z.number().int().positive().optional(),
  max_optional_skills_per_node: z.number().int().positive().default(24),
}).strict();

export type SkillRouteConfig = z.infer<typeof skillRouteConfigSchema>;
export const DEFAULT_SKILL_ROUTE_CONFIG: SkillRouteConfig = skillRouteConfigSchema.parse({ catalog_page_max_tokens: undefined });

export function mergeSkillRouteConfig(layers: {
  readonly deployment?: Partial<SkillRouteConfig>;
  readonly workspaceDefaults?: Partial<SkillRouteConfig>;
  readonly workspaceInstance?: Partial<SkillRouteConfig>;
}): LayeredConfigResolution<SkillRouteConfig> {
  const merged = mergeLayeredFields(DEFAULT_SKILL_ROUTE_CONFIG, layers);
  return {
    effective: skillRouteConfigSchema.parse(merged.effective),
    sources: merged.sources,
  };
}

/**
 * Deterministic 10,000-slot bucket in [0, 9999].
 * A percentage P (0..100 with 0.01% granularity) selects slots < Math.round(P * 100).
 * E.g. 75% => slots 0..7499 selected, 7500..9999 excluded.
 */
export function computeDeterministicSlot(seed: string): number {
  const digest = createHash("sha256").update(seed, "utf8").digest();
  const value = digest.readUInt32BE(0);
  return Math.floor((value * 10_000) / 4_294_967_296);
}

export function isSlotInPercentage(slot: number, percent: number): boolean {
  if (!Number.isInteger(slot) || slot < 0 || slot >= 10_000) {
    throw createSdkError(ErrorCode.InvalidContract, "errors.invalid_slot", { args: { slot } });
  }
  const threshold = Math.round(percent * 100);
  return slot < threshold;
}

/**
 * Parse YAML-like frontmatter for SKILL.md including `paths`, `disable-model-invocation`,
 * `user-invocable`, `description`, `when_to_use`, and `name`. Rejects string booleans,
 * empty `paths: []`, or invalid path declarations per T21/T28.
 */
export interface ParsedSkillFrontmatter {
  readonly name?: string;
  readonly description?: string;
  readonly whenToUse?: string;
  readonly paths?: readonly string[];
  readonly disableModelInvocation: boolean;
  readonly userInvocable: boolean;
  readonly body: string;
}

function parseStrictBoolean(raw: string, field: string): boolean {
  const trimmed = raw.trim();
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  throw createSdkError(ErrorCode.InvalidContract, "errors.skill_boolean_required", {
    args: { field, value: trimmed },
  });
}

export function parseSkillFrontmatter(markdown: string, options: { readonly codexDisableImplicit?: boolean } = {}): ParsedSkillFrontmatter {
  const normalized = markdown.replace(/^\uFEFF/u, "");
  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/u.exec(normalized);
  if (!fmMatch) {
    return {
      disableModelInvocation: options.codexDisableImplicit === true,
      userInvocable: true,
      body: normalized,
    };
  }
  const rawFm = fmMatch[1]!;
  const body = fmMatch[2]!;
  const lines = rawFm.split(/\r?\n/u);

  let name: string | undefined;
  let description: string | undefined;
  let whenToUse: string | undefined;
  let disableModelInvocation = options.codexDisableImplicit === true;
  let userInvocable = true;
  let paths: string[] | undefined;
  let readingPathsList = false;

  for (const line of lines) {
    if (readingPathsList) {
      const listMatch = /^\s*-\s+(.+)$/u.exec(line);
      if (listMatch) {
        const val = listMatch[1]!.trim().replace(/^["']|["']$/gu, "");
        if (!val || val.includes("..")) {
          throw createSdkError(ErrorCode.InvalidContract, "errors.skill_invalid_path_rule", { args: { rule: val } });
        }
        paths!.push(val);
        continue;
      }
      readingPathsList = false;
    }

    const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/u.exec(line);
    if (!kv) continue;
    const key = kv[1]!;
    const rawVal = kv[2]!.trim();

    if (key === "name") {
      name = rawVal.replace(/^["']|["']$/gu, "");
    } else if (key === "description") {
      description = rawVal.replace(/^["']|["']$/gu, "");
    } else if (key === "when_to_use") {
      whenToUse = rawVal.replace(/^["']|["']$/gu, "");
    } else if (key === "disable-model-invocation" || key === "disable_model_invocation") {
      // Strictly reject quoted string booleans ("true"/"false") per T21
      if (/^["']/u.test(rawVal)) {
        throw createSdkError(ErrorCode.InvalidContract, "errors.skill_string_boolean_rejected", { args: { field: key } });
      }
      disableModelInvocation = disableModelInvocation || parseStrictBoolean(rawVal, key);
    } else if (key === "user-invocable" || key === "user_invocable") {
      if (/^["']/u.test(rawVal)) {
        throw createSdkError(ErrorCode.InvalidContract, "errors.skill_string_boolean_rejected", { args: { field: key } });
      }
      userInvocable = parseStrictBoolean(rawVal, key);
    } else if (key === "paths") {
      if (rawVal === "[]") {
        throw createSdkError(ErrorCode.InvalidContract, "errors.skill_empty_paths_rejected");
      }
      if (rawVal.startsWith("[") && rawVal.endsWith("]")) {
        const inner = rawVal.slice(1, -1).trim();
        if (!inner) {
          throw createSdkError(ErrorCode.InvalidContract, "errors.skill_empty_paths_rejected");
        }
        paths = inner.split(",").map((part) => {
          const cleaned = part.trim().replace(/^["']|["']$/gu, "");
          if (!cleaned || cleaned.includes("..")) {
            throw createSdkError(ErrorCode.InvalidContract, "errors.skill_invalid_path_rule", { args: { rule: cleaned } });
          }
          return cleaned;
        });
      } else if (rawVal === "") {
        paths = [];
        readingPathsList = true;
      } else {
        throw createSdkError(ErrorCode.InvalidContract, "errors.skill_invalid_paths_declaration");
      }
    }
  }

  if (paths !== undefined && paths.length === 0) {
    throw createSdkError(ErrorCode.InvalidContract, "errors.skill_empty_paths_rejected");
  }

  return {
    ...(name ? { name } : {}),
    ...(description ? { description } : {}),
    ...(whenToUse ? { whenToUse } : {}),
    ...(paths ? { paths } : {}),
    disableModelInvocation,
    userInvocable,
    body,
  };
}
